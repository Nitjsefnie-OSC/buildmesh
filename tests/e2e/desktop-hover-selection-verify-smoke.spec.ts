import { expect, test, type Locator, type Page } from '@playwright/test';
import { buildInitScript, defaultFixtures } from '../../scripts/ui-mock/tauri-mock.mjs';
import { paintedContrast } from './utils/painted-contrast';
import { openSettingsFromTitleBar } from './utils/title-bar';

const COLOURS = {
  dark: { cardHover: 'rgb(33, 33, 42)', overlay: 'rgb(28, 28, 36)', selection: 'rgb(26, 42, 58)' },
  light: { cardHover: 'rgb(235, 235, 237)', overlay: 'rgb(255, 255, 255)', selection: 'rgb(204, 232, 255)' },
} as const;

type Theme = keyof typeof COLOURS;

const TRANSPARENT = 'rgba(0, 0, 0, 0)';
const TEXT_CONTRAST = 4.5;
const GLYPH_CONTRAST = 3;

const [runningNode, waitingNode, idleNode] = defaultFixtures.list_agent_nodes;

const fixtures = {
  ...defaultFixtures,
  get_node_glance: { transcript: null },
  mesh_room_list: [],
  mesh_room_post: { changed: false, dropped: [] },
  companion_get_active_task: null,
  get_worktree_close_safety: { worktree_path: null, has_uncommitted: false, has_unpushed: false, is_detached: false },
  list_agent_nodes: [runningNode, waitingNode, { ...idleNode, id: 4, mesh_id: 1, name: 'ship-the-fix', status: 'ready', position: 2 }, idleNode],
  get_repo_issues: {
    ...defaultFixtures.get_repo_issues,
    items: [{
      number: 12, title: 'Terminal goes blank after a resize', body: 'Resize the window twice.', url: 'https://github.com/octo/api/issues/12',
      state: 'open', labels: ['bug'], blocked_by: [13], author: 'octocat',
    }, {
      number: 13, title: 'Keep the scroll position', body: '', url: 'https://github.com/octo/api/issues/13',
      state: 'open', labels: [], blocked_by: [], author: 'octocat',
    }],
  },
  get_repo_pulls: {
    ...defaultFixtures.get_repo_pulls,
    items: [{
      number: 21, title: 'Repaint after a resize', body: 'Repaints the grid.', url: 'https://github.com/octo/api/pull/21',
      state: 'open', draft: false, head_ref: 'repaint', head_sha: 'a'.repeat(40), head_repo_owner: 'octo',
      head_repo_clone_url: 'https://github.com/octo/api.git', author: 'octocat', mergeable: true, mergeable_state: 'clean',
      checks_state: null, review_decision: null,
    }],
  },
  node_changed_files: {
    files: [
      { path: 'src/changed.ts', status: 'modified', additions: 3, deletions: 2 },
      { path: 'src/new.ts', status: 'added', additions: 5, deletions: 0 },
      { path: 'src/old.ts', status: 'deleted', additions: 0, deletions: 7 },
    ],
    total: 3,
    summary: { total: 3, added: 1, modified: 1, deleted: 1 },
  },
};

async function openApp(page: Page, theme: Theme) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(buildInitScript(fixtures));
  await page.addInitScript(value => localStorage.setItem('buildmesh.theme', value), theme);
  await page.goto('/');
  await expect(meshHeader(page, 1)).toBeVisible();
}

const meshHeader = (page: Page, id: number) => page.locator(`[data-mesh-card="${id}"] > div`).first();

function paintedColour(target: Locator, property: 'backgroundColor' | 'color' = 'backgroundColor') {
  return target.evaluate((element, read) => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const context = canvas.getContext('2d', { willReadFrequently: true })!;
    const layers = [getComputedStyle(element)[read]];
    for (let layer = read === 'color' ? element : element.parentElement; layer; layer = layer.parentElement) {
      layers.unshift(getComputedStyle(layer).backgroundColor);
    }
    for (const colour of layers) {
      context.fillStyle = colour;
      context.fillRect(0, 0, 1, 1);
    }
    return [...context.getImageData(0, 0, 1, 1).data].slice(0, 3);
  }, property);
}

