import { expect, test, type Locator, type Page } from '@playwright/test';
import type { LaunchTarget } from '../../src/types/generated/LaunchTarget';
import type { SpawnConfiguration } from '../../src/types/generated/SpawnConfiguration';
import {
  mesh, openNewNodeSheet, openPhone, settled, type Replies,
} from './utils/phone';

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

const edges = (target: Locator) => target.evaluate(element => {
  const { left, right, top, bottom } = element.getBoundingClientRect();
  return { left, right, top, bottom };
});

const openMenu = async (page: Page) => {
  await page.getByTestId(`mesh-spawn-${mesh.id}-menu`).click();
  return page.getByRole('dialog', { name: 'Choose a launch configuration' });
};

const target = {
  id: 'claude', harness_id: 'claude', harness_name: 'Claude Code', provider_name: 'Anthropic',
  models: ['claude-opus', 'claude-sonnet'].map(id => ({ id, name: `${id} with a long name`, surface: 'anthropic' as const, efforts: null })),
  efforts: ['low', 'high', 'max'], manual_model: false, supports_model: true, supports_model_effort_discovery: false,
  supports_extra_args: true, supports_agent: true, route_attached: false,
} satisfies LaunchTarget;
const configurations = ['Careful reviewer', 'Fast fixer for small changes'].map((name, index) => ({
  id: `launch/${index}`, name, spawn_option_id: target.id, harness_id: target.harness_id,
  model: 'claude-opus', effort: 'max', extra_args: '--verbose',
})) satisfies SpawnConfiguration[];
const launchSettings: Replies = {
  '/api/launch-configurations': { json: configurations },
  '/api/launch-targets': { json: [target] },
};

function textsOf(view: Locator) {
  return view.evaluate(root => [...root.querySelectorAll<HTMLElement>('*')]
    .filter(element => element.checkVisibility() && !element.closest('option, [aria-hidden]')
      && (element.matches('input, select') || [...element.childNodes].some(node => node.nodeType === Node.TEXT_NODE && node.textContent!.trim())))
    .map(element => {
      const box = element.getBoundingClientRect();
      const parent = element.parentElement!.getBoundingClientRect();
      return {
        text: element.getAttribute('aria-label') ?? element.closest('label')?.firstChild?.textContent ?? element.textContent,
        size: parseFloat(getComputedStyle(element).fontSize),
        fits: element.scrollWidth <= element.clientWidth + 1 && element.scrollHeight <= element.clientHeight + 1
          || getComputedStyle(element).display === 'inline',
        inside: box.left >= Math.max(0, parent.left - 1) && box.right <= Math.min(innerWidth, parent.right + 1),
      };
    }));
}

test('the embedded launch settings follow the phone text size', async ({ page }) => {
  const views: Record<number, Record<string, Awaited<ReturnType<typeof textsOf>>>> = { 100: {}, 150: {} };
  for (const textScalePercent of [100, 150]) {
    for (const width of [390, 360]) {
      await page.setViewportSize({ width, height: 844 });
      await openPhone(page, { theme: 'dark', textScalePercent, replies: launchSettings });
      const sheet = await openNewNodeSheet(page);
      const read = async (view: string, root: Locator) => {
        await settled(root);
        const texts = await textsOf(root);
        expect.soft(texts.filter(text => !text.fits || !text.inside), `cut off in ${view} at ${width}px and ${textScalePercent}%`).toEqual([]);
        expect.soft(await sheet.evaluate(element => element.scrollWidth - element.clientWidth), `${view} should not scroll sideways`).toBe(0);
        views[textScalePercent][`${view} at ${width}px`] = texts;
      };
      await sheet.getByRole('button', { name: 'Manage Launch Configurations' }).click();
      await expect(sheet.getByRole('button', { name: 'Edit Careful reviewer' })).toBeVisible();
      await read('the list', sheet);
      await sheet.getByRole('button', { name: 'Edit Careful reviewer' }).click();
      await read('the form', sheet);
      await sheet.getByRole('button', { name: 'Model', exact: true }).click();
      await read('the model list', sheet);
      await page.keyboard.press('Escape');
      await sheet.getByRole('button', { name: 'Delete' }).click();
      await read('the delete dialog', page.getByRole('dialog', { name: 'Delete Launch Configuration?' }));
    }
  }
  for (const [view, texts] of Object.entries(views[100])) {
    expect.soft(views[150][view].map(({ text, size }) => ({ text, size })), view)
      .toEqual(texts.map(({ text, size }) => ({ text, size: size * 1.5 })));
  }
});

test('the headings of both launch lists look the same', async ({ page }) => {
  await openPhone(page, { theme: 'dark' });
  const looks = [];
  for (const open of [openMenu, openNewNodeSheet]) {
    const sheet = await open(page);
    await settled(sheet);
    const group = sheet.getByRole('region', { name: 'claude' });
    const [heading, row] = await Promise.all([group.getByRole('heading'), group.getByRole('button')].map(edges));
    looks.push(await group.getByRole('heading').evaluate((element, toRow) => {
      const { color, fontSize, fontWeight, letterSpacing, textTransform } = getComputedStyle(element);
      return { color, fontSize, fontWeight, letterSpacing, textTransform, toRow };
    }, row.top - heading.bottom));
    await page.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);
  }
  expect(looks[1]).toEqual(looks[0]);
});
