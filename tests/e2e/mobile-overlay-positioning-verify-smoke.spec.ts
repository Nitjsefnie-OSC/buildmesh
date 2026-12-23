import { readFileSync } from 'node:fs';
import { test, expect, type Locator, type Page, type WebSocketRoute } from '@playwright/test';

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

const wire = (name: string) => JSON.parse(readFileSync(
  new URL(`../../android/app/src/test/resources/mobile-wire/${name}.json`, import.meta.url), 'utf8',
));
const [node] = wire('nodes');
const pullsFeed = wire('pulls_feed');
const [pull] = pullsFeed.items;
const ONE_LINE_TOAST_MAX_PX = 50;

type Reply = { status?: number; json: unknown } | 'unreachable';
type Server = { replies: Record<string, Reply>; events: WebSocketRoute | null };
let server: Server;

test.beforeEach(async ({ page }) => {
  server = {
    events: null,
    replies: {
      '/api/ws-ticket': { json: wire('ws_ticket') },
      '/api/meshes': { json: wire('meshes') },
      '/api/nodes': { json: Array.from({ length: 20 }, (_, index) => ({ ...node, id: node.id + index, name: `Agent ${index + 1}` })) },
      '/api/providers': { json: wire('providers') },
      '/api/usage': { json: wire('usage') },
      '/api/gh/auth': { json: wire('gh_auth') },
      '/api/nodes/create': { json: wire('create_node_outcome_start_failed') },
      [`/api/agents/${node.id}/git/branch`]: { json: { branch: pull.head_ref } },
      [`/api/agents/${node.id}/git/summary`]: { json: { total: 0, added: 0, modified: 0, deleted: 0 } },
      [`/api/meshes/${node.mesh_id}/pr/source`]: { json: { ...wire('pr_source'), head_branch: pull.head_ref } },
      [`/api/meshes/${node.mesh_id}/pr`]: { json: { ...wire('create_pr_result'), head_branch: pull.head_ref, url: pull.url } },
      [`/api/meshes/${node.mesh_id}/pulls`]: {
        json: { ...pullsFeed, items: [{ ...pull, mergeable: true, mergeable_state: 'clean' }] },
      },
    },
  };
  await page.routeWebSocket(/\/ws\/events/, socket => { server.events = socket; });
  await page.route(url => url.pathname.startsWith('/api/'), route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/session') return route.fulfill({ status: 204 });
    const reply = server.replies[pathname] ?? { json: [] };
    return reply === 'unreachable' ? route.abort('connectionrefused') : route.fulfill(reply);
  });
  await page.goto('/mobile/index.html');
  await expect(page.getByTestId('node-list')).toBeVisible();
});

async function refetchNodes(page: Page) {
  await expect.poll(() => server.events, 'the list should open its events socket').not.toBeNull();
  const refetch = page.waitForRequest(request => new URL(request.url()).pathname === '/api/nodes');
  server.events!.send(JSON.stringify({ type: 'attention-cleared', session_id: node.id }));
  await refetch;
}

async function setTextSize(page: Page, percent: number) {
  await page.getByTestId('open-settings').click();
  await page.getByLabel('Text size').fill(String(percent));
  await expect(page.getByTestId('settings-text-size-value')).toHaveText(`${percent}%`);
  await page.getByRole('button', { name: 'Back' }).click();
  await expect(page.getByTestId('node-list')).toBeVisible();
}

async function showStaleNotice(page: Page) {
  server.replies['/api/nodes'] = { status: 503, json: { error: 'disk I/O error' } };
  await refetchNodes(page);
  return page.getByTestId('stale-notice');
}

async function showCreateError(page: Page) {
  await page.getByTestId(`mesh-actions-${node.mesh_id}`).click();
  await page.getByTestId(`new-node-${node.mesh_id}`).click();
  await page.getByTestId('provider-terminal').click();
  return page.getByTestId('create-error');
}

async function createPullRequest(page: Page) {
  await page.getByRole('button', { name: /^Agent 1\b/ }).click();
  await page.getByRole('button', { name: 'Review changes' }).click();
  await page.getByTestId('open-create-pr').click();
  await page.getByTestId('pr-title').fill('Fix deadline');
  await page.getByTestId('pr-submit').click();
  await expect(page.getByTestId('create-pr-sheet')).toHaveCount(0);
  return page.getByTestId('pr-success-toast');
}

async function backToList(page: Page) {
  await page.getByTestId('changes-back').click();
  await page.getByRole('button', { name: 'Back' }).click();
  await expect(page.getByTestId('node-list')).toBeVisible();
}

async function showPrToast(page: Page) {
  const toast = await createPullRequest(page);
  await backToList(page);
  return toast;
}

const toasts = [
  { name: 'stale notice', show: showStaleNotice },
  { name: 'create error', show: showCreateError },
  { name: 'PR-created toast', show: showPrToast },
];

