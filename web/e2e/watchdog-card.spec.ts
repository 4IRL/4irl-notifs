import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

import {
  appWire,
  expectNoPageOverflow,
  mockDelivery,
  mockProvisioning,
  watchdogTargetWire,
} from './support/adminMocks';
import type { DeliveryMock, DeliveryMockSeed } from './support/adminMocks';

// The external watchdog card on the Overview tab: fresh, one down, stale, never reported,
// the in-app tab-switch reload, and a phone-width layout with long target details.

const WATCHDOG_PATH = '/delivery/v1/admin/watchdog';
const LONG_DETAIL =
  'connection reset by peer while reading the response body from a very long upstream hostname that keeps going';

async function setup({
  page,
  seed = {},
}: {
  page: Page;
  seed?: DeliveryMockSeed;
}): Promise<DeliveryMock> {
  const mock = await mockDelivery(page, seed);
  await mockProvisioning(page, { apps: [appWire({ appId: 'urls4irl', displayName: 'URLs4IRL' })] });
  return mock;
}

function card(page: Page): Locator {
  return page.getByRole('region', { name: 'External watchdog' });
}

function watchdogReads(mock: DeliveryMock): number {
  return mock.reads.filter((request) => request.pathname === WATCHDOG_PATH).length;
}

function minutesAgo(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

test.describe('watchdog card on desktop', () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
  });

  test('fresh and all up shows Reporting and four Up targets', async ({ page }) => {
    await setup({ page });
    await page.goto('/#overview');

    await expect(card(page).getByRole('status')).toHaveText('Reporting');
    await expect(card(page).getByText('Up', { exact: true })).toHaveCount(4);
    await expect(card(page).locator('time')).toHaveCount(1);
    await expect(card(page).locator('time + .watchdog-card__absolute')).toHaveText(
      /\d{4}-\d{2}-\d{2}/,
    );
    await expect(card(page).getByRole('button', { name: 'Refresh watchdog status' })).toBeVisible();
  });

  test('one target down shows the count and the detail', async ({ page }) => {
    await setup({
      page,
      seed: {
        watchdog: {
          reported_at: minutesAgo(2),
          run_at: minutesAgo(2),
          stale: false,
          stale_after_seconds: 900,
          targets: [
            watchdogTargetWire({ id: 'delivery-api' }),
            watchdogTargetWire({
              id: 'ntfy',
              ok: false,
              detail: 'timeout after 10 s',
              httpStatus: null,
              durationMs: null,
            }),
          ],
        },
      },
    });
    await page.goto('/#overview');

    await expect(card(page).getByRole('status')).toHaveText('1 target down');
    await expect(card(page).getByText('timeout after 10 s')).toBeVisible();
  });

  test('a stale report shows Stale and the warning, even with a target down', async ({ page }) => {
    await setup({
      page,
      seed: {
        watchdog: {
          reported_at: minutesAgo(40),
          run_at: minutesAgo(40),
          stale: true,
          stale_after_seconds: 900,
          targets: [watchdogTargetWire({ id: 'ntfy', ok: false, detail: 'down' })],
        },
      },
    });
    await page.goto('/#overview');

    await expect(card(page).getByRole('status')).toHaveText('Stale');
    await expect(card(page).getByText(/No watchdog report for over 15 min/)).toBeVisible();
  });

  test('never reported shows No report and no targets', async ({ page }) => {
    await setup({
      page,
      seed: {
        watchdog: {
          reported_at: null,
          run_at: null,
          stale: true,
          stale_after_seconds: 900,
          targets: [],
        },
      },
    });
    await page.goto('/#overview');

    await expect(card(page).getByRole('status')).toHaveText('No report');
    await expect(card(page).getByText(/has never received a watchdog report/)).toBeVisible();
    await expect(card(page).locator('.watchdog-card__target')).toHaveCount(0);
  });

  test('unavailable route shows the muted line', async ({ page }) => {
    await setup({ page, seed: { watchdogStatus: 503 } });
    await page.goto('/#overview');

    await expect(card(page).getByRole('status')).toHaveText('Unavailable');
    await expect(
      card(page).getByText(
        'Watchdog status unavailable: delivery-api is not serving watchdog reports.',
      ),
    ).toBeVisible();
  });

  test('a server error shows the Error pill and the alert', async ({ page }) => {
    await setup({ page, seed: { watchdogStatus: 500 } });
    await page.goto('/#overview');

    await expect(card(page).getByRole('status')).toHaveText('Error');
    await expect(card(page).getByRole('alert')).toContainText('Could not load watchdog status');
  });

  test('Overview, Activity, Overview makes exactly one extra quiet watchdog load', async ({
    page,
  }) => {
    const mock = await setup({ page });
    await page.goto('/#overview');
    await expect(card(page).getByRole('status')).toHaveText('Reporting');
    expect(watchdogReads(mock)).toBe(1);

    await page.getByRole('tab', { name: 'Activity' }).click();
    expect(watchdogReads(mock)).toBe(1);

    await page.getByRole('tab', { name: 'Overview' }).click();
    await expect.poll(() => watchdogReads(mock)).toBe(2);
    await expect(card(page).getByRole('status')).toHaveText('Reporting');
  });
});

test.describe('watchdog card on a phone', () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
  });

  test('long target details wrap without horizontal overflow', async ({ page }) => {
    await setup({
      page,
      seed: {
        watchdog: {
          reported_at: minutesAgo(1),
          run_at: minutesAgo(1),
          stale: false,
          stale_after_seconds: 900,
          targets: [
            watchdogTargetWire({
              id: 'a-very-long-target-identifier-that-keeps-going-and-going',
              ok: false,
              detail: LONG_DETAIL,
              httpStatus: null,
              durationMs: null,
            }),
            watchdogTargetWire({ id: 'ntfy' }),
          ],
        },
      },
    });
    await page.goto('/#overview');

    await expect(card(page).getByRole('status')).toHaveText('1 target down');
    await expectNoPageOverflow(page);
    const overflowing = await card(page)
      .locator('.watchdog-card__target')
      .evaluateAll((rows) => rows.filter((row) => row.scrollWidth > row.clientWidth + 1).length);
    expect(overflowing).toBe(0);
  });
});
