import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { attribute, DEFAULT_WEIGHTS, parseWeights, readSession, report } from '../../scripts/token-report.mjs';

const usage = (read, written, output) => ({ input_tokens: 2, output_tokens: output, cache_read_input_tokens: read, cache_creation_input_tokens: written, cache_creation: { ephemeral_1h_input_tokens: written } });
const assistant = (id, counts, content) => ({ type: 'assistant', timestamp: new Date().toISOString(), message: { id, model: 'claude-x', usage: counts, content } });
const transcript = [
  { type: 'user', message: { content: 'x'.repeat(400) } },
  assistant('a', usage(0, 10_000, 1), [{ type: 'text', text: 'reading' }]),
  assistant('a', usage(0, 10_000, 50), [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'a' } }, { type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'false' } }]),
  { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'y'.repeat(9_000) }, { type: 'tool_result', tool_use_id: 't2', content: 'z'.repeat(900), is_error: true }] } },
  assistant('b', usage(10_000, 3_000, 20), [{ type: 'text', text: 'done' }]),
].map(row => JSON.stringify(row)).join('\n');

const spent = kinds => Object.values(kinds).reduce((sum, amount) => sum + amount, 0);

test('a streamed request is counted once with its final usage', () => {
  const { requests, tools } = readSession(`${transcript}\nnot json`);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].usage.output, 50);
  assert.deepEqual(tools.get('Bash'), { calls: 1, errors: 1 });
  assert.deepEqual(tools.get('Read'), { calls: 1, errors: 0 });
});

test('attributed cost adds up to the billed cost', () => {
  const { requests } = readSession(transcript);
  const cost = attribute(requests, DEFAULT_WEIGHTS);
  const billed = requests.reduce((sum, request) => sum + Object.entries(request.usage).reduce((part, [kind, tokens]) => part + tokens * DEFAULT_WEIGHTS[kind], 0), 0);
  const total = Object.values(cost).reduce((sum, kinds) => sum + spent(kinds), 0);
  assert.ok(Math.abs(total - billed) < 1, `${total} attributed, ${billed} billed`);
  assert.ok(spent(cost['file reads']) > spent(cost['command output']));
  assert.ok(cost['static prefix'].cacheRead > 0);
});

test('a shrinking prompt is attributed to a compaction summary', () => {
  const compacted = [transcript, JSON.stringify(assistant('c', usage(9_800, 500, 5), []))].join('\n');
  const long = compacted.replace('"cache_read_input_tokens":10000,"cache_creation_input_tokens":3000', '"cache_read_input_tokens":10000,"cache_creation_input_tokens":90000');
  assert.ok(attribute(readSession(long).requests, DEFAULT_WEIGHTS)['compaction summary']);
});

test('the command reports main sessions and subagents apart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'token-report-'));
  try {
    mkdirSync(join(dir, 'project', 'one', 'subagents'), { recursive: true });
    writeFileSync(join(dir, 'project', 'one.jsonl'), transcript);
    writeFileSync(join(dir, 'project', 'one', 'subagents', 'agent-1.jsonl'), transcript.replaceAll('"id":"a"', '"id":"c"').replaceAll('"id":"b"', '"id":"d"'));
    const script = fileURLToPath(new URL('../../scripts/token-report.mjs', import.meta.url));
    const result = JSON.parse(execFileSync(process.execPath, [script, '--dir', dir, '--json'], { encoding: 'utf8' }));
    assert.equal(result.sessions, 1);
    assert.equal(result.subagentSessions, 1);
    assert.ok(Math.abs(result.sources.find(row => row.source === 'subagents').share - 0.5) < 0.001);
    assert.equal(result.tools.find(row => row.name === 'Bash').errorRate, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a request copied into a forked session is counted once', () => {
  const session = () => ({ ...readSession(transcript), subagent: false });
  const one = report([session()]);
  const forked = report([session(), session()]);
  assert.deepEqual(forked.tokens, one.tokens);
  assert.equal(forked.weightedTokens, one.weightedTokens);
});

test('weights must be nonnegative numbers for known billing types', () => {
  assert.deepEqual(parseWeights(), DEFAULT_WEIGHTS);
  assert.equal(parseWeights('{"output":4}').output, 4);
  for (const value of ['null', 'true', '"1"', '[1]', '-1', '1e999']) assert.throws(() => parseWeights(`{"input":${value}}`), /nonnegative numbers/, value);
  assert.throws(() => parseWeights('{"other":1}'), /nonnegative numbers/);
});

test('empty input has no division errors', () => {
  assert.equal(report([]).weightedTokensPerSession, 0);
});
