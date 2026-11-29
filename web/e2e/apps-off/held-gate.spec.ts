import { expect, test } from '@playwright/test';

import { appWire, mockDelivery, mockProvisioning } from '../support/adminMocks';
import type { DeliveryMock } from '../support/adminMocks';

// Runs only in the `chromium-apps-off` project: a second build with VITE_APPS_ENABLED
// explicitly 'false', where the held-messages gate opens on a Delivery visit, never at page load.

const HELD_PATH = '/delivery/v1/admin/held-messages';
const READYZ_PATH = '/delivery/readyz';
const DESTINATIONS_PATH = '/delivery/v1/admin/destinations';

function readsOf({ mock, pathname }: { mock: DeliveryMock; pathname: string }): number {
  return mock.reads.filter((request) => request.pathname === pathname).length;
}

test('with Apps off, a Heartbeats visit makes no held-messages request and a Routing visit makes one', async ({
  page,
}) => {
  const mock = await mockDelivery(page);
  await mockProvisioning(page, { apps: [appWire({ appId: 'urls4irl', displayName: 'URLs4IRL' })] });

  await page.goto('/#heartbeats');
  const checker = page.getByRole('region', { name: 'Heartbeat checker' });
  await expect(checker).toBeVisible();
  await expect(page.locator('#heartbeats-heading')).toBeVisible();
  // Positive signals that the Heartbeats load settled: the checker status rendered from the
  // readiness response and Add check is enabled (destinations loaded).
  await expect(checker.getByText(/^Running · last run /)).toBeVisible();
  await expect(
    page.getByRole('region', { name: 'Heartbeats' }).getByRole('button', {
      name: 'Add check',
      exact: true,
    }),
  ).toBeEnabled();
  // A short settle lets a (wrongly) opened gate fire its request before asserting there was none.
  await page.waitForTimeout(500);
  expect(readsOf({ mock, pathname: HELD_PATH })).toBe(0);

  await page.getByRole('tab', { name: 'Routing', exact: true }).click();
  await expect(page.getByRole('region', { name: 'delivery-api' })).toBeVisible();
  await expect.poll(() => readsOf({ mock, pathname: HELD_PATH })).toBe(1);

  // One shared load across both visits.
  await expect.poll(() => readsOf({ mock, pathname: READYZ_PATH })).toBe(1);
  await expect.poll(() => readsOf({ mock, pathname: DESTINATIONS_PATH })).toBe(1);
  expect(mock.unmocked).toEqual([]);
});
