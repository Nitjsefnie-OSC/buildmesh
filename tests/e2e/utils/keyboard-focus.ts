import { expect, type Locator, type Page } from '@playwright/test';

export async function pressUntilFocused(page: Page, key: 'Tab' | 'Shift+Tab', target: Locator, presses = 30) {
  for (let index = 0; index < presses; index++) {
    if (await target.evaluate(element => element === document.activeElement)) return;
    await page.keyboard.press(key);
  }
  await expect(target).toBeFocused();
}