function contrast(...colours: [number[], number[]]) {
  const [darker, lighter] = colours.map(colour => {
    const [red, green, blue] = colour.map(channel => channel / 255)
      .map(channel => (channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4));
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  }).sort((left, right) => left - right);
  return (lighter + 0.05) / (darker + 0.05);
}

async function settled(target: Locator) {
  await target.evaluate(element => Promise.all(
    [element, ...element.querySelectorAll('*')].flatMap(node => node.getAnimations())
      .filter(animation => animation instanceof CSSTransition).map(animation => animation.finished.catch(() => undefined)),
  ));
}

interface Rows {
  ground: Locator;
  selected: Locator;
  unselected: Locator;
  selectedFill?: Locator;
}

async function expectRowStates(page: Page, theme: Theme, { ground, selected, unselected, selectedFill = selected }: Rows) {
  const { cardHover, selection } = COLOURS[theme];
  await page.mouse.move(0, 0);
  await expect(unselected).toHaveCSS('background-color', TRANSPARENT);
  await expect(selectedFill).toHaveCSS('background-color', selection);

  await selected.hover();
  await settled(selected);
  const painted = await paintedColour(selected);
  expect(painted, 'the selected row keeps its fill while hovered').toEqual(selection.match(/\d+/g)!.map(Number));

  await unselected.hover();
  await expect(unselected).toHaveCSS('background-color', cardHover);
  const behind = await paintedColour(ground);
  expect(contrast(painted, behind), 'the selected row is stronger than a hovered one')
    .toBeGreaterThan(contrast(await paintedColour(unselected), behind));
}

async function openProbeTab(page: Page, tab: 'issues' | 'pulls' | 'review') {
  await page.evaluate(async name => {
    const { useUIStore } = await import('../../src/stores/uiStore.ts');
    useUIStore.getState().openProbeTab(name);
  }, tab);
}

async function expectTextReadable(row: Locator, theme: Theme, fill: 'cardHover' | 'selection' = 'cardHover') {
  await row.hover({ position: { x: 6, y: 6 } });
  await expect(row).toHaveCSS('background-color', COLOURS[theme][fill]);
  await settled(row);
  const texts = await row.locator('xpath=.//*[text()[normalize-space()]]').all();
  expect(texts.length).toBeGreaterThan(0);
  for (const text of texts) {
    if (!await text.isVisible()) continue;
    const content = await text.textContent() ?? '';
    expect(contrast(await paintedColour(text, 'color'), await paintedColour(text)), content)
      .toBeGreaterThanOrEqual(/^\s*[▸▾]\s*$/.test(content) ? GLYPH_CONTRAST : TEXT_CONTRAST);
  }
}

async function expectGlyphReadable(glyph: Locator, property: 'backgroundColor' | 'color', row: Locator) {
  expect(contrast(await paintedColour(glyph, property), await paintedColour(row))).toBeGreaterThanOrEqual(GLYPH_CONTRAST);
}

