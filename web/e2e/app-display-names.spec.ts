import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

import {
  appWire,
  destinationWire,
  expectNoPageOverflow,
  identityBindingWire,
  identityRequestWire,
  mockDelivery,
  mockProvisioning,
  rowKebab,
  rowMenu,
} from './support/adminMocks';

const PERSON_HASH = '76gzqgp4byjl6dje';
const USER_ID = `u_${PERSON_HASH}`;
const EMAIL = 'alice@example.com';
const LONG_NAME = 'A very long display name that would overflow a pill if it never truncated';

const SEED = {
  users: [{ user_id: USER_ID, apps: ['urls4irl'], topic_patterns: [`urls4irl-${PERSON_HASH}-*`] }],
  people: [{ person_hash: PERSON_HASH, email: EMAIL, created_at: '2026-07-19T18:12:03Z' }],
  apps: [
    appWire({ appId: 'urls4irl', displayName: 'URLs4IRL', description: 'Shared URL app' }),
    appWire({ appId: 'chores4irl', displayName: LONG_NAME, description: null }),
  ],
};

async function setup(page: Page, viewport: { width: number; height: number }) {
  await page.setViewportSize(viewport);
  await mockDelivery(page, {
    destinations: [
      destinationWire({
        name: 'chores_hook',
        type: 'webhook',
        ownerKind: 'app',
        ownerAppId: 'chores4irl',
      }),
    ],
  });
  await mockProvisioning(page, SEED);
}

