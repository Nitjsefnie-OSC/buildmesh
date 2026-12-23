import { test, expect, type Locator, type Page } from '@playwright/test';
import { buildInitScript, defaultFixtures } from '../../scripts/ui-mock/tauri-mock.mjs';

test.use({ reducedMotion: 'reduce' });

const confirmingTask = {
  id: 'task-1', revision: 3, generation: 1, prompt: 'Stop the idle nodes', relay: false,
  status: 'confirming', steps: ['Read fleet', 'Found 2 idle nodes'],
  confirmation: 'Stop 2 idle nodes in Buildmesh?', response: null, error: null, navigation: null,
};

const THEMES = {
  dark: {
    accent: 'rgb(0, 212, 255)',
    disabledFill: 'rgb(33, 33, 42)',
    disabledText: 'rgb(134, 144, 160)',
  },
  light: {
    accent: 'rgb(8, 145, 178)',
    disabledFill: 'rgb(235, 235, 237)',
    disabledText: 'rgb(91, 100, 113)',
  },
} as const;

type Theme = keyof typeof THEMES;

const NO_FILL = 'rgba(0, 0, 0, 0)';

interface MockWindow {
  __BUILDMESH_MOCK__: { on(command: string, response: unknown): void };
  companionCalls: { command: string; args: unknown }[];
}

const pillButtons = (page: Page) => ({
  open: page.getByRole('button', { name: /Companion · 2 steps/ }),
  cancel: page.getByRole('button', { name: 'Cancel Companion task', exact: true }),
});

const modeButtons = (page: Page) => {
  const mode = page.getByTestId('companion-mode');
  return {
    confirm: mode.getByRole('button', { name: 'Confirm execution (Enter)' }),
    cancelAction: mode.getByRole('button', { name: 'Cancel action (Esc)' }),
    back: mode.getByRole('button', { name: 'Back to commands' }),
    openInRelay: mode.getByRole('button', { name: 'Open in Relay' }),
    cancelTask: mode.getByRole('button', { name: 'Cancel task' }),
  };
};

async function openApp(page: Page, { theme = 'dark', task = confirmingTask }: {
  theme?: Theme; task?: typeof confirmingTask | null;
} = {}) {
  await page.addInitScript(buildInitScript({ ...defaultFixtures, companion_get_active_task: task }));
  await page.addInitScript(value => localStorage.setItem('buildmesh.theme', value), theme);
  await page.goto('/');
  await expect(page.getByTestId('titlebar-command-search')).toBeVisible();
  if (task) await expect(pillButtons(page).open).toBeVisible();
}

async function openModeFromPill(page: Page) {
  await pillButtons(page).open.focus();
  await page.keyboard.press('Enter');
  await expect(modeButtons(page).confirm).toBeFocused();
}

async function openAsk(page: Page) {
  await page.getByTestId('titlebar-command-search').click();
  await page.getByRole('dialog', { name: 'Command Omnibar' }).getByRole('combobox').fill('?');
  const mode = page.getByTestId('companion-mode');
  await expect(mode).toBeVisible();
  return {
    prompt: mode.getByRole('textbox', { name: 'Ask Companion' }),
    ask: mode.getByRole('button', { name: 'Ask', exact: true }),
  };
}

async function expectTarget(button: Locator) {
  const box = (await button.boundingBox())!;
  expect.soft(box.height, `${button} height`).toBeGreaterThanOrEqual(24);
  expect.soft(box.width, `${button} width`).toBeGreaterThanOrEqual(24);
}

const fill = (button: Locator) => button.evaluate(element => getComputedStyle(element).backgroundColor);

async function expectHoverRepaints(page: Page, button: Locator) {
  await page.mouse.move(0, 0);
  await expect.poll(() => button.evaluate(element => element.matches(':hover'))).toBe(false);
  await button.evaluate(element =>
    Promise.allSettled(element.getAnimations().map(animation => animation.finished)));
  const rest = await fill(button);
  await button.hover();
  await expect.soft(button, `${button} should repaint on hover`)
    .not.toHaveCSS('background-color', rest, { timeout: 1000 });
}

