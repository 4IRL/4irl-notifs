import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

import {
  DECOY_TOKEN,
  READY_BODY,
  TIMESTAMP,
  deliveryWire,
  destinationWire,
  expectDialogInViewport,
  expectNoPageOverflow,
  expectTouchTarget,
  heartbeatAppBindings,
  heartbeatWire,
  identityBindingWire,
  personalDestinationWire,
  identityKeyWire,
  identityRegistrarWire,
  identityRequestWire,
  maxRenderedLines,
  mockDelivery,
  mockProvisioning,
  openRowMenu,
  rowKebab,
  rowMenu,
  routeWire,
  scheduledWire,
} from './support/adminMocks';
import type { DeliveryMockSeed } from './support/adminMocks';

const SHARED_LIST_MAX_REM = 20;
const hookSecrets = { url: 'https://hooks.example.com/****', signing_secret: '****' };

const NO_DESTINATION_WARNING = "No enabled destination is selected; this check's alerts will wait.";

// The real provisioning API is Cloudflare Access-gated, so these critical-flow
// e2e tests run against the production build (vite preview) with the API mocked
// at the network layer via page.route.

test.describe('admin UI critical flows', () => {
  test('lists users loaded from the API on page load', async ({ page }) => {
    await mockDelivery(page);
    await page.route('**/delivery/v1/admin/users', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          users: [
            {
              user_id: 'u_abcdefgh23456777',
              apps: ['urls4irl'],
              topic_patterns: ['urls4irl-abcdefgh23456777-*'],
            },
          ],
        }),
      });
    });
    await page.route('**/people', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{"people":[]}' });
    });
    await page.route('**/apps', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{"apps":[]}' });
    });

    await page.goto('/#people');

    await expect(page.getByRole('heading', { name: '4IRL Notifications Admin' })).toBeVisible();
    // Scope to the Users section: the same user id is now mirrored in the
    // Send-test section's scoped-rows table, so a global cell match resolves to
    // two elements. exact: true still excludes the row's "Delete ..." actions cell.
    const usersSection = page
      .locator('section')
      .filter({ has: page.getByRole('heading', { name: 'Users' }) });
    await expect(
      usersSection.getByRole('cell', { name: 'u_abcdefgh23456777', exact: true }),
    ).toBeVisible();
  });

  for (const withPassword of [true, false]) {
    test(`provisioning a user reveals the returned token ${withPassword ? 'and the one-time password' : 'and the no-password state'}`, async ({
      page,
    }) => {
      let usersReturned = 0;
      await mockDelivery(page);
      await page.route('**/delivery/v1/admin/users', async (route) => {
        // Empty before provisioning, one user afterwards. The mobile-layout
        // case keeps the list empty: a user row widens the unrelated Send-test
        // table past 390px, which would mask the provision reveal's own layout.
        const users =
          usersReturned === 0 || withPassword
            ? []
            : [
                {
                  user_id: 'u_abcdefgh23456777',
                  apps: ['urls4irl'],
                  topic_patterns: ['urls4irl-abcdefgh23456777-*'],
                },
              ];
        usersReturned += 1;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ users }),
        });
      });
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
            ...(withPassword ? { password: 'abcd-efgh-ijkm-npqr' } : {}),
          }),
        });
      });
      await page.route('**/people', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: '{"people":[]}',
        });
      });
      await page.route('**/apps', async (route) => {
        await route.fulfill({ status: 200, contentType: 'application/json', body: '{"apps":[]}' });
      });

      if (withPassword) {
        await page.setViewportSize({ width: 390, height: 844 });
      }
      await page.goto('/#people');

      // "App ID" also labels the Add-an-app form, so scope to the Provision
      // section (by its heading) to disambiguate.
      const provisionSection = page
        .locator('section')
        .filter({ has: page.getByRole('heading', { name: 'Provision a user into an app' }) });
      await provisionSection.getByLabel('App ID').fill('urls4irl');
      await provisionSection.getByLabel('Email').fill('alice@example.com');
      await provisionSection.getByRole('button', { name: 'Provision', exact: true }).click();

      await expect(page.getByText('tk_e2e_secret')).toBeVisible();
      if (withPassword) {
        await expect(
          provisionSection.getByText(
            "This person's password is shown only once. It replaces any earlier password for this person.",
          ),
        ).toBeVisible();
        await expect(provisionSection.getByLabel('Password', { exact: true })).toHaveValue(
          'abcd-efgh-ijkm-npqr',
        );
        const copyBox = await provisionSection
          .getByRole('button', { name: 'Copy password' })
          .boundingBox();
        expect(copyBox?.height ?? 0).toBeGreaterThanOrEqual(44);
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        );
        expect(overflow).toBeLessThanOrEqual(0);
      } else {
        await expect(
          provisionSection.getByText('No password was returned by this request.'),
        ).toBeVisible();
      }
    });
  }

  test.describe('operator password reset from the Users list', () => {
    const RESET_PASSWORD = 'abcd-efgh-ijkm-npqr';
    const EMAIL = 'alice@example.com';

    async function mockUsersWithEmail(page: Page): Promise<void> {
      await mockDelivery(page);
      await page.route('**/delivery/v1/admin/users', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            users: [
              {
                user_id: 'u_abcdefgh23456777',
                apps: ['urls4irl'],
                topic_patterns: ['urls4irl-abcdefgh23456777-*'],
              },
            ],
          }),
        });
      });
      await page.route('**/people', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            people: [
              { person_hash: 'abcdefgh23456777', email: EMAIL, created_at: '2026-01-01T00:00:00Z' },
            ],
          }),
        });
      });
      await page.route('**/apps', async (route) => {
        await route.fulfill({ status: 200, contentType: 'application/json', body: '{"apps":[]}' });
      });
    }

    function usersSectionOf(page: Page): Locator {
      return page
        .locator('section')
        .filter({ has: page.getByRole('heading', { name: 'Users', exact: true }) });
    }

    async function confirmReset(page: Page): Promise<void> {
      await page.getByRole('button', { name: `Reset password for ${EMAIL}` }).click();
      await page.getByRole('button', { name: `Confirm reset password for ${EMAIL}` }).click();
    }

    test('confirm, reveal once, then Done clears it and refocuses the trigger', async ({
      page,
    }) => {
      await mockUsersWithEmail(page);
      let resetBody: unknown = null;
      let resetCalls = 0;
      await page.route('**/delivery/v1/admin/reset-password', async (route) => {
        resetCalls += 1;
        resetBody = route.request().postDataJSON();
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          headers: { 'Cache-Control': 'no-store' },
          body: JSON.stringify({
            user_id: 'u_abcdefgh23456777',
            app_id: 'urls4irl',
            password: RESET_PASSWORD,
          }),
        });
      });
      await page.goto('/#people');
      const section = usersSectionOf(page);
      const dialog = page.getByRole('dialog');

      await section.getByRole('button', { name: `Reset password for ${EMAIL}` }).click();
      await expect(
        dialog.getByText('Resetting replaces the current password immediately.'),
      ).toBeVisible();
      await expect(dialog.getByRole('heading', { name: 'Reset password?' })).toBeVisible();
      expect(resetCalls).toBe(0);
      await dialog.getByRole('button', { name: `Confirm reset password for ${EMAIL}` }).click();

      await expect(
        dialog.getByText(
          `The new password for ${EMAIL} is shown only once. It replaces any earlier password.`,
        ),
      ).toBeVisible();
      await expect(dialog.getByLabel('Password', { exact: true })).toHaveValue(RESET_PASSWORD);
      expect(resetCalls).toBe(1);
      expect(resetBody).toEqual({ app_id: 'urls4irl', email: EMAIL });

      await dialog.getByRole('button', { name: `Done with password for ${EMAIL}` }).click();
      await expect(dialog).toHaveCount(0);
      await expect(page.getByText(RESET_PASSWORD)).toHaveCount(0);
      await expect(
        section.getByRole('button', { name: `Reset password for ${EMAIL}` }),
      ).toBeFocused();
    });

    test('429 shows the retry time from Retry-After and 404 says the person is gone', async ({
      page,
    }) => {
      await mockUsersWithEmail(page);
      let status = 429;
      await page.route('**/delivery/v1/admin/reset-password', async (route) => {
        await route.fulfill({
          status,
          contentType: 'application/json',
          headers: status === 429 ? { 'Retry-After': '42' } : {},
          body: JSON.stringify({
            error: status === 429 ? 'too many password changes' : 'user does not exist',
          }),
        });
      });
      await page.goto('/#people');
      const dialog = page.getByRole('dialog');

      await confirmReset(page);
      await expect(
        dialog
          .getByRole('alert')
          .filter({ hasText: 'Too many password changes. Try again in 42 s.' }),
      ).toBeVisible();
      await expect(dialog.getByLabel('Password', { exact: true })).toHaveCount(0);
      await dialog.getByText('Close', { exact: true }).click();
      await expect(dialog).toHaveCount(0);

      status = 404;
      await confirmReset(page);
      await expect(
        dialog.getByRole('alert').filter({
          hasText: 'This person does not exist, or has no access in this app. Refresh the list.',
        }),
      ).toBeVisible();
      await expect(page.getByText('Too many password changes')).toHaveCount(0);
    });

    test('each phase fills the viewport at 390px with 44px controls', async ({ page }) => {
      await mockUsersWithEmail(page);
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      await page.route('**/delivery/v1/admin/reset-password', async (route) => {
        await gate;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            user_id: 'u_abcdefgh23456777',
            app_id: 'urls4irl',
            password: RESET_PASSWORD,
          }),
        });
      });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto('/#people');
      const dialog = page.getByRole('dialog');

      async function expectFullScreen(): Promise<void> {
        const box = await dialog.boundingBox();
        expect(box?.x ?? -1).toBeCloseTo(0, 0);
        expect(box?.width ?? 0).toBeCloseTo(390, 0);
        expect(box?.height ?? 0).toBeCloseTo(844, 0);
      }
      async function expectTall(names: string[]): Promise<void> {
        for (const name of names) {
          const box = await dialog.getByRole('button', { name }).boundingBox();
          expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
        }
      }

      // At 390px the row's actions live behind its kebab (Users and People share the email label,
      // so the kebab is found inside the Users section); the Reset item is a 44px touch target.
      await usersSectionOf(page)
        .getByRole('button', { name: `Actions for ${EMAIL}`, exact: true })
        .click();
      const trigger = rowMenu({ page, row: EMAIL }).getByRole('menuitem', {
        name: `Reset password for ${EMAIL}`,
        exact: true,
      });
      expect((await trigger.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
      await trigger.click();
      await expectFullScreen();
      await expectTall([
        `Confirm reset password for ${EMAIL}`,
        `Cancel Reset password for ${EMAIL}`,
      ]);

      await dialog.getByRole('button', { name: `Confirm reset password for ${EMAIL}` }).click();
      await expect(dialog).toHaveAttribute('aria-busy', 'true');
      await expectFullScreen();

      release();
      await expect(dialog.getByLabel('Password', { exact: true })).toHaveValue(RESET_PASSWORD);
      await expectFullScreen();
      await expectTall(['Copy password', `Done with password for ${EMAIL}`]);
    });
  });

  test('lists people from the person service', async ({ page }) => {
    await mockDelivery(page);
    await page.route('**/delivery/v1/admin/users', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ users: [] }),
      });
    });
    await page.route('**/people', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          people: [
            {
              person_hash: '76gzqgp4byjl6dje',
              email: 'alice@example.com',
              created_at: '2026-07-19T18:12:03Z',
            },
          ],
        }),
      });
    });
    await page.route('**/apps', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{"apps":[]}' });
    });

    await page.goto('/#people');

    await expect(page.getByRole('heading', { name: 'People' })).toBeVisible();
    // exact: true — the row's Delete button ("Delete alice@example.com") would
    // also substring-match the email otherwise.
    await expect(page.getByRole('cell', { name: 'alice@example.com', exact: true })).toBeVisible();
  });

  test('adding an app mints first, registers it and never shows a token', async ({ page }) => {
    await mockDelivery(page);
    const mock = await mockProvisioning(page);

    await page.goto('/#apps');

    // "App ID" also labels the ProvisionForm input, so scope to the Add-an-app
    // section (by its heading) to disambiguate.
    const addSection = page
      .locator('section')
      .filter({ has: page.getByRole('heading', { name: 'Add an app' }) });
    await addSection.getByLabel('App ID').fill('tasktracker');
    await addSection.getByLabel('Display name').fill('Task Tracker');
    await addSection.getByRole('button', { name: 'Add app' }).click();

    await expect(addSection.getByRole('status')).toHaveText(
      'Publisher token minted for tasktracker. delivery-api stores it sealed; it is never shown.',
    );
    await expect(page.getByText(DECOY_TOKEN)).toHaveCount(0);
    const order = mock.mutations
      .filter(
        (request) =>
          request.pathname === '/apps' ||
          request.pathname === '/delivery/v1/admin/apps/tasktracker/ntfy-publisher',
      )
      .map((request) => request.pathname);
    expect(order).toEqual(['/delivery/v1/admin/apps/tasktracker/ntfy-publisher', '/apps']);

    // Re-mint and Revoke & re-mint keep the dialog open and never surface the token either.
    await page.getByRole('button', { name: 'Edit Task Tracker', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Edit app tasktracker' });
    await dialog.getByRole('button', { name: 'Re-mint token', exact: true }).click();
    await expect(dialog.getByRole('status')).toHaveText(
      'Publisher token re-minted for tasktracker.',
    );
    await expect(page.getByText(DECOY_TOKEN)).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Revoke & re-mint', exact: true }).click();
    await dialog.getByRole('button', { name: 'Confirm revoke & re-mint', exact: true }).click();
    await expect(dialog.getByRole('status')).toHaveText(
      'Publisher token for tasktracker revoked and re-minted. The old token no longer works.',
    );
    await expect(dialog).toBeVisible();
    await expect(page.getByText(DECOY_TOKEN)).toHaveCount(0);
    expect(mock.unmocked).toEqual([]);
  });

  test('adding an app with no approved delivery key shows the not-bound alert and registers nothing', async ({
    page,
  }) => {
    await mockDelivery(page);
    const mock = await mockProvisioning(page, { unboundAppIds: ['tasktracker'] });

    await page.goto('/#apps');

    const addSection = page
      .locator('section')
      .filter({ has: page.getByRole('heading', { name: 'Add an app' }) });
    await addSection.getByLabel('App ID').fill('tasktracker');
    await addSection.getByLabel('Display name').fill('Task Tracker');
    await addSection.getByRole('button', { name: 'Add app' }).click();

    await expect(addSection.getByRole('alert')).toHaveText(
      'tasktracker has no approved delivery key yet. Approve its key request under App identities on the Apps tab, then add it again.',
    );
    await expect(addSection.getByRole('status')).toBeEmpty();
    expect(mock.mutations.filter((request) => request.pathname === '/apps')).toEqual([]);
    expect(mock.apps).toEqual([]);
    expect(mock.unmocked).toEqual([]);
  });

  test('removing an app cascades after confirming', async ({ page }) => {
    await mockDelivery(page);
    await page.route('**/delivery/v1/admin/users', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ users: [] }),
      });
    });
    await page.route('**/people', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{"people":[]}' });
    });
    // First GET lists one app; after removal the refresh returns an empty list.
    let appsListed = 0;
    await page.route('**/apps', async (route) => {
      const apps =
        appsListed === 0
          ? [
              {
                app_id: 'urls4irl',
                display_name: 'URLs4IRL',
                description: 'Shared URL app',
                created_at: '2026-07-25T10:00:00Z',
              },
            ]
          : [];
      appsListed += 1;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ apps }),
      });
    });
    await page.route('**/delivery/v1/admin/apps/urls4irl/deprovision', async (route) => {
      // delivery-api rejects a body whose app_id differs from the path id.
      const sent = route.request().postDataJSON() as { app_id?: string } | null;
      if (sent?.app_id !== 'urls4irl') {
        await route.fulfill({
          status: 400,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'app_id in body must match path' }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          app_id: 'urls4irl',
          removed: true,
          unbound: true,
          deleted: { checks: 0, routes: 0, destinations: 0 },
        }),
      });
    });

    await page.goto('/#apps');

    // exact: true — the Edit/Remove buttons in the actions cell also contain
    // "URLs4IRL" and would otherwise make this ambiguous.
    await expect(page.getByRole('cell', { name: 'URLs4IRL', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Remove URLs4IRL', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Remove app?' });
    await expect(dialog).toContainText('URLs4IRL');
    await dialog.getByRole('button', { name: 'Confirm remove URLs4IRL', exact: true }).click();

    await expect(page.getByText('No apps registered yet.')).toBeVisible();
    await expect(page.locator('.apps-table__status[role="status"]')).toHaveText(
      'Removed urls4irl.',
    );
  });

  test('re-mint dialog Escape closes only the dialog', async ({ page }) => {
    await mockDelivery(page);
    await page.route('**/delivery/v1/admin/users', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ users: [] }),
      });
    });
    await page.route('**/people', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{"people":[]}' });
    });
    await page.route('**/apps', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          apps: [
            {
              app_id: 'urls4irl',
              display_name: 'URLs4IRL',
              description: 'Shared URL app',
              created_at: '2026-07-25T10:00:00Z',
            },
          ],
        }),
      });
    });
    let tokenCalls = 0;
    await page.route('**/delivery/v1/admin/apps/urls4irl/ntfy-publisher', async (route) => {
      tokenCalls += 1;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          publisher: {
            app_id: 'urls4irl',
            publisher_user_id: 'urls4irl-publisher',
            topic_pattern: 'urls4irl-*',
            created_at: '2026-11-03T10:00:00Z',
            updated_at: '2026-11-03T10:00:00Z',
          },
        }),
      });
    });

    await page.goto('/#apps');
    await page.getByRole('button', { name: 'Edit URLs4IRL', exact: true }).click();
    const trigger = page.getByRole('button', { name: 'Revoke & re-mint', exact: true });
    await trigger.click();

    // The confirm step lives inside the edit dialog: no second dialog is stacked on it.
    const dialog = page.getByRole('dialog', { name: 'Edit app urls4irl' });
    const confirm = dialog.getByRole('button', { name: 'Confirm revoke & re-mint', exact: true });
    await expect(confirm).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(1);
    await page.keyboard.press('Escape');

    // Escape cancels only the confirm step; the edit dialog stays open.
    await expect(confirm).toBeHidden();
    await expect(dialog).toBeVisible();
    await expect(trigger).toBeFocused();
    expect(tokenCalls).toBe(0);
  });

  test('remove app dialog is full screen at 390px', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await mockDelivery(page);
    await page.route('**/delivery/v1/admin/users', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ users: [] }),
      });
    });
    await page.route('**/people', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{"people":[]}' });
    });
    await page.route('**/apps', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          apps: [
            {
              app_id: 'urls4irl',
              display_name: 'URLs4IRL',
              description: 'Shared URL app',
              created_at: '2026-07-25T10:00:00Z',
            },
          ],
        }),
      });
    });

    await page.goto('/#apps');
    // At 390px Remove lives behind the row's kebab.
    const menu = await openRowMenu({ page, row: 'URLs4IRL' });
    await menu.getByRole('menuitem', { name: 'Remove URLs4IRL', exact: true }).click();

    const dialog = page.getByRole('dialog', { name: 'Remove app?' });
    await expect(dialog).toBeVisible();
    const box = await dialog.boundingBox();
    const viewport = page.viewportSize();
    expect(box).not.toBeNull();
    expect(box?.x).toBe(0);
    expect(box?.y).toBe(0);
    expect(box?.width).toBe(viewport?.width);
    expect(box?.height).toBe(viewport?.height);
    expect(await page.evaluate(() => document.body.style.overflow)).toBe('hidden');
    for (const name of ['Confirm remove URLs4IRL', 'Cancel Remove URLs4IRL']) {
      const button = dialog.getByRole('button', { name, exact: true });
      const buttonBox = await button.boundingBox();
      expect(buttonBox?.height ?? 0).toBeGreaterThanOrEqual(44);
    }
  });

  test('App-ID combobox suggests registered apps + offers unprovisioned, and ghost apps are listed', async ({
    page,
  }) => {
    // A user is provisioned into urls4irl (unregistered); tasktracker is the
    // only registered app.
    await mockDelivery(page);
    await page.route('**/delivery/v1/admin/users', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          users: [
            {
              user_id: 'u_76gzqgp4byjl6dje',
              apps: ['urls4irl'],
              topic_patterns: ['urls4irl-76gzqgp4byjl6dje-*'],
            },
          ],
        }),
      });
    });
    await page.route('**/people', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{"people":[]}' });
    });
    await page.route('**/apps', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          apps: [
            {
              app_id: 'tasktracker',
              display_name: 'Task Tracker',
              description: null,
              created_at: '2026-07-25T10:00:00Z',
            },
          ],
        }),
      });
    });

    await page.goto('/#people');

    const provisionSection = page
      .locator('section')
      .filter({ has: page.getByRole('heading', { name: 'Provision a user into an app' }) });
    const appIdField = provisionSection.getByLabel('App ID');

    // Typing a fragment surfaces the matching registered app.
    await appIdField.click();
    await appIdField.fill('task');
    await expect(page.getByRole('option', { name: /tasktracker/i })).toBeVisible();

    // Typing a valid, unregistered id surfaces the "use unprovisioned" option.
    await appIdField.fill('newapp');
    await expect(page.getByRole('option', { name: /Use unprovisioned app/ })).toBeVisible();

    // The ghost app (urls4irl: in use, unregistered) is listed under Unprovisioned apps, on Apps.
    await openTab({ page, name: 'Apps' });
    const ghostSection = page
      .locator('section')
      .filter({ has: page.getByRole('heading', { name: 'Unprovisioned apps' }) });
    await expect(ghostSection.getByRole('cell', { name: 'urls4irl', exact: true })).toBeVisible();
  });

  test('sends a test notification and shows a delivered result', async ({ page }) => {
    // Two subscribers on one app so the Send-test section has scoped rows.
    await mockDelivery(page);
    await page.route('**/delivery/v1/admin/users', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          users: [
            {
              user_id: 'u_76gzqgp4byjl6dje',
              apps: ['urls4irl'],
              topic_patterns: ['urls4irl-76gzqgp4byjl6dje-*'],
            },
            {
              user_id: 'u_4x2k9m7pqrs1twvz',
              apps: ['urls4irl'],
              topic_patterns: ['urls4irl-4x2k9m7pqrs1twvz-*'],
            },
          ],
        }),
      });
    });
    await page.route('**/people', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{"people":[]}' });
    });
    await page.route('**/apps', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: '{"apps":[{"app_id":"urls4irl","display_name":"URLs 4 IRL","description":null,"created_at":"2026-01-01T00:00:00Z"}]}',
      });
    });
    let testNotifyBody: unknown = null;
    await page.route('**/delivery/v1/admin/test-notify', async (route) => {
      testNotifyBody = route.request().postDataJSON();
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          results: [
            {
              recipient: '76gzqgp4byjl6dje',
              user_id: 'u_76gzqgp4byjl6dje',
              topic: 'urls4irl-76gzqgp4byjl6dje-all',
              ok: true,
              message_id: 'abc',
              error: '',
            },
          ],
        }),
      });
    });

    await page.goto('/#activity');

    // Scope everything to the Send-test section (by its heading) so the mirrored
    // user id in the Users table below never satisfies a locator by accident.
    const sendTestSection = page
      .locator('section')
      .filter({ has: page.getByRole('heading', { name: 'Send test notification' }) });

    // targetApp defaults to the only sorted option (urls4irl) once users load.
    await expect(sendTestSection.getByLabel('Target app')).toHaveValue('urls4irl');

    // The hint carries the registry display name once /apps has loaded; waiting
    // on it also guarantees the title sent below is the registry-backed one.
    await expect(
      sendTestSection.getByText('Subscribers listen on all. Arrives titled “URLs 4 IRL test”.'),
    ).toBeVisible();

    await sendTestSection.getByRole('checkbox', { name: 'Select u_76gzqgp4byjl6dje' }).check();
    await sendTestSection.getByRole('button', { name: 'Send test notification' }).click();

    await expect(sendTestSection.getByText('Delivered')).toBeVisible();
    expect(testNotifyBody).toMatchObject({ channel: 'all', title: 'URLs 4 IRL test' });
  });
});

type TabName = 'Overview' | 'Apps' | 'People' | 'Routing' | 'Heartbeats' | 'Reminders' | 'Activity';

/** Selects an admin tab (tabs stay mounted once visited, so state carries over). */
async function openTab({ page, name }: { page: Page; name: TabName }): Promise<void> {
  const tab = page.getByRole('tab', { name, exact: true });
  // Wait for the initial tab to settle, so a page still applying its hash tab is not re-clicked.
  await expect(page.getByRole('tab', { selected: true })).toHaveCount(1);
  // Only a switch clicks: re-clicking the selected tab is a visit again, which reloads the tab.
  if ((await tab.getAttribute('aria-selected')) !== 'true') {
    await tab.click();
  }
  await expect(tab).toHaveAttribute('aria-selected', 'true');
}

/** The tab an admin table, by CSS selector, lives on. */
function tabOfTable(table: string): TabName {
  if (table.includes('heartbeats')) {
    return 'Heartbeats';
  }
  if (table.includes('app-identities') || table.includes('apps')) {
    return 'Apps';
  }
  if (table.includes('users') || table.includes('people') || table.includes('personal')) {
    return 'People';
  }
  if (table.includes('pending-sends') || table.includes('delivery-log')) {
    return 'Activity';
  }
  return 'Routing';
}

/**
 * Asserts a status badge sits at the vertical middle of its table row (within
 * 2px), and that the row is taller than the badge so the check can fail.
 */
async function expectCenteredInRow({
  badge,
  row,
}: {
  badge: Locator;
  row: Locator;
}): Promise<void> {
  await expect(badge).toBeVisible();
  const badgeBox = await badge.boundingBox();
  const rowBox = await row.boundingBox();
  if (badgeBox === null || rowBox === null) {
    throw new Error('badge or row has no bounding box');
  }
  expect(rowBox.height).toBeGreaterThan(badgeBox.height + 8);
  const badgeCentre = badgeBox.y + badgeBox.height / 2;
  const rowCentre = rowBox.y + rowBox.height / 2;
  expect(Math.abs(badgeCentre - rowCentre)).toBeLessThanOrEqual(2);
}

/**
 * Asserts a control is reachable by scrolling the wrapper sideways: scrolled so its start sits
 * just right of the pinned first column, it is inside the wrapper's visible box, not under the
 * pinned column and below the pinned titles. (A row's controls can sit far left in a wide
 * Actions cell, so "the end of the scroll" is not where every control lands.)
 */
async function expectReachableByScrolling({
  wrapper,
  control,
}: {
  wrapper: Locator;
  control: Locator;
}): Promise<void> {
  await control.evaluate(async (element) => {
    const scroller = element.closest('.admin-table__scroll');
    const lead = scroller?.querySelector('tbody .admin-table__lead');
    if (!(scroller instanceof HTMLElement) || lead === null || lead === undefined) {
      throw new Error('control is not inside a pinned table wrapper');
    }
    const gap = element.getBoundingClientRect().left - lead.getBoundingClientRect().right - 8;
    scroller.scrollLeft += gap;
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  });
  const box = await control.boundingBox();
  const wrapperBox = await wrapper.boundingBox();
  const leadBox = await wrapper.locator('tbody .admin-table__lead').first().boundingBox();
  const headerBox = await wrapper.locator('thead th').first().boundingBox();
  if (box === null || wrapperBox === null || leadBox === null || headerBox === null) {
    throw new Error('control, wrapper, pinned column or pinned titles have no bounding box');
  }
  // Not under the pinned column, and starting inside the visible part of the wrapper.
  expect(box.x).toBeGreaterThanOrEqual(leadBox.x + leadBox.width - 1);
  expect(box.x).toBeLessThan(wrapperBox.x + wrapperBox.width - 24);
  // Not under the pinned titles.
  expect(box.y).toBeGreaterThanOrEqual(headerBox.y + headerBox.height - 1);
  // Leave the wrapper as found, so a later click is not made against a scrolled table.
  await wrapper.evaluate((element) => {
    element.scrollLeft = 0;
  });
}

/** The Actions cell of every ordinary row: its last cell (inline-editor rows have none). */
const ACTIONS_CELL = 'tbody tr:not(:has(.destinations__reveal-cell)) > td:last-child';

/** What an Actions cell offers that must never be left under the pinned column. */
const ACTIONS_ITEM = 'button, [class*="pill"]';

/**
 * Scrolls a table wrapper to its start or its end and returns every way the row actions
 * (buttons and status pills in the last cell) or the pinned first column are not fully
 * visible there. At the end each action must lie wholly right of the pinned column and inside
 * the scrollport; at the start the pinned column must lie wholly inside the scrollport and
 * take no more than `maxLeadShare` of it. No violations means the layout holds. At the end it
 * also counts the rows whose whole cluster fits beside the pinned column (judged control by
 * control) and those too wide (judged by their trailing control), so a test can tell the two
 * branches really ran.
 */
async function pinnedLayoutViolations({
  wrapper,
  position,
  maxLeadShare,
}: {
  wrapper: Locator;
  position: 'start' | 'end';
  maxLeadShare: number;
}): Promise<{ violations: string[]; whole: number; clipped: number }> {
  return wrapper.evaluate(
    async (scroller, { position, maxLeadShare, cellSelector, itemSelector }) => {
      scroller.scrollLeft = position === 'end' ? scroller.scrollWidth : 0;
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      const portLeft = scroller.getBoundingClientRect().left + scroller.clientLeft;
      const portRight = portLeft + scroller.clientWidth;
      const corner = scroller.querySelector('thead .admin-table__lead');
      if (corner === null) {
        return { violations: ['no pinned corner cell'], whole: 0, clipped: 0 };
      }
      const leadRight = corner.getBoundingClientRect().right;
      const found: string[] = [];
      if (position === 'start') {
        for (const lead of Array.from(scroller.querySelectorAll('.admin-table__lead'))) {
          const box = lead.getBoundingClientRect();
          if (box.left < portLeft - 0.5 || box.right > portRight + 0.5) {
            found.push(`pinned cell outside the scrollport: ${box.left}..${box.right}`);
          }
        }
        const share = (leadRight - portLeft) / scroller.clientWidth;
        if (share > maxLeadShare) {
          found.push(`pinned column takes ${share.toFixed(2)} of the scrollport`);
        }
        return { violations: found, whole: 0, clipped: 0 };
      }
      let items = 0;
      let whole = 0;
      let clipped = 0;
      const visibleWidth = portRight - leadRight;
      for (const cell of Array.from(scroller.querySelectorAll(cellSelector))) {
        const boxes = Array.from(cell.querySelectorAll(itemSelector))
          .map((item) => ({
            box: item.getBoundingClientRect(),
            label: (item.getAttribute('aria-label') ?? item.textContent ?? '').trim(),
          }))
          .filter(({ box }) => box.width > 0);
        if (boxes.length === 0) {
          continue;
        }
        items += boxes.length;
        const clusterWidth =
          Math.max(...boxes.map(({ box }) => box.right)) -
          Math.min(...boxes.map(({ box }) => box.left));
        const trailing = boxes.reduce((last, next) =>
          next.box.right > last.box.right ? next : last,
        );
        // A row's actions that fit beside the pinned column are all wholly visible; a longer
        // cluster still ends in view (its last control wholly visible, no blank space after
        // it) and each control in it is reached by scrolling back (see the focus checks).
        const cellPadding = Number.parseFloat(getComputedStyle(cell).paddingRight);
        const fits = clusterWidth + cellPadding <= visibleWidth;
        if (fits) {
          whole += 1;
        } else {
          clipped += 1;
        }
        const judged = fits ? boxes : [trailing];
        for (const { box, label } of judged) {
          if (box.left < leadRight - 0.5 || box.right > portRight + 0.5) {
            found.push(
              `${label}: ${box.left.toFixed(0)}..${box.right.toFixed(0)} not within ` +
                `${leadRight.toFixed(0)}..${portRight.toFixed(0)}`,
            );
          }
        }
        if (trailing.box.right < portRight - 40) {
          found.push(
            `${trailing.label}: blank space after it, ends at ${trailing.box.right.toFixed(0)} ` +
              `of ${portRight.toFixed(0)}`,
          );
        }
      }
      if (items === 0) {
        found.push('no row actions found');
      }
      return { violations: found, whole, clipped };
    },
    { position, maxLeadShare, cellSelector: ACTIONS_CELL, itemSelector: ACTIONS_ITEM },
  );
}

