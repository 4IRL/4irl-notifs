import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

import {
  destinationWire,
  expectDialogInViewport,
  expectNoPageOverflow,
  expectTouchTarget,
  heartbeatWire,
  maxRenderedLines,
  mockDelivery,
  mockProvisioning,
  openRowMenu,
  routeWire,
  rowKebab,
} from './support/adminMocks';
import type {
  DeliveryMockSeed,
  DestinationDeliveryMock,
  RecordedRequest,
} from './support/adminMocks';

type DestinationWire = ReturnType<typeof destinationWire>;

// The operator fill flow on the Routing tab against the mocked admin API: a "Waiting for a URL"
// row gets its URL (Set URL), the stale-write warning, the delete confirmation and the narrow
// layout. Release of the parked deliveries is NOT proven here: that is covered by Step 3's Go
// integration tests and master Step 11's live fill. The browser only proves the operator-facing UI
// and the requests it sends.

const DISCORD = 'ops_discord';
const WEBHOOK = 'billing_hook';
const FILLED = 'app_filled';
const DISCORD_URL = 'https://discord.com/api/webhooks/123/abc';
const WEBHOOK_URL = 'https://hooks.example.com/billing';
// A generated webhook signing secret is at least 32 characters.
const MIN_SIGNING_SECRET = /^.{32,}$/;
const DESTINATION_PATH = '/delivery/v1/admin/destinations';

const SOURCE_DISABLED = 'app_off_source';
const FILLED_FINGERPRINT = 'deadbeef';

async function setup(
  page: Page,
  { extra = [], seed = {} }: { extra?: DestinationWire[]; seed?: DeliveryMockSeed } = {},
): Promise<DestinationDeliveryMock> {
  await mockProvisioning(page);
  const mock = await mockDelivery(page, {
    ...seed,
    destinations: [
      ...extra,
      destinationWire({
        name: DISCORD,
        type: 'discord',
        kind: 'health',
        pending: true,
        waiting_count: 3,
        oldest_waiting_at: '2026-10-17T08:00:00Z',
        last_changed_by: 'app',
        ownerKind: 'app',
        ownerAppId: 'urls4irl',
      }),
      destinationWire({
        name: WEBHOOK,
        type: 'webhook',
        kind: 'business',
        pending: true,
        waiting_count: 1,
        last_changed_by: 'app',
        ownerKind: 'app',
        ownerAppId: 'billing',
      }),
      destinationWire({
        name: FILLED,
        type: 'discord',
        kind: 'business',
        secrets: { webhook_url: 'https://discord.com/****' },
        fingerprint: FILLED_FINGERPRINT,
        filled_by: 'app',
        ownerKind: 'app',
        ownerAppId: 'urls4irl',
      }),
    ],
  });
  await page.goto('/#routing');
  await expect(page.getByRole('heading', { name: 'Waiting for a URL' })).toBeVisible();
  return mock;
}

const SUGGESTIONS_HEADING = 'Or reuse a URL urls4irl already has';

function useLabel(name: string): RegExp {
  return new RegExp(`^Use the URL .*, copied from ${name}$`);
}

function cardsOf(dialog: Locator): Locator {
  return dialog.locator('.fill-form__suggestion');
}

const SHARED_FINGERPRINT = 'a1b2c3d4';
const SECOND_SHARED = 'app_shared_two';
const THIRD_FINGERPRINT = '0f0f0f0f';
const OTHER_URL_SOURCE = 'app_third';

