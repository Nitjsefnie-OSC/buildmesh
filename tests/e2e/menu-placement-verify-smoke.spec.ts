import { expect, test, type Locator, type Page } from '@playwright/test';
import { buildInitScript, defaultFixtures } from '../../scripts/ui-mock/tauri-mock.mjs';
import { expandMeshCards } from './utils/state-waits';

const provider = defaultFixtures.list_providers[0];
const providers = Array.from({ length: 12 }, (_, index) => ({
  ...provider, id: `harness-${index}`, label: `Harness ${index}`, harness_id: `harness-${index}`, group_key: `harness-${index}`,
}));

async function boot(page: Page, meshCount: number, size = { width: 1280, height: 640 }) {
  await page.setViewportSize(size);
  await page.addInitScript({ content: buildInitScript({
    ...defaultFixtures,
    acknowledge_pty_output: null,
    list_providers: providers,
    list_meshes: [
      ...defaultFixtures.list_meshes,
      ...Array.from({ length: Math.max(0, meshCount - defaultFixtures.list_meshes.length) }, (_, index) => ({
        ...defaultFixtures.list_meshes[0], id: 100 + index, name: `mesh-${index}`,
      })),
    ],
    list_agent_nodes: defaultFixtures.list_agent_nodes.map(node => ({ ...node, status: 'running' })),
  }) });
  await page.goto('/');
  await expect(page.locator('[data-mesh-card]')).toHaveCount(Math.max(meshCount, 2));
}

async function expectInsideWindow(page: Page, menu: Locator) {
  await expect(menu).toBeVisible();
  const { width, height } = page.viewportSize()!;
  await expect.poll(async () => {
    const box = await menu.boundingBox();
    return box !== null && box.x >= 0 && box.y >= 0 && box.x + box.width <= width && box.y + box.height <= height;
  }, { timeout: 3000 }).toBe(true);
}

function sidebarScroll(card: Locator) {
  return card.evaluate(element => {
    let node = element.parentElement;
    while (node && getComputedStyle(node).overflowY !== 'auto') node = node.parentElement;
    return { top: node!.scrollTop, height: node!.scrollHeight };
  });
}

test('the spawn menu near the bottom of the sidebar leaves the list where it was', async ({ page }) => {
  await boot(page, 14);
  const card = page.locator('[data-mesh-card]').last();
  await card.scrollIntoViewIfNeeded();
  const before = await sidebarScroll(card);
  const toggle = card.getByTestId('spawn-dropdown-toggle');
  await toggle.click();
  const menu = page.locator('[aria-label="Select a provider"][data-dropdown-for]');
  await expectInsideWindow(page, menu);
  expect(await sidebarScroll(card)).toEqual(before);

  await page.keyboard.press('End');
  await expect(page.locator('[data-spawn-id="harness-11"]')).toBeInViewport();
  const scrolled = await menu.evaluate(element => element.scrollTop);
  await page.waitForTimeout(100);
  expect(await menu.evaluate(element => element.scrollTop)).toBe(scrolled);
  expect(await sidebarScroll(card)).toEqual(before);
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(toggle).toBeFocused();
});

test('the terminal menu stays on screen in the bottom-right corner and takes the keyboard', async ({ page }) => {
  await boot(page, 2);
  await expandMeshCards(page);
  await page.locator('[data-session-id="1"]').click();
  const pane = page.locator('[data-node-id="1"]:has(.xterm)');
  await expect(pane).toBeVisible();
  const box = (await pane.boundingBox())!;
  const corner = { x: box.x + box.width - 12, y: box.y + box.height - 12 };
  await page.mouse.click(corner.x, corner.y, { button: 'right' });
  const menu = page.getByRole('menu', { name: 'Terminal actions' });
  await expectInsideWindow(page, menu);
  await expect(menu.getByRole('menuitem', { name: /^Paste/ })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(menu.getByRole('menuitem', { name: /^Select All/ })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(pane.locator('textarea')).toBeFocused();

  await page.mouse.click(corner.x, corner.y, { button: 'right' });
  await menu.getByRole('menuitem', { name: /^Find/ }).click();
  await expect(page.getByPlaceholder('Find...')).toBeFocused();
});

test('submenus of a low node row stay on screen', async ({ page }) => {
  await boot(page, 2);
  await expandMeshCards(page);
  const row = page.locator('[data-session-id]').last();
  const rowBox = (await row.boundingBox())!;
  await page.setViewportSize({ width: 1280, height: Math.ceil(rowBox.y + rowBox.height + 60) });
  await row.click({ button: 'right' });
  await page.getByTestId('regenerate-trigger').hover();
  const picker = page.getByTestId('regenerate-submenu');
  await expectInsideWindow(page, picker);
  await expect.poll(() => picker.evaluate(element => element.contains(document.activeElement))).toBe(true);
  await page.mouse.wheel(0, 100);
  await expect(picker).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(picker).toHaveCount(0);

  await page.locator('[data-mesh-card]').last().locator('[id^="mesh-item-name-"]').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Tools' }).click();
  await expectInsideWindow(page, page.getByRole('menu', { name: 'Tools' }));
});

test('the node header picker stays on screen', async ({ page }) => {
  await boot(page, 2, { width: 900, height: 420 });
  await expandMeshCards(page);
  await page.locator('[data-session-id="1"]').click();
  await page.locator('button[aria-label="Agent node actions"]:visible').first().click();
  await expectInsideWindow(page, page.locator('[data-dropdown-for^="grid-node-kebab-menu"]:has([role="menu"])'));
  await page.getByTestId('grid-regenerate-trigger').hover();
  await expectInsideWindow(page, page.getByTestId('grid-regenerate-submenu'));
});
