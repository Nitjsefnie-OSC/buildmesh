import { expect, test, type Page } from '@playwright/test';
import { buildInitScript, defaultFixtures } from '../../scripts/ui-mock/tauri-mock.mjs';

type Mock = { on: (command: string, value: unknown) => void; emit: (event: string, payload: unknown) => void };

async function openNode(page: Page) {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.addInitScript({ content: buildInitScript(defaultFixtures) });
  await page.goto('/');
  const item = page.locator('[data-session-item]').first();
  await item.click();
  const nodeId = Number(await page.locator('[data-node-card-id]').first().getAttribute('data-node-card-id'));
  return (state: object) => page.evaluate(({ id, state }) => {
    const canvas = document.createElement('canvas');
    [canvas.width, canvas.height] = [800, 500];
    const draw = canvas.getContext('2d')!;
    draw.fillStyle = '#123a5a';
    draw.fillRect(0, 0, 800, 500);
    draw.fillStyle = '#ffd166';
    draw.fillRect(300, 200, 200, 100);
    const bytes = Uint8Array.from(atob(canvas.toDataURL().split(',')[1]), c => c.charCodeAt(0));
    const mock = (window as unknown as { __BUILDMESH_MOCK__: Mock }).__BUILDMESH_MOCK__;
    mock.on('capture_agent_window', bytes.buffer);
    mock.emit('agent-windows-updated', {
      node_id: id, windows: [], pages: [], instructed: true, took_focus: false, revision: 0, ...state,
    });
  }, { id: nodeId, state });
}

test('a hidden app shows as a pill with a live picture', async ({ page }, info) => {
  const put = await openNode(page);
  await put({ windows: [{ id: 1, title: 'Space game' }, { id: 2, title: 'Level editor' }], instructed: false });
  await page.getByRole('button', { name: '2 windows open in the background. Show' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Windows in the background' });
  await expect(dialog.getByAltText('Live picture of Space game')).toBeVisible();
  await page.screenshot({ path: info.outputPath('pill.png') });
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
});

test('a page an agent opened waits on its node', async ({ page }, info) => {
  const put = await openNode(page);
  await put({ pages: ['https://github.com/login/device'] });
  await expect(page.getByTestId('agent-page-notice').getByText('github.com')).toBeVisible();
  await page.screenshot({ path: info.outputPath('page.png') });
  await put({ took_focus: true });
  await expect(page.getByRole('button', { name: 'Keep in background' })).toBeVisible();
  await page.screenshot({ path: info.outputPath('offer.png') });
});