/**
 * Tabs through every button of each row (the Keys column's Revoke included) from the wrapper's
 * start edge, then focuses the first one from the far end, and returns every focused button
 * that is not wholly right of the pinned column and inside the scrollport, plus how many
 * focused buttons were checked (so a test can tell the loop was not vacuous).
 */
async function focusedActionViolations({
  page,
  wrapper,
}: {
  page: Page;
  wrapper: Locator;
}): Promise<{ violations: string[]; checks: number }> {
  const found: string[] = [];
  let checks = 0;
  const check = async (): Promise<void> => {
    checks += 1;
    const problem = await wrapper.evaluate(async (scroller) => {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      const active = document.activeElement;
      if (!(active instanceof HTMLElement) || !scroller.contains(active)) {
        return 'focus left the wrapper';
      }
      const portLeft = scroller.getBoundingClientRect().left + scroller.clientLeft;
      const portRight = portLeft + scroller.clientWidth;
      const leadRight =
        scroller.querySelector('thead .admin-table__lead')?.getBoundingClientRect().right ??
        Infinity;
      const box = active.getBoundingClientRect();
      const label = (active.getAttribute('aria-label') ?? active.textContent ?? '').trim();
      if (box.left < leadRight - 0.5 || box.right > portRight + 0.5) {
        return `${label}: ${box.left.toFixed(0)}..${box.right.toFixed(0)} not within ${leadRight.toFixed(0)}..${portRight.toFixed(0)} (scrolled ${scroller.scrollLeft} of ${scroller.scrollWidth - scroller.clientWidth})`;
      }
      return null;
    });
    if (problem !== null) {
      found.push(problem);
    }
  };
  const rows = wrapper.locator(ACTIONS_CELL.replace(/ > td:last-child$/, ''));
  const rowCount = await rows.count();
  for (let index = 0; index < rowCount; index += 1) {
    const buttons = rows.nth(index).locator('button');
    const count = await buttons.count();
    if (count === 0) {
      continue;
    }
    await wrapper.evaluate((scroller) => {
      scroller.scrollLeft = 0;
    });
    await buttons.first().focus();
    await check();
    for (let step = 1; step < count; step += 1) {
      await page.keyboard.press('Tab');
      await check();
    }
    // From the far end: focusing the row's first button scrolls back, clear of the column.
    await wrapper.evaluate((scroller) => {
      scroller.scrollLeft = scroller.scrollWidth;
    });
    await buttons.first().focus();
    await check();
  }
  return { violations: found, checks };
}

/**
 * Asserts a desktop (fine pointer) button keeps the compact table-button size: the 44px touch
 * target is only for coarse pointers and the narrow layout's kebab and menu items.
 */
async function expectCompactButton(locator: Locator): Promise<void> {
  const box = await locator.boundingBox();
  expect(box?.height ?? Infinity).toBeLessThan(40);
  expect(box?.height ?? 0).toBeGreaterThan(20);
}

/**
 * Asserts a confirm dialog is full screen (its box is the viewport) and that its named buttons
 * are fully visible and at least 44px tall.
 */
async function expectFullScreenConfirm({
  page,
  dialog,
  buttons,
}: {
  page: Page;
  dialog: Locator;
  buttons: string[];
}): Promise<void> {
  await expect(dialog).toBeVisible();
  const box = await dialog.boundingBox();
  const viewport = page.viewportSize();
  expect(box).not.toBeNull();
  expect(box?.x).toBe(0);
  expect(box?.y).toBe(0);
  expect(box?.width).toBe(viewport?.width);
  expect(box?.height).toBe(viewport?.height);
  for (const name of buttons) {
    const button = dialog.getByRole('button', { name, exact: true });
    await expect(button).toBeVisible();
    await expectInViewport({ page, locator: button });
    const buttonBox = await button.boundingBox();
    expect(buttonBox?.height ?? 0).toBeGreaterThanOrEqual(44);
  }
}

/** Asserts a box lies wholly inside the viewport. */
async function expectInViewport({
  page,
  locator,
}: {
  page: Page;
  locator: Locator;
}): Promise<void> {
  const box = await locator.boundingBox();
  const viewport = page.viewportSize();
  if (box === null || viewport === null) {
    throw new Error('element or viewport has no size');
  }
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
  expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
}

/**
 * Asserts nothing clips or covers an element: what is painted just inside each of its four
 * corners is the element itself (or something in it).
 */
async function expectFullyPainted(locator: Locator): Promise<void> {
  const painted = await locator.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const inset = 3;
    return [
      [rect.left + inset, rect.top + inset],
      [rect.right - inset, rect.top + inset],
      [rect.left + inset, rect.bottom - inset],
      [rect.right - inset, rect.bottom - inset],
    ].map(([x, y]) => {
      const hit = document.elementFromPoint(x, y);
      return hit !== null && element.contains(hit);
    });
  });
  expect(painted).toEqual([true, true, true, true]);
}

/** The element that has focus, described for an assertion message, or `body`. */
async function focusedDescription(page: Page): Promise<string> {
  return page.evaluate(() => {
    const active = document.activeElement;
    return active === null
      ? 'none'
      : `${active.tagName.toLowerCase()}:${active.getAttribute('aria-label') ?? active.textContent?.trim().slice(0, 40) ?? ''}`;
  });
}

/**
 * Asserts the narrow-layout (<= 30rem) table contract on one wrapper at its current size:
 *  - it scrolls both ways inside itself, and the page never scrolls sideways;
 *  - the column titles stay pinned to its top while it scrolls, opaque and painted above rows;
 *  - the first column is NOT pinned: it scrolls away like every other column and its cells
 *    show their whole text (no ellipsis, nothing clipped by the cell);
 *  - the kebab column is pinned to the wrapper's end edge at every scroll position, opaque,
 *    painted over the scrolling cells, below the title row's corner cell;
 *  - the body rows carry no buttons but the kebab (no inline row buttons, no notes, errors or
 *    confirms widening the table) and no cell wraps.
 * Needs enough rows to overflow vertically. Leaves the wrapper scrolled.
 */
async function expectCompactTable({ wrapper }: { wrapper: Locator }): Promise<void> {
  expect(await maxRenderedLines({ root: wrapper, skip: '.destinations__reveal-cell' })).toBe(1);

  const report = await wrapper.evaluate(async (element) => {
    element.scrollIntoView({ block: 'start' });
    const style = getComputedStyle(element);
    const alphaOf = (target: Element): number => {
      const color = getComputedStyle(target).backgroundColor;
      const channels = /^rgba?\(([^)]+)\)$/.exec(color)?.[1].split(',') ?? [];
      if (channels.length === 3) {
        return 1;
      }
      return channels.length === 4 ? Number(channels[3]) : Number.NaN;
    };
    const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const scrollsBothWays =
      element.scrollWidth > element.clientWidth && element.scrollHeight > element.clientHeight;
    element.scrollTop = 160;
    element.scrollLeft = 120;
    await frame();

    const wrapperRect = element.getBoundingClientRect();
    const portRight = wrapperRect.left + element.clientLeft + element.clientWidth;
    const headers = Array.from(element.querySelectorAll('thead th'));
    const headerBottom = Math.max(
      ...headers.map((header) => header.getBoundingClientRect().bottom),
    );
    /** True when what is painted at the middle of `target` is `target` (or inside it). */
    const paintedAtCentre = (target: Element): boolean | null => {
      const rect = target.getBoundingClientRect();
      if (
        rect.top < headerBottom ||
        rect.bottom > Math.min(wrapperRect.bottom, window.innerHeight) ||
        rect.width < 4
      ) {
        return null;
      }
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return hit !== null && target.contains(hit);
    };
    const kebabInfo = ({ cell, header }: { cell: Element; header: boolean }) => {
      const rect = cell.getBoundingClientRect();
      const computed = getComputedStyle(cell);
      return {
        header,
        position: computed.position,
        alpha: alphaOf(cell),
        zIndex: Number(computed.zIndex),
        gapRight: portRight - rect.right,
        width: rect.width,
        painted: header ? null : paintedAtCentre(cell.querySelector('button') ?? cell),
      };
    };
    const kebabsNow = () => [
      ...Array.from(element.querySelectorAll('thead th.admin-table__kebab')).map((cell) =>
        kebabInfo({ cell, header: true }),
      ),
      ...Array.from(element.querySelectorAll('tbody td.admin-table__kebab')).map((cell) =>
        kebabInfo({ cell, header: false }),
      ),
    ];
    const kebabsMiddle = kebabsNow();
    const leadCells = Array.from(element.querySelectorAll('tbody td.admin-table__lead'));
    const leads = leadCells.map((cell) => {
      const computed = getComputedStyle(cell);
      return {
        position: computed.position,
        // Pinned would keep it at the wrapper's start edge; unpinned, 120px of scroll moves it.
        gapLeft: cell.getBoundingClientRect().left - wrapperRect.left,
        // No ellipsis, nothing clipped: the cell is as wide as its content.
        clipped: cell.scrollWidth > cell.clientWidth + 1,
        textOverflow: computed.textOverflow,
        overflow: computed.overflowX,
        maxWidth: computed.maxWidth,
      };
    });
    const leadCorner = element.querySelector('thead th.admin-table__lead');

    // At the far end the kebab column is still on the end edge.
    element.scrollLeft = element.scrollWidth;
    await frame();
    const kebabsAtEnd = kebabsNow();

    return {
      overflow: { x: style.overflowX, y: style.overflowY },
      scrollsBothWays,
      scrolled: { top: element.scrollTop },
      pageScrollLeft: document.documentElement.scrollLeft,
      headers: headers.map((header) => ({
        position: getComputedStyle(header).position,
        alpha: alphaOf(header),
        gapTop: header.getBoundingClientRect().top - wrapperRect.top,
        zIndex: Number(getComputedStyle(header).zIndex),
      })),
      cornerPosition: leadCorner === null ? null : getComputedStyle(leadCorner).position,
      leads,
      kebabsMiddle,
      kebabsAtEnd,
      // Every body button is a kebab: no inline buttons, no confirm pairs.
      strayButtons: Array.from(element.querySelectorAll('tbody button'))
        .filter((button) => !button.classList.contains('row-menu__trigger'))
        .map((button) => (button.textContent ?? '').trim()),
      // No cell may wrap (the editor row aside).
      wrappingCells: Array.from(element.querySelectorAll('th, td:not(.destinations__reveal-cell)'))
        .filter((cell) => getComputedStyle(cell).whiteSpace !== 'nowrap')
        .map((cell) => cell.className || cell.tagName),
    };
  });

  expect(report.overflow).toEqual({ x: 'auto', y: 'auto' });
  expect(report.scrollsBothWays).toBe(true);
  expect(report.scrolled.top).toBeGreaterThan(0);
  expect(report.pageScrollLeft).toBe(0);

  // Titles: pinned to the wrapper's top, opaque, above the rows.
  expect(report.headers.length).toBeGreaterThan(2);
  for (const header of report.headers) {
    expect(header.position).toBe('sticky');
    expect(header.alpha).toBe(1);
    expect(Math.abs(header.gapTop)).toBeLessThanOrEqual(1);
  }

  // The first column scrolls away and shows every character of its cells.
  expect(report.leads.length).toBeGreaterThan(4);
  for (const lead of report.leads) {
    expect(lead.position).toBe('static');
    expect(lead.gapLeft).toBeLessThan(0);
    expect(lead.clipped).toBe(false);
    expect(lead.textOverflow).not.toBe('ellipsis');
    expect(lead.overflow).toBe('visible');
    expect(lead.maxWidth).toBe('none');
  }
  // ... and so does its title (the corner is a plain pinned title here, not a pinned column).
  expect(report.cornerPosition).toBe('sticky');

  // Kebab column: on the end edge, opaque, painted, below the corner, at both scroll ends.
  for (const kebabs of [report.kebabsMiddle, report.kebabsAtEnd]) {
    const header = kebabs.find((kebab) => kebab.header);
    const cells = kebabs.filter((kebab) => !kebab.header);
    expect(header).toBeDefined();
    expect(cells.length).toBeGreaterThan(4);
    expect(Math.abs(header?.gapRight ?? NaN)).toBeLessThanOrEqual(1);
    for (const cell of cells) {
      expect(cell.position).toBe('sticky');
      expect(cell.alpha).toBe(1);
      expect(Math.abs(cell.gapRight)).toBeLessThanOrEqual(1);
      expect(cell.width).toBeLessThanOrEqual(56);
      expect(cell.zIndex).toBeLessThan(header?.zIndex ?? 0);
      expect(cell.painted).not.toBe(false);
    }
    // At least some kebabs were really hit-tested over the scrolling cells.
    expect(cells.filter((cell) => cell.painted === true).length).toBeGreaterThan(2);
  }
  expect(report.strayButtons).toEqual([]);
  expect(report.wrappingCells).toEqual([]);
}

/**
 * Asserts the roomy-layout pinned-table contract on one wrapper at its current size: it
 * scrolls both ways inside itself, the column titles stay pinned to its top while it scrolls
 * vertically and sideways, the first column stays at its start edge, both are opaque and
 * painted above the scrolling rows, no cell wraps (computed `white-space: nowrap`, text on one
 * line, action buttons on one line), an ordinary first-column value is never truncated and a
 * pathologically long one is capped (60% of the wrapper, at most 32rem) with its full value in
 * `title`. Needs enough rows to overflow vertically, and at least one first-column value
 * longer than the cap. Leaves the wrapper scrolled.
 */
async function expectPinnedTable({ wrapper }: { wrapper: Locator }): Promise<void> {
  // No wrapped text anywhere in the table (the editor row wraps by design).
  expect(await maxRenderedLines({ root: wrapper, skip: '.destinations__reveal-cell' })).toBe(1);

  const report = await wrapper.evaluate(async (element) => {
    element.scrollIntoView({ block: 'start' });
    const style = getComputedStyle(element);
    // NaN when the colour is not parseable, so a surprise fails the assertion below.
    const alphaOf = (target: Element): number => {
      const color = getComputedStyle(target).backgroundColor;
      const channels = /^rgba?\(([^)]+)\)$/.exec(color)?.[1].split(',') ?? [];
      if (channels.length === 3) {
        return 1;
      }
      return channels.length === 4 ? Number(channels[3]) : Number.NaN;
    };
    const scrollsBothWays =
      element.scrollWidth > element.clientWidth && element.scrollHeight > element.clientHeight;
    element.scrollTop = 160;
    element.scrollLeft = 120;
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

    const wrapperRect = element.getBoundingClientRect();
    const headers = Array.from(element.querySelectorAll('thead th'));
    const headerBottom = Math.max(
      ...headers.map((header) => header.getBoundingClientRect().bottom),
    );
    const leadRight =
      element.querySelector('thead .admin-table__lead')?.getBoundingClientRect().right ?? 0;
    // A pinned kebab (Actions) column covers the end edge, so a title is judged to its left.
    const kebabLeft =
      element.querySelector('thead .admin-table__kebab')?.getBoundingClientRect().left ??
      Number.POSITIVE_INFINITY;
    const visibleRight = Math.min(wrapperRect.right, window.innerWidth, kebabLeft);
    /** What is painted at the middle of the part of `target` that is on screen, or null. */
    const hitAtVisibleCentre = ({
      target,
      minLeft,
    }: {
      target: Element;
      minLeft: number;
    }): Element | null => {
      const rect = target.getBoundingClientRect();
      const left = Math.max(rect.left, minLeft);
      const right = Math.min(rect.right, visibleRight);
      const top = Math.max(rect.top, wrapperRect.top);
      const bottom = Math.min(rect.bottom, wrapperRect.bottom, window.innerHeight);
      if (right - left < 4 || bottom - top < 4) {
        return null;
      }
      return document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
    };
    const headerHits = headers.map((header) => {
      const hit = hitAtVisibleCentre({
        target: header,
        // The corner cell is the pinned column itself; every other title is judged where it
        // shows, to the right of that column.
        minLeft: header.classList.contains('admin-table__lead') ? wrapperRect.left : leadRight,
      });
      return hit === null ? null : hit.closest('th') === header;
    });
    const cells = Array.from(element.querySelectorAll('th, td:not(.destinations__reveal-cell)'));
    const buttonRows = Array.from(element.querySelectorAll('tbody td'))
      .map((cell) => Array.from(cell.querySelectorAll(':scope > div > button')))
      .filter((buttons) => buttons.length > 1);
    return {
      overflow: { x: style.overflowX, y: style.overflowY },
      scrollsBothWays,
      scrolled: { top: element.scrollTop, left: element.scrollLeft },
      pageScrollLeft: document.documentElement.scrollLeft,
      wrapperWidth: wrapperRect.width,
      remPx: Number.parseFloat(getComputedStyle(document.documentElement).fontSize),
      headers: headers.map((header, index) => ({
        position: getComputedStyle(header).position,
        alpha: alphaOf(header),
        gapTop: header.getBoundingClientRect().top - wrapperRect.top,
        // null: this header is scrolled out of sight or under the pinned column.
        painted: headerHits[index],
      })),
      leads: Array.from(element.querySelectorAll('.admin-table__lead')).map((cell) => {
        const rect = cell.getBoundingClientRect();
        // Body cells below the titles are hit at their middle, never a scrolled neighbour.
        const hit =
          cell.tagName === 'TH' || rect.top < headerBottom
            ? null
            : hitAtVisibleCentre({ target: cell, minLeft: wrapperRect.left });
        return {
          header: cell.tagName === 'TH',
          position: getComputedStyle(cell).position,
          alpha: alphaOf(cell),
          gapLeft: rect.left - wrapperRect.left,
          width: rect.width,
          painted: hit === null ? null : hit.closest('td') === cell,
          truncated: cell.scrollWidth > cell.clientWidth + 1,
          title: cell.getAttribute('title'),
          text: (cell.textContent ?? '').trim(),
        };
      }),
      // Every body cell that scrolls (not pinned) is a different, non-sticky cell.
      scrollingCellsAreNotSticky: Array.from(
        element.querySelectorAll(
          'tbody td:not(.admin-table__lead):not(.destinations__reveal-cell):not(.admin-table__kebab)',
        ),
      ).every((cell) => getComputedStyle(cell).position === 'static'),
      // The one other pinned cell is a row-menu (kebab) Actions cell: the Destinations table
      // keeps its actions in one at every width, pinned to the end edge.
      kebabCellsArePinned: Array.from(
        element.querySelectorAll('tbody td.admin-table__kebab'),
      ).every((cell) => getComputedStyle(cell).position === 'sticky'),
      // No cell may wrap: computed white-space is nowrap everywhere (the editor row aside).
      wrappingCells: cells
        .filter((cell) => getComputedStyle(cell).whiteSpace !== 'nowrap')
        .map((cell) => cell.className || cell.tagName),
      // Buttons side by side in an Actions cell share a top edge (a flex-wrap would stack them).
      stackedButtonRows: buttonRows.filter(
        (buttons) =>
          new Set(buttons.map((button) => Math.round(button.getBoundingClientRect().top))).size > 1,
      ).length,
      buttonRowCount: buttonRows.length,
    };
  });

  expect(report.overflow).toEqual({ x: 'auto', y: 'auto' });
  expect(report.scrollsBothWays).toBe(true);
  expect(report.scrolled.top).toBeGreaterThan(0);
  expect(report.scrolled.left).toBeGreaterThan(0);
  // The wrapper scrolled, not the page.
  expect(report.pageScrollLeft).toBe(0);
  expect(report.headers.length).toBeGreaterThan(2);
  for (const [index, header] of report.headers.entries()) {
    expect(header.position).toBe('sticky');
    expect(header.alpha).toBe(1);
    // Still at the wrapper's top edge although the rows scrolled up under it.
    expect(Math.abs(header.gapTop)).toBeLessThanOrEqual(1);
    expect(header.painted, `header ${index} painted`).not.toBe(false);
  }
  // At least the corner and one more title were really hit-tested, over the scrolled rows.
  expect(report.headers.filter((header) => header.painted === true).length).toBeGreaterThan(1);
  // The title row and every body row have a pinned first cell.
  expect(report.leads.filter((lead) => lead.header)).toHaveLength(1);
  expect(report.leads.length).toBeGreaterThan(4);
  const cap = Math.min(report.wrapperWidth * 0.6, 32 * report.remPx);
  for (const lead of report.leads) {
    expect(lead.position).toBe('sticky');
    expect(lead.alpha).toBe(1);
    // Still at the wrapper's start edge although the table scrolled sideways.
    expect(Math.abs(lead.gapLeft)).toBeLessThanOrEqual(1);
    expect(lead.painted).not.toBe(false);
    // Only a pathological identifier reaches the cap (plus a pixel of rounding).
    expect(lead.width).toBeLessThanOrEqual(cap + 1);
  }
  expect(report.leads.some((lead) => !lead.header && lead.painted === true)).toBe(true);
  // The seeded long identifier really reached the cap, so the cap is what held it, and it is
  // the only kind of value that is truncated; its full value is in `title`.
  const bodyLeads = report.leads.filter((lead) => !lead.header);
  expect(Math.max(...bodyLeads.map((lead) => lead.width))).toBeGreaterThan(cap - 2);
  for (const lead of bodyLeads) {
    // The full value travels in `title`, for the one that is cut off to be readable.
    expect(lead.title ?? '').not.toBe('');
    // The title holds the full value; an Approved apps name cell shows only the name (or
    // "No name") of the "Name (app_id)" title.
    if (lead.text !== 'No name') {
      const title = lead.title ?? '';
      const isNamedApp = title.startsWith(`${lead.text} (`) && title.endsWith(')');
      expect(isNamedApp || lead.text.includes(title)).toBe(true);
    }
    if (lead.text.includes('very_long_identifier')) {
      expect((lead.title ?? '').length).toBeGreaterThan(80);
    }
    // (Every cell of the column is as wide as the capped one, so judge each by its content.)
    if (lead.text.includes('very_long_identifier')) {
      expect(lead.truncated, `"${lead.text}" (${lead.width}px) is capped`).toBe(true);
    } else {
      expect(lead.truncated, `"${lead.text}" is not truncated`).toBe(false);
    }
  }
  // The Actions cell and every other column scroll away.
  expect(report.scrollingCellsAreNotSticky).toBe(true);
  expect(report.kebabCellsArePinned).toBe(true);
  expect(report.wrappingCells).toEqual([]);
  expect(report.stackedButtonRows).toBe(0);
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Seed a `chip_hook` webhook destination (plus any other destinations), show the Routing view
 * at 1280px wide and return the mock. The three 1280px layout tests share this setup.
 */
async function openChipHookAt1280({
  page,
  sharedWith,
  otherDestinations = [],
}: {
  page: Page;
  sharedWith: ReturnType<typeof destinationWire>['shared_with'];
  otherDestinations?: ReturnType<typeof destinationWire>[];
}): ReturnType<typeof mockDelivery> {
  const mock = await mockDelivery(page, {
    destinations: [
      destinationWire({
        name: 'chip_hook',
        type: 'webhook',
        secrets: hookSecrets,
        fingerprint: 'bbbb2222',
        shared_with: sharedWith,
      }),
      ...otherDestinations,
    ],
  });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('/#routing');
  return mock;
}

/**
 * Every way an admin table's Actions column does not fit its wrapper without sideways
 * scrolling: the wrapper scrolls, a button or an extra line (owner note, test result, row
 * error) sticks out of its cell's content box or the wrapper, an extra line is cut off, or an
 * extra line wraps (a long one widens the column and the wrapper scrolls). Judge it
 * with every row idle (no confirm open); an open confirm is judged on its own, by the
 * "open confirm" tests below.
 */
async function actionsFitViolations({
  wrapper,
  extraLines,
  allowSideways = false,
}: {
  wrapper: Locator;
  /** Selector of the lines under the buttons that must stay inside the cell. */
  extraLines: string;
  /**
   * The table may scroll sideways (the wrapper scrolling and a cell ending past the wrapper are
   * not violations); everything inside a cell is still judged. The Destinations table sets it:
   * with ten columns its width depends on the font, and CI's wider fallback font overflows 1280px.
   */
  allowSideways?: boolean;
}): Promise<string[]> {
  return wrapper.evaluate(
    (scroller, selectors) => {
      const problems: string[] = [];
      const port = scroller.getBoundingClientRect();
      const portRight = selectors.allowSideways ? Number.POSITIVE_INFINITY : port.right;
      if (!selectors.allowSideways && scroller.scrollWidth > scroller.clientWidth) {
        problems.push(
          `wrapper scrolls sideways (${scroller.scrollWidth} > ${scroller.clientWidth})`,
        );
      }
      const cells = [...scroller.querySelectorAll(selectors.cell)];
      if (cells.length === 0) {
        return ['no Actions cells found'];
      }
      for (const cell of cells) {
        const cellBox = cell.getBoundingClientRect();
        const style = getComputedStyle(cell);
        const contentLeft = cellBox.left + parseFloat(style.paddingLeft);
        const contentRight = cellBox.right - parseFloat(style.paddingRight);
        if (cellBox.right > portRight + 0.5) {
          problems.push(`actions cell ends at ${cellBox.right} past the wrapper at ${port.right}`);
        }
        for (const button of cell.querySelectorAll('button')) {
          const box = button.getBoundingClientRect();
          if (box.right > contentRight + 0.5 || box.right > portRight + 0.5) {
            problems.push(`a button ends at ${box.right}, past its cell or the wrapper`);
          }
        }
        for (const line of cell.querySelectorAll(selectors.lines)) {
          const box = line.getBoundingClientRect();
          if (box.width > 0 && (box.right > contentRight + 0.5 || box.left < contentLeft - 0.5)) {
            problems.push(`"${line.textContent}" sticks out of its cell`);
          }
          // No extra line is ever cut off: each shows in full on one line.
          const cutOff =
            line.scrollWidth > line.clientWidth + 1 || line.scrollHeight > line.clientHeight + 1;
          if (cutOff) {
            problems.push(`"${line.textContent}" is cut off`);
          }
        }
      }
      // No extra line wraps: each is one rendered line (a long one widens the column and the
      // wrapper scrolls instead).
      // Judged per text node: a line can hold several inline or flex children (a pill and its
      // text) that sit at different heights without any of them wrapping.
      for (const line of scroller.querySelectorAll(selectors.lines)) {
        const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
          if ((node.textContent ?? '').trim() === '') {
            continue;
          }
          const range = document.createRange();
          range.selectNodeContents(node);
          const tops = new Set(Array.from(range.getClientRects(), (rect) => Math.round(rect.top)));
          if (tops.size > 1) {
            problems.push(`"${node.textContent}" wraps onto ${tops.size} lines`);
          }
        }
      }
      return problems;
    },
    { cell: ACTIONS_CELL, lines: extraLines, allowSideways },
  );
}