async function settledBox(target: Locator) {
  await target.evaluate(async element => {
    const screen = element.closest('.screen') ?? element;
    await Promise.all(screen.getAnimations({ subtree: true })
      .filter(animation => animation.effect?.getComputedTiming().iterations !== Infinity)
      .map(animation => animation.finished));
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  return (await target.boundingBox())!;
}

function paintedOver(target: Locator, selector: string) {
  return target.evaluate((element, owner) => {
    const { left, top, width, height } = element.getBoundingClientRect();
    const steps = [0.02, 0.25, 0.5, 0.75, 0.98];
    return steps.every(x => steps.every(y =>
      document.elementFromPoint(left + width * x, top + height * y)?.closest(owner)));
  }, selector);
}

async function expectToastAboveNav(page: Page, toast: Locator) {
  const box = await settledBox(toast);
  const nav = (await page.getByRole('navigation', { name: 'Main navigation' }).boundingBox())!;
  expect(box.y + box.height, 'the toast should end above the bottom navigation').toBeLessThanOrEqual(nav.y);
  expect(await paintedOver(toast, '.toast'), 'nothing should cover the toast').toBe(true);
}

for (const { name, show } of toasts) {
  for (const percent of [100, 150]) {
    test(`the ${name} stays above the bottom navigation at ${percent}% text`, async ({ page }) => {
      if (percent !== 100) await setTextSize(page, percent);
      await expectToastAboveNav(page, await show(page));
    });
  }

  test(`a sheet covers the ${name}`, async ({ page }) => {
    const toast = await show(page);
    await expect(toast).toBeVisible();
    await page.getByTestId(`mesh-actions-${node.mesh_id}`).click();
    await settledBox(page.getByRole('dialog'));
    expect(await paintedOver(toast, '.sheet-wrap'), 'the sheet should cover the toast').toBe(true);
  });

  test(`the ${name} is dismissed from a 44px target`, async ({ page }) => {
    const toast = await show(page);
    await settledBox(toast);
    const dismiss = toast.getByRole('button', { name: 'Dismiss', exact: true });
    const box = (await dismiss.boundingBox())!;
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(await paintedOver(dismiss, 'button[aria-label="Dismiss"]'), 'the whole target should be tappable').toBe(true);
    await page.touchscreen.tap(box.x + 2, box.y + box.height - 2);
    await expect(toast).toHaveCount(0);
  });
}

test('the PR-created toast follows the screen it is shown on', async ({ page }) => {
  const toast = await createPullRequest(page);
  const withoutNav = await settledBox(toast);
  expect(withoutNav.y + withoutNav.height, 'a screen without navigation keeps the toast at its bottom edge').toBe(844 - 16);
  expect(withoutNav.height, 'a one-line toast should stay compact').toBeLessThanOrEqual(ONE_LINE_TOAST_MAX_PX);

  await page.getByTestId('changes-back').click();
  await page.getByRole('button', { name: 'Squash and merge' }).click();
  await settledBox(page.getByRole('dialog', { name: 'Confirm squash merge' }));
  expect(await paintedOver(toast, '.sheet-wrap'), 'the merge sheet should cover the toast').toBe(true);
  await page.getByRole('button', { name: 'Cancel' }).click();

  await page.getByRole('button', { name: 'Back' }).click();
  await expect(page.getByTestId('node-list')).toBeVisible();
  await expectToastAboveNav(page, toast);
  await page.getByRole('button', { name: 'Usage', exact: true }).click();
  await expect(page.getByText('Pro plan').first()).toBeVisible();
  await expectToastAboveNav(page, toast);

  await page.getByRole('button', { name: 'Agents', exact: true }).click();
  await expect(page.getByTestId('node-list')).toBeVisible();
  server.replies['/api/nodes'] = 'unreachable';
  await refetchNodes(page);
  await expect(page.getByTestId('offline-overlay')).toBeVisible();
  expect(await paintedOver(toast, '[data-testid="offline-overlay"]'), 'the offline overlay should cover the toast').toBe(true);
});

test('the pull indicator stays between the app bar and the list', async ({ page }) => {
  const list = page.getByTestId('node-list');
  const indicator = page.getByTestId('pull-indicator');
  const strip = page.getByTestId('summary-strip');
  const search = page.getByRole('searchbox', { name: 'Search agents' });
  const appBar = page.locator('.appbar');
  const atRest = await settledBox(strip);

  const expectIndicatorInItsOwnSpace = async () => {
    const box = await settledBox(indicator);
    const bar = (await appBar.boundingBox())!;
    expect(box.y, 'the indicator should start below the app bar').toBeGreaterThanOrEqual(bar.y + bar.height);
    for (const [name, content] of [['list', list], ['summary strip', strip], ['search field', search]] as const) {
      expect(box.y + box.height, `the indicator should end above the ${name}`).toBeLessThanOrEqual((await content.boundingBox())!.y);
    }
    return box;
  };

  const cdp = await page.context().newCDPSession(page);
  const start = { x: 195, y: 400 };
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [start] });
  const tops: number[] = [];
  for (let distance = 20; distance <= 190; distance += 10) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ ...start, y: start.y + distance }] });
    tops.push((await settledBox(strip)).y);
    if (await indicator.isVisible()) await expectIndicatorInItsOwnSpace();
  }
  await expect(indicator).toHaveText('Release to refresh');
  const steps = tops.slice(1).map((top, index) => top - tops[index]);
  expect(Math.max(...steps), 'the list should follow the finger without a jump').toBeLessThanOrEqual(5);
  expect(Math.min(...steps), 'the list should never move back during the pull').toBeGreaterThanOrEqual(0);

  let answer!: () => void;
  const answered = new Promise<void>(resolve => { answer = resolve; });
  await page.route('**/api/nodes', async route => {
    await answered;
    await route.fallback();
  });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await expect(indicator.getByLabel('Loading')).toBeVisible();
  const refreshing = await expectIndicatorInItsOwnSpace();

  await list.evaluate(element => { element.scrollTop = 200; });
  expect(await settledBox(indicator), 'the indicator should not scroll with the list').toEqual(refreshing);
  await list.evaluate(element => { element.scrollTop = 0; });

  answer();
  await expect(indicator).toHaveCount(0);
  expect(await settledBox(strip), 'the list should return to its place').toEqual(atRest);
});
