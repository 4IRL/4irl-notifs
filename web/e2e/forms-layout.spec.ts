import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

import {
  appWire,
  expectNoPageOverflow,
  mockDelivery,
  mockProvisioning,
} from './support/adminMocks';

const PERSON_HASH = '76gzqgp4byjl6dje';
const SEED = {
  users: [{ user_id: `u_${PERSON_HASH}`, apps: ['urls4irl'], topic_patterns: [] }],
  people: [
    { person_hash: PERSON_HASH, email: 'alice@example.com', created_at: '2026-07-19T18:12:03Z' },
  ],
  apps: [appWire({ appId: 'urls4irl', displayName: 'URLs4IRL', description: '' })],
};

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

async function box(locator: Locator): Promise<Box> {
  const found = await locator.boundingBox();
  if (found === null) {
    throw new Error('element has no bounding box');
  }
  return found;
}

async function openTab({
  page,
  tab,
  beforeGoto,
}: {
  page: Page;
  tab: 'Apps' | 'People';
  beforeGoto?: () => Promise<void>;
}): Promise<void> {
  await mockDelivery(page);
  await mockProvisioning(page, SEED);
  await beforeGoto?.();
  await page.goto('/');
  await page.getByRole('tab', { name: tab, exact: true }).click();
}

const FORMS = [
  { tab: 'Apps', form: 'section.add-app-form', table: 'section.apps-table' },
  { tab: 'People', form: 'section.provision-form', table: 'section.users-table' },
] as const;

for (const { tab, form, table } of FORMS) {
  test.describe(`${tab} tab form at 1280px`, () => {
    test('is as wide as the table below it and its fields share a row', async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 900 });
      await openTab({ page, tab });
      const formBox = await box(page.locator(form));
      const tableBox = await box(page.locator(table));

      expect(Math.abs(formBox.width - tableBox.width)).toBeLessThan(1);
      expect(formBox.y).toBeLessThan(tableBox.y);

      const inputs = page.locator(`${form} form input`);
      const first = await box(inputs.nth(0));
      const second = await box(inputs.nth(1));
      expect(Math.abs(first.y - second.y)).toBeLessThan(1);

      // The submit lines up with the inputs, not the labels.
      const submit = await box(page.locator(`${form} form > button[type="submit"]`));
      expect(Math.abs(submit.y + submit.height - (first.y + first.height))).toBeLessThan(1);
      expect(first.height).toBeGreaterThanOrEqual(44);
    });
  });

  test.describe(`${tab} tab form at 390px`, () => {
    test('stacks into one column with touch-height controls and no overflow', async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 900 });
      await openTab({ page, tab });

      const inputs = page.locator(`${form} form input`);
      const first = await box(inputs.nth(0));
      const second = await box(inputs.nth(1));
      expect(second.y).toBeGreaterThan(first.y + first.height - 1);
      expect(Math.abs(first.x - second.x)).toBeLessThan(1);
      expect(first.height).toBeGreaterThanOrEqual(44);
      const submit = await box(page.locator(`${form} form > button[type="submit"]`));
      expect(submit.height).toBeGreaterThanOrEqual(44);
      await expectNoPageOverflow(page);
    });
  });
}

test('the post-provision token reveal stays inside the card', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await openTab({
    page,
    tab: 'People',
    // Registered after the mocks so it wins (Playwright runs the latest matching route first).
    beforeGoto: async () => {
      await page.route('**/delivery/v1/admin/provision', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            user_id: 'u_abcdefgh23456777',
            app_id: 'urls4irl',
            person_hash: 'abcdefgh23456777',
            topic_pattern: 'urls4irl-abcdefgh23456777-*',
            token: 'tk_e2e_secret',
            password: 'abcd-efgh-ijkm-npqr',
          }),
        });
      });
    },
  });
  const provision = page.locator('section.provision-form');
  await provision.getByLabel('App ID').fill('urls4irl');
  await provision.getByLabel('Email').fill('alice@example.com');
  await provision.getByRole('button', { name: 'Provision', exact: true }).click();

  const reveal = page.locator('.provision-form__token-reveal');
  await expect(reveal).toBeVisible();
  const card = await box(page.locator('section.provision-form'));
  const revealBox = await box(reveal);
  expect(revealBox.x).toBeGreaterThanOrEqual(card.x);
  expect(revealBox.x + revealBox.width).toBeLessThanOrEqual(card.x + card.width + 0.5);
  await expectNoPageOverflow(page);
});
