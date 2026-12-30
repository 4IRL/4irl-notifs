import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

import {
  expectDialogInViewport,
  expectNoPageOverflow,
  expectTouchTarget,
  reminderSummaryWire,
} from './support/adminMocks';
import type { DeliveryMock, RemindersSeed } from './support/adminMocks';
import { APP, PHONE, openReminders, pressUntilFocused } from './support/reminders';

const BOUNDS = { min: 1, max: 1000 };
const BLOCKED_NOTE = 'Wait for the current action to finish.';
const LOCKED_NOTE = `Finishing the change to ${APP}. Switching apps and refreshing are blocked until it completes.`;
const SUMMARY_PATH = `/delivery/v1/admin/reminders/apps/${APP}`;

type SummaryOptions = Omit<Parameters<typeof reminderSummaryWire>[0], 'appId'>;

function seedOf({
  summary = {},
  extra = {},
}: { summary?: SummaryOptions; extra?: RemindersSeed } = {}): RemindersSeed {
  return {
    summary: reminderSummaryWire({
      appId: APP,
      capBounds: BOUNDS,
      capSource: 'catalog',
      effectiveCap: 40,
      ...summary,
    }),
    ...extra,
  };
}

function patchBodies(mock: DeliveryMock): unknown[] {
  return mock.mutations
    .filter((request) => request.method === 'PATCH')
    .map((request) => request.body);
}

function summaryReads(mock: DeliveryMock): number {
  return mock.reads.filter((read) => read.pathname === SUMMARY_PATH).length;
}

interface Controls {
  region: Locator;
  pauseStatus: Locator;
  pauseError: Locator;
  capInput: Locator;
  capHint: Locator;
  save: Locator;
  clear: Locator;
  capFieldError: Locator;
  capStatus: Locator;
  capFormAlert: Locator;
  dialog: Locator;
}

function controlsOf({ page, section }: { page: Page; section: Locator }): Controls {
  const region = section.getByRole('region', { name: 'Controls' });
  return {
    region,
    pauseStatus: region.locator('.reminders__pause-status'),
    pauseError: region.locator('p.destination-form__error').nth(0),
    capInput: region.getByLabel('Send cap override'),
    capHint: region.locator('p.destination-form__hint:not(.destination-form__hint--status)'),
    save: region.getByRole('button', { name: /^(Save override|Saving…)$/ }),
    clear: region.getByRole('button', { name: /^(Use catalog default|Resetting…)$/ }),
    capFieldError: region.locator('.destination-form__field-error'),
    capStatus: region.locator('.destination-form__hint--status'),
    capFormAlert: region.locator('p.destination-form__error').nth(1),
    dialog: page.getByRole('dialog'),
  };
}

function pauseTrigger(controls: Controls): Locator {
  return controls.region.getByRole('button', { name: /^(Pause reminders|Pausing…)$/ });
}

function resumeTrigger(controls: Controls): Locator {
  return controls.region.getByRole('button', { name: /^(Resume reminders|Resuming…)$/ });
}

/** Activates an inert (aria-disabled) control the way a keyboard user would. */
async function pressEnterOn({ page, target }: { page: Page; target: Locator }): Promise<void> {
  await target.focus();
  await page.keyboard.press('Enter');
}

async function expectInert(target: Locator): Promise<void> {
  await expect(target).toHaveAttribute('aria-disabled', 'true');
  expect(await target.evaluate((element) => element.hasAttribute('disabled'))).toBe(false);
}

