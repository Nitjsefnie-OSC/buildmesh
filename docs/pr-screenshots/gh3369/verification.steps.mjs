// Circuit verification: the target-agent and time-limit fields in the editor,
// and the verification result in Circuit Run History at 240px.
//
//   node scripts/ui-shot.mjs --out docs/pr-screenshots/gh3369/history-240.png --mock --serve \
//     --mock-url http://127.0.0.1:3999 --steps <abs path to this file> \
//     --selector '[data-testid="run-card-1001"]'
//
// Mock IPC: the frontend is real, the backend is not exercised.
import { expect } from '@playwright/test';

const SHOT_DIR = 'docs/pr-screenshots/gh3369';
const report = {
  step_id: 'gate', attempt: 1, verdict: 'failed', command: 'cargo test',
  reason: 'the command exited with code 101',
  directory: '/home/dev/projects/buildmesh/.buildmesh/worktrees/implement-issue-3369',
  commit: '0123456789abcdef0123456789abcdef01234567', uncommitted_changes: true, exit_code: 101,
  output_tail: 'test marker ... FAILED\n\ntest result: FAILED. 41 passed; 1 failed', output_truncated: true,
};
const entry = (id, detail) => ({
  id, run_id: 1001, node_id: 'gate', attempt: id, kind: 'verification_result', disposition: null, source: null,
  detail: JSON.stringify(detail), observed_at: '2026-01-01T00:00:00Z',
});

async function openCircuits(page) {
  await page.locator('#mesh-item-name-1').click();
  await page.getByRole('button', { name: 'Search or open' }).click();
  await page.getByRole('combobox', { name: 'Search commands, nodes, meshes and more' }).fill('Open Circuits');
  await page.getByRole('option', { name: /^Open Circuits Inspect/ }).click();
}

export default async function ({ page, mock }) {
  mock.on('get_circuit', {
    id: 101, mesh_id: 1, name: 'Issue review loop', description: '', enabled: true,
    // Saved before the check had a target or a time limit.
    graph_json: JSON.stringify({
      version: 1,
      nodes: [
        { id: 'trigger', type: { type: 'manual' } },
        { id: 'implementer', type: { type: 'spawn_agent_node', prompt: 'implement', name: null } },
        { id: 'gate', type: { type: 'deterministic_verification', command: 'cargo test' } },
      ],
      edges: [
        { from: 'trigger', to: 'implementer', condition: 'always' },
        { from: 'implementer', to: 'gate', condition: 'always' },
      ],
    }),
    created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
  });
  mock.on('list_circuit_runs', []);

  await openCircuits(page);

  // --- editor -----------------------------------------------------------
  await page.getByTestId('circuits-view-manage').click();
  await page.getByTestId('circuit-edit-flow-101').click();
  await page.locator('.react-flow__node[data-id="gate"]').click();
  const target = page.getByTestId('inspector-target-node');
  await expect(target).toHaveValue('');
  await target.selectOption('implementer');
  await expect(target).toHaveValue('implementer');
  const limit = page.getByTestId('inspector-verification-timeout');
  await expect(limit).toHaveValue('');
  await limit.fill('600');
  await limit.blur();
  await expect(limit).toHaveValue('600');
  await page.getByTestId('inspector-verification-help').scrollIntoViewIfNeeded();
  await page.getByTestId('circuit-inspector').screenshot({ path: `${SHOT_DIR}/inspector.png`, animations: 'disabled' });
  // A reload starts the mock again, without the responses set above.
  await page.reload({ waitUntil: 'domcontentloaded' });
  mock.on('circuit_run_history', {
    entries: [
      entry(1, report),
      entry(2, { ...report, attempt: 2, verdict: 'could_not_run', exit_code: null, output_tail: '',
        output_truncated: false, reason: 'it did not finish within 120 seconds' }),
    ],
    coverage: [], checkpoints: [],
  });
  await openCircuits(page);

  // --- history at the Probe's minimum width ------------------------------
  await page.getByRole('separator', { name: 'Resize probe panel' }).focus();
  await page.keyboard.press('End');
  await page.getByTestId('circuits-view-history').click();
  await page.getByTestId('run-toggle-1001').click();
  await page.getByText('Circuit Run History', { exact: true }).click();
  const failed = page.getByTestId('history-entry-1');
  await expect(failed).toContainText('Failed \u2014 the command exited with code 101');
  await expect(failed.locator('pre')).toBeHidden();
  await failed.getByText('Output (last part)').click();
  await expect(failed.locator('pre')).toContainText('test marker ... FAILED');
  await expect(page.getByTestId('history-entry-2')).toContainText('Could not run \u2014 it did not finish within 120 seconds');
  const body = page.getByTestId('circuits-probe-body');
  expect(await body.evaluate(el => el.scrollWidth - el.clientWidth), 'the history scrolled sideways').toBeLessThanOrEqual(0);
  await failed.scrollIntoViewIfNeeded();
}
