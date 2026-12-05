import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

import {
  destinationWire,
  expectDialogInViewport,
  expectTouchTarget,
  mockDelivery,
  mockProvisioning,
  openRowMenu,
  rowKebab,
} from './support/adminMocks';
import type { DestinationDeliveryMock, RecordedRequest } from './support/adminMocks';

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

async function setup(page: Page): Promise<DestinationDeliveryMock> {
  await mockProvisioning(page);
  const mock = await mockDelivery(page, {
    destinations: [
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
    await expect(tableRow).toContainText('Discord****Enabled');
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
});