test.describe('Reminders controls (desktop)', () => {
  test('pause flow: dialog names the app and the loss, Confirm sends {paused: true}', async ({
    page,
  }) => {
    const { mock, section } = await openReminders({ page, seed: seedOf() });
    const controls = controlsOf({ page, section });
    await expect(controls.pauseStatus).toHaveText(`Reminders for ${APP} are active.`);
    await pauseTrigger(controls).click();
    await expect(controls.dialog).toContainText('Pause reminders?');
    await expect(controls.dialog).toContainText(APP);
    await expect(controls.dialog).toContainText(
      'one-time reminders that fall in the pause are lost',
    );
    await controls.dialog.getByRole('button', { name: 'Keep sending' }).click();
    await expect(controls.dialog).toBeHidden();
    expect(patchBodies(mock)).toEqual([]);

    await pauseTrigger(controls).click();
    await controls.dialog.getByRole('button', { name: 'Pause reminders' }).click();
    await expect(resumeTrigger(controls)).toBeVisible();
    expect(patchBodies(mock)).toEqual([{ paused: true }]);
    await expect(controls.pauseStatus).toHaveText(`Reminders for ${APP} are paused.`);
    await expect(section.getByText('Paused.', { exact: true })).toBeVisible();
    expect(mock.unmocked).toEqual([]);
  });

  test('resume flow mirrors it with {paused: false} and the no-backfill notice', async ({
    page,
  }) => {
    const { mock, section } = await openReminders({
      page,
      seed: seedOf({ summary: { paused: true } }),
    });
    const controls = controlsOf({ page, section });
    await expect(controls.pauseStatus).toHaveText(`Reminders for ${APP} are paused.`);
    await resumeTrigger(controls).click();
    await expect(controls.dialog).toContainText('Resume reminders?');
    await expect(controls.dialog).toContainText('(no backfill)');
    await controls.dialog.getByRole('button', { name: 'Stay paused' }).click();
    expect(patchBodies(mock)).toEqual([]);

    await resumeTrigger(controls).click();
    await controls.dialog.getByRole('button', { name: 'Resume reminders' }).click();
    await expect(pauseTrigger(controls)).toBeVisible();
    expect(patchBodies(mock)).toEqual([{ paused: false }]);
    await expect(controls.pauseStatus).toHaveText(`Reminders for ${APP} are active.`);
    await expect(section.getByText('Paused.', { exact: true })).toBeHidden();
    expect(mock.unmocked).toEqual([]);
  });

  test('empty error regions are in the DOM but hidden; a failure shows its region', async ({
    page,
  }) => {
    const { mock, section } = await openReminders({
      page,
      seed: seedOf({ extra: { settingsStatus: 500, settingsError: 'boom' } }),
    });
    const controls = controlsOf({ page, section });
    await expect(controls.pauseError).toHaveCount(1);
    await expect(controls.pauseError).toBeHidden();
    await expect(controls.capFieldError).toHaveCount(1);
    await expect(controls.capFieldError).toBeHidden();
    await expect(controls.capFormAlert).toHaveCount(1);
    await expect(controls.capFormAlert).toBeHidden();

    await pauseTrigger(controls).click();
    await controls.dialog.getByRole('button', { name: 'Pause reminders' }).click();
    await expect(controls.pauseError).toBeVisible();
    await expect(controls.pauseError).toHaveText(`Could not pause reminders for ${APP}: boom`);
    await controls.capInput.fill('12.5');
    await controls.save.click();
    await expect(controls.capFieldError).toBeVisible();
    expect(mock.unmocked).toEqual([]);
  });

  test('cap flow: Save sends {cap_override: 40}, clear sends null, pause keeps the override', async ({
    page,
  }) => {
    const { mock, section } = await openReminders({
      page,
      seed: seedOf({
        summary: { capOverride: 7, effectiveCap: 7, capSource: 'override' },
        extra: { catalogCap: 40 },
      }),
    });
    const controls = controlsOf({ page, section });
    await expect(controls.capInput).toHaveValue('7');
    await controls.capInput.fill('40');
    await controls.save.click();
    await expect(controls.capStatus).toHaveText(`Send cap for ${APP} set to 40 per tick.`);
    await expect(section.getByText('40 (override)')).toBeVisible();
    expect(patchBodies(mock)).toEqual([{ cap_override: 40 }]);

    await pauseTrigger(controls).click();
    await controls.dialog.getByRole('button', { name: 'Pause reminders' }).click();
    await expect(resumeTrigger(controls)).toBeVisible();
    expect(patchBodies(mock)).toEqual([{ cap_override: 40 }, { paused: true }]);
    await expect(section.getByText('40 (override)')).toBeVisible();
    await expect(controls.capInput).toHaveValue('40');

    await controls.clear.click();
    await expect(controls.capStatus).toHaveText(
      `Send cap for ${APP} reset to the catalog default (40 per tick).`,
    );
    expect(patchBodies(mock)).toEqual([
      { cap_override: 40 },
      { paused: true },
      { cap_override: null },
    ]);
    await expect(section.getByText(/^40 \(catalog/)).toBeVisible();
    await expect(controls.capInput).toHaveValue('');
    expect(mock.unmocked).toEqual([]);
  });

  test('a client-invalid value sends no PATCH and keeps the text and focus', async ({ page }) => {
    const { mock, section } = await openReminders({ page, seed: seedOf() });
    const controls = controlsOf({ page, section });
    await controls.capInput.fill('12.5');
    await controls.save.click();
    await expect(controls.capFieldError).toHaveText('Enter a whole number from 1 to 1000.');
    await expect(controls.capInput).toBeFocused();
    await expect(controls.capInput).toHaveValue('12.5');
    expect(patchBodies(mock)).toEqual([]);
    expect(mock.unmocked).toEqual([]);
  });

  test('a 422 cap_out_of_range keeps the typed value with the bounds message', async ({ page }) => {
    const { mock, section } = await openReminders({
      page,
      seed: seedOf({
        extra: {
          settingsStatus: 422,
          settingsCode: 'cap_out_of_range',
          settingsError: 'cap_override out of range',
        },
      }),
    });
    const controls = controlsOf({ page, section });
    await controls.capInput.fill('500');
    await controls.save.click();
    await expect(controls.capFieldError).toHaveText('Enter a whole number from 1 to 1000.');
    await expect(controls.capInput).toHaveValue('500');
    await expect(controls.capInput).toBeFocused();
    expect(patchBodies(mock)).toEqual([{ cap_override: 500 }]);
    expect(mock.unmocked).toEqual([]);
  });

  test('a 400 shows in the form alert with the value kept', async ({ page }) => {
    const { mock, section } = await openReminders({
      page,
      seed: seedOf({ extra: { settingsStatus: 400, settingsError: 'invalid cap_override' } }),
    });
    const controls = controlsOf({ page, section });
    await controls.capInput.fill('30');
    await controls.save.click();
    await expect(controls.capFormAlert).toBeVisible();
    await expect(controls.capFormAlert).toContainText(
      `Could not save the send cap for ${APP}: invalid cap_override`,
    );
    await expect(controls.capInput).toHaveValue('30');
    expect(mock.unmocked).toEqual([]);
  });

  test('a network failure leaves the label and status unchanged with an alert', async ({
    page,
  }) => {
    const { mock, section } = await openReminders({
      page,
      seed: seedOf({ extra: { settingsAbort: true } }),
    });
    const controls = controlsOf({ page, section });
    await pauseTrigger(controls).click();
    await controls.dialog.getByRole('button', { name: 'Pause reminders' }).click();
    await expect(controls.pauseError).toContainText(
      `Could not pause reminders for ${APP}: check your connection and try again.`,
    );
    await expect(pauseTrigger(controls)).toBeVisible();
    await expect(controls.pauseStatus).toHaveText(`Reminders for ${APP} are active.`);
    expect(mock.unmocked).toEqual([]);
  });

  test('a 503 reminders unavailable on the PATCH explains the backend is not deployed', async ({
    page,
  }) => {
    const { mock, section } = await openReminders({
      page,
      seed: seedOf({ extra: { settingsStatus: 503, settingsError: 'reminders unavailable' } }),
    });
    const controls = controlsOf({ page, section });
    await pauseTrigger(controls).click();
    await controls.dialog.getByRole('button', { name: 'Pause reminders' }).click();
    await expect(controls.pauseError).toHaveText(
      `Could not pause reminders for ${APP}: the reminders backend is not deployed.`,
    );
    expect(mock.unmocked).toEqual([]);
  });

  test('in-flight write: busy trigger, locked select and Refresh, one PATCH', async ({ page }) => {
    const { mock, section } = await openReminders({
      page,
      seed: seedOf({ extra: { settingsDelayMs: 4000 } }),
    });
    const controls = controlsOf({ page, section });
    const select = section.getByLabel('App ID');
    const refresh = section.getByRole('button', { name: 'Refresh', exact: true });
    await pauseTrigger(controls).click();
    await controls.dialog.getByRole('button', { name: 'Pause reminders' }).click();

    const busy = controls.region.getByRole('button', { name: 'Pausing…' });
    await expect(busy).toBeVisible();
    await expectInert(busy);
    await expect(busy).toHaveAccessibleDescription(BLOCKED_NOTE);
    await expectInert(select);
    await expectInert(refresh);
    await expect(select).toHaveAccessibleDescription(LOCKED_NOTE);
    await expect(refresh).toHaveAccessibleDescription(LOCKED_NOTE);

    const other = await select.locator('option').evaluateAll((options, current) => {
      const values = options.map((option) => (option as HTMLOptionElement).value);
      return values.find((value) => value !== '' && value !== current) ?? '';
    }, APP);
    expect(other).not.toBe('');
    const readsBefore = mock.reads.length;
    // Playwright's selectOption waits out an aria-disabled select even with `force`, so the
    // choice is made the way the browser reports it: set the value and fire input and change.
    await select.evaluate((element, value) => {
      const field = element as HTMLSelectElement;
      field.value = value;
      field.dispatchEvent(new Event('input', { bubbles: true }));
      field.dispatchEvent(new Event('change', { bubbles: true }));
    }, other);
    await expect(select).toHaveValue(APP);
    await pressEnterOn({ page, target: busy });
    await pressEnterOn({ page, target: refresh });

    await expect(resumeTrigger(controls)).toBeVisible();
    expect(patchBodies(mock)).toEqual([{ paused: true }]);
    expect(mock.reads.length).toBe(readsBefore);
    await expect(select).not.toHaveAttribute('aria-disabled', 'true');
    await expect(refresh).not.toHaveAttribute('aria-disabled', 'true');
    expect(mock.unmocked).toEqual([]);
  });

  test('fail then retry: the second attempt succeeds and clears the alert', async ({ page }) => {
    const { mock, section } = await openReminders({
      page,
      seed: seedOf({
        extra: { settingsFailCount: 1, settingsStatus: 500, settingsError: 'boom' },
      }),
    });
    const controls = controlsOf({ page, section });
    await pauseTrigger(controls).click();
    await controls.dialog.getByRole('button', { name: 'Pause reminders' }).click();
    await expect(controls.pauseError).toBeVisible();
    await expect(pauseTrigger(controls)).toBeVisible();
    await expect(pauseTrigger(controls)).not.toHaveAttribute('aria-disabled', 'true');

    await pauseTrigger(controls).click();
    await controls.dialog.getByRole('button', { name: 'Pause reminders' }).click();
    await expect(resumeTrigger(controls)).toBeVisible();
    await expect(controls.pauseError).toBeHidden();
    expect(patchBodies(mock)).toEqual([{ paused: true }, { paused: true }]);
    expect(mock.unmocked).toEqual([]);
  });

  test('no catalog: the cap controls are inert with the message, and pause works', async ({
    page,
  }) => {
    const { mock, section } = await openReminders({
      page,
      seed: { summary: reminderSummaryWire({ appId: APP }) },
    });
    const controls = controlsOf({ page, section });
    await expect(controls.capHint).toContainText(`${APP} has no reminders catalog`);
    await expect(controls.capHint).toContainText('(built-in default)');
    await expect(controls.capInput).toHaveAttribute('readonly', '');
    await expectInert(controls.capInput);
    await expectInert(controls.save);
    await expectInert(controls.clear);
    await pressEnterOn({ page, target: controls.save });
    await pressEnterOn({ page, target: controls.clear });
    expect(patchBodies(mock)).toEqual([]);

    await pauseTrigger(controls).click();
    await controls.dialog.getByRole('button', { name: 'Pause reminders' }).click();
    await expect(resumeTrigger(controls)).toBeVisible();
    expect(patchBodies(mock)).toEqual([{ paused: true }]);
    expect(mock.unmocked).toEqual([]);
  });

  test('stale override with no catalog: only Use catalog default works and keeps focus', async ({
    page,
  }) => {
    const { mock, section } = await openReminders({
      page,
      seed: seedOf({
        summary: { capBounds: null, capOverride: 7, effectiveCap: 7, capSource: 'override' },
      }),
    });
    const controls = controlsOf({ page, section });
    await expectInert(controls.capInput);
    await expectInert(controls.save);
    await expect(controls.clear).not.toHaveAttribute('aria-disabled', 'true');
    await expect(section.getByText('7 (override)')).toBeVisible();

    await controls.clear.click();
    await expect(controls.capStatus).toContainText(
      `Send cap override for ${APP} removed. Effective cap: 100 per tick (built-in default).`,
    );
    expect(patchBodies(mock)).toEqual([{ cap_override: null }]);
    await expect(controls.clear).toBeFocused();
    await expectInert(controls.clear);
    await expect(section.getByText('100 (default)')).toBeVisible();
    await expect(controls.capHint).toContainText('(built-in default)');
    expect(mock.unmocked).toEqual([]);
  });

  test('a cap save leaves the paused state untouched', async ({ page }) => {
    const { mock, section } = await openReminders({
      page,
      seed: seedOf({ summary: { paused: true } }),
    });
    const controls = controlsOf({ page, section });
    await controls.capInput.fill('25');
    await controls.save.click();
    await expect(section.getByText('25 (override)')).toBeVisible();
    await expect(controls.pauseStatus).toHaveText(`Reminders for ${APP} are paused.`);
    await expect(resumeTrigger(controls)).toBeVisible();
    await expect(section.getByText('Paused.', { exact: true })).toBeVisible();
    expect(patchBodies(mock)).toEqual([{ cap_override: 25 }]);
    expect(mock.unmocked).toEqual([]);
  });

  test('refused write (503 reminders unavailable) reloads the summary once', async ({ page }) => {
    const { mock, section } = await openReminders({
      page,
      seed: seedOf({ extra: { settingsStatus: 503, settingsError: 'reminders unavailable' } }),
    });
    const controls = controlsOf({ page, section });
    await expect(pauseTrigger(controls)).toBeVisible();
    const before = summaryReads(mock);
    await pauseTrigger(controls).click();
    await controls.dialog.getByRole('button', { name: 'Pause reminders' }).click();
    await expect(controls.pauseError).toBeVisible();
    await expect.poll(() => summaryReads(mock)).toBe(before + 1);
    await expect(pauseTrigger(controls)).not.toHaveAttribute('aria-disabled', 'true');
    await expect(pauseTrigger(controls)).toBeFocused();
    expect(summaryReads(mock)).toBe(before + 1);
    expect(mock.unmocked).toEqual([]);
  });

  test('refused write (unknown app) reloads the summary once', async ({ page }) => {
    const { mock, section } = await openReminders({
      page,
      seed: seedOf({ extra: { unknownApp: true } }),
    });
    const controls = controlsOf({ page, section });
    await expect(pauseTrigger(controls)).toBeVisible();
    const before = summaryReads(mock);
    await pauseTrigger(controls).click();
    await controls.dialog.getByRole('button', { name: 'Pause reminders' }).click();
    await expect(controls.pauseError).toContainText('the app is no longer known to the hub.');
    await expect.poll(() => summaryReads(mock)).toBe(before + 1);
    await expect(pauseTrigger(controls)).not.toHaveAttribute('aria-disabled', 'true');
    expect(mock.unmocked).toEqual([]);
  });

  test('a 500 failure records no extra summary GET', async ({ page }) => {
    const { mock, section } = await openReminders({
      page,
      seed: seedOf({ extra: { settingsStatus: 500, settingsError: 'boom' } }),
    });
    const controls = controlsOf({ page, section });
    await expect(pauseTrigger(controls)).toBeVisible();
    const before = summaryReads(mock);
    await pauseTrigger(controls).click();
    await controls.dialog.getByRole('button', { name: 'Pause reminders' }).click();
    await expect(controls.pauseError).toBeVisible();
    await expect(pauseTrigger(controls)).not.toHaveAttribute('aria-disabled', 'true');
    expect(summaryReads(mock)).toBe(before);
    expect(mock.unmocked).toEqual([]);
  });

  test('keyboard only: pause, set the cap, and cancel a dialog with Escape', async ({ page }) => {
    const { mock, section } = await openReminders({ page, seed: seedOf() });
    const controls = controlsOf({ page, section });
    const trigger = pauseTrigger(controls);
    await pressUntilFocused({ page, target: trigger });
    await page.keyboard.press('Enter');
    const cancel = controls.dialog.getByRole('button', { name: 'Keep sending' });
    await expect(cancel).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(controls.dialog).toBeHidden();
    expect(patchBodies(mock)).toEqual([]);
    await expect(trigger).toBeFocused();

    await page.keyboard.press('Enter');
    await pressUntilFocused({
      page,
      target: controls.dialog.getByRole('button', { name: 'Pause reminders' }),
    });
    await page.keyboard.press('Space');
    await expect(resumeTrigger(controls)).toBeFocused();
    expect(patchBodies(mock)).toEqual([{ paused: true }]);

    await pressUntilFocused({ page, target: controls.capInput });
    await page.keyboard.type('40');
    await page.keyboard.press('Enter');
    await expect(section.getByText('40 (override)')).toBeVisible();
    expect(patchBodies(mock)).toEqual([{ paused: true }, { cap_override: 40 }]);
    expect(mock.unmocked).toEqual([]);
  });
});

test.describe('Reminders controls (~420 px)', () => {
  test('every control and dialog button is a 44 px target with no page overflow', async ({
    page,
  }) => {
    const { mock, section } = await openReminders({
      page,
      seed: seedOf(),
      viewport: PHONE,
    });
    const controls = controlsOf({ page, section });
    await expectTouchTarget(pauseTrigger(controls));
    await expectTouchTarget(controls.capInput);
    await expectTouchTarget(controls.save);
    await expectTouchTarget(controls.clear);
    await expectNoPageOverflow(page);

    await pauseTrigger(controls).click();
    await expectDialogInViewport(page);
    await expectTouchTarget(controls.dialog.getByRole('button', { name: 'Keep sending' }));
    await expectTouchTarget(controls.dialog.getByRole('button', { name: 'Pause reminders' }));
    await expectNoPageOverflow(page);
    expect(mock.unmocked).toEqual([]);
  });
});
