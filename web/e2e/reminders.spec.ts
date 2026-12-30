import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

import {
  expectNoPageOverflow,
  expectTouchTarget,
  heartbeatAppBindings,
  mockDelivery,
  mockProvisioning,
  reminderFireWire,
  reminderGroupWire,
  reminderItemWire,
  reminderPreferenceWire,
  reminderSummaryWire,
} from './support/adminMocks';
import type { DeliveryMock, RemindersSeed } from './support/adminMocks';

const APP = 'urls4irl';
const PERSON_A = 'aaaaaaaaaaaaaaaa';
const PERSON_B = 'bbbbbbbbbbbbbbbb';
const DESKTOP = { width: 1280, height: 900 };
const PHONE = { width: 420, height: 900 };

/** Three of every row type and five fires (newest first), so a page size of 2 always pages. */
function populatedSeed(overrides: RemindersSeed = {}): RemindersSeed {
  return {
    groups: [
      reminderGroupWire({ groupKey: 'household-1', label: 'Household one' }),
      reminderGroupWire({ groupKey: 'household-2', label: 'Household two' }),
      reminderGroupWire({ groupKey: 'household-3', label: 'Household three' }),
    ],
    items: [
      reminderItemWire({ itemId: 'item-1', label: 'Take out the bins' }),
      reminderItemWire({ itemId: 'item-2', label: 'Water the plants' }),
      reminderItemWire({ itemId: 'item-3', label: 'Pay the rent' }),
    ],
    preferences: [
      reminderPreferenceWire({ personHash: PERSON_A }),
      reminderPreferenceWire({ personHash: PERSON_B }),
      reminderPreferenceWire({ personHash: 'cccccccccccccccc' }),
    ],
    fires: [
      reminderFireWire({ personHash: PERSON_A, slotAt: '2026-12-29T08:00:00Z' }),
      reminderFireWire({
        personHash: PERSON_B,
        status: 'skipped',
        outcome: 'skipped',
        reason: 'over_cap',
        slotAt: '2026-12-28T08:00:00Z',
      }),
      reminderFireWire({
        personHash: PERSON_A,
        status: 'skipped',
        outcome: 'skipped',
        reason: 'over_cap',
        slotAt: '2026-12-27T08:00:00Z',
      }),
      reminderFireWire({ personHash: PERSON_B, slotAt: '2026-12-26T08:00:00Z' }),
      reminderFireWire({ personHash: PERSON_A, slotAt: '2026-12-25T08:00:00Z' }),
    ],
    summary: reminderSummaryWire({
      appId: APP,
      counts: { groups: 3, items: 3, preferences: 3 },
      fallbackByPerson: { [PERSON_A]: 2 },
    }),
    ...overrides,
  };
}

