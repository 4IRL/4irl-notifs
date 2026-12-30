import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from './client';
import {
  createDeliveryApiClient,
  remindersErrorKind,
  remindersFiresErrorKind,
  remindersSettingsErrorKind,
} from './deliveryClient';

describe('delivery api client: reminders reads', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
  });

  function jsonResponse({ status = 200, body }: { status?: number; body: unknown }): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  function makeClient() {
    return createDeliveryApiClient({ baseUrl: 'https://admin.test/', fetchImpl: fetchMock });
  }

  function lastCall(): { url: string; method: string | undefined } {
    const [url, init] = fetchMock.mock.calls[fetchMock.mock.calls.length - 1] as [
      string,
      RequestInit,
    ];
    return { url, method: init.method };
  }

  const summaryBody = {
    app_id: 'dates',
    catalog_exists: true,
    settings: {
      paused: false,
      cap_override: 3,
      effective_cap: 3,
      cap_source: 'override',
      cap_bounds: { min: 1, max: 10 },
    },
    loop: { enabled: true, last_run_at: '2026-12-29T10:00:00Z', stale: false },
    counts: { groups: 2, items: 5, preferences: 4 },
    fallbacks: { window_days: 7, by_person: { aaaaaaaaaaaaaaaa: 2 } },
  };

  describe('getRemindersSummary', () => {
    it('GETs the encoded app path and maps every field', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ body: summaryBody }));
      const summary = await makeClient().getRemindersSummary({ appId: 'a/b' });
      expect(lastCall()).toEqual({
        url: 'https://admin.test/delivery/v1/admin/reminders/apps/a%2Fb',
        method: 'GET',
      });
      expect(summary).toEqual({
        appId: 'dates',
        catalogExists: true,
        settings: {
          paused: false,
          capOverride: 3,
          effectiveCap: 3,
          capSource: 'override',
          capBounds: { min: 1, max: 10 },
        },
        loop: { enabled: true, lastRunAt: '2026-12-29T10:00:00Z', stale: false },
        counts: { groups: 2, items: 5, preferences: 4 },
        fallbacks: { windowDays: 7, byPerson: { aaaaaaaaaaaaaaaa: 2 } },
      });
    });

    it('maps the null branches', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({
          body: {
            ...summaryBody,
            settings: {
              paused: true,
              cap_override: null,
              effective_cap: 5,
              cap_source: 'default',
              cap_bounds: null,
            },
            loop: { enabled: false, last_run_at: null, stale: true },
            fallbacks: { window_days: 7, by_person: null },
          },
        }),
      );
      const summary = await makeClient().getRemindersSummary({ appId: 'dates' });
      expect(summary.settings.capOverride).toBeNull();
      expect(summary.settings.capBounds).toBeNull();
      expect(summary.loop.lastRunAt).toBeNull();
      expect(summary.fallbacks.byPerson).toEqual({});
    });

    const settings = summaryBody.settings;
    const bad: Array<[string, unknown]> = [
      ['null body', null],
      ['array body', []],
      ['non-boolean paused', { ...summaryBody, settings: { ...settings, paused: 'no' } }],
      ['non-boolean catalog_exists', { ...summaryBody, catalog_exists: 1 }],
      ['non-boolean loop.enabled', { ...summaryBody, loop: { enabled: 1, stale: false } }],
      ['non-boolean loop.stale', { ...summaryBody, loop: { enabled: true, stale: null } }],
      ['unknown cap_source', { ...summaryBody, settings: { ...settings, cap_source: 'x' } }],
      ['fractional count', { ...summaryBody, counts: { groups: 1.5, items: 0, preferences: 0 } }],
      ['negative count', { ...summaryBody, counts: { groups: -1, items: 0, preferences: 0 } }],
      [
        'fractional effective_cap',
        { ...summaryBody, settings: { ...settings, effective_cap: 2.5 } },
      ],
      [
        'fractional window_days',
        { ...summaryBody, fallbacks: { window_days: 7.5, by_person: {} } },
      ],
      ['bad cap_bounds', { ...summaryBody, settings: { ...settings, cap_bounds: { min: 1 } } }],
      ['string cap_bounds', { ...summaryBody, settings: { ...settings, cap_bounds: 'x' } }],
      ['array by_person', { ...summaryBody, fallbacks: { window_days: 7, by_person: [] } }],
    ];
    it.each(bad)('rejects %s as malformed', async (_label, body) => {
      fetchMock.mockResolvedValue(jsonResponse({ body }));
      await expect(makeClient().getRemindersSummary({ appId: 'dates' })).rejects.toThrow(
        'malformed response',
      );
    });
  });

  describe('list routes', () => {
    it('groups: path, no query, mapping and cursor passthrough', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({
          body: {
            groups: [
              {
                group_key: 'g1',
                label: 'Group',
                zone: null,
                members: ['aaaaaaaaaaaaaaaa'],
                destinations: [{ destination_id: 4, name: null, status: 'active' }],
              },
            ],
            next_cursor: 'c2',
          },
        }),
      );
      const page = await makeClient().listReminderGroups({ appId: 'dates' });
      expect(lastCall()).toEqual({
        url: 'https://admin.test/delivery/v1/admin/reminders/apps/dates/groups',
        method: 'GET',
      });
      expect(page).toEqual({
        rows: [
          {
            groupKey: 'g1',
            label: 'Group',
            zone: null,
            members: ['aaaaaaaaaaaaaaaa'],
            destinations: [{ destinationId: 4, name: null, status: 'active' }],
          },
        ],
        nextCursor: 'c2',
      });
    });

    it('items: maps every field including null branches', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({
          body: {
            items: [
              {
                item_id: 'i1',
                type: 'digest',
                group_key: 'g1',
                label: 'L',
                url: null,
                actor: null,
                audience: null,
                zone: 'America/Los_Angeles',
                stage_epoch: 2,
                expires_at: '2026-12-30T00:00:00Z',
                stages: [{ stage: 'lookahead', at: '2026-12-29T00:00:00Z' }],
              },
            ],
            next_cursor: null,
          },
        }),
      );
      const page = await makeClient().listReminderItems({ appId: 'dates', limit: 10 });
      expect(lastCall().url).toBe(
        'https://admin.test/delivery/v1/admin/reminders/apps/dates/items?limit=10',
      );
      expect(page.nextCursor).toBeNull();
      expect(page.rows[0]).toEqual({
        itemId: 'i1',
        type: 'digest',
        groupKey: 'g1',
        label: 'L',
        url: null,
        actor: null,
        audience: [],
        zone: 'America/Los_Angeles',
        stageEpoch: 2,
        expiresAt: '2026-12-30T00:00:00Z',
        stages: [{ stage: 'lookahead', at: '2026-12-29T00:00:00Z' }],
      });
    });

    it('preferences: maps types and muted items, null enabled and destination', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({
          body: {
            preferences: [
              {
                person_hash: 'aaaaaaaaaaaaaaaa',
                zone: null,
                enabled: true,
                types: [
                  { type: 'digest', enabled: null, routing: null, personal_destination_id: null },
                  { type: 'ping', enabled: false, routing: 'personal', personal_destination_id: 9 },
                ],
                muted_items: ['i1'],
              },
            ],
            next_cursor: null,
          },
        }),
      );
      const page = await makeClient().listReminderPreferences({ appId: 'dates', cursor: 'c1' });
      expect(lastCall().url).toBe(
        'https://admin.test/delivery/v1/admin/reminders/apps/dates/preferences?cursor=c1',
      );
      expect(page.rows[0]).toEqual({
        personHash: 'aaaaaaaaaaaaaaaa',
        zone: null,
        enabled: true,
        types: [
          { type: 'digest', enabled: null, routing: null, personalDestinationId: null },
          { type: 'ping', enabled: false, routing: 'personal', personalDestinationId: 9 },
        ],
        mutedItems: ['i1'],
      });
    });

    it('fires: sends reason, person and cursor together, and maps rows', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({
          body: {
            fires: [
              {
                status: 'skipped',
                outcome: null,
                reason: 'over_cap',
                person_hash: 'aaaaaaaaaaaaaaaa',
                destination_id: null,
                group_key: null,
                type: 'digest',
                item: null,
                slot_at: '2026-12-29T10:00:00Z',
                zone: null,
              },
            ],
            next_cursor: null,
          },
        }),
      );
      const page = await makeClient().listReminderFires({
        appId: 'dates',
        reason: 'over_cap',
        person: 'aaaaaaaaaaaaaaaa',
        cursor: 'c1',
      });
      const url = new URL(lastCall().url);
      expect(url.pathname).toBe('/delivery/v1/admin/reminders/apps/dates/fires');
      expect(Object.fromEntries(url.searchParams)).toEqual({
        reason: 'over_cap',
        person: 'aaaaaaaaaaaaaaaa',
        cursor: 'c1',
      });
      expect(page.rows[0]).toEqual({
        status: 'skipped',
        outcome: null,
        reason: 'over_cap',
        personHash: 'aaaaaaaaaaaaaaaa',
        destinationId: null,
        groupKey: null,
        type: 'digest',
        item: null,
        slotAt: '2026-12-29T10:00:00Z',
        zone: null,
      });
    });

    it('fires: no params means no query string, and empty values are dropped', async () => {
      fetchMock.mockImplementation(async () =>
        jsonResponse({ body: { fires: [], next_cursor: null } }),
      );
      await makeClient().listReminderFires({ appId: 'dates' });
      expect(lastCall().url).toBe(
        'https://admin.test/delivery/v1/admin/reminders/apps/dates/fires',
      );
      await makeClient().listReminderFires({ appId: 'dates', reason: '', person: '', cursor: '' });
      expect(lastCall().url).toBe(
        'https://admin.test/delivery/v1/admin/reminders/apps/dates/fires',
      );
    });

    it('maps a null list to []', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ body: { groups: null, next_cursor: null } }));
      expect((await makeClient().listReminderGroups({ appId: 'dates' })).rows).toEqual([]);
    });

    const listMethods = [
      { method: 'listReminderGroups', key: 'groups', other: 'items' },
      { method: 'listReminderItems', key: 'items', other: 'fires' },
      { method: 'listReminderPreferences', key: 'preferences', other: 'groups' },
      { method: 'listReminderFires', key: 'fires', other: 'preferences' },
    ] as const;

    describe.each(listMethods)('$method bad pages', ({ method, key, other }) => {
      const badPages: Array<[string, unknown]> = [
        ['missing list key', { next_cursor: null }],
        ['another route list key', { [other]: [], next_cursor: null }],
        ['non-array list', { [key]: {}, next_cursor: null }],
        ['numeric next_cursor', { [key]: [], next_cursor: 4 }],
        ['null body', null],
      ];
      it.each(badPages)('rejects %s as malformed', async (_label, body) => {
        fetchMock.mockResolvedValue(jsonResponse({ body }));
        await expect(makeClient()[method]({ appId: 'dates' })).rejects.toThrow(
          'malformed response',
        );
      });
    });

    describe('malformed rows', () => {
      const group = {
        group_key: 'g1',
        label: 'Group',
        zone: null,
        members: ['aaaaaaaaaaaaaaaa'],
        destinations: [{ destination_id: 4, name: null, status: 'active' }],
      };
      const item = {
        item_id: 'i1',
        type: 'digest',
        group_key: 'g1',
        label: 'L',
        url: null,
        actor: null,
        audience: [],
        zone: null,
        stage_epoch: 2,
        expires_at: '2026-12-30T00:00:00Z',
        stages: [{ stage: 'lookahead', at: '2026-12-29T00:00:00Z' }],
      };
      const preference = {
        person_hash: 'aaaaaaaaaaaaaaaa',
        zone: null,
        enabled: true,
        types: [{ type: 'digest', enabled: true, routing: null, personal_destination_id: null }],
        muted_items: [],
      };

      const badRows: Array<[string, 'groups' | 'items' | 'preferences', unknown]> = [
        ['group with non-string group_key', 'groups', { ...group, group_key: 7 }],
        [
          'group with non-integer destination_id',
          'groups',
          { ...group, destinations: [{ destination_id: 1.5, name: null, status: 'active' }] },
        ],
        ['group with wrong-typed zone', 'groups', { ...group, zone: 5 }],
        ['group with non-string members entry', 'groups', { ...group, members: ['a', 3] }],
        ['item with non-array stages', 'items', { ...item, stages: {} }],
        ['item with wrong-typed zone', 'items', { ...item, zone: false }],
        ['item with non-string audience entry', 'items', { ...item, audience: [null] }],
        [
          'preference with non-boolean type enabled',
          'preferences',
          { ...preference, types: [{ ...preference.types[0], enabled: 'yes' }] },
        ],
      ];
      it.each(badRows)('rejects %s as malformed', async (_label, key, row) => {
        fetchMock.mockResolvedValue(jsonResponse({ body: { [key]: [row], next_cursor: null } }));
        const client = makeClient();
        const call =
          key === 'groups'
            ? client.listReminderGroups({ appId: 'dates' })
            : key === 'items'
              ? client.listReminderItems({ appId: 'dates' })
              : client.listReminderPreferences({ appId: 'dates' });
        await expect(call).rejects.toThrow('malformed response');
      });
    });
  });

  describe('__proto__ person key', () => {
    it('keeps a __proto__ by_person key as an own property', async () => {
      const raw = JSON.stringify(summaryBody).replace('"aaaaaaaaaaaaaaaa":2', '"__proto__":2');
      fetchMock.mockResolvedValue(
        new Response(raw, { status: 200, headers: { 'Content-Type': 'application/json' } }),
      );
      const summary = await makeClient().getRemindersSummary({ appId: 'dates' });
      expect(Object.keys(summary.fallbacks.byPerson)).toEqual(['__proto__']);
      expect(Object.getOwnPropertyDescriptor(summary.fallbacks.byPerson, '__proto__')?.value).toBe(
        2,
      );
    });
  });

  describe('errors', () => {
    it.each([
      [400, { error: 'invalid person' }],
      [404, { error: 'unknown app', code: 'unknown_app' }],
      [422, { error: 'unknown reason', code: 'unknown_reason' }],
      [503, { error: 'reminders unavailable' }],
    ])('passes %i through as an ApiError with status, message and code', async (status, body) => {
      fetchMock.mockResolvedValue(jsonResponse({ status, body }));
      const rejection = await makeClient()
        .listReminderFires({ appId: 'dates' })
        .catch((caught: unknown) => caught);
      expect(rejection).toBeInstanceOf(ApiError);
      expect(rejection).toMatchObject({
        status,
        message: body.error,
        code: (body as { code?: string }).code,
      });
    });
  });

  describe('getRemindersSummary errors', () => {
    it.each([
      [404, { error: 'unknown app', code: 'unknown_app' }, 'app-not-found'],
      [503, { error: 'reminders unavailable' }, 'not-deployed'],
    ])('passes %i through and classifies it', async (status, body, kind) => {
      fetchMock.mockResolvedValue(jsonResponse({ status, body }));
      const rejection = await makeClient()
        .getRemindersSummary({ appId: 'dates' })
        .catch((caught: unknown) => caught);
      expect(rejection).toBeInstanceOf(ApiError);
      expect(rejection).toMatchObject({
        status,
        message: body.error,
        code: (body as { code?: string }).code,
      });
      expect(remindersErrorKind(rejection)).toBe(kind);
    });
  });

  describe('remindersErrorKind', () => {
    it('classifies each branch and fails closed', () => {
      expect(
        remindersErrorKind(new ApiError({ status: 503, message: 'reminders unavailable' })),
      ).toBe('not-deployed');
      expect(
        remindersErrorKind(new ApiError({ status: 503, message: 'app lookup unavailable' })),
      ).toBe('failed');
      expect(
        remindersErrorKind(new ApiError({ status: 404, message: 'x', code: 'unknown_app' })),
      ).toBe('app-not-found');
      expect(remindersErrorKind(new ApiError({ status: 404, message: 'x' }))).toBe('failed');
      expect(remindersErrorKind(new TypeError('network'))).toBe('failed');
      expect(remindersErrorKind('boom')).toBe('failed');
    });
  });

  describe('updateRemindersSettings', () => {
    const settingsWire = {
      paused: true,
      cap_override: 5,
      effective_cap: 5,
      cap_source: 'override',
      cap_bounds: { min: 1, max: 1000 },
    };

    function lastPatch(): { url: string; init: RequestInit } {
      const [url, init] = fetchMock.mock.calls[fetchMock.mock.calls.length - 1] as [
        string,
        RequestInit,
      ];
      return { url, init };
    }

    it.each([
      [{ paused: true }, { paused: true }],
      [{ paused: false }, { paused: false }],
      [{ capOverride: 5 }, { cap_override: 5 }],
      [{ capOverride: null }, { cap_override: null }],
    ])('PATCHes %j as exactly %j', async (patch, wireBody) => {
      fetchMock.mockResolvedValue(jsonResponse({ body: { settings: settingsWire } }));
      await makeClient().updateRemindersSettings({ appId: 'a/b', patch });
      const { url, init } = lastPatch();
      expect(url).toBe('https://admin.test/delivery/v1/admin/reminders/apps/a%2Fb/settings');
      expect(init.method).toBe('PATCH');
      expect(new Headers(init.headers).get('X-Requested-With')).toBe('admin-ui');
      expect(JSON.parse(init.body as string)).toEqual(wireBody);
    });

    it('maps the returned settings, including null bounds', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({ body: { settings: { ...settingsWire, cap_bounds: null } } }),
      );
      const settings = await makeClient().updateRemindersSettings({
        appId: 'dates',
        patch: { paused: true },
      });
      expect(settings).toEqual({
        paused: true,
        capOverride: 5,
        effectiveCap: 5,
        capSource: 'override',
        capBounds: null,
      });
    });

    it.each([
      ['no settings key', {}],
      ['null settings', { settings: null }],
      ['malformed settings', { settings: { ...settingsWire, paused: 'yes' } }],
    ])('rejects %s as malformed', async (_label, body) => {
      fetchMock.mockResolvedValue(jsonResponse({ body }));
      await expect(
        makeClient().updateRemindersSettings({ appId: 'dates', patch: { paused: true } }),
      ).rejects.toThrow('malformed response');
    });

    it.each([
      [400, { error: 'invalid paused' }],
      [404, { error: 'unknown app', code: 'unknown_app' }],
      [422, { error: 'cap_override out of range', code: 'cap_out_of_range' }],
      [422, { error: 'app has no reminders catalog', code: 'no_catalog' }],
      [503, { error: 'reminders unavailable' }],
    ])('passes %i through as an ApiError', async (status, body) => {
      fetchMock.mockResolvedValue(jsonResponse({ status, body }));
      const rejection = await makeClient()
        .updateRemindersSettings({ appId: 'dates', patch: { paused: true } })
        .catch((caught: unknown) => caught);
      expect(rejection).toBeInstanceOf(ApiError);
      expect(rejection).toMatchObject({
        status,
        message: body.error,
        code: (body as { code?: string }).code,
      });
    });
  });

  describe('remindersSettingsErrorKind', () => {
    it.each([
      [422, 'x', 'cap_out_of_range', 'cap-out-of-range'],
      [422, 'x', 'no_catalog', 'no-catalog'],
      [400, 'invalid cap_override', undefined, 'invalid'],
      [404, 'unknown app', 'unknown_app', 'app-not-found'],
      [503, 'reminders unavailable', undefined, 'not-deployed'],
      [422, 'x', 'something_else', 'failed'],
      [422, 'x', undefined, 'failed'],
      [404, 'x', undefined, 'failed'],
      [500, 'internal error', undefined, 'failed'],
      [503, 'app lookup unavailable', undefined, 'failed'],
    ])('maps %i %s %s to %s', (status, message, code, kind) => {
      expect(remindersSettingsErrorKind(new ApiError({ status, message, code }))).toBe(kind);
    });

    it('fails closed for non-ApiError rejections', () => {
      expect(remindersSettingsErrorKind(new TypeError('network'))).toBe('failed');
      expect(remindersSettingsErrorKind(new Error('reminders: malformed response'))).toBe('failed');
      expect(remindersSettingsErrorKind('boom')).toBe('failed');
    });
  });

  describe('remindersFiresErrorKind', () => {
    it('classifies each branch and fails closed', () => {
      expect(
        remindersFiresErrorKind(new ApiError({ status: 400, message: 'invalid person' })),
      ).toBe('invalid-person');
      expect(
        remindersFiresErrorKind(
          new ApiError({ status: 422, message: 'unknown reason', code: 'unknown_reason' }),
        ),
      ).toBe('unknown-reason');
      expect(
        remindersFiresErrorKind(new ApiError({ status: 400, message: 'invalid cursor' })),
      ).toBe('failed');
      expect(remindersFiresErrorKind(new ApiError({ status: 400, message: 'invalid limit' }))).toBe(
        'failed',
      );
      expect(
        remindersFiresErrorKind(new ApiError({ status: 422, message: 'x', code: 'other' })),
      ).toBe('failed');
      expect(remindersFiresErrorKind(new ApiError({ status: 404, message: 'x' }))).toBe('failed');
      expect(remindersFiresErrorKind(new TypeError('network'))).toBe('failed');
      expect(remindersFiresErrorKind({ status: 400, message: 'invalid person' })).toBe('failed');
    });
  });
});
