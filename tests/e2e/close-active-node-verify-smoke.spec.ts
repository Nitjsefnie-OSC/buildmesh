import { expect, test } from '@playwright/test';
import { buildInitScript, defaultFixtures } from '../../scripts/ui-mock/tauri-mock.mjs';
import { expandMeshCards, waitForTerminalFit } from './utils/state-waits';

const [TEMPLATE] = defaultFixtures.list_agent_nodes;
const FIRST = 11;
const CLOSED = 12;
const NEIGHBOUR = 13;

const fixtures = {
  ...defaultFixtures,
  acknowledge_pty_output: null,
  kill_agent: null,
  delete_agent_node: null,
  get_worktree_close_safety: { worktree_path: null, has_uncommitted: false, has_unpushed: false, is_detached: false },
  list_agent_nodes: [FIRST, CLOSED, NEIGHBOUR].map((id, position) => ({
    ...TEMPLATE, id, position, name: `agent-${id}`, status: 'running', use_worktree: false,
  })),
};

test.describe('closing the active Agent Node', () => {
  for (const [place, closeButton] of [
    ['its card', `[data-node-card-id="${CLOSED}"] [aria-label="Close agent node"]`],
    ['its sidebar row', `[data-session-id="${CLOSED}"] [aria-label="Delete agent-${CLOSED}"]`],
  ]) {
    test(`from ${place} sends the next keystrokes to the neighbour`, async ({ page }) => {
      const writes: { sessionId: number; data: string }[] = [];
      await page.exposeFunction('recordTerminalInput', (args: { sessionId: number; data: string }) => { writes.push(args); });
      await page.addInitScript({ content: buildInitScript(fixtures) });
      await page.addInitScript(() => {
        const host = window as unknown as {
          recordTerminalInput(args: unknown): Promise<void>;
          __BUILDMESH_MOCK__: { on(command: string, handler: (args: unknown) => unknown): void };
        };
        host.__BUILDMESH_MOCK__.on('write_to_agent', args => host.recordTerminalInput(args));
      });
      await page.goto('/');
      await expandMeshCards(page);
      await page.locator(`[data-session-id="${CLOSED}"]`).click();
      const neighbour = page.locator(`[data-node-id="${NEIGHBOUR}"] .xterm`);
      await waitForTerminalFit(neighbour);
      await expect(page.locator(`[data-node-id="${CLOSED}"] .xterm-helper-textarea`)).toBeFocused();

      await page.locator(closeButton).click();
      await page.getByRole('button', { name: 'Close session' }).click();
      await expect(page.locator(`[data-node-card-id="${CLOSED}"]`)).toHaveCount(0);
      await waitForTerminalFit(neighbour);
      await page.keyboard.type('hello');

      await expect.poll(() => writes.map(({ data }) => data).join(''), 'the typed text should reach a terminal').toBe('hello');
      expect(new Set(writes.map(({ sessionId }) => sessionId))).toEqual(new Set([NEIGHBOUR]));
    });
  }
});
