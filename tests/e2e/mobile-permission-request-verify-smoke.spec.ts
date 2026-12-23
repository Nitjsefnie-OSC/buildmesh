import { test, expect } from '@playwright/test';

test.use({ viewport: { width: 360, height: 760 }, hasTouch: true, isMobile: true });

const LAST_WORD = '--force-with-lease';
const REQUEST = `Run: ${[
  'git -C packages/desktop fetch origin main',
  'git -C packages/desktop rebase origin/main',
  'npm --prefix packages/desktop run lint -- --max-warnings 0',
  'npm --prefix packages/desktop run test -- --reporter=dot',
  `git -C packages/desktop push origin HEAD:refs/heads/feature/one ${LAST_WORD}`,
].join(' && ')}`;

const createdAt = '2026-06-11T00:00:00Z';
const responses: Record<string, unknown> = {
  '/api/ws-ticket': { ticket: 'fixture' },
  '/api/meshes': [{ id: 1, name: 'buildmesh', path: '/repo', created_at: createdAt, scratchpad: '', sandbox: false }],
  '/api/nodes': [{
    id: 3, mesh_id: 1, name: 'publish-previews', path: '/repo', branch: 'feature/one',
    provider: 'codex', status: 'awaiting_input', cli_session_id: null, created_at: createdAt,
    lifecycle: {
      session_id: 3, provider: 'codex', kind: 'permission_requested', status: 'awaiting_input',
      message: 'agent is waiting for input', provider_event: 'PermissionRequest', provider_session_id: null,
      completion_reason: null, transcript_path: null, timestamp: createdAt, signal_health: 'ok',
      semantic_turn: { node_id: 3, kind: 'command_confirmation', description: REQUEST },
    },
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
  await page.getByTestId('open-settings').click();
  await page.getByLabel('Text size').fill('150');
  await expect(page.getByTestId('settings-text-size-value')).toHaveText('150%');
  await page.getByRole('button', { name: 'Back' }).click();
});

test('a long permission request is readable to its end above both chips', async ({ page }) => {
  const card = page.getByTestId('attn-card-3');
  await expect(card.getByTestId('attn-prompt-3')).toHaveText(REQUEST);
  await card.getByTestId('attn-approve-3').scrollIntoViewIfNeeded();
  await expect(card.getByTestId('attn-approve-3')).toBeInViewport();
  await expect(card.getByTestId('attn-reject-3')).toBeInViewport();

  const { end, box, approve, reject, endIsPainted } = await card.evaluate((element, lastWord) => {
    const byTestId = (id: string) => element.querySelector(`[data-testid="${id}"]`)!;
    const rectOf = (target: Element) => target.getBoundingClientRect().toJSON() as DOMRect;
    const prompt = byTestId('attn-prompt-3');
    const text = prompt.firstChild as Text;
    const range = document.createRange();
    range.setStart(text, text.length - lastWord.length);
    range.setEnd(text, text.length);
    const lastLine = [...range.getClientRects()].at(-1)!;
    const hit = document.elementFromPoint(
      lastLine.left + lastLine.width / 2,
      lastLine.top + lastLine.height / 2,
    );
    return {
      end: lastLine.toJSON() as DOMRect,
      box: rectOf(prompt),
      approve: rectOf(byTestId('attn-approve-3')),
      reject: rectOf(byTestId('attn-reject-3')),
      endIsPainted: hit === prompt,
    };
  }, LAST_WORD);

  expect(end.bottom, 'the last line should be inside the request box').toBeLessThanOrEqual(box.bottom + 1);
  expect(end.right, 'the last line should not run past the request box').toBeLessThanOrEqual(box.right + 1);
  expect(endIsPainted, 'nothing should clip or cover the last word').toBe(true);
  expect(box.bottom, 'the request should end above Approve').toBeLessThanOrEqual(approve.top);
  expect(box.bottom, 'the request should end above Reject').toBeLessThanOrEqual(reject.top);
});
