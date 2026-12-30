import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

import { reminderSummaryWire } from './support/adminMocks';
import type { Json, RemindersSeed } from './support/adminMocks';
import { APP, openReminders } from './support/reminders';

/**
 * These specs drive the mock itself: a PATCH or GET issued from the page goes through the
 * `page.route` handler (a node-side `page.request` would not), lands in `mock.mutations` and is
 * answered like the Go handler, independent of the reminders UI.
 */

interface MockAnswer {
  status: number;
  body: Json;
}

const BOUNDS = { min: 1, max: 1000 };

function settingsPath(appId: string): string {
  return `/delivery/v1/admin/reminders/apps/${encodeURIComponent(appId)}/settings`;
}

/** A PATCH from inside the page; a network failure answers `{ status: 0, body: {} }`. */
async function patchSettings({
  page,
  appId = APP,
  body,
}: {
  page: Page;
  appId?: string;
  body: unknown;
}): Promise<MockAnswer> {
  return page.evaluate(
    async ({ path, payload }) => {
      try {
        const response = await fetch(path, {
          method: 'PATCH',
          headers: { 'X-Requested-With': 'admin-ui', 'Content-Type': 'application/json' },
          body: typeof payload === 'string' ? payload : JSON.stringify(payload),
        });
        return { status: response.status, body: (await response.json()) as Json };
      } catch {
        return { status: 0, body: {} };
      }
    },
    { path: settingsPath(appId), payload: body },
  );
}

async function getSummary({
  page,
  appId = APP,
}: {
  page: Page;
  appId?: string;
}): Promise<MockAnswer> {
  return page.evaluate(
    async (path) => {
      const response = await fetch(path, { headers: { 'X-Requested-With': 'admin-ui' } });
      return { status: response.status, body: (await response.json()) as Json };
    },
    settingsPath(appId).replace(/\/settings$/, ''),
  );
}

function seedWith({
  summaryOptions,
  extra,
}: {
  summaryOptions: Parameters<typeof reminderSummaryWire>[0];
  extra: RemindersSeed;
}) {
  return { summary: reminderSummaryWire(summaryOptions), ...extra };
}

function settingsOf(answer: MockAnswer): Json {
  return answer.body.settings as Json;
}

