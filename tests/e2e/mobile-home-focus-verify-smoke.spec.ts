import { test, expect, type Locator, type Page } from '@playwright/test';
import { pressUntilFocused } from './utils/keyboard-focus';

test.use({
  viewport: { width: 390, height: 760 }, deviceScaleFactor: 3, hasTouch: true, isMobile: true,
  contextOptions: { reducedMotion: 'reduce' },
});

const RING_CENTRE = 3;
const CORNER = 12;
const createdAt = '2026-06-11T00:00:00Z';
const agent = (id: number, name: string, status: string) => ({
  id, mesh_id: 1, name, path: '/repo', branch: 'main', provider: 'codex', status,
  cli_session_id: null, created_at: createdAt,
});
const responses: Record<string, unknown> = {
  '/api/ws-ticket': { ticket: 'fixture' },
  '/api/meshes': [{ id: 1, name: 'buildmesh', path: '/repo', created_at: createdAt, scratchpad: '', sandbox: false }],
  '/api/nodes': [agent(1, 'write-tests', 'running'), agent(2, 'bump-deps', 'error')],
};

type Point = { x: number; y: number };

test.beforeEach(async ({ page }) => {
  await page.routeWebSocket(/\/ws\/events/, () => {});
  await page.route(url => url.pathname.startsWith('/api/'), route => {
    const { pathname } = new URL(route.request().url());
    return pathname === '/api/session'
      ? route.fulfill({ status: 204 })
      : route.fulfill({ json: responses[pathname] ?? [] });
  });
  await page.goto('/mobile/index.html');
  await expect(page.getByTestId('node-2')).toBeVisible();
});

async function paintedBox(target: Locator) {
  await target.evaluate(async () => {
    await Promise.allSettled(document.getAnimations().map(animation => animation.finished));
  });
  const { x, y, width, height } = (await target.boundingBox())!;
  const [left, top] = [Math.round(x), Math.round(y)];
  return { x: left, y: top, width: Math.round(x + width) - left, height: Math.round(y + height) - top };
}

async function matchesToken(page: Page, token: string, points: Point[]) {
  const screenshot = (await page.screenshot({ scale: 'device', animations: 'disabled' })).toString('base64');
  return page.evaluate(async ({ screenshot, token, points }) => {
    const image = new Image();
    image.src = `data:image/png;base64,${screenshot}`;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext('2d', { willReadFrequently: true })!;
    const pixel = (x: number, y: number) => [...context.getImageData(x, y, 1, 1).data];
    context.fillStyle = getComputedStyle(document.documentElement).getPropertyValue(token);
    context.fillRect(0, 0, 1, 1);
    const wanted = pixel(0, 0);
    context.drawImage(image, 0, 0);
    return points.map(({ x, y }) =>
      pixel(Math.floor(x * devicePixelRatio), Math.floor(y * devicePixelRatio))
        .every((channel, index) => Math.abs(channel - wanted[index]) <= 2));
  }, { screenshot, token, points });
}

async function expectWholeRing(page: Page, target: Locator, name: string) {
  await expect(target).toBeFocused();
  const { x, y, width, height } = await paintedBox(target);
  const along = (start: number, length: number) =>
    Array.from({ length: Math.floor(length - 2 * CORNER) + 1 }, (_, step) => start + CORNER + step);
  const sides: Record<string, Point[]> = {
    top: along(x, width).map(left => ({ x: left, y: y - RING_CENTRE })),
    right: along(y, height).map(top => ({ x: x + width + RING_CENTRE, y: top })),
    bottom: along(x, width).map(left => ({ x: left, y: y + height + RING_CENTRE })),
    left: along(y, height).map(top => ({ x: x - RING_CENTRE, y: top })),
  };
  const painted: Record<string, string> = {};
  for (const [side, points] of Object.entries(sides)) {
    const matches = await matchesToken(page, '--accent', points);
    painted[side] = `${Math.round(100 * matches.filter(Boolean).length / points.length)}%`;
  }
  expect.soft(painted, `how much of the focus ring is painted around ${name}`)
    .toEqual({ top: '100%', right: '100%', bottom: '100%', left: '100%' });
}

test('each filter shows its whole focus ring beside the pressed one', async ({ page }) => {
  const [needYou, running, all] = ['attention', 'running', 'all'].map(value => page.getByTestId(`summary-${value}`));
  await expect(all).toHaveAttribute('aria-pressed', 'true');
  await pressUntilFocused(page, 'Tab', needYou);
  await expectWholeRing(page, needYou, '"Need you" while "All" is pressed');
  await page.keyboard.press('Tab');
  await expectWholeRing(page, running, '"Running" while "All" is pressed');
  await page.keyboard.press('Tab');
  await expectWholeRing(page, all, '"All" while it is pressed');

  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Enter');
  await expect(running).toHaveAttribute('aria-pressed', 'true');
  await expectWholeRing(page, running, '"Running" while it is pressed');
  await page.keyboard.press('Shift+Tab');
  await expectWholeRing(page, needYou, '"Need you" while "Running" is pressed');
});

test('a failed agent shows its whole focus ring', async ({ page }) => {
  const row = page.getByTestId('node-2');
  await pressUntilFocused(page, 'Tab', row);
  await expectWholeRing(page, row, 'the failed agent');
});

test('a pressed end filter stays inside the rounded corners of the strip', async ({ page }) => {
  const { x, y, width, height } = await paintedBox(page.getByTestId('summary-strip'));
  for (const [value, fromEdge] of [
    ['attention', (inset: number) => x + inset],
    ['all', (inset: number) => x + width - inset],
  ] as const) {
    const filter = page.getByTestId(`summary-${value}`);
    await filter.click();
    await expect(filter).toHaveAttribute('aria-pressed', 'true');
    const outside = [y + 1.5, y + height - 1.5].map(top => ({ x: fromEdge(1.5), y: top }));
    expect(await matchesToken(page, '--bg', outside), `the page shows at both corners beside "${value}"`)
      .toEqual([true, true]);
    const fill = [{ x: fromEdge(40), y: y + height - 6 }];
    expect(await matchesToken(page, '--surface-3', fill), `the fill of "${value}" is drawn`)
      .toEqual([true]);
    const underline = [{ x: fromEdge(40), y: y + height - 2 }];
    expect(await matchesToken(page, '--accent', underline), `the underline of "${value}" is drawn`)
      .toEqual([true]);
    const aboveUnderline = [3.5, 4, 4.5].map(inset => ({ x: fromEdge(inset), y: y + height - 4.5 }));
    expect(await matchesToken(page, '--accent', aboveUnderline), `the underline of "${value}" stays flat at the corner`)
      .toEqual([false, false, false]);
  }
});
