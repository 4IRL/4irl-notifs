import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

import {
  READY_BODY,
  TIMESTAMP,
  appWire,
  deliveryWire,
  destinationWire,
  expectNoPageOverflow,
  expectTouchTarget,
  heartbeatWire,
  identityRequestWire,
  mockDelivery,
  mockProvisioning,
} from './support/adminMocks';
import type { DeliveryMock, DeliveryMockSeed, Json } from './support/adminMocks';

// The Overview tab: the landing page with the delivery-api status card and the "Needs attention"
// list. Per-source "unavailable" is proven at the Vitest layer; here the real-browser flows.

const DEAD_CAP = 50;
// The visually hidden suffix is its own inline box, so Chromium may put a space before the comma.
const DEAD_LINK_NAME = /^Open Activity ?, 1 dead delivery$/;

const MIXED_SEED: DeliveryMockSeed = {
  heartbeats: [
    heartbeatWire({ id: 1, name: 'nightly-backup', state: 'down', downSince: TIMESTAMP }),
    heartbeatWire({ id: 2, name: 'weekly-report', state: 'down', downSince: TIMESTAMP }),
    heartbeatWire({ id: 3, name: 'paused-job', state: 'down', paused: true }),
  ],
  identityRequests: [identityRequestWire({ id: 1, appId: 'newapp' })],
};

const MIXED_USERS: Json[] = [
  {
    user_id: 'u_abcdefgh23456777',
    apps: ['ghostapp'],
    topic_patterns: ['ghostapp-abcdefgh23456777-*'],
  },
];

async function setup({
  page,
  seed = {},
  users = [],
}: {
  page: Page;
  seed?: DeliveryMockSeed;
  users?: Json[];
}): Promise<DeliveryMock> {
  const mock = await mockDelivery(page, seed);
  await mockProvisioning(page, {
    apps: [appWire({ appId: 'urls4irl', displayName: 'URLs4IRL' })],
    users,
  });
  return mock;
}

function attention(page: Page): Locator {
  return page.getByRole('region', { name: 'Needs attention' });
}

function summary(page: Page): Locator {
  return attention(page).getByRole('status');
}

function row(page: Page, text: string | RegExp): Locator {
  return attention(page).locator('.attention__item', { hasText: text });
}

function deadRows(count: number): Json[] {
  return Array.from({ length: count }, (_, index) => deliveryWire({ id: index + 1 }));
}

function deadReads(mock: DeliveryMock): number {
  return mock.reads.filter(
    (request) =>
      request.pathname === '/delivery/v1/admin/deliveries' && request.search.includes('state=dead'),
  ).length;
}

