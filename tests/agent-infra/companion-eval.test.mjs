import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Claude, run } from '../../scripts/companion-eval.mjs';
import { processAlive } from '../../scripts/process-alive.mjs';

const FAKE = `
const fs = require('fs');
const [, , log, mode, ...args] = process.argv;
fs.appendFileSync(log, JSON.stringify({ pid: process.pid, cwd: process.cwd(), args, env: process.env }) + '\\n');
const result = { type: 'result', is_error: false, result: '{"response":"58 tests, PR 88"}', total_cost_usd: 1, usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } };
if (mode === 'wrapper') require('child_process').spawn(process.execPath, [__filename, log, 'hang', ...args], { stdio: 'inherit' });
else if (mode === 'hang') setInterval(() => {}, 1000);
else process.stdin.once('data', () => console.log(JSON.stringify(args.includes('stream-json') ? result : [{ type: 'system' }, result])));
`;

async function withFake(mode, use) {
  const dir = mkdtempSync(join(tmpdir(), 'companion eval test '));
  try {
    const script = join(dir, 'fake claude.cjs');
    const log = join(dir, 'log.jsonl');
    writeFileSync(script, FAKE);
    await use({ command: [process.execPath, script, log, mode], timeout: 10_000, grace: 200 }, () => readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)), dir);
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
}

test('each layout answers and leaves no process or directory', () => withFake('answer', async (options, launches) => {
  for (const variant of ['oneshot', 'live+system']) {
    const outcome = await run('dig', variant, 'a & b "c"', options);
    assert.equal(outcome.failure, null);
    assert.equal(outcome.passed, true);
    const { pid, cwd, args } = launches().at(-1);
    assert.equal(args[args.indexOf('--model') + 1], 'a & b "c"');
    assert.equal(processAlive(pid), false);
    assert.equal(existsSync(cwd), false);
  }
}));

for (const [mode, processes] of [['hang', 1], ['wrapper', 2]]) test(`a hung ${mode} is a failed run and its processes are stopped`, () => withFake(mode, async (options, launches) => {
  const outcome = await run('dig', 'live', undefined, { ...options, timeout: 1_500 });
  assert.match(outcome.failure, /No answer within/);
  assert.equal(outcome.passed, false);
  assert.equal(launches().length, processes);
  assert.equal(launches().every(({ pid, cwd }) => !processAlive(pid) && !existsSync(cwd)), true);
}));

test('stop waits for a killed descendant that outlives the closed pipes', { skip: process.platform === 'win32' && 'uses POSIX process groups' }, () => withFake('answer', async (options, launches, dir) => {
  const script = join(dir, 'silent child.cjs');
  writeFileSync(script, "const child = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); console.log(child.pid); setInterval(() => {}, 1000);");
  const claude = new Claude(dir, [], { command: [process.execPath, script], grace: 1_500 });
  const killGroup = claude.killTree.bind(claude);
  const descendant = Number((await claude.lines.next()).value);
  claude.killTree = () => { process.kill(claude.child.pid, 'SIGKILL'); setTimeout(killGroup, 200); };
  try {
    await claude.stop();
    assert.equal(processAlive(descendant), false);
  } finally { killGroup(); }
}));

test('a missing executable is a failed run', async () => {
  const outcome = await run('dig', 'live', undefined, { command: [join(tmpdir(), 'no-such-claude')] });
  assert.match(outcome.failure, /Cannot start .*--claude/);
});

test('the environment matches a Buildmesh launch', () => withFake('answer', async (options, launches, dir) => {
  const names = ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'MINIMAX_API_KEY', 'BUILDMESH_HOOK_TOKEN', 'CLAUDECODE', 'CLAUDE_EFFORT', 'CLAUDE_CODE_MESSAGING_TOKEN'];
  const saved = names.map(name => process.env[name]);
  for (const name of names) process.env[name] = 'http://127.0.0.1:9';
  try {
    const claude = new Claude(dir, ['--output-format', 'json'], options);
    try { await claude.ask('hello'); } finally { await claude.stop(); }
  } finally { names.forEach((name, index) => { if (saved[index] === undefined) delete process.env[name]; else process.env[name] = saved[index]; }); }
  const { env } = launches().at(-1);
  assert.deepEqual(names.filter(name => name in env), []);
  assert.ok(Object.keys(env).some(name => name.toUpperCase() === 'PATH'));
}));
