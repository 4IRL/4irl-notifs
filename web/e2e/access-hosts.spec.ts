import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

import {
  destinationWire,
  expectDialogInViewport,
  expectNoPageOverflow,
  expectOneLine,
  expectTouchTarget,
  expectWrapped,
  heartbeatAppBindings,
  heartbeatWire,
  mockDelivery,
  mockProvisioning,
  openHeartbeats,
} from './support/adminMocks';
import type { DeliveryMock, DeliveryMockSeed } from './support/adminMocks';

// The Access hosts section of the Heartbeats tab: register and remove through the UI against the
// stateful delivery mock, the saved-row outside-only note following the registered hosts without a
// page reload, the error states, and the phone layout. No stack is needed.

const PHONE = { width: 375, height: 812 };
const HEARTBEATS_PATH = '/delivery/v1/admin/heartbeats';
const HOSTS_PATH = '/delivery/v1/admin/access-hosts';
const OUTSIDE_ONLY_NOTE =
  /Registered Access host: this check is probed only by the outside watchdog/;
// Four 63-character labels plus the dots: 63*3 + 61 + 3 = 253 characters, the DNS maximum.
const LONG_HOST = ['a'.repeat(63), 'b'.repeat(63), 'c'.repeat(63), 'd'.repeat(61)].join('.');

function choresCheck(): Record<string, unknown> {
  return heartbeatWire({
    id: 21,
    name: 'chores_site',
    lastPingAt: null,
    lastPingKind: null,
    probe: { external: true, url: 'https://chores.4irl.app/health' },
  });
}

function heartbeatReads(mock: DeliveryMock): number {
  return mock.reads.filter((request) => request.pathname === HEARTBEATS_PATH).length;
}

function section(page: Page): Locator {
  return page.getByRole('region', { name: 'Access hosts' });
}

test.describe('Access hosts: register and remove', () => {
  test('registers then removes a host; the row note flips both ways without a reload', async ({
    page,
  }) => {
    const { mock } = await openHeartbeats({ page, seed: { heartbeats: [choresCheck()] } });
    const hosts = section(page);
    const row = page.locator('.heartbeats__table tbody tr');
    await expect(row).toHaveCount(1);
    await expect(hosts.getByText(/No Access hosts registered/)).toBeVisible();
    await expect(row.getByText(OUTSIDE_ONLY_NOTE)).toHaveCount(0);

    // Register: the raw input goes on the wire, the list and the row follow.
    await hosts.getByLabel('Hostname').fill('Chores.4irl.app.');
    const readsBeforeRegister = heartbeatReads(mock);
    await hosts.getByRole('button', { name: 'Register host' }).click();

    await expect(hosts.getByText('Registered chores.4irl.app.')).toBeVisible();
    const registers = mock.mutations.filter((request) => request.method === 'POST');
    expect(registers).toHaveLength(1);
    expect(registers[0].pathname).toBe(HOSTS_PATH);
    expect(registers[0].body).toEqual({ host: 'Chores.4irl.app.' });
    const listed = hosts.getByRole('row', { name: /chores\.4irl\.app/ });
    await expect(listed).toContainText('1 external check');
    await expect(row.getByText(OUTSIDE_ONLY_NOTE)).toBeVisible();
    await expect.poll(() => heartbeatReads(mock)).toBe(readsBeforeRegister + 1);
    // Settled: the UI is idle, so no further heartbeats GET follows the one register triggered.
    await expect(hosts.getByRole('button', { name: 'Register host' })).toBeEnabled();
    expect(heartbeatReads(mock)).toBe(readsBeforeRegister + 1);

    // Remove: the dialog counts the affected check, the DELETE path is encoded, the note goes.
    await hosts.getByRole('button', { name: 'Remove chores.4irl.app' }).click();
    const dialog = page.getByRole('dialog', { name: 'Remove Access host?' });
    await expect(dialog).toContainText('1 external check matches this host');
    const readsBeforeRemove = heartbeatReads(mock);
    await dialog.getByRole('button', { name: 'Remove host' }).click();

    await expect(
      hosts.getByText(
        'Removed chores.4irl.app. 1 external check matched this host and will probe without the Access token.',
      ),
    ).toBeVisible();
    const removals = mock.mutations.filter((request) => request.method === 'DELETE');
    expect(removals).toHaveLength(1);
    expect(removals[0].pathname).toBe(`${HOSTS_PATH}/chores.4irl.app`);
    await expect(row.getByText(OUTSIDE_ONLY_NOTE)).toHaveCount(0);
    await expect(hosts.getByText(/No Access hosts registered/)).toBeVisible();
    await expect.poll(() => heartbeatReads(mock)).toBe(readsBeforeRemove + 1);
    await expect(hosts.getByRole('button', { name: 'Register host' })).toBeEnabled();
    expect(heartbeatReads(mock)).toBe(readsBeforeRemove + 1);
    expect(mock.unmocked).toEqual([]);
  });
});

