#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const USAGE = `Usage: node scripts/token-report.mjs [options]
  --dir PATH          Folder of Claude Code transcripts, searched recursively
                      (default ~/.claude/projects)
  --since DAYS        Only transcripts with a request in the last DAYS (default 30)
  --weights JSON      Price weights relative to uncached input
  --json              Print the report as JSON
  --help              Show this help
`;

export const DEFAULT_WEIGHTS = { input: 1, output: 5, cacheRead: 0.05, cacheWrite5m: 1.25, cacheWrite1h: 2 };
const STATIC = 'static prefix';
const HISTORY = 'assistant history';
const SUMMARY = 'compaction summary';
const TOOL_SOURCES = new Map([
  ['Read', 'file reads'], ['NotebookRead', 'file reads'],
  ['Grep', 'search results'], ['Glob', 'search results'], ['LS', 'search results'],
  ['Bash', 'command output'], ['PowerShell', 'command output'], ['BashOutput', 'command output'], ['TaskOutput', 'command output'],
  ['Task', 'subagent reports'], ['Agent', 'subagent reports'],
]);
const toolSource = name => TOOL_SOURCES.get(name) ?? (name?.startsWith('mcp__') ? 'MCP results' : 'other tool results');
const size = value => (typeof value === 'string' ? value : JSON.stringify(value ?? '')).length;

function usageOf(usage) {
  const written = usage.cache_creation_input_tokens ?? 0;
  const cacheWrite1h = usage.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  return {
    input: usage.input_tokens ?? 0, output: usage.output_tokens ?? 0, cacheRead: usage.cache_read_input_tokens ?? 0,
    cacheWrite5m: Math.max(0, written - cacheWrite1h), cacheWrite1h,
  };
}

export function readSession(text) {
  const requests = [];
  const byId = new Map();
  const tools = new Map();
  const names = new Map();
  let pending = [];
  const add = (source, chars) => { if (chars > 0) pending.push({ source, chars }); };
  for (const line of text.split('\n')) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (row.type === 'attachment') { add('injected context', row.rendered ? size(row.rendered) : row.attachment?.type === 'hook_additional_context' ? size(row.attachment.content) : 0); continue; }
    const content = row.message?.content;
    if (row.type === 'user') {
      if (typeof content === 'string') { add(row.isCompactSummary ? SUMMARY : row.isMeta ? 'injected context' : 'user messages', size(content)); continue; }
      for (const block of content ?? []) {
        if (block.type !== 'tool_result') { add(row.isMeta ? 'injected context' : 'user messages', size(block.text)); continue; }
        const name = names.get(block.tool_use_id);
        add(toolSource(name), size(block.content));
        if (block.is_error && tools.has(name)) tools.get(name).errors += 1;
      }
      continue;
    }
    if (row.type !== 'assistant' || !row.message?.usage || !row.message.id || row.message.model === '<synthetic>') continue;
    let request = byId.get(row.message.id);
    if (!request) {
      request = { id: row.message.id, usage: usageOf(row.message.usage), added: pending, at: Date.parse(row.timestamp) || 0 };
      pending = [];
      byId.set(row.message.id, request);
      requests.push(request);
    } else {
      const latest = usageOf(row.message.usage);
      for (const kind of Object.keys(latest)) request.usage[kind] = Math.max(request.usage[kind], latest[kind]);
    }
    for (const block of content ?? []) {
      add(HISTORY, size(block.type === 'tool_use' ? block.input : block.text ?? block.thinking));
      if (block.type !== 'tool_use') continue;
      names.set(block.id, block.name);
      const tool = tools.get(block.name) ?? { calls: 0, errors: 0 };
      tool.calls += 1;
      tools.set(block.name, tool);
    }
  }
  return { requests, tools };
}

export function attribute(requests, weights, counted = new Set()) {
  const cost = {};
  let billed = true;
  const charge = (source, kind, amount) => {
    if (!billed || amount <= 0) return;
    cost[source] ??= {};
    cost[source][kind] = (cost[source][kind] ?? 0) + amount * weights[kind];
  };
  let held = new Map();
  let previous = 0;
  for (const { id, usage, added } of requests) {
    billed = !counted.has(id);
    const prompt = usage.input + usage.cacheRead + usage.cacheWrite5m + usage.cacheWrite1h;
    const chars = added.reduce((sum, item) => sum + item.chars, 0);
    let fresh = new Map();
    if (previous && prompt < previous * 0.7) {
      const kept = Math.min(held.get(STATIC) ?? 0, prompt);
      held = new Map([[STATIC, kept]]);
      fresh.set(SUMMARY, prompt - kept);
    } else {
      const grown = previous ? Math.max(0, prompt - previous) : Math.min(prompt, chars / 4);
      if (!previous) held.set(STATIC, prompt - grown);
      for (const { source, chars: part } of added) fresh.set(source, (fresh.get(source) ?? 0) + grown * part / chars);
      if (!chars) fresh = new Map([[HISTORY, grown]]);
    }
    for (const [source, tokens] of fresh) held.set(source, (held.get(source) ?? 0) + tokens);
    const total = [...held.values()].reduce((sum, tokens) => sum + tokens, 0) || 1;
    const freshTotal = [...fresh.values()].reduce((sum, tokens) => sum + tokens, 0);
    const uncached = { input: usage.input, cacheWrite5m: usage.cacheWrite5m, cacheWrite1h: usage.cacheWrite1h };
    const uncachedTotal = uncached.input + uncached.cacheWrite5m + uncached.cacheWrite1h || 1;
    const freshPart = Math.min(1, freshTotal / uncachedTotal);
    for (const [source, tokens] of held) {
      charge(source, 'cacheRead', usage.cacheRead * tokens / total);
      const older = tokens - (fresh.get(source) ?? 0);
      const share = freshPart * (freshTotal ? (fresh.get(source) ?? 0) / freshTotal : 0)
        + (1 - freshPart) * (total > freshTotal ? older / (total - freshTotal) : 0);
      for (const kind of Object.keys(uncached)) charge(source, kind, uncached[kind] * share);
    }
    charge('model output', 'output', usage.output);
    previous = prompt;
  }
  return cost;
}

export function parseWeights(text) {
  const weights = { ...DEFAULT_WEIGHTS, ...JSON.parse(text ?? '{}') };
  if (Object.keys(weights).length !== Object.keys(DEFAULT_WEIGHTS).length || Object.values(weights).some(weight => !Number.isFinite(weight) || weight < 0)) throw new Error(`--weights accepts nonnegative numbers for ${Object.keys(DEFAULT_WEIGHTS).join(', ')}`);
  return weights;
}

function transcripts(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.jsonl'))
    .map(entry => join(entry.parentPath, entry.name));
}
const median = values => values.length ? values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)] : 0;

export function report(sessions, weights = DEFAULT_WEIGHTS) {
  const cost = {};
  const tokens = Object.fromEntries(Object.keys(weights).map(kind => [kind, 0]));
  const tools = {};
  const main = sessions.filter(session => !session.subagent);
  const counted = new Set();
  for (const session of sessions) {
    for (const { id, usage } of session.requests) if (!counted.has(id)) for (const kind of Object.keys(tokens)) tokens[kind] += usage[kind];
    for (const [source, kinds] of Object.entries(attribute(session.requests, weights, counted))) {
      const label = session.subagent ? 'subagents' : source;
      cost[label] ??= {};
      for (const [kind, amount] of Object.entries(kinds)) cost[label][kind] = (cost[label][kind] ?? 0) + amount;
    }
    for (const { id } of session.requests) counted.add(id);
    if (session.subagent) continue;
    for (const [name, { calls, errors }] of session.tools) {
      const tool = tools[name] ??= { sessions: 0, calls: 0, errors: 0 };
      tool.sessions += 1; tool.calls += calls; tool.errors += errors;
    }
  }
  const total = Object.values(cost).flatMap(kinds => Object.values(kinds)).reduce((sum, amount) => sum + amount, 0);
  const prompt = tokens.input + tokens.cacheRead + tokens.cacheWrite5m + tokens.cacheWrite1h;
  return {
    sessions: main.length, subagentSessions: sessions.length - main.length,
    requestsPerSession: median(main.map(session => session.requests.length)),
    cacheHitRate: prompt ? tokens.cacheRead / prompt : 0,
    weightedTokens: total, weightedTokensPerSession: main.length ? total / main.length : 0, tokens, weights,
    sources: Object.entries(cost).map(([source, kinds]) => ({ source, share: Object.values(kinds).reduce((sum, amount) => sum + amount, 0) / (total || 1), byType: Object.fromEntries(Object.entries(kinds).map(([kind, amount]) => [kind, amount / (total || 1)])) })).toSorted((a, b) => b.share - a.share),
    tools: Object.entries(tools).map(([name, tool]) => ({ name, sessionShare: tool.sessions / (main.length || 1), calls: tool.calls, errorRate: tool.errors / tool.calls })).toSorted((a, b) => b.calls - a.calls),
  };
}

export function render(result) {
  const percent = value => `${(value * 100).toFixed(1)}%`;
  const kinds = Object.keys(result.weights);
  return [
    `${result.sessions} sessions, ${result.subagentSessions} subagent transcripts; median ${result.requestsPerSession} requests per session`,
    `Cache hit rate ${percent(result.cacheHitRate)}; ${Math.round(result.weightedTokensPerSession)} weighted tokens per session`, '',
    `| Source | Cost | ${kinds.join(' | ')} |`, `|---|---|${kinds.map(() => '---').join('|')}|`,
    ...result.sources.map(row => `| ${row.source} | ${percent(row.share)} | ${kinds.map(kind => percent(row.byType[kind] ?? 0)).join(' | ')} |`), '',
    '| Tool | Sessions using it | Calls | Errors |', '|---|---|---|---|',
    ...result.tools.map(row => `| ${row.name} | ${percent(row.sessionShare)} | ${row.calls} | ${percent(row.errorRate)} |`),
  ].join('\n');
}

function main() {
  const { values } = parseArgs({ options: {
    dir: { type: 'string', default: join(homedir(), '.claude', 'projects') }, since: { type: 'string', default: '30' },
    weights: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean' },
  } });
  if (values.help) { console.log(USAGE); return; }
  const days = Number(values.since);
  if (!Number.isFinite(days) || days <= 0) throw new Error('--since must be a positive number of days');
  const weights = parseWeights(values.weights);
  const cutoff = Date.now() - days * 86_400_000;
  const sessions = transcripts(values.dir).flatMap(path => {
    const session = { ...readSession(readFileSync(path, 'utf8')), subagent: /[\\/]subagents[\\/]/.test(path) || basename(path).startsWith('agent-') };
    return session.requests.some(request => request.at >= cutoff) ? [session] : [];
  });
  if (!sessions.length) throw new Error(`No transcripts with token usage in ${values.dir} in the last ${days} days`);
  const result = report(sessions, weights);
  console.log(values.json ? JSON.stringify(result, null, 2) : render(result));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
