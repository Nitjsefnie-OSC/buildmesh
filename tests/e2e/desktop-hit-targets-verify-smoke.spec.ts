import { test, expect, type Locator, type Page } from '@playwright/test';
import { buildInitScript, defaultFixtures } from '../../scripts/ui-mock/tauri-mock.mjs';
import { openSettingsFromTitleBar } from './utils/title-bar';

test.use({ reducedMotion: 'reduce' });

const [node] = defaultFixtures.list_agent_nodes;
const fixtures = {
  ...defaultFixtures,
  list_agent_nodes: [1, 2, 3, 4].map(id => ({
    ...node, id, mesh_id: 1, name: `agent-${id}`, worktree_name: `agent-${id}`, status: 'running', position: id - 1,
  })),
  get_open_pr_for_node: {
    pr: {
      number: 42, url: 'https://github.com/owner/repo/pull/42', title: 'A pull request', draft: false,
      head_ref: 'topic', head_sha: '', head_repo_owner: '', head_repo_clone_url: '',
    },
    remote_state: 'github',
  },
};

async function open(page: Page, width: number, scale = 100) {
  await page.setViewportSize({ width, height: 900 });
  await page.addInitScript(buildInitScript(fixtures));
  await page.addInitScript(value => localStorage.setItem('buildmesh.text-scale', String(value)), scale);
  await page.goto('/');
  await expect(page.getByRole('separator', { name: 'Resize row 1 of 2' })).toBeVisible();
}

async function expectTarget(target: Locator) {
  await expect(target).toBeVisible();
  const reached = await target.evaluate(async element => {
    await Promise.all(document.getAnimations().map(animation => animation.finished.catch(() => undefined)));
    const box = element.getBoundingClientRect();
    const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
    return [[0, 0], [-11.5, 0], [11.5, 0], [0, -11.5], [0, 11.5]]
      .map(([dx, dy]) => element.contains(document.elementFromPoint(x + dx, y + dy)));
  });
  expect(reached, `${target}`).toEqual([true, true, true, true, true]);
}

for (const width of [900, 1440]) {
  for (const scale of [100, 150]) {
    test(`compact controls are 24px targets at ${width}px and ${scale}%`, async ({ page }) => {
      await open(page, width, scale);
      await page.evaluate(async () => {
        const { useNodeActivityStore } = await import('../../src/stores/nodeActivityStore.ts');
        useNodeActivityStore.getState().openUtility(1, 1, 'terminal');
        const { addToast } = await import('../../src/stores/toastStore.ts');
        addToast('Mesh', 'Something failed', 'error');
      });

      await expectTarget(page.getByRole('button', { name: 'Dismiss notification' }));
      await page.getByRole('button', { name: 'Dismiss notification' }).click();
      await expectTarget(page.getByRole('button', { name: /^Close Terminal/ }));
      await expectTarget(page.getByTestId('pr-pill-trigger').first());

      await page.getByTestId('titlebar-inspector').click();
      await expectTarget(page.getByRole('button', { name: 'Close panel' }));
      for (const tab of await page.getByRole('tablist', { name: 'Probe destinations' }).getByRole('tab').all()) await expectTarget(tab);
      await page.evaluate(async () => {
        const { useUIStore } = await import('../../src/stores/uiStore.ts');
        useUIStore.getState().openProbeTab('overlaps');
      });
      await page.getByRole('list', { name: 'Inspect Mesh' }).getByRole('button', { name: 'buildmesh' }).click();
      await expectTarget(page.getByRole('button', { name: 'Refresh overlaps' }));

      await openSettingsFromTitleBar(page);
      await expectTarget(page.getByRole('dialog').getByRole('button', { name: /^Close/ }).first());
    });
  }

  test(`dividers have a 10px grab area at ${width}px`, async ({ page }) => {
    await open(page, width);
    await page.getByTestId('titlebar-inspector').click();
    for (const [name, axis] of [
      ['Resize sidebar', 'x'], ['Resize probe panel', 'x'], ['Resize column 1 of 2 in row 1', 'x'], ['Resize row 1 of 2', 'y'],
    ]) {
      const divider = page.getByRole('separator', { name });
      await divider.evaluate(element => element.scrollIntoView({ block: 'center', inline: 'center' }));
      const reached = await divider.evaluate((element, along) => {
        const box = element.getBoundingClientRect();
        return [-4.5, 0, 4.5].map(offset => element.contains(along === 'x'
          ? document.elementFromPoint(box.x + box.width / 2 + offset, box.y + box.height / 4)
          : document.elementFromPoint(box.x + box.width / 4, box.y + box.height / 2 + offset)));
      }, axis);
      expect(reached, name).toEqual([true, true, true]);
    }
  });

  test(`the wordmark keeps the gap of its cluster at ${width}px`, async ({ page }) => {
    await open(page, width);
    const gap = await page.getByTestId('shell-mode-toggle').evaluate(toggle => {
      const wordmark = toggle.parentElement!.previousElementSibling!;
      return toggle.getBoundingClientRect().left - wordmark.getBoundingClientRect().right;
    });
    expect(gap).toBeCloseTo(8, 0);
  });
}
