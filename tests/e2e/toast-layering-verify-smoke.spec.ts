import { test, expect, type Locator, type Page } from '@playwright/test';
import { buildInitScript, defaultFixtures } from '../../scripts/ui-mock/tauri-mock.mjs';
import { openSettingsFromTitleBar } from './utils/title-bar';

test.use({ viewport: { width: 900, height: 600 }, reducedMotion: 'reduce' });

interface MockHost {
  __BUILDMESH_MOCK__: {
    on(command: string, response: unknown): void;
    emit(event: string, payload: unknown): number;
  };
}

async function emit(page: Page, event: string, payload: unknown) {
  await page.evaluate(([name, body]) => {
    (window as unknown as MockHost).__BUILDMESH_MOCK__.emit(name as string, body);
  }, [event, payload]);
}

async function showToast(page: Page, message = 'Rate limit reached') {
  await emit(page, 'provider-error', { session_id: 1, provider: 'anthropic', message });
  const toast = page.getByRole('status').filter({ hasText: 'anthropic' });
  await expect(toast).toBeVisible();
  return toast;
}

async function showCloneActivity(page: Page) {
  await page.evaluate(async () => {
    (window as unknown as MockHost).__BUILDMESH_MOCK__.on('clone_mesh_repo', () => new Promise(() => {}));
    const { useCloneActivityStore } = await import('../../src/stores/cloneActivityStore.ts');
    useCloneActivityStore.getState().startClone({
      repo: 'owner/repo', parentDir: '/tmp', destination: '/tmp/repo', color: null,
    });
  });
  const entry = page.getByTestId('clone-activity-entry');
  await expect(entry).toBeVisible();
  return entry;
}

async function openOmnibar(page: Page) {
  await page.getByTestId('titlebar-command-search').click();
  await expect(page.getByTestId('command-omnibar-key-hints')).toBeVisible();
}

async function receivesPointer(target: Locator, point: { x: number; y: number }) {
  return target.evaluate((element, { x, y }) => element.contains(document.elementFromPoint(x, y)), point);
}

async function expectAbove(top: Locator, bottom: Locator) {
  const a = (await top.boundingBox())!;
  const b = (await bottom.boundingBox())!;
  const left = Math.max(a.x, b.x);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const upper = Math.max(a.y, b.y);
  const lower = Math.min(a.y + a.height, b.y + b.height);
  expect(right - left, `${top} and ${bottom} should overlap horizontally`).toBeGreaterThan(0);
  expect(lower - upper, `${top} and ${bottom} should overlap vertically`).toBeGreaterThan(0);
  expect(
    await receivesPointer(top, { x: (left + right) / 2, y: (upper + lower) / 2 }),
    `${top} should receive the pointer over ${bottom}`,
  ).toBe(true);
}

async function backdropPointOver(page: Page, notice: Locator) {
  const panel = (await page.getByRole('dialog', { name: 'Command Omnibar' }).boundingBox())!;
  const box = (await notice.boundingBox())!;
  const panelRight = panel.x + panel.width;
  const noticeRight = box.x + box.width;
  expect(noticeRight, `${notice} should reach past the panel`).toBeGreaterThan(panelRight);
  return { x: (Math.max(panelRight, box.x) + noticeRight) / 2, y: box.y + box.height / 2 };
}

async function expectOmnibarAbove(page: Page, toast: Locator, entry: Locator) {
  const tools = page.getByTestId('command-omnibar-tool-groups');
  await expectAbove(tools.getByRole('button', { name: 'GitHub Issues', exact: true }), toast);
  await expectAbove(tools.getByRole('button', { name: 'Repository', exact: true }), entry);
  await expectAbove(page.getByTestId('command-omnibar-key-hints'), toast);

  const backdrop = page.getByTestId('command-omnibar-backdrop');
  for (const notice of [entry, toast]) {
    expect(
      await receivesPointer(backdrop, await backdropPointOver(page, notice)),
      `the backdrop should receive the pointer over ${notice}`,
    ).toBe(true);
  }
  const point = await backdropPointOver(page, toast);
  await page.mouse.click(point.x, point.y);
  await expect(backdrop).toHaveCount(0);
  await expect(toast).toBeVisible();
  await expect(entry).toBeVisible();
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript({ content: buildInitScript(defaultFixtures) });
  await page.goto('/');
  await expect(page.locator('[data-node-id="2"] .xterm')).toBeVisible();
});

test('notices already on screen stay below the Omnibar and work again once it closes', async ({ page }) => {
  const entry = await showCloneActivity(page);
  const toast = await showToast(page);
  await openOmnibar(page);
  await expectOmnibarAbove(page, toast, entry);

  await expectAbove(toast, page.locator('#root'));
  await toast.getByRole('button', { name: 'Dismiss notification' }).click();
  await expect(toast).toHaveCount(0);
});

test('notices that arrive while the Omnibar is open stay below it', async ({ page }) => {
  await openOmnibar(page);
  const entry = await showCloneActivity(page);
  const toast = await showToast(page);
  await expectOmnibarAbove(page, toast, entry);
});

test('a shared modal stays above a toast', async ({ page }) => {
  const toast = await showToast(page);
  await openSettingsFromTitleBar(page);
  await expectAbove(page.getByRole('dialog', { name: 'Settings', exact: true }), toast);
});

const workspaceLayers: { name: string; open: (page: Page) => Promise<Locator> }[] = [
  {
    name: 'terminal find bar',
    open: async (page) => {
      await page.locator('[data-node-id="2"] .xterm').click();
      await page.keyboard.press('Control+Shift+F');
      return page.locator('[data-node-id="2"]').getByPlaceholder('Find...');
    },
  },
  {
    name: 'terminal file-drop wash',
    open: async (page) => {
      const pane = (await page.locator('[data-node-id="2"] .xterm').boundingBox())!;
      await emit(page, 'tauri://drag-over', {
        position: { x: pane.x + pane.width / 2, y: pane.y + pane.height / 2 },
      });
      const wash = page.getByText('Drop file to paste path');
      await wash.evaluate((element) => { element.style.pointerEvents = 'auto'; });
      return wash;
    },
  },
  {
    name: 'circuit editor',
    open: async (page) => {
      await page.evaluate(async () => {
        const { useUIStore } = await import('../../src/stores/uiStore.ts');
        useUIStore.getState().openCircuitEditor(101);
      });
      return page.getByTestId('circuit-editor-overlay');
    },
  },
];

for (const { name, open } of workspaceLayers) {
  test(`a toast stays above the ${name}`, async ({ page }) => {
    const layer = await open(page);
    await expect(layer).toBeVisible();
    const toast = await showToast(page, 'The provider returned an error. '.repeat(66));
    await expectAbove(toast, layer);
  });
}
