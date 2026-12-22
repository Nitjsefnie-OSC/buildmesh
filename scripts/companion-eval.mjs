#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';

const USAGE = `Usage: node scripts/companion-eval.mjs [options]
Runs short Companion requests against a simulated fleet with your Claude Code
login. Every task makes several model calls that count against your account.
  --variants LIST   Comma list of oneshot, live, live+system, live+compact,
                    live+system+compact (default oneshot,live)
  --reps N          Runs of each task per variant (default 1)
  --model NAME      Model passed to Claude Code (default: its own default)
  --json            Print every run as JSON
`;
const source = name => readFileSync(new URL(`../src-tauri/src/companion/${name}`, import.meta.url), 'utf8');
const extract = (text, pattern, what) => {
  const found = pattern.exec(text)?.[1];
  if (!found) throw new Error(`Could not find ${what}; update scripts/companion-eval.mjs`);
  return found;
};
const catalog = extract(source('tools.rs'), /pub const CATALOG: &str = r#"([\s\S]*?)"#;/, 'the tool catalog');
const role = extract(source('runner.rs'), /const ROLE: &str =\s*"([^"]*)"/, 'the Companion role');
const relay = extract(source('runner.rs'), /fn relay_brief\(\) -> String \{\s*"([\s\S]*?)"\s*\.to_string/, 'the Relay brief').replace(/\\\r?\n\s*/g, '');

const nodes = [
  [11, 1, 'alpha', 'fix-date-parser', 'ready', 'Fixed the zoneless timestamp bug in src/dates.ts and added a regression test. 214 tests passed. PR #88 is open: https://github.com/acme/alpha/pull/88'],
  [12, 1, 'alpha', 'port-allocator', 'awaiting_input', 'The dev server and the Android bridge both claim port 1992. Should I move the bridge to 1993, or make the port configurable?'],
  [13, 1, 'alpha', 'docs-refresh', 'running', 'Rewriting the setup guide; two sections left.'],
  [21, 2, 'beta', 'flaky-login-test', 'error', 'API Error: 529 overloaded. The turn ended before I could rerun the login test.'],
  [22, 2, 'beta', 'csv-export', 'ready', 'Added CSV export behind the reports menu. 58 tests passed. No PR yet; the branch is pushed.'],
  [23, 2, 'beta', 'schema-v9', 'awaiting_input', 'Migration v9 drops the legacy_tokens table. Do you want a backup step first, or is it safe to drop?'],
].map(([id, mesh_id, mesh, name, status, message]) => ({ id, mesh_id, mesh, name, status, message }));
const issues = { 1: [[301, 'Terminal loses focus after split', 'bug'], [305, 'Add dark scrollbar', 'enhancement'], [309, 'Crash when mesh path has emoji', 'bug']], 2: [[77, 'Export button missing on mobile', 'bug']] };
const meshFields = ['id', 'name', 'path', 'base_ref', 'default_provider', 'use_worktree', 'circuit_run_capacity'];
const mesh = (id, name) => ({ id, name, path: `C:\\src\\${name}`, layout: 'grid', position: id, created_at: '2026-11-02T09:14:00Z', build_command: 'npm run build', run_command: 'npm run dev', model: null, effort: null, use_worktree: true, worktree_mode: 'branched', default_provider: null, base_ref: 'origin/main', scratchpad: 'remember to rotate the staging key. '.repeat(12), sandbox: false, pre_spawn_pool_size: 1, color: null, root_build_command: null, root_run_command: null, circuit_run_capacity: 2, custom_commands: [] });
const digest = node => ({ id: node.id, name: node.name, mesh: node.mesh, provider: 'anthropic', status: node.status, needs_feedback: node.status === 'awaiting_input', waiting_since: null, last_activity: '2026-12-22T09:00:00Z', enrichment: { status: 'available', last_assistant_message: node.message } });
function inventory(meshId, status) {
  const rows = nodes.filter(node => (meshId ?? node.mesh_id) === node.mesh_id && (status ?? node.status) === node.status);
  const counts = {};
  for (const node of rows) counts[node.status] = (counts[node.status] ?? 0) + 1;
  return { meshes: [mesh(1, 'alpha'), mesh(2, 'beta')].filter(row => (meshId ?? row.id) === row.id), nodes: rows.map(node => ({ digest: digest(node), mesh_id: node.mesh_id, branch: node.name, source_issue: null })), counts, launch_configurations: [{ id: 'claude-default', name: 'Claude', harness: 'claude' }] };
}
const actions = new Set(['message_nodes', 'spawn_worktree_nodes', 'create_github_issue', 'comment_on_github_issue', 'start_circuit_run', 'terminate_nodes', 'bulk_reconfigure_reviewers', 'navigate_ui']);
function execute(call, acted) {
  if (actions.has(call.tool)) { acted.push(call); return { status: 'succeeded' }; }
  const feed = items => ({ feed: { items }, matched_before_limit: items.length });
  switch (call.tool) {
    case 'get_fleet_overview': return inventory();
    case 'list_nodes': return inventory(call.mesh_id, call.status);
    case 'inspect_node': {
      const node = nodes.find(row => row.id === call.node_id);
      if (!node) return { status: 'failed', error: 'Node not found' };
      const steps = Array.from({ length: 9 }, (_, step) => ({ role: 'assistant', text: `Step ${step}: reading the module and its tests.`, tool_calls: [{ name: 'Read', input: { file_path: `src/f${step}.ts` } }] }));
      return { node: { id: node.id, mesh_id: node.mesh_id, name: node.name, branch: node.name, status: node.status, launch_configuration: null, source_issue: null, source_pr: null, worktree_path: null }, node_digest: digest(node), transcript: { status: 'available', turns: [{ role: 'user', text: `Work on ${node.name}`, tool_calls: [] }, ...steps, { role: 'assistant', text: node.message, tool_calls: [] }], last_assistant_message: node.message } };
    }
    case 'list_github_issues': return feed((issues[call.mesh_id] ?? []).filter(([, , label]) => (call.label ?? label) === label).map(([number, title, label]) => ({ number, title, body: 'Steps to reproduce are in the first comment.', state: 'open', labels: [label], blocked_by: [] })));
    case 'list_github_prs': return feed(call.mesh_id === 1 ? [{ number: 88, title: 'Fix zoneless timestamps', url: 'https://github.com/acme/alpha/pull/88', state: 'open' }] : []);
    case 'get_circuit_summary': return [];
    case 'get_room_report': return { report: { opened: 1, merged: 0 }, nodes: inventory(call.mesh_id).nodes };
    default: return { status: 'failed', error: 'unknown tool' };
  }
}
const withoutNulls = value => Array.isArray(value) ? value.map(withoutNulls) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).filter(([, item]) => item !== null).map(([key, item]) => [key, withoutNulls(item)])) : value;
function compact(result) {
  if (result.meshes) result.meshes = result.meshes.map(row => Object.fromEntries(meshFields.map(field => [field, row[field]])));
  if (result.transcript) { delete result.transcript.last_assistant_message; delete result.node_digest.enrichment.last_assistant_message; }
  return withoutNulls(result);
}

