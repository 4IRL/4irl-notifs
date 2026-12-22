import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

import {
  destinationWire,
  expectNoPageOverflow,
  expectTouchTarget,
  heartbeatAppBindings,
  heartbeatWire,
  mockDelivery,
  mockProvisioning,
  openHeartbeats,
  openRowMenu,
} from './support/adminMocks';
import type { DeliveryMockSeed } from './support/adminMocks';

// Heartbeat and route forms list only the destinations the chosen app can use, with an inline
// "share it" path for another app's destination. The delivery API is mocked at the network layer.

const VIEWPORTS = [
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'mobile 390px', width: 390, height: 844 },
] as const;

function destinationSeed(): DeliveryMockSeed {
  return {
    destinations: [
      destinationWire({ name: 'hook1', type: 'webhook' }),
      destinationWire({
        name: 'urls_own',
        type: 'webhook',
        ownerKind: 'app',
        ownerAppId: 'urls4irl',
      }),
      destinationWire({
        name: 'mc_ops',
        type: 'webhook',
        ownerKind: 'app',
        ownerAppId: 'minecrafting',
      }),
      // A long unbroken name must wrap, not widen the page, at 390px.
      destinationWire({
        name: `long_${'a'.repeat(55)}`,
        type: 'webhook',
        ownerKind: 'app',
        ownerAppId: 'minecrafting',
      }),
    ],
    identityBindings: heartbeatAppBindings(),
  };
}

