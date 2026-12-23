import { test, expect, type Locator, type Page } from '@playwright/test';

test.use({ viewport: { width: 390, height: 760 }, hasTouch: true, isMobile: true });

const createdAt = '2026-06-11T00:00:00Z';
const ISSUE_TITLE = 'Fix the mobile deadline and preserve a long issue title on a narrow phone screen';
const FIRST_MESSAGE = 'Investigate the flaky test in the agent spawn path and explain why it only fails at night';
const responses: Record<string, unknown> = {
  '/api/ws-ticket': { ticket: 'fixture' },
  '/api/meshes': [{ id: 3, name: 'Phone triage', path: '/repo', created_at: createdAt, scratchpad: '', sandbox: false }],
  '/api/meshes/3/issues': {
    items: [{
      number: 42, title: ISSUE_TITLE, body: 'Expanded issue details', url: 'https://github.com/o/r/issues/42',
      state: 'open', labels: ['bug'], blocked_by: [], author: 'octo',
    }],
    completeness: { returned: 1, pages_fetched: 1, complete: true, incomplete_reason: null, reported_total: null },
  },
  '/api/meshes/3/agent-nodes/discover': [{
    session_id: 'abc-001', first_message: FIRST_MESSAGE, branch: 'main', cwd: '/repo', timestamp: createdAt,
    worktree_name: 'wt-flaky', resumable: true, provider: 'anthropic', node_id: null,
  }],
};

test.beforeEach(async ({ page }) => {
  await page.routeWebSocket(/\/ws\/events/, () => {});
  await page.route(url => url.pathname.startsWith('/api/'), route => {
    const { pathname } = new URL(route.request().url());
    return pathname === '/api/session'
      ? route.fulfill({ status: 204 })
      : route.fulfill({ json: responses[pathname] ?? [] });
  });
  await page.goto('/mobile/index.html');
  await page.getByTestId('mesh-actions-3').click();
});

async function pressUntilFocused(page: Page, key: 'Tab' | 'Shift+Tab', target: Locator, presses = 30) {
  for (let index = 0; index < presses; index++) {
    if (await target.evaluate(element => element === document.activeElement)) return;
    await page.keyboard.press(key);
  }
  await expect(target).toBeFocused();
}

async function expectFocusRing(page: Page, card: Locator, target: Locator) {
  const accent = await page.evaluate(() => {
    const sample = document.createElement('span');
    sample.style.color = 'var(--accent)';
    document.body.append(sample);
    const { color } = getComputedStyle(sample);
    sample.remove();
    return color;
  });
  await expect(target).toBeFocused();
  await expect(target).toHaveCSS('outline-style', 'solid');
  await expect(target).toHaveCSS('outline-width', '2px');
  await expect(target).toHaveCSS('outline-color', accent);

  const clippedBy = await target.evaluate((element, cardElement) => {
    const { outlineWidth, outlineOffset } = getComputedStyle(element);
    const reach = parseFloat(outlineWidth) + parseFloat(outlineOffset);
    const control = element.getBoundingClientRect();
    const clipping: string[] = [];
    for (let ancestor = element.parentElement; ancestor && cardElement?.contains(ancestor); ancestor = ancestor.parentElement) {
      const { overflowX, overflowY } = getComputedStyle(ancestor);
      if (overflowX === 'visible' && overflowY === 'visible') continue;
      const box = ancestor.getBoundingClientRect();
      const fits = control.left - reach >= box.left && control.right + reach <= box.right
        && control.top - reach >= box.top && control.bottom + reach <= box.bottom;
      if (!fits) clipping.push((ancestor.cloneNode() as Element).outerHTML);
    }
    return clipping;
  }, await card.elementHandle());
  expect(clippedBy, 'no ancestor should cut off the focus ring').toEqual([]);
}

async function expectNoNestedControls(card: Locator) {
  const nested = await card.evaluate(element => {
    const buttonOrLink = 'button, a[href], [role="button"]';
    return [...element.querySelectorAll(`${buttonOrLink}, input, select, textarea, [tabindex]`)]
      .filter(control => {
        const outer = control.parentElement?.closest(buttonOrLink);
        return outer && element.contains(outer);
      })
      .map(control => control.outerHTML);
  });
  expect(nested, 'no control should sit inside another').toEqual([]);
}

async function checkCard(page: Page, { card, name, actions, openOnly }: {
  card: Locator; name: string; actions: Locator[]; openOnly: Locator;
}) {
  const trigger = page.getByRole('button', { name });
  await expect(card).toBeVisible();
  await expect(openOnly).toHaveCount(0);

  await pressUntilFocused(page, 'Tab', trigger);
  await page.keyboard.press('Enter');
  await expect(openOnly).toBeVisible();
  await expectFocusRing(page, card, trigger);
  await expectNoNestedControls(card);
  await expect(trigger).toHaveAccessibleName(name);
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');

  for (const action of actions) {
    await page.keyboard.press('Tab');
    await expectFocusRing(page, card, action);
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');
  }

  await pressUntilFocused(page, 'Shift+Tab', trigger);
  await page.keyboard.press('Space');
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await expect(openOnly).toHaveCount(0);
  await page.keyboard.press('Enter');
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');

  await card.click({ position: { x: 6, y: 24 } });
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await trigger.click();
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');
  await expect(openOnly).toBeVisible();

  await page.keyboard.press('Tab');
  await pressUntilFocused(page, 'Shift+Tab', trigger);
  await expectFocusRing(page, card, trigger);
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');
}

test('an issue card opens from the keyboard and keeps its actions separate', async ({ page }) => {
  await page.getByTestId('mesh-sheet-issues').click();
  const view = page.getByTestId('issue-view-42');
  await checkCard(page, {
    card: page.getByTestId('issue-42'),
    name: `#42 ${ISSUE_TITLE}`,
    actions: [
      page.getByRole('button', { name: 'Edit tags for issue #42', exact: true }),
      page.getByTestId('issue-spawn-42'),
      page.getByTestId('issue-spawn-42-menu'),
      view,
    ],
    openOnly: view,
  });
});

test('an archive card opens from the keyboard and keeps Resume separate', async ({ page }) => {
  await page.getByTestId('mesh-sheet-discovered-nodes').click();
  const resume = page.getByTestId('node-resume-abc-001');
  await checkCard(page, {
    card: page.getByTestId('node-abc-001'),
    name: FIRST_MESSAGE,
    actions: [resume],
    openOnly: resume,
  });
});
