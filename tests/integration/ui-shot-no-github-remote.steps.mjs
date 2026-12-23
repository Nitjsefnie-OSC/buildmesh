import { expect } from '@playwright/test';

const feed = {
  items: [],
  completeness: { returned: 0, pages_fetched: 0, complete: true, incomplete_reason: null, reported_total: null },
  remote_state: 'non_github',
};
const pullsFeed = { ...feed, next_cursor: null };

const settled = (page) => page.waitForFunction(() => document.getAnimations().every((animation) => animation.playState !== 'running'
    || animation.effect?.getTiming().iterations === Infinity));

async function openPhone(page) {
  const replies = {
    '/api/meshes': [{ id: 3, name: 'GitLab project', path: '/repo', created_at: '', scratchpad: '', sandbox: false }],
    '/api/meshes/3/issues': feed,
    '/api/meshes/3/pulls': pullsFeed,
  };
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/session' || path === '/api/ws-ticket') return route.fulfill({ status: 204 });
    return route.fulfill({ json: replies[path] ?? [] });
  });
  await page.goto(`${new URL(page.url()).origin}/mobile/index.html`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('node-list')).toBeVisible();
  await page.getByTestId('mesh-actions-3').click();
}

async function openDesktop(page, mock, tab) {
  await mock.on('get_repo_issues', feed);
  await mock.on('get_repo_pulls', pullsFeed);
  await mock.on('get_github_url_for_mesh', null);
  await page.locator('#mesh-item-name-1').click();
  await page.evaluate(async name => {
    const { useUIStore } = await import('../../src/stores/uiStore.ts');
    useUIStore.getState().openProbeTab(name);
  }, tab);
  const panel = page.getByRole('region', { name: 'Probe panel' });
  await expect(panel.getByText('No GitHub remote', { exact: true })).toBeVisible();
}

const shots = {
  'phone-issues': async ({ page }) => {
    await openPhone(page);
    await page.getByTestId('mesh-sheet-issues').click();
    await expect(page.getByTestId('issues-empty')).toBeVisible();
  },
  'phone-pulls': async ({ page }) => {
    await openPhone(page);
    await page.getByTestId('mesh-sheet-pulls').click();
    await expect(page.getByRole('region', { name: 'Pull requests' })).toBeVisible();
    await expect(page.getByText('Loading pull requests…')).toHaveCount(0);
  },
  'desktop-issues': ({ page, mock }) => openDesktop(page, mock, 'issues'),
  'desktop-pulls': ({ page, mock }) => openDesktop(page, mock, 'pulls'),
};

export default async function (deps) {
  const shot = shots[process.env.NO_REMOTE_SHOT];
  if (!shot) throw new Error(`Set NO_REMOTE_SHOT to one of: ${Object.keys(shots).join(', ')}`);
  await shot(deps);
  await settled(deps.page);
}
