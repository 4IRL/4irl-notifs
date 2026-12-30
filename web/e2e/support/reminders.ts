import { expect } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

import { heartbeatAppBindings, mockDelivery, mockProvisioning } from './adminMocks';
import type { DeliveryMock, RemindersSeed } from './adminMocks';

export const APP = 'urls4irl';
export const DESKTOP = { width: 1280, height: 900 };
export const PHONE = { width: 420, height: 900 };

/** Mocks the stack, opens the Reminders tab and (by default) picks the app. */
export async function openReminders({
  page,
  seed,
  viewport = DESKTOP,
  selectApp = true,
}: {
  page: Page;
  seed?: RemindersSeed;
  viewport?: { width: number; height: number };
  selectApp?: boolean;
}): Promise<{ mock: DeliveryMock; section: Locator }> {
  await mockProvisioning(page);
  const mock = await mockDelivery(page, {
    identityBindings: heartbeatAppBindings(),
    reminders: seed === undefined ? undefined : { [APP]: seed },
  });
  await page.setViewportSize(viewport);
  await page.goto('/#reminders');
  const section = page.getByRole('region', { name: 'Reminders' });
  await expect(section).toBeVisible();
  const select = section.getByLabel('App ID');
  await expect(select.locator('option[value="urls4irl"]')).toHaveCount(1);
  if (selectApp) {
    await select.selectOption(APP);
  }
  return { mock, section };
}

/** Presses `key` until `target` holds focus (keyboard-only reach). */
export async function pressUntilFocused({
  page,
  target,
  key = 'Tab',
}: {
  page: Page;
  target: Locator;
  key?: string;
}): Promise<void> {
  const limit = 120;
  for (let step = 0; step < limit; step += 1) {
    if (await target.evaluate((element) => element === document.activeElement)) {
      return;
    }
    await page.keyboard.press(key);
  }
  throw new Error(`pressUntilFocused: ${key} never reached the target in ${limit} presses`);
}
