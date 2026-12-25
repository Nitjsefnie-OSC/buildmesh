import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { watchPr } from '../../scripts/harness-pr-watch.mjs';

const HEAD = 'a'.repeat(40);
const GATE = 'Verification / Rust tests + TS bindings';
const job = (name, conclusion, extra = {}) => ({ id: name.length, name, conclusion, steps: [], ...extra });
const run = (extra = {}) => ({ id: 1, workflow_id: 9, run_number: 5, name: 'Build', status: 'completed', conclusion: 'success', ...extra });

async function watch(t, states, { root, ...options } = {}) {
  const cwd = root ?? mkdtempSync(join(tmpdir(), 'pr-watch-'));
  if (!root) t.after(() => rmSync(cwd, { recursive: true, force: true }));
  let clock = 0, poll = 0;
  const exec = (_, args) => {
    const endpoint = args.at(-1);
    const state = { pr: {}, runs: [], jobs: [], comments: [], reviews: [], required: [GATE], ...states[Math.min(poll, states.length - 1)] };
    if (state.error) throw new Error(state.error);
    const answer = /\/pulls\/7$/.test(endpoint) ? { state: 'open', merged: false, mergeable: true, created_at: '2026-01-01T00:00:00Z', head: { sha: HEAD }, base: { ref: 'main' }, ...state.pr }
      : /\/actions\/runs\?/.test(endpoint) ? { workflow_runs: state.runs }
        : /\/jobs\?/.test(endpoint) ? { jobs: Array.isArray(state.jobs) ? state.jobs : state.jobs[/runs\/(\d+)/.exec(endpoint)[1]] }
          : /\/issues\/7\/comments/.test(endpoint) ? state.comments
            : /\/reviews\?/.test(endpoint) ? state.reviews
              : /\/rules\/branches\/main$/.test(endpoint) ? [{ type: 'required_status_checks', parameters: { required_status_checks: state.required.map(context => ({ context })) } }]
                : [];
    return JSON.stringify(answer);
  };
  const result = await watchPr(cwd, '7', { exec, now: () => clock, sleep: async ms => { clock += ms; poll += 1; }, ...options });
  return { ...result, text: result.lines.join('\n'), polls: poll };
}

test('waits silently through pending polls and an unregistered run, then reports green once', async t => {
  const result = await watch(t, [{}, { runs: [run({ status: 'in_progress', conclusion: null })] }, { runs: [run()] }]);
  assert.equal(result.outcome, 'PASS');
  assert.equal(result.polls, 2);
  assert.match(result.text, /^GREEN: /);
});

test('reports a real failure while other jobs still run, without the aggregate that echoes it', async t => {
  const result = await watch(t, [{
    runs: [run({ status: 'in_progress', conclusion: null })],
    jobs: [job('Verification / Rust build (compile)', 'failure', { steps: [{ name: 'Clippy', conclusion: 'failure' }] }), job(GATE, 'failure'), job('slow', null)],
  }]);
  assert.equal(result.outcome, 'FAIL');
  assert.match(result.text, /1 job\(s\); other jobs are still running/);
  assert.match(result.text, /Rust build \(compile\): Clippy/);
  assert.doesNotMatch(result.text, /TS bindings/);
});

test('a lost runner is a re-run, not a failure, and only when a required check needed it', async t => {
  const red = run({ conclusion: 'failure' });
  const lost = await watch(t, [{ runs: [red], jobs: [job('macOS candidate audit and Intel bundle names', 'cancelled'), job(GATE, 'failure')] }]);
  assert.equal(lost.outcome, 'BLOCKED');
  assert.match(lost.text, /^RUNNER: [\s\S]*actions\/runs\/1\/rerun-failed-jobs/);
  const covered = await watch(t, [{ runs: [red], jobs: [job('macOS audit', 'cancelled'), job(GATE, 'success')] }]);
  assert.equal(covered.outcome, 'PASS');
  assert.match(covered.text, /every required check passed/);
});

test('a job stopped partway is a failure to investigate, not a lost runner', async t => {
  const hung = job('Verification / Quality vitest (unit 1/2)', 'cancelled', { steps: [{ name: 'Run vitest', conclusion: 'cancelled' }] });
  const result = await watch(t, [{ runs: [run({ conclusion: 'failure' })], jobs: [hung, job(GATE, 'failure')] }]);
  assert.equal(result.outcome, 'FAIL');
  assert.match(result.text, /Run vitest \(stopped before it finished/);
});

test('a lost runner in one workflow neither hides nor blocks the required checks of another', async t => {
  const other = run({ id: 2, workflow_id: 10, name: 'Dev app', conclusion: 'cancelled' });
  const lost = [job('macOS audit', 'cancelled')];
  const green = await watch(t, [{ runs: [run(), other], jobs: { 1: [job(GATE, 'success')], 2: lost } }]);
  assert.match(green.text, /^GREEN: .*every required check passed/);
  const red = await watch(t, [{ runs: [run({ conclusion: 'failure' }), other], jobs: { 1: [job(GATE, 'failure')], 2: [job('macOS candidate audit', 'cancelled')] } }]);
  assert.equal(red.outcome, 'FAIL');
  assert.match(red.text, /TS bindings/);
});

test('an older run of the same workflow does not decide the result', async t => {
  const result = await watch(t, [{ runs: [run({ id: 2, run_number: 6 }), run({ conclusion: 'cancelled' })], jobs: [job('x', 'cancelled')] }]);
  assert.match(result.text, /^GREEN: /);
});

test('reports a comment once, skips its own footer, and does not repeat it in the next watch', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pr-watch-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const comment = (body, at) => ({ body, updated_at: at, user: { login: 'alice' }, html_url: 'https://x' });
  const state = { runs: [run()], comments: [
    comment('done\n\n---\n_Generated by [Claude Code](https://claude.ai/code)_', '2026-01-03T00:00:00Z'), comment('Please\nrename \u001b[31mthis', '2026-01-02T00:00:00Z'),
  ], reviews: [{ state: 'COMMENTED', body: '', submitted_at: '2026-01-02T00:00:00Z' }] };
  const first = await watch(t, [state], { root });
  assert.equal(first.outcome, 'FAIL');
  assert.match(first.text, /1 new comment[\s\S]*@alice: Please rename this/);
  assert.match((await watch(t, [state], { root })).text, /^GREEN: /);
});

test('stops on merge, close and conflict, and bounds waiting and read failures', async t => {
  assert.match((await watch(t, [{ pr: { merged: true, state: 'closed' } }])).text, /^MERGED/);
  assert.match((await watch(t, [{ pr: { state: 'closed' } }])).text, /^CLOSED/);
  assert.equal((await watch(t, [{ pr: { mergeable: false } }])).outcome, 'FAIL');
  assert.equal((await watch(t, [{}], { maxMs: 90_000 })).outcome, 'TIMEOUT');
  const flaky = await watch(t, [{ error: 'reset' }, { error: 'reset' }, { runs: [run()] }]);
  assert.equal(flaky.outcome, 'PASS');
  assert.equal((await watch(t, [{ error: 'reset' }])).outcome, 'BLOCKED');
  assert.equal((await watch(t, [{ error: 'gh: Not Found (HTTP 404)' }])).polls, 0);
  await assert.rejects(watchPr('.', 'main'), /Usage/);
});
