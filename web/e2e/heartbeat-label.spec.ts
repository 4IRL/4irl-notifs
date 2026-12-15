import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

import {
  destinationWire,
  expectNoPageOverflow,
  heartbeatAppBindings,
  heartbeatWire,
  mockDelivery,
  mockProvisioning,
  watchdogTargetWire,
} from './support/adminMocks';
import type { DeliveryMock, DeliveryMockSeed } from './support/adminMocks';

// The operator display label on heartbeat checks: add, edit and clear through the UI, the
// label-first table row, and the Overview watchdog card. The delivery API is mocked at the
// network layer (`mockDelivery`), so no stack is needed.

const DESKTOP = { width: 1280, height: 900 };
const PHONE = { width: 375, height: 812 };
const LONG_LABEL = 'L'.repeat(80);
const ROW_SELECTOR = '.heartbeats__table tbody tr';

function minutesAgo(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

async function openHeartbeats({
  page,
  seed = {},
  viewport = DESKTOP,
}: {
  page: Page;
  seed?: DeliveryMockSeed;
  viewport?: { width: number; height: number };
}): Promise<{ mock: DeliveryMock; section: Locator }> {
  await mockProvisioning(page);
  const mock = await mockDelivery(page, {
    destinations: [destinationWire({ name: 'hook1', type: 'webhook' })],
    identityBindings: heartbeatAppBindings(),
    ...seed,
  });
  await page.setViewportSize(viewport);
  await page.goto('/#heartbeats');
  const section = page.getByRole('region', { name: 'Heartbeats' });
  await expect(section.getByRole('button', { name: 'Add check', exact: true })).toBeEnabled();
  return { mock, section };
}

/** The element has a real width and its content does not overflow its own box (retried). */
async function expectNotClipped(target: Locator): Promise<void> {
  await expect
    .poll(() =>
      target.evaluate((element) => ({
        fits: element.scrollWidth <= element.clientWidth + 1,
        visible: element.clientWidth > 0,
      })),
    )
    .toEqual({ fits: true, visible: true });
}

/** The element's text wraps onto more than one line (retried). */
async function expectWrapped(target: Locator): Promise<void> {
  await expect
    .poll(() =>
      target.evaluate(
        (element) => element.clientHeight > 1.5 * parseFloat(getComputedStyle(element).lineHeight),
      ),
    )
    .toBe(true);
}

function card(page: Page): Locator {
  return page.getByRole('region', { name: 'External watchdog' });
}

function watchdogSeed(targetIds: string[]): DeliveryMockSeed {
  return {
    watchdog: {
      reported_at: minutesAgo(2),
      run_at: minutesAgo(2),
      stale: false,
      stale_after_seconds: 900,
      targets: targetIds.map((id) => watchdogTargetWire({ id })),
    },
  };
}

function externalProbe(): { external: true; url: string } {
  return { external: true, url: 'https://status.example.com/health' };
}

test.describe('heartbeat display label: add, edit, clear', () => {
  test('adds a labelled push check, edits the label focused, then clears it', async ({ page }) => {
    const { mock, section } = await openHeartbeats({ page });

    // Add with a label: the POST carries it and the row leads with it.
    await section.getByRole('button', { name: 'Add check', exact: true }).click();
    const addForm = section.getByRole('form', { name: 'Add check' });
    await addForm.getByLabel('App ID').selectOption('minecrafting');
    await addForm.getByLabel('Check name').fill('daily_report');
    await addForm.getByLabel('Display label', { exact: true }).fill('  Nightly report  ');
    await addForm.getByRole('button', { name: 'Add check', exact: true }).click();

    await expect(section.getByText('Added minecrafting/daily_report.')).toBeVisible();
    const creates = mock.mutations.filter((request) => request.method === 'POST');
    expect(creates).toHaveLength(1);
    expect(creates[0].body).toMatchObject({
      app_id: 'minecrafting',
      name: 'daily_report',
      label: 'Nightly report',
    });
    const row = page.locator(ROW_SELECTOR);
    await expect(row).toHaveCount(1);
    await expect(row.locator('.heartbeats__label')).toHaveText('Nightly report');
    await expect(row.locator('.heartbeats__ident')).toContainText(
      /minecrafting\s*\/\s*daily_report/,
    );

    // Edit: opens focused on the label; changing it updates the row without a reload.
    await row.getByRole('button', { name: 'Edit minecrafting/daily_report' }).click();
    const dialog = page.getByRole('dialog', { name: 'Edit minecrafting/daily_report' });
    const labelField = dialog.getByLabel('Display label', { exact: true });
    await expect(labelField).toBeFocused();
    await expect(labelField).toHaveValue('Nightly report');
    await labelField.fill('Morning report');
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();

    await expect(dialog).toHaveCount(0);
    const edits = mock.mutations.filter((request) => request.method === 'PATCH');
    expect(edits).toHaveLength(1);
    expect(edits[0].body).toEqual({ label: 'Morning report' });
    await expect(row.locator('.heartbeats__label')).toHaveText('Morning report');

    // Clear: an empty field sends null and the row returns to the unlabelled markup.
    await row.getByRole('button', { name: 'Edit minecrafting/daily_report' }).click();
    await expect(labelField).toBeFocused();
    await labelField.fill('');
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();

    await expect(dialog).toHaveCount(0);
    const allEdits = mock.mutations.filter((request) => request.method === 'PATCH');
    expect(allEdits).toHaveLength(2);
    expect(allEdits[1].body).toEqual({ label: null });
    await expect(row.locator('.heartbeats__label')).toHaveCount(0);
    await expect(row.locator('.heartbeats__ident')).toHaveCount(0);
    await expect(row.locator('.heartbeats__check')).toContainText(
      /minecrafting\s*\/\s*daily_report/,
    );
    expect(mock.unmocked).toEqual([]);
  });
});

test.describe('heartbeat display label: long label layout', () => {
  test('desktop: an unbroken 80-character label wraps inside the lead cell', async ({ page }) => {
    await openHeartbeats({
      page,
      seed: {
        heartbeats: [heartbeatWire({ id: 1, name: 'nightly_backup', displayLabel: LONG_LABEL })],
      },
    });
    const label = page.locator(`${ROW_SELECTOR} .heartbeats__label`);
    await expect(label).toHaveText(LONG_LABEL);
    // Not cut off by the ellipsis: the text is wider than nothing and fits its own box.
    await expectNotClipped(label);
  });

  test('phone: an unbroken 80-character label causes no page overflow and stays readable', async ({
    page,
  }) => {
    await openHeartbeats({
      page,
      viewport: PHONE,
      seed: {
        heartbeats: [heartbeatWire({ id: 1, name: 'nightly_backup', displayLabel: LONG_LABEL })],
      },
    });
    const label = page.locator(`${ROW_SELECTOR} .heartbeats__label`);
    await expect(label).toHaveText(LONG_LABEL);
    await expectNoPageOverflow(page);
    // The table wrapper may scroll sideways, but the label itself is not clipped.
    await expectNotClipped(label);
  });
});

test.describe('heartbeat display label on the Overview watchdog card', () => {
  const PROBE_CHECKS = [
    heartbeatWire({
      id: 11,
      name: 'site_labelled',
      displayLabel: 'Marketing site',
      lastPingAt: null,
      lastPingKind: null,
      probe: externalProbe(),
    }),
    heartbeatWire({
      id: 12,
      name: 'site_plain',
      lastPingAt: null,
      lastPingKind: null,
      probe: externalProbe(),
    }),
  ];

  test('desktop: the labelled row shows the label over "app / name · probe-id", at the same height', async ({
    page,
  }) => {
    await mockProvisioning(page);
    const mock = await mockDelivery(page, {
      heartbeats: PROBE_CHECKS,
      ...watchdogSeed(['probe-11', 'probe-12']),
    });
    await page.setViewportSize(DESKTOP);
    await page.goto('/#overview');

    const labelled = card(page).locator('.watchdog-card__target', { hasText: 'Marketing site' });
    await expect(labelled.locator('.watchdog-card__name')).toHaveText('Marketing site');
    await expect(labelled.locator('.watchdog-card__id')).toHaveText(
      'urls4irl / site_labelled · probe-11',
    );
    const plain = card(page).locator('.watchdog-card__target', { hasText: 'probe-12' });
    await expect(plain.locator('.watchdog-card__name')).toHaveText('urls4irl / site_plain');
    await expect(plain.locator('.watchdog-card__id')).toHaveText('probe-12');

    await expect
      .poll(async () => {
        const labelledBox = await labelled.boundingBox();
        const plainBox = await plain.boundingBox();
        return labelledBox === null || plainBox === null
          ? Number.POSITIVE_INFINITY
          : Math.abs(labelledBox.height - plainBox.height);
      })
      .toBeLessThanOrEqual(1);
    expect(mock.unmocked).toEqual([]);
  });

  test('phone: an unbroken 80-character label wraps inside the card row', async ({ page }) => {
    await mockProvisioning(page);
    await mockDelivery(page, {
      heartbeats: [
        heartbeatWire({
          id: 11,
          name: 'site_labelled',
          displayLabel: LONG_LABEL,
          lastPingAt: null,
          lastPingKind: null,
          probe: externalProbe(),
        }),
      ],
      ...watchdogSeed(['probe-11']),
    });
    await page.setViewportSize(PHONE);
    await page.goto('/#overview');

    const name = card(page).locator('.watchdog-card__name');
    await expect(name).toHaveText(LONG_LABEL);
    await expectNoPageOverflow(page);
    await expectNotClipped(name);
    // It wrapped onto more than one line, inside its own target row.
    await expectWrapped(name);
    const rowBox = await card(page).locator('.watchdog-card__target').boundingBox();
    const nameBox = await name.boundingBox();
    expect(
      rowBox !== null &&
        nameBox !== null &&
        nameBox.x + nameBox.width <= rowBox.x + rowBox.width + 1,
    ).toBe(true);
  });
});
