import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

import {
  appWire,
  destinationWire,
  expectDialogInViewport,
  expectNoPageOverflow,
  expectTouchTarget,
  mockDelivery,
  mockProvisioning,
  openRowMenu,
} from './support/adminMocks';
import type { DeliveryMockSeed } from './support/adminMocks';

// The "Also usable by" group of the destination edit dialog and its table column, in a real
// browser on a desktop and a phone viewport. Both APIs are mocked at the network layer.

const VIEWPORTS = [
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'mobile 390px', width: 390, height: 844 },
] as const;

const OWNED = 'chores_hook';
// The Remove button's name carries the app's display label, so match on the id.
const REMOVE_URLS = new RegExp(`^Stop sharing ${OWNED} with .*urls4irl`);
const SHARED_DELETE = /\/shared-apps\/[^/]+$/;

async function openEditor(page: Page): Promise<void> {
  // Destination rows keep their actions in the kebab menu at every width.
  const menu = await openRowMenu({ page, row: OWNED });
  await menu.getByRole('menuitem', { name: `Edit ${OWNED}`, exact: true }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
}

async function setup({
  page,
  viewport,
  seed = {},
  sharedApps = [],
}: {
  page: Page;
  viewport: { width: number; height: number };
  seed?: DeliveryMockSeed;
  sharedApps?: string[];
}) {
  await mockProvisioning(page, {
    apps: [
      appWire({ appId: 'chores4irl', displayName: 'Chores' }),
      appWire({ appId: 'urls4irl', displayName: 'URLs' }),
      appWire({ appId: 'discord_bot', displayName: 'Bot' }),
    ],
  });
  const mock = await mockDelivery(page, {
    destinations: [
      destinationWire({
        name: OWNED,
        type: 'webhook',
        ownerKind: 'app',
        ownerAppId: 'chores4irl',
        shared_apps: sharedApps,
      }),
    ],
    ...seed,
  });
  await page.setViewportSize(viewport);
  await page.goto('/#routing');
  await expect(page.locator('.destinations__table tbody tr')).toHaveCount(1);
  return mock;
}

for (const viewport of VIEWPORTS) {
  test.describe(`also usable by at ${viewport.name}`, () => {
    test('add then remove a shared app', async ({ page }) => {
      const mock = await setup({ page, viewport });
      await openEditor(page);
      const dialog = page.getByRole('dialog');
      const group = dialog.getByRole('group', { name: 'Also usable by' });
      await expect(group.getByText('Not shared with any other app.')).toBeVisible();

      await group.getByLabel('Add an app').selectOption({ value: 'urls4irl' });
      const add = group.getByRole('button', { name: 'Add', exact: true });
      await expectTouchTarget(add);
      await add.click();
      await expect(group.getByRole('status')).toHaveText(`Shared ${OWNED} with urls4irl.`);
      const remove = group.getByRole('button', { name: REMOVE_URLS });
      await expect(remove).toBeVisible();
      await expectTouchTarget(remove);
      await expectDialogInViewport(page);

      const posts = mock.mutations.filter((request) => request.method === 'POST');
      expect(posts).toHaveLength(1);
      expect(posts[0].pathname).toBe(`/delivery/v1/admin/destinations/${OWNED}/shared-apps`);
      expect(posts[0].body).toEqual({ app_id: 'urls4irl' });

      await remove.click();
      await expect(dialog.getByRole('button', { name: /^Confirm stop sharing/ })).toBeVisible();
      await expectDialogInViewport(page);
      await dialog.getByRole('button', { name: /^Confirm stop sharing/ }).click();
      await expect(group.getByText('Not shared with any other app.')).toBeVisible();
      await expect(group.getByRole('status')).toHaveText(`Stopped sharing ${OWNED} with urls4irl.`);
      await expect(group.getByRole('heading', { name: 'Also usable by' })).toBeFocused();

      const deletes = mock.mutations.filter((request) => request.method === 'DELETE');
      expect(deletes).toHaveLength(1);
      expect(deletes[0].pathname).toMatch(SHARED_DELETE);
      expect(mock.unmocked).toEqual([]);
      await expectNoPageOverflow(page);
    });

    test('a refused remove shows the server message and keeps the share', async ({ page }) => {
      await setup({
        page,
        viewport,
        sharedApps: ['urls4irl'],
        seed: {
          sharedAppRemoveError: {
            status: 409,
            code: 'shared_app_in_use',
            message: 'urls4irl still has a route to this destination',
          },
        },
      });
      await openEditor(page);
      const dialog = page.getByRole('dialog');
      const group = dialog.getByRole('group', { name: 'Also usable by' });
      const remove = group.getByRole('button', { name: REMOVE_URLS });
      await remove.click();
      await dialog.getByRole('button', { name: /^Confirm stop sharing/ }).click();
      await expect(group.getByRole('alert')).toHaveText(
        'urls4irl still has a route to this destination',
      );
      await expect(remove).toBeVisible();
      await expect(remove).toBeFocused();
      await expectDialogInViewport(page);
    });
  });
}

test('a share added on Destinations survives a tab switch without a reload', async ({ page }) => {
  await setup({ page, viewport: VIEWPORTS[0] });
  await openEditor(page);
  const dialog = page.getByRole('dialog');
  const group = dialog.getByRole('group', { name: 'Also usable by' });
  await group.getByLabel('Add an app').selectOption({ value: 'discord_bot' });
  await group.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(group.getByRole('status')).toHaveText(`Shared ${OWNED} with discord_bot.`);
  await dialog.locator('.destination-form__button--ghost', { hasText: 'Close' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);

  const row = page.locator('.destinations__table tbody tr');
  await expect(row.locator('.also-usable')).toContainText('discord_bot');

  await page.getByRole('tab', { name: 'Heartbeats', exact: true }).click();
  await page.getByRole('tab', { name: 'Routing', exact: true }).click();
  await expect(row.locator('.also-usable')).toContainText('discord_bot');
});
