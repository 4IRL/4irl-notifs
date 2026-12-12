import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

import {
  appWire,
  expectNoPageOverflow,
  heartbeatWire,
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

const HEARTBEATS_PATH = '/delivery/v1/admin/heartbeats';
const LONG_CHECK_NAME = 'nightly_backup_verification_of_the_offsite_archive_and_restore_drill';

function namedSeed({
  checkName = 'nightly_backup',
  heartbeatsListError,
}: {
  checkName?: string;
  heartbeatsListError?: { status: number; message: string };
}): DeliveryMockSeed {
  return {
    heartbeats: [
      heartbeatWire({
        id: 4,
        appId: 'urls4irl',
        name: checkName,
        probe: { external: true, lastResult: null },
      }),
    ],
    heartbeatsListError,
    watchdog: {
      reported_at: minutesAgo(1),
      run_at: minutesAgo(1),
      stale: false,
      stale_after_seconds: 900,
      targets: [
        watchdogTargetWire({ id: 'delivery-api' }),
        watchdogTargetWire({ id: 'probe-4' }),
        watchdogTargetWire({ id: 'probe-999' }),
      ],
    },
  };
}

function targetRow({ page, index }: { page: Page; index: number }): Locator {
  return card(page).locator('.watchdog-card__target').nth(index);
}

/** Opens the Overview and waits until the (failing) heartbeats list response has arrived. */
async function gotoAfterFailedHeartbeats(page: Page): Promise<void> {
  const failed = page.waitForResponse(
    (response) => new URL(response.url()).pathname === HEARTBEATS_PATH && response.status() === 500,
  );
  await page.goto('/#overview');
  await failed;
}

async function rowHeight({ page, index }: { page: Page; index: number }): Promise<number> {
  await page.evaluate(() => document.fonts.ready);
  const box = await targetRow({ page, index }).boundingBox();
  if (box === null) {
    throw new Error(`watchdog row ${index} has no bounding box`);
  }
  return box.height;
}

test.describe('watchdog card names on desktop', () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
  });

  test('a probe target shows app / check name; built-in and unknown ids stay raw', async ({
    page,
  }) => {
    await setup({ page, seed: namedSeed({}) });
    await page.goto('/#overview');

    const mapped = targetRow({ page, index: 1 });
    await expect(mapped.locator('dt .watchdog-card__name')).toHaveText('urls4irl / nightly_backup');
    await expect(mapped.locator('dt .watchdog-card__id')).toHaveText('probe-4');
    await expect(targetRow({ page, index: 0 }).locator('dt')).toHaveText('delivery-api');
    await expect(targetRow({ page, index: 2 }).locator('dt')).toHaveText('probe-999');
  });

  test('a failed heartbeats load leaves every row raw and the card healthy', async ({ page }) => {
    await setup({
      page,
      seed: namedSeed({ heartbeatsListError: { status: 500, message: 'heartbeats unavailable' } }),
    });
    await gotoAfterFailedHeartbeats(page);

    await expect(card(page).getByRole('status')).toHaveText('Reporting');
    await expect(targetRow({ page, index: 0 }).locator('dt')).toHaveText('delivery-api');
    await expect(targetRow({ page, index: 1 }).locator('dt')).toHaveText('probe-4');
    await expect(targetRow({ page, index: 2 }).locator('dt')).toHaveText('probe-999');
    await expect(card(page).getByText('Up', { exact: true })).toHaveCount(3);
    await expect(card(page).getByRole('alert')).toHaveCount(0);
  });

  test('mapped and unmapped rows are the same height', async ({ page }) => {
    await setup({ page, seed: namedSeed({}) });
    await page.goto('/#overview');
    await expect(targetRow({ page, index: 1 }).locator('dt .watchdog-card__name')).toHaveText(
      'urls4irl / nightly_backup',
    );

    const mappedHeight = await rowHeight({ page, index: 1 });
    const rawHeight = await rowHeight({ page, index: 0 });
    expect(Math.abs(mappedHeight - rawHeight)).toBeLessThanOrEqual(1);
  });

  test('names arriving do not change the probe-4 row height', async ({ page }) => {
    await setup({ page, seed: namedSeed({}) });
    let releaseHeartbeats: () => void = () => undefined;
    const heartbeatsGate = new Promise<void>((resolve) => {
      releaseHeartbeats = resolve;
    });
    // Registered after the mock, so it runs first and holds the list until released.
    await page.route(`**${HEARTBEATS_PATH}`, async (route) => {
      await heartbeatsGate;
      await route.fallback();
    });

    await page.goto('/#overview');
    await expect(card(page).getByRole('status')).toHaveText('Reporting');
    await expect(targetRow({ page, index: 1 }).locator('dt')).toHaveText('probe-4');
    const rawHeight = await rowHeight({ page, index: 1 });

    releaseHeartbeats();
    await expect(targetRow({ page, index: 1 }).locator('dt .watchdog-card__name')).toHaveText(
      'urls4irl / nightly_backup',
    );
    const namedHeight = await rowHeight({ page, index: 1 });

    expect(Math.abs(namedHeight - rawHeight)).toBeLessThanOrEqual(1);
  });
});

test.describe('watchdog card names on a phone', () => {
  test('a long check name wraps inside its row', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 800 });
    await setup({ page, seed: namedSeed({ checkName: LONG_CHECK_NAME }) });
    await page.goto('/#overview');

    const mapped = targetRow({ page, index: 1 });
    await expect(mapped.locator('dt .watchdog-card__name')).toHaveText(
      `urls4irl / ${LONG_CHECK_NAME}`,
    );
    await expectNoPageOverflow(page);
    const rowBox = await mapped.boundingBox();
    const nameBox = await mapped.locator('dt .watchdog-card__name').boundingBox();
    if (rowBox === null || nameBox === null) {
      throw new Error('mapped watchdog row has no bounding box');
    }
    expect(nameBox.x).toBeGreaterThanOrEqual(rowBox.x - 1);
    expect(nameBox.x + nameBox.width).toBeLessThanOrEqual(rowBox.x + rowBox.width + 1);
    const overflowing = await mapped.evaluate((row) => row.scrollWidth > row.clientWidth + 1);
    expect(overflowing).toBe(false);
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