/** Two urls4irl Discord rows on one fingerprint plus a third on another, a heartbeat and a route. */
function sharedSeed(): { extra: DestinationWire[]; seed: DeliveryMockSeed } {
  return {
    extra: [
      destinationWire({
        name: SECOND_SHARED,
        type: 'discord',
        kind: 'business',
        secrets: { webhook_url: 'https://discord.com/****' },
        fingerprint: SHARED_FINGERPRINT,
        filled_by: 'app',
        ownerKind: 'app',
        ownerAppId: 'urls4irl',
      }),
      destinationWire({
        name: OTHER_URL_SOURCE,
        type: 'discord',
        kind: 'business',
        secrets: { webhook_url: 'https://discord.com/****' },
        fingerprint: THIRD_FINGERPRINT,
        filled_by: 'app',
        ownerKind: 'app',
        ownerAppId: 'urls4irl',
      }),
      destinationWire({
        name: SOURCE_DISABLED,
        type: 'discord',
        kind: 'business',
        enabled: false,
        secrets: { webhook_url: 'https://discord.com/****' },
        fingerprint: SHARED_FINGERPRINT,
        shared_with: [
          { name: SECOND_SHARED, source: 'destination', enabled: true },
          { name: 'Ann laptop', source: 'personal', enabled: true },
        ],
        filled_by: 'app',
        ownerKind: 'app',
        ownerAppId: 'urls4irl',
      }),
    ],
    seed: {
      heartbeats: [
        heartbeatWire({
          id: 1,
          appId: 'urls4irl',
          name: 'nightly',
          destinations: [{ name: SECOND_SHARED, type: 'discord', enabled: true }],
        }),
      ],
      routes: [
        routeWire({
          id: 1,
          appPattern: 'urls4irl',
          channelPattern: 'deploys*',
          destinations: [SECOND_SHARED],
        }),
      ],
    },
  };
}

async function openSetUrl({ page, name }: { page: Page; name: string }): Promise<Locator> {
  await waitingSection(page)
    .getByRole('button', { name: `Set URL for ${name}`, exact: true })
    .click();
  const dialog = page.getByRole('dialog', { name: `Set URL for ${name}`, exact: true });
  await expect(dialog).toBeVisible();
  return dialog;
}

function waitingSection(page: Page): Locator {
  return page.getByRole('region', { name: 'Waiting for a URL' });
}

function methodRequests({
  mock,
  method,
}: {
  mock: DestinationDeliveryMock;
  method: string;
}): RecordedRequest[] {
  return mock.mutations.filter((request) => request.method === method);
}

