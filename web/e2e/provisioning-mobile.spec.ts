import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

import {
  appWire,
  destinationWire,
  expectCellsCenteredInRow,
  expectNoPageOverflow,
  expectTouchTarget,
  mockDelivery,
  mockProvisioning,
  rowMenu,
} from './support/adminMocks';
import type { ProvisioningMock } from './support/adminMocks';

const PERSON_HASH = '76gzqgp4byjl6dje';
const USER_ID = `u_${PERSON_HASH}`;
const EMAIL = 'alice@example.com';

const SEED = {
  users: [{ user_id: USER_ID, apps: ['urls4irl'], topic_patterns: [`urls4irl-${PERSON_HASH}-*`] }],
  people: [{ person_hash: PERSON_HASH, email: EMAIL, created_at: '2026-07-19T18:12:03Z' }],
  apps: [appWire({ appId: 'urls4irl', displayName: 'URLs4IRL', description: 'Shared URL app' })],
};

type TableName = 'users' | 'people' | 'apps';

/** Each table's section: Users and People share a row label (the email) and the People tab. */
function section(page: Page, name: TableName): Locator {
  return page.locator(`section.${name}-table`);
}

async function setup(
  page: Page,
  viewport: { width: number; height: number },
): Promise<ProvisioningMock> {
  await page.setViewportSize(viewport);
  await mockDelivery(page);
  const mock = await mockProvisioning(page, SEED);
  await page.goto('/#people');
  await expect(section(page, 'users').getByRole('heading', { name: 'Users' })).toBeVisible();
  await expect(section(page, 'people').getByRole('heading', { name: 'People' })).toBeVisible();
  await showSection(page, 'apps');
  await expect(section(page, 'apps').getByRole('heading', { name: 'Apps' })).toBeVisible();
  return mock;
}

const TAB_OF: Record<TableName, string> = { users: 'People', people: 'People', apps: 'Apps' };

/** Makes the tab that owns this table the selected one (a no-op when it already is). */
async function showSection(page: Page, name: TableName): Promise<void> {
  const tab = page.getByRole('tab', { name: TAB_OF[name], exact: true });
  if ((await tab.getAttribute('aria-selected')) !== 'true') {
    await tab.click();
  }
  await expect(section(page, name)).toBeVisible();
}

function kebabIn({ page, name, row }: { page: Page; name: TableName; row: string }): Locator {
  return section(page, name).getByRole('button', { name: `Actions for ${row}`, exact: true });
}

async function openMenuIn({
  page,
  name,
  row,
}: {
  page: Page;
  name: TableName;
  row: string;
}): Promise<Locator> {
  await showSection(page, name);
  await kebabIn({ page, name, row }).click();
  const menu = rowMenu({ page, row });
  await expect(menu).toBeVisible();
  return menu;
}