test.describe('Reminders mock: settings PATCH', () => {
  test('answers 400 for no key, a non-boolean paused, an invalid cap and a non-JSON body', async ({
    page,
  }) => {
    const { mock } = await openReminders({
      page,
      seed: seedWith({ summaryOptions: { appId: APP, capBounds: BOUNDS }, extra: {} }),
    });
    const empty = await patchSettings({ page, body: {} });
    expect(empty).toEqual({
      status: 400,
      body: { error: 'at least one of paused, cap_override is required' },
    });
    const badPaused = await patchSettings({ page, body: { paused: 'yes' } });
    expect(badPaused).toEqual({ status: 400, body: { error: 'invalid paused' } });
    const badCap = await patchSettings({ page, body: { cap_override: 2.5 } });
    expect(badCap).toEqual({ status: 400, body: { error: 'invalid cap_override' } });
    const nonJson = await patchSettings({ page, body: 'not json{' });
    expect(nonJson).toEqual({ status: 400, body: { error: 'invalid JSON body' } });
    expect(mock.mutations).toHaveLength(4);
    expect(mock.mutations[3].body).toBe('not json{');
    expect(mock.unmocked).toEqual([]);
  });

  test('answers 404 unknown_app only for an app seeded unknownApp', async ({ page }) => {
    const { mock } = await openReminders({ page, seed: { unknownApp: true } });
    const answer = await patchSettings({ page, body: { paused: true } });
    expect(answer).toEqual({ status: 404, body: { error: 'unknown app', code: 'unknown_app' } });
    expect(mock.mutations).toHaveLength(1);
    expect(mock.unmocked).toEqual([]);
  });

  test('answers 422 no_catalog for an unseeded app and 200 for its pause', async ({ page }) => {
    const { mock } = await openReminders({ page, seed: {} });
    const capAnswer = await patchSettings({
      page,
      appId: 'unseeded_app',
      body: { cap_override: 5 },
    });
    expect(capAnswer).toEqual({
      status: 422,
      body: { error: 'app has no reminders catalog', code: 'no_catalog' },
    });
    const pauseAnswer = await patchSettings({
      page,
      appId: 'unseeded_app',
      body: { paused: true },
    });
    expect(pauseAnswer.status).toBe(200);
    expect(settingsOf(pauseAnswer).paused).toBe(true);
    expect(mock.mutations).toHaveLength(2);
    expect(mock.unmocked).toEqual([]);
  });

  test('answers 422 cap_out_of_range, then 200 and a summary that reflects the cap', async ({
    page,
  }) => {
    const { mock } = await openReminders({
      page,
      seed: seedWith({ summaryOptions: { appId: APP, capBounds: BOUNDS }, extra: {} }),
    });
    const tooBig = await patchSettings({ page, body: { cap_override: 5000 } });
    expect(tooBig).toEqual({
      status: 422,
      body: { error: 'cap_override out of range', code: 'cap_out_of_range' },
    });
    const tooSmall = await patchSettings({ page, body: { cap_override: 0 } });
    expect(tooSmall.status).toBe(422);
    const saved = await patchSettings({ page, body: { cap_override: 7 } });
    expect(saved.status).toBe(200);
    expect(settingsOf(saved)).toEqual({
      paused: false,
      cap_override: 7,
      effective_cap: 7,
      cap_source: 'override',
      cap_bounds: BOUNDS,
    });
    const summary = await getSummary({ page });
    expect(settingsOf(summary).effective_cap).toBe(7);
    expect(settingsOf(summary).cap_source).toBe('override');
    expect(settingsOf(summary).cap_override).toBe(7);
    expect(mock.mutations).toHaveLength(3);
    expect(mock.unmocked).toEqual([]);
  });

  test('applies pause and resume and leaves the cap alone', async ({ page }) => {
    const { mock } = await openReminders({
      page,
      seed: seedWith({
        summaryOptions: {
          appId: APP,
          capBounds: BOUNDS,
          capOverride: 9,
          effectiveCap: 9,
          capSource: 'override',
        },
        extra: {},
      }),
    });
    const paused = await patchSettings({ page, body: { paused: true } });
    expect(settingsOf(paused).paused).toBe(true);
    expect(settingsOf(paused).cap_override).toBe(9);
    expect(settingsOf(await getSummary({ page })).paused).toBe(true);
    const resumed = await patchSettings({ page, body: { paused: false } });
    expect(settingsOf(resumed).paused).toBe(false);
    expect(mock.unmocked).toEqual([]);
  });

  test('starts from a seeded cap override and clears it to the catalogCap', async ({ page }) => {
    const { mock } = await openReminders({
      page,
      seed: seedWith({
        summaryOptions: {
          appId: APP,
          capBounds: BOUNDS,
          capOverride: 7,
          effectiveCap: 7,
          capSource: 'override',
        },
        extra: { catalogCap: 40 },
      }),
    });
    const before = settingsOf(await getSummary({ page }));
    expect(before.cap_override).toBe(7);
    expect(before.cap_source).toBe('override');
    const cleared = await patchSettings({ page, body: { cap_override: null } });
    expect(cleared.status).toBe(200);
    expect(settingsOf(cleared)).toEqual({
      paused: false,
      cap_override: null,
      effective_cap: 40,
      cap_source: 'catalog',
      cap_bounds: BOUNDS,
    });
    const after = settingsOf(await getSummary({ page }));
    expect(after.effective_cap).toBe(40);
    expect(after.cap_source).toBe('catalog');
    expect(mock.mutations).toHaveLength(1);
    expect(mock.unmocked).toEqual([]);
  });

  test('clearing an override with no catalog restores the built-in default', async ({ page }) => {
    const { mock } = await openReminders({
      page,
      seed: seedWith({
        summaryOptions: { appId: APP, capOverride: 7, effectiveCap: 7, capSource: 'override' },
        extra: {},
      }),
    });
    const cleared = await patchSettings({ page, body: { cap_override: null } });
    expect(cleared.status).toBe(200);
    expect(settingsOf(cleared).effective_cap).toBe(100);
    expect(settingsOf(cleared).cap_source).toBe('default');
    expect(mock.unmocked).toEqual([]);
  });

  test('a failing PATCH changes nothing, then later ones succeed', async ({ page }) => {
    const seeded = seedWith({
      summaryOptions: { appId: APP, capBounds: BOUNDS },
      extra: {
        settingsFailCount: 1,
        settingsStatus: 503,
        settingsError: 'reminders unavailable',
      },
    });
    const { mock } = await openReminders({ page, seed: seeded });
    const failed = await patchSettings({ page, body: { cap_override: 7 } });
    expect(failed.status).toBe(503);
    expect(failed.body.error).toBe('reminders unavailable');
    const summary = await getSummary({ page });
    expect(summary.body).toEqual(seeded.summary);
    const ok = await patchSettings({ page, body: { cap_override: 7 } });
    expect(ok.status).toBe(200);
    expect(mock.mutations).toHaveLength(2);
    expect(mock.unmocked).toEqual([]);
  });

  test('an aborted PATCH is a network failure and changes nothing', async ({ page }) => {
    const seeded = seedWith({
      summaryOptions: { appId: APP, capBounds: BOUNDS },
      extra: { settingsAbort: true },
    });
    const { mock } = await openReminders({ page, seed: seeded });
    const aborted = await patchSettings({ page, body: { paused: true } });
    expect(aborted.status).toBe(0);
    const summary = await getSummary({ page });
    expect(summary.body).toEqual(seeded.summary);
    expect(mock.mutations).toHaveLength(1);
    expect(mock.unmocked).toEqual([]);
  });
});