test.describe('admin UI task tabs', () => {
  test.beforeEach(async ({ page }) => {
    await mockProvisioning(page);
  });

  for (const { kind, label, name } of [
    { kind: 'business', label: 'Business', name: 'biz_hook' },
    { kind: 'health', label: 'Health', name: 'health_hook' },
  ]) {
    test(`add destination sends kind ${kind} and the row shows ${label}`, async ({ page }) => {
      const mock = await mockDelivery(page);
      await page.goto('/#routing');
      await expect(page.getByText('No destinations yet.')).toBeVisible();

      await page.getByRole('button', { name: 'Add destination', exact: true }).click();
      const addForm = page.getByRole('region', { name: 'Add destination' });
      await addForm.getByLabel('Name', { exact: true }).fill(name);
      await addForm.getByLabel('Type', { exact: true }).selectOption('webhook');
      const kindSelect = addForm.getByLabel('Kind', { exact: true });
      await expectTouchTarget(kindSelect);
      if (kind === 'business') {
        await kindSelect.selectOption('business');
      }
      await addForm.getByLabel('Webhook URL').fill('https://hooks.example.com/in');
      await addForm.getByLabel('Signing secret').fill('s'.repeat(40));
      await addForm.getByRole('button', { name: 'Add destination', exact: true }).click();
      await expect(page.getByRole('cell', { name, exact: true })).toBeVisible();

      const create = mock.mutations.find(
        (request) =>
          request.method === 'POST' && request.pathname === '/delivery/v1/admin/destinations',
      );
      expect((create?.body as { kind?: string }).kind).toBe(kind);
      await expect(
        page.locator('.destinations__table').getByRole('cell', { name: label, exact: true }),
      ).toBeVisible();
      expect(mock.unmocked).toEqual([]);
    });
  }

  test('status card, destination create, send-test, rotate and disable', async ({ page }) => {
    const mock = await mockDelivery(page);

    await page.goto('/#overview');

    const statusCard = page.getByRole('region', { name: 'delivery-api' });
    await expect(statusCard.getByText('Ready', { exact: true })).toBeVisible();

    // Destination work stays on Routing.
    await page.getByRole('tab', { name: 'Routing', exact: true }).click();
    await expect(page.getByText('No destinations yet.')).toBeVisible();

    // Create a webhook destination.
    await page.getByRole('button', { name: 'Add destination', exact: true }).click();
    const addForm = page.getByRole('region', { name: 'Add destination' });
    await addForm.getByLabel('Name', { exact: true }).fill('hook1');
    await addForm.getByLabel('Type', { exact: true }).selectOption('webhook');
    await addForm.getByLabel('Webhook URL').fill('https://hooks.example.com/in');
    await addForm.getByLabel('Signing secret').fill('s'.repeat(40));
    await addForm.getByRole('button', { name: 'Add destination', exact: true }).click();
    await expect(page.getByRole('cell', { name: 'hook1', exact: true })).toBeVisible();

    const create = mock.mutations.find(
      (request) =>
        request.method === 'POST' && request.pathname === '/delivery/v1/admin/destinations',
    );
    expect(create?.body).toEqual({
      name: 'hook1',
      type: 'webhook',
      kind: 'health',
      config: {},
      secrets: { url: 'https://hooks.example.com/in', signing_secret: 's'.repeat(40) },
    });

    // Send a test delivery.
    let menu = await openRowMenu({ page, row: 'hook1' });
    await menu.getByRole('menuitem', { name: 'Send test to hook1', exact: true }).click();
    // Scoped to the destinations table: the watchdog card also shows "HTTP 200" target facts.
    await expect(page.locator('.destinations__table').getByText('HTTP 200')).toBeVisible();
    const sendTest = mock.mutations.find(
      (request) => request.pathname === '/delivery/v1/admin/messages',
    );
    expect(sendTest?.method).toBe('POST');
    expect(sendTest?.search).toBe('?wait=10');
    const envelope = sendTest?.body as {
      app_id: string;
      to: { destination: string };
      channel: string;
      idempotency_key: string;
    };
    expect(envelope).toMatchObject({
      app_id: 'admin_test',
      to: { destination: 'hook1' },
      channel: 'test',
    });
    expect(envelope.idempotency_key).toMatch(UUID_PATTERN);

    // Rotate the signing secret and see the one-time reveal.
    menu = await openRowMenu({ page, row: 'hook1' });
    await menu.getByRole('menuitem', { name: 'Edit hook1', exact: true }).click();
    await page.getByRole('button', { name: 'Rotate hook1', exact: true }).click();
    await page
      .getByRole('dialog', { name: 'Edit destination hook1' })
      .getByRole('button', { name: 'Confirm rotate hook1', exact: true })
      .click();
    // A clean rotate closes the dialog and the secret appears in the row.
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByText('rotated_signing_secret_e2e_0123456789abcdef')).toBeVisible();
    const rotate = mock.mutations.find((request) => request.pathname.endsWith('/rotate-secret'));
    expect(rotate?.method).toBe('POST');
    expect(rotate?.pathname).toBe('/delivery/v1/admin/destinations/hook1/rotate-secret');
    expect(rotate?.body).toEqual({ overlap_hours: 24 });
    await page.getByRole('button', { name: 'Done / I have saved it' }).click();
    await expect(page.getByText('rotated_signing_secret_e2e_0123456789abcdef')).toBeHidden();

    // Disable through the confirm.
    menu = await openRowMenu({ page, row: 'hook1' });
    await menu.getByRole('menuitem', { name: 'Disable hook1', exact: true }).click();
    await page
      .getByRole('dialog')
      .getByRole('button', { name: 'Confirm disable hook1', exact: true })
      .click();
    menu = await openRowMenu({ page, row: 'hook1' });
    await expect(menu.getByRole('menuitem', { name: 'Enable hook1', exact: true })).toBeVisible();
    const disable = mock.mutations.find((request) => request.method === 'PATCH');
    expect(disable?.pathname).toBe('/delivery/v1/admin/destinations/hook1');
    expect(disable?.body).toEqual({ enabled: false });

    expect(mock.unmocked).toEqual([]);
  });

  test('creates a route', async ({ page }) => {
    const mock = await mockDelivery(page, {
      destinations: [
        destinationWire({
          name: 'hook1',
          type: 'webhook',
          secrets: { url: 'https://hooks.example.com/****', signing_secret: '****' },
        }),
      ],
    });

    await page.goto('/#routing');
    await expect(page.getByRole('cell', { name: 'hook1', exact: true })).toBeVisible();
    await expect(page.getByText('No routes yet.')).toBeVisible();

    await page.getByRole('button', { name: 'Add route', exact: true }).click();
    const form = page.getByRole('form', { name: 'Add route' });
    await form.getByLabel('App pattern').fill('urls4irl');
    await form.getByLabel('Channel pattern').fill('alerts*');
    await form.getByRole('checkbox', { name: 'hook1' }).check();
    await form.getByRole('button', { name: 'Add route', exact: true }).click();

    await expect(page.getByRole('cell', { name: 'urls4irl', exact: true })).toBeVisible();
    const create = mock.mutations.find(
      (request) => request.pathname === '/delivery/v1/admin/routes',
    );
    expect(create?.method).toBe('POST');
    expect(create?.body).toEqual({
      app_pattern: 'urls4irl',
      channel_pattern: 'alerts*',
      destinations: ['hook1'],
      enabled: true,
    });
    expect(mock.unmocked).toEqual([]);
  });

  test('delivery log: filter, attempt history and replay', async ({ page }) => {
    const mock = await mockDelivery(page, {
      deliveries: { dead: [deliveryWire({ id: 7 })] },
      attempts: {
        7: [
          {
            attempt_number: 1,
            outcome: 'http_error',
            status_code: 500,
            latency_ms: 812,
            error: null,
            response_snippet: 'upstream exploded',
            started_at: TIMESTAMP,
          },
        ],
      },
    });

    await page.goto('/#activity');
    const log = page.getByRole('region', { name: 'Delivery log' });
    await expect(log.getByRole('cell', { name: /urls4irl/ })).toBeVisible();

    // Switch away and back to Dead; each switch reloads with the filter.
    await log.getByRole('button', { name: 'Pending', exact: true }).click();
    await expect(log.getByText('No pending deliveries.')).toBeVisible();
    await log.getByRole('button', { name: 'Dead', exact: true }).click();
    await expect(log.getByRole('cell', { name: /urls4irl/ })).toBeVisible();
    expect(mock.reads.map((request) => request.search)).toEqual(
      expect.arrayContaining(['?state=pending&limit=50', '?state=dead&limit=50']),
    );

    await log.getByRole('button', { name: 'Show attempts for delivery 7', exact: true }).click();
    await expect(log.getByText('upstream exploded')).toBeVisible();

    await log.getByRole('button', { name: 'Replay delivery 7', exact: true }).click();
    const replayDialog = page.getByRole('dialog', { name: 'Replay delivery?' });
    await expect(replayDialog).toContainText(/Delivery\s*7/i);
    await replayDialog
      .getByRole('button', { name: 'Confirm replay delivery 7', exact: true })
      .click();
    await expect(log.getByText(/Replay queued/)).toBeVisible();
    await expect(log.getByText('No dead deliveries.')).toBeVisible();

    const replay = mock.mutations.find((request) => request.pathname.endsWith('/replay'));
    expect(replay?.method).toBe('POST');
    expect(replay?.pathname).toBe('/delivery/v1/admin/deliveries/7/replay');
    expect(replay?.body).toBeNull();
    expect(mock.unmocked).toEqual([]);
  });

  test('delivery log: parked filter and a blocked replay on a pending destination (desktop)', async ({
    page,
  }) => {
    const mock = await mockDelivery(page, {
      deliveries: {
        dead: [
          deliveryWire({
            id: 21,
            deadReason: 'destination_never_registered',
            destinationPending: true,
          }),
          deliveryWire({
            id: 22,
            deadReason: 'destination_never_registered',
            destinationPending: false,
          }),
        ],
        parked: [
          deliveryWire({
            id: 23,
            state: 'parked',
            destinationPending: true,
            parkedUntil: '2099-01-08T08:00:00Z',
          }),
        ],
      },
    });

    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/#activity');
    const log = page.getByRole('region', { name: 'Delivery log' });
    const blocked = log.getByRole('button', { name: 'Replay delivery 21', exact: true });
    await expect(blocked).toHaveAttribute('aria-disabled', 'true');
    await expect(blocked).toHaveAccessibleDescription('Set a URL for this destination first');
    // Playwright treats aria-disabled as not enabled; force the click the app must ignore.
    await blocked.click({ force: true });
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(
      log.getByRole('button', { name: 'Replay delivery 22', exact: true }),
    ).not.toHaveAttribute('aria-disabled', 'true');
    await expect(log.getByText('destination never registered')).toHaveCount(2);

    await log.getByRole('button', { name: 'Parked', exact: true }).click();
    await expect(log.getByText(/^expires 2099-01-08/)).toBeVisible();
    await expect(log.locator('.delivery-log__pill--neutral')).toHaveText('Parked');
    await expect(log.getByRole('button', { name: /^Replay delivery/ })).toHaveCount(0);
    expect(mock.reads.map((request) => request.search)).toEqual(
      expect.arrayContaining(['?state=parked&limit=50']),
    );
    expect(mock.mutations.filter((request) => request.pathname.endsWith('/replay'))).toEqual([]);
    expect(mock.unmocked).toEqual([]);
  });

  test('delivery log: parked filter and blocked replay at 390px', async ({ page }) => {
    const mock = await mockDelivery(page, {
      deliveries: {
        dead: [
          deliveryWire({
            id: 31,
            deadReason: 'destination_never_registered',
            destinationPending: true,
          }),
        ],
        parked: [
          deliveryWire({
            id: 32,
            state: 'parked',
            destinationPending: true,
            parkedUntil: '2099-01-08T08:00:00Z',
          }),
        ],
      },
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/#activity');
    const log = page.getByRole('region', { name: 'Delivery log' });
    // No inline buttons at 390px: one kebab per row, pinned at the wrapper's end edge.
    await expect(log.getByRole('button', { name: 'Replay delivery 31', exact: true })).toHaveCount(
      0,
    );
    const kebab = log.getByRole('button', { name: 'Actions for delivery 31', exact: true });
    await expect(kebab).toBeVisible();
    const kebabBox = await kebab.boundingBox();
    expect(kebabBox?.height ?? 0).toBeGreaterThanOrEqual(44);
    expect((kebabBox?.x ?? 0) + (kebabBox?.width ?? 0)).toBeLessThanOrEqual(390);

    // A blocked Replay stays in the menu, disabled, with the reason as the menu's note.
    await kebab.click();
    const menu = page.getByRole('menu', { name: 'Actions for delivery 31' });
    await expect(menu.getByRole('menuitem', { name: 'Replay delivery 31' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    await expect(menu.getByText('Set a URL for this destination first')).toBeVisible();
    await page.keyboard.press('Escape');

    await log.getByRole('button', { name: 'Filter deliveries' }).click();
    await page.getByRole('menuitemradio', { name: 'Parked' }).click();
    await expect(log.getByText(/^expires 2099-01-08/)).toBeVisible();
    expect(mock.reads.map((request) => request.search)).toEqual(
      expect.arrayContaining(['?state=parked&limit=50']),
    );
    expect(mock.unmocked).toEqual([]);
  });

  test('pending sends: keep sends nothing, cancel needs two activations and reloads in place', async ({
    page,
  }) => {
    const mock = await mockDelivery(page, {
      scheduled: [
        scheduledWire({ id: 'msg-1', key: 'digest-1' }),
        scheduledWire({ id: 'msg-2', key: 'digest-2', deliverAt: '2099-02-01T08:00:00Z' }),
      ],
    });

    await page.goto('/#activity');
    const pending = page.getByRole('region', { name: 'Pending sends' });
    await expect(pending.getByText('digest-1', { exact: true })).toBeVisible();
    await expect(pending.getByText('digest-2', { exact: true })).toBeVisible();

    const trigger = pending.getByRole('button', { name: 'Cancel send digest-1', exact: true });
    const refresh = pending.getByRole('button', { name: 'Refresh pending sends', exact: true });
    for (const button of [trigger, refresh]) {
      expect((await button.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    }

    // Keep restores the trigger and sends no request.
    await trigger.click();
    // The confirm is a body-level dialog, so its buttons are found on the page.
    const confirm = page.getByRole('button', {
      name: 'Confirm cancel send digest-1',
      exact: true,
    });
    const keep = page.getByRole('button', { name: 'Keep send digest-1', exact: true });
    await expect(confirm).toBeVisible();
    for (const button of [confirm, keep]) {
      expect((await button.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    }
    // The sticky Actions cell is opaque (alpha 1) so scrolled content never shows through.
    const actionsCell = pending.locator('td.pending-sends__actions-cell').first();
    const alpha = await actionsCell.evaluate((element) => {
      const color = getComputedStyle(element).backgroundColor;
      const channels = /rgba?\(([^)]+)\)/.exec(color)?.[1].split(',') ?? [];
      return channels.length === 4 ? Number(channels[3]) : 1;
    });
    expect(alpha).toBe(1);
    await keep.click();
    await expect(trigger).toBeFocused();
    expect(mock.mutations).toEqual([]);

    // Cancel: trigger, then confirm.
    await trigger.click();
    await confirm.click();
    await expect(
      pending.getByText('Cancelled send digest-1. It will not be delivered.'),
    ).toBeVisible();
    await expect(pending.getByText('digest-1', { exact: true })).toBeHidden();
    await expect(pending.getByText('digest-2', { exact: true })).toBeVisible();
    await expect(
      pending.getByRole('button', { name: 'Cancel send digest-2', exact: true }),
    ).toBeFocused();

    expect(mock.mutations).toHaveLength(1);
    expect(mock.mutations[0].method).toBe('DELETE');
    expect(mock.mutations[0].pathname).toBe('/delivery/v1/admin/scheduled-messages/msg-1');
    expect(mock.mutations[0].body).toBeNull();
    expect(mock.unmocked).toEqual([]);
  });

  test('heartbeats: pause is two-step, resume one click, delete hands focus to a neighbour', async ({
    page,
  }) => {
    const mock = await mockDelivery(page, {
      heartbeats: [
        heartbeatWire({ id: 1, name: 'nightly_backup' }),
        heartbeatWire({
          id: 2,
          name: 'hourly_gauge',
          state: 'down',
          lastPingKind: 'fail',
          downSince: '2026-10-18T14:00:00Z',
        }),
        heartbeatWire({
          id: 3,
          name: 'reaper',
          state: 'new',
          lastPingAt: null,
          lastPingKind: null,
        }),
      ],
    });

    await page.goto('/#heartbeats');
    const section = page.getByRole('region', { name: 'Heartbeats' });
    await expect(section.getByText('1 of 3 checks down')).toBeVisible();
    await expect(section.getByText('Waiting', { exact: true })).toBeVisible();
    await expect(section.getByText('reported failure')).toBeVisible();

    const pause = section.getByRole('button', {
      name: 'Pause urls4irl/nightly_backup',
      exact: true,
    });
    await expectCompactButton(pause);

    // Keep running sends nothing.
    await pause.click();
    await page.getByRole('button', { name: 'Keep running urls4irl/nightly_backup' }).click();
    await expect(pause).toBeFocused();
    expect(mock.mutations).toEqual([]);

    // Pause needs a confirm, then focus lands on the row's Resume.
    await pause.click();
    await page.getByRole('button', { name: 'Confirm pause urls4irl/nightly_backup' }).click();
    const resume = section.getByRole('button', {
      name: 'Resume urls4irl/nightly_backup',
      exact: true,
    });
    await expect(resume).toBeFocused();
    await expect(
      section.getByText(
        'Paused urls4irl/nightly_backup. Its alerts are suppressed until you resume it.',
      ),
    ).toBeVisible();

    // Resume is one click and focus returns to Pause.
    await resume.click();
    await expect(pause).toBeFocused();
    expect(mock.mutations.map((request) => request.pathname)).toEqual([
      '/delivery/v1/admin/heartbeats/1/pause',
      '/delivery/v1/admin/heartbeats/1/resume',
    ]);

    // Delete the last row: focus lands on the neighbour's first control.
    await section.getByRole('button', { name: 'Delete urls4irl/reaper', exact: true }).click();
    await page.getByRole('button', { name: 'Confirm delete urls4irl/reaper' }).click();
    await expect(section.getByText('Deleted urls4irl/reaper.')).toBeVisible();
    await expect(
      section.getByRole('button', { name: 'Pause urls4irl/hourly_gauge', exact: true }),
    ).toBeFocused();
    expect(mock.mutations[2].method).toBe('DELETE');
    expect(mock.unmocked).toEqual([]);
  });

  test('heartbeats: an unavailable readiness shows the unavailable line on the Heartbeats tab', async ({
    page,
  }) => {
    const mock = await mockDelivery(page, {
      readiness: { status: 503, body: { status: 'unavailable' } },
    });

    await page.goto('/#heartbeats');
    const checker = page.getByRole('region', { name: 'Heartbeat checker' });
    await expect(
      checker.getByText('Checker status unavailable: delivery-api did not report readiness.'),
    ).toBeVisible();
    await expect(checker.getByText(/^Stalled · last run /)).toHaveCount(0);

    // The Overview Needs attention list shows the unavailable row.
    await page.getByRole('tab', { name: 'Overview', exact: true }).click();
    await expect(
      page.getByText('Heartbeat checker status unavailable', { exact: true }),
    ).toBeVisible();
    expect(mock.unmocked).toEqual([]);
  });

  test('heartbeats: a stalled checker shows on the Heartbeats tab and not on the status card', async ({
    page,
  }) => {
    const mock = await mockDelivery(page, {
      readiness: {
        status: 200,
        body: {
          ...READY_BODY,
          heartbeat_checker: { last_tick_at: '2026-10-17T08:00:00Z', stale: true },
        },
      },
    });

    await page.goto('/#heartbeats');
    const checker = page.getByRole('region', { name: 'Heartbeat checker' });
    await expect(checker.getByText(/^Stalled · last run /)).toBeVisible();
    await expect(checker.getByText(/heartbeat checker has not run recently/)).toBeVisible();
    await expect(page.getByText('No heartbeat checks yet.')).toBeVisible();

    // The Overview Needs attention list shows the stalled row.
    await page.getByRole('tab', { name: 'Overview', exact: true }).click();
    await expect(page.getByText('Heartbeat checker stalled', { exact: true })).toBeVisible();

    // The Overview status card keeps its pill and carries no checker fact or warning.
    const statusCard = page.getByRole('region', { name: 'delivery-api' });
    await expect(statusCard.getByText('Ready', { exact: true })).toBeVisible();
    await expect(statusCard.getByText('Heartbeat checker')).toHaveCount(0);
    await expect(statusCard.getByText(/^Stalled · last run /)).toHaveCount(0);
    await expect(statusCard.getByText(/heartbeat checker has not run recently/)).toHaveCount(0);
    expect(mock.unmocked).toEqual([]);
  });

  test('heartbeats: Add check works without destinations', async ({ page }) => {
    // No destinations seeded: Add check is enabled and saves with none.
    const mock = await mockDelivery(page, { identityBindings: heartbeatAppBindings() });
    await page.goto('/#heartbeats');
    const section = page.getByRole('region', { name: 'Heartbeats' });
    await expect(section.getByText('No heartbeat checks yet.')).toBeVisible();
    const add = section.getByRole('button', { name: 'Add check', exact: true });
    await expect(add).toBeEnabled();
    await add.click();

    const form = section.getByRole('form', { name: 'Add check' });
    await expect(form.getByText(/^No destinations are registered yet\./)).toBeVisible();
    // The registry is empty, so the warning stays hidden (region still mounted).
    await expect(form.locator('#heartbeat-destinations-new-warning')).toBeAttached();
    await expect(form.locator('#heartbeat-destinations-new-warning')).toBeHidden();
    await form.getByLabel('App ID').selectOption('minecrafting');
    await form.getByLabel('Check name').fill('daily_report');
    await form.getByRole('button', { name: 'Add check', exact: true }).click();

    await expect(section.getByText('Added minecrafting/daily_report.')).toBeVisible();
    await expect(form).toHaveCount(0);
    const creates = mock.mutations.filter((request) => request.method === 'POST');
    expect(creates).toHaveLength(1);
    expect(creates[0].body).toEqual({
      app_id: 'minecrafting',
      name: 'daily_report',
      period_seconds: 86400,
      grace_seconds: 7200,
      destinations: [],
    });
    const createdRow = section.getByRole('row', { name: /minecrafting\s*\/\s*daily_report/ });
    await expect(createdRow.getByText('No destination', { exact: true })).toBeVisible();
    expect(mock.unmocked).toEqual([]);
  });

  test('heartbeats: the no-destination warning follows interaction on Add', async ({ page }) => {
    const mock = await mockDelivery(page, {
      destinations: [destinationWire({ name: 'hook1', type: 'webhook' })],
    });
    await page.goto('/#heartbeats');
    const section = page.getByRole('region', { name: 'Heartbeats' });
    await section.getByRole('button', { name: 'Add check', exact: true }).click();
    const form = section.getByRole('form', { name: 'Add check' });
    const warning = form.locator('#heartbeat-destinations-new-warning');

    // Pristine: the region is present but empty.
    await expect(warning).toBeAttached();
    await expect(warning).toBeHidden();
    await expect(form.getByText(NO_DESTINATION_WARNING)).toHaveCount(0);

    // Tick then untick: the warning appears; ticking again clears it.
    const hook = form.getByRole('checkbox', { name: /^hook1/ });
    await hook.check();
    await expect(warning).toBeHidden();
    await hook.uncheck();
    await expect(warning).toBeVisible();
    await expect(warning).toHaveText(NO_DESTINATION_WARNING);
    await hook.check();
    await expect(warning).toBeHidden();
    expect(mock.mutations).toEqual([]);
    expect(mock.unmocked).toEqual([]);
  });

  test('heartbeats: a failed list load shows an error, and Refresh recovers', async ({ page }) => {
    const mock = await mockDelivery(page, {
      heartbeats: [heartbeatWire({ id: 1, name: 'nightly_backup' })],
    });
    let failNext = true;
    // Registered after mockDelivery's catch-all, so it wins for this one URL.
    await page.route('**/delivery/v1/admin/heartbeats', async (route) => {
      if (failNext && route.request().method() === 'GET') {
        failNext = false;
        await route.fulfill({
          status: 502,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'upstream down' }),
        });
        return;
      }
      await route.fallback();
    });

    await page.goto('/#heartbeats');
    const section = page.getByRole('region', { name: 'Heartbeats' });
    await expect(section.getByRole('alert')).toContainText('upstream down');
    await section.getByRole('button', { name: 'Refresh heartbeats' }).click();
    await expect(
      section.getByRole('cell', { name: 'urls4irl / nightly_backup', exact: true }),
    ).toBeVisible();
    expect(mock.unmocked).toEqual([]);
  });

  test('heartbeats: add validates on submit, creates a Waiting row, then pause and delete it', async ({
    page,
  }) => {
    const mock = await mockDelivery(page, {
      destinations: [
        destinationWire({ name: 'hook1', type: 'webhook' }),
        destinationWire({ name: 'ops_discord', type: 'discord', enabled: false }),
      ],
      heartbeats: [heartbeatWire({ id: 1, name: 'nightly_backup' })],
      identityBindings: heartbeatAppBindings(),
    });

    await page.goto('/#heartbeats');
    const section = page.getByRole('region', { name: 'Heartbeats' });
    const add = section.getByRole('button', { name: 'Add check', exact: true });
    await expect(add).toBeEnabled();
    await expectCompactButton(add);
    await add.click();

    const form = section.getByRole('form', { name: 'Add check' });
    await expect(form.getByLabel('App ID')).toBeFocused();
    await expect(form.getByLabel('Period unit')).toHaveValue('hours');
    await expect(form.getByLabel('Grace unit')).toHaveValue('hours');
    await expect(form.getByLabel('Period', { exact: true })).toHaveValue('24');
    await expect(form.getByLabel('Grace', { exact: true })).toHaveValue('2');
    await expect(form.locator('label', { hasText: 'ops_discord' })).toContainText('(disabled)');

    // The no-destination warning region is mounted but hidden on the pristine form.
    const warning = form.locator('#heartbeat-destinations-new-warning');
    await expect(warning).toBeAttached();
    await expect(warning).toBeHidden();

    // Submit-time validation: no app chosen blocks, nothing is sent while it fails.
    await form.getByLabel('Check name').fill('daily_report');
    await form.getByRole('button', { name: 'Add check', exact: true }).click();
    await expect(
      form.locator('.destination-form__field-error', { hasText: 'Choose an app' }),
    ).toBeVisible();
    await expect(form.getByLabel('App ID')).toBeFocused();
    expect(mock.mutations).toEqual([]);
    // The blocked attempt with nothing ticked shows the warning; ticking hook1 clears it.
    await expect(warning).toHaveText(NO_DESTINATION_WARNING);
    await form.getByRole('checkbox', { name: /^hook1/ }).check();
    await expect(warning).toBeHidden();

    // A duplicate surfaces the server's message and keeps the form open.
    await form.getByLabel('App ID').selectOption('urls4irl');
    await form.getByLabel('Check name').fill('nightly_backup');
    await form.getByRole('checkbox', { name: /^hook1/ }).check();
    await form.getByRole('button', { name: 'Add check', exact: true }).click();
    await expect(form.getByRole('alert')).toHaveText('check already exists');

    await form.getByLabel('App ID').selectOption('minecrafting');
    await form.getByLabel('Check name').fill('daily_report');
    await form.getByRole('button', { name: 'Add check', exact: true }).click();

    await expect(section.getByText('Added minecrafting/daily_report.')).toBeVisible();
    await expect(form).toHaveCount(0);
    await expect(add).toBeFocused();
    const createdRow = section.getByRole('row', { name: /minecrafting\s*\/\s*daily_report/ });
    await expect(createdRow.getByText('Waiting', { exact: true })).toBeVisible();
    const creates = mock.mutations.filter((request) => request.method === 'POST');
    expect(creates[creates.length - 1].body).toEqual({
      app_id: 'minecrafting',
      name: 'daily_report',
      period_seconds: 86400,
      grace_seconds: 7200,
      destinations: ['hook1'],
    });

    // Pause the new check: Paused pill, Resume button.
    await section
      .getByRole('button', { name: 'Pause minecrafting/daily_report', exact: true })
      .click();
    await page.getByRole('button', { name: 'Confirm pause minecrafting/daily_report' }).click();
    await expect(createdRow.getByText('Paused', { exact: true })).toBeVisible();
    await expect(
      section.getByRole('button', { name: 'Resume minecrafting/daily_report', exact: true }),
    ).toBeFocused();

    // Delete it: the row goes and focus lands on the neighbour's first control.
    await section
      .getByRole('button', { name: 'Delete minecrafting/daily_report', exact: true })
      .click();
    await page.getByRole('button', { name: 'Confirm delete minecrafting/daily_report' }).click();
    await expect(section.getByText('Deleted minecrafting/daily_report.')).toBeVisible();
    await expect(createdRow).toHaveCount(0);
    await expect(
      section.getByRole('button', { name: 'Pause urls4irl/nightly_backup', exact: true }),
    ).toBeFocused();
    expect(mock.unmocked).toEqual([]);
  });

  test('heartbeats: edit sends only the changed fields and keeps a stale destination', async ({
    page,
  }) => {
    const mock = await mockDelivery(page, {
      destinations: [
        destinationWire({ name: 'hook1', type: 'webhook' }),
        destinationWire({ name: 'family_ntfy', type: 'ntfy' }),
      ],
      heartbeats: [
        heartbeatWire({
          id: 1,
          name: 'nightly_backup',
          destinations: [
            { name: 'hook1', type: 'webhook', enabled: true },
            { name: 'old_hook', type: 'webhook', enabled: true },
          ],
        }),
        heartbeatWire({ id: 2, name: 'reaper' }),
      ],
    });

    await page.goto('/#heartbeats');
    const section = page.getByRole('region', { name: 'Heartbeats' });
    const edit = section.getByRole('button', {
      name: 'Edit urls4irl/nightly_backup',
      exact: true,
    });
    await edit.click();

    // The edit form lives in the shared dialog, portalled outside the section.
    const form = page
      .getByRole('dialog', { name: 'Edit urls4irl/nightly_backup', exact: true })
      .locator('form');
    await expect(form.getByLabel('Display label', { exact: true })).toBeFocused();
    await expect(form.getByLabel('Period', { exact: true })).toHaveValue('24');
    await expect(form.getByLabel('Period unit')).toHaveValue('hours');
    await expect(form.getByLabel('Grace', { exact: true })).toHaveValue('1');
    await expect(form.getByText(/The app ID and name cannot change\./)).toBeVisible();
    await expect(form.getByLabel('App ID')).toHaveCount(0);
    const stale = form.getByRole('checkbox', { name: /^old_hook/ });
    await expect(stale).toBeChecked();
    await expect(stale).toBeVisible();
    await expect(form.locator('label', { hasText: 'old_hook' })).toContainText('(not found)');

    // Changing only the grace sends only the grace.
    await form.getByLabel('Grace', { exact: true }).fill('3');
    await form.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(section.getByText('Saved urls4irl/nightly_backup.')).toBeVisible();
    await expect(form).toHaveCount(0);
    await expect(edit).toBeFocused();
    const patches = mock.mutations.filter((request) => request.method === 'PATCH');
    expect(patches).toHaveLength(1);
    expect(patches[0].pathname).toBe('/delivery/v1/admin/heartbeats/1');
    expect(patches[0].body).toEqual({ grace_seconds: 10800 });

    // Changing the destinations sends the full set, stale name included.
    await edit.click();
    await form.getByRole('checkbox', { name: /^family_ntfy/ }).check();
    await form.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(form.getByRole('alert')).toHaveText('unknown destination');
    await form.getByRole('checkbox', { name: /^old_hook/ }).uncheck();
    await form.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(form).toHaveCount(0);
    const allPatches = mock.mutations.filter((request) => request.method === 'PATCH');
    expect(allPatches[1].body).toEqual({ destinations: ['hook1', 'family_ntfy', 'old_hook'] });
    expect(allPatches[2].body).toEqual({ destinations: ['hook1', 'family_ntfy'] });

    // Close without saving sends nothing and refocuses the trigger.
    await edit.click();
    await form.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(form).toHaveCount(0);
    await expect(edit).toBeFocused();
    expect(mock.mutations.filter((request) => request.method === 'PATCH')).toHaveLength(3);
    expect(mock.unmocked).toEqual([]);
  });

  test('heartbeats: clearing every destination in an edit warns and PATCHes an empty list', async ({
    page,
  }) => {
    const mock = await mockDelivery(page, {
      destinations: [destinationWire({ name: 'hook1', type: 'webhook' })],
      heartbeats: [
        heartbeatWire({
          id: 1,
          name: 'nightly_backup',
          destinations: [{ name: 'hook1', type: 'webhook', enabled: true }],
        }),
      ],
    });

    await page.goto('/#heartbeats');
    const section = page.getByRole('region', { name: 'Heartbeats' });
    await section
      .getByRole('button', { name: 'Edit urls4irl/nightly_backup', exact: true })
      .click();
    const form = page
      .getByRole('dialog', { name: 'Edit urls4irl/nightly_backup', exact: true })
      .locator('form');
    // The form also has the app-change and share live regions, so target the warning by id.
    const warning = form.locator('#heartbeat-destinations-1-warning');
    await expect(warning).toBeAttached();
    await expect(warning).toBeHidden();

    await form.getByRole('checkbox', { name: /^hook1/ }).uncheck();
    await expect(warning).toHaveText(NO_DESTINATION_WARNING);
    await form.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(section.getByText('Saved urls4irl/nightly_backup.')).toBeVisible();
    await expect(form).toHaveCount(0);

    const patches = mock.mutations.filter((request) => request.method === 'PATCH');
    expect(patches).toHaveLength(1);
    expect(patches[0].body).toEqual({ destinations: [] });
    const row = section.getByRole('row', { name: /urls4irl\s*\/\s*nightly_backup/ });
    await expect(row.getByText('No destination', { exact: true })).toBeVisible();
    expect(mock.unmocked).toEqual([]);
  });

  test('heartbeats at 390px: a check with no destination shows the placeholder on one line', async ({
    page,
  }) => {
    const mock = await mockDelivery(page, {
      heartbeats: [heartbeatWire({ id: 1, name: 'nightly_backup', destinations: [] })],
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/#heartbeats');
    const section = page.getByRole('region', { name: 'Heartbeats' });
    const row = section.getByRole('row', { name: /urls4irl\s*\/\s*nightly_backup/ });
    const placeholder = row.getByText('No destination', { exact: true });
    await expect(placeholder).toBeVisible();
    expect(await maxRenderedLines({ root: placeholder })).toBe(1);
    await expectNoPageOverflow(page);
    expect(mock.unmocked).toEqual([]);
  });

  test('heartbeats at 390px: one kebab per row holds every action, cells stay on one line and the forms stay in view', async ({
    page,
  }) => {
    const mock = await mockDelivery(page, {
      destinations: [
        destinationWire({ name: 'hook1', type: 'webhook' }),
        destinationWire({ name: 'ops_discord', type: 'discord' }),
        destinationWire({ name: 'family_ntfy', type: 'ntfy' }),
      ],
      heartbeats: [
        heartbeatWire({ id: 1, name: 'nightly_backup' }),
        heartbeatWire({ id: 2, name: 'reaper', paused: true }),
        heartbeatWire({ id: 3, name: 'owned', ownerKind: 'app', ownerAppId: 'chores4irl' }),
        heartbeatWire({ id: 4, name: 'mystery', ownerKind: null }),
      ],
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/#heartbeats');
    const section = page.getByRole('region', { name: 'Heartbeats' });
    const wrapper = section.locator('.heartbeats__scroll');
    await expect(wrapper).toBeVisible();
    await expectNoPageOverflow(page);

    // Nothing in the table wraps, and the wrapper (not the page) is what scrolls sideways.
    expect(await maxRenderedLines({ root: wrapper })).toBe(1);
    const sizes = await wrapper.evaluate((element) => ({
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
    }));
    expect(sizes.scrollWidth).toBeGreaterThan(sizes.clientWidth);

    // The Actions cell is the kebab and nothing else: no inline buttons, no notes, no confirms.
    await expect(wrapper.locator('tbody button')).toHaveCount(4);
    await expect(wrapper.locator('tbody .row-menu__trigger')).toHaveCount(4);
    await expect(
      section.getByRole('button', { name: /^(Edit|Pause|Resume|Delete) urls4irl/ }),
    ).toHaveCount(0);
    for (const row of ['nightly_backup', 'reaper', 'owned', 'mystery']) {
      const kebab = rowKebab({ page, row: `urls4irl/${row}` });
      await expectTouchTarget(kebab);
      // Pinned at the wrapper's end edge: wholly visible without scrolling the wrapper.
      const box = await kebab.boundingBox();
      const wrapperBox = await wrapper.boundingBox();
      if (box === null || wrapperBox === null) {
        throw new Error('kebab or wrapper has no bounding box');
      }
      expect(box.x + box.width).toBeLessThanOrEqual(wrapperBox.x + wrapperBox.width);
      expect(box.x).toBeGreaterThanOrEqual(wrapperBox.x);
    }

    // A paused check offers Resume (one selection), a running one Pause.
    let menu = await openRowMenu({ page, row: 'urls4irl/reaper' });
    await expect(menu.getByRole('menuitem', { name: 'Resume urls4irl/reaper' })).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: /^Pause / })).toHaveCount(0);
    await page.keyboard.press('Escape');

    // A row with an owner note (app-owned, unknown): the short note is the menu's first line
    // and the long one is in the Pause and Delete confirms, which wrap inside the viewport;
    // the table row's text stays on one line throughout.
    for (const check of ['owned', 'mystery']) {
      const row = section.getByRole('row', { name: new RegExp(`urls4irl\\s*/\\s*${check}`) });
      menu = await openRowMenu({ page, row: `urls4irl/${check}` });
      const note = menu.locator('[role="presentation"]').first();
      await expect(note).toHaveText(
        check === 'owned'
          ? 'Edits are overridden on next deploy'
          : 'Owner unknown — edits may be overridden',
      );
      await expect(menu).not.toContainText(
        check === 'owned' ? 'Managed by chores4irl' : 'deploy may manage this',
      );
      await menu.getByRole('menuitem', { name: `Pause urls4irl/${check}`, exact: true }).click();
      const confirm = page.getByRole('dialog', { name: 'Pause check?', exact: true });
      await expect(confirm).toContainText('No alerts are sent while paused.');
      await expect(confirm).toContainText(
        check === 'owned' ? 'Managed by chores4irl' : 'deploy may manage this',
      );
      await expectFullScreenConfirm({
        page,
        dialog: confirm,
        buttons: [`Confirm pause urls4irl/${check}`, `Keep running urls4irl/${check}`],
      });
      expect(await maxRenderedLines({ root: row })).toBe(1);
      await page
        .getByRole('button', { name: `Keep running urls4irl/${check}`, exact: true })
        .click();
      await expect(confirm).toBeHidden();
      await expect(rowKebab({ page, row: `urls4irl/${check}` })).toBeFocused();
      await expectNoPageOverflow(page);
    }

    // The add card: no page overflow, 44px fields and buttons (the form is not the table).
    await section.getByRole('button', { name: 'Add check', exact: true }).click();
    const addForm = section.getByRole('form', { name: 'Add check' });
    await expect(addForm).toBeVisible();
    await expectNoPageOverflow(page);
    for (const control of [
      addForm.getByLabel('App ID'),
      addForm.getByLabel('Period', { exact: true }),
      addForm.getByLabel('Period unit'),
      addForm.getByLabel('Grace unit'),
      addForm.getByRole('button', { name: 'Add check', exact: true }),
      addForm.getByRole('button', { name: 'Cancel', exact: true }),
    ]) {
      const box = await control.boundingBox();
      expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
      expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(390);
    }

    // The edit dialog, opened from the menu, takes focus and fits the viewport without
    // scrolling the page.
    menu = await openRowMenu({ page, row: 'urls4irl/nightly_backup' });
    await menu.getByRole('menuitem', { name: 'Edit urls4irl/nightly_backup', exact: true }).click();
    const editForm = page
      .getByRole('dialog', { name: 'Edit urls4irl/nightly_backup', exact: true })
      .locator('form');
    await expect(editForm).toBeVisible();
    await expect(editForm.locator(':focus')).toHaveCount(1);
    await expectNoPageOverflow(page);
    await expectDialogInViewport(page);
    const editBox = await editForm.boundingBox();
    expect(editBox?.x ?? -1).toBeGreaterThanOrEqual(0);
    expect((editBox?.x ?? 0) + (editBox?.width ?? 0)).toBeLessThanOrEqual(390);
    for (const control of [
      editForm.getByLabel('Period', { exact: true }),
      editForm.getByRole('button', { name: 'Save', exact: true }),
      editForm.getByRole('button', { name: 'Close', exact: true }),
    ]) {
      const box = await control.boundingBox();
      expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
      expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(390);
    }
    await expectNoPageOverflow(page);
    expect(mock.unmocked).toEqual([]);
  });

  test('heartbeats at 390px: pause is two-step in the menu, resume one selection, delete hands focus to a neighbour kebab', async ({
    page,
  }) => {
    const mock = await mockDelivery(page, {
      identityBindings: heartbeatAppBindings(),
      heartbeats: [
        heartbeatWire({ id: 1, name: 'nightly_backup' }),
        heartbeatWire({
          id: 2,
          name: 'reaper',
          state: 'new',
          lastPingAt: null,
          lastPingKind: null,
        }),
      ],
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/#heartbeats');
    const section = page.getByRole('region', { name: 'Heartbeats' });
    const first = 'urls4irl/nightly_backup';
    // Pause: Keep running sends nothing; Confirm pauses and focus stays on the kebab.
    let menu = await openRowMenu({ page, row: first });
    await menu.getByRole('menuitem', { name: `Pause ${first}`, exact: true }).click();
    await expectFullScreenConfirm({
      page,
      dialog: page.getByRole('dialog', { name: 'Pause check?', exact: true }),
      buttons: [`Confirm pause ${first}`, `Keep running ${first}`],
    });
    await page.getByRole('button', { name: `Keep running ${first}`, exact: true }).click();
    await expect(rowKebab({ page, row: first })).toBeFocused();
    expect(mock.mutations).toEqual([]);
    menu = await openRowMenu({ page, row: first });
    await menu.getByRole('menuitem', { name: `Pause ${first}`, exact: true }).click();
    await page.getByRole('button', { name: `Confirm pause ${first}`, exact: true }).click();
    await expect(menu).toBeHidden();
    await expect(rowKebab({ page, row: first })).toBeFocused();
    await expect(
      section.getByText(`Paused ${first}. Its alerts are suppressed until you resume it.`),
    ).toBeVisible();

    // Resume is one selection.
    menu = await openRowMenu({ page, row: first });
    await menu.getByRole('menuitem', { name: `Resume ${first}`, exact: true }).click();
    await expect(rowKebab({ page, row: first })).toBeFocused();
    await expect(section.getByText(`Resumed ${first}.`)).toBeVisible();
    expect(mock.mutations.map((request) => request.pathname)).toEqual([
      '/delivery/v1/admin/heartbeats/1/pause',
      '/delivery/v1/admin/heartbeats/1/resume',
    ]);

    // Delete the last row: focus lands on the neighbour's kebab.
    menu = await openRowMenu({ page, row: 'urls4irl/reaper' });
    await menu.getByRole('menuitem', { name: 'Delete urls4irl/reaper', exact: true }).click();
    await page.getByRole('button', { name: 'Confirm delete urls4irl/reaper', exact: true }).click();
    await expect(section.getByText('Deleted urls4irl/reaper.')).toBeVisible();
    await expect(rowKebab({ page, row: first })).toBeFocused();
    expect(mock.mutations[2].method).toBe('DELETE');
    expect(mock.unmocked).toEqual([]);
  });

  test('app identities: approve, reject, revoke and unbind move focus as designed and show hints only', async ({
    page,
  }) => {
    const mock = await mockDelivery(page, {
      identityRequests: [
        identityRequestWire({ id: 1, appId: 'urls4irl' }),
        identityRequestWire({ id: 2, appId: 'chores4irl' }),
        identityRequestWire({ id: 3, appId: 'oldapp', status: 'rejected' }),
      ],
      identityBindings: [
        identityBindingWire({
          appId: 'tasktracker',
          keys: [
            identityKeyWire({ id: 11, appId: 'tasktracker', hint: 'dak_7Q2m' }),
            identityKeyWire({
              id: 12,
              appId: 'tasktracker',
              hint: 'dak_Kf09',
              state: 'superseded',
            }),
          ],
        }),
      ],
    });

    await page.goto('/#apps');
    const section = page.getByRole('region', { name: 'App identities' });
    await expect(section.getByText('2 requests awaiting approval')).toBeVisible();
    // A request already rejected on load has only its status pill, never Approve.
    await expect(section.locator('tr[data-request-id="3"]').getByRole('button')).toHaveCount(0);
    // Only the active key shows until the retired ones are asked for.
    await expect(section.getByText('Superseded', { exact: true })).toHaveCount(0);
    await section
      .getByRole('button', { name: 'Show retired keys (1) for tasktracker', exact: true })
      .click();
    await expect(section.getByText('Superseded', { exact: true })).toBeVisible();

    // Approve removes the row and focus moves to the neighbouring request's Approve.
    const approve = section.getByRole('button', {
      name: 'Approve identity request for urls4irl',
      exact: true,
    });
    await expectCompactButton(approve);
    await approve.click();
    await expect(
      section.getByText('Approved urls4irl for 4IRL/urls4irl. Its next deploy receives a key.'),
    ).toBeVisible();
    await expect(
      section.getByRole('button', { name: 'Approve identity request for chores4irl', exact: true }),
    ).toBeFocused();
    await expect(
      section.getByRole('button', { name: 'Unbind urls4irl', exact: true }),
    ).toBeVisible();
    await expect(section.getByText('1 request awaiting approval')).toBeVisible();

    // Reject needs a confirm; the row's Actions become the Rejected pill and focus goes to the heading.
    await section
      .getByRole('button', { name: 'Reject identity request for chores4irl', exact: true })
      .click();
    await expect(
      page
        .getByRole('dialog', { name: 'Reject identity request?' })
        .getByText('The deploy keeps failing until a new request is approved.'),
    ).toBeVisible();
    await page
      .getByRole('button', { name: 'Confirm reject identity request for chores4irl', exact: true })
      .click();
    await expect(section.getByRole('heading', { name: 'Requests' })).toBeFocused();
    await expect(section.locator('tr[data-request-id="2"]').getByRole('button')).toHaveCount(0);

    // Revoke needs a confirm; the key's button becomes a pill and focus goes to that app's Unbind.
    await section
      .getByRole('button', { name: 'Revoke key dak_7Q2m for tasktracker', exact: true })
      .click();
    await page
      .getByRole('button', { name: 'Confirm revoke key dak_7Q2m for tasktracker', exact: true })
      .click();
    await expect(
      section.getByRole('button', { name: 'Unbind tasktracker', exact: true }),
    ).toBeFocused();
    await expect(
      section.getByRole('button', { name: 'Revoke key dak_7Q2m for tasktracker', exact: true }),
    ).toHaveCount(0);

    // Unbind removes the row; focus goes to the neighbouring binding's first control.
    await section.getByRole('button', { name: 'Unbind tasktracker', exact: true }).click();
    await page.getByRole('button', { name: 'Confirm unbind tasktracker', exact: true }).click();
    await expect(section.getByText('Unbound tasktracker. Its keys are revoked.')).toBeVisible();
    await expect(
      section.getByRole('button', { name: 'Unbind urls4irl', exact: true }),
    ).toBeFocused();

    // Only a key's hint was ever on the page.
    await expect(page.locator('body')).not.toContainText(/dak_[A-Za-z0-9_-]{9,}/);
    expect(mock.mutations.map((request) => `${request.method} ${request.pathname}`)).toEqual([
      'POST /delivery/v1/admin/app-identity/requests/1/approve',
      'POST /delivery/v1/admin/app-identity/requests/2/reject',
      'POST /delivery/v1/admin/app-identity/keys/11/revoke',
      'DELETE /delivery/v1/admin/app-identity/bindings/tasktracker',
    ]);
    expect(mock.unmocked).toEqual([]);
  });

  test('app identities: an approve that answers 409 shows the server error and keeps focus on the row', async ({
    page,
  }) => {
    const mock = await mockDelivery(page, {
      identityRequests: [identityRequestWire({ id: 1, appId: 'urls4irl' })],
      approveError: { status: 409, message: 'request is not pending' },
    });

    await page.goto('/#apps');
    const section = page.getByRole('region', { name: 'App identities' });
    const approve = section.getByRole('button', {
      name: 'Approve identity request for urls4irl',
      exact: true,
    });
    await approve.click();

    const row = section.locator('tr[data-request-id="1"]');
    await expect(row.getByRole('alert')).toHaveText('Could not approve: request is not pending');
    await expect(approve).toBeFocused();
    await expect(approve).not.toHaveAttribute('aria-disabled', 'true');
    expect(mock.mutations).toHaveLength(1);
    expect(mock.unmocked).toEqual([]);
  });

  test('app identities: an approve refused for overlapping an approved app id shows the reason and keeps the request', async ({
    page,
  }) => {
    const mock = await mockDelivery(page, {
      identityRequests: [identityRequestWire({ id: 1, appId: 'urls4irl_beta' })],
      approveError: { status: 409, message: 'app id overlaps an approved app id' },
    });

    await page.goto('/#apps');
    const section = page.getByRole('region', { name: 'App identities' });
    const approve = section.getByRole('button', {
      name: 'Approve identity request for urls4irl_beta',
      exact: true,
    });
    await approve.click();

    const row = section.locator('tr[data-request-id="1"]');
    await expect(row.getByRole('alert')).toHaveText(
      'Could not approve: app id overlaps an approved app id',
    );
    await expect(approve).toBeFocused();
    await expect(approve).not.toHaveAttribute('aria-disabled', 'true');
    expect(mock.mutations).toHaveLength(1);
    expect(mock.unmocked).toEqual([]);
  });

  test('personal destinations: disable, enable and delete a row, with focus and announcements', async ({
    page,
  }) => {
    const mock = await mockDelivery(page, {
      personalDestinations: [
        personalDestinationWire({ id: 1, label: 'Alpha' }),
        personalDestinationWire({ id: 2, label: 'Beta' }),
      ],
    });
    await page.goto('/#people');
    const section = page.getByRole('region', { name: 'Personal destinations' });
    await expect(section.getByText('2 personal destinations, 0 disabled')).toBeVisible();

    await section
      .getByRole('button', {
        name: 'Disable personal destination Alpha #1 of 76gzqgp4byjl6dje',
        exact: true,
      })
      .click();
    await page
      .getByRole('button', {
        name: 'Confirm disable personal destination Alpha #1 of 76gzqgp4byjl6dje',
        exact: true,
      })
      .click();
    const enable = section.getByRole('button', {
      name: 'Enable personal destination Alpha #1 of 76gzqgp4byjl6dje',
      exact: true,
    });
    await expect(enable).toBeFocused();
    await expect(section.getByText('2 personal destinations, 1 disabled')).toBeVisible();

    await enable.click();
    await expect(
      section.getByRole('button', {
        name: 'Disable personal destination Alpha #1 of 76gzqgp4byjl6dje',
        exact: true,
      }),
    ).toBeFocused();

    await section
      .getByRole('button', {
        name: 'Delete personal destination Alpha #1 of 76gzqgp4byjl6dje',
        exact: true,
      })
      .click();
    await page
      .getByRole('button', {
        name: 'Confirm delete personal destination Alpha #1 of 76gzqgp4byjl6dje',
        exact: true,
      })
      .click();
    await expect(section.getByText('Alpha', { exact: true })).toHaveCount(0);
    await expect(
      section.getByRole('button', {
        name: 'Disable personal destination Beta #2 of 76gzqgp4byjl6dje',
        exact: true,
      }),
    ).toBeFocused();

    expect(mock.mutations.map((entry) => `${entry.method} ${entry.pathname}`)).toEqual([
      'PATCH /delivery/v1/admin/personal-destinations/1',
      'PATCH /delivery/v1/admin/personal-destinations/1',
      'DELETE /delivery/v1/admin/personal-destinations/1',
    ]);
    expect(mock.unmocked).toEqual([]);
  });

  test('app identities: a failed load shows an error and Retry recovers', async ({ page }) => {
    const mock = await mockDelivery(page, {
      identityRequests: [identityRequestWire({ id: 1, appId: 'urls4irl' })],
    });
    let failures = 1;
    await page.route('**/delivery/v1/admin/app-identity/requests', async (route) => {
      if (failures > 0) {
        failures -= 1;
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'delivery-api unavailable' }),
        });
        return;
      }
      await route.fallback();
    });

    await page.goto('/#apps');
    const section = page.getByRole('region', { name: 'App identities' });
    await expect(section.getByRole('alert')).toContainText(
      'Could not load app identities (delivery-api unavailable).',
    );
    await section.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect(
      section.getByRole('button', { name: 'Approve identity request for urls4irl', exact: true }),
    ).toBeVisible();
    expect(mock.unmocked).toEqual([]);
  });

  test('app identities at 390px: every action is in a row menu, the rows keep their colours and nothing wraps or widens', async ({
    page,
  }) => {
    const mock = await mockDelivery(page, {
      identityRequests: [
        identityRequestWire({ id: 1, appId: 'urls4irl' }),
        identityRequestWire({ id: 2, appId: 'oldapp', status: 'rejected' }),
        identityRequestWire({ id: 3, appId: 'mystery', status: 'weird' }),
      ],
      identityBindings: [
        identityBindingWire({
          appId: 'tasktracker',
          keys: [
            identityKeyWire({ id: 11, appId: 'tasktracker', hint: 'dak_7Q2m' }),
            identityKeyWire({ id: 13, appId: 'tasktracker', hint: 'dak_a1Zx', state: 'revoked' }),
          ],
        }),
      ],
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/#apps');
    const section = page.getByRole('region', { name: 'App identities' });
    const wrappers = section.locator('.app-identities__scroll');
    await expect(wrappers).toHaveCount(2);
    await expectNoPageOverflow(page);

    // Nothing wraps (the unrecognised-status note included), and each wrapper, not the page,
    // is what scrolls sideways.
    for (let index = 0; index < 2; index += 1) {
      expect(await maxRenderedLines({ root: wrappers.nth(index) })).toBe(1);
      const sizes = await wrappers.nth(index).evaluate((element) => ({
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
      }));
      expect(sizes.scrollWidth).toBeGreaterThan(sizes.clientWidth);
    }
    // The unrecognised status explains itself under its pill (its Actions cell is empty), the
    // rejected row has no kebab, and no inline Approve / Reject / Revoke / Unbind button exists.
    await expect(section.locator('tr[data-request-id="3"]')).toContainText(
      'does not recognise the status',
    );
    await expect(section.locator('tr[data-request-id="2"] button')).toHaveCount(0);
    await expect(section.locator('tr[data-request-id="3"] button')).toHaveCount(0);
    // The rejected row's pill (its status; there is no Actions pill any more) is visible and
    // unclipped without scrolling the wrapper sideways.
    const rejectedPill = section
      .locator('tr[data-request-id="2"]')
      .getByText('Rejected', { exact: true });
    await expect(rejectedPill).toBeVisible();
    const pillBox = await rejectedPill.boundingBox();
    const requestsBox = await wrappers.nth(0).boundingBox();
    if (pillBox === null || requestsBox === null) {
      throw new Error('pill or wrapper has no bounding box');
    }
    expect(pillBox.x).toBeGreaterThanOrEqual(requestsBox.x);
    expect(pillBox.x + pillBox.width).toBeLessThanOrEqual(requestsBox.x + requestsBox.width);
    await expect(
      section.getByRole('button', { name: /^(Approve|Reject|Revoke|Unbind) /, exact: false }),
    ).toHaveCount(0);

    // The key rows read in full beside their app: pill, hint and last use, one line each.
    await expect(section.getByText('dak_7Q2m…')).toBeVisible();

    // Approve, Reject, Revoke and Unbind are items of the row menus.
    let menu = await openRowMenu({ page, row: 'urls4irl' });
    for (const name of [
      'Approve identity request for urls4irl',
      'Reject identity request for urls4irl',
    ]) {
      await expectTouchTarget(menu.getByRole('menuitem', { name, exact: true }));
    }
    await page.keyboard.press('Escape');
    menu = await openRowMenu({ page, row: 'tasktracker' });
    // The revoked key is hidden behind the Show item and has no Revoke item.
    await expect(menu.getByRole('menuitem')).toHaveCount(3);
    for (const name of [
      'Show retired keys (1) for tasktracker',
      'Revoke key dak_7Q2m for tasktracker',
      'Unbind tasktracker',
    ]) {
      await expectTouchTarget(menu.getByRole('menuitem', { name, exact: true }));
    }
    await page.keyboard.press('Escape');

    // The pending row is one accent colour across every cell, the pinned kebab included (it
    // is opaque, so scrolled cells never show through it); other rows are the page background.
    const background = (locator: Locator) =>
      locator.evaluate((element) => {
        const style = getComputedStyle(element);
        return { background: style.backgroundColor, position: style.position };
      });
    const pendingRow = section.locator('tr[data-request-id="1"]');
    expect(await background(pendingRow.locator('td').first())).toEqual({
      background: 'rgb(42, 35, 32)',
      position: 'static',
    });
    expect(await background(pendingRow.locator('td.admin-table__kebab'))).toEqual({
      background: 'rgb(42, 35, 32)',
      position: 'sticky',
    });
    expect(await background(section.locator('tr[data-request-id="2"] td').first())).toEqual({
      background: 'rgb(26, 26, 26)',
      position: 'static',
    });

    // A Reject confirm is a step inside the menu: it adds nothing to the table.
    const widthBefore = await wrappers.nth(0).evaluate((element) => element.scrollWidth);
    menu = await openRowMenu({ page, row: 'urls4irl' });
    await menu.getByRole('menuitem', { name: 'Reject identity request for urls4irl' }).click();
    const confirm = page.getByRole('dialog', { name: 'Reject identity request?', exact: true });
    await expect(confirm).toContainText(
      'The deploy keeps failing until a new request is approved.',
    );
    await expectFullScreenConfirm({
      page,
      dialog: confirm,
      buttons: [
        'Confirm reject identity request for urls4irl',
        'Cancel reject identity request for urls4irl',
      ],
    });
    await page
      .getByRole('button', { name: 'Cancel reject identity request for urls4irl', exact: true })
      .click();
    await expect(confirm).toBeHidden();
    expect(await wrappers.nth(0).evaluate((element) => element.scrollWidth)).toBe(widthBefore);
    expect(await maxRenderedLines({ root: wrappers.nth(0) })).toBe(1);
    await expectNoPageOverflow(page);
    expect(mock.mutations).toEqual([]);
    expect(mock.unmocked).toEqual([]);
  });

  test('app identities at 390px: approve, reject, revoke and unbind from the menus move focus as designed', async ({
    page,
  }) => {
    const mock = await mockDelivery(page, {
      identityRequests: [
        identityRequestWire({ id: 1, appId: 'urls4irl' }),
        identityRequestWire({ id: 2, appId: 'chores4irl' }),
      ],
      identityBindings: [
        identityBindingWire({
          appId: 'tasktracker',
          keys: [identityKeyWire({ id: 11, appId: 'tasktracker', hint: 'dak_7Q2m' })],
        }),
      ],
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/#apps');
    const section = page.getByRole('region', { name: 'App identities' });

    // Approve removes the row; focus moves to the neighbouring request's kebab.
    let menu = await openRowMenu({ page, row: 'urls4irl' });
    await menu.getByRole('menuitem', { name: 'Approve identity request for urls4irl' }).click();
    await expect(
      section.getByText('Approved urls4irl for 4IRL/urls4irl. Its next deploy receives a key.'),
    ).toBeVisible();
    await expect(rowKebab({ page, row: 'chores4irl' })).toBeFocused();
    await expect(rowKebab({ page, row: 'urls4irl' })).toBeVisible();

    // Reject needs a confirm in the menu; the row loses its kebab and focus goes to the heading.
    menu = await openRowMenu({ page, row: 'chores4irl' });
    await menu.getByRole('menuitem', { name: 'Reject identity request for chores4irl' }).click();
    await page
      .getByRole('button', { name: 'Confirm reject identity request for chores4irl', exact: true })
      .click();
    await expect(section.getByRole('heading', { name: 'Requests' })).toBeFocused();
    await expect(section.locator('tr[data-request-id="2"] button')).toHaveCount(0);

    // Revoke needs a confirm in the menu; focus returns to that app's kebab (it holds Unbind).
    menu = await openRowMenu({ page, row: 'tasktracker' });
    await menu.getByRole('menuitem', { name: 'Revoke key dak_7Q2m for tasktracker' }).click();
    await page
      .getByRole('button', { name: 'Confirm revoke key dak_7Q2m for tasktracker', exact: true })
      .click();
    await expect(rowKebab({ page, row: 'tasktracker' })).toBeFocused();
    menu = await openRowMenu({ page, row: 'tasktracker' });
    // The revoked key is now retired: the menu offers Show retired keys and Unbind.
    await expect(menu.getByRole('menuitem')).toHaveCount(2);

    // Unbind removes the row; focus goes to the neighbouring binding's kebab.
    await menu.getByRole('menuitem', { name: 'Unbind tasktracker' }).click();
    await page.getByRole('button', { name: 'Confirm unbind tasktracker', exact: true }).click();
    await expect(section.getByText('Unbound tasktracker. Its keys are revoked.')).toBeVisible();
    await expect(rowKebab({ page, row: 'urls4irl' })).toBeFocused();

    await expect(page.locator('body')).not.toContainText(/dak_[A-Za-z0-9_-]{9,}/);
    expect(mock.mutations.map((request) => `${request.method} ${request.pathname}`)).toEqual([
      'POST /delivery/v1/admin/app-identity/requests/1/approve',
      'POST /delivery/v1/admin/app-identity/requests/2/reject',
      'POST /delivery/v1/admin/app-identity/keys/11/revoke',
      'DELETE /delivery/v1/admin/app-identity/bindings/tasktracker',
    ]);
    expect(mock.unmocked).toEqual([]);
  });

  const hostedRegistrar = { id: 1, prefix: 'hosted_' };

  test('app identities: a registrar request is approved with a prefix and the registrar is listed', async ({
    page,
  }) => {
    const mock = await mockDelivery(page, {
      identityRequests: [
        identityRequestWire({
          id: 7,
          appId: null,
          kind: 'registrar',
          repository: '4IRL/hosting',
        }),
      ],
    });
    await page.goto('/#apps');
    const section = page.getByRole('region', { name: 'App identities' });
    await section
      .getByRole('button', { name: 'Approve registrar request from 4IRL/hosting', exact: true })
      .click();
    const dialog = page.getByRole('dialog', { name: 'Approve registrar?' });
    const prefix = dialog.getByLabel('Reserved prefix');
    await expect(prefix).toBeFocused();
    await prefix.fill('hosted_');
    await dialog.getByRole('button', { name: 'Approve registrar', exact: true }).click();

    await expect(section.getByText('Approved registrar hosted_ for 4IRL/hosting')).toBeVisible();
    await expect(dialog).toHaveCount(0);
    await expect(
      section.getByRole('button', { name: 'Delete registrar hosted_', exact: true }),
    ).toBeFocused();
    expect(mock.mutations.map((request) => `${request.method} ${request.pathname}`)).toEqual([
      'POST /delivery/v1/admin/app-identity/requests/7/approve-registrar',
    ]);
    expect(mock.mutations[0].body).toEqual({ prefix: 'hosted_' });
    expect(mock.unmocked).toEqual([]);
  });

  test('app identities: a prefix-class 409 stays in the dialog under the field', async ({
    page,
  }) => {
    const mock = await mockDelivery(page, {
      identityRequests: [
        identityRequestWire({ id: 7, appId: null, kind: 'registrar', repository: '4IRL/hosting' }),
      ],
      approveRegistrarError: { status: 409, message: 'prefix already used' },
    });
    await page.goto('/#apps');
    const section = page.getByRole('region', { name: 'App identities' });
    await section
      .getByRole('button', { name: 'Approve registrar request from 4IRL/hosting', exact: true })
      .click();
    const dialog = page.getByRole('dialog', { name: 'Approve registrar?' });
    await dialog.getByLabel('Reserved prefix').fill('hosted_');
    await dialog.getByRole('button', { name: 'Approve registrar', exact: true }).click();

    await expect(dialog.getByText('prefix already used')).toBeVisible();
    await expect(dialog.getByLabel('Reserved prefix')).toBeFocused();
    await expect(section.locator('tr[data-request-id="7"]')).toBeVisible();
    expect(mock.unmocked).toEqual([]);
  });

  test('app identities: a request-class 409 closes the dialog and announces the reason', async ({
    page,
  }) => {
    const mock = await mockDelivery(page, {
      identityRequests: [
        identityRequestWire({ id: 7, appId: null, kind: 'registrar', repository: '4IRL/hosting' }),
      ],
      approveRegistrarError: { status: 409, message: 'request is not pending' },
    });
    await page.goto('/#apps');
    const section = page.getByRole('region', { name: 'App identities' });
    await section
      .getByRole('button', { name: 'Approve registrar request from 4IRL/hosting', exact: true })
      .click();
    const dialog = page.getByRole('dialog', { name: 'Approve registrar?' });
    await dialog.getByLabel('Reserved prefix').fill('hosted_');
    await dialog.getByRole('button', { name: 'Approve registrar', exact: true }).click();

    await expect(dialog).toHaveCount(0);
    await expect(
      section.getByText('Could not approve registrar: request is not pending'),
    ).toBeVisible();
    await expect(section.getByRole('heading', { name: 'Requests' })).toBeFocused();
    expect(mock.unmocked).toEqual([]);
  });

  test('app identities: deleting a registrar unbinds its apps and reports the count', async ({
    page,
  }) => {
    const mock = await mockDelivery(page, {
      identityRegistrars: [identityRegistrarWire({ id: 1, appCount: 2 })],
      identityBindings: [
        identityBindingWire({
          appId: 'hosted_a',
          registrar: hostedRegistrar,
          acknowledgedAt: TIMESTAMP,
        }),
        identityBindingWire({
          appId: 'hosted_b',
          registrar: hostedRegistrar,
          acknowledgedAt: TIMESTAMP,
        }),
      ],
    });
    await page.goto('/#apps');
    const section = page.getByRole('region', { name: 'App identities' });
    await expect(section.locator('tr[data-registrar-id="1"]')).toContainText('of 50');
    await section.getByRole('button', { name: 'Delete registrar hosted_', exact: true }).click();
    await expect(
      page.getByRole('dialog', { name: 'Delete registrar?' }).getByText(/2 apps/),
    ).toBeVisible();
    await page
      .getByRole('button', { name: 'Confirm delete registrar hosted_', exact: true })
      .click();

    await expect(section.getByText('Deleted registrar hosted_; unbound 2 apps')).toBeVisible();
    await expect(section.locator('tr[data-app-id]')).toHaveCount(0);
    expect(mock.mutations.map((request) => `${request.method} ${request.pathname}`)).toEqual([
      'DELETE /delivery/v1/admin/app-identity/registrars/1',
    ]);
    expect(mock.unmocked).toEqual([]);
  });

  test('app identities: Mark seen, Mark all seen (only with 2+ New) and the summary', async ({
    page,
  }) => {
    const mock = await mockDelivery(page, {
      identityRegistrars: [identityRegistrarWire({ id: 1, appCount: 4 })],
      identityBindings: [
        identityBindingWire({
          appId: 'hosted_a',
          registrar: hostedRegistrar,
          acknowledgedAt: null,
        }),
        identityBindingWire({
          appId: 'hosted_b',
          registrar: hostedRegistrar,
          acknowledgedAt: null,
        }),
        identityBindingWire({
          appId: 'hosted_c',
          registrar: hostedRegistrar,
          acknowledgedAt: null,
        }),
        identityBindingWire({
          appId: 'hosted_d',
          registrar: hostedRegistrar,
          acknowledgedAt: TIMESTAMP,
        }),
        identityBindingWire({ appId: 'plain' }),
      ],
    });
    await page.goto('/#apps');
    const section = page.getByRole('region', { name: 'App identities' });
    const summary = section.locator('.app-identities__summary');
    const markAll = section.getByRole('button', { name: 'Mark all new apps seen', exact: true });
    await expect(summary).toHaveText('3 new apps');
    await expect(markAll).toBeVisible();
    await expect(section.locator('tr[data-app-id="hosted_a"]')).toContainText('New');
    await expect(section.locator('tr[data-app-id="hosted_d"]')).not.toContainText('New');
    await expect(section.locator('tr[data-app-id="plain"]')).not.toContainText('via ');

    await section.getByRole('button', { name: 'Mark hosted_a seen', exact: true }).click();
    await expect(section.getByText('Marked hosted_a seen')).toBeVisible();
    await expect(
      section.getByRole('button', { name: 'Unbind hosted_a', exact: true }),
    ).toBeFocused();
    await expect(summary).toHaveText('2 new apps');
    await expect(markAll).toBeVisible();

    await markAll.click();
    await expect(section.getByText('Marked 2 apps seen')).toBeVisible();
    await expect(section.getByRole('heading', { name: 'Approved apps' })).toBeFocused();
    await expect(summary).toHaveText('');
    await expect(markAll).toHaveCount(0);
    await expect(section.locator('.app-identities__row--new')).toHaveCount(0);

    expect(mock.mutations.map((request) => `${request.method} ${request.pathname}`)).toEqual([
      'POST /delivery/v1/admin/app-identity/bindings/hosted_a/acknowledge',
      'POST /delivery/v1/admin/app-identity/bindings/acknowledge-all',
    ]);
    expect(mock.mutations[1].body).toEqual({ app_ids: ['hosted_b', 'hosted_c'] });
    expect(mock.unmocked).toEqual([]);
  });

  test('app identities: a single New row has no Mark all seen button', async ({ page }) => {
    const mock = await mockDelivery(page, {
      identityRegistrars: [identityRegistrarWire({ id: 1, appCount: 1 })],
      identityBindings: [
        identityBindingWire({
          appId: 'hosted_a',
          registrar: hostedRegistrar,
          acknowledgedAt: null,
        }),
      ],
    });
    await page.goto('/#apps');
    const section = page.getByRole('region', { name: 'App identities' });
    await expect(section.locator('.app-identities__summary')).toHaveText('1 new app');
    await expect(section.getByRole('button', { name: 'Mark all new apps seen' })).toHaveCount(0);
    expect(mock.unmocked).toEqual([]);
  });

  test('app identities: a Mark seen 404 is a neutral result, not a row error', async ({ page }) => {
    const mock = await mockDelivery(page, {
      identityRegistrars: [identityRegistrarWire({ id: 1, appCount: 1 })],
      identityBindings: [
        identityBindingWire({
          appId: 'hosted_a',
          registrar: hostedRegistrar,
          acknowledgedAt: null,
        }),
      ],
      acknowledgeError: { status: 404, message: 'binding does not exist' },
    });
    await page.goto('/#apps');
    const section = page.getByRole('region', { name: 'App identities' });
    await section.getByRole('button', { name: 'Mark hosted_a seen', exact: true }).click();

    await expect(section.getByText('hosted_a is no longer bound')).toBeVisible();
    await expect(section.locator('tr[data-app-id="hosted_a"]')).toHaveCount(0);
    await expect(section.getByRole('alert')).toHaveCount(0);
    expect(mock.unmocked).toEqual([]);
  });

  test('app identities: a failed Mark all seen shows inline above the table and keeps focus', async ({
    page,
  }) => {
    const mock = await mockDelivery(page, {
      identityRegistrars: [identityRegistrarWire({ id: 1, appCount: 2 })],
      identityBindings: [
        identityBindingWire({
          appId: 'hosted_a',
          registrar: hostedRegistrar,
          acknowledgedAt: null,
        }),
        identityBindingWire({
          appId: 'hosted_b',
          registrar: hostedRegistrar,
          acknowledgedAt: null,
        }),
      ],
      acknowledgeAllError: { status: 500, message: 'internal error' },
    });
    await page.goto('/#apps');
    const section = page.getByRole('region', { name: 'App identities' });
    const markAll = section.getByRole('button', { name: 'Mark all new apps seen', exact: true });
    await markAll.click();

    await expect(section.getByText('Could not mark apps seen: internal error')).toBeVisible();
    await expect(markAll).toBeFocused();
    await expect(section.locator('tr[data-app-id="hosted_a"]')).toContainText('New');
    await expect(section.getByRole('table', { name: 'Approved apps' })).toBeVisible();
    expect(mock.unmocked).toEqual([]);
  });

  test('app identities at 390px: Mark seen lives in the kebab and focus returns to it', async ({
    page,
  }) => {
    const mock = await mockDelivery(page, {
      identityRegistrars: [identityRegistrarWire({ id: 1, appCount: 2 })],
      identityBindings: [
        identityBindingWire({
          appId: 'hosted_a',
          registrar: hostedRegistrar,
          acknowledgedAt: null,
        }),
        identityBindingWire({
          appId: 'hosted_b',
          registrar: hostedRegistrar,
          acknowledgedAt: null,
        }),
      ],
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/#apps');
    const section = page.getByRole('region', { name: 'App identities' });

    const menu = await openRowMenu({ page, row: 'hosted_a' });
    await expect(menu.getByRole('menuitem', { name: 'Mark hosted_a seen' })).toBeVisible();
    await menu.getByRole('menuitem', { name: 'Mark hosted_a seen' }).click();
    await expect(section.getByText('Marked hosted_a seen')).toBeVisible();
    await expect(rowKebab({ page, row: 'hosted_a' })).toBeFocused();
    const reopened = await openRowMenu({ page, row: 'hosted_a' });
    await expect(reopened.getByRole('menuitem', { name: 'Mark hosted_a seen' })).toHaveCount(0);
    expect(mock.unmocked).toEqual([]);
  });

  test('app identities: a long revoke error reads in the menu, flags the kebab and never widens the table at 390px', async ({
    page,
  }) => {
    const longMessage = 'revoke-unavailable-'.repeat(12);
    const mock = await mockDelivery(page, {
      identityBindings: [
        identityBindingWire({
          appId: 'tasktracker',
          keys: [identityKeyWire({ id: 11, appId: 'tasktracker', hint: 'dak_7Q2m' })],
        }),
      ],
      revokeError: { status: 503, message: longMessage },
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/#apps');
    const section = page.getByRole('region', { name: 'App identities' });
    const wrapper = section.locator('.app-identities__scroll');
    const widthBefore = await wrapper.evaluate((element) => element.scrollWidth);
    // The key row has no Revoke button of its own at this width.
    await expect(
      section.getByRole('button', { name: 'Revoke key dak_7Q2m for tasktracker', exact: true }),
    ).toHaveCount(0);

    const menu = await openRowMenu({ page, row: 'tasktracker' });
    await menu.getByRole('menuitem', { name: 'Revoke key dak_7Q2m for tasktracker' }).click();
    await page
      .getByRole('button', { name: 'Confirm revoke key dak_7Q2m for tasktracker', exact: true })
      .click();

    // Announced (visually hidden alert), flagged on the kebab, focus stays on the kebab ...
    const alert = page.getByRole('alert');
    await expect(alert).toContainText('Could not revoke: revoke-unavailable-');
    const kebab = rowKebab({ page, row: 'tasktracker' });
    await expect(kebab).toHaveAttribute('data-has-error', 'true');
    await expect(kebab).toBeFocused();
    // ... and nothing about the table grew: the error is not in the row.
    expect(await wrapper.evaluate((element) => element.scrollWidth)).toBe(widthBefore);
    expect(await maxRenderedLines({ root: wrapper, skip: '.row-menu__sr' })).toBe(1);
    await expectNoPageOverflow(page);

    // The text is in the menu, which wraps it inside the viewport.
    const errorMenu = await openRowMenu({ page, row: 'tasktracker' });
    await expect(errorMenu).toContainText('Could not revoke: revoke-unavailable-');
    await expectInViewport({ page, locator: errorMenu });
    await expectFullyPainted(errorMenu);
    expect(mock.unmocked).toEqual([]);
  });

  test('pending sends: a failed cancel shows its error in the row', async ({ page }) => {
    const mock = await mockDelivery(page, {
      scheduled: [scheduledWire({ id: 'msg-1', key: 'digest-1' })],
      cancelError: { status: 503, message: 'delivery-service-unavailable-'.repeat(12) },
    });

    await page.goto('/#activity');
    const pending = page.getByRole('region', { name: 'Pending sends' });
    await pending.getByRole('button', { name: 'Cancel send digest-1', exact: true }).click();
    await page.getByRole('button', { name: 'Confirm cancel send digest-1', exact: true }).click();

    const rowError = pending.getByRole('alert');
    await expect(rowError).toContainText('Could not cancel: delivery-service-unavailable-');
    expect(mock.unmocked).toEqual([]);
  });

  test('pending sends: the page is wide and no cell wraps at 1280px', async ({ page }) => {
    const mock = await mockDelivery(page, {
      scheduled: [
        scheduledWire({ id: 'msg-1', key: 'digest-weekly-2099-01-01' }),
        scheduledWire({ id: 'msg-2', key: 'digest-weekly-2099-02-01' }),
      ],
    });

    await page.setViewportSize({ width: 1280, height: 900 });
    // `.pending-sends__scroll` only mounts once the initial fetch resolves and
    // `loading` flips false (see PendingSends.tsx); register the wait before
    // navigating (which triggers the fetch) so a slow response under host
    // contention is awaited deterministically instead of padding the
    // visibility timeout.
    const scheduledMessagesLoaded = page.waitForResponse(
      (response) =>
        response.url().includes('/delivery/v1/admin/scheduled-messages') &&
        response.request().method() === 'GET',
    );
    await page.goto('/#activity');
    await scheduledMessagesLoaded;
    const pending = page.getByRole('region', { name: 'Pending sends' });
    const wrapper = pending.locator('.pending-sends__scroll');
    await expect(wrapper).toBeVisible();

    // Wider than the old 60rem (960px) content column.
    expect((await pending.boundingBox())?.width ?? 0).toBeGreaterThan(1100);
    const wrapperBox = await wrapper.evaluate((element) => ({
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
    }));
    expect(wrapperBox.scrollWidth).toBeLessThanOrEqual(wrapperBox.clientWidth);
    expect(await maxRenderedLines({ root: pending.locator('table') })).toBe(1);

    // Each row is as tall as its two-line cells (name plus sub-line), not taller.
    const rowHeights = await pending
      .locator('tbody tr')
      .evaluateAll((rows) => rows.map((row) => row.getBoundingClientRect().height));
    for (const height of rowHeights) {
      expect(height).toBeLessThan(90);
    }
    expect(mock.unmocked).toEqual([]);
  });

  test('pending sends: the State pill is vertically centred in its multi-line row', async ({
    page,
  }) => {
    const mock = await mockDelivery(page, {
      scheduled: [scheduledWire({ id: 'msg-1', key: 'digest-weekly-2099-01-01' })],
    });

    await page.setViewportSize({ width: 1280, height: 900 });
    // Same fetch-dependent mount as the "page is wide" test above: wait for
    // the scheduled-messages response before asserting, rather than relying
    // on the default visibility timeout to also cover the fetch.
    const scheduledMessagesLoaded = page.waitForResponse(
      (response) =>
        response.url().includes('/delivery/v1/admin/scheduled-messages') &&
        response.request().method() === 'GET',
    );
    await page.goto('/#activity');
    await scheduledMessagesLoaded;
    const pending = page.getByRole('region', { name: 'Pending sends' });
    const row = pending.locator('tbody tr').first();
    await expectCenteredInRow({ badge: row.locator('.pending-sends__pill'), row });
    expect(mock.unmocked).toEqual([]);
  });

  test('delivery log: the status pill is vertically centred in its multi-line row', async ({
    page,
  }) => {
    const mock = await mockDelivery(page, {
      deliveries: { delivered: [deliveryWire({ id: 8, state: 'delivered' })] },
    });

    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/#activity');
    const log = page.getByRole('region', { name: 'Delivery log' });
    await log.getByRole('button', { name: 'Delivered', exact: true }).click();
    const row = log.locator('.delivery-log__table > tbody > tr').first();
    await expectCenteredInRow({ badge: row.locator('.delivery-log__pill'), row });
    expect(mock.unmocked).toEqual([]);
  });

  test('destinations and routes: the status pills are vertically centred in their rows', async ({
    page,
  }) => {
    const mock = await mockDelivery(page, {
      destinations: [
        destinationWire({
          name: 'hook1',
          type: 'webhook',
          secrets: { url: 'https://hooks.example.com/****', signing_secret: '****' },
        }),
      ],
      routes: [routeWire({ id: 1 })],
    });

    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/#routing');
    const destinationRow = page.locator('.destinations__table tbody tr').first();
    // The status cell stacks the pill over the last-changed line, so the whole stack (pill plus
    // its history lines) is what sits at the row's vertical middle.
    // Derive the Status column from the header row so adding a column never shifts it.
    await expect(destinationRow).toBeVisible();
    await expect(page.getByRole('heading', { name: 'All destinations' })).toBeVisible();
    const headers = await page.locator('.destinations__table thead th').allTextContents();
    const statusIndex = headers.findIndex((header) => header.trim() === 'Status');
    expect(statusIndex).toBeGreaterThan(-1);
    const statusCell = destinationRow.locator('td').nth(statusIndex);
    await expect(statusCell.locator('.destinations__pill')).toBeVisible();
    const stack = await statusCell.evaluate((cell) => {
      const parts = [...cell.querySelectorAll('.destinations__pill, .destinations__sub')];
      const rects = parts.map((part) => part.getBoundingClientRect());
      const top = Math.min(...rects.map((rect) => rect.top));
      const bottom = Math.max(...rects.map((rect) => rect.bottom));
      const row = cell.closest('tr')?.getBoundingClientRect();
      return { top, bottom, rowTop: row?.top ?? 0, rowBottom: row?.bottom ?? 0 };
    });
    expect(stack.rowBottom - stack.rowTop).toBeGreaterThan(stack.bottom - stack.top + 8);
    expect(
      Math.abs((stack.top + stack.bottom) / 2 - (stack.rowTop + stack.rowBottom) / 2),
    ).toBeLessThanOrEqual(2);
    const routeRow = page.locator('.routes__table tbody tr').first();
    await expectCenteredInRow({ badge: routeRow.locator('.routes__pill'), row: routeRow });
    expect(mock.unmocked).toEqual([]);
  });

  test('owner badges: operator, app-owned and unknown rows are centred and noted', async ({
    page,
  }) => {
    const mock = await mockDelivery(page, {
      destinations: [
        destinationWire({ name: 'ops_hook', type: 'webhook' }),
        destinationWire({
          name: 'chores4irl_hook',
          type: 'webhook',
          ownerKind: 'app',
          ownerAppId: 'chores4irl',
        }),
        destinationWire({ name: 'mystery_hook', type: 'webhook', ownerKind: null }),
      ],
      routes: [
        routeWire({ id: 1, destinations: ['ops_hook'] }),
        routeWire({
          id: 2,
          appPattern: 'chores4irl',
          destinations: ['chores4irl_hook'],
          ownerKind: 'app',
          ownerAppId: 'chores4irl',
        }),
        routeWire({ id: 3, destinations: ['ops_hook'], ownerKind: 'robot' }),
      ],
      heartbeats: [
        heartbeatWire({ id: 1, name: 'nightly_backup', destinations: [] }),
        heartbeatWire({
          id: 2,
          appId: 'chores4irl',
          name: 'daily',
          destinations: [],
          ownerKind: 'app',
          ownerAppId: 'chores4irl',
        }),
        heartbeatWire({
          id: 3,
          name: 'mystery',
          destinations: [],
          ownerKind: 'app',
          ownerAppId: null,
        }),
      ],
    });

    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/#routing');

    const managed =
      "Managed by chores4irl's deploy — operator edits are reverted on its next deploy.";
    // The line under the row's buttons is the short form: no app id (the badge names it), and
    // the long text stays in the confirm notice and the row menu.
    const managedInline = 'Edits are overridden on next deploy';
    const unknownInline = 'Owner unknown — edits may be overridden';
    for (const table of ['.destinations__table', '.routes__table', '.heartbeats__table']) {
      await openTab({ page, name: tabOfTable(table) });
      const body = page.locator(`${table} tbody tr`);
      await expect(body).toHaveCount(3);
      const operator = body.nth(0);
      const app = body.nth(1);
      const unknown = body.nth(2);

      await expect(operator.locator('.owner-badge--operator')).toHaveText('Owner: Operator');
      await expect(app.locator('.owner-badge--app')).toHaveText('Owner: App · chores4irl');
      await expect(app.getByText(managed)).toHaveCount(0);
      await expect(unknown.locator('.owner-badge--unknown')).toHaveText('Owner: Unknown');
      await expect(unknown.locator('.owner-badge--operator')).toHaveCount(0);
      if (table === '.destinations__table') {
        // The destination actions live in the row menu, whose first line is the short note.
        for (const [row, name, note] of [
          [operator, 'ops_hook', null],
          [app, 'chores4irl_hook', managedInline],
          [unknown, 'mystery_hook', unknownInline],
        ] as const) {
          await expect(row.locator('.admin-table__note')).toHaveCount(0);
          const menu = await openRowMenu({ page, row: name });
          if (note === null) {
            await expect(menu.locator('.row-menu__note')).toHaveCount(0);
          } else {
            await expect(menu.locator('.row-menu__note')).toHaveText(note);
          }
          await page.keyboard.press('Escape');
          await expect(menu).toBeHidden();
        }
      } else {
        await expect(operator.locator('.admin-table__note')).toHaveCount(0);
        await expect(app.locator('.admin-table__note')).toHaveText(managedInline);
        await expect(unknown.locator('.admin-table__note')).toHaveText(unknownInline);
      }

      for (const row of [operator, app, unknown]) {
        await expectCenteredInRow({ badge: row.locator('.owner-badge'), row });
        // Roomy layout: the one badge lives in the Owner column, never also under the value.
        await expect(row.locator('.owner-badge')).toHaveCount(1);
        await expect(row.locator('.admin-table__owner-line')).toHaveCount(0);
      }
      // The Owner column header is present and the visible badge text is real text.
      await expect(
        page.locator(`${table} thead`).getByRole('columnheader', { name: 'Owner' }),
      ).toBeVisible();
    }

    // The Check column keeps the bare app id; only the Owner badge carries the prefix.
    const checkRow = page.locator('.heartbeats__table tbody tr').nth(1);
    await expect(checkRow.locator('.heartbeats__check .app-label__id')).toHaveText('chores4irl');

    // Deleting an app-owned row repeats the note on the confirm.
    await openTab({ page, name: 'Routing' });
    await page.getByRole('button', { name: 'Delete route 2', exact: true }).click();
    await expect(page.getByRole('dialog').locator('.modal__notice')).toHaveText(managed);
    await page.getByRole('button', { name: 'Cancel Delete route 2', exact: true }).click();

    // Editing opens the shared dialog and inserts no editor row into the table.
    const editMenu = await openRowMenu({ page, row: 'chores4irl_hook' });
    await editMenu.getByRole('menuitem', { name: 'Edit chores4irl_hook', exact: true }).click();
    await expect(
      page.getByRole('dialog', { name: 'Edit destination chores4irl_hook' }),
    ).toBeVisible();
    await expect(page.locator('.destinations__table tbody td[colspan]')).toHaveCount(0);
    expect(mock.unmocked).toEqual([]);
  });

  test('owner badges at 390px: the badge sits under the first cell value, in view at scroll 0, with no Owner column', async ({
    page,
  }) => {
    const mock = await mockDelivery(page, {
      destinations: [
        destinationWire({ name: 'ops_hook', type: 'webhook' }),
        destinationWire({
          name: 'chores4irl_hook',
          type: 'webhook',
          ownerKind: 'app',
          ownerAppId: 'chores4irl',
        }),
        destinationWire({ name: 'mystery_hook', type: 'webhook', ownerKind: null }),
      ],
      routes: [
        routeWire({ id: 1, destinations: ['ops_hook'] }),
        routeWire({
          id: 2,
          appPattern: 'chores4irl',
          destinations: ['chores4irl_hook'],
          ownerKind: 'app',
          ownerAppId: 'chores4irl',
        }),
        routeWire({ id: 3, destinations: ['ops_hook'], ownerKind: 'robot' }),
      ],
      heartbeats: [
        heartbeatWire({ id: 1, name: 'nightly_backup', destinations: [] }),
        heartbeatWire({
          id: 2,
          appId: 'chores4irl',
          name: 'daily',
          destinations: [],
          ownerKind: 'app',
          ownerAppId: 'chores4irl',
        }),
        heartbeatWire({
          id: 3,
          name: 'mystery',
          destinations: [],
          ownerKind: 'app',
          ownerAppId: null,
        }),
      ],
      identityBindings: [
        identityBindingWire({
          appId: 'tasktracker',
          keys: [identityKeyWire({ id: 11, appId: 'tasktracker', hint: 'dak_7Q2m' })],
        }),
      ],
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/#routing');

    const expectedBadges = [
      { kind: 'operator', text: 'Owner: Operator' },
      { kind: 'app', text: 'Owner: App · chores4irl' },
      { kind: 'unknown', text: 'Owner: Unknown' },
    ];
    // Each table's columns on the phone: the Owner column is gone (its badge moved under the
    // first cell's value), the Actions column (the kebab) stays.
    const tables = [
      { table: '.destinations__table', scroll: '.destinations__scroll', columns: 10 },
      { table: '.routes__table', scroll: '.routes__scroll', columns: 5 },
      { table: '.heartbeats__table', scroll: '.heartbeats__scroll', columns: 6 },
    ];
    for (const { table, scroll, columns } of tables) {
      await openTab({ page, name: tabOfTable(table) });
      const wrapper = page.locator(scroll);
      await expect(wrapper).toBeVisible();
      await wrapper.scrollIntoViewIfNeeded();
      await expect(page.locator(`${table} thead th`)).toHaveCount(columns);
      await expect(
        page.locator(`${table} thead`).getByRole('columnheader', { name: 'Owner' }),
      ).toHaveCount(0);
      const rows = page.locator(`${table} tbody tr`);
      await expect(rows).toHaveCount(3);
      // Exactly one badge per row, never a second copy beside the first cell.
      await expect(page.locator(`${table} tbody .owner-badge`)).toHaveCount(3);

      for (const [index, { kind, text }] of expectedBadges.entries()) {
        const row = rows.nth(index);
        await expect(row.locator('td')).toHaveCount(columns);
        const firstCell = row.locator('td').first();
        const badge = firstCell.locator(`.owner-badge--${kind}`);
        await expect(badge).toHaveText(text);
        await expect(row.locator('.owner-badge--operator')).toHaveCount(
          kind === 'operator' ? 1 : 0,
        );

        // Visible at scroll position 0: no sideways scrolling needed to see who owns the row
        // (the scroll-into-view is vertical only; it would move scrollLeft if the badge were
        // off to the side, which the assertion after it catches).
        await badge.scrollIntoViewIfNeeded();
        expect(await wrapper.evaluate((element) => element.scrollLeft)).toBe(0);
        const badgeBox = await badge.boundingBox();
        const wrapperBox = await wrapper.boundingBox();
        if (badgeBox === null || wrapperBox === null) {
          throw new Error('badge or wrapper has no bounding box');
        }
        expect(badgeBox.x).toBeGreaterThanOrEqual(wrapperBox.x);
        expect(badgeBox.x + badgeBox.width).toBeLessThanOrEqual(
          Math.min(wrapperBox.x + wrapperBox.width, 390),
        );
        expect(badgeBox.y).toBeGreaterThanOrEqual(wrapperBox.y);
        expect(badgeBox.y + badgeBox.height).toBeLessThanOrEqual(wrapperBox.y + wrapperBox.height);
        // Nothing (the pinned header, the kebab column) covers the badge's centre.
        expect(
          await badge.evaluate((element) => {
            const rect = element.getBoundingClientRect();
            const hit = document.elementFromPoint(
              rect.left + rect.width / 2,
              rect.top + rect.height / 2,
            );
            return hit !== null && element.contains(hit);
          }),
        ).toBe(true);

        // Its own line, under the value (never beside it) and never wrapping.
        const layout = await firstCell.evaluate((cell) => {
          const line = cell.querySelector('.admin-table__owner-line');
          const pill = cell.querySelector('.owner-badge');
          if (line === null || pill === null) {
            throw new Error('first cell has no owner line');
          }
          let valueBottom = 0;
          const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
          for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
            // The history lines (last changed, disabled by) follow the owner line; they are not
            // the value.
            if (
              (node.textContent ?? '').trim() === '' ||
              line.contains(node) ||
              node.parentElement?.closest('.admin-table__sub') != null
            ) {
              continue;
            }
            const range = document.createRange();
            range.selectNodeContents(node);
            valueBottom = Math.max(valueBottom, range.getBoundingClientRect().bottom);
          }
          return {
            lineDisplay: getComputedStyle(line).display,
            valueBottom,
            badgeTop: pill.getBoundingClientRect().top,
          };
        });
        expect(layout.lineDisplay).toBe('block');
        // One pill-high line: the badge never wraps.
        expect(badgeBox.height).toBeLessThan(30);
        expect(layout.valueBottom).toBeGreaterThan(0);
        expect(layout.valueBottom).toBeLessThanOrEqual(layout.badgeTop + 1);
      }
    }

    // Editing opens the shared dialog inside the viewport and leaves the narrow table's columns
    // alone (no editor row spans them any more).
    for (const { row, editName, dialogName, table, columns } of [
      {
        row: 'chores4irl_hook',
        editName: 'Edit chores4irl_hook',
        dialogName: 'Edit destination chores4irl_hook',
        table: '.destinations__table',
        columns: 10,
      },
      {
        row: 'route 2',
        editName: 'Edit route 2',
        dialogName: 'Edit route 2',
        table: '.routes__table',
        columns: 5,
      },
      {
        row: 'chores4irl/daily',
        editName: 'Edit chores4irl/daily',
        dialogName: 'Edit chores4irl/daily',
        table: '.heartbeats__table',
        columns: 6,
      },
    ]) {
      await openTab({ page, name: tabOfTable(table) });
      const menu = await openRowMenu({ page, row });
      await menu.getByRole('menuitem', { name: editName, exact: true }).click();
      const dialog = page.getByRole('dialog', { name: dialogName, exact: true });
      await expect(dialog).toBeVisible();
      await expect(page.locator(`${table} tbody td[colspan]`)).toHaveCount(0);
      await expect(page.locator(`${table} thead th`)).toHaveCount(columns);
      await expectDialogInViewport(page);
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
    }

    // App identities (no Owner column): the "approved ... UTC" sub-line under the app id is
    // reachable by scrolling and clear of the sticky kebab column once its end is scrolled
    // into view. The App name and App ID columns are split on the phone too (horizontal
    // scroll accepted), so how much of the line shows at scroll 0 depends on the font.
    await openTab({ page, name: 'Apps' });
    const bindingsWrapper = page
      .locator('.app-identities__scroll')
      .filter({ has: page.locator('tr[data-app-id="tasktracker"]') });
    await bindingsWrapper.scrollIntoViewIfNeeded();
    const approved = bindingsWrapper
      .locator('tbody .app-identities__sub')
      .filter({ hasText: /^approved .+ UTC$/ });
    await expect(approved).toHaveCount(1);
    const kebab = rowKebab({ page, row: 'tasktracker' });
    const kebabBox = await kebab.boundingBox();
    const approvedBoxAtStart = await approved.boundingBox();
    if (approvedBoxAtStart === null || kebabBox === null) {
      throw new Error('approved line or kebab has no bounding box');
    }
    // The line starts in view, to the right of the pinned name column's start edge.
    expect(approvedBoxAtStart.x).toBeGreaterThanOrEqual(0);
    // Scroll the end of the line out from under the kebab, then it clears it.
    const overshoot = approvedBoxAtStart.x + approvedBoxAtStart.width - kebabBox.x;
    await bindingsWrapper.evaluate((element, distance) => {
      // scrollLeft is whole pixels: round the fractional overshoot up, plus one for the rounding.
      element.scrollLeft += distance > 0 ? Math.ceil(distance) + 1 : 0;
    }, overshoot);
    const approvedBox = await approved.boundingBox();
    if (approvedBox === null) {
      throw new Error('approved line has no bounding box after scrolling');
    }
    expect(approvedBox.x + approvedBox.width).toBeLessThanOrEqual(kebabBox.x);
    // Nothing (the sticky kebab column included) is painted over the end of the line.
    expect(
      await approved.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        const hit = document.elementFromPoint(rect.right - 2, rect.top + rect.height / 2);
        return hit !== null && element.contains(hit);
      }),
    ).toBe(true);
    await expectNoPageOverflow(page);
    expect(mock.unmocked).toEqual([]);
  });

  /**
   * Seed for the table-layout tests: enough rows that every wrapper scrolls both ways, with
   * row 4 of each table carrying a first-column value far longer than any column cap.
   */
  function manyRowsSeed(rows: number): DeliveryMockSeed {
    const numbered = <T>(build: (index: number) => T): T[] =>
      Array.from({ length: rows }, (_, index) => build(index + 1));
    const long = ({ length, prefix }: { length: number; prefix: string }): string =>
      length === 4
        ? `${prefix}_${'very_long_identifier_'.repeat(4)}${length}`
        : `${prefix}_${length}`;
    return {
      destinations: numbered((n) =>
        destinationWire({
          name: long({ length: n, prefix: 'dest' }),
          type: 'webhook',
          secrets: { url: 'https://hooks.example.com/****', signing_secret: '****' },
          ...(n === 2 ? { ownerKind: 'app', ownerAppId: 'chores4irl' } : {}),
        }),
      ),
      routes: numbered((n) =>
        routeWire({
          id: n,
          appPattern: long({ length: n, prefix: 'app' }),
          destinations: ['dest_1', 'dest_2', 'dest_3'],
        }),
      ),
      heartbeats: numbered((n) =>
        heartbeatWire({ id: n, name: long({ length: n, prefix: 'check' }) }),
      ),
      identityRequests: numbered((n) =>
        identityRequestWire({ id: n, appId: long({ length: n, prefix: 'app' }) }),
      ),
      identityBindings: numbered((n) =>
        identityBindingWire({
          appId: long({ length: n, prefix: 'bound' }),
          keys: [
            identityKeyWire({
              id: n,
              appId: long({ length: n, prefix: 'bound' }),
              hint: `dak_${n}`,
            }),
          ],
        }),
      ),
    };
  }

  function tableWrappers(page: Page): Locator[] {
    return [
      page.locator('.destinations__scroll'),
      page.locator('.routes__scroll'),
      page.locator('.heartbeats__scroll'),
      page.locator('.app-identities__scroll').nth(0),
      page.locator('.app-identities__scroll').nth(1),
    ];
  }

  /** Destinations and routes (wrappers 0-1) are on Routing, Heartbeats (2) on its own tab, the two app-identities tables (3-4) on Apps. */
  function tabOfWrapper(index: number): TabName {
    if (index === 2) {
      return 'Heartbeats';
    }
    return index < 2 ? 'Routing' : 'Apps';
  }

  test('admin tables at 390px: titles and the kebab column stay pinned, the first column scrolls and shows every value in full', async ({
    page,
  }) => {
    const mock = await mockDelivery(page, manyRowsSeed(16));

    // Tall enough that the wrapper (75vh) is fully on screen when scrolled to.
    await page.setViewportSize({ width: 390, height: 1000 });
    await page.goto('/#routing');
    for (const [index, wrapper] of tableWrappers(page).entries()) {
      await openTab({ page, name: tabOfWrapper(index) });
      await expect(wrapper).toBeVisible();
      // Bounded height: this is what lets the titles pin to the wrapper rather than the page.
      expect(await wrapper.evaluate((element) => getComputedStyle(element).maxHeight)).not.toBe(
        'none',
      );

      // Keyboard focus never lands under the pinned titles: with the first row's kebab
      // scrolled just out of sight above the wrapper, focusing it scrolls it back by the
      // minimum, which leaves it below the titles only because of the wrapper's scroll-padding.
      const control = wrapper.locator('tbody tr button').first();
      await control.evaluate((element) => {
        const scroller = element.closest('.admin-table__scroll');
        if (!(scroller instanceof HTMLElement)) {
          throw new Error('control is not inside a table wrapper');
        }
        scroller.scrollIntoView({ block: 'start' });
        scroller.scrollTop +=
          element.getBoundingClientRect().top - scroller.getBoundingClientRect().top + 12;
      });
      await control.focus();
      const controlBox = await control.boundingBox();
      const headerBox = await wrapper.locator('thead th').first().boundingBox();
      expect(controlBox?.y ?? -1).toBeGreaterThanOrEqual(
        (headerBox?.y ?? Infinity) + (headerBox?.height ?? 0) - 1,
      );
      // The kebab is a 44px target that nothing covers while focused, and the page did not move.
      await expectTouchTarget(control);
      await expectFullyPainted(control);

      await expectCompactTable({ wrapper });
      await expectNoPageOverflow(page);
    }
    expect(mock.unmocked).toEqual([]);
  });

  test('admin tables at 390px: Tab visits exactly one stop per row, its kebab, which stays in view without Tab ever scrolling the wrapper', async ({
    page,
  }) => {
    const mock = await mockDelivery(page, manyRowsSeed(6));

    await page.setViewportSize({ width: 390, height: 1000 });
    await page.goto('/#routing');
    for (const [index, wrapper] of tableWrappers(page).entries()) {
      await openTab({ page, name: tabOfWrapper(index) });
      await expect(wrapper).toBeVisible();
      await wrapper.scrollIntoViewIfNeeded();
      const kebabs = wrapper.locator('tbody .row-menu__trigger');
      const count = await kebabs.count();
      expect(count).toBe(6);
      await kebabs.first().focus();
      for (let index = 0; index < count; index += 1) {
        await expect(kebabs.nth(index)).toBeFocused();
        // Wholly inside the visible part of the wrapper, whatever the scroll position.
        const box = await kebabs.nth(index).boundingBox();
        const wrapperBox = await wrapper.boundingBox();
        if (box === null || wrapperBox === null) {
          throw new Error('kebab or wrapper has no bounding box');
        }
        expect(box.x).toBeGreaterThanOrEqual(wrapperBox.x);
        expect(box.x + box.width).toBeLessThanOrEqual(wrapperBox.x + wrapperBox.width);
        await expectFullyPainted(kebabs.nth(index));
        if (index < count - 1) {
          // The very next Tab stop is the next row's kebab: no other control in between.
          await page.keyboard.press('Tab');
        }
      }
      // Focusing a pinned kebab must not drag the wrapper sideways (the row text would be
      // scrolled away from the control that is focused).
      expect(await wrapper.evaluate((element) => element.scrollLeft)).toBe(0);
    }
    expect(mock.unmocked).toEqual([]);
  });

  test('admin tables at 390px: every row menu opens fully inside the viewport, even for the last row, and is keyboard operable', async ({
    page,
  }) => {
    const mock = await mockDelivery(page, manyRowsSeed(12));

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/#routing');
    const wrappers = tableWrappers(page);
    const cases = [
      {
        wrapper: wrappers[0],
        first: 'dest_1',
        second: 'dest_2',
        last: 'dest_12',
        itemsOf: (row: string) => [
          `Send test to ${row}`,
          `Edit ${row}`,
          `Disable ${row}`,
          `Delete ${row}`,
        ],
      },
      {
        wrapper: wrappers[1],
        first: 'route 1',
        second: 'route 2',
        last: 'route 12',
        itemsOf: (row: string) => [`Edit ${row}`, `Delete ${row}`],
      },
      {
        wrapper: wrappers[2],
        first: 'urls4irl/check_1',
        second: 'urls4irl/check_2',
        last: 'urls4irl/check_12',
        itemsOf: (row: string) => [`Edit ${row}`, `Pause ${row}`, `Delete ${row}`],
      },
      {
        wrapper: wrappers[3],
        first: 'app_1',
        second: 'app_2',
        last: 'app_12',
        itemsOf: (row: string) => [
          `Approve identity request for ${row}`,
          `Reject identity request for ${row}`,
        ],
      },
      {
        wrapper: wrappers[4],
        first: 'bound_1',
        second: 'bound_2',
        last: 'bound_12',
        itemsOf: (row: string) => [
          `Revoke key dak_${row.replace('bound_', '')} for ${row}`,
          `Unbind ${row}`,
        ],
      },
    ];
    for (const [caseIndex, { wrapper, first, second, last, itemsOf }] of cases.entries()) {
      await openTab({ page, name: tabOfWrapper(caseIndex) });
      await expect(wrapper).toBeVisible();
      for (const row of [first, last]) {
        const items = itemsOf(row);
        // The first row sits at the top of its wrapper; the last at the bottom of the page's
        // viewport, where there is no room below for a menu.
        await wrapper.evaluate((element, atEnd) => {
          element.scrollTop = atEnd ? element.scrollHeight : 0;
          element.scrollIntoView({ block: atEnd ? 'end' : 'start' });
        }, row === last);
        const kebab = rowKebab({ page, row });
        await expectTouchTarget(kebab);
        const menu = await openRowMenu({ page, row });
        expect(await kebab.getAttribute('aria-expanded')).toBe('true');

        // The popover is not clipped by the table wrapper: inside the viewport, painted whole.
        await expectInViewport({ page, locator: menu });
        await expectFullyPainted(menu);
        const menuBox = await menu.boundingBox();
        const kebabBox = await kebab.boundingBox();
        if (menuBox === null || kebabBox === null) {
          throw new Error('menu or kebab has no bounding box');
        }
        // Right-aligned to the kebab, which is pinned at the wrapper's end edge.
        expect(Math.abs(menuBox.x + menuBox.width - (kebabBox.x + kebabBox.width))).toBeLessThan(2);
        if (row === last) {
          // No room below: it flips above the kebab.
          expect(menuBox.y + menuBox.height).toBeLessThanOrEqual(kebabBox.y + 1);
        } else {
          expect(menuBox.y).toBeGreaterThanOrEqual(kebabBox.y + kebabBox.height - 1);
        }

        // Every action is in the menu, each a 44px target.
        for (const name of items) {
          const item = menu.getByRole('menuitem', { name, exact: true });
          await expect(item).toBeVisible();
          await expectTouchTarget(item);
        }
        // Arrow keys move through the items; focus starts on the first.
        const all = menu.getByRole('menuitem');
        await expect(all.first()).toBeFocused();
        await page.keyboard.press('ArrowDown');
        await expect(all.nth(1)).toBeFocused();
        await page.keyboard.press('End');
        await expect(all.last()).toBeFocused();
        await page.keyboard.press('Home');
        await expect(all.first()).toBeFocused();
        if (row === last) {
          // The destructive confirm (the last item of every table) closes the menu and opens a
          // full-screen dialog, so a row at the bottom of the viewport has no popover to flip.
          const destructive = items.at(-1) ?? '';
          await menu.getByRole('menuitem', { name: destructive, exact: true }).click();
          const step = page.getByRole('dialog');
          await expectFullScreenConfirm({ page, dialog: step, buttons: [] });
          await expect(menu).toBeHidden();
          // Escape closes the dialog without firing.
          await page.keyboard.press('Escape');
          await expect(step).toBeHidden();
        } else {
          // Escape closes the menu.
          await page.keyboard.press('Escape');
        }
        await expect(menu).toBeHidden();
        await expect(kebab).toBeFocused();
        expect(await kebab.getAttribute('aria-expanded')).toBe('false');
      }

      // Dismissal, on the first row: a press outside, a scroll of the wrapper, a scroll of the
      // page, and Tab (which carries focus on from the kebab, out of the menu).
      await wrapper.evaluate((element) => {
        element.scrollTop = 0;
        element.scrollIntoView({ block: 'start' });
      });
      const kebab = rowKebab({ page, row: first });
      // A press outside: a click at a fixed point (the page margin) scrolls nothing, so only
      // the outside-press handler can have closed the menu.
      let menu = await openRowMenu({ page, row: first });
      const scrollBefore = await page.evaluate(() => window.scrollY);
      await page.mouse.click(2, 2);
      await expect(menu).toBeHidden();
      expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);

      menu = await openRowMenu({ page, row: first });
      await wrapper.evaluate((element) => element.scrollBy({ left: 30 }));
      await expect(menu).toBeHidden();
      await wrapper.evaluate((element) => {
        element.scrollLeft = 0;
      });

      menu = await openRowMenu({ page, row: first });
      // Scroll the page (whichever way there is room) so the document really moves.
      await page.evaluate(() => window.scrollTo(0, window.scrollY > 40 ? window.scrollY - 40 : 80));
      await expect(menu).toBeHidden();
      await wrapper.evaluate((element) => {
        element.scrollIntoView({ block: 'start' });
      });

      await kebab.focus();
      await page.keyboard.press('Enter');
      menu = rowMenu({ page, row: first });
      await expect(menu).toBeVisible();
      await page.keyboard.press('Tab');
      await expect(menu).toBeHidden();
      // Tab carried on from the kebab: the next row's kebab has focus, not <body>, the page
      // or the (portalled) menu.
      await expect(rowKebab({ page, row: second })).toBeFocused();
      expect(await focusedDescription(page)).not.toMatch(/^(body|none)/);

      // Only one menu is ever open.
      await wrapper.evaluate((element) => {
        element.scrollIntoView({ block: 'start' });
      });
      await openRowMenu({ page, row: first });
      await rowKebab({ page, row: last }).dispatchEvent('click');
      await expect(page.getByRole('menu')).toHaveCount(1);
      await page.keyboard.press('Escape');
    }
    await expectNoPageOverflow(page);
    expect(mock.unmocked).toEqual([]);
  });

  test('destinations at 390px: a runtime and an env row show their form-specific menu note and confirm notice', async ({
    page,
  }) => {
    const mock = await mockDelivery(page, {
      destinations: [
        destinationWire({
          name: 'runtime_hook',
          type: 'webhook',
          ownerKind: 'app',
          ownerAppId: 'chores4irl',
          manifest_form: 'runtime',
        }),
        destinationWire({
          name: 'env_hook',
          type: 'webhook',
          ownerKind: 'app',
          ownerAppId: 'chores4irl',
          manifest_form: 'env',
        }),
      ],
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/#routing');

    // Runtime row: neutral menu note, then the Delete notice.
    let menu = await openRowMenu({ page, row: 'runtime_hook' });
    const runtimeNote = menu.locator('.row-menu__note');
    await expect(runtimeNote).toHaveText('Deploys keep the URL and settings here');
    await expect(runtimeNote).toHaveClass(/row-menu__note--neutral/);
    await menu.getByRole('menuitem', { name: 'Delete runtime_hook', exact: true }).click();
    const deleteDialog = page.getByRole('dialog', { name: 'Delete destination?', exact: true });
    await expect(deleteDialog).toContainText(
      "Declared by chores4irl's deploy — its next deploy re-creates it with no URL, waiting to be filled in again.",
    );
    await page.getByRole('button', { name: 'Cancel Delete runtime_hook', exact: true }).click();
    await expect(deleteDialog).toBeHidden();

    // Env row: accent menu note, then the Disable notice, fully inside the viewport.
    menu = await openRowMenu({ page, row: 'env_hook' });
    const envNote = menu.locator('.row-menu__note');
    await expect(envNote).toHaveText('Deploys reset config to the manifest');
    await expect(envNote).not.toHaveClass(/row-menu__note--neutral/);
    await menu.getByRole('menuitem', { name: 'Disable env_hook', exact: true }).click();
    const disableDialog = page.getByRole('dialog', { name: 'Disable destination?', exact: true });
    const notice = disableDialog.locator('.modal__notice');
    await expect(notice).toContainText('A disable made here holds; deploys skip it.');
    await expect(notice).toBeVisible();
    const box = await notice.boundingBox();
    expect(box?.x ?? -1).toBeGreaterThanOrEqual(0);
    expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(390);
    const scroll = await notice.evaluate((element) => element.scrollWidth <= element.clientWidth);
    expect(scroll).toBe(true);
    await page.getByRole('button', { name: 'Cancel Disable env_hook', exact: true }).click();
    expect(mock.mutations).toEqual([]);
    expect(mock.unmocked).toEqual([]);
  });

  test('destinations and routes at 390px: Disable and Delete ask inside the menu, Escape and Cancel back out, and focus lands on a kebab', async ({
    page,
  }) => {
    const mock = await mockDelivery(page, {
      destinations: [
        destinationWire({ name: 'hook1', type: 'webhook' }),
        destinationWire({ name: 'hook2', type: 'webhook' }),
      ],
      routes: [routeWire({ id: 1 }), routeWire({ id: 2, appPattern: 'chores4irl' })],
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/#routing');
    // Roomy-layout buttons are not in the DOM at all (not merely hidden): every button in a body
    // row is a kebab.
    await expect(page.locator('.destinations__table tbody button')).toHaveCount(2);
    await expect(
      page.locator('.destinations__table tbody button:not(.row-menu__trigger)'),
    ).toHaveCount(0);
    await expect(page.locator('.routes__table tbody button')).toHaveCount(2);
    await expect(page.locator('.routes__table tbody button:not(.row-menu__trigger)')).toHaveCount(
      0,
    );

    // Disable: the confirm is a full-screen dialog; Escape and Cancel back out to the kebab.
    let menu = await openRowMenu({ page, row: 'hook1' });
    await menu.getByRole('menuitem', { name: 'Disable hook1', exact: true }).click();
    const confirm = page.getByRole('dialog', { name: 'Disable destination?', exact: true });
    await expectFullScreenConfirm({
      page,
      dialog: confirm,
      buttons: ['Confirm disable hook1', 'Cancel Disable hook1'],
    });
    await expect(menu).toBeHidden();
    // Initial focus is Cancel, so Enter on open never fires a destructive action.
    await expect(confirm.getByRole('button', { name: 'Cancel Disable hook1' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(confirm).toBeHidden();
    await expect(rowKebab({ page, row: 'hook1' })).toBeFocused();
    menu = await openRowMenu({ page, row: 'hook1' });
    await menu.getByRole('menuitem', { name: 'Disable hook1', exact: true }).click();
    await page.getByRole('button', { name: 'Cancel Disable hook1', exact: true }).click();
    await expect(confirm).toBeHidden();
    await expect(rowKebab({ page, row: 'hook1' })).toBeFocused();
    expect(mock.mutations).toEqual([]);
    // ... and the keyboard completes it: select Disable, Tab to Confirm, Enter.
    menu = await openRowMenu({ page, row: 'hook1' });
    await menu.getByRole('menuitem', { name: 'Disable hook1', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Cancel Disable hook1' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: 'Confirm disable hook1' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(confirm).toBeHidden();
    await expect(rowKebab({ page, row: 'hook1' })).toBeFocused();
    expect(mock.mutations.map((request) => `${request.method} ${request.pathname}`)).toEqual([
      'PATCH /delivery/v1/admin/destinations/hook1',
    ]);

    // Enable is one selection.
    menu = await openRowMenu({ page, row: 'hook1' });
    await menu.getByRole('menuitem', { name: 'Enable hook1', exact: true }).click();
    await expect(menu).toBeHidden();
    await expect(rowKebab({ page, row: 'hook1' })).toBeFocused();
    expect(mock.mutations).toHaveLength(2);

    // Send test: the result reads in the row's Status cell, not in the (closed) menu.
    menu = await openRowMenu({ page, row: 'hook1' });
    await menu.getByRole('menuitem', { name: 'Send test to hook1', exact: true }).click();
    await expect(
      page.locator('.destinations__table tbody tr').first().getByText('HTTP 200'),
    ).toBeVisible();

    // Delete, with the keyboard alone: Enter opens the menu, End reaches Delete, Enter asks,
    // Enter on the focused Confirm deletes. Focus moves to the neighbour row's kebab.
    await rowKebab({ page, row: 'hook1' }).focus();
    await page.keyboard.press('Enter');
    menu = rowMenu({ page, row: 'hook1' });
    await expect(menu).toBeVisible();
    await page.keyboard.press('End');
    await expect(menu.getByRole('menuitem', { name: 'Delete hook1', exact: true })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('button', { name: 'Cancel Delete hook1' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: 'Confirm delete hook1' })).toBeFocused();
    expect(mock.mutations).toHaveLength(3);
    await page.keyboard.press('Enter');
    await expect(rowKebab({ page, row: 'hook1' })).toHaveCount(0);
    await expect(rowKebab({ page, row: 'hook2' })).toBeFocused();
    expect(mock.mutations.at(-1)?.method).toBe('DELETE');

    // A route: the same, with the same focus hand-off.
    menu = await openRowMenu({ page, row: 'route 1' });
    await menu.getByRole('menuitem', { name: 'Delete route 1', exact: true }).click();
    await page.getByRole('button', { name: 'Confirm delete route 1', exact: true }).click();
    await expect(rowKebab({ page, row: 'route 1' })).toHaveCount(0);
    await expect(rowKebab({ page, row: 'route 2' })).toBeFocused();
    expect(mock.mutations.at(-1)?.pathname).toBe('/delivery/v1/admin/routes/1');
    expect(mock.unmocked).toEqual([]);
  });

  test('admin tables at 800px keep the roomy layout: inline compact buttons, pinned first column, nothing truncated but a pathological value', async ({
    page,
  }) => {
    const mock = await mockDelivery(page, manyRowsSeed(16));
    // The pinned first column of Approved apps is the display name, so the pathological row
    // carries a long name (its full "Name (app_id)" travels in `title`).
    await mockProvisioning(page, {
      apps: [
        {
          app_id: `bound_${'very_long_identifier_'.repeat(4)}4`,
          display_name: `${'very_long_identifier_'.repeat(4)}name`,
          description: null,
          created_at: '2026-01-01T00:00:00Z',
        },
      ],
    });

    await page.setViewportSize({ width: 800, height: 1000 });
    await page.goto('/#routing');
    // Only the Destinations table keeps its actions in a kebab; the others have inline buttons
    // at the compact size.
    await expect(
      page.locator(
        ':is(.routes__table, .heartbeats__table, .app-identities__table) .row-menu__trigger',
      ),
    ).toHaveCount(0);
    await expect(rowKebab({ page, row: 'dest_1' })).toBeVisible();
    await expectCompactButton(page.getByRole('button', { name: 'Edit route 1', exact: true }));
    for (const [index, wrapper] of tableWrappers(page).entries()) {
      await openTab({ page, name: tabOfWrapper(index) });
      await expect(wrapper).toBeVisible();
      await expectPinnedTable({ wrapper });
      await expectNoPageOverflow(page);
    }
    expect(mock.unmocked).toEqual([]);
  });

  test.describe('on a touch screen', () => {
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

    test('the narrow layout keeps 44px targets: kebabs, menu items and the section buttons', async ({
      page,
    }) => {
      const mock = await mockDelivery(page, {
        destinations: [destinationWire({ name: 'hook1', type: 'webhook' })],
        heartbeats: [heartbeatWire({ id: 1, name: 'nightly_backup' })],
      });

      await page.goto('/#routing');
      expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
      await expectTouchTarget(rowKebab({ page, row: 'hook1' }));
      const menu = await openRowMenu({ page, row: 'hook1' });
      for (const item of await menu.getByRole('menuitem').all()) {
        await expectTouchTarget(item);
      }
      await page.keyboard.press('Escape');
      await expect(menu).toBeHidden();

      await openTab({ page, name: 'Heartbeats' });
      await expectTouchTarget(rowKebab({ page, row: 'urls4irl/nightly_backup' }));
      const heartbeats = page.getByRole('region', { name: 'Heartbeats' });
      await expectTouchTarget(heartbeats.getByRole('button', { name: 'Add check', exact: true }));
      await expectTouchTarget(
        heartbeats.getByRole('button', { name: 'Refresh heartbeats', exact: true }),
      );
      expect(mock.unmocked).toEqual([]);
    });
  });

  test.describe('on a wide touch screen', () => {
    test.use({ viewport: { width: 800, height: 900 }, hasTouch: true, isMobile: true });

    test('the roomy layout keeps the inline row buttons at 44px, and the destination kebab and its menu items', async ({
      page,
    }) => {
      const mock = await mockDelivery(page, {
        destinations: [destinationWire({ name: 'hook1', type: 'webhook' })],
        routes: [routeWire({ id: 1 })],
        heartbeats: [heartbeatWire({ id: 1, name: 'nightly_backup' })],
        identityRequests: [identityRequestWire({ id: 1, appId: 'urls4irl' })],
        identityBindings: [
          identityBindingWire({
            appId: 'tasktracker',
            keys: [identityKeyWire({ id: 11, appId: 'tasktracker', hint: 'dak_7Q2m' })],
          }),
        ],
      });

      await page.goto('/#routing');
      expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
      // The Destinations table keeps its actions in a kebab at every width; nothing else does here.
      await expect(page.locator('.row-menu__trigger')).toHaveCount(1);
      await expectTouchTarget(rowKebab({ page, row: 'hook1' }));
      const destinationMenu = await openRowMenu({ page, row: 'hook1' });
      for (const item of await destinationMenu.getByRole('menuitem').all()) {
        await expectTouchTarget(item);
      }
      await page.keyboard.press('Escape');
      await expect(destinationMenu).toBeHidden();
      await expectTouchTarget(page.getByRole('button', { name: 'Edit route 1', exact: true }));
      await openTab({ page, name: 'Apps' });
      for (const name of [
        'Approve identity request for urls4irl',
        'Unbind tasktracker',
        'Revoke key dak_7Q2m for tasktracker',
      ]) {
        await expectTouchTarget(page.getByRole('button', { name, exact: true }));
      }
      await openTab({ page, name: 'Heartbeats' });
      await expectTouchTarget(
        page.getByRole('button', { name: 'Pause urls4irl/nightly_backup', exact: true }),
      );
      expect(mock.unmocked).toEqual([]);
    });
  });

  test('the layout switches exactly at the 30rem breakpoint: kebabs at 480px, inline buttons at 481px', async ({
    page,
  }) => {
    const mock = await mockDelivery(page, {
      destinations: [destinationWire({ name: 'hook1', type: 'webhook' })],
      routes: [routeWire({ id: 1 })],
      heartbeats: [heartbeatWire({ id: 1, name: 'nightly_backup' })],
      identityRequests: [identityRequestWire({ id: 1, appId: 'urls4irl' })],
    });

    await page.setViewportSize({ width: 480, height: 900 });
    await page.goto('/#routing');
    // Visit Heartbeats and Apps once so their tables are mounted too, then come back to Routing.
    await openTab({ page, name: 'Heartbeats' });
    await expect(page.locator('.heartbeats__table tbody tr')).toHaveCount(1);
    await openTab({ page, name: 'Apps' });
    await expect(page.locator('.app-identities__table tbody tr').first()).toBeVisible();
    await openTab({ page, name: 'Routing' });
    // Four row kebabs (destination, route, heartbeat, identity request).
    await expect(page.locator('tbody .row-menu__trigger')).toHaveCount(4);
    await expect(
      page.locator(
        ':is(.destinations__table, .routes__table, .heartbeats__table, .app-identities__table) tbody button:not(.row-menu__trigger)',
      ),
    ).toHaveCount(0);
    // The first column is not pinned at the narrow width ...
    expect(
      await page
        .locator('.destinations__table tbody .admin-table__lead')
        .first()
        .evaluate((element) => getComputedStyle(element).position),
    ).toBe('static');

    // ... and the very next pixel is the roomy layout, first column pinned, with no kebab.
    await page.setViewportSize({ width: 481, height: 900 });
    // Only the Destinations table keeps its kebab (at every width); the route and heartbeat
    // rows have their inline buttons.
    await expect(page.locator('.row-menu__trigger')).toHaveCount(1);
    await expect(rowKebab({ page, row: 'hook1' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Edit route 1', exact: true })).toBeVisible();
    await openTab({ page, name: 'Apps' });
    await expect(
      page.getByRole('button', { name: 'Approve identity request for urls4irl', exact: true }),
    ).toBeVisible();
    expect(
      await page
        .locator('.destinations__table tbody .admin-table__lead')
        .first()
        .evaluate((element) => getComputedStyle(element).position),
    ).toBe('sticky');
    expect(mock.unmocked).toEqual([]);
  });

  test('destinations kind at 390px: Kind is its own column after Name and the table keeps nine headers (Last changed too)', async ({
    page,
  }) => {
    const mock = await mockDelivery(page, {
      destinations: [destinationWire({ name: 'hook1', type: 'webhook', kind: 'health' })],
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/#routing');
    const nameCell = page.locator('.destinations__table tbody tr').first().locator('td').first();
    await expect(nameCell.locator('.admin-table__sub').filter({ hasText: /^Health$/ })).toHaveCount(
      0,
    );
    await expect(page.getByRole('heading', { name: 'All destinations' })).toBeVisible();
    const headers = page.locator('.destinations__table thead th');
    await expect(headers).toHaveCount(10);
    expect(await headers.allTextContents()).toContain('Kind');
    expect(await headers.allTextContents()).toContain('Last changed');
    const kindCell = page.locator('.destinations__table tbody tr').first().locator('td').nth(1);
    await expect(kindCell).toHaveText('Health');
    await expect(nameCell).not.toContainText('Last changed');
    await expect(
      page.locator('.destinations__table tbody tr').first().locator('td').nth(4),
    ).toContainText('Last changed');
    // The table may now overflow its scroller sideways; the page itself must not.
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      ),
    ).toBe(true);
    const scroller = page.locator('.destinations__scroll');
    const widthBefore = await scroller.evaluate((element) => element.scrollWidth);
    await rowKebab({ page, row: 'hook1' }).click();
    await expect(page.getByRole('menu')).toBeVisible();
    expect(await scroller.evaluate((element) => element.scrollWidth)).toBe(widthBefore);
    expect(mock.unmocked).toEqual([]);
  });

  test('destinations at 1280px: sharing rows show equal fingerprints and each other, personal sharers are tagged, a lone URL reads Not shared', async ({
    page,
  }) => {
    const mock = await mockDelivery(page, {
      destinations: [
        destinationWire({
          name: 'share_a',
          type: 'webhook',
          secrets: hookSecrets,
          fingerprint: 'aaaa1111',
        }),
        destinationWire({
          name: 'share_b',
          type: 'webhook',
          secrets: hookSecrets,
          fingerprint: 'aaaa1111',
        }),
        destinationWire({
          name: 'share_c',
          type: 'webhook',
          enabled: false,
          secrets: hookSecrets,
          fingerprint: 'aaaa1111',
        }),
        destinationWire({
          name: 'solo_hook',
          type: 'webhook',
          secrets: hookSecrets,
          fingerprint: 'cccc3333',
        }),
        destinationWire({
          name: 'pers_hook',
          type: 'webhook',
          secrets: hookSecrets,
          fingerprint: 'bbbb2222',
          shared_with: [{ name: 'Ana phone', source: 'personal', enabled: true }],
        }),
      ],
    });
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/#routing');
    const rowOf = (name: string) =>
      page
        .locator('.destinations__table tbody tr')
        .filter({ has: page.locator('td:first-child', { hasText: new RegExp(`^${name}\\b`) }) });
    await expect(rowOf('share_a')).toHaveCount(1);
    const fingerprintOf = async (name: string) =>
      await rowOf(name).locator('.destinations__fingerprint').first().innerText();
    expect(await fingerprintOf('share_a')).toBe('aaaa1111');
    expect(await fingerprintOf('share_b')).toBe('aaaa1111');
    expect(await fingerprintOf('share_c')).toBe('aaaa1111');
    const sharedText = async (name: string) =>
      await rowOf(name).locator('td.destinations__shared').innerText();
    const sharedA = await sharedText('share_a');
    expect(sharedA.includes('share_b')).toBe(true);
    expect(sharedA.includes('share_c')).toBe(true);
    expect(sharedA.includes('share_a')).toBe(false);
    const sharedB = await sharedText('share_b');
    expect(sharedB.includes('share_a')).toBe(true);
    expect(sharedB.includes('share_c')).toBe(true);
    expect(await rowOf('share_a').locator('.destinations__shared-item').count()).toBe(2);
    expect(
      await rowOf('share_a')
        .locator('.destinations__shared-item', { hasText: 'share_c' })
        .locator('.destinations__pill')
        .allInnerTexts(),
    ).toHaveLength(1);
    const personalItem = rowOf('pers_hook').locator('.destinations__shared-item');
    expect(await personalItem.locator('.destinations__pill').allInnerTexts()).toEqual(['personal']);
    expect((await personalItem.innerText()).includes('Ana phone')).toBe(true);
    expect((await sharedText('solo_hook')).trim()).toBe('Not shared');
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      ),
    ).toBe(true);
    expect(mock.unmocked).toEqual([]);
  });

  test('destinations at 1280px: a short personal sharer reads on one line, the chip is not a circle and a 64-character name stays on one line past 20rem', async ({
    page,
  }) => {
    const longName = 'x'.repeat(64);
    const mock = await openChipHookAt1280({
      page,
      sharedWith: [
        { name: 'personal_12', source: 'personal', enabled: true },
        { name: longName, source: 'destination', enabled: true },
      ],
    });
    const row = page
      .locator('.destinations__table tbody tr')
      .filter({ has: page.locator('td:first-child', { hasText: /^chip_hook\b/ }) });
    await expect(row).toHaveCount(1);
    const chip = row.locator('.destinations__shared-item', { hasText: 'personal_12' });
    const measured = await chip.locator('.destinations__shared-name').evaluate((element) => {
      const box = element.getBoundingClientRect();
      // One line is at most ~1.5 x the font size; two wrapped lines are over 2 x.
      const fontSize = parseFloat(getComputedStyle(element).fontSize);
      const chipElement = element.closest('li') as HTMLElement;
      const chipBox = chipElement.getBoundingClientRect();
      return {
        nameHeight: box.height,
        oneLineLimit: fontSize * 2,
        chipWidth: chipBox.width,
        chipHeight: chipBox.height,
        radius: getComputedStyle(chipElement).borderTopLeftRadius,
      };
    });
    expect(measured.nameHeight).toBeLessThan(measured.oneLineLimit);
    expect(measured.chipWidth).toBeGreaterThan(measured.chipHeight);
    expect(measured.radius).not.toBe('999px');
    // The 64-character name never wraps: its chip is one line and the list grows past the old
    // 20rem cap, so the wrapper (not the page) scrolls to reach it.
    const longChip = row.locator('.destinations__shared-item', { hasText: longName });
    expect(await maxRenderedLines({ root: longChip })).toBe(1);
    const listRem = await row.locator('ul.destinations__shared-list').evaluate((element) => {
      const rootFontSize = parseFloat(getComputedStyle(document.documentElement).fontSize);
      return element.getBoundingClientRect().width / rootFontSize;
    });
    expect(listRem).toBeGreaterThan(SHARED_LIST_MAX_REM);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      ),
    ).toBe(true);
    expect(mock.unmocked).toEqual([]);
  });

  test('destinations at 1280px: a short personal sharer fits the table without sideways scroll', async ({
    page,
  }) => {
    const mock = await openChipHookAt1280({
      page,
      sharedWith: [{ name: 'personal_12', source: 'personal', enabled: true }],
    });
    await expect(page.locator('.destinations__shared-name')).toHaveCount(1);
    await expect
      .poll(
        () =>
          actionsFitViolations({
            wrapper: page.locator('.destinations__scroll'),
            extraLines: '.destinations__sub, .destinations__result, .destinations__row-error',
            allowSideways: true,
          }),
        { message: 'destinations with the chip fix' },
      )
      .toEqual([]);
    expect(mock.unmocked).toEqual([]);
  });

  test('destinations at 1280px: with short names the Status pill is fully visible left of the row menu', async ({
    page,
  }) => {
    const mock = await openChipHookAt1280({
      page,
      sharedWith: [{ name: 'personal_12', source: 'personal', enabled: true }],
      otherDestinations: [
        destinationWire({
          name: 'other_hook',
          type: 'webhook',
          secrets: hookSecrets,
          fingerprint: 'bbbb2222',
          shared_with: [{ name: 'chip_hook', source: 'destination', enabled: true }],
        }),
      ],
    });
    await expect(page.locator('.destinations__shared-name').first()).toBeVisible();
    const measureFit = () =>
      page.locator('.destinations__scroll').evaluate((scroller) => {
        const menuLefts = [...scroller.querySelectorAll('td.admin-table__kebab')].map(
          (cell) => cell.getBoundingClientRect().left,
        );
        const pillRights = [
          ...scroller.querySelectorAll('td.destinations__state .destinations__pill'),
        ].map((pill) => pill.getBoundingClientRect().right);
        return {
          menus: menuLefts.length,
          pills: pillRights.length,
          subs: scroller.querySelectorAll('td.destinations__state .destinations__sub').length,
          gap: Math.min(...menuLefts) - Math.max(...pillRights),
        };
      });
    await expect
      .poll(async () => {
        const fit = await measureFit();
        return fit.menus === 2 && fit.pills === 2 && fit.subs === 2 && fit.gap >= 1;
      })
      .toBe(true);
    expect(mock.unmocked).toEqual([]);
  });

  test('destinations at 1280px: an app destination shared with three long app ids is as tall as a row with no share', async ({
    page,
  }) => {
    const longIds = ['a'.repeat(40), 'b'.repeat(40), 'c'.repeat(40)];
    const mock = await mockDelivery(page, {
      destinations: [
        destinationWire({
          name: 'plain_hook',
          type: 'webhook',
          secrets: hookSecrets,
          ownerKind: 'app',
          ownerAppId: 'chores4irl',
        }),
        destinationWire({
          name: 'shared_hook',
          type: 'webhook',
          secrets: hookSecrets,
          ownerKind: 'app',
          ownerAppId: 'chores4irl',
          shared_apps: longIds,
        }),
      ],
    });
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/#routing');
    const rows = page.locator('.destinations__table tbody tr');
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(1).locator('.also-usable')).toContainText('+1');
    const measure = () =>
      page.locator('.destinations__scroll').evaluate((scroller) => ({
        heights: [...scroller.querySelectorAll('tbody tr')].map(
          (row) => row.getBoundingClientRect().height,
        ),
      }));
    await expect
      .poll(async () => {
        const fit = await measure();
        return {
          sameHeight: fit.heights.length === 2 && fit.heights[0] === fit.heights[1],
          heights: fit.heights,
        };
      })
      .toEqual({ sameHeight: true, heights: expect.any(Array) });
    expect(mock.unmocked).toEqual([]);
  });

  test('destinations at 1280px: a list with shared_with null on fingerprinted rows reads Unavailable', async ({
    page,
  }) => {
    const mock = await mockDelivery(page, {
      sharingFailed: true,
      destinations: [
        destinationWire({
          name: 'share_a',
          type: 'webhook',
          secrets: hookSecrets,
          fingerprint: 'aaaa1111',
        }),
        destinationWire({
          name: 'share_b',
          type: 'webhook',
          secrets: hookSecrets,
          fingerprint: 'aaaa1111',
        }),
      ],
    });
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/#routing');
    const row = page
      .locator('.destinations__table tbody tr')
      .filter({ has: page.locator('td:first-child', { hasText: /^share_a\b/ }) });
    await expect(row).toHaveCount(1);
    expect((await row.locator('td.destinations__shared').innerText()).trim()).toBe('Unavailable');
    expect(await row.locator('.destinations__fingerprint').first().innerText()).toBe('aaaa1111');
    expect(mock.unmocked).toEqual([]);
  });

  test('destinations at 390px: Fingerprint follows Status, a long Shared-with list stays on one line past 20rem and the page never scrolls sideways', async ({
    page,
  }) => {
    const sharers = Array.from({ length: 8 }, (_unused, index) => ({
      name: `a_rather_long_sharing_destination_${index}`,
      source: 'destination' as const,
      enabled: true,
    }));
    const mock = await mockDelivery(page, {
      destinations: [
        destinationWire({
          name: 'wide_share',
          type: 'webhook',
          secrets: hookSecrets,
          fingerprint: 'aaaa1111',
          shared_with: sharers,
        }),
      ],
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/#routing');
    const headers = page.locator('.destinations__table thead th');
    await expect(headers).toHaveCount(10);
    const titles = (await headers.allTextContents()).map((text) => text.trim());
    expect(titles.indexOf('Status')).toBeGreaterThan(-1);
    expect(titles.indexOf('Fingerprint')).toBe(titles.indexOf('Status') + 1);
    expect(titles.includes('Shared with')).toBe(true);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      ),
    ).toBe(true);
    // Only the table's own scroller overflows sideways.
    expect(
      await page
        .locator('.destinations__scroll')
        .evaluate((element) => element.scrollWidth > element.clientWidth),
    ).toBe(true);
    const list = page
      .locator('tr', { hasText: 'wide_share' })
      .locator('ul.destinations__shared-list');
    await expect(list).toHaveCount(1);
    const measured = await list.evaluate((element) => {
      const rootFontSize = parseFloat(getComputedStyle(document.documentElement).fontSize);
      const tops = new Set(
        Array.from(element.querySelectorAll('li')).map((item) =>
          Math.round(item.getBoundingClientRect().top),
        ),
      );
      return {
        rem: element.getBoundingClientRect().width / rootFontSize,
        lines: tops.size,
      };
    });
    // Nothing wraps: all chips sit on one line, past the old 20rem cap; the wrapper scrolls.
    expect(measured.rem).toBeGreaterThan(SHARED_LIST_MAX_REM);
    expect(measured.lines).toBe(1);
    expect(await list.locator('li').count()).toBe(8);
    expect(mock.unmocked).toEqual([]);
  });

  test('destinations at 390px: the Target column is as wide as its content, not stretched to the wrapper', async ({
    page,
  }) => {
    const width = 390;
    const mock = await mockDelivery(page, {
      destinations: [
        destinationWire({
          name: 'hook1',
          type: 'webhook',
          secrets: { url: 'https://hooks.example.com/****', signing_secret: '****' },
        }),
        destinationWire({
          name: 'hook2',
          type: 'webhook',
          enabled: false,
          disabled_reason: 'the endpoint answered 410 Gone for three deliveries in a row',
          secrets: { url: 'https://hooks.example.com/****', signing_secret: '****' },
        }),
      ],
    });
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/#routing');
    const targetCell = page.locator('.destinations__table tbody td.destinations__target').first();
    await expect(targetCell).toBeVisible();
    // Numbers only: the cell's width beyond its text and padding, and the table's overflow.
    const measured = await targetCell.evaluate((element) => {
      const style = getComputedStyle(element);
      const range = document.createRange();
      range.selectNodeContents(element);
      const padding = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
      const scroller = element.closest('.destinations__scroll') as HTMLElement;
      return {
        slack:
          element.getBoundingClientRect().width - range.getBoundingClientRect().width - padding,
        overflow: scroller.scrollWidth - scroller.clientWidth,
      };
    });
    expect(measured.overflow).toBeGreaterThan(0);
    expect(measured.slack).toBeLessThanOrEqual(2);
    expect(mock.unmocked).toEqual([]);
  });

  test('a short admin table at 390px: the shared auto-width fill rule keeps Actions at its width and the fill column at its content', async ({
    page,
  }) => {
    const mock = await mockDelivery(page);
    await page.route('**/people', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          people: [
            {
              person_hash: 'abcdefgh23456777',
              email: 'a@b.co',
              created_at: '2026-01-01T00:00:00Z',
            },
          ],
        }),
      });
    });
    await page.setViewportSize({ width: 390, height: 900 });
    await page.goto('/#routing');
    await openTab({ page, name: 'People' });
    const fillCell = page.locator('.people-table__table tbody td.admin-table__fill').first();
    await expect(fillCell).toBeVisible();
    // Numbers only: widths of the kebab cell and the fill cell, and whether the page scrolls sideways.
    const measured = await fillCell.evaluate((element) => {
      const style = getComputedStyle(element);
      const range = document.createRange();
      range.selectNodeContents(element);
      const padding = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
      const kebab = element.closest('tr')?.querySelector('td.admin-table__kebab');
      return {
        fillWidth: element.getBoundingClientRect().width,
        contentWidth: range.getBoundingClientRect().width + padding,
        kebabWidth: kebab?.getBoundingClientRect().width ?? -1,
        remPx: parseFloat(getComputedStyle(document.documentElement).fontSize),
        pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
      };
    });
    // The wrapper may scroll (the narrow table always overflows a little); the page must not.
    expect(measured.pageOverflow).toBeLessThanOrEqual(0);
    expect(Math.abs(measured.kebabWidth - 3 * measured.remPx)).toBeLessThanOrEqual(3);
    expect(measured.fillWidth).toBeGreaterThanOrEqual(measured.contentWidth - 1);
    expect(mock.unmocked).toEqual([]);
  });

  test('destinations kind at 600px (roomy layout): the Kind header scrolls into view and the Name column stays pinned', async ({
    page,
  }) => {
    const mock = await mockDelivery(page, {
      destinations: [destinationWire({ name: 'hook1', type: 'webhook', kind: 'health' })],
    });
    // Above the 30rem breakpoint the roomy 7-column layout applies; the table overflows here.
    await page.setViewportSize({ width: 600, height: 900 });
    await page.goto('/#routing');
    const scroller = page.locator('.destinations__scroll');
    const nameCell = page.locator('.destinations__table tbody .admin-table__lead').first();
    await expect(nameCell).toBeVisible();
    expect(await nameCell.evaluate((element) => getComputedStyle(element).position)).toBe('sticky');
    const overflow = await scroller.evaluate(
      (element) => element.scrollWidth - element.clientWidth,
    );
    expect(overflow).toBeGreaterThan(0);
    const leftBefore = (await nameCell.boundingBox())?.x ?? -1;
    const kindHeader = page.locator('.destinations__table thead th').filter({ hasText: /^Kind$/ });
    await scroller.evaluate((element) => {
      element.scrollLeft = 40;
    });
    expect(await scroller.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
    const nameBox = await nameCell.boundingBox();
    const kindBox = await kindHeader.boundingBox();
    // The Kind header is in view and clear of the pinned Name column.
    expect(kindBox?.x ?? -1).toBeGreaterThanOrEqual((nameBox?.x ?? 0) + (nameBox?.width ?? 0) - 1);
    expect((kindBox?.x ?? 0) + (kindBox?.width ?? 0)).toBeLessThanOrEqual(600);
    const leftAfter = (await nameCell.boundingBox())?.x ?? -2;
    expect(leftAfter).toBe(leftBefore);
    expect(mock.unmocked).toEqual([]);
  });

  test('destinations and routes: the edit dialogs fit the viewport at 390px', async ({ page }) => {
    const mock = await mockDelivery(page, {
      destinations: [
        destinationWire({
          name: 'hook1',
          type: 'webhook',
          secrets: { url: 'https://hooks.example.com/****', signing_secret: '****' },
        }),
      ],
      routes: [routeWire({ id: 1 })],
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/#routing');

    // The destination editor.
    const destinationMenu = await openRowMenu({ page, row: 'hook1' });
    await destinationMenu.getByRole('menuitem', { name: 'Edit hook1', exact: true }).click();
    await expect(destinationMenu).toBeHidden();
    const destinationDialog = page.getByRole('dialog', { name: 'Edit destination hook1' });
    const destinationForm = destinationDialog.getByRole('form', { name: 'Edit hook1' });
    await expect(destinationForm).toBeVisible();
    // Opened from the menu, the editor takes focus and fits the viewport.
    await expect(destinationForm.locator(':focus')).toHaveCount(1);
    await expectDialogInViewport(page);
    await expectNoPageOverflow(page);
    for (const control of [
      destinationForm.getByRole('button', { name: 'Save hook1', exact: true }),
      destinationForm.getByRole('button', { name: 'Close', exact: true }),
    ]) {
      const box = await control.boundingBox();
      expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
      expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(390);
    }
    await destinationForm.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(destinationDialog).toBeHidden();
    // Closing hands focus back to the row's kebab.
    await expect(rowKebab({ page, row: 'hook1' })).toBeFocused();

    // The route editor.
    const routeMenu = await openRowMenu({ page, row: 'route 1' });
    await routeMenu.getByRole('menuitem', { name: 'Edit route 1', exact: true }).click();
    const routeDialog = page.getByRole('dialog', { name: 'Edit route 1' });
    await expect(routeDialog).toBeVisible();
    await expect(routeDialog.locator(':focus')).toHaveCount(1);
    await expectDialogInViewport(page);
    await expectNoPageOverflow(page);
    expect(mock.unmocked).toEqual([]);
  });

  test('pending sends: cells stay on one line and the wrapper scrolls at 390px', async ({
    page,
  }) => {
    const mock = await mockDelivery(page, {
      scheduled: [
        scheduledWire({ id: 'msg-1', key: 'digest-weekly-2099-01-01' }),
        scheduledWire({ id: 'msg-2', key: 'digest-weekly-2099-02-01' }),
      ],
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/#activity');
    const pending = page.getByRole('region', { name: 'Pending sends' });
    const wrapper = pending.locator('.pending-sends__scroll');
    await expect(wrapper).toBeVisible();

    expect(await maxRenderedLines({ root: pending.locator('table') })).toBe(1);
    const wrapperBox = await wrapper.evaluate((element) => ({
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
    }));
    expect(wrapperBox.scrollWidth).toBeGreaterThan(wrapperBox.clientWidth);
    const documentBox = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(documentBox.scrollWidth).toBeLessThanOrEqual(documentBox.clientWidth);

    // Cancel send keeps its one-line label and stays inside the viewport (sticky cell).
    const trigger = pending.getByRole('button', { name: 'Cancel send digest-weekly-2099-01-01' });
    const triggerBox = await trigger.boundingBox();
    expect(triggerBox?.height ?? Infinity).toBeLessThan(60);
    expect((triggerBox?.x ?? -1) + (triggerBox?.width ?? 0)).toBeLessThanOrEqual(390);

    // Scrolling the wrapper to its end moves the content; the page itself stays put.
    await wrapper.evaluate((element) => {
      element.scrollLeft = element.scrollWidth;
    });
    expect(await wrapper.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
    const after = await page.evaluate(() => document.documentElement.scrollLeft);
    expect(after).toBe(0);
    expect(mock.unmocked).toEqual([]);
  });

  test('shows the schema-mismatch status card on a 503', async ({ page }) => {
    const mock = await mockDelivery(page, {
      readiness: {
        status: 503,
        body: {
          status: 'schema_mismatch',
          schema_version: 4,
          expected_schema_version: 5,
          last_migration_failure: null,
        },
      },
    });

    await page.goto('/#overview');
    const statusCard = page.getByRole('region', { name: 'delivery-api' });
    await expect(statusCard.getByText('Schema mismatch', { exact: true })).toBeVisible();
    expect(mock.unmocked).toEqual([]);
  });

  test('old #provisioning goes to People; #delivery, / and #nonsense go to Overview', async ({
    page,
  }) => {
    const mock = await mockDelivery(page);

    await page.goto('/#provisioning');
    await expect(page.getByRole('tab', { name: 'People', exact: true })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect.poll(() => page.evaluate(() => window.location.hash)).toBe('#people');

    for (const url of ['/#delivery', '/', '/#nonsense']) {
      await page.goto(url);
      await expect(page.getByRole('tab', { name: 'Overview', exact: true })).toHaveAttribute(
        'aria-selected',
        'true',
      );
      await expect.poll(() => page.evaluate(() => window.location.hash)).toBe('#overview');
    }
    expect(mock.unmocked).toEqual([]);
  });

  test('a failed remove-app banner stays above every tab, wraps a long message and pins on scroll at 390px', async ({
    page,
  }) => {
    const apps = Array.from({ length: 30 }, (_, index) => ({
      app_id: `app${index}`,
      display_name: `App ${index}`,
      description: null,
      created_at: '2026-07-25T10:00:00Z',
    }));
    await mockProvisioning(page, {
      apps,
      deprovisionAppFailure: { status: 409, message: 'unbroken'.repeat(25) },
    });
    const mock = await mockDelivery(page);

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/#apps');
    // At 390px Remove lives behind the row's kebab.
    const menu = await openRowMenu({ page, row: 'App 0' });
    await menu.getByRole('menuitem', { name: 'Remove App 0', exact: true }).click();
    await page
      .getByRole('dialog', { name: 'Remove app?' })
      .getByRole('button', { name: 'Confirm remove App 0', exact: true })
      .click();

    const banner = page.locator('.app__error');
    await expect(banner).toHaveCount(1);
    await expect(banner).toBeVisible();
    await expect(banner).toContainText('unbroken');
    await expect(page.locator('[role="tabpanel"] .app__error')).toHaveCount(0);

    // At scroll 0 the banner sits at or below the tab row's bottom: no overlap.
    const tabListBox = await page.getByRole('tablist').boundingBox();
    const bannerBox = await banner.boundingBox();
    if (tabListBox === null || bannerBox === null) {
      throw new Error('tab row or banner has no bounding box');
    }
    expect(bannerBox.y).toBeGreaterThanOrEqual(tabListBox.y + tabListBox.height - 1);

    // The long unbroken message wraps inside the banner (`overflow-wrap: anywhere`): without it
    // the banner's own box scrolls sideways even though the page does not.
    const bannerSizes = await banner.evaluate((element) => ({
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
    }));
    expect(bannerSizes.scrollWidth).toBeLessThanOrEqual(bannerSizes.clientWidth);

    // A tab switch keeps the one banner, and it never widens the page.
    await openTab({ page, name: 'People' });
    await expect(banner).toHaveCount(1);
    await expect(banner).toBeVisible();
    await expectNoPageOverflow(page);

    // Scrolled down on the tall Apps panel, the banner stays pinned to the viewport top.
    await openTab({ page, name: 'Apps' });
    await expect(banner).toHaveCount(1);
    await page.evaluate(() => window.scrollTo(0, 800));
    // The page really scrolled, so the pin below is not vacuous.
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    await expect
      .poll(async () => {
        const pinned = await banner.boundingBox();
        return pinned === null ? null : Math.round(pinned.y);
      })
      .toBe(0);
    await expect(banner).toBeInViewport();
    await expectNoPageOverflow(page);
    expect(mock.unmocked).toEqual([]);
  });

  test('the inactive tabpanel is hidden in both tab states', async ({ page }) => {
    await mockDelivery(page);
    const overviewPanel = page.locator('[role="tabpanel"]#app-panel-overview');
    const appsPanel = page.locator('[role="tabpanel"]#app-panel-apps');
    const routingPanel = page.locator('[role="tabpanel"]#app-panel-routing');

    await page.goto('/');
    await expect(overviewPanel).toBeVisible();
    await expect(appsPanel).toBeHidden();
    await expect(routingPanel).toBeHidden();

    await page.getByRole('tab', { name: 'Routing' }).click();
    await expect(routingPanel).toBeVisible();
    await expect(overviewPanel).toBeHidden();
    await expect(appsPanel).toBeHidden();
  });

  test('has no document-level horizontal overflow at 390px', async ({ page }) => {
    const longSnippet = 'upstream-error-'.repeat(40);
    // An app-owned row at 390px: a long app id stays on one line inside the Owner badge
    // (the table wrapper scrolls instead of the page), and the Delete and Disable confirms
    // (which carry the managed note) stay on one line too.
    const LONG_OWNER_APP_ID = 'a-very-long-app-identifier-for-an-owner-badge';
    const managedNote = `Managed by ${LONG_OWNER_APP_ID}'s deploy — operator edits are reverted on its next deploy.`;
    const mock = await mockDelivery(page, {
      destinations: [
        destinationWire({
          name: 'hook1',
          type: 'webhook',
          secrets: { url: 'https://hooks.example.com/****', signing_secret: '****' },
        }),
        destinationWire({
          name: 'ops_discord',
          type: 'discord',
          secrets: { webhook_url: 'https://discord.com/****' },
          ownerKind: 'app',
          ownerAppId: LONG_OWNER_APP_ID,
        }),
      ],
      routes: [
        routeWire({
          id: 1,
          destinations: ['hook1', 'ops_discord'],
          ownerKind: 'app',
          ownerAppId: LONG_OWNER_APP_ID,
        }),
      ],
      heartbeats: [
        heartbeatWire({
          id: 1,
          name: 'nightly_backup',
          ownerKind: 'app',
          ownerAppId: LONG_OWNER_APP_ID,
        }),
      ],
      deliveries: {
        dead: [
          deliveryWire({ id: 7 }),
          deliveryWire({ id: 8, targetKind: 'broadcast', destination: '@broadcast' }),
        ],
      },
      scheduled: [
        scheduledWire({ id: 'msg-1', key: `digest-${'x'.repeat(40)}` }),
        scheduledWire({ id: 'msg-2', key: 'announce-all', broadcast: true }),
      ],
      cancelError: { status: 503, message: 'delivery-service-unavailable-'.repeat(12) },
      attempts: {
        7: [
          {
            attempt_number: 1,
            outcome: 'http_error',
            status_code: 500,
            latency_ms: 812,
            error: null,
            response_snippet: longSnippet,
            started_at: TIMESTAMP,
          },
        ],
      },
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/#activity');
    const log = page.getByRole('region', { name: 'Delivery log' });
    await expect(log.getByText('Broadcast', { exact: true })).toBeVisible();
    await log.getByRole('button', { name: 'Actions for delivery 7', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Show attempts for delivery 7' }).click();
    await expect(log.getByText(longSnippet.trim())).toBeVisible();

    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth);

    // The Overview tab (status card plus Needs attention list) never widens the page either.
    await openTab({ page, name: 'Overview' });
    await expectNoPageOverflow(page);
    await openTab({ page, name: 'Activity' });

    // The table wrapper itself scrolls instead of the page.
    const wrapper = await page.locator('.delivery-log__scroll').evaluate((element) => ({
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
    }));
    expect(wrapper.scrollWidth).toBeGreaterThan(wrapper.clientWidth);

    // Pending sends scrolls inside its own wrapper too, and its sticky Actions
    // cell keeps Cancel send reachable without scrolling that wrapper.
    const pending = page.getByRole('region', { name: 'Pending sends' });
    const pendingWrapper = pending.locator('.pending-sends__scroll');
    await expect(pendingWrapper).toBeVisible();
    const pendingBox = await pendingWrapper.evaluate((element) => ({
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
      scrollLeft: element.scrollLeft,
    }));
    expect(pendingBox.scrollWidth).toBeGreaterThan(pendingBox.clientWidth);
    expect(pendingBox.scrollLeft).toBe(0);
    const trigger = pending.getByRole('button', { name: /^Cancel send digest-/ });
    await expect(trigger).toBeVisible();
    const triggerBox = await trigger.boundingBox();
    expect(triggerBox).not.toBeNull();
    expect(triggerBox?.x).toBeGreaterThanOrEqual(0);
    expect((triggerBox?.x ?? 0) + (triggerBox?.width ?? 0)).toBeLessThanOrEqual(390);
    await trigger.click();
    // The confirm is a body-level dialog, so the wrapper is not scrolled by opening it.
    const confirmCancel = page.getByRole('button', { name: /^Confirm cancel send digest-/ });
    await expect(confirmCancel).toBeVisible();
    expect(await pendingWrapper.evaluate((element) => element.scrollLeft)).toBe(0);

    // A long server error sits on one line in its own row under the item (the wrapper
    // scrolls to read it), so the pinned Actions cell keeps its width and Cancel send stays
    // reachable without scrolling.
    await confirmCancel.click();
    const rowError = pending.getByRole('alert');
    await expect(rowError).toContainText('Could not cancel: delivery-service-unavailable-');
    expect(await maxRenderedLines({ root: rowError })).toBe(1);
    const actionsCell = pending.locator('td.pending-sends__actions-cell').first();
    const cellBox = await actionsCell.boundingBox();
    expect(cellBox?.width ?? Infinity).toBeLessThanOrEqual(272);
    expect(await pendingWrapper.evaluate((element) => element.scrollLeft)).toBe(0);
    const retryBox = await trigger.boundingBox();
    expect((retryBox?.x ?? 0) + (retryBox?.width ?? 0)).toBeLessThanOrEqual(390);
    const after = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(after.scrollWidth).toBeLessThanOrEqual(after.clientWidth);

    // The app-owned destination's Delete confirm carries the managed note: its
    // controls stay at least 44px tall and the page still never scrolls sideways.
    await openTab({ page, name: 'Routing' });
    await expectNoPageOverflow(page);
    // The cell also carries its Owner badge on its second line.
    await expect(page.getByRole('cell', { name: /^ops_discord Owner: App · / })).toBeVisible();
    await expect(page.getByRole('cell', { name: 'alerts*', exact: true })).toBeVisible();
    const ownedRow = page
      .locator('.destinations__table tbody tr')
      .filter({ hasText: 'ops_discord' })
      .first();
    await expect(ownedRow.locator('.owner-badge--app')).toContainText(LONG_OWNER_APP_ID);
    // The long id never wraps inside its badge, so the badge stays a single pill.
    expect(await maxRenderedLines({ root: ownedRow.locator('.owner-badge--app') })).toBe(1);
    expect(
      await ownedRow
        .locator('.owner-badge--app')
        .evaluate((element) => getComputedStyle(element).whiteSpace),
    ).toBe('nowrap');
    expect(
      (await ownedRow.locator('.owner-badge--app').boundingBox())?.height ?? Infinity,
    ).toBeLessThan(30);
    // The row's only control is its kebab; the short owner note (the menu's first line) and
    // the Delete confirm that carries the long managed note live in the menu, so they cannot
    // widen the table or the page.
    const widthBefore = await page
      .locator('.destinations__scroll')
      .evaluate((element) => element.scrollWidth);
    const ownedMenu = await openRowMenu({ page, row: 'ops_discord' });
    await expect(ownedMenu.getByText('Edits are overridden on next deploy')).toBeVisible();
    await expect(ownedMenu.getByText(managedNote)).toHaveCount(0);
    await ownedMenu.getByRole('menuitem', { name: 'Delete ops_discord', exact: true }).click();
    const ownedConfirm = page.getByRole('dialog', { name: 'Delete destination?', exact: true });
    await expect(ownedConfirm).toContainText(managedNote);
    // The dialog is full screen with 44px controls.
    await expectFullScreenConfirm({
      page,
      dialog: ownedConfirm,
      buttons: ['Confirm delete ops_discord', 'Cancel Delete ops_discord'],
    });
    expect(await maxRenderedLines({ root: ownedRow })).toBe(1);
    expect(
      await page.locator('.destinations__scroll').evaluate((element) => element.scrollWidth),
    ).toBe(widthBefore);
    await page.keyboard.press('Escape');
    await expect(ownedConfirm).toBeHidden();
    // Same for the app-owned route's Delete confirm.
    const ownedRoute = page.locator('.routes__table tbody tr').first();
    const routeMenu = await openRowMenu({ page, row: 'route 1' });
    await expect(routeMenu.getByText('Edits are overridden on next deploy')).toBeVisible();
    await expect(routeMenu.getByText(managedNote)).toHaveCount(0);
    await routeMenu.getByRole('menuitem', { name: 'Delete route 1', exact: true }).click();
    const routeConfirm = page.getByRole('dialog', { name: 'Delete route?', exact: true });
    await expect(routeConfirm).toContainText(managedNote);
    await expectFullScreenConfirm({
      page,
      dialog: routeConfirm,
      buttons: ['Confirm delete route 1', 'Cancel Delete route 1'],
    });
    expect(await maxRenderedLines({ root: ownedRoute })).toBe(1);
    const afterConfirm = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(afterConfirm.scrollWidth).toBeLessThanOrEqual(afterConfirm.clientWidth);
    expect(mock.unmocked).toEqual([]);
  });

  test('destinations, routes and heartbeats at 1280px: the inline buttons read as bare verbs and the Actions cell fits with no sideways scroll, whatever the note, test result or error says', async ({
    page,
  }) => {
    const longReason =
      'receiver returned a non-retryable error: connection refused by the remote host after three attempts, giving up';
    const longError = `delete refused by the server: ${'upstream is unavailable, try again later. '.repeat(3)}`;
    const mock = await mockDelivery(page, {
      destinations: [
        destinationWire({
          name: 'hook1',
          type: 'webhook',
          secrets: { url: 'https://hooks.example.com/****', signing_secret: '****' },
        }),
        destinationWire({
          name: 'chores4irl_hook',
          type: 'webhook',
          ownerKind: 'app',
          ownerAppId: 'chores4irl',
        }),
        destinationWire({ name: 'mystery_hook', type: 'webhook', ownerKind: null }),
      ],
      routes: [
        routeWire({ id: 1, destinations: ['hook1'] }),
        routeWire({
          id: 2,
          appPattern: 'chores4irl',
          destinations: ['chores4irl_hook'],
          ownerKind: 'app',
          ownerAppId: 'chores4irl',
        }),
        routeWire({ id: 3, destinations: ['hook1'], ownerKind: null }),
      ],
      heartbeats: [
        heartbeatWire({ id: 1, name: 'nightly_backup' }),
        heartbeatWire({
          id: 2,
          appId: 'chores4irl',
          name: 'daily',
          ownerKind: 'app',
          ownerAppId: 'chores4irl',
        }),
        heartbeatWire({ id: 3, name: 'mystery', ownerKind: null }),
      ],
    });
    // A dead test delivery with a long reason, and a server error for each table's first delete.
    await page.route('**/delivery/v1/admin/messages**', async (route) => {
      if (route.request().method() !== 'POST') {
        await route.fallback();
        return;
      }
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({
          message: {
            message_id: 'b3a1c6f0-1111-4222-8333-444455556666',
            status: 'dead',
            deliveries: [
              {
                id: 1,
                destination: 'hook1',
                state: 'dead',
                dead_reason: longReason,
                attempt_count: 3,
                last_status_code: null,
                next_attempt_at: null,
                delivered_at: null,
              },
            ],
          },
        }),
      });
    });
    await page.route(
      /\/delivery\/v1\/admin\/(destinations\/hook1|routes\/1|heartbeats\/1)$/,
      async (route) => {
        if (route.request().method() !== 'DELETE') {
          await route.fallback();
          return;
        }
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: longError }),
        });
      },
    );

    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/#routing');

    const tables = [
      {
        name: 'Destinations',
        wrapper: page.locator('.destinations__scroll'),
        allowSideways: true,
        lines: '.destinations__sub, .destinations__result, .destinations__row-error',
        // Five inline buttons overflowed 1280px, so the Destinations actions are one kebab.
        kebab: 'hook1',
        firstRowVisible: ['Test', 'Edit', 'Replace URL', 'Disable', 'Delete'],
        firstRowNames: [
          'Send test to hook1',
          'Edit hook1',
          'Replace URL for hook1',
          'Disable hook1',
          'Delete hook1',
        ],
      },
      {
        name: 'Routes',
        wrapper: page.locator('.routes__scroll'),
        allowSideways: false,
        lines: '.routes__sub, .routes__row-error',
        kebab: null,
        firstRowVisible: ['Edit', 'Delete'],
        firstRowNames: ['Edit route 1', 'Delete route 1'],
      },
      {
        name: 'Heartbeats',
        wrapper: page.locator('.heartbeats__scroll'),
        allowSideways: false,
        lines: '.heartbeats__sub, .heartbeats__row-error',
        kebab: null,
        firstRowVisible: ['Edit', 'Pause', 'Delete'],
        firstRowNames: [
          'Edit urls4irl/nightly_backup',
          'Pause urls4irl/nightly_backup',
          'Delete urls4irl/nightly_backup',
        ],
      },
    ];
    for (const table of tables) {
      await openTab({ page, name: table.name === 'Heartbeats' ? 'Heartbeats' : 'Routing' });
      await expect(table.wrapper).toBeVisible();
      await table.wrapper.scrollIntoViewIfNeeded();
      // The row already names its object: each button shows the bare verb, and is still called
      // by the verb plus the object.
      const first = table.wrapper.locator('tbody tr').first().locator('button');
      if (table.kebab === null) {
        await expect(first).toHaveText(table.firstRowVisible);
        for (const [index, name] of table.firstRowNames.entries()) {
          await expect(first.nth(index)).toHaveAttribute('aria-label', name);
        }
      } else {
        // One kebab per row, no inline buttons; its menu holds the same verbs, each still named
        // by the verb plus the object.
        await expect(first).toHaveCount(1);
        await expect(first).toHaveAttribute('aria-label', `Actions for ${table.kebab}`);
        await expect(table.wrapper.locator('tbody .row-menu__trigger')).toHaveCount(3);
        await expect(table.wrapper.locator('tbody button:not(.row-menu__trigger)')).toHaveCount(0);
        const menu = await openRowMenu({ page, row: table.kebab });
        const items = menu.getByRole('menuitem');
        await expect(items).toHaveText(table.firstRowVisible);
        for (const [index, name] of table.firstRowNames.entries()) {
          await expect(items.nth(index)).toHaveAttribute('aria-label', name);
        }
        await page.keyboard.press('Escape');
        await expect(menu).toBeHidden();
      }
      // The owner note (an app-owned row's, and an unknown owner's) is a short single line,
      // fully visible: no ellipsis, no clipping, no `title` fallback. The Destinations notes
      // are the first line of each row's menu instead.
      const notes = table.wrapper.locator('.admin-table__note');
      if (table.kebab !== null) {
        await expect(notes).toHaveCount(0);
        for (const [row, note] of [
          ['chores4irl_hook', 'Edits are overridden on next deploy'],
          ['mystery_hook', 'Owner unknown — edits may be overridden'],
        ]) {
          const menu = await openRowMenu({ page, row });
          await expect(menu.locator('.row-menu__note')).toHaveText(note);
          await page.keyboard.press('Escape');
          await expect(menu).toBeHidden();
        }
      } else {
        await expect(notes).toHaveCount(2);
        await expect(notes.nth(0)).toHaveText('Edits are overridden on next deploy');
        await expect(notes.nth(1)).toHaveText('Owner unknown — edits may be overridden');
      }
      for (const note of await notes.all()) {
        await expect(note).not.toHaveAttribute('title', /.+/);
        const shown = await note.evaluate((element) => ({
          textOverflow: getComputedStyle(element).textOverflow,
          whiteSpace: getComputedStyle(element).whiteSpace,
          scrollWidth: element.scrollWidth,
          clientWidth: element.clientWidth,
        }));
        expect(shown.textOverflow).not.toBe('ellipsis');
        expect(shown.whiteSpace).toBe('nowrap');
        expect(shown.scrollWidth).toBeLessThanOrEqual(shown.clientWidth);
      }
      await expect
        .poll(
          () =>
            actionsFitViolations({
              wrapper: table.wrapper,
              extraLines: table.lines,
              allowSideways: table.allowSideways,
            }),
          { message: `${table.name} idle` },
        )
        .toEqual([]);
    }

    // A long test result (under the Destinations status) and a long error under Delete never
    // wrap: they widen the table, so the wrapper (never the page) scrolls sideways to read them,
    // while every button stays inside its cell.
    await openTab({ page, name: 'Routing' });
    const testMenu = await openRowMenu({ page, row: 'hook1' });
    await testMenu.getByRole('menuitem', { name: 'Send test to hook1', exact: true }).click();
    await expect(page.getByText(longReason)).toBeVisible();
    await expect
      .poll(
        () =>
          actionsFitViolations({
            wrapper: tables[0].wrapper,
            extraLines: tables[0].lines,
            allowSideways: true,
          }),
        { message: 'Destinations with a long test result' },
      )
      .toEqual([]);
    await expectNoPageOverflow(page);
    for (const [index, table] of tables.entries()) {
      const target = ['hook1', 'route 1', 'urls4irl/nightly_backup'][index];
      await openTab({ page, name: table.name === 'Heartbeats' ? 'Heartbeats' : 'Routing' });
      if (table.kebab === null) {
        await table.wrapper.getByRole('button', { name: `Delete ${target}`, exact: true }).click();
      } else {
        const deleteMenu = await openRowMenu({ page, row: target });
        await deleteMenu.getByRole('menuitem', { name: `Delete ${target}`, exact: true }).click();
      }
      // Every table confirms in a body-level dialog.
      await page
        .getByRole('dialog')
        .getByRole('button', { name: `Confirm delete ${target}`, exact: true })
        .click();
      if (table.kebab === null) {
        await expect(table.wrapper.getByText(longError.trim())).toBeVisible();
      } else {
        // The error is flagged on the kebab and read in the menu.
        await expect(rowKebab({ page, row: target })).toHaveAttribute('data-has-error', 'true');
        const errorMenu = await openRowMenu({ page, row: target });
        await expect(errorMenu.locator('.row-menu__error')).toHaveText(longError.trim());
        await page.keyboard.press('Escape');
        await expect(errorMenu).toBeHidden();
      }
      await expect
        .poll(
          () =>
            actionsFitViolations({
              wrapper: table.wrapper,
              extraLines: table.lines,
              allowSideways: true,
            }),
          { message: `${table.name} with a long row error` },
        )
        .toEqual([]);
      await expectNoPageOverflow(page);
    }
    expect(mock.unmocked).toEqual([]);
  });

  // Every row confirm opens a body-level dialog, so the open confirm never changes a table's
  // width and nothing in the row steps aside.
  const CONFIRM_SEED: DeliveryMockSeed = {
    destinations: [
      destinationWire({
        name: 'hook1',
        type: 'webhook',
        secrets: { url: 'https://hooks.example.com/****', signing_secret: '****' },
      }),
      destinationWire({
        name: 'chores4irl_hook',
        type: 'webhook',
        ownerKind: 'app',
        ownerAppId: 'chores4irl',
      }),
      destinationWire({ name: 'mystery_hook', type: 'webhook', ownerKind: null }),
      destinationWire({ name: 'off_hook', type: 'webhook', enabled: false }),
    ],
    routes: [
      routeWire({ id: 1, destinations: ['hook1'] }),
      routeWire({
        id: 2,
        appPattern: 'chores4irl',
        destinations: ['chores4irl_hook'],
        ownerKind: 'app',
        ownerAppId: 'chores4irl',
      }),
      routeWire({ id: 3, destinations: ['hook1'], ownerKind: null }),
    ],
    heartbeats: [
      heartbeatWire({ id: 1, name: 'nightly_backup' }),
      heartbeatWire({
        id: 2,
        appId: 'chores4irl',
        name: 'daily',
        ownerKind: 'app',
        ownerAppId: 'chores4irl',
      }),
      heartbeatWire({ id: 3, name: 'mystery', ownerKind: null }),
      heartbeatWire({ id: 4, name: 'stopped', paused: true }),
    ],
    identityRequests: [
      identityRequestWire({ id: 1, appId: 'urls4irl' }),
      identityRequestWire({ id: 2, appId: 'chores4irl' }),
    ],
    identityBindings: [
      identityBindingWire({
        appId: 'tasktracker',
        keys: [identityKeyWire({ id: 11, appId: 'tasktracker', hint: 'dak_7Q2m' })],
      }),
      identityBindingWire({ appId: 'notifier' }),
    ],
    scheduled: [scheduledWire({ id: 'msg-1', key: 'digest-1' })],
  };

  // Every row confirm is a modal dialog (body-level portal), not inline.
  interface DialogCase {
    label: string;
    trigger: string;
    title: string;
    itemLabel: string;
    itemValue: string;
    confirm: string;
    cancel: string;
    mutation: RegExp;
    /** The row whose kebab menu holds the trigger, when the table keeps its actions there. */
    kebabRow?: string;
  }

  const DIALOG_CASES: DialogCase[] = [
    {
      label: 'destinations Delete (app-owned)',
      trigger: 'Delete chores4irl_hook',
      title: 'Delete destination?',
      itemLabel: 'Destination',
      itemValue: 'chores4irl_hook',
      confirm: 'Confirm delete chores4irl_hook',
      cancel: 'Cancel Delete chores4irl_hook',
      mutation: /^DELETE \/delivery\/v1\/admin\/destinations\/chores4irl_hook$/,
      kebabRow: 'chores4irl_hook',
    },
    {
      label: 'destinations Disable (unknown owner)',
      trigger: 'Disable mystery_hook',
      title: 'Disable destination?',
      itemLabel: 'Destination',
      itemValue: 'mystery_hook',
      confirm: 'Confirm disable mystery_hook',
      cancel: 'Cancel Disable mystery_hook',
      mutation: /^PATCH \/delivery\/v1\/admin\/destinations\/mystery_hook$/,
      kebabRow: 'mystery_hook',
    },
    {
      label: 'destinations Delete (disabled destination)',
      trigger: 'Delete off_hook',
      title: 'Delete destination?',
      itemLabel: 'Destination',
      itemValue: 'off_hook',
      confirm: 'Confirm delete off_hook',
      cancel: 'Cancel Delete off_hook',
      mutation: /^DELETE \/delivery\/v1\/admin\/destinations\/off_hook$/,
      kebabRow: 'off_hook',
    },
    {
      label: 'routes Delete (app-owned)',
      trigger: 'Delete route 2',
      title: 'Delete route?',
      itemLabel: 'Route',
      itemValue: 'route 2',
      confirm: 'Confirm delete route 2',
      cancel: 'Cancel Delete route 2',
      mutation: /^DELETE \/delivery\/v1\/admin\/routes\/2$/,
    },
    {
      label: 'heartbeats Pause (app-owned)',
      trigger: 'Pause chores4irl/daily',
      title: 'Pause check?',
      itemLabel: 'Check',
      itemValue: 'chores4irl/daily',
      confirm: 'Confirm pause chores4irl/daily',
      cancel: 'Keep running chores4irl/daily',
      mutation: /^POST \/delivery\/v1\/admin\/heartbeats\/2\/pause$/,
    },
    {
      label: 'heartbeats Delete (app-owned)',
      trigger: 'Delete chores4irl/daily',
      title: 'Delete check?',
      itemLabel: 'Check',
      itemValue: 'chores4irl/daily',
      confirm: 'Confirm delete chores4irl/daily',
      cancel: 'Cancel Delete chores4irl/daily',
      mutation: /^DELETE \/delivery\/v1\/admin\/heartbeats\/2$/,
    },
    {
      label: 'heartbeats Delete (paused check)',
      trigger: 'Delete urls4irl/stopped',
      title: 'Delete check?',
      itemLabel: 'Check',
      itemValue: 'urls4irl/stopped',
      confirm: 'Confirm delete urls4irl/stopped',
      cancel: 'Cancel Delete urls4irl/stopped',
      mutation: /^DELETE \/delivery\/v1\/admin\/heartbeats\/4$/,
    },
    {
      label: 'app identity requests Reject',
      trigger: 'Reject identity request for chores4irl',
      title: 'Reject identity request?',
      itemLabel: 'App',
      itemValue: 'chores4irl',
      confirm: 'Confirm reject identity request for chores4irl',
      cancel: 'Cancel reject identity request for chores4irl',
      mutation: /^POST \/delivery\/v1\/admin\/app-identity\/requests\/2\/reject$/,
    },
    {
      label: 'app identity bindings Unbind',
      trigger: 'Unbind notifier',
      title: 'Unbind app?',
      itemLabel: 'App',
      itemValue: 'notifier',
      confirm: 'Confirm unbind notifier',
      cancel: 'Cancel unbind notifier',
      mutation: /^DELETE \/delivery\/v1\/admin\/app-identity\/bindings\/notifier$/,
    },
    {
      label: 'app identity keys Revoke',
      trigger: 'Revoke key dak_7Q2m for tasktracker',
      title: 'Revoke key?',
      itemLabel: 'Key',
      itemValue: 'dak_7Q2m for tasktracker',
      confirm: 'Confirm revoke key dak_7Q2m for tasktracker',
      cancel: 'Cancel revoke key dak_7Q2m for tasktracker',
      mutation: /^POST \/delivery\/v1\/admin\/app-identity\/keys\/11\/revoke$/,
    },
    {
      label: 'pending sends Cancel send',
      trigger: 'Cancel send digest-1',
      title: 'Cancel scheduled send?',
      itemLabel: 'Send key',
      itemValue: 'digest-1',
      confirm: 'Confirm cancel send digest-1',
      cancel: 'Keep send digest-1',
      mutation: /^DELETE \/delivery\/v1\/admin\/scheduled-messages\/msg-1$/,
    },
  ];

  /** The tab hash holding a dialog case's table, by its label's leading words. */
  function dialogHash(label: string): string {
    if (label.startsWith('heartbeats')) {
      return 'heartbeats';
    }
    if (label.startsWith('app identity')) {
      return 'apps';
    }
    if (label.startsWith('pending sends')) {
      return 'activity';
    }
    return 'routing';
  }

  for (const dialogCase of DIALOG_CASES) {
    test(`${dialogCase.label} at 1280px: the dialog names the action and item, all four exits close it with no mutation, Confirm fires once`, async ({
      page,
    }) => {
      const mock = await mockDelivery(page, CONFIRM_SEED);
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.goto(`/#${dialogHash(dialogCase.label)}`);

      // Destination actions live in the row's kebab menu: the menu item opens the dialog and
      // focus comes back to the kebab.
      const trigger =
        dialogCase.kebabRow === undefined
          ? page.getByRole('button', { name: dialogCase.trigger, exact: true })
          : rowKebab({ page, row: dialogCase.kebabRow });
      await expect(trigger).toBeVisible();
      await trigger.scrollIntoViewIfNeeded();
      const dialog = page.getByRole('dialog');
      const row = page.locator('tbody tr').filter({ has: trigger });
      const rowButtonCount = await row.getByRole('button').count();

      const open = async () => {
        if (dialogCase.kebabRow === undefined) {
          await trigger.click();
        } else {
          const menu = await openRowMenu({ page, row: dialogCase.kebabRow });
          await menu.getByRole('menuitem', { name: dialogCase.trigger, exact: true }).click();
        }
        await expect(dialog).toBeVisible();
        await expect(dialog.getByRole('heading', { name: dialogCase.title })).toBeVisible();
        await expect(dialog.locator('.modal__item')).toContainText(dialogCase.itemLabel);
        await expect(dialog.locator('.modal__item')).toContainText(dialogCase.itemValue);
        await expect(
          dialog.getByRole('button', { name: dialogCase.cancel, exact: true }),
        ).toBeFocused();
        // Nothing in the row steps aside while the dialog is open.
        await expect(row.getByRole('button', { includeHidden: true })).toHaveCount(rowButtonCount);
        for (const button of await row.getByRole('button', { includeHidden: true }).all()) {
          await expect(button).toBeVisible();
        }
      };
      const expectClosed = async () => {
        await expect(dialog).toHaveCount(0);
        await expect(trigger).toBeFocused();
        expect(mock.mutations).toEqual([]);
      };

      await open();
      await dialog.getByRole('button', { name: dialogCase.cancel, exact: true }).click();
      await expectClosed();

      await open();
      await dialog.getByRole('button', { name: 'Close', exact: true }).click();
      await expectClosed();

      await open();
      await page.keyboard.press('Escape');
      await expectClosed();

      await open();
      await page.locator('.modal__backdrop').click({ position: { x: 5, y: 5 } });
      await expectClosed();

      // Confirm runs the action exactly once.
      await open();
      await dialog.getByRole('button', { name: dialogCase.confirm, exact: true }).click();
      await expect(dialog).toHaveCount(0);
      await expect
        .poll(() =>
          mock.mutations.filter((request) =>
            dialogCase.mutation.test(`${request.method} ${request.pathname}`),
          ),
        )
        .toHaveLength(1);
      // A late duplicate would land within a frame or two of the first request.
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
      expect(mock.mutations).toHaveLength(1);
      expect(mock.unmocked).toEqual([]);
    });
  }

  for (const { label, width, height, maxLeadShare, scrolls } of [
    // Just above the narrow breakpoint (30rem): the roomy layout with its inline buttons, in the
    // least room it ever gets, so the pinned first column really competes with the actions.
    // (`maxLeadShare` restates the column's cap, 60% of the wrapper or 32rem, plus rounding;
    // the point of this test is the actions' visibility beside it, not the cap.)
    // (The inline buttons read as bare verbs, so their cluster is narrow: only a viewport this
    // close to the breakpoint still leaves a row wider than what is left of the wrapper.)
    { label: '490px', width: 490, height: 1000, maxLeadShare: 0.62, scrolls: true },
    { label: 'desktop', width: 1280, height: 900, maxLeadShare: 0.45, scrolls: false },
  ]) {
    test(`admin tables: row actions stay fully visible clear of the pinned column at both scroll ends and under Tab at ${label}`, async ({
      page,
    }) => {
      const longName = `very_long_identifier_${'very_long_identifier_'.repeat(3)}`;
      const mock = await mockDelivery(page, {
        destinations: [
          destinationWire({
            name: 'hook1',
            type: 'webhook',
            secrets: { url: 'https://hooks.example.com/****', signing_secret: '****' },
          }),
          destinationWire({
            name: 'ops_discord',
            type: 'discord',
            ownerKind: 'app',
            ownerAppId: 'chores4irl',
          }),
          // (A destination's own buttons carry its name, so its name stays short.)
          destinationWire({ name: 'family_ntfy_relay', type: 'ntfy' }),
        ],
        routes: [
          routeWire({ id: 1, destinations: ['hook1', 'ops_discord'] }),
          routeWire({
            id: 2,
            appPattern: 'chores4irl',
            destinations: ['ops_discord'],
            ownerKind: 'app',
            ownerAppId: 'chores4irl',
          }),
          routeWire({ id: 3, appPattern: longName, destinations: ['hook1'] }),
        ],
        heartbeats: [
          heartbeatWire({ id: 1, name: 'nightly_backup' }),
          heartbeatWire({ id: 2, name: 'reaper', paused: true }),
          heartbeatWire({
            id: 3,
            appId: 'chores4irl',
            name: 'owned',
            ownerKind: 'app',
            ownerAppId: 'chores4irl',
          }),
          heartbeatWire({ id: 4, name: 'mystery', ownerKind: null }),
          heartbeatWire({ id: 5, name: longName }),
        ],
        identityRequests: [
          identityRequestWire({ id: 1, appId: 'urls4irl' }),
          identityRequestWire({ id: 2, appId: 'oldapp', status: 'rejected' }),
          identityRequestWire({ id: 3, appId: 'mystery', status: 'weird' }),
          identityRequestWire({ id: 4, appId: longName }),
        ],
        identityBindings: [
          identityBindingWire({
            appId: 'tasktracker',
            keys: [
              identityKeyWire({ id: 11, appId: 'tasktracker', hint: 'dak_7Q2m' }),
              identityKeyWire({ id: 13, appId: 'tasktracker', hint: 'dak_a1Zx', state: 'revoked' }),
            ],
          }),
          identityBindingWire({
            appId: longName,
            keys: [identityKeyWire({ id: 21, appId: longName, hint: 'dak_9Zz9' })],
          }),
        ],
      });

      await page.setViewportSize({ width, height });
      await page.goto('/#routing');
      const wrappers = [
        page.locator('.destinations__scroll'),
        page.locator('.routes__scroll'),
        page.locator('.heartbeats__scroll'),
        page.locator('.app-identities__scroll').nth(0),
        page.locator('.app-identities__scroll').nth(1),
      ];
      let wholeRows = 0;
      let clippedRows = 0;
      for (const [wrapperIndex, wrapper] of wrappers.entries()) {
        // Destinations and routes are on Routing, Heartbeats on its own tab, identities on Apps.
        await openTab({ page, name: tabOfWrapper(wrapperIndex) });
        await expect(wrapper).toBeVisible();
        await wrapper.scrollIntoViewIfNeeded();
        // The trailing cell of every row and of the title row is the shared Actions cell
        // (what trailing-aligns its controls).
        expect(
          await wrapper.evaluate(
            (scroller, cellSelector) =>
              Array.from(scroller.querySelectorAll(`${cellSelector}, thead th:last-child`)).filter(
                (cell) => !cell.classList.contains('admin-table__actions'),
              ).length,
            ACTIONS_CELL,
          ),
        ).toBe(0);
        // Scrolled all the way along, every Actions button and pill lies wholly right of the
        // pinned column (the row's start may be scrolled away, never its controls) ...
        const name = await wrapper.getAttribute('class');
        const sizes = await wrapper.evaluate((element) => ({
          scrollWidth: element.scrollWidth,
          clientWidth: element.clientWidth,
        }));
        if (scrolls) {
          // The wrapper really scrolls sideways, so "the end" differs from "the start".
          expect(sizes.scrollWidth, `${name} scrolls`).toBeGreaterThan(sizes.clientWidth);
        }
        const end = await pinnedLayoutViolations({ wrapper, position: 'end', maxLeadShare });
        expect.soft(end.violations, `${name} at the end`).toEqual([]);
        wholeRows += end.whole;
        clippedRows += end.clipped;
        // ... and scrolled back, the pinned column is wholly visible and not over-wide.
        const start = await pinnedLayoutViolations({ wrapper, position: 'start', maxLeadShare });
        expect.soft(start.violations, `${name} at the start`).toEqual([]);
        // Keyboard focus on any button (Revoke in the Keys column too) scrolls it fully clear
        // of the pinned column.
        const focus = await focusedActionViolations({ page, wrapper });
        expect.soft(focus.violations, `${name} under focus`).toEqual([]);
        expect(focus.checks, `${name} focus checks ran`).toBeGreaterThan(0);
        await expectNoPageOverflow(page);
      }
      // Both judgements really ran: rows whose cluster fits beside the pinned column (every
      // control wholly visible) and, on a phone, rows whose cluster is wider than what is
      // left (judged by the trailing control).
      expect(wholeRows).toBeGreaterThan(0);
      if (scrolls) {
        expect(clippedRows).toBeGreaterThan(0);
      }

      // The Revoke buttons sit in the Keys column (not the last): reachable by scrolling.
      const identities = page.getByRole('region', { name: 'App identities' });
      for (const name of [
        'Revoke key dak_7Q2m for tasktracker',
        `Revoke key dak_9Zz9 for ${longName}`,
      ]) {
        await expectReachableByScrolling({
          wrapper: wrappers[4],
          control: identities.getByRole('button', { name, exact: true }),
        });
      }
      expect(mock.unmocked).toEqual([]);
    });
  }
});