test.describe('operator fill on desktop', () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test('Set URL and Delete sit side by side on one line, inside the table', async ({ page }) => {
    await setup(page);
    const waiting = waitingSection(page);
    const setUrl = await waiting
      .getByRole('button', { name: `Set URL for ${DISCORD}`, exact: true })
      .boundingBox();
    const remove = await waiting
      .getByRole('button', { name: `Delete ${DISCORD}`, exact: true })
      .boundingBox();
    const scroller = await page
      .getByRole('group', { name: 'Destinations waiting for a URL', exact: true })
      .boundingBox();
    if (setUrl === null || remove === null || scroller === null) {
      throw new Error('a Waiting action or the table is not rendered');
    }
    expect(Math.abs(setUrl.y - remove.y)).toBeLessThan(1);
    expect(remove.x).toBeGreaterThan(setUrl.x + setUrl.width);
    expect(remove.x + remove.width).toBeLessThanOrEqual(scroller.x + scroller.width);
  });

  test('Waiting rows stay on one line at 1280px and the page does not overflow', async ({
    page,
  }) => {
    const mock = await setup(page);
    const waiting = waitingSection(page);
    await expect(waiting.getByRole('row')).toHaveCount(3);
    expect(await maxRenderedLines({ root: waiting.locator('table') })).toBe(1);
    await expectNoPageOverflow(page);
    expect(mock.unmocked).toEqual([]);
  });

  test('Send test to an app-owned destination sends as its owning app', async ({ page }) => {
    const mock = await setup(page);
    const menu = await openRowMenu({ page, row: FILLED });
    await menu.getByRole('menuitem', { name: `Send test to ${FILLED}`, exact: true }).click();
    await expect(page.locator('.destinations__table').getByText('HTTP 200')).toBeVisible();
    const [sendTest] = methodRequests({ mock, method: 'POST' }).filter(
      (request) => request.pathname === '/delivery/v1/admin/messages',
    );
    expect(sendTest?.body).toMatchObject({ app_id: 'urls4irl', to: { destination: FILLED } });
  });

  test('Set URL fills a waiting destination and the row becomes active', async ({ page }) => {
    const mock = await setup(page);
    const waiting = waitingSection(page);
    // header row + 2 waiting rows
    await expect(waiting.getByRole('row')).toHaveCount(3);
    const discordRow = waiting.getByRole('row', { name: new RegExp(`^${DISCORD}\\b`) });
    const webhookRow = waiting.getByRole('row', { name: new RegExp(`^${WEBHOOK}\\b`) });
    await expect(discordRow).toContainText('3 waiting');
    await expect(discordRow).toContainText('Health');
    await expect(webhookRow).toContainText('1 waiting');
    await expect(webhookRow).toContainText('Business');
    await expect(waiting.getByRole('row', { name: new RegExp(`^${FILLED}\\b`) })).toHaveCount(0);

    await waiting.getByRole('button', { name: `Set URL for ${DISCORD}`, exact: true }).click();
    const dialog = page.getByRole('dialog', { name: `Set URL for ${DISCORD}`, exact: true });
    await expect(dialog).toBeVisible();
    await dialog.getByLabel('Discord webhook URL').fill(`  ${DISCORD_URL}  `);
    await dialog.getByRole('button', { name: 'Save URL', exact: true }).click();
    await expect(dialog).toBeHidden();

    const patches = methodRequests({ mock, method: 'PATCH' });
    expect(patches).toHaveLength(1);
    expect(patches[0].pathname).toBe(`${DESTINATION_PATH}/${DISCORD}`);
    expect(patches[0].body).toMatchObject({ secrets: { webhook_url: DISCORD_URL } });

    await expect(waiting.getByRole('row', { name: new RegExp(`^${DISCORD}\\b`) })).toHaveCount(0);
    // header row + the one remaining waiting row
    await expect(waiting.getByRole('row')).toHaveCount(2);
    // The main table's scroll group, not the Waiting table (both share `.destinations__table`).
    const mainTable = page.getByRole('group', { name: 'Destinations', exact: true });
    const tableRow = mainTable.getByRole('row', { name: new RegExp(`^${DISCORD}\\b`) });
    await expect(tableRow).toHaveCount(1);
    await expect(tableRow).toContainText('Discord');
    await expect(tableRow).not.toContainText('****');
    await expect(tableRow).not.toContainText('123/abc');
    await expect(tableRow).toContainText('Enabled');
    await expect(
      page.getByRole('status').filter({ hasText: `${DISCORD} is now active.` }),
    ).toBeVisible();
    await expect(rowKebab({ page, row: DISCORD })).toBeFocused();
    expect(mock.unmocked).toEqual([]);
  });

  test('a stale write warns, sends nothing until Replace anyway, then exactly one PATCH', async ({
    page,
  }) => {
    const mock = await setup(page);
    await waitingSection(page)
      .getByRole('button', { name: `Set URL for ${WEBHOOK}`, exact: true })
      .click();
    const dialog = page.getByRole('dialog', { name: `Set URL for ${WEBHOOK}`, exact: true });
    await expect(dialog).toBeVisible();
    await dialog.getByLabel('Webhook URL').fill(WEBHOOK_URL);

    mock.bumpDestination({ name: WEBHOOK, by: 'app' });
    await dialog.getByRole('button', { name: 'Save URL', exact: true }).click();

    const warning = dialog.getByRole('alert').filter({ hasText: 'changed while the dialog' });
    await expect(warning).toBeVisible();
    await expect(warning).toContainText('The app (billing)');
    expect(methodRequests({ mock, method: 'PATCH' })).toHaveLength(0);
    expect(
      mock.reads.some((request) => request.pathname === `${DESTINATION_PATH}/${WEBHOOK}`),
    ).toBe(true);

    await dialog.getByRole('button', { name: 'Replace anyway', exact: true }).click();
    await expect(dialog).toBeHidden();
    const patches = methodRequests({ mock, method: 'PATCH' });
    expect(patches).toHaveLength(1);
    expect(patches[0].pathname).toBe(`${DESTINATION_PATH}/${WEBHOOK}`);
    expect(patches[0].body).toMatchObject({
      secrets: { url: WEBHOOK_URL, signing_secret: expect.stringMatching(MIN_SIGNING_SECRET) },
    });
    expect(mock.unmocked).toEqual([]);
  });

  test('delete confirm: Cancel sends nothing and returns focus, confirming sends one DELETE', async ({
    page,
  }) => {
    const mock = await setup(page);
    const waiting = waitingSection(page);
    const opener = waiting.getByRole('button', { name: `Delete ${WEBHOOK}`, exact: true });
    await opener.click();
    const dialog = page.getByRole('dialog', { name: 'Delete destination?', exact: true });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('About 1 waiting message');
    const cancel = dialog.getByRole('button', { name: `Cancel Delete ${WEBHOOK}`, exact: true });
    await expect(cancel).toBeFocused();
    await cancel.click();
    await expect(dialog).toBeHidden();
    expect(methodRequests({ mock, method: 'DELETE' })).toHaveLength(0);
    await expect(opener).toBeFocused();

    await opener.click();
    await dialog.getByRole('button', { name: `Confirm delete ${WEBHOOK}`, exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(waiting.getByRole('row', { name: new RegExp(`^${WEBHOOK}\\b`) })).toHaveCount(0);
    const deletes = methodRequests({ mock, method: 'DELETE' });
    expect(deletes).toHaveLength(1);
    expect(deletes[0].pathname).toBe(`${DESTINATION_PATH}/${WEBHOOK}`);
    expect(mock.unmocked).toEqual([]);
  });

  test('the suggestion card shows the fingerprint and never a masked URL', async ({ page }) => {
    const mock = await setup(page);
    const dialog = await openSetUrl({ page, name: DISCORD });
    const card = cardsOf(dialog);
    await expect(card).toHaveCount(1);
    await expect(card.locator('.destinations__fingerprint')).toContainText(FILLED_FINGERPRINT);
    expect((await dialog.textContent()) ?? '').not.toContain('/****');
    expect(mock.unmocked).toEqual([]);
  });

  test('one card per distinct URL lists destinations, personal sharers, heartbeats and routes', async ({
    page,
  }) => {
    const { extra, seed } = sharedSeed();
    const mock = await setup(page, { extra, seed });
    const dialog = await openSetUrl({ page, name: DISCORD });
    await expect(dialog.getByRole('heading', { name: SUGGESTIONS_HEADING })).toBeVisible();
    await expect(cardsOf(dialog)).toHaveCount(3);
    const shared = cardsOf(dialog).filter({ hasText: SHARED_FINGERPRINT });
    await expect(shared).toHaveCount(1);
    await expect(shared).toContainText(SECOND_SHARED);
    await expect(shared).toContainText(SOURCE_DISABLED);
    await expect(shared).toContainText('Ann laptop');
    await expect(shared.getByText('personal', { exact: true })).toHaveCount(1);
    await expect(shared).toContainText(`Copies from ${SECOND_SHARED}`);
    await expect(shared).toContainText('urls4irl · nightly');
    await expect(shared).toContainText('urls4irl / deploys*');
    const other = cardsOf(dialog).filter({ hasText: THIRD_FINGERPRINT });
    await expect(other).toContainText('No heartbeat checks');
    await expect(other).toContainText('No routes');
    expect((await dialog.textContent()) ?? '').not.toContain('/****');
    await shared.getByRole('button', { name: useLabel(SECOND_SHARED) }).click();
    await expect(dialog).toBeHidden();
    const posts = methodRequests({ mock, method: 'POST' }).filter((request) =>
      request.pathname.endsWith('/copy-url'),
    );
    expect(posts).toHaveLength(1);
    expect(posts[0].body).toEqual({ source: SECOND_SHARED });
    expect(mock.unmocked).toEqual([]);
  });

  test('a failed heartbeat or route list keeps every card with an unavailable note', async ({
    page,
  }) => {
    const { extra, seed } = sharedSeed();
    const mock = await setup(page, {
      extra,
      seed: { ...seed, heartbeatsListError: { status: 500, message: 'boom' } },
    });
    const dialog = await openSetUrl({ page, name: DISCORD });
    await expect(cardsOf(dialog)).toHaveCount(3);
    await expect(dialog.getByText('Heartbeat usage unavailable')).toHaveCount(3);
    await expect(cardsOf(dialog).filter({ hasText: SHARED_FINGERPRINT })).toContainText(
      'urls4irl / deploys*',
    );
    expect(mock.unmocked).toEqual([]);
  });

  test('a failed route list keeps every card, and its heartbeat list still shows', async ({
    page,
  }) => {
    const { extra, seed } = sharedSeed();
    const mock = await setup(page, {
      extra,
      seed: { ...seed, routesListError: { status: 500, message: 'boom' } },
    });
    const dialog = await openSetUrl({ page, name: DISCORD });
    await expect(cardsOf(dialog)).toHaveCount(3);
    await expect(dialog.getByText('Route usage unavailable')).toHaveCount(3);
    await expect(cardsOf(dialog).filter({ hasText: SHARED_FINGERPRINT })).toContainText(
      'urls4irl · nightly',
    );
    expect(mock.unmocked).toEqual([]);
  });

  test('picking a saved URL posts only the source name, sends no PATCH and fills the row', async ({
    page,
  }) => {
    const mock = await setup(page);
    const discordRow = waitingSection(page).getByRole('row', {
      name: new RegExp(`^${DISCORD}\\b`),
    });
    await expect(discordRow).toHaveCount(1);
    const dialog = await openSetUrl({ page, name: DISCORD });
    await expect(dialog.getByRole('heading', { name: SUGGESTIONS_HEADING })).toBeVisible();
    await dialog.getByRole('button', { name: useLabel(FILLED), exact: true }).click();
    await expect(dialog).toBeHidden();

    const posts = methodRequests({ mock, method: 'POST' }).filter(
      (request) => request.pathname === `${DESTINATION_PATH}/${DISCORD}/copy-url`,
    );
    expect(posts).toHaveLength(1);
    expect(posts[0].body).toEqual({ source: FILLED });
    expect(methodRequests({ mock, method: 'PATCH' })).toHaveLength(0);
    await expect(discordRow).toHaveCount(0);
    await expect(
      waitingSection(page).getByRole('row', { name: new RegExp(`^${WEBHOOK}\\b`) }),
    ).toHaveCount(1);
    expect(mock.unmocked).toEqual([]);
  });

  test('a load error shows the alert and Retry, no heading, and pasting still saves', async ({
    page,
  }) => {
    const mock = await setup(page, {
      seed: { urlSuggestionsError: { status: 500, message: 'boom' } },
    });
    const dialog = await openSetUrl({ page, name: DISCORD });
    await expect(
      dialog.getByRole('alert').filter({ hasText: "Couldn't load saved URLs" }),
    ).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Retry', exact: true })).toBeVisible();
    await expect(dialog.getByRole('heading', { name: SUGGESTIONS_HEADING })).toHaveCount(0);

    await dialog.getByLabel('Discord webhook URL').fill(DISCORD_URL);
    await dialog.getByRole('button', { name: 'Save URL', exact: true }).click();
    await expect(dialog).toBeHidden();
    const patches = methodRequests({ mock, method: 'PATCH' });
    expect(patches).toHaveLength(1);
    expect(patches[0].body).toMatchObject({ secrets: { webhook_url: DISCORD_URL } });
    expect(mock.unmocked).toEqual([]);
  });

  test('a refused pick keeps the dialog open and says the source cannot be copied', async ({
    page,
  }) => {
    const mock = await setup(page, { seed: { copyUrlRefusal: 'copy_source_unavailable' } });
    const dialog = await openSetUrl({ page, name: DISCORD });
    await dialog.getByRole('button', { name: useLabel(FILLED), exact: true }).click();
    await expect(
      dialog.getByRole('alert').filter({ hasText: `${FILLED} can no longer be copied` }),
    ).toBeVisible();
    await expect(dialog).toBeVisible();
    const posts = methodRequests({ mock, method: 'POST' }).filter((request) =>
      request.pathname.endsWith('/copy-url'),
    );
    expect(posts).toHaveLength(1);
    expect(methodRequests({ mock, method: 'PATCH' })).toHaveLength(0);
    expect(mock.unmocked).toEqual([]);
  });

  test('while the suggestions GET is held the loading text shows and no heading', async ({
    page,
  }) => {
    const mock = await setup(page);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(/\/url-suggestions(\?|$)/, async (route) => {
      await gate;
      await route.fallback();
    });
    const dialog = await openSetUrl({ page, name: DISCORD });
    try {
      await expect(dialog.getByText('Loading saved URLs…')).toBeVisible();
      await expect(dialog.getByRole('heading', { name: SUGGESTIONS_HEADING })).toHaveCount(0);
    } finally {
      release();
    }
    await expect(dialog.getByRole('heading', { name: SUGGESTIONS_HEADING })).toBeVisible();
    await expect(dialog.getByText('Loading saved URLs…')).toBeHidden();
    expect(mock.unmocked).toEqual([]);
  });

  test('a waiting row with no candidates shows no suggestions section', async ({ page }) => {
    const mock = await setup(page);
    const dialog = await openSetUrl({ page, name: WEBHOOK });
    await expect(dialog.getByRole('button', { name: 'Save URL', exact: true })).toBeVisible();
    // The GET is recorded on arrival; the loading text going away below is what proves it answered.
    await expect
      .poll(() => mock.reads.some((request) => request.pathname.endsWith('/url-suggestions')))
      .toBe(true);
    await expect(dialog.getByText('Loading saved URLs…')).toBeHidden();
    await expect(dialog.getByRole('heading', { name: /reuse a URL/ })).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: /^Use this URL/ })).toHaveCount(0);
    expect(mock.unmocked).toEqual([]);
  });

  test('a disabled filled source is listed with a Disabled pill and its pick posts the source', async ({
    page,
  }) => {
    const mock = await setup(page, {
      extra: [
        destinationWire({
          name: SOURCE_DISABLED,
          type: 'discord',
          kind: 'business',
          enabled: false,
          secrets: { webhook_url: 'https://discord.com/****' },
          filled_by: 'app',
          ownerKind: 'app',
          ownerAppId: 'urls4irl',
        }),
      ],
    });
    const dialog = await openSetUrl({ page, name: DISCORD });
    const disabledItem = cardsOf(dialog).filter({ hasText: SOURCE_DISABLED });
    const enabledItem = cardsOf(dialog).filter({ hasText: FILLED, hasNotText: SOURCE_DISABLED });
    await expect(disabledItem).toHaveCount(1);
    await expect(enabledItem).toHaveCount(1);
    await expect(disabledItem.getByText('Disabled', { exact: true })).toHaveCount(1);
    await expect(enabledItem.getByText('Disabled', { exact: true })).toHaveCount(0);

    await dialog.getByRole('button', { name: useLabel(SOURCE_DISABLED), exact: true }).click();
    await expect(dialog).toBeHidden();
    const posts = methodRequests({ mock, method: 'POST' }).filter((request) =>
      request.pathname.endsWith('/copy-url'),
    );
    expect(posts).toHaveLength(1);
    expect(posts[0].body).toEqual({ source: SOURCE_DISABLED });
    expect(mock.unmocked).toEqual([]);
  });
});

