import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

import {
  appWire,
  destinationWire,
  expectNoPageOverflow,
  mockDelivery,
  mockProvisioning,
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