test.describe('Overview on desktop', () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
  });

  test('lands on Overview with the card Ready and All clear', async ({ page }) => {
    const mock = await setup({ page });

    await page.goto('/');
    await expect(page.getByRole('tab', { name: 'Overview', exact: true })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect.poll(() => new URL(page.url()).hash).toBe('#overview');
    const card = page.getByRole('region', { name: 'delivery-api' });
    await expect(card.getByText('Ready', { exact: true })).toBeVisible();
    await expect(summary(page)).toHaveText('All clear');
    await expect(attention(page).locator('.attention__item')).toHaveCount(0);
    expect(mock.unmocked).toEqual([]);
  });

  test('a stalled checker row links to Heartbeats and focuses its tab', async ({ page }) => {
    const mock = await setup({
      page,
      seed: {
        readiness: {
          status: 200,
          body: { ...READY_BODY, heartbeat_checker: { last_tick_at: TIMESTAMP, stale: true } },
        },
      },
    });

    await page.goto('/#overview');
    const stalled = row(page, 'Heartbeat checker stalled');
    await expect(stalled).toBeVisible();
    await expect(stalled.locator('.status-card__pill')).toHaveText('Stalled');
    const historyBefore = await page.evaluate(() => window.history.length);

    await stalled
      .getByRole('link', { name: /^Open Heartbeats ?, heartbeat checker stalled$/ })
      .click();

    await expect.poll(() => new URL(page.url()).hash).toBe('#heartbeats');
    const tab = page.getByRole('tab', { name: 'Heartbeats', exact: true });
    await expect(tab).toHaveAttribute('aria-selected', 'true');
    await expect(tab).toBeFocused();
    expect(await page.evaluate(() => window.history.length)).toBe(historyBefore);
    expect(mock.unmocked).toEqual([]);
  });

  test('a pending health destination shows a waiting-for-a-URL row linking to Routing', async ({
    page,
  }) => {
    const mock = await setup({
      page,
      seed: {
        destinations: [
          destinationWire({
            name: 'ops_discord',
            type: 'discord',
            kind: 'health',
            pending: true,
            waiting_count: 2,
            ownerKind: 'app',
            ownerAppId: 'urls4irl',
          }),
        ],
      },
    });

    await page.goto('/#overview');
    const waiting = row(page, '1 health destination is waiting for a URL');
    await expect(waiting).toBeVisible();
    await expect(summary(page)).toHaveText('1 item needs attention');

    await waiting.getByRole('link', { name: /^Open Routing/ }).click();
    await expect.poll(() => new URL(page.url()).hash).toBe('#routing');
    await expect(page.getByRole('tab', { name: 'Routing', exact: true })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(mock.unmocked).toEqual([]);
  });

  test('dead deliveries read 50+ at the cap and the exact count below it', async ({ page }) => {
    const mock = await setup({ page, seed: { deliveries: { dead: deadRows(DEAD_CAP) } } });

    await page.goto('/#overview');
    await expect(row(page, '50+ dead deliveries')).toBeVisible();
    expect(mock.unmocked).toEqual([]);
  });

  test('two dead deliveries read as an exact count', async ({ page }) => {
    const mock = await setup({ page, seed: { deliveries: { dead: deadRows(2) } } });

    await page.goto('/#overview');
    await expect(row(page, '2 dead deliveries')).toBeVisible();
    await expect(summary(page)).toHaveText('1 item needs attention');
    expect(mock.unmocked).toEqual([]);
  });

  test('the dead link selects the Dead filter on a visited Activity tab', async ({ page }) => {
    const mock = await setup({
      page,
      seed: {
        deliveries: { dead: deadRows(1), pending: [deliveryWire({ id: 90, state: 'pending' })] },
      },
    });

    await page.goto('/#activity');
    const log = page.getByRole('region', { name: 'Delivery log' });
    await log.getByRole('button', { name: 'Pending', exact: true }).click();
    await expect(log.getByRole('button', { name: 'Pending', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    await page.getByRole('tab', { name: 'Overview', exact: true }).click();
    const dead = row(page, '1 dead delivery');
    await expect(dead).toBeVisible();
    await expect(summary(page)).toHaveText('1 item needs attention');
    await expect(attention(page).getByText('Checking…')).toHaveCount(0);
    const baseline = deadReads(mock);

    await dead.getByRole('link', { name: DEAD_LINK_NAME }).click();

    await expect(log.getByRole('button', { name: 'Dead', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect.poll(() => deadReads(mock)).toBe(baseline + 1);
    expect(mock.unmocked).toEqual([]);
  });

  test('the dead link before Activity was visited adds only its own mount load', async ({
    page,
  }) => {
    const mock = await setup({ page, seed: { deliveries: { dead: deadRows(1) } } });

    await page.goto('/#overview');
    const dead = row(page, '1 dead delivery');
    await expect(dead).toBeVisible();
    await expect(summary(page)).toHaveText('1 item needs attention');
    const baseline = deadReads(mock);

    await dead.getByRole('link', { name: DEAD_LINK_NAME }).click();

    const log = page.getByRole('region', { name: 'Delivery log' });
    await expect(log.getByRole('button', { name: 'Dead', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(log.getByRole('cell', { name: /urls4irl/ }).first()).toBeVisible();
    await expect.poll(() => deadReads(mock)).toBe(baseline + 1);
    expect(mock.unmocked).toEqual([]);
  });

  test('a removed row moves focus to the Needs attention heading', async ({ page }) => {
    const mock = await setup({ page, seed: { deliveries: { dead: deadRows(1) } } });

    await page.goto('/#overview');
    const link = page.getByRole('link', { name: DEAD_LINK_NAME });
    await expect(link).toBeVisible();
    await link.focus();
    await expect(link).toBeFocused();

    // Later-registered routes run first, ahead of mockDelivery's catch-all.
    await page.route('**/delivery/v1/admin/deliveries?state=dead*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ deliveries: [] }),
      });
    });
    // A DOM click keeps keyboard focus on the link.
    await page
      .getByRole('button', { name: 'Refresh status', exact: true })
      .evaluate((button) => (button as HTMLButtonElement).click());

    await expect(attention(page).locator('.attention__item')).toHaveCount(0);
    await expect(attention(page).getByRole('heading', { name: 'Needs attention' })).toBeFocused();
    expect(mock.unmocked).toEqual([]);
  });

  test('mixed seed shows down, pending and unprovisioned rows with the summary', async ({
    page,
  }) => {
    const mock = await setup({ page, seed: MIXED_SEED, users: MIXED_USERS });

    await page.goto('/#overview');
    await expect(row(page, '2 down checks')).toBeVisible();
    await expect(row(page, '1 pending identity request')).toBeVisible();
    await expect(row(page, '1 unprovisioned app')).toBeVisible();
    await expect(summary(page)).toHaveText('3 items need attention');
    expect(mock.unmocked).toEqual([]);
  });

  test('the summary is the only status element in Needs attention', async ({ page }) => {
    const mock = await setup({ page, seed: MIXED_SEED, users: MIXED_USERS });

    await page.goto('/#overview');
    await expect(summary(page)).toHaveText('3 items need attention');
    await expect(attention(page).locator('[role="status"]')).toHaveCount(1);
    expect(mock.unmocked).toEqual([]);
  });
});

test.describe('Overview at 390px', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('attention links are touch targets and the page does not overflow', async ({ page }) => {
    const mock = await setup({ page, seed: MIXED_SEED, users: MIXED_USERS });

    await page.goto('/#overview');
    await expect(summary(page)).toHaveText('3 items need attention');
    await expect(
      page.getByRole('region', { name: 'delivery-api' }).getByText('Ready', { exact: true }),
    ).toBeVisible();
    const links = attention(page).getByRole('link');
    await expect(links).toHaveCount(3);
    for (let index = 0; index < 3; index += 1) {
      await expectTouchTarget(links.nth(index));
    }
    await expectNoPageOverflow(page);
    expect(mock.unmocked).toEqual([]);
  });
});