/** Mocks the stack, opens the Reminders tab and (by default) picks the app. */
async function openReminders({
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

function listOf({ section, heading }: { section: Locator; heading: string }): Locator {
  return section
    .locator('.reminders__list')
    .filter({ has: section.page().getByRole('heading', { name: heading, level: 3, exact: true }) });
}

function readsOf({ mock, suffix }: { mock: DeliveryMock; suffix: string }) {
  return mock.reads.filter((read) => read.pathname.endsWith(suffix));
}

/** Presses `key` until `target` holds focus (keyboard-only reach). */
async function pressUntilFocused({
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

test.describe('Reminders read views (desktop)', () => {
  test('populated view shows the summary, all four tables and a stage detail', async ({ page }) => {
    const { mock, section } = await openReminders({ page, seed: populatedSeed() });
    await expect(section.getByText('Send cap per tick')).toBeVisible();
    await expect(section.getByText('Live items')).toBeVisible();
    await expect(section.getByText('Household one')).toBeVisible();
    await expect(section.getByText('Take out the bins').first()).toBeVisible();
    await expect(listOf({ section, heading: 'Recent fires' }).locator('tbody tr')).toHaveCount(5);
    await expect(section.getByRole('table', { name: 'Groups', exact: true })).toBeVisible();
    await expect(section.getByRole('table', { name: 'Items', exact: true })).toBeVisible();
    await expect(section.getByRole('table', { name: 'Preferences', exact: true })).toBeVisible();
    await expect(
      section.getByRole('table', { name: 'Recent fires, newest first', exact: true }),
    ).toBeVisible();

    const expand = section.getByRole('button', { name: 'Show stages for Take out the bins' });
    await expand.click();
    const stages = section.getByRole('table', { name: 'Stages for Take out the bins' });
    await expect(stages).toBeVisible();
    await expect(stages.locator('.reminders__utc-line').first()).toContainText('UTC');
    await section.getByRole('button', { name: 'Hide stages for Take out the bins' }).click();
    await expect(stages).toHaveCount(0);
    expect(mock.unmocked).toEqual([]);
  });

  test('an app with no catalog shows the banner and empty lists', async ({ page }) => {
    const { mock, section } = await openReminders({ page });
    await expect(section.getByText('No reminders catalog.')).toBeVisible();
    await expect(section.getByText('No groups stored for this app yet.')).toBeVisible();
    await expect(section.getByText('No live items for this app.')).toBeVisible();
    await expect(section.getByText('No fires recorded yet for this app.')).toBeVisible();
    expect(mock.unmocked).toEqual([]);
  });

  test('a fetch error shows Retry, and Retry recovers', async ({ page }) => {
    const { mock, section } = await openReminders({
      page,
      seed: populatedSeed({ summaryFailCount: 1 }),
    });
    await expect(section.getByRole('alert')).toContainText(
      'Could not load reminders for urls4irl. Please try again.',
    );
    await section.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect(section.getByText('Send cap per tick')).toBeVisible();
    expect(mock.unmocked).toEqual([]);
  });

  test('a 503 from a dark backend says not deployed', async ({ page }) => {
    const { mock, section } = await openReminders({
      page,
      seed: { summaryStatus: 503, summaryError: 'reminders unavailable' },
    });
    await expect(section.getByText('Reminders backend not deployed.')).toBeVisible();
    expect(mock.unmocked).toEqual([]);
  });

  test('a 404 unknown app says not found', async ({ page }) => {
    const { mock, section } = await openReminders({
      page,
      seed: { summaryStatus: 404, summaryError: 'unknown app', summaryCode: 'unknown_app' },
    });
    await expect(section.getByText('App not found.')).toBeVisible();
    expect(mock.unmocked).toEqual([]);
  });

  test('paused and stalled banners show together', async ({ page }) => {
    const { mock, section } = await openReminders({
      page,
      seed: populatedSeed({
        summary: reminderSummaryWire({
          appId: APP,
          paused: true,
          stale: true,
          counts: { groups: 3, items: 3, preferences: 3 },
        }),
      }),
    });
    await expect(section.getByText('Paused.', { exact: true })).toBeVisible();
    await expect(section.getByText('Reminders loop stalled.')).toBeVisible();
    expect(mock.unmocked).toEqual([]);
  });

  test('fires Load more appends rows and then moves focus to the note', async ({ page }) => {
    const { mock, section } = await openReminders({ page, seed: populatedSeed({ pageSize: 2 }) });
    const fires = listOf({ section, heading: 'Recent fires' });
    const rows = fires.locator('tbody tr');
    await expect(rows).toHaveCount(2);
    const more = fires.getByRole('button', { name: 'Load more fires' });
    await more.click();
    await expect(rows).toHaveCount(4);
    await expect(more).toBeVisible();
    await more.click();
    await expect(rows).toHaveCount(5);
    await expect(fires.getByRole('button', { name: 'Load more fires' })).toHaveCount(0);
    await expect(fires.locator('.reminders__note')).toBeFocused();
    expect(mock.unmocked).toEqual([]);
  });

  test('the reason filter narrows the fires', async ({ page }) => {
    const { mock, section } = await openReminders({ page, seed: populatedSeed() });
    const fires = listOf({ section, heading: 'Recent fires' });
    await expect(fires.locator('tbody tr')).toHaveCount(5);
    await fires.getByLabel('Reason').selectOption('over_cap');
    await expect(fires.locator('tbody tr')).toHaveCount(2);
    expect(
      readsOf({ mock, suffix: '/fires' }).some((read) => read.search.includes('reason=over_cap')),
    ).toBe(true);
    expect(mock.unmocked).toEqual([]);
  });

  test('the person button narrows the fires and Clear restores them, focusing the input', async ({
    page,
  }) => {
    const { mock, section } = await openReminders({ page, seed: populatedSeed() });
    const fires = listOf({ section, heading: 'Recent fires' });
    const input = fires.getByRole('textbox', { name: 'Person' });
    await expect(fires.locator('tbody tr')).toHaveCount(5);
    await fires
      .getByRole('button', { name: /^Show only aaaaaaaa/ })
      .first()
      .click();
    await expect(fires.locator('tbody tr')).toHaveCount(3);
    await expect(input).toHaveValue(PERSON_A);
    await expect(input).toBeFocused();
    expect(
      readsOf({ mock, suffix: '/fires' }).some((read) =>
        read.search.includes(`person=${PERSON_A}`),
      ),
    ).toBe(true);
    await fires.getByRole('button', { name: 'Clear person filter' }).click();
    await expect(fires.locator('tbody tr')).toHaveCount(5);
    await expect(input).toHaveValue('');
    await expect(input).toBeFocused();
    expect(mock.unmocked).toEqual([]);
  });

  test('Refresh keeps the reason filter and an open stage detail and re-requests the lists', async ({
    page,
  }) => {
    const { mock, section } = await openReminders({ page, seed: populatedSeed() });
    const fires = listOf({ section, heading: 'Recent fires' });
    await fires.getByLabel('Reason').selectOption('over_cap');
    await expect(fires.locator('tbody tr')).toHaveCount(2);
    await section.getByRole('button', { name: 'Show stages for Take out the bins' }).click();
    const stages = section.getByRole('table', { name: 'Stages for Take out the bins' });
    await expect(stages).toBeVisible();
    const suffixes = [`/apps/${APP}`, '/groups', '/items', '/preferences', '/fires'];
    const before = suffixes.map((suffix) => readsOf({ mock, suffix }).length);

    await section.getByRole('button', { name: 'Refresh', exact: true }).click();
    for (const [index, suffix] of suffixes.entries()) {
      await expect
        .poll(() => readsOf({ mock, suffix }).length, { message: suffix })
        .toBeGreaterThan(before[index]);
    }
    const fireReads = readsOf({ mock, suffix: '/fires' });
    expect(fireReads[fireReads.length - 1].search).toContain('reason=over_cap');
    await expect(section.getByRole('button', { name: 'Refresh', exact: true })).not.toHaveAttribute(
      'aria-busy',
      'true',
    );
    await expect(fires.getByLabel('Reason')).toHaveValue('over_cap');
    await expect(fires.locator('tbody tr')).toHaveCount(2);
    await expect(stages).toBeVisible();
    expect(mock.unmocked).toEqual([]);
  });
});

test.describe('Reminders read views (420 px)', () => {
  test('every control is a 44 px tap target and nothing overflows', async ({ page }) => {
    const { mock, section } = await openReminders({
      page,
      seed: populatedSeed({ pageSize: 2 }),
      viewport: PHONE,
    });
    const fires = listOf({ section, heading: 'Recent fires' });
    await expect(fires.locator('tbody tr')).toHaveCount(2);
    await expectTouchTarget(section.getByLabel('App ID'));
    await expectTouchTarget(section.getByRole('button', { name: 'Refresh', exact: true }));
    await expectTouchTarget(fires.getByLabel('Reason'));
    await expectTouchTarget(fires.getByRole('textbox', { name: 'Person' }));
    await expectTouchTarget(fires.getByRole('button', { name: 'Clear person filter' }));
    await expectTouchTarget(fires.getByRole('button', { name: /^Show only / }).first());
    await expectTouchTarget(section.getByRole('button', { name: /^Show stages for / }).first());
    for (const noun of ['groups', 'items', 'people', 'fires']) {
      await expectTouchTarget(section.getByRole('button', { name: `Load more ${noun}` }));
    }
    await section
      .getByRole('button', { name: /^Show stages for / })
      .first()
      .click();
    await expectTouchTarget(section.getByRole('button', { name: /^Hide stages for / }).first());
    await expectNoPageOverflow(page);
    expect(mock.unmocked).toEqual([]);
  });

  test('Retry is a 44 px tap target under a fetch error', async ({ page }) => {
    const { mock, section } = await openReminders({
      page,
      seed: { summaryStatus: 500 },
      viewport: PHONE,
    });
    const retry = section.getByRole('button', { name: 'Retry', exact: true });
    await expect(retry).toBeVisible();
    await expectTouchTarget(retry);
    await expectNoPageOverflow(page);
    expect(mock.unmocked).toEqual([]);
  });
});

test.describe('Reminders read views (keyboard only)', () => {
  test('expand, filters, person button, Clear and Load more work without a pointer', async ({
    page,
  }) => {
    const { mock, section } = await openReminders({
      page,
      seed: populatedSeed({ pageSize: 2 }),
    });
    const fires = listOf({ section, heading: 'Recent fires' });
    await expect(fires.locator('tbody tr')).toHaveCount(2);
    await page.getByRole('tab', { name: 'Reminders' }).focus();
    await section.getByLabel('App ID').focus();

    const expand = section.getByRole('button', { name: 'Show stages for Take out the bins' });
    await pressUntilFocused({ page, target: expand });
    await page.keyboard.press('Enter');
    const hide = section.getByRole('button', { name: 'Hide stages for Take out the bins' });
    await expect(hide).toHaveAttribute('aria-expanded', 'true');
    await expect(
      section.getByRole('table', { name: 'Stages for Take out the bins' }),
    ).toBeVisible();
    await expect(hide).toBeFocused();
    await page.keyboard.press('Space');
    await expect(expand).toHaveAttribute('aria-expanded', 'false');
    await expect(expand).toBeFocused();

    await pressUntilFocused({ page, target: fires.getByLabel('Reason') });
    const person = fires.getByRole('textbox', { name: 'Person' });
    await pressUntilFocused({ page, target: person });

    const showOnly = fires.getByRole('button', { name: /^Show only aaaaaaaa/ }).first();
    await pressUntilFocused({ page, target: showOnly });
    await page.keyboard.press('Enter');
    await expect(person).toHaveValue(PERSON_A);
    await expect
      .poll(() =>
        readsOf({ mock, suffix: '/fires' }).some((read) =>
          read.search.includes(`person=${PERSON_A}`),
        ),
      )
      .toBe(true);
    await expect(fires.locator('tbody tr')).toHaveCount(2);
    await expect(person).toBeFocused();

    const clear = fires.getByRole('button', { name: 'Clear person filter' });
    await pressUntilFocused({ page, target: clear });
    const readsBeforeClear = readsOf({ mock, suffix: '/fires' }).length;
    await page.keyboard.press('Enter');
    await expect(person).toHaveValue('');
    await expect
      .poll(() => {
        const reads = readsOf({ mock, suffix: '/fires' });
        return (
          reads.length > readsBeforeClear && !reads[reads.length - 1].search.includes('person=')
        );
      })
      .toBe(true);
    await expect(person).toBeFocused();

    const more = fires.getByRole('button', { name: 'Load more fires' });
    await expect(more).not.toHaveAttribute('aria-busy', 'true');
    await pressUntilFocused({ page, target: more });
    await page.keyboard.press('Enter');
    await expect(fires.locator('tbody tr')).toHaveCount(4);
    await expect(more).toBeFocused();
    expect(mock.unmocked).toEqual([]);
  });

  test('a summary Retry keeps focus on Retry while held, then lands on the heading', async ({
    page,
  }) => {
    const { mock, section } = await openReminders({
      page,
      seed: populatedSeed({ summaryFailCount: 1, delayMs: 300 }),
    });
    const retry = section.getByRole('button', { name: 'Retry', exact: true });
    await expect(retry).toBeVisible();
    await section.getByLabel('App ID').focus();
    await pressUntilFocused({ page, target: retry });
    await page.keyboard.press('Enter');
    await expect(retry).toHaveAttribute('aria-disabled', 'true');
    await expect(retry).toHaveAttribute('aria-busy', 'true');
    await expect(retry).toBeFocused();
    await expect(
      section.getByRole('heading', { name: 'Reminders', level: 2, exact: true }),
    ).toBeFocused();
    await expect(section.getByText('Send cap per tick')).toBeVisible();
    expect(mock.unmocked).toEqual([]);
  });

  test("a failed list's Retry keeps focus on Retry while held, then lands on that list's note", async ({
    page,
  }) => {
    const { mock, section } = await openReminders({
      page,
      seed: populatedSeed({ listFailCount: 1, delayMs: 300 }),
    });
    const groups = listOf({ section, heading: 'Groups' });
    const retry = groups.getByRole('button', { name: 'Retry', exact: true });
    await expect(retry).toBeVisible();
    await section.getByLabel('App ID').focus();
    await pressUntilFocused({ page, target: retry });
    await page.keyboard.press('Enter');
    await expect(retry).toHaveAttribute('aria-disabled', 'true');
    await expect(retry).toHaveAttribute('aria-busy', 'true');
    await expect(retry).toBeFocused();
    await expect(groups.locator('.reminders__note')).toBeFocused();
    await expect(groups.locator('tbody tr')).toHaveCount(3);
    expect(mock.unmocked).toEqual([]);
  });
});