test.describe('Provisioning at 420px', () => {
  let mock: ProvisioningMock;

  test.beforeEach(async ({ page }) => {
    mock = await setup(page, { width: 420, height: 900 });
  });

  test('one kebab per row, no inline buttons, no page overflow', async ({ page }) => {
    for (const name of ['users', 'people', 'apps'] as const) {
      await showSection(page, name);
      await expect(section(page, name).locator('tbody tr')).toHaveCount(1);
      await expect(section(page, name).locator('tbody .row-menu__trigger')).toHaveCount(1);
      await expect(section(page, name).locator('tbody button:not(.row-menu__trigger)')).toHaveCount(
        0,
      );
    }
    await expectNoPageOverflow(page);
  });

  test('menu items are touch targets and the menu is keyboard navigable', async ({ page }) => {
    const menu = await openMenuIn({ page, name: 'users', row: EMAIL });
    const items = menu.getByRole('menuitem');
    // Reset password, Deprovision urls4irl, Delete.
    await expect(items).toHaveCount(3);
    for (let index = 0; index < 3; index += 1) {
      await expectTouchTarget(items.nth(index));
    }
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();

    await showSection(page, 'users');
    await kebabIn({ page, name: 'users', row: EMAIL }).focus();
    await page.keyboard.press('Enter');
    await expect(menu).toBeVisible();
    await page.keyboard.press('End');
    await expect(
      menu.getByRole('menuitem', { name: `Delete ${EMAIL}`, exact: true }),
    ).toBeFocused();
    await page.keyboard.press('Home');
    await expect(items.first()).toBeFocused();
  });

  test('Escape returns focus to the kebab', async ({ page }) => {
    for (const { name, row } of [
      { name: 'users', row: EMAIL },
      { name: 'people', row: EMAIL },
      { name: 'apps', row: 'URLs4IRL' },
    ] as const) {
      const menu = await openMenuIn({ page, name, row });
      await page.keyboard.press('Escape');
      await expect(menu).toBeHidden();
      await expect(kebabIn({ page, name, row })).toBeFocused();
    }
  });

  const CONFIRM_CASES = [
    {
      label: 'Users Deprovision',
      name: 'users',
      row: EMAIL,
      item: `Deprovision URLs4IRL (urls4irl) for ${EMAIL}`,
      title: 'Deprovision app access?',
      cancel: `Cancel Deprovision URLs4IRL (urls4irl) for ${EMAIL}`,
      confirm: 'Confirm deprovision URLs4IRL (urls4irl)',
      request: 'POST /delivery/v1/admin/deprovision',
      body: { app_id: 'urls4irl', user_id: USER_ID },
    },
    {
      label: 'Users Delete',
      name: 'users',
      row: EMAIL,
      item: `Delete ${EMAIL}`,
      title: 'Delete user?',
      cancel: `Cancel Delete ${EMAIL}`,
      confirm: `Confirm delete ${EMAIL}`,
      request: `DELETE /delivery/v1/admin/users/${USER_ID}`,
      body: null,
    },
    {
      label: 'People Delete',
      name: 'people',
      row: EMAIL,
      item: `Delete ${EMAIL}`,
      title: 'Delete person?',
      cancel: `Cancel Delete ${EMAIL}`,
      confirm: `Confirm delete ${EMAIL}`,
      // A person delete is a full teardown: it deletes the person's ntfy user.
      request: `DELETE /delivery/v1/admin/users/${USER_ID}`,
      body: null,
    },
    {
      label: 'Apps Remove',
      name: 'apps',
      row: 'URLs4IRL',
      item: 'Remove URLs4IRL',
      title: 'Remove app?',
      cancel: 'Cancel Remove URLs4IRL',
      confirm: 'Confirm remove URLs4IRL',
      request: 'POST /delivery/v1/admin/apps/urls4irl/deprovision',
      body: { app_id: 'urls4irl' },
    },
  ] as const;

  for (const confirmCase of CONFIRM_CASES) {
    test(`${confirmCase.label}: Cancel sends nothing, Confirm sends the request`, async ({
      page,
    }) => {
      const { name, row } = confirmCase;

      let menu = await openMenuIn({ page, name, row });
      await menu.getByRole('menuitem', { name: confirmCase.item, exact: true }).click();
      const dialog = page.getByRole('dialog', { name: confirmCase.title, exact: true });
      await expect(dialog).toBeVisible();
      await dialog.getByRole('button', { name: confirmCase.cancel, exact: true }).click();
      await expect(dialog).toBeHidden();
      await expect(kebabIn({ page, name, row })).toBeFocused();
      expect(mock.mutations).toEqual([]);

      menu = await openMenuIn({ page, name, row });
      await menu.getByRole('menuitem', { name: confirmCase.item, exact: true }).click();
      await dialog.getByRole('button', { name: confirmCase.confirm, exact: true }).click();
      await expect(dialog).toBeHidden();
      await expect
        .poll(() => mock.mutations.map((request) => `${request.method} ${request.pathname}`))
        .toEqual([confirmCase.request]);
      expect(mock.mutations[0].body).toEqual(confirmCase.body);
      expect(mock.unmocked).toEqual([]);
    });
  }

  test('Apps kebab Edit opens the dialog; Escape returns focus to the same kebab', async ({
    page,
  }) => {
    const menu = await openMenuIn({ page, name: 'apps', row: 'URLs4IRL' });
    await menu.getByRole('menuitem', { name: 'Edit URLs4IRL', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Edit app urls4irl', exact: true });
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(kebabIn({ page, name: 'apps', row: 'URLs4IRL' })).toBeFocused();
  });
});

test.describe('Provisioning at 1280px', () => {
  test.beforeEach(async ({ page }) => {
    await setup(page, { width: 1280, height: 900 });
  });

  test('inline buttons, no kebab', async ({ page }) => {
    await expect(page.locator('.row-menu__trigger')).toHaveCount(0);
    await showSection(page, 'users');
    const users = section(page, 'users');
    await expect(
      users.getByRole('button', { name: `Reset password for ${EMAIL}`, exact: true }),
    ).toBeVisible();
    await expect(users.getByRole('button', { name: 'Deprovision urls4irl' })).toBeVisible();
    await expect(users.getByRole('button', { name: `Delete ${EMAIL}`, exact: true })).toBeVisible();
    await expect(
      section(page, 'people').getByRole('button', { name: `Delete ${EMAIL}`, exact: true }),
    ).toBeVisible();
    await expectNoPageOverflow(page);
    await showSection(page, 'apps');
    const apps = section(page, 'apps');
    await expect(apps.getByRole('button', { name: 'Edit URLs4IRL', exact: true })).toBeVisible();
    await expect(apps.getByRole('button', { name: 'Remove URLs4IRL', exact: true })).toBeVisible();
    await expectNoPageOverflow(page);
  });
});

for (const viewport of [
  { name: '420px', width: 420, height: 900 },
  { name: '1280px', width: 1280, height: 900 },
]) {
  test.describe(`row centring at ${viewport.name}`, () => {
    test('Users, People and Apps tables centre every cell on the row', async ({ page }) => {
      await setup(page, viewport);
      for (const name of ['users', 'people', 'apps'] as const) {
        await showSection(page, name);
        await expectCellsCenteredInRow({ row: section(page, name).locator('tbody tr').first() });
      }
    });

    test('Routing Destinations table centres every cell on the row', async ({ page }) => {
      await page.setViewportSize(viewport);
      await mockProvisioning(page);
      await mockDelivery(page, {
        destinations: [destinationWire({ name: 'hook1', type: 'webhook' })],
      });
      await page.goto('/#routing');
      await expectCellsCenteredInRow({
        row: page.locator('.destinations__table tbody tr').first(),
      });
    });
  });
}

interface Box {
  left: number;
  right: number;
}

function tablistOf(page: Page): Locator {
  return page.getByRole('tablist');
}

function fadeOf({ page, side }: { page: Page; side: 'start' | 'end' }): Locator {
  return page.locator(`.app-tabs__fade--${side}`);
}

async function fadeOpacity(fade: Locator): Promise<string> {
  return fade.evaluate((element) => getComputedStyle(element).opacity);
}

async function boxOf(locator: Locator): Promise<Box> {
  const box = await locator.boundingBox();
  if (box === null) {
    throw new Error('element has no bounding box');
  }
  return { left: box.x, right: box.x + box.width };
}

/** Asserts `tab` lies inside the tablist's box and clear of every visible fade. */
async function expectTabClearInRow({ page, tab }: { page: Page; tab: Locator }): Promise<void> {
  const row = await boxOf(tablistOf(page));
  const box = await boxOf(tab);
  expect(box.left).toBeGreaterThanOrEqual(row.left - 1);
  expect(box.right).toBeLessThanOrEqual(row.right + 1);
  for (const side of ['start', 'end'] as const) {
    const fade = fadeOf({ page, side });
    if ((await fadeOpacity(fade)) === '1') {
      const fadeBox = await boxOf(fade);
      expect(box.right <= fadeBox.left + 1 || box.left >= fadeBox.right - 1).toBe(true);
    }
  }
}

/**
 * A tall spacer keeps the page scrollable whichever panel is shown (a shorter panel would
 * otherwise clamp scrollY and mask or fake a page jump), then scrolls the page to `scrollTo`.
 */
async function addPageSpacer({ page, scrollTo }: { page: Page; scrollTo: number }): Promise<void> {
  await page.evaluate((top) => {
    const spacer = document.createElement('div');
    spacer.style.height = '3000px';
    document.body.append(spacer);
    window.scrollTo(0, top);
  }, scrollTo);
}

test.describe('Tab row at 320px', () => {
  test.beforeEach(async ({ page }) => {
    await setup(page, { width: 320, height: 700 });
  });

  test('the row overflows and shows only the end fade at scroll start', async ({ page }) => {
    const overflow = await tablistOf(page).evaluate((element) => ({
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
    }));
    expect(overflow.scrollWidth).toBeGreaterThan(overflow.clientWidth);
    // setup() selects Apps, which sits after Overview and may scroll the row; start from scroll 0.
    await tablistOf(page).evaluate((element) => {
      element.scrollLeft = 0;
    });
    await expect.poll(() => fadeOpacity(fadeOf({ page, side: 'end' }))).toBe('1');
    await expect.poll(() => fadeOpacity(fadeOf({ page, side: 'start' }))).toBe('0');
    await expectNoPageOverflow(page);
  });

  test('End selects the last tab, clear of the fade, without moving the page', async ({ page }) => {
    await addPageSpacer({ page, scrollTo: 120 });
    // The test's own focus() may scroll the page to the tab; measure after it.
    await page.getByRole('tab', { name: 'People', exact: true }).focus();
    const scrollBefore = await page.evaluate(() => window.scrollY);
    await page.keyboard.press('End');
    const last = page.getByRole('tab').last();
    await expect(last).toHaveAttribute('aria-selected', 'true');
    await expect.poll(() => fadeOpacity(fadeOf({ page, side: 'start' }))).toBe('1');
    expect(await fadeOpacity(fadeOf({ page, side: 'end' }))).toBe('0');
    await expectTabClearInRow({ page, tab: last });
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
  });

  test('selecting a tab after scrolling the row away brings it back into view', async ({
    page,
  }) => {
    const tabs = page.getByRole('tab');
    // el.click() selects without Playwright's own scroll-into-view, so only the app can bring
    // the tab back (this guards the offsetLeft basis).
    async function selectWithoutScrolling(tab: Locator): Promise<void> {
      await tab.evaluate((element) => {
        (element as HTMLElement).click();
      });
    }
    async function scrollRowTo(position: 'start' | 'middle' | 'end'): Promise<void> {
      await tablistOf(page).evaluate((element, where) => {
        const max = element.scrollWidth - element.clientWidth;
        element.scrollLeft = where === 'start' ? 0 : where === 'middle' ? max / 2 : max;
      }, position);
    }

    await selectWithoutScrolling(tabs.nth(1));
    await scrollRowTo('end');
    await selectWithoutScrolling(tabs.first());
    await expect(tabs.first()).toHaveAttribute('aria-selected', 'true');
    await expectTabClearInRow({ page, tab: tabs.first() });
    await expect.poll(() => fadeOpacity(fadeOf({ page, side: 'start' }))).toBe('0');

    await scrollRowTo('start');
    await selectWithoutScrolling(tabs.last());
    await expect(tabs.last()).toHaveAttribute('aria-selected', 'true');
    await expectTabClearInRow({ page, tab: tabs.last() });

    await scrollRowTo('middle');
    await selectWithoutScrolling(tabs.nth(1));
    await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');
    await expectTabClearInRow({ page, tab: tabs.nth(1) });
  });

  test('a hash-driven selection scrolls only the row', async ({ page }) => {
    await addPageSpacer({ page, scrollTo: 150 });
    const scrollBefore = await page.evaluate(() => window.scrollY);
    await page.evaluate(() => {
      window.location.hash = '#heartbeats';
    });
    await expect(page.getByRole('tab', { name: 'Heartbeats' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expectTabClearInRow({ page, tab: page.getByRole('tab', { name: 'Heartbeats' }) });
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
  });

  test('a direct load on #heartbeats does not scroll the page', async ({ page }) => {
    // beforeEach already loaded '/'; leave the document so this is a real initial load, not a
    // same-document hash navigation (route mocks persist across navigations).
    await page.goto('about:blank');
    await page.goto('/#heartbeats');
    await expect(page.getByRole('tab', { name: 'Heartbeats' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expectTabClearInRow({ page, tab: page.getByRole('tab', { name: 'Heartbeats' }) });
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
  });

  test('the fades never take pointer events', async ({ page }) => {
    for (const side of ['start', 'end'] as const) {
      const events = await fadeOf({ page, side }).evaluate(
        (element) => getComputedStyle(element).pointerEvents,
      );
      expect(events).toBe('none');
    }
  });

  test('resizing to 1280px hides both fades', async ({ page }) => {
    await expect.poll(() => fadeOpacity(fadeOf({ page, side: 'end' }))).toBe('1');
    await page.setViewportSize({ width: 1280, height: 700 });
    await expect.poll(() => fadeOpacity(fadeOf({ page, side: 'end' }))).toBe('0');
    expect(await fadeOpacity(fadeOf({ page, side: 'start' }))).toBe('0');
  });
});

test.describe('Tab row at 390px', () => {
  test('no page overflow and every tab is a touch-height target', async ({ page }) => {
    await setup(page, { width: 390, height: 800 });
    await expectNoPageOverflow(page);
    const tabs = page.getByRole('tab');
    const count = await tabs.count();
    for (let index = 0; index < count; index += 1) {
      await expectTouchTarget(tabs.nth(index));
    }
  });
});