test.describe('App display names, wide layout', () => {
  test.beforeEach(async ({ page }) => {
    await setup(page, { width: 1280, height: 900 });
    await page.goto('/#people');
  });

  test('a user chip shows the name beside the id, and the deprovision dialog names both', async ({
    page,
  }) => {
    const chip = page.locator('.users-table__chip', { hasText: 'urls4irl' });
    await expect(chip).toContainText('URLs4IRL');
    await expect(chip.locator('.app-label__id')).toHaveText('urls4irl');
    const nameBox = await chip.locator('.app-label__name').boundingBox();
    const idBox = await chip.locator('.app-label__id').boundingBox();
    // Beside: same line, the id to the right of the name.
    expect(idBox!.x).toBeGreaterThan(nameBox!.x);
    expect(Math.abs(idBox!.y - nameBox!.y)).toBeLessThan(nameBox!.height);

    await page.getByRole('button', { name: 'Deprovision URLs4IRL (urls4irl)' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('URLs4IRL (urls4irl)');
  });

  test('a long name truncates inside an owner badge and keeps the full id', async ({ page }) => {
    await page.goto('/#routing');
    const badge = page.locator('.owner-badge--app', { hasText: 'chores4irl' }).first();
    await expect(badge).toBeVisible();
    await expect(badge.locator('.app-label__id')).toHaveText('chores4irl');
    await expect(badge.locator('.app-label__name')).toHaveAttribute('title', LONG_NAME);
    const truncated = await badge
      .locator('.app-label__name')
      .evaluate((element) => element.scrollWidth > element.clientWidth);
    expect(truncated).toBe(true);
    // The id never truncates: its whole box sits inside the badge's box.
    const badgeBox = await badge.boundingBox();
    const idBox = await badge.locator('.app-label__id').boundingBox();
    expect(idBox!.x + idBox!.width).toBeLessThanOrEqual(badgeBox!.x + badgeBox!.width + 0.5);
    const idStyle = await badge
      .locator('.app-label__id')
      .evaluate((element) => getComputedStyle(element).textOverflow);
    expect(idStyle).toBe('clip');
    await expectNoPageOverflow(page);
  });
});

const NAMED_APP = 'apps_birthdays';
const UNNAMED_APP = 'plainapp';
const PENDING_APP = 'apps_longname';
// 70+ characters, a few words: it must wrap inside the pending cell, never widen the table.
const PENDING_LONG_NAME =
  'The Extraordinarily Verbose Birthday Reminder And Celebration Planner Service';

async function setupIdentities(page: Page, viewport: { width: number; height: number }) {
  await page.setViewportSize(viewport);
  await mockDelivery(page, {
    identityBindings: [
      identityBindingWire({ appId: NAMED_APP }),
      identityBindingWire({ appId: UNNAMED_APP }),
    ],
    identityRequests: [identityRequestWire({ id: 7, appId: PENDING_APP })],
  });
  await mockProvisioning(page, {
    apps: [
      appWire({ appId: NAMED_APP, displayName: 'Birthdays' }),
      appWire({ appId: PENDING_APP, displayName: PENDING_LONG_NAME }),
    ],
  });
  await page.goto('/#apps');
}

for (const { label, viewport, compact } of [
  { label: 'wide (1280)', viewport: { width: 1280, height: 900 }, compact: false },
  { label: 'phone (390)', viewport: { width: 390, height: 844 }, compact: true },
]) {
  test.describe(`Approved apps and pending requests, ${label}`, () => {
    test.beforeEach(async ({ page }) => {
      await setupIdentities(page, viewport);
    });

    test('Approved apps show the name and the id in their own columns; an unnamed app shows only its id', async ({
      page,
    }) => {
      const section = page.getByRole('region', { name: 'App identities' });
      const approved = section.getByRole('table', { name: 'Approved apps' });
      await expect(approved.getByRole('columnheader', { name: 'App name' })).toBeVisible();
      await expect(approved.getByRole('columnheader', { name: 'App ID' })).toBeVisible();

      const named = approved.locator(`tr[data-app-id="${NAMED_APP}"]`);
      await expect(named.locator('td').nth(0)).toHaveText('Birthdays');
      await expect(named.locator('td').nth(1)).toContainText(NAMED_APP);
      await expect(named.locator('td').nth(0)).toHaveAttribute('title', `Birthdays (${NAMED_APP})`);

      const unnamed = approved.locator(`tr[data-app-id="${UNNAMED_APP}"]`);
      await expect(unnamed.locator('td').nth(0)).toHaveText('No name');
      await expect(unnamed.locator('td').nth(0)).toHaveAttribute('title', UNNAMED_APP);
      await expect(unnamed.locator('td').nth(1)).toContainText(UNNAMED_APP);

      // Formatted action names for the named app, the bare id for the unnamed one.
      if (compact) {
        await rowKebab({ page, row: `Birthdays (${NAMED_APP})` }).click();
        await expect(
          page.getByRole('menuitem', { name: `Unbind Birthdays (${NAMED_APP})` }),
        ).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(page.getByRole('menu')).toHaveCount(0);
        await rowKebab({ page, row: UNNAMED_APP }).click();
        await expect(page.getByRole('menuitem', { name: `Unbind ${UNNAMED_APP}` })).toBeVisible();
        await page.keyboard.press('Escape');
      } else {
        await expect(
          section.getByRole('button', { name: `Unbind Birthdays (${NAMED_APP})`, exact: true }),
        ).toBeVisible();
        await expect(
          section.getByRole('button', { name: `Unbind ${UNNAMED_APP}`, exact: true }),
        ).toBeVisible();
      }
    });

    test('a pending request shows the name beside the id and a very long name stays bounded', async ({
      page,
    }) => {
      const section = page.getByRole('region', { name: 'App identities' });
      const row = section.locator('tr[data-request-id="7"]');
      const lead = row.locator('td').first();
      await expect(lead.locator('.app-label__name')).toHaveText(PENDING_LONG_NAME);
      await expect(lead.locator('.app-label__id')).toHaveText(PENDING_APP);

      // The cell wraps the name (max 16rem) instead of growing with it.
      const nameBox = await lead.locator('.app-label__name').boundingBox();
      expect(nameBox!.width).toBeLessThanOrEqual(260);
      // The whole cell is bounded by the 16rem name plus padding, not by the name's length.
      const leadBox = await lead.boundingBox();
      expect(leadBox!.width).toBeLessThanOrEqual(nameBox!.width + 64);
      await expectNoPageOverflow(page);
    });

    if (compact) {
      test('the App name and App ID columns both exist, the wrapper scrolls sideways, the page does not', async ({
        page,
      }) => {
        const section = page.getByRole('region', { name: 'App identities' });
        const approved = section.getByRole('table', { name: 'Approved apps' });
        await expect(approved.locator('thead th')).toContainText(['App name', 'App ID']);
        const wrapper = approved.locator(
          'xpath=ancestor::div[contains(@class, "app-identities__scroll")]',
        );
        const metrics = await wrapper.evaluate((element) => ({
          scrollWidth: element.scrollWidth,
          clientWidth: element.clientWidth,
          overflowX: getComputedStyle(element).overflowX,
        }));
        expect(['auto', 'scroll']).toContain(metrics.overflowX);
        expect(metrics.scrollWidth).toBeGreaterThan(metrics.clientWidth);
        await expectNoPageOverflow(page);
      });
    }
  });
}

test.describe('App display names, compact layout', () => {
  test.beforeEach(async ({ page }) => {
    await setup(page, { width: 420, height: 900 });
    await page.goto('/#apps');
  });

  test('the Apps table shows the id with the name beneath, and the menu dialog names both', async ({
    page,
  }) => {
    const lead = page.locator('.apps-table__lead', { hasText: 'urls4irl' });
    await expect(lead.locator('.apps-table__id')).toHaveText('urls4irl');
    await expect(lead.locator('.admin-table__sub').first()).toHaveText('URLs4IRL');

    await page.getByRole('tab', { name: 'People' }).click();
    const users = page.locator('section.users-table');
    await users.getByRole('button', { name: `Actions for ${EMAIL}`, exact: true }).click();
    await expect(rowMenu({ page, row: EMAIL })).toBeVisible();
    await page.getByRole('menuitem', { name: /Deprovision URLs4IRL \(urls4irl\)/ }).click();
    await expect(page.getByRole('dialog')).toContainText('URLs4IRL (urls4irl)');
    await expectNoPageOverflow(page);
  });
});
