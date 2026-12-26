import { test, expect } from '@playwright/test';
import { buildInitScript, defaultFixtures } from '../../scripts/ui-mock/tauri-mock.mjs';

type Box = { x: number; y: number; width: number; height: number };
type Call = { cmd: string; args: { bounds: Box; cutouts: Box[] } };

test('a tooltip over a Browser page cuts a hole in it instead of hiding it', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.addInitScript({ content: buildInitScript(defaultFixtures) });
  await page.goto('/');
  const item = page.locator('[data-session-item]').first();
  await expect(item).toBeVisible();
  await page.evaluate(async () => {
    const target = window as unknown as {
      pageCalls: unknown[];
      __TAURI_INTERNALS__: { invoke: (cmd: string, ...rest: unknown[]) => unknown };
    };
    target.pageCalls = [];
    const invoke = target.__TAURI_INTERNALS__.invoke;
    target.__TAURI_INTERNALS__.invoke = (cmd, ...rest) => {
      if (cmd === 'show_browser' || cmd === 'hide_browser') target.pageCalls.push({ cmd, args: rest[0] });
      return invoke(cmd, ...rest);
    };
    const load = new Function('path', 'return import(path)') as (path: string) => Promise<any>;
    const { useAgentNodeStore } = await load('/src/stores/agentNodeStore.ts');
    const { openBrowserTab } = await load('/src/lib/browserTabs.ts');
    openBrowserTab(useAgentNodeStore.getState().nodeIds[0], 'https://example.com/');
  });
  const calls = () => page.evaluate(() => (window as unknown as { pageCalls: Call[] }).pageCalls);
  await expect.poll(async () => (await calls()).at(-1)?.cmd).toBe('show_browser');
  const before = (await calls()).at(-1)!;
  expect(before.args.cutouts).toEqual([]);
  const settled = (await calls()).length;

  await item.hover();
  const tooltip = page.getByRole('tooltip');
  await expect(tooltip).toBeVisible();
  await expect.poll(async () => {
    const latest = (await calls()).at(-1);
    const tip = await tooltip.boundingBox();
    const hole = latest?.cmd === 'show_browser' ? latest.args.cutouts[0] : undefined;
    if (!tip || !hole) return Number.POSITIVE_INFINITY;
    return Math.max(
      Math.abs((hole.x + hole.width) * 1280 - (tip.x + tip.width)),
      Math.abs((hole.y + hole.height) * 900 - (tip.y + tip.height)),
    );
  }).toBeLessThan(0.5);
  const shown = (await calls()).at(-1)!;
  expect(shown.cmd).toBe('show_browser');
  expect(shown.args.cutouts).toHaveLength(1);
  expect(shown.args.bounds).toEqual(before.args.bounds);

  await page.mouse.move(700, 5);
  await expect(tooltip).toHaveCount(0);
  await expect.poll(async () => (await calls()).at(-1)?.args.cutouts?.length).toBe(0);
  expect((await calls()).slice(settled).map(call => call.cmd)).not.toContain('hide_browser');
});