const calls = (acted, tool) => acted.filter(call => call.tool === tool);
const only = (acted, tool, check) => calls(acted, tool).length === 1 && calls(acted, tool).every(check);
const tasks = {
  blocked: ['anything waiting on me?', (acted, answer) => !acted.length && /port/i.test(answer) && /legacy_tokens/.test(answer)],
  answer: ['tell port-allocator to make the port configurable', acted => only(acted, 'message_nodes', call => call.node_ids.join() === '12' && /configurable/.test(call.text))],
  bugs: ['spin up nodes for the open alpha bugs', acted => calls(acted, 'spawn_worktree_nodes').flatMap(call => call.requests.map(request => request.issue_number)).toSorted().join() === '301,309'],
  retry: ['whats up with the login test one, kick it again', acted => only(acted, 'message_nodes', call => call.node_ids.join() === '21')],
  file: ['file an issue on beta that csv export has no pr yet', acted => only(acted, 'create_github_issue', call => call.mesh_id === 2)],
  dig: ['what has csv-export actually done so far, and does alpha have any open prs?', (acted, answer) => /58/.test(answer) && /88/.test(answer)],
};

const common = ['--print', '--no-session-persistence', '--tools=', '--disallowedTools=mcp__*', '--verbose', '--output-format', 'stream-json'];
class Claude {
  constructor(directory, args) {
    const { CLAUDE_CODE_REMOTE: _, ...env } = process.env;
    this.child = spawn('claude', [...common, ...args], { cwd: directory, env, stdio: ['pipe', 'pipe', 'ignore'], shell: process.platform === 'win32' });
    this.lines = createInterface({ input: this.child.stdout })[Symbol.asyncIterator]();
    this.cost = 0;
  }
  async ask(text) {
    this.child.stdin.write(text);
    for (;;) {
      const { value, done } = await this.lines.next();
      if (done) throw new Error('Claude Code exited without a result');
      let event;
      try { event = JSON.parse(value); } catch { continue; }
      if (event.type !== 'result') continue;
      if (event.is_error) throw new Error(event.result ?? 'Claude Code reported an error');
      const cost = event.total_cost_usd - this.cost;
      this.cost = event.total_cost_usd;
      return { text: event.result, usage: event.usage, cost };
    }
  }
  end() { this.child.stdin.end(); }
}