async function expectFocusRing(page: Page, button: Locator, theme: Theme) {
  for (let presses = 0; presses < 40; presses++) {
    if (await button.evaluate(element => element === document.activeElement)) break;
    await page.keyboard.press('Tab');
  }
  await expect(button).toBeFocused();
  await expect(button).toHaveCSS('outline-style', 'solid');
  await expect(button).toHaveCSS('outline-color', THEMES[theme].accent);
  const obstructions = await button.evaluate(element => {
    const style = getComputedStyle(element);
    const reach = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
    const box = element.getBoundingClientRect();
    const ring = {
      left: box.left - reach, right: box.right + reach, top: box.top - reach, bottom: box.bottom + reach,
    };
    const found: string[] = [];
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      if (getComputedStyle(parent).overflow === 'visible') continue;
      const clip = parent.getBoundingClientRect();
      if (ring.left < clip.left || ring.right > clip.right || ring.top < clip.top || ring.bottom > clip.bottom) {
        found.push(`clipped by ${parent.tagName} ${parent.className}`);
      }
    }
    const scope = element.closest('[role="dialog"], header')!;
    for (const other of scope.querySelectorAll('button, input')) {
      if (other === element) continue;
      const neighbour = other.getBoundingClientRect();
      if (neighbour.left < ring.right && neighbour.right > ring.left
        && neighbour.top < ring.bottom && neighbour.bottom > ring.top) {
        found.push(`covered by ${other.getAttribute('aria-label') ?? other.textContent}`);
      }
    }
    return found;
  });
  expect.soft(obstructions, `${button} focus ring`).toEqual([]);
}

for (const theme of ['dark', 'light'] as const) {
  test.describe(`${theme} theme`, () => {
    test('every Companion control is at least 24 by 24 pixels', async ({ page }) => {
      await openApp(page, { theme });
      for (const button of Object.values(pillButtons(page))) await expectTarget(button);
      await openModeFromPill(page);
      for (const button of Object.values(modeButtons(page))) await expectTarget(button);
    });

    test('every Companion control repaints under the pointer', async ({ page }) => {
      await openApp(page, { theme });
      for (const button of Object.values(pillButtons(page))) await expectHoverRepaints(page, button);
      await openModeFromPill(page);
      for (const button of Object.values(modeButtons(page))) await expectHoverRepaints(page, button);
    });

    test('every Companion control shows its whole focus ring', async ({ page }) => {
      await openApp(page, { theme });
      for (const button of Object.values(pillButtons(page))) await expectFocusRing(page, button, theme);
      await openModeFromPill(page);
      for (const button of Object.values(modeButtons(page))) await expectFocusRing(page, button, theme);
    });

    test('Confirm is filled and Cancel action is not', async ({ page }) => {
      await openApp(page, { theme });
      await openModeFromPill(page);
      const { confirm, cancelAction } = modeButtons(page);
      expect(await fill(cancelAction)).toBe(NO_FILL);
      expect(await fill(confirm)).not.toBe(NO_FILL);
    });

    test('Ask is violet when it can run and neutral when it cannot', async ({ page }) => {
      await openApp(page, { theme, task: null });
      const { prompt, ask } = await openAsk(page);
      await expect(ask).toBeDisabled();
      const { disabledFill, disabledText } = THEMES[theme];
      const expectNeutral = async () => {
        await expect.soft(ask).toHaveCSS('background-color', disabledFill, { timeout: 1000 });
        await expect.soft(ask).toHaveCSS('color', disabledText, { timeout: 1000 });
        await expect.soft(ask).toHaveCSS('opacity', '1', { timeout: 1000 });
      };
      await expectNeutral();
      const disabledBorder = await ask.evaluate(element => getComputedStyle(element).borderColor);
      await ask.hover({ force: true });
      await expectNeutral();
      await expectTarget(ask);

      await prompt.fill('Which nodes need me?');
      await expect(ask).toBeEnabled();
      await expect.soft(ask).not.toHaveCSS('background-color', disabledFill, { timeout: 1000 });
      await expect.soft(ask).not.toHaveCSS('border-color', disabledBorder, { timeout: 1000 });
      await expectTarget(ask);
      await expectHoverRepaints(page, ask);
      await prompt.focus();
      await expectFocusRing(page, ask, theme);
    });
  });
}