test.describe('operator fill at 420px', () => {
  test.use({ viewport: { width: 420, height: 900 } });

  test('the Waiting list and kebab actions render and the dialog fits with 44px buttons', async ({
    page,
  }) => {
    const mock = await setup(page);
    const waiting = waitingSection(page);
    // header row + 2 waiting rows
    await expect(waiting.getByRole('row')).toHaveCount(3);

    const kebab = rowKebab({ page, row: `${DISCORD} (waiting for a URL)` });
    await expectTouchTarget(kebab);
    const menu = await openRowMenu({ page, row: `${DISCORD} (waiting for a URL)` });
    const items = menu.getByRole('menuitem');
    await expect(items).toHaveCount(2);
    for (const item of await items.all()) {
      await expectTouchTarget(item);
    }
    await menu.getByRole('menuitem', { name: `Set URL for ${DISCORD}`, exact: true }).click();

    const dialog = page.getByRole('dialog', { name: `Set URL for ${DISCORD}`, exact: true });
    await expect(dialog).toBeVisible();
    await expectDialogInViewport(page);
    await expectTouchTarget(dialog.getByRole('button', { name: 'Save URL', exact: true }));
    await expectTouchTarget(dialog.getByRole('button', { name: 'Cancel', exact: true }));
    expect(methodRequests({ mock, method: 'PATCH' })).toHaveLength(0);
    expect(mock.unmocked).toEqual([]);
  });

  test('the Waiting table has its own columns, one line per row, and scrolls with the kebab pinned', async ({
    page,
  }) => {
    const disabledName = 'off_hook';
    const mock = await setup(page, {
      extra: [
        destinationWire({
          name: disabledName,
          type: 'webhook',
          kind: 'health',
          pending: true,
          enabled: false,
          waiting_count: 2,
          oldest_waiting_at: '2026-10-17T08:00:00Z',
          ownerKind: 'app',
          ownerAppId: 'urls4irl',
        }),
      ],
    });
    const waiting = waitingSection(page);
    const wrapper = waiting.locator('.destinations__scroll');
    await expect(wrapper).toBeVisible();

    // header + 3 rows
    await expect(waiting.getByRole('row')).toHaveCount(4);
    const headers = waiting.locator('thead th');
    for (const header of ['Owner', 'Kind', 'Type', 'Status']) {
      await expect(headers.getByText(header, { exact: true })).toHaveCount(1);
    }
    // maxRenderedLines only sees wrapping inside a text node, so also prove the secondary notes
    // (waiting since, Disabled by) sit inline instead of stacked under their main text.
    const subs = waiting.locator('.destinations__sub');
    expect(await subs.count()).toBeGreaterThan(0);
    for (const sub of await subs.all()) {
      expect(await sub.evaluate((element) => getComputedStyle(element).display)).toBe('inline');
    }
    expect(await maxRenderedLines({ root: waiting.locator('table') })).toBe(1);
    await expectNoPageOverflow(page);

    const metrics = await wrapper.evaluate((element) => ({
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
    }));
    expect(metrics.scrollWidth).toBeGreaterThan(metrics.clientWidth);

    const kebabs = waiting.locator('td.admin-table__kebab button');
    await expect(kebabs).toHaveCount(3);
    for (const kebab of await kebabs.all()) {
      await expect(kebab).toBeInViewport({ ratio: 1 });
    }

    await wrapper.evaluate((element) => {
      element.scrollLeft = element.scrollWidth;
    });
    expect(await wrapper.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
    expect(await page.evaluate(() => document.documentElement.scrollLeft)).toBe(0);
    for (const kebab of await kebabs.all()) {
      await expect(kebab).toBeInViewport({ ratio: 1 });
    }
    expect(mock.unmocked).toEqual([]);
  });

  for (const width of [420, 390]) {
    test(`the suggestion shows its fingerprint inside the dialog at ${width}px`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await expectSuggestionFingerprintInside(page);
    });
  }

  async function expectSuggestionFingerprintInside(page: Page): Promise<void> {
    const { extra, seed } = sharedSeed();
    const mock = await setup(page, { extra, seed });
    const menu = await openRowMenu({ page, row: `${DISCORD} (waiting for a URL)` });
    await menu.getByRole('menuitem', { name: `Set URL for ${DISCORD}`, exact: true }).click();
    const dialog = page.getByRole('dialog', { name: `Set URL for ${DISCORD}`, exact: true });
    await expect(cardsOf(dialog)).toHaveCount(3);
    const parts = [
      '.fill-form__suggestion-name',
      '.fill-form__suggestion-uses',
      '.fill-form__suggestion-heartbeats',
      '.fill-form__suggestion-routes',
      '.destination-form__button',
    ];
    const shared = cardsOf(dialog).filter({ hasText: SHARED_FINGERPRINT });
    for (const selector of parts) {
      const inside = await shared.locator(selector).evaluate((element) => {
        const box = element.getBoundingClientRect();
        const card = (
          element.closest('.fill-form__suggestion') as HTMLElement
        ).getBoundingClientRect();
        return (
          box.right <= card.right + 1 && box.left >= card.left - 1 && box.right <= window.innerWidth
        );
      });
      expect(inside, selector).toBe(true);
    }
    const noSideways = await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    );
    expect(noSideways).toBe(true);
    expect(mock.unmocked).toEqual([]);
  }

  test('the Use this URL button is full width with a 44px target and the dialog fits', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 900 });
    const mock = await setup(page);
    const menu = await openRowMenu({ page, row: `${DISCORD} (waiting for a URL)` });
    await menu.getByRole('menuitem', { name: `Set URL for ${DISCORD}`, exact: true }).click();
    const dialog = page.getByRole('dialog', { name: `Set URL for ${DISCORD}`, exact: true });
    await expect(dialog).toBeVisible();
    const use = dialog.getByRole('button', { name: useLabel(FILLED), exact: true });
    await expect(use).toBeVisible();
    await expectTouchTarget(use);
    const item = cardsOf(dialog).filter({ hasText: FILLED });
    const useBox = await use.boundingBox();
    // The row's content width (inside its padding): the full-width button fills exactly that.
    const contentWidth = await item.evaluate((element) => {
      const style = getComputedStyle(element);
      return element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    });
    if (useBox === null) {
      throw new Error('the Use button is not rendered');
    }
    expect(useBox.width).toBeGreaterThanOrEqual(contentWidth - 2);
    await expectDialogInViewport(page);
    expect(methodRequests({ mock, method: 'POST' })).toHaveLength(0);
    expect(mock.unmocked).toEqual([]);
  });
});