for (const viewport of VIEWPORTS) {
  test.describe(`heartbeat destinations at ${viewport.name}`, () => {
    test('offers per-app options, prunes on app change and shares inline', async ({ page }) => {
      const { mock, section } = await openHeartbeats({
        page,
        seed: destinationSeed(),
        viewport,
      });
      await section.getByRole('button', { name: 'Add check', exact: true }).click();
      const form = section.getByRole('form', { name: 'Add check' });

      await expect(
        form.getByText('Choose an app to see its own and shared destinations'),
      ).toBeVisible();
      await expect(form.getByRole('checkbox', { name: /^hook1/ })).toBeVisible();
      await expect(form.getByRole('checkbox', { name: /^mc_ops/ })).toHaveCount(0);

      await form.getByLabel('App ID').selectOption('urls4irl');
      await expect(form.getByRole('checkbox', { name: /^urls_own/ })).toBeVisible();
      await expect(form.getByRole('checkbox', { name: /^mc_ops/ })).toHaveCount(0);
      await form.getByRole('checkbox', { name: /^urls_own/ }).check();

      // Switching to another app unticks and announces what it cannot use.
      await form.getByLabel('App ID').selectOption('minecrafting');
      await expect(
        form.getByText('Unticked urls_own: minecrafting cannot use them.'),
      ).toBeVisible();
      await form.getByLabel('App ID').selectOption('urls4irl');

      await form.getByText(/^Other apps' destinations/).click();
      await expectNoPageOverflow(page);
      const share = form.getByRole('button', { name: 'Share mc_ops with urls4irl' });
      await expectTouchTarget(share);
      await share.click();
      await expectNoPageOverflow(page);
      await form.getByRole('button', { name: 'Share with urls4irl' }).click();
      await expect(form.getByRole('checkbox', { name: /^mc_ops/ })).toBeChecked();
      await expect(form.getByText('Shared mc_ops with urls4irl and ticked it.')).toBeVisible();
      await expect(form.getByRole('checkbox', { name: /^mc_ops/ })).toBeFocused();

      await form.getByLabel('Check name').fill('nightly');
      await form.getByRole('button', { name: 'Add check', exact: true }).click();
      await expect(section.getByRole('form', { name: 'Add check' })).toHaveCount(0);

      const shareIndex = mock.mutations.findIndex((request) =>
        request.pathname.endsWith('/destinations/mc_ops/shared-apps'),
      );
      const createIndex = mock.mutations.findIndex(
        (request) => request.pathname === '/delivery/v1/admin/heartbeats',
      );
      expect(shareIndex).toBeGreaterThanOrEqual(0);
      expect(createIndex).toBeGreaterThan(shareIndex);
      expect(mock.unmocked).toEqual([]);
      await expectNoPageOverflow(page);
    });

    test('an edit keeps an unusable saved destination marked and blocks Save until unticked', async ({
      page,
    }) => {
      const seed = destinationSeed();
      seed.heartbeats = [
        heartbeatWire({
          id: 1,
          appId: 'urls4irl',
          name: 'nightly',
          destinations: [{ name: 'mc_ops', type: 'webhook', enabled: true }],
        }),
      ];
      const { mock, section } = await openHeartbeats({ page, seed, viewport });
      if (viewport.width < 600) {
        const menu = await openRowMenu({ page, row: 'urls4irl/nightly' });
        await menu.getByRole('menuitem', { name: 'Edit urls4irl/nightly', exact: true }).click();
      } else {
        await section.getByRole('button', { name: 'Edit urls4irl/nightly' }).click();
      }
      const dialog = page.getByRole('dialog');
      const box = dialog.getByRole('checkbox', { name: /^mc_ops/ });
      await expect(box).toBeChecked();
      await expect(
        dialog.getByText('(not usable by urls4irl — untick to save)').first(),
      ).toBeVisible();
      await expect(dialog.getByRole('button', { name: 'Save', exact: true })).toHaveAttribute(
        'aria-disabled',
        'true',
      );
      // aria-disabled does not stop the click: the form must refuse to send anything.
      await dialog.getByRole('button', { name: 'Save', exact: true }).click({ force: true });
      expect(mock.mutations).toEqual([]);
      await box.click();
      await dialog.getByRole('checkbox', { name: /^hook1/ }).check();
      await expect(dialog.getByRole('button', { name: 'Save', exact: true })).not.toHaveAttribute(
        'aria-disabled',
        'true',
      );
      expect(mock.mutations).toEqual([]);
    });
  });
}

test('a destination offered, then not offered after a remove on another tab', async ({ page }) => {
  await mockProvisioning(page);
  const seed = destinationSeed();
  seed.destinations = [
    destinationWire({ name: 'hook1', type: 'webhook' }),
    destinationWire({
      name: 'mc_ops',
      type: 'webhook',
      ownerKind: 'app',
      ownerAppId: 'minecrafting',
      shared_apps: ['urls4irl'],
    }),
  ];
  await mockDelivery(page, seed);
  await page.setViewportSize(VIEWPORTS[0]);
  await page.goto('/#heartbeats');
  const section = page.getByRole('region', { name: 'Heartbeats' });
  await section.getByRole('button', { name: 'Add check', exact: true }).click();
  let form = section.getByRole('form', { name: 'Add check' });
  await form.getByLabel('App ID').selectOption('urls4irl');
  await expect(form.getByRole('checkbox', { name: /^mc_ops/ })).toBeVisible();
  await form.getByRole('button', { name: 'Cancel', exact: true }).click();

  await page.getByRole('tab', { name: 'Routing', exact: true }).click();
  const menu = await openRowMenu({ page, row: 'mc_ops' });
  await menu.getByRole('menuitem', { name: 'Edit mc_ops', exact: true }).click();
  const dialog = page.getByRole('dialog');
  const group = dialog.getByRole('group', { name: 'Also usable by' });
  await group.getByRole('button', { name: /^Stop sharing mc_ops with .*urls4irl/ }).click();
  await dialog.getByRole('button', { name: /^Confirm stop sharing/ }).click();
  await expect(group.getByText('Not shared with any other app.')).toBeVisible();
  await dialog.locator('.destination-form__button--ghost', { hasText: 'Close' }).click();

  await page.getByRole('tab', { name: 'Heartbeats', exact: true }).click();
  await section.getByRole('button', { name: 'Add check', exact: true }).click();
  form = section.getByRole('form', { name: 'Add check' });
  await form.getByLabel('App ID').selectOption('urls4irl');
  await expect(form.getByRole('checkbox', { name: /^hook1/ })).toBeVisible();
  await expect(form.getByRole('checkbox', { name: /^mc_ops/ })).toHaveCount(0);
});

async function openAddRoute(page: Page) {
  await page.getByRole('button', { name: 'Add route', exact: true }).click();
  return page.getByRole('form', { name: 'Add route' });
}

test('the route form marks a ticked destination the new pattern cannot use and gates Save', async ({
  page,
}) => {
  await mockProvisioning(page);
  await mockDelivery(page, destinationSeed());
  await page.setViewportSize(VIEWPORTS[0]);
  await page.goto('/#routing');
  const form = await openAddRoute(page);
  await form.getByLabel('App pattern').fill('urls4irl');
  await form.getByLabel('Channel pattern').fill('alerts*');
  await form.getByRole('checkbox', { name: /^urls_own/ }).check();

  await form.getByLabel('App pattern').fill('*');
  await expect(
    form.locator('label', { hasText: /^urls_own/ }).getByText('(not usable by * — untick to save)'),
  ).toBeVisible();
  await expectNoPageOverflow(page);
  await expect(form.getByRole('checkbox', { name: /^urls_own/ })).toBeChecked();
  await expect(form.getByRole('button', { name: 'Add route', exact: true })).toHaveAttribute(
    'aria-disabled',
    'true',
  );
  // Unticking removes the unusable row, so click rather than uncheck (no state to verify).
  await form.getByRole('checkbox', { name: /^urls_own/ }).click();
  await expect(form.getByRole('button', { name: 'Add route', exact: true })).not.toHaveAttribute(
    'aria-disabled',
    'true',
  );
});