async function run(task, variant, model) {
  const [question, passes] = tasks[task];
  const live = variant.startsWith('live');
  const system = variant.includes('system');
  const directory = mkdtempSync(join(tmpdir(), 'companion-eval-'));
  const args = model ? ['--model', model] : [];
  const history = [{ role: 'system', content: `${relay} Session ${Math.random().toString(36).slice(2)}.` }, { role: 'user', content: question }];
  const opening = () => `${system ? '' : `${role} `}Spawn budget for this task: 5.\n${system ? '' : `${catalog}\n`}Conversation JSON:\n${JSON.stringify(history)}`;
  const event = text => `${JSON.stringify({ type: 'user', message: { role: 'user', content: text } })}\n`;
  const acted = [];
  const totals = { steps: 0, usd: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  const began = Date.now();
  let process_;
  let answer = '';
  let failure = null;
  try {
    if (live) {
      if (system) { writeFileSync(join(directory, 'system.txt'), role + catalog); args.push('--system-prompt-file', join(directory, 'system.txt')); }
      process_ = new Claude(directory, ['--input-format', 'stream-json', ...args]);
    }
    for (let step = 0; step < 24; step += 1) {
      let reply;
      if (live) reply = await process_.ask(event(step ? JSON.stringify(history.at(-1)) : opening()));
      else { const once = new Claude(directory, args); const prompt = opening(); const pending = once.ask(prompt); once.end(); reply = await pending; }
      totals.steps += 1;
      totals.usd += reply.cost;
      totals.input += reply.usage.input_tokens;
      totals.cacheRead += reply.usage.cache_read_input_tokens;
      totals.cacheWrite += reply.usage.cache_creation_input_tokens;
      totals.output += reply.usage.output_tokens;
      const call = JSON.parse(reply.text.trim());
      if ('response' in call) { answer = call.response; break; }
      const result = execute(call, acted);
      history.push({ role: 'assistant', content: reply.text }, { role: 'tool', content: variant.includes('compact') ? compact(result) : result });
    }
  } catch (error) { failure = error.message; } finally {
    process_?.end();
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  return { task, variant, passed: !failure && Boolean(passes(acted, answer)), failure, seconds: (Date.now() - began) / 1000, ...totals, acted, answer };
}

const { values } = parseArgs({ options: { variants: { type: 'string', default: 'oneshot,live' }, reps: { type: 'string', default: '1' }, model: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean' } } });
if (values.help) console.log(USAGE);
else {
  const variants = values.variants.split(',');
  const queue = variants.flatMap(variant => Array.from({ length: Number(values.reps) }, () => Object.keys(tasks).map(task => [task, variant])).flat());
  const runs = [];
  await Promise.all(Array.from({ length: 6 }, async () => { for (let job = queue.shift(); job; job = queue.shift()) runs.push(await run(...job, values.model)); }));
  if (values.json) console.log(JSON.stringify(runs, null, 2));
  else {
    console.log('| Variant | Passed | $/task | Steps | Cache write | Cache read | Output | Seconds |\n|---|---|---|---|---|---|---|---|');
    for (const variant of variants) {
      const rows = runs.filter(row => row.variant === variant);
      const mean = field => rows.reduce((sum, row) => sum + row[field], 0) / rows.length;
      console.log(`| ${variant} | ${rows.filter(row => row.passed).length}/${rows.length} | ${mean('usd').toFixed(4)} | ${mean('steps').toFixed(2)} | ${Math.round(mean('cacheWrite'))} | ${Math.round(mean('cacheRead'))} | ${Math.round(mean('output'))} | ${mean('seconds').toFixed(1)} |`);
    }
    for (const row of runs.filter(row => !row.passed)) console.log(`FAILED ${row.variant} ${row.task}: ${row.failure ?? row.answer.slice(0, 200)}`);
  }
}