test('pointer and keyboard reach the Companion commands', async ({ page }) => {
  await openApp(page);
  await page.evaluate(() => {
    const host = window as unknown as MockWindow;
    host.companionCalls = [];
    for (const command of ['companion_cancel_task', 'companion_respond_confirmation']) {
      host.__BUILDMESH_MOCK__.on(command, (args: unknown) => { host.companionCalls.push({ command, args }); });
    }
  });
  const takeCalls = () => page.evaluate(() => (window as unknown as MockWindow).companionCalls.splice(0));
  const cancelled = { command: 'companion_cancel_task', args: { taskId: 'task-1' } };
  const responded = (approved: boolean) => ({
    command: 'companion_respond_confirmation', args: { taskId: 'task-1', revision: 3, approved },
  });

  const pill = pillButtons(page);
  await expect.soft(pill.cancel).toHaveAttribute('title', 'Cancel Companion task');
  await expect.soft(pill.open).toHaveAttribute('title', (await pill.open.textContent())!, { timeout: 1000 });
  await pill.cancel.click();
  expect(await takeCalls()).toEqual([cancelled]);
  await pill.cancel.press('Enter');
  expect(await takeCalls()).toEqual([cancelled]);

  await pill.open.click();
  const { confirm, cancelAction } = modeButtons(page);
  await confirm.click();
  await cancelAction.click();
  expect(await takeCalls()).toEqual([responded(true), responded(false)]);
  await confirm.press('Enter');
  await cancelAction.press('Space');
  expect(await takeCalls()).toEqual([responded(true), responded(false)]);
});

const labelLines = (button: Locator) => button.evaluate(element => {
  const range = document.createRange();
  range.selectNodeContents(element);
  return new Set([...range.getClientRects()].map(rect => Math.round(rect.top))).size;
});

test('the pill keeps its size beside the command field in the smallest window', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openApp(page);
  const { open, cancel } = pillButtons(page);
  const roomy = { open: (await open.boundingBox())!, cancel: (await cancel.boundingBox())! };

  await page.setViewportSize({ width: 900, height: 600 });
  await expect.poll(async () => (await page.locator('header').boundingBox())!.width).toBe(900);
  const box = { open: (await open.boundingBox())!, cancel: (await cancel.boundingBox())! };
  for (const name of ['open', 'cancel'] as const) {
    expect.soft(box[name].width, `${name} width`).toBeCloseTo(roomy[name].width, 0);
    expect.soft(box[name].height, `${name} height`).toBeCloseTo(roomy[name].height, 0);
  }
  expect.soft(await labelLines(open), 'pill label lines').toBe(1);

  const field = (await page.getByTestId('titlebar-command-search').boundingBox())!;
  expect.soft(box.cancel.x - (box.open.x + box.open.width), 'gap inside the pill').toBeGreaterThan(2.5);
  expect.soft(field.x - (box.cancel.x + box.cancel.width), 'gap before the command field').toBeGreaterThan(2.5);
  expect(field.width).toBeGreaterThan(0);
});

test('enlarged text does not push the pill over its neighbours in the smallest window', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 600 });
  await page.addInitScript(() => localStorage.setItem('buildmesh.text-scale', '150'));
  await openApp(page);
  const { open, cancel } = pillButtons(page);
  await expectTarget(open);
  await expectTarget(cancel);
  expect.soft(await labelLines(open), 'pill label lines').toBe(1);

  const cell = await open.evaluate(element => {
    const { left, right } = element.closest('header > *')!.getBoundingClientRect();
    return { left, right };
  });
  const commandField = page.getByTestId('titlebar-command-search');
  const field = (await commandField.boundingBox())!;
  const icon = (await commandField.locator('svg').boundingBox())!;
  const cancelBox = (await cancel.boundingBox())!;
  expect.soft((await open.boundingBox())!.x, 'pill start').toBeGreaterThanOrEqual(cell.left);
  expect.soft(field.x - (cancelBox.x + cancelBox.width), 'gap before the command field').toBeGreaterThan(2.5);
  expect.soft(icon.x, 'search icon start').toBeGreaterThanOrEqual(field.x);
  expect.soft(icon.x + icon.width, 'search icon end').toBeLessThanOrEqual(field.x + field.width);
  expect(field.x + field.width, 'command field end').toBeLessThanOrEqual(cell.right);
});

test('the prompt row keeps its height when a task starts with enlarged text', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('buildmesh.text-scale', '150'));
  await openApp(page, { task: null });
  await page.evaluate(task => {
    (window as unknown as MockWindow).__BUILDMESH_MOCK__.on('companion_execute_prompt', task);
  }, { ...confirmingTask, status: 'running', confirmation: null });
  const { prompt, ask } = await openAsk(page);
  const row = prompt.locator('xpath=..');
  await prompt.fill('Stop the idle nodes');
  await expect(ask).toBeEnabled();
  const withAsk = (await row.boundingBox())!.height;

  await ask.click();
  await expect(modeButtons(page).cancelTask).toBeVisible();
  await expect(ask).toHaveCount(0);
  expect((await row.boundingBox())!.height, 'prompt row height while a task runs').toBe(withAsk);
});
