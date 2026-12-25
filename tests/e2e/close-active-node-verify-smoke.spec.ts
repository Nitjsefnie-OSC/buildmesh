import { expect, test } from '@playwright/test';
import { buildInitScript, defaultFixtures } from '../../scripts/ui-mock/tauri-mock.mjs';

const [TEMPLATE] = defaultFixtures.list_agent_nodes;
const FIRST = 11;
const CLOSED = 12;
const NEIGHBOUR = 13;

const fixtures = {
  ...defaultFixtures,
  acknowledge_pty_output: null,
  kill_agent: null,
  get_worktree_close_safety: { worktree_path: null, has_uncommitted: false, has_unpushed: false, is_detached: false },
  list_agent_nodes: [FIRST, CLOSED, NEIGHBOUR].map((id, position) => ({
    ...TEMPLATE, id, position, name: `agent-${id}`, status: 'running', use_worktree: false,
  })),
};

interface SmokeHost {
  refreshedAfterClose: boolean;
  recordTerminalInput(args: unknown): Promise<void>;
  __BUILDMESH_MOCK__: { on(command: string, handler: (args: { nodeId: number }) => unknown): void };
}

function holdStartupRefreshUntilClose(nodes: { id: number }[]) {
  const host = window as unknown as SmokeHost;
  const mock = host.__BUILDMESH_MOCK__;
  let left = nodes;
  let finishAutoResume: (resumed: number[]) => void;
  const autoResume = new Promise<number[]>(resolve => { finishAutoResume = resolve; });
  mock.on('write_to_agent', args => host.recordTerminalInput(args));
  mock.on('auto_resume_agent_nodes', () => autoResume);
  mock.on('list_agent_nodes', () => {
    host.refreshedAfterClose = left.length < nodes.length;
    return left;
  });
  mock.on('delete_agent_node', ({ nodeId }) => {
    left = left.filter(node => node.id !== nodeId);
    finishAutoResume([]);
    return null;
  });
}

test.describe('closing the active Agent Node', () => {
  for (const [place, closeButton] of [
    ['its card', `[data-node-card-id="${CLOSED}"] [aria-label="Close agent node"]`],
    ['its sidebar row', `[data-session-id="${CLOSED}"] [aria-label="Delete agent-${CLOSED}"]`],
  ]) {
    test(`from ${place} sends the next keystrokes to the neighbour`, async ({ page }) => {
      const writes: { sessionId: number; data: string }[] = [];
      await page.exposeFunction('recordTerminalInput', (args: { sessionId: number; data: string }) => { writes.push(args); });
      await page.addInitScript({ content: buildInitScript(fixtures) });
      await page.addInitScript(holdStartupRefreshUntilClose, fixtures.list_agent_nodes);
      await page.goto('/');
      await page.getByRole('button', { name: 'Show agents for buildmesh' }).click();
      await page.locator(`[data-session-id="${CLOSED}"]`).click();
      const keyboardOf = (id: number) => page.locator(`[data-node-id="${id}"] .xterm-helper-textarea`);
      await expect(keyboardOf(CLOSED)).toBeFocused();

      await page.locator(closeButton).click();
      await page.getByRole('button', { name: 'Close session' }).click();
      await page.waitForFunction(() => (window as unknown as SmokeHost).refreshedAfterClose);
      await expect(page.locator(`[data-node-card-id="${CLOSED}"]`)).toHaveCount(0);
      await expect(keyboardOf(NEIGHBOUR), 'the neighbour should take the keyboard').toBeFocused();
      await page.keyboard.type('hello');

      await expect.poll(() => writes.map(({ data }) => data).join(''), 'the typed text should reach a terminal').toBe('hello');
      expect(new Set(writes.map(({ sessionId }) => sessionId))).toEqual(new Set([NEIGHBOUR]));
    });
  }
});
