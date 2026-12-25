import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { AGGREGATE_UPSTREAMS } from '../../scripts/ci/job-verdict.mjs';
import { decide, run } from '../../scripts/ci/main-alert.mjs';

const RUST = 'Verification / Rust tests (db)';
const GATE = 'Verification / Rust tests + TS bindings';
const job = (name, conclusion) => ({ name, conclusion, html_url: 'https://x/job', steps: [] });

test('a cancelled runner neither opens nor closes the alert', () => {
  const jobs = [job('Verification / macOS candidate audit and Intel bundle names', 'cancelled'), job(GATE, 'failure')];
  assert.equal(decide({ jobs, issue: null }).action, 'none');
  assert.equal(decide({ jobs, runNumber: 50, issue: { run: 50, names: ['macos'] } }).action, 'none');
});

test('an aggregate is reported unless one of its own upstream jobs explains it', () => {
  assert.deepEqual(decide({ jobs: [job('Weekly package smoke (macos-latest)', 'cancelled'), job(GATE, 'failure')], issue: null }).names, [GATE]);
  assert.deepEqual(decide({ jobs: [job('Verification / Verify-smoke (Linux)', 'failure'), job(GATE, 'failure')], issue: null }).names, ['Verification / Verify-smoke (Linux)', GATE]);
});

test('the aggregate upstream lists match the needs in verify.yml', () => {
  const { jobs } = parse(readFileSync(new URL('../../.github/workflows/verify.yml', import.meta.url), 'utf8'));
  const needs = id => [jobs[id].needs ?? []].flat();
  for (const [aggregate, upstreams] of Object.entries(AGGREGATE_UPSTREAMS)) {
    const id = Object.keys(jobs).find(key => jobs[key].name === aggregate);
    assert.ok(id, aggregate);
    const all = new Set(needs(id).flatMap(need => [need, ...needs(need)]));
    for (const need of all) assert.ok(upstreams.some(name => jobs[need].name.startsWith(name)), `${aggregate} needs ${jobs[need].name}`);
    for (const name of upstreams) assert.ok([...all].some(need => jobs[need].name.startsWith(name)), `${aggregate} no longer needs ${name}`);
  }
});

test('the alert opens once, updates for a new failure, trims what recovers and closes when all of it passed', () => {
  assert.deepEqual(decide({ jobs: [job(RUST, 'failure'), job(GATE, 'failure')], issue: null }).names, [RUST]);
  assert.equal(decide({ jobs: [job(RUST, 'failure')], runNumber: 50, issue: { run: 50, names: [RUST] } }).action, 'none');
  assert.deepEqual(decide({ jobs: [job('smoke', 'timed_out'), job(RUST, 'success')], runNumber: 50, issue: { run: 50, names: [RUST] } }).names, ['smoke']);
  assert.deepEqual(decide({ jobs: [job(RUST, 'success')], runNumber: 50, issue: { run: 50, names: [RUST, 'weekly'] } }), { action: 'record', names: ['weekly'] });
  assert.equal(decide({ jobs: [job(RUST, 'success')], runNumber: 50, issue: { run: 50, names: [RUST] } }).action, 'close');
});

test('a hung job raises the alert and an older run cannot clear a newer one', () => {
  const hung = { ...job(RUST, 'cancelled'), steps: [{ name: 'Test', conclusion: 'cancelled' }] };
  assert.equal(decide({ jobs: [hung], issue: null }).action, 'open');
  assert.equal(decide({ jobs: [job(RUST, 'success')], runNumber: 49, issue: { run: 50, names: [RUST] } }).action, 'none');
});

test('an older run adds what it found, and a repeated failure moves the all-clear to the newer run', () => {
  const issue = { run: 50, names: [RUST] };
  assert.deepEqual(decide({ jobs: [job('weekly', 'failure'), job(RUST, 'success')], runNumber: 49, issue }).names, [RUST, 'weekly']);
  assert.deepEqual(decide({ jobs: [job(RUST, 'failure')], runNumber: 51, issue }), { action: 'record', names: [RUST] });
  const open = [{ number: 12, body: `<!-- main-alert {"run":49,"names":${JSON.stringify([RUST])}} -->` }];
  const repeated = alert([job(RUST, 'failure')], open);
  assert.equal(repeated.writes.length, 1, 'recorded without a comment');
  assert.match(repeated.writes[0].body.body, /"run":50/);
  const newer = [{ number: 12, body: open[0].body.replace('49', '60') }];
  assert.match(alert([job('weekly', 'failure')], newer).writes[0].body.body, /"run":60,"names":\[.*"weekly"\]/);
});

function alert(jobs, issues = []) {
  const writes = [];
  const result = run('5', { repository: 'o/r', exec: (_, args, { input }) => {
    const write = args.indexOf('-X');
    if (write !== -1) { writes.push({ method: args[write + 1], path: args[write + 2], body: JSON.parse(input) }); return '{"number":12}'; }
    const path = args[3];
    return JSON.stringify(path.endsWith('/actions/runs/5') ? { workflow_id: 1, run_number: 50, head_sha: 'new', event: 'push', html_url: 'https://x/run' }
      : path.includes('/jobs') ? { jobs }
        : path.includes('/issues?') ? issues
          : path.includes('/runs?') ? { workflow_runs: [{ run_number: 51, conclusion: 'success', head_sha: 'later' }, { run_number: 49, conclusion: 'cancelled', head_sha: 'skip' }, { run_number: 48, conclusion: 'failure', head_sha: 'old' }] }
            : path.endsWith('/compare/old...new') ? { commits: [{ sha: 'c1', commit: { message: 'fix: ping @someone\nbody' } }] } : assert.fail(path));
  } });
  return { result, writes };
}

test('the issue names the job and the commits since the last run that tested anything, and closes itself', () => {
  const opened = alert([job(RUST, 'failure')]);
  assert.equal(opened.result, 'opened #12');
  const { body, labels } = opened.writes[0].body;
  assert.deepEqual(labels, ['ci-alert']);
  assert.match(body, /Rust tests \(db\)/);
  assert.match(body, /- c1 `fix: ping @someone`/);
  const open = [{ number: 3, body: 'an unrelated ci-alert' }, { number: 12, body }];
  assert.deepEqual(alert([job(RUST, 'failure')], open), { result: 'no change', writes: [] });
  assert.equal(alert([job(RUST, 'failure'), job('smoke', 'failure')], open).writes[0].body.body.includes('"smoke"'), true);
  const closed = alert([job(RUST, 'success')], open);
  assert.equal(closed.writes.at(-1).body.state, 'closed');
});

test('pushes to main run every job and are never cancelled by the next merge', () => {
  const build = readFileSync(new URL('../../.github/workflows/build.yml', import.meta.url), 'utf8');
  const verify = readFileSync(new URL('../../.github/workflows/verify.yml', import.meta.url), 'utf8');
  assert.match(build, /cancel-in-progress: \$\{\{ github\.event_name != 'push' \}\}/);
  assert.match(build, /if: \$\{\{ !cancelled\(\) && github\.event_name != 'pull_request' && github\.ref == 'refs\/heads\/main' \}\}/);
  assert.doesNotMatch(build + verify, /inputs\.profile|profile: \$\{\{/);
});