for (const theme of ['dark', 'light'] as const) {
  test.describe(`in the ${theme} theme`, () => {
    test('the selected mesh header is stronger than a hovered one', async ({ page }) => {
      await openApp(page, theme);
      await page.locator('#mesh-item-name-1').click();
      const selected = meshHeader(page, 1);
      const unselected = meshHeader(page, 2);
      await expectRowStates(page, theme, { ground: page.locator('[data-mesh-card="2"]'), selected, unselected });

      await selected.getByRole('button', { name: 'Hide agents for buildmesh' }).click();
      const dots = selected.locator('[data-mesh-status-line] [aria-hidden="true"]');
      await expect(dots).toHaveCount(3);
      for (const dot of await dots.all()) await expectGlyphReadable(dot, 'backgroundColor', selected);
    });

    test('a control inside a hovered row still shows its own hover', async ({ page }) => {
      await openApp(page, theme);
      const header = meshHeader(page, 2);
      const expand = header.getByRole('button', { name: 'Show agents for playground' });
      await expand.hover();
      await expect(header).toHaveCSS('background-color', COLOURS[theme].cardHover);
      await expect(expand).not.toHaveCSS('background-color', TRANSPARENT);
      await expect(expand).not.toHaveCSS('background-color', COLOURS[theme].cardHover);

      await page.locator('#mesh-item-name-1').click();
      const selected = meshHeader(page, 1);
      const collapse = selected.getByRole('button', { name: 'Hide agents for buildmesh' });
      await collapse.hover();
      await expect(collapse).toHaveCSS('background-color', COLOURS[theme].overlay);
      await expect(selected).toHaveCSS('background-color', COLOURS[theme].selection);

      await openProbeTab(page, 'issues');
      const row = page.locator('[data-issue-row="12"]');
      for (const control of ['spawn-default', 'spawn-dropdown-toggle']) {
        const button = row.getByTestId(control);
        await button.hover();
        await expect(row).toHaveCSS('background-color', COLOURS[theme].cardHover);
        await expect(button).not.toHaveCSS('background-color', TRANSPARENT);
        await expect(button).not.toHaveCSS('background-color', COLOURS[theme].cardHover);
      }

      const picker = row.getByTestId('spawn-dropdown-toggle');
      await picker.click();
      await expect(picker).toHaveAttribute('aria-expanded', 'true');
      await row.hover({ position: { x: 20, y: 12 } });
      await expect(row).toHaveCSS('background-color', COLOURS[theme].cardHover);
      await expect(picker).toHaveCSS('background-color', COLOURS[theme].overlay);
      await picker.focus();
      await page.mouse.move(0, 0);
      await expect(row).toHaveCSS('background-color', COLOURS[theme].cardHover);
      await expect(picker).toHaveCSS('background-color', COLOURS[theme].overlay);
    });

    test('text stays readable on a hovered Probe row', async ({ page }) => {
      await openApp(page, theme);
      await page.locator('#mesh-item-name-1').click();
      await openProbeTab(page, 'issues');
      const issue = page.locator('[data-issue-row="12"]');
      await expect(issue.locator('[data-blocked-by]')).toBeVisible();
      await expectTextReadable(issue, theme);
      const title = issue.getByRole('link', { name: 'Terminal goes blank after a resize' });
      await title.hover();
      await settled(title);
      expect(contrast(await paintedColour(title, 'color'), await paintedColour(title))).toBeGreaterThanOrEqual(TEXT_CONTRAST);

      await openProbeTab(page, 'pulls');
      const pull = page.locator('[data-pr-row="21"]');
      await pull.getByRole('button', { name: 'Merge pull request #21' }).click();
      const confirm = pull.getByRole('button', { name: /confirm squash merge/i });
      await expect(confirm).toBeVisible();
      await expectTextReadable(pull, theme);
      await page.evaluate(() => {
        const mock = (window as unknown as { __BUILDMESH_MOCK__: { on: (command: string, response: () => never) => void } }).__BUILDMESH_MOCK__;
        mock.on('merge_pr', () => { throw new Error('The merge was refused.'); });
      });
      await confirm.click();
      await expect(pull.getByRole('alert')).toContainText('The merge was refused.');
      await expectTextReadable(pull, theme);
    });

    test('text stays readable on a hovered and on the selected changed file', async ({ page }) => {
      await openApp(page, theme);
      await page.locator('#mesh-item-name-1').click();
      await page.locator('#node-item-name-1').click();
      await openProbeTab(page, 'review');
      const files = page.getByRole('button', { name: /in the center diff overlay/ });
      await expect(files).toHaveCount(3);
      for (const file of await files.all()) await expectTextReadable(file, theme);
      for (const file of await files.all()) {
        await file.click();
        await expectTextReadable(file, theme, 'selection');
      }
    });

    test('the selected roster row is stronger than a hovered one', async ({ page }) => {
      await openApp(page, theme);
      await page.getByRole('button', { name: 'Open the Channel for buildmesh', exact: true }).click();
      const header = meshHeader(page, 1);
      const channel = header.getByRole('button', { name: 'Open the Channel for buildmesh', exact: true });
      await expect(channel).toHaveAttribute('aria-pressed', 'true');
      await page.locator('#mesh-item-name-1').hover();
      await settled(channel);
      await expect(header).toHaveCSS('background-color', COLOURS[theme].selection);
      await expect(channel).toHaveCSS('background-color', COLOURS[theme].cardHover);

      const roster = page.getByRole('complementary', { name: 'Mesh team' });
      const member = (name: string) => roster.getByRole('button', { name: `Conversation with ${name}`, exact: true });
      const listItem = (id: number) => page.getByTestId(`chat-roster-node-${id}`);

      await member('Companion').click();
      await expectRowStates(page, theme, { ground: roster, selected: member('Companion'), unselected: member('diff-panel-refactor') });

      await member('fix-terminal-blank').click();
      await expectRowStates(page, theme, {
        ground: roster, selected: member('fix-terminal-blank'), selectedFill: listItem(1), unselected: member('Companion'),
      });

      for (const [name, id] of [['fix-terminal-blank', 1], ['diff-panel-refactor', 2], ['ship-the-fix', 4]] as const) {
        if (id !== 1) await member(name).click();
        await expect(listItem(id)).toHaveCSS('background-color', COLOURS[theme].selection);
        await expectGlyphReadable(listItem(id).locator('svg').first().locator('> *').first(), 'color', listItem(id));
      }
    });

    test('the current View menu rows are stronger than a hovered one', async ({ page }) => {
      await openApp(page, theme);
      await page.locator('#mesh-item-name-1').click();
      await page.getByTestId('view-selector').click();
      const panel = page.getByTestId('view-selector-panel');
      await settled(panel);
      const views = panel.getByRole('group', { name: 'View' });
      const current = views.getByRole('button', { pressed: true });
      const currentMesh = panel.getByTestId('scope-picker-mesh-1');
      await expectRowStates(page, theme, {
        ground: panel, selected: current, unselected: views.getByRole('button', { pressed: false }).first(),
      });
      await expectRowStates(page, theme, { ground: panel, selected: currentMesh, unselected: panel.getByTestId('scope-picker-mesh-2') });
      expect(await paintedContrast(current)).toBeGreaterThanOrEqual(TEXT_CONTRAST);
      expect(await paintedContrast(currentMesh)).toBeGreaterThanOrEqual(TEXT_CONTRAST);
    });

    test('the open Settings section is stronger than a hovered one', async ({ page }) => {
      await openApp(page, theme);
      await openSettingsFromTitleBar(page);
      const sections = page.getByRole('tablist', { name: 'Settings sections' });
      const open = sections.getByRole('tab', { selected: true });
      await expectRowStates(page, theme, { ground: sections, selected: open, unselected: sections.getByRole('tab', { name: 'Autopilot' }) });
      expect(await paintedContrast(open)).toBeGreaterThanOrEqual(TEXT_CONTRAST);
    });

    test('a dialog Cancel fills on hover', async ({ page }) => {
      await openApp(page, theme);
      await page.locator('#mesh-item-name-1').click();
      await page.getByRole('button', { name: 'Delete fix-terminal-blank' }).click();
      const cancel = page.getByRole('dialog').getByRole('button', { name: 'Cancel', exact: true });
      await page.mouse.move(0, 0);
      await expect(cancel).toHaveCSS('background-color', TRANSPARENT);
      await cancel.hover();
      await expect(cancel).toHaveCSS('background-color', COLOURS[theme].cardHover);
    });

    test('Data & Diagnostics fills one action and hovers the others', async ({ page }) => {
      await openApp(page, theme);
      await openSettingsFromTitleBar(page);
      await page.getByRole('tab', { name: 'Data & Diagnostics' }).click();
      const pane = page.getByTestId('settings-data-recovery');
      await expect(pane.getByRole('button')).toHaveCount(6);
      await expect(pane.getByRole('button', { name: 'Open data folder' })).toBeEnabled();
      await page.mouse.move(0, 0);

      const filled: string[] = [];
      for (const button of await pane.getByRole('button').all()) {
        await settled(button);
        if (await button.evaluate(element => getComputedStyle(element).backgroundColor) !== TRANSPARENT) {
          filled.push(await button.innerText());
          continue;
        }
        await button.hover();
        await expect(button).toHaveCSS('background-color', COLOURS[theme].cardHover);
      }
      expect(filled).toEqual(['Create snapshot']);
    });
  });
}