test.describe('Access hosts: error states', () => {
  test('a rejected register shows the server message inline as an alert', async ({ page }) => {
    const { mock } = await openHeartbeats({
      page,
      seed: {
        accessHostRegisterError: { status: 400, message: 'enter the hostname only' },
      },
    });
    const hosts = section(page);
    await hosts.getByLabel('Hostname').fill('https://chores.4irl.app/path');
    await hosts.getByRole('button', { name: 'Register host' }).click();

    await expect(
      hosts.getByRole('alert').filter({ hasText: 'enter the hostname only' }),
    ).toBeVisible();
    await expect(hosts.getByLabel('Hostname')).toHaveAttribute('aria-invalid', 'true');
    expect(mock.mutations.filter((request) => request.method === 'POST')[0].body).toEqual({
      host: 'https://chores.4irl.app/path',
    });
    expect(mock.unmocked).toEqual([]);
  });

  test('a failed list load shows the failure with Retry, and Retry recovers', async ({ page }) => {
    await mockProvisioning(page);
    const seed: DeliveryMockSeed = {
      destinations: [destinationWire({ name: 'hook1', type: 'webhook' })],
      identityBindings: heartbeatAppBindings(),
      accessHosts: [{ host: 'dates.propersi.app' }],
      accessHostsListError: { status: 503, message: 'access hosts unavailable' },
    };
    const mock = await mockDelivery(page, seed);
    await page.goto('/#heartbeats');
    const hosts = section(page);

    await expect(
      hosts
        .getByRole('alert')
        .filter({ hasText: "Couldn't load Access hosts: access hosts unavailable" }),
    ).toBeVisible();
    await expect(hosts.getByText('dates.propersi.app')).toHaveCount(0);

    seed.accessHostsListError = undefined;
    await hosts.getByRole('button', { name: 'Retry' }).click();

    await expect(hosts.getByText('dates.propersi.app')).toBeVisible();
    await expect(hosts.getByRole('button', { name: 'Retry' })).toHaveCount(0);
    expect(mock.unmocked).toEqual([]);
  });
});

test.describe('Access hosts: phone layout', () => {
  test('long hosts wrap in the card list, table cells never wrap, nothing overflows, and every control is a 44px target', async ({
    page,
  }) => {
    const { mock } = await openHeartbeats({
      page,
      viewport: PHONE,
      seed: {
        heartbeats: [choresCheck()],
        accessHosts: [{ host: LONG_HOST }, { host: 'chores.4irl.app' }],
      },
    });
    const hosts = section(page);
    const longHost = hosts.locator('.access-hosts__host', { hasText: LONG_HOST });
    await expect(longHost).toBeVisible();
    await expect(hosts.locator('.access-hosts__list')).toBeVisible();
    await expectNoPageOverflow(page);
    await expectWrapped(longHost);
    // The note sits in a table cell: one line, and the wrapper (not the page) scrolls to it.
    const note = page.locator('.heartbeats__sub--wrap').filter({ hasText: OUTSIDE_ONLY_NOTE });
    await expectOneLine(note);
    const wrapperScrolls = await note.evaluate((element) => {
      const wrapper = element.closest('.admin-table__scroll');
      return wrapper !== null && wrapper.scrollWidth > wrapper.clientWidth;
    });
    expect(wrapperScrolls).toBe(true);

    await expectTouchTarget(hosts.getByRole('button', { name: 'Register host' }));
    await expectTouchTarget(hosts.getByRole('button', { name: `Remove ${LONG_HOST}` }));
    await expectTouchTarget(hosts.getByRole('button', { name: 'Remove chores.4irl.app' }));
    await expectTouchTarget(hosts.locator('summary'));

    await hosts.getByRole('button', { name: `Remove ${LONG_HOST}` }).click();
    await expectDialogInViewport(page);
    await expect(page.getByRole('dialog')).toContainText('No external checks match this host');
    expect(mock.unmocked).toEqual([]);
  });
});
