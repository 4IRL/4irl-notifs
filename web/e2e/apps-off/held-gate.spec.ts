import { expect, test } from '@playwright/test';

import { appWire, mockDelivery, mockProvisioning } from '../support/adminMocks';
import type { DeliveryMock } from '../support/adminMocks';

// Runs only in the `chromium-apps-off` project: a second build with VITE_APPS_ENABLED
// explicitly 'false' (destinations on). The held-messages gate no longer waits for a tab visit:
// it opens at page load, once, and later tab visits add no extra read.

const HELD_PATH = '/delivery/v1/admin/held-messages';
const READYZ_PATH = '/delivery/readyz';
const DESTINATIONS_PATH = '/delivery/v1/admin/destinations';

function readsOf({ mock, pathname }: { mock: DeliveryMock; pathname: string }): number {
  return mock.reads.filter((request) => request.pathname === pathname).length;
}

test('with Apps off, held-messages is read once at page load and tab visits add no extra read', async ({
  page,
}) => {
  const mock = await mockDelivery(page);
  await mockProvisioning(page, { apps: [appWire({ appId: 'urls4irl', displayName: 'URLs4IRL' })] });

  await page.goto('/');
  // Overview is the landing tab; its status card settles from the readiness response.
  await expect(page.getByRole('region', { name: 'delivery-api' })).toBeVisible();
  await expect.poll(() => readsOf({ mock, pathname: HELD_PATH })).toBe(1);
  // A short settle lets a (wrongly) repeated read fire before asserting there was none.
  await page.waitForTimeout(500);
  expect(readsOf({ mock, pathname: HELD_PATH })).toBe(1);
  // Overview reads destinations once, for the Needs attention waiting-URL count only.
  await expect.poll(() => readsOf({ mock, pathname: DESTINATIONS_PATH })).toBe(1);

  await page.getByRole('tab', { name: 'Heartbeats', exact: true }).click();
  const checker = page.getByRole('region', { name: 'Heartbeat checker' });
  await expect(checker).toBeVisible();
  await expect(
    page.getByRole('region', { name: 'Heartbeats' }).getByRole('button', {
      name: 'Add check',
      exact: true,
    }),
  ).toBeEnabled();

  await page.getByRole('tab', { name: 'Routing', exact: true }).click();
  await expect(page.getByText('No destinations yet.')).toBeVisible();
  await page.waitForTimeout(500);

  expect(readsOf({ mock, pathname: HELD_PATH })).toBe(1);
  expect(readsOf({ mock, pathname: READYZ_PATH })).toBe(1);
  // The Overview attention read plus the one shared Heartbeats/Routing load.
  await expect.poll(() => readsOf({ mock, pathname: DESTINATIONS_PATH })).toBe(2);
  expect(mock.unmocked).toEqual([]);
});
