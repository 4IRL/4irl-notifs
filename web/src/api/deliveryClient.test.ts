import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from './client';
import { DEFAULT_DELIVERIES_LIMIT, createDeliveryApiClient } from './deliveryClient';

describe('delivery api client', () => {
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

  function lastCall(): { url: string; init: RequestInit; headers: Record<string, string> } {
    const [url, init] = fetchMock.mock.calls[fetchMock.mock.calls.length - 1] as [
      string,
      RequestInit,
    ];
    return { url, init, headers: (init.headers ?? {}) as Record<string, string> };
  }

  const destinationWire = {
    id: 3,
    state: 'active',
    pending: false,
    kind: 'business',
    manifest_declared: false,
    filled_by: 'operator',
    disabled_by: null,
    last_changed_by: 'operator',
    last_changed_at: '2026-10-17T11:00:00Z',
    name: 'ops_webhook',
    type: 'webhook',
    enabled: true,
    disabled_reason: null,
    config: { url: 'https://example.com/hook' },
    secrets: { signing_secret: '****' },
    owner_kind: 'operator',
    owner_app_id: null,
    created_at: '2026-10-17T10:00:00Z',
    updated_at: '2026-10-17T11:00:00Z',
    waiting_count: 0,
    oldest_waiting_at: null,
  };

  const routeWire = {
    id: 7,
    app_pattern: 'urls4irl',
    channel_pattern: '*',
    destinations: ['ops_webhook'],
    enabled: true,
    owner_kind: 'operator',
    owner_app_id: null,
    created_at: '2026-10-17T10:00:00Z',
    updated_at: '2026-10-17T11:00:00Z',
  };

  const deliveryWire = {
    id: 42,
    message_id: 'msg-1',
    app_id: 'urls4irl',
    channel: 'alerts',
    destination: 'ops_webhook',
    destination_type: 'webhook',
    state: 'dead',
    dead_reason: 'exhausted',
    attempt_count: 5,
    last_status_code: 500,
    next_attempt_at: null,
    delivered_at: null,
    created_at: '2026-10-17T10:00:00Z',
    updated_at: '2026-10-17T11:00:00Z',
    target_kind: 'personal',
    person_hash: '76gzqgp4byjl6dje',
  };

  it('listDestinations GETs through the /delivery prefix and maps rows', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ body: { destinations: [destinationWire] } }));

    const destinations = await makeClient().listDestinations();

    const { url, init, headers } = lastCall();
    expect(url).toBe('https://admin.test/delivery/v1/admin/destinations');
    expect(init.method).toBe('GET');
    expect(init.credentials).toBe('include');
    expect(headers['X-Requested-With']).toBeUndefined();
    expect(destinations).toEqual([
      {
        name: 'ops_webhook',
        type: 'webhook',
        enabled: true,
        disabledReason: null,
        config: { url: 'https://example.com/hook' },
        secrets: { signing_secret: '****' },
        ownerKind: 'operator',
        ownerAppId: null,
        createdAt: '2026-10-17T10:00:00Z',
        updatedAt: '2026-10-17T11:00:00Z',
        id: 3,
        state: 'active',
        pending: false,
        kind: 'business',
        filledBy: 'operator',
        disabledBy: null,
        lastChangedBy: 'operator',
        lastChangedAt: '2026-10-17T11:00:00Z',
        waitingCount: 0,
        oldestWaitingAt: null,
        fingerprint: null,
        sharedWith: null,
        sharedApps: [],
        manifestForm: null,
      },
    ]);
  });

  it('maps manifest_form to env/runtime only, failing closed on anything else', async () => {
    const mapForm = async (extra: Record<string, unknown>) => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ body: { destinations: [{ ...destinationWire, ...extra }] } }),
      );
      const [row] = await makeClient().listDestinations();
      return row.manifestForm;
    };
    expect(await mapForm({ manifest_form: 'env' })).toBe('env');
    expect(await mapForm({ manifest_form: 'runtime' })).toBe('runtime');
    expect(await mapForm({ manifest_form: null })).toBeNull();
    expect(await mapForm({})).toBeNull();
    expect(await mapForm({ manifest_form: '' })).toBeNull();
    expect(await mapForm({ manifest_form: 'ENV' })).toBeNull();
    expect(await mapForm({ manifest_form: 42 })).toBeNull();
  });

  it('maps fingerprint and shared_with, failing closed on malformed values', async () => {
    const mapRow = async (extra: Record<string, unknown>) => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ body: { destinations: [{ ...destinationWire, ...extra }] } }),
      );
      const [row] = await makeClient().listDestinations();
      return row;
    };
    const good = await mapRow({
      fingerprint: 'a1b2c3d4',
      shared_with: [
        { name: 'x', source: 'destination', enabled: true },
        { name: 'Ann', source: 'personal', enabled: false },
      ],
    });
    expect(good.fingerprint).toBe('a1b2c3d4');
    expect(
      good.sharedWith?.map((entry) => `${entry.source}:${entry.name}:${entry.enabled}`),
    ).toEqual(['destination:x:true', 'personal:Ann:false']);
    expect((await mapRow({ fingerprint: 'A1B2C3D4' })).fingerprint).toBeNull();
    expect((await mapRow({ fingerprint: 'a1b2c3' })).fingerprint).toBeNull();
    expect((await mapRow({ shared_with: [] })).sharedWith).toEqual([]);
    expect((await mapRow({ shared_with: null })).sharedWith).toBeNull();
    const badSource = await mapRow({
      shared_with: [
        { name: 'x', source: 'destination', enabled: true },
        { name: 'y', source: 'alien', enabled: true },
      ],
    });
    expect(badSource.sharedWith).toBeNull();
    const badName = await mapRow({
      shared_with: [{ name: 5, source: 'destination', enabled: true }],
    });
    expect(badName.sharedWith).toBeNull();
    const missingEnabled = await mapRow({
      shared_with: [{ name: 'x', source: 'destination' }],
    });
    expect(missingEnabled.sharedWith?.map((entry) => entry.enabled)).toEqual([false]);
  });

  it('maps a suggestion fingerprint, null when malformed or absent', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        body: {
          suggestions: [
            {
              name: 'a',
              kind: 'business',
              masked_url: 'https://h/****',
              fingerprint: 'deadbeef',
              enabled: true,
            },
            {
              name: 'b',
              kind: 'business',
              masked_url: 'https://h/****',
              fingerprint: 'nope',
              enabled: true,
            },
            { name: 'c', kind: 'business', masked_url: 'https://h/****', enabled: true },
          ],
        },
      }),
    );
    const suggestions = await makeClient().listUrlSuggestions({ name: 'ops_webhook' });
    expect(suggestions.map((suggestion) => suggestion.fingerprint)).toEqual([
      'deadbeef',
      null,
      null,
    ]);
  });

  it('maps waiting_count and oldest_waiting_at, defaulting an absent pair to 0 and null', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        body: {
          destinations: [
            { ...destinationWire, waiting_count: 2, oldest_waiting_at: '2026-11-20T01:02:03Z' },
          ],
        },
      }),
    );
    const [waiting] = await makeClient().listDestinations();
    expect(waiting.waitingCount).toBe(2);
    expect(waiting.oldestWaitingAt).toBe('2026-11-20T01:02:03Z');

    const legacyWire: Record<string, unknown> = { ...destinationWire };
    delete legacyWire.waiting_count;
    delete legacyWire.oldest_waiting_at;
    fetchMock.mockResolvedValueOnce(jsonResponse({ body: { destinations: [legacyWire] } }));
    const [legacy] = await makeClient().listDestinations();
    expect(legacy.waitingCount).toBe(0);
    expect(legacy.oldestWaitingAt).toBeNull();
  });

  describe('getDestination', () => {
    it('GETs one destination with the name path-encoded', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ body: { destination: destinationWire } }));

      const destination = await makeClient().getDestination({ name: 'ops/web hook' });

      const { url, init } = lastCall();
      expect(url).toBe('https://admin.test/delivery/v1/admin/destinations/ops%2Fweb%20hook');
      expect(init.method).toBe('GET');
      expect(destination.name).toBe('ops_webhook');
    });

    it('maps a pending row with no secrets and waiting messages', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({
          body: {
            destination: {
              ...destinationWire,
              state: 'pending',
              pending: true,
              secrets: {},
              filled_by: null,
              waiting_count: 3,
              oldest_waiting_at: '2026-11-20T01:02:03Z',
            },
          },
        }),
      );

      const destination = await makeClient().getDestination({ name: 'ops_webhook' });

      expect(destination.pending).toBe(true);
      expect(destination.state).toBe('pending');
      expect(destination.secrets).toEqual({});
      expect(destination.filledBy).toBeNull();
      expect(destination.waitingCount).toBe(3);
      expect(destination.oldestWaitingAt).toBe('2026-11-20T01:02:03Z');
    });

    it('maps a disabled pending row as disabled and still pending', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({
          body: {
            destination: {
              ...destinationWire,
              state: 'disabled',
              pending: true,
              enabled: false,
              secrets: {},
              filled_by: null,
            },
          },
        }),
      );

      const destination = await makeClient().getDestination({ name: 'ops_webhook' });

      expect(destination.state).toBe('disabled');
      expect(destination.pending).toBe(true);
      expect(destination.enabled).toBe(false);
    });

    it('surfaces a 404 as ApiError with status 404', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({ status: 404, body: { error: 'destination does not exist' } }),
      );

      const failure = await makeClient()
        .getDestination({ name: 'gone' })
        .catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(ApiError);
      expect((failure as ApiError).status).toBe(404);
    });
  });

  describe('destination state mapping', () => {
    async function mapped(overrides: Record<string, unknown>) {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ body: { destinations: [{ ...destinationWire, ...overrides }] } }),
      );
      return (await makeClient().listDestinations())[0];
    }

    it('maps known kinds, states, actors and disablers', async () => {
      const row = await mapped({
        kind: 'health',
        state: 'disabled',
        enabled: false,
        filled_by: 'app',
        disabled_by: 'system',
        last_changed_by: 'app',
      });
      expect(row.kind).toBe('health');
      expect(row.state).toBe('disabled');
      expect(row.enabled).toBe(false);
      expect(row.filledBy).toBe('app');
      expect(row.disabledBy).toBe('system');
      expect(row.lastChangedBy).toBe('app');
    });

    it('maps a pending row and a null filled_by', async () => {
      const row = await mapped({ state: 'pending', pending: true, filled_by: null });
      expect(row.state).toBe('pending');
      expect(row.pending).toBe(true);
      expect(row.filledBy).toBeNull();
    });

    it('maps an unknown kind to health', async () => {
      expect((await mapped({ kind: 'weird' })).kind).toBe('health');
    });

    it('derives an unknown state: disabled when not enabled', async () => {
      expect((await mapped({ state: 'weird', enabled: false })).state).toBe('disabled');
    });

    it('derives an unknown state: pending when enabled and pending', async () => {
      expect((await mapped({ state: 'weird', pending: true })).state).toBe('pending');
    });

    it('never derives active from an unknown state', async () => {
      expect((await mapped({ state: 'weird', pending: false })).state).toBe('disabled');
    });

    it('maps unknown actors and disablers to null', async () => {
      const row = await mapped({
        filled_by: 'system',
        last_changed_by: 'robot',
        disabled_by: 'robot',
      });
      expect(row.filledBy).toBeNull();
      expect(row.lastChangedBy).toBeNull();
      expect(row.disabledBy).toBeNull();
    });

    it('sets ApiError.code from the error body only when it is a string', async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({
          status: 409,
          body: { error: 'destination has no URL yet', code: 'destination_pending' },
        }),
      );
      const withCode = (await makeClient()
        .listDestinations()
        .then(
          () => null,
          (error: unknown) => error,
        )) as ApiError;
      expect(withCode.code).toBe('destination_pending');

      fetchMock.mockResolvedValueOnce(jsonResponse({ status: 409, body: { error: 'x', code: 5 } }));
      const withoutCode = (await makeClient()
        .listDestinations()
        .then(
          () => null,
          (error: unknown) => error,
        )) as ApiError;
      expect(withoutCode.code).toBeUndefined();
    });
  });

  describe('owner mapping', () => {
    const checkWireBase = {
      id: 1,
      app_id: 'chores4irl',
      name: 'daily',
      period_seconds: 60,
      grace_seconds: 60,
      paused: false,
      state: 'up',
      last_ping_at: null,
      last_ping_kind: null,
      down_since: null,
      deadline_at: '2026-10-19T20:02:00Z',
      destinations: [],
      created_at: '2026-10-17T10:00:00Z',
      updated_at: '2026-10-17T10:00:00Z',
    };

    /** Every list call the client has, with its wire row (owner fields removed) and reader. */
    const lists = [
      {
        name: 'destinations',
        wire: destinationWire,
        respond: (row: unknown) => ({ destinations: [row] }),
        read: () => makeClient().listDestinations(),
      },
      {
        name: 'routes',
        wire: routeWire,
        respond: (row: unknown) => ({ routes: [row] }),
        read: () => makeClient().listRoutes(),
      },
      {
        name: 'checks',
        wire: checkWireBase,
        respond: (row: unknown) => ({ checks: [row] }),
        read: () => makeClient().listHeartbeats(),
      },
    ];

    function withOwner({ wire, owner }: { wire: object; owner: object }): Record<string, unknown> {
      const bare: Record<string, unknown> = { ...wire };
      delete bare.owner_kind;
      delete bare.owner_app_id;
      return { ...bare, ...owner };
    }

    it.each(lists)('maps an app owner on $name', async ({ wire, respond, read }) => {
      const row = withOwner({ wire, owner: { owner_kind: 'app', owner_app_id: 'chores4irl' } });
      fetchMock.mockResolvedValueOnce(jsonResponse({ body: respond(row) }));

      expect((await read())[0]).toMatchObject({ ownerKind: 'app', ownerAppId: 'chores4irl' });
    });

    it.each(lists)('maps an operator owner on $name', async ({ wire, respond, read }) => {
      const row = withOwner({ wire, owner: { owner_kind: 'operator', owner_app_id: null } });
      fetchMock.mockResolvedValueOnce(jsonResponse({ body: respond(row) }));

      expect((await read())[0]).toMatchObject({ ownerKind: 'operator', ownerAppId: null });
    });

    const malformedOwners: Array<[string, object]> = [
      ['absent fields', {}],
      ['an unrecognised kind', { owner_kind: 'robot', owner_app_id: null }],
      ['an empty kind', { owner_kind: '', owner_app_id: null }],
      ['a null kind', { owner_kind: null, owner_app_id: null }],
      ['an app owner without an id', { owner_kind: 'app', owner_app_id: null }],
      ['an app owner with an empty id', { owner_kind: 'app', owner_app_id: '' }],
      ['an operator owner carrying an app id', { owner_kind: 'operator', owner_app_id: 'x' }],
    ];

    describe.each(lists)('$name', ({ wire, respond, read }) => {
      it.each(malformedOwners)('reads %s as unknown, never operator', async (_label, owner) => {
        fetchMock.mockResolvedValueOnce(
          jsonResponse({ body: respond(withOwner({ wire, owner })) }),
        );

        const [row] = await read();

        expect(row.ownerKind).toBe('unknown');
        expect(row.ownerAppId).toBeNull();
      });
    });
  });

  it('coerces null config and secrets to empty maps', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        body: { destinations: [{ ...destinationWire, config: null, secrets: null }] },
      }),
    );

    const [destination] = await makeClient().listDestinations();

    expect(destination.config).toEqual({});
    expect(destination.secrets).toEqual({});
  });

  it('createDestination POSTs the body with guard headers', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ status: 201, body: { destination: destinationWire } }),
    );

    const created = await makeClient().createDestination({
      name: 'ops_webhook',
      type: 'webhook',
      enabled: false,
      config: { url: 'https://example.com/hook' },
      secrets: { signing_secret: 's3cret' },
    });

    const { url, init, headers } = lastCall();
    expect(url).toBe('https://admin.test/delivery/v1/admin/destinations');
    expect(init.method).toBe('POST');
    expect(headers['X-Requested-With']).toBeTruthy();
    expect(headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(init.body as string)).toEqual({
      name: 'ops_webhook',
      type: 'webhook',
      enabled: false,
      config: { url: 'https://example.com/hook' },
      secrets: { signing_secret: 's3cret' },
    });
    expect(created.name).toBe('ops_webhook');
  });

  it('createDestination includes kind in the body when given', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ status: 201, body: { destination: destinationWire } }),
    );

    await makeClient().createDestination({
      name: 'ops_webhook',
      type: 'webhook',
      kind: 'business',
      config: { url: 'https://example.com/hook' },
      secrets: {},
    });

    const { init } = lastCall();
    expect(JSON.parse(init.body as string)).toEqual({
      name: 'ops_webhook',
      type: 'webhook',
      kind: 'business',
      config: { url: 'https://example.com/hook' },
      secrets: {},
    });
  });

  it('updateDestination with only enabled sends exactly {"enabled":false}', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ body: { destination: destinationWire } }));

    await makeClient().updateDestination({ name: 'ops_webhook', enabled: false });

    const { url, init } = lastCall();
    expect(url).toBe('https://admin.test/delivery/v1/admin/destinations/ops_webhook');
    expect(init.method).toBe('PATCH');
    expect(init.body).toBe('{"enabled":false}');
  });

  it('updateDestination sends only provided keys and never name or type', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ body: { destination: destinationWire } }));

    await makeClient().updateDestination({
      name: 'ops_webhook',
      config: { url: 'https://example.com/new' },
    });

    const body = JSON.parse(lastCall().init.body as string);
    expect(body).toEqual({ config: { url: 'https://example.com/new' } });
    expect(body).not.toHaveProperty('name');
    expect(body).not.toHaveProperty('type');
  });

  it('updateDestination with only kind sends exactly {"kind":"health"} and returns the response kind', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ body: { destination: { ...destinationWire, kind: 'health' } } }),
    );

    const updated = await makeClient().updateDestination({ name: 'ops_webhook', kind: 'health' });

    const { url, init } = lastCall();
    expect(url).toBe('https://admin.test/delivery/v1/admin/destinations/ops_webhook');
    expect(init.method).toBe('PATCH');
    expect(init.body).toBe('{"kind":"health"}');
    expect(updated.kind).toBe('health');
  });

  it('updateDestination without kind never puts the kind key in the body', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ body: { destination: destinationWire } }));

    await makeClient().updateDestination({ name: 'ops_webhook', enabled: true });

    expect(JSON.parse(lastCall().init.body as string)).not.toHaveProperty('kind');
  });

  it('deleteDestination DELETEs without a body or Content-Type', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ body: { name: 'ops_webhook', deleted: true } }));

    await makeClient().deleteDestination({ name: 'ops_webhook' });

    const { url, init, headers } = lastCall();
    expect(url).toBe('https://admin.test/delivery/v1/admin/destinations/ops_webhook');
    expect(init.method).toBe('DELETE');
    expect(init.body).toBeUndefined();
    expect(headers['Content-Type']).toBeUndefined();
    expect(headers['X-Requested-With']).toBeTruthy();
  });

  it('rotateSecret POSTs overlap_hours and returns the one-time secret', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ body: { destination: destinationWire, signing_secret: 'new-secret' } }),
    );

    const result = await makeClient().rotateSecret({ name: 'ops_webhook', overlapHours: 24 });

    const { url, init } = lastCall();
    expect(url).toBe('https://admin.test/delivery/v1/admin/destinations/ops_webhook/rotate-secret');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({ overlap_hours: 24 });
    expect(result.signingSecret).toBe('new-secret');
    expect(result.destination.name).toBe('ops_webhook');
  });

  describe('url suggestions', () => {
    it('listUrlSuggestions GETs the encoded path and maps snake_case to camelCase', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({
          body: {
            suggestions: [
              {
                name: 'app_health',
                kind: 'health',
                masked_url: 'https://h.test/****',
                enabled: false,
              },
              {
                name: 'app_biz',
                kind: 'business',
                masked_url: 'https://b.test/****',
                enabled: true,
              },
            ],
          },
        }),
      );

      const suggestions = await makeClient().listUrlSuggestions({ name: 'ops/web hook' });

      const { url, init } = lastCall();
      expect(url).toBe(
        'https://admin.test/delivery/v1/admin/destinations/ops%2Fweb%20hook/url-suggestions',
      );
      expect(init.method).toBe('GET');
      expect(suggestions).toEqual([
        {
          name: 'app_health',
          kind: 'health',
          maskedUrl: 'https://h.test/****',
          fingerprint: null,
          enabled: false,
        },
        {
          name: 'app_biz',
          kind: 'business',
          maskedUrl: 'https://b.test/****',
          fingerprint: null,
          enabled: true,
        },
      ]);
    });

    it('listUrlSuggestions maps a null suggestions list to an empty array', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ body: { suggestions: null } }));

      expect(await makeClient().listUrlSuggestions({ name: 'ops_webhook' })).toEqual([]);
    });

    it('copyDestinationUrl POSTs exactly the source and maps the destination', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ body: { destination: destinationWire } }));

      const destination = await makeClient().copyDestinationUrl({
        name: 'ops/web hook',
        source: 'app_health',
      });

      const { url, init, headers } = lastCall();
      expect(url).toBe(
        'https://admin.test/delivery/v1/admin/destinations/ops%2Fweb%20hook/copy-url',
      );
      expect(init.method).toBe('POST');
      expect(headers['X-Requested-With']).toBeTruthy();
      expect(init.body).toBe(JSON.stringify({ source: 'app_health' }));
      expect(destination.name).toBe('ops_webhook');
    });

    it.each(['copy_source_unavailable', 'destination_already_filled'])(
      'copyDestinationUrl surfaces the 409 code %s on ApiError.code',
      async (code) => {
        fetchMock.mockResolvedValue(
          jsonResponse({ status: 409, body: { error: 'refused', code } }),
        );

        const failure = (await makeClient()
          .copyDestinationUrl({ name: 'ops_webhook', source: 'app_health' })
          .then(
            () => null,
            (error: unknown) => error,
          )) as ApiError;

        expect(failure).toBeInstanceOf(ApiError);
        expect(failure.status).toBe(409);
        expect(failure.code).toBe(code);
      },
    );
  });

  it('sendTest posts the exact envelope with ?wait=10 and a fresh key per call', async () => {
    fetchMock.mockImplementation(async () =>
      jsonResponse({
        status: 201,
        body: {
          message: {
            message_id: 'msg-9',
            status: 'delivered',
            deliveries: [
              {
                id: 1,
                destination: 'ops_webhook',
                state: 'delivered',
                dead_reason: null,
                attempt_count: 1,
                last_status_code: 200,
                next_attempt_at: null,
                delivered_at: '2026-10-17T12:00:00Z',
              },
            ],
          },
          duplicate: false,
        },
      }),
    );
    const client = makeClient();

    const summary = await client.sendTest({ destination: 'ops_webhook', ownerAppId: null });
    const first = lastCall();
    await client.sendTest({ destination: 'ops_webhook', ownerAppId: null });
    const second = lastCall();

    expect(first.url).toBe('https://admin.test/delivery/v1/admin/messages?wait=10');
    expect(first.init.method).toBe('POST');
    const firstBody = JSON.parse(first.init.body as string);
    const secondBody = JSON.parse(second.init.body as string);
    expect(firstBody).toEqual({
      app_id: 'admin_test',
      to: { destination: 'ops_webhook' },
      channel: 'test',
      idempotency_key: firstBody.idempotency_key,
      payload: { source: 'admin-ui' },
      display: { title: 'Test from 4IRL admin', body: 'Test delivery to ops_webhook' },
    });
    expect(firstBody.idempotency_key).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(secondBody.idempotency_key).not.toBe(firstBody.idempotency_key);
    expect(summary).toEqual({
      messageId: 'msg-9',
      status: 'delivered',
      deliveries: [
        {
          id: 1,
          destination: 'ops_webhook',
          state: 'delivered',
          deadReason: null,
          attemptCount: 1,
          lastStatusCode: 200,
          nextAttemptAt: null,
          deliveredAt: '2026-10-17T12:00:00Z',
        },
      ],
    });
  });

  it('sendTest sends as the owning app for an app-owned destination', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        status: 201,
        body: { message: { message_id: 'msg-10', status: 'delivered', deliveries: [] } },
      }),
    );

    await makeClient().sendTest({ destination: 'urls4irl_ops', ownerAppId: 'urls4irl' });

    expect(JSON.parse(lastCall().init.body as string)).toMatchObject({
      app_id: 'urls4irl',
      to: { destination: 'urls4irl_ops' },
      channel: 'test',
    });
  });

  it('route methods use the route id in the path and map rows', async () => {
    const client = makeClient();

    fetchMock.mockResolvedValue(jsonResponse({ body: { routes: [routeWire] } }));
    const routes = await client.listRoutes();
    expect(lastCall().url).toBe('https://admin.test/delivery/v1/admin/routes');
    expect(routes[0]).toMatchObject({ id: 7, appPattern: 'urls4irl', channelPattern: '*' });

    fetchMock.mockResolvedValue(jsonResponse({ status: 201, body: { route: routeWire } }));
    await client.createRoute({
      appPattern: 'urls4irl',
      channelPattern: '*',
      destinations: ['ops_webhook'],
    });
    expect(JSON.parse(lastCall().init.body as string)).toEqual({
      app_pattern: 'urls4irl',
      channel_pattern: '*',
      destinations: ['ops_webhook'],
    });

    fetchMock.mockResolvedValue(jsonResponse({ body: { route: routeWire } }));
    await client.updateRoute({ id: 7, enabled: false });
    expect(lastCall().url).toBe('https://admin.test/delivery/v1/admin/routes/7');
    expect(lastCall().init.method).toBe('PATCH');
    expect(lastCall().init.body).toBe('{"enabled":false}');

    fetchMock.mockResolvedValue(jsonResponse({ body: { id: 7, deleted: true } }));
    await client.deleteRoute({ id: 7 });
    expect(lastCall().url).toBe('https://admin.test/delivery/v1/admin/routes/7');
    expect(lastCall().init.method).toBe('DELETE');
  });

  it('exports DEFAULT_DELIVERIES_LIMIT as 50, the default listDeliveries limit', async () => {
    expect(DEFAULT_DELIVERIES_LIMIT).toBe(50);
    fetchMock.mockResolvedValue(jsonResponse({ body: { deliveries: [] } }));

    await makeClient().listDeliveries({ state: 'dead' });

    expect(lastCall().url).toContain(`limit=${DEFAULT_DELIVERIES_LIMIT}`);
  });

  it('listDeliveries defaults the limit to 50 and maps the enriched fields', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ body: { deliveries: [deliveryWire] } }));

    const { deliveries } = await makeClient().listDeliveries({ state: 'dead' });

    expect(lastCall().url).toBe(
      'https://admin.test/delivery/v1/admin/deliveries?state=dead&limit=50',
    );
    expect(deliveries[0]).toMatchObject({
      id: 42,
      messageId: 'msg-1',
      appId: 'urls4irl',
      channel: 'alerts',
      destinationType: 'webhook',
      deadReason: 'exhausted',
      attemptCount: 5,
      lastStatusCode: 500,
      targetKind: 'personal',
      personHash: '76gzqgp4byjl6dje',
    });
  });

  it('listDeliveries maps parked_ttl_days and reads anything but a positive integer as null', async () => {
    const cases: [unknown, number | null][] = [
      [7, 7],
      [1, 1],
      [0, null],
      [-3, null],
      [1.5, null],
      ['7', null],
      [null, null],
      [undefined, null],
    ];
    for (const [wireValue, want] of cases) {
      fetchMock.mockResolvedValue(
        jsonResponse({ body: { deliveries: [], parked_ttl_days: wireValue } }),
      );

      const { parkedTtlDays } = await makeClient().listDeliveries({ state: 'parked' });

      expect(parkedTtlDays).toBe(want);
    }
  });

  it('listDeliveries honors an explicit limit', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ body: { deliveries: [] } }));

    await makeClient().listDeliveries({ state: 'pending', limit: 10 });

    expect(lastCall().url).toContain('state=pending&limit=10');
  });

  it('listAttempts and replayDelivery hit the delivery paths', async () => {
    const client = makeClient();

    fetchMock.mockResolvedValue(
      jsonResponse({
        body: {
          attempts: [
            {
              attempt_number: 1,
              outcome: 'retry',
              status_code: 500,
              latency_ms: 120,
              error: null,
              response_snippet: 'boom',
              started_at: '2026-10-17T10:00:00Z',
            },
          ],
        },
      }),
    );
    const attempts = await client.listAttempts({ deliveryId: 42 });
    expect(lastCall().url).toBe('https://admin.test/delivery/v1/admin/deliveries/42/attempts');
    expect(attempts[0]).toEqual({
      attemptNumber: 1,
      outcome: 'retry',
      statusCode: 500,
      latencyMs: 120,
      error: null,
      responseSnippet: 'boom',
      startedAt: '2026-10-17T10:00:00Z',
    });

    fetchMock.mockResolvedValue(
      jsonResponse({ body: { delivery: { ...deliveryWire, state: 'pending' } } }),
    );
    const replayed = await client.replayDelivery({ deliveryId: 42 });
    const { url, init, headers } = lastCall();
    expect(url).toBe('https://admin.test/delivery/v1/admin/deliveries/42/replay');
    expect(init.method).toBe('POST');
    expect(init.body).toBeUndefined();
    expect(headers['X-Requested-With']).toBeTruthy();
    expect(headers['Content-Type']).toBeUndefined();
    expect(replayed.state).toBe('pending');
  });

  it('maps destination_pending and parked_until, and reads them as false and null when absent', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        body: {
          deliveries: [
            {
              ...deliveryWire,
              state: 'parked',
              destination_pending: true,
              parked_until: '2026-10-24T12:00:00Z',
            },
            { ...deliveryWire },
          ],
        },
      }),
    );

    const { deliveries } = await makeClient().listDeliveries({ state: 'parked' });
    const [parked, plain] = deliveries;

    expect(parked.state).toBe('parked');
    expect(parked.destinationPending).toBe(true);
    expect(parked.parkedUntil).toBe('2026-10-24T12:00:00Z');
    expect(plain.destinationPending).toBe(false);
    expect(plain.parkedUntil).toBeNull();
  });

  it('replayDelivery maps a 409 destination_pending to the set-a-URL message and keeps the code', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        status: 409,
        body: { error: 'destination has no URL', code: 'destination_pending' },
      }),
    );

    const rejection = await makeClient()
      .replayDelivery({ deliveryId: 42 })
      .catch((error: unknown) => error);

    expect(rejection).toBeInstanceOf(ApiError);
    expect((rejection as ApiError).message).toBe('Set a URL for this destination first');
    expect((rejection as ApiError).code).toBe('destination_pending');
    expect((rejection as ApiError).status).toBe(409);
  });

  it('replayDelivery leaves any other 409 message untouched', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ status: 409, body: { error: 'delivery not dead' } }),
    );

    const rejection = await makeClient()
      .replayDelivery({ deliveryId: 42 })
      .catch((error: unknown) => error);

    expect((rejection as ApiError).message).toBe('delivery not dead');
  });

  it('listScheduledMessages maps the wire shape and coerces a null list to []', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        body: {
          scheduled_messages: [
            {
              message_id: 'msg-9',
              app_id: 'chores4irl',
              channel: 'reminder',
              idempotency_key: 'chore-1',
              deliver_at: '2026-10-18T19:00:00Z',
              created_at: '2026-10-17T21:30:00Z',
              recipient: false,
              destinations: [{ name: 'ops_discord', type: 'discord' }],
            },
            {
              message_id: 'msg-10',
              app_id: 'chores4irl',
              channel: 'reminder',
              idempotency_key: 'chore-2',
              deliver_at: '2026-10-19T19:00:00Z',
              created_at: '2026-10-17T21:31:00Z',
              recipient: true,
              destinations: null,
            },
          ],
          total: 312,
        },
      }),
    );

    const list = await makeClient().listScheduledMessages({ limit: 50 });

    const { url, init } = lastCall();
    expect(url).toBe('https://admin.test/delivery/v1/admin/scheduled-messages?limit=50');
    expect(init.method).toBe('GET');
    expect(list.total).toBe(312);
    expect(list.items[0]).toEqual({
      messageId: 'msg-9',
      appId: 'chores4irl',
      channel: 'reminder',
      idempotencyKey: 'chore-1',
      deliverAt: '2026-10-18T19:00:00Z',
      createdAt: '2026-10-17T21:30:00Z',
      recipient: false,
      broadcast: false,
      destinations: [{ name: 'ops_discord', type: 'discord' }],
    });
    expect(list.items[1].recipient).toBe(true);
    expect(list.items[1].destinations).toEqual([]);
  });

  it('listScheduledMessages maps a wire broadcast row', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        body: {
          scheduled_messages: [
            {
              message_id: 'msg-11',
              app_id: 'chores4irl',
              channel: 'reminder',
              idempotency_key: 'chore-3',
              deliver_at: '2026-10-19T19:00:00Z',
              created_at: '2026-10-17T21:32:00Z',
              recipient: false,
              broadcast: true,
              destinations: null,
            },
          ],
          total: 1,
        },
      }),
    );

    const list = await makeClient().listScheduledMessages({ limit: 50 });

    expect(list.items[0].broadcast).toBe(true);
    expect(list.items[0].recipient).toBe(false);
    expect(list.items[0].destinations).toEqual([]);
  });

  it('listDeliveries maps a wire broadcast target kind', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        body: {
          deliveries: [{ ...deliveryWire, target_kind: 'broadcast', person_hash: null }],
        },
      }),
    );

    const { deliveries } = await makeClient().listDeliveries({ state: 'dead' });

    expect(deliveries[0].targetKind).toBe('broadcast');
    expect(deliveries[0].personHash).toBeNull();
  });

  it('listScheduledMessages defaults the limit and coerces a null list', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ body: { scheduled_messages: null, total: 0 } }));

    const list = await makeClient().listScheduledMessages({});

    expect(lastCall().url).toContain('/v1/admin/scheduled-messages?limit=50');
    expect(list).toEqual({ items: [], total: 0 });
  });

  describe('held counts', () => {
    const heldWire = {
      apps: [{ app_id: 'u4i', count: 3, oldest_at: '2026-11-01T10:00:00Z' }],
      unassigned_checks: [
        { check_id: 7, app_id: 'u4i', name: 'site', pending_alert: '2026-11-02T10:00:00Z' },
      ],
      unassigned_total: 1,
    };
    const failuresWire = {
      failures: [
        {
          message_id: 'msg-1',
          app_id: 'u4i',
          channel: 'alerts',
          reason: 'no destination',
          failed_at: '2026-11-03T10:00:00Z',
        },
      ],
      total: 1,
    };

    it('getHeldMessages GETs the endpoint and maps snake_case to camelCase', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ body: heldWire }));

      const held = await makeClient().getHeldMessages();

      const { url, init } = lastCall();
      expect(url).toBe('https://admin.test/delivery/v1/admin/held-messages');
      expect(init.method).toBe('GET');
      expect(held).toEqual({
        apps: [{ appId: 'u4i', count: 3, oldestAt: '2026-11-01T10:00:00Z' }],
        unassignedChecks: [
          { checkId: 7, appId: 'u4i', name: 'site', pendingAlert: '2026-11-02T10:00:00Z' },
        ],
        unassignedTotal: 1,
      });
    });

    it('getHeldMessages maps null or absent arrays to []', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({ body: { apps: null, unassigned_checks: null, unassigned_total: 0 } }),
      );
      expect(await makeClient().getHeldMessages()).toEqual({
        apps: [],
        unassignedChecks: [],
        unassignedTotal: 0,
      });

      fetchMock.mockResolvedValue(jsonResponse({ body: { unassigned_total: 0 } }));
      expect(await makeClient().getHeldMessages()).toEqual({
        apps: [],
        unassignedChecks: [],
        unassignedTotal: 0,
      });
    });

    it.each([404, 503])('getHeldMessages rejects with ApiError on %i', async (status) => {
      fetchMock.mockResolvedValue(jsonResponse({ status, body: { error: 'nope' } }));

      await expect(makeClient().getHeldMessages()).rejects.toMatchObject({
        constructor: ApiError,
        status,
      });
    });

    it('getHeldMessages rejects on a network failure', async () => {
      fetchMock.mockRejectedValue(new TypeError('network'));

      await expect(makeClient().getHeldMessages()).rejects.toThrow('network');
    });

    it.each([
      ['an HTML 200', new Response('<html>', { status: 200 })],
      ['a null body', jsonResponse({ body: null })],
      ['a string apps', jsonResponse({ body: { ...heldWire, apps: 'x' } })],
      [
        'a string unassigned_checks',
        jsonResponse({ body: { ...heldWire, unassigned_checks: 'x' } }),
      ],
      ['a string unassigned_total', jsonResponse({ body: { ...heldWire, unassigned_total: '3' } })],
      ['a missing unassigned_total', jsonResponse({ body: { apps: [], unassigned_checks: [] } })],
    ])('getHeldMessages rejects a malformed payload (%s)', async (_label, response) => {
      fetchMock.mockResolvedValue(response);

      await expect(makeClient().getHeldMessages()).rejects.toThrow();
    });

    const watchdogTargetWire = {
      id: 'delivery-api',
      ok: true,
      detail: null,
      http_status: 200,
      duration_ms: 142,
    };
    const watchdogFreshWire = {
      reported_at: '2026-11-29T18:35:03Z',
      run_at: '2026-11-29T18:35:00Z',
      stale: false,
      stale_after_seconds: 900,
      targets: [watchdogTargetWire],
    };

    it('getWatchdogStatus GETs the endpoint and maps a fresh report', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ body: watchdogFreshWire }));

      const status = await makeClient().getWatchdogStatus();

      const { url, init } = lastCall();
      expect(url).toBe('https://admin.test/delivery/v1/admin/watchdog');
      expect(init.method).toBe('GET');
      expect(status).toEqual({
        reportedAt: '2026-11-29T18:35:03Z',
        runAt: '2026-11-29T18:35:00Z',
        stale: false,
        staleAfterSeconds: 900,
        targets: [{ id: 'delivery-api', ok: true, detail: null, httpStatus: 200, durationMs: 142 }],
      });
    });

    it('getWatchdogStatus maps the never-reported body to stale with no targets', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({
          body: {
            reported_at: null,
            run_at: null,
            stale: true,
            stale_after_seconds: 900,
            targets: [],
          },
        }),
      );

      expect(await makeClient().getWatchdogStatus()).toEqual({
        reportedAt: null,
        runAt: null,
        stale: true,
        staleAfterSeconds: 900,
        targets: [],
      });
    });

    it('getWatchdogStatus treats a non-false stale flag as stale', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ body: { ...watchdogFreshWire, stale: 'no' } }));

      expect((await makeClient().getWatchdogStatus()).stale).toBe(true);
    });

    it('getWatchdogStatus maps an unparseable reported_at to never reported and stale', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({ body: { ...watchdogFreshWire, reported_at: 'not a date' } }),
      );

      const status = await makeClient().getWatchdogStatus();

      expect(status.reportedAt).toBeNull();
      expect(status.stale).toBe(true);
    });

    it('getWatchdogStatus maps an unparseable run_at to null', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({ body: { ...watchdogFreshWire, run_at: 'not a date' } }),
      );

      expect((await makeClient().getWatchdogStatus()).runAt).toBeNull();
    });

    it.each([['missing'], ['bad']])(
      'getWatchdogStatus maps a %s stale_after_seconds to 0',
      async (kind) => {
        const body = {
          ...watchdogFreshWire,
          stale_after_seconds: kind === 'bad' ? 'x' : undefined,
        };
        fetchMock.mockResolvedValue(jsonResponse({ body }));

        expect((await makeClient().getWatchdogStatus()).staleAfterSeconds).toBe(0);
      },
    );

    it('getWatchdogStatus maps a non-boolean ok to false', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({
          body: { ...watchdogFreshWire, targets: [{ ...watchdogTargetWire, ok: 'true' }] },
        }),
      );

      expect((await makeClient().getWatchdogStatus()).targets[0]?.ok).toBe(false);
    });

    it('getWatchdogStatus maps null or non-array targets to []', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ body: { ...watchdogFreshWire, targets: null } }));
      expect((await makeClient().getWatchdogStatus()).targets).toEqual([]);

      fetchMock.mockResolvedValue(jsonResponse({ body: { ...watchdogFreshWire, targets: 'x' } }));
      expect((await makeClient().getWatchdogStatus()).targets).toEqual([]);
    });

    it.each([
      ['an HTML 200', () => new Response('<html>', { status: 200 })],
      ['a null body', () => jsonResponse({ body: null })],
      [
        'a target without a string id',
        () => jsonResponse({ body: { ...watchdogFreshWire, targets: [{ ok: true }] } }),
      ],
    ])('getWatchdogStatus rejects a malformed payload (%s)', async (_label, buildResponse) => {
      fetchMock.mockResolvedValue(buildResponse());

      await expect(makeClient().getWatchdogStatus()).rejects.toThrow('malformed response');
    });

    it('getWatchdogStatus rejects with ApiError on 503', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ status: 503, body: { error: 'nope' } }));

      await expect(makeClient().getWatchdogStatus()).rejects.toMatchObject({
        constructor: ApiError,
        status: 503,
      });
    });

    it('listHeldFailures GETs the endpoint without a limit and maps the wire shape', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ body: failuresWire }));

      const list = await makeClient().listHeldFailures();

      const { url, init } = lastCall();
      expect(url).toBe('https://admin.test/delivery/v1/admin/held-failures');
      expect(init.method).toBe('GET');
      expect(list).toEqual({
        items: [
          {
            messageId: 'msg-1',
            appId: 'u4i',
            channel: 'alerts',
            reason: 'no destination',
            failedAt: '2026-11-03T10:00:00Z',
          },
        ],
        total: 1,
      });
    });

    it('listHeldFailures maps a null list to []', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ body: { failures: null, total: 0 } }));

      expect(await makeClient().listHeldFailures()).toEqual({ items: [], total: 0 });
    });

    it.each([404, 503])('listHeldFailures rejects with ApiError on %i', async (status) => {
      fetchMock.mockResolvedValue(jsonResponse({ status, body: { error: 'nope' } }));

      await expect(makeClient().listHeldFailures()).rejects.toMatchObject({
        constructor: ApiError,
        status,
      });
    });

    it.each([
      ['an HTML 200', new Response('<html>', { status: 200 })],
      ['a null body', jsonResponse({ body: null })],
      ['a string failures', jsonResponse({ body: { failures: 'x', total: 0 } })],
      ['a string total', jsonResponse({ body: { failures: [], total: '3' } })],
      ['a missing total', jsonResponse({ body: { failures: [] } })],
    ])('listHeldFailures rejects a malformed payload (%s)', async (_label, response) => {
      fetchMock.mockResolvedValue(response);

      await expect(makeClient().listHeldFailures()).rejects.toThrow();
    });
  });

  it('cancelScheduledMessage sends DELETE and maps the outcome', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ body: { message_id: 'msg-9', cancelled: true, status: 'cancelled' } }),
    );

    const result = await makeClient().cancelScheduledMessage({ id: 'msg-9' });

    const { url, init, headers } = lastCall();
    expect(url).toBe('https://admin.test/delivery/v1/admin/scheduled-messages/msg-9');
    expect(init.method).toBe('DELETE');
    expect(init.body).toBeUndefined();
    expect(headers['X-Requested-With']).toBeTruthy();
    expect(result).toEqual({ messageId: 'msg-9', cancelled: true, status: 'cancelled' });
  });

  it('cancelScheduledMessage surfaces a rejected request as ApiError', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ status: 502, body: { error: 'upstream down' } }));

    await expect(makeClient().cancelScheduledMessage({ id: 'msg-9' })).rejects.toMatchObject({
      constructor: ApiError,
      status: 502,
      message: 'upstream down',
    });
  });

  it('throws ApiError with the server message on failure', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ status: 409, body: { error: 'destination already exists' } }),
    );

    await expect(
      makeClient().createDestination({ name: 'a', type: 'ntfy', config: {}, secrets: {} }),
    ).rejects.toMatchObject({
      constructor: ApiError,
      status: 409,
      message: 'destination already exists',
    });
  });

  it('throws ApiError with the request failed (N) fallback when the body is not JSON', async () => {
    fetchMock.mockResolvedValue(new Response('<html>', { status: 502 }));

    await expect(makeClient().listRoutes()).rejects.toMatchObject({
      status: 502,
      message: 'request failed (502)',
    });
  });

  describe('heartbeats', () => {
    const checkWire = {
      id: 12,
      app_id: 'minecrafting',
      name: 'daily_report',
      period_seconds: 86400,
      grace_seconds: 7200,
      paused: false,
      state: 'late',
      last_ping_at: '2026-10-18T18:02:00Z',
      last_ping_kind: 'fail',
      down_since: null,
      deadline_at: '2026-10-19T20:02:00Z',
      destinations: [{ name: 'ops_discord', type: 'discord', enabled: true }],
      owner_kind: 'operator',
      owner_app_id: null,
      created_at: '2026-10-17T10:00:00Z',
      updated_at: '2026-10-18T18:02:00Z',
    };

    const checkSummary = {
      id: 12,
      appId: 'minecrafting',
      name: 'daily_report',
      label: null,
      periodSeconds: 86400,
      graceSeconds: 7200,
      paused: false,
      state: 'late',
      lastPingAt: '2026-10-18T18:02:00Z',
      lastPingKind: 'fail',
      downSince: null,
      deadlineAt: '2026-10-19T20:02:00Z',
      destinations: [{ name: 'ops_discord', type: 'discord', enabled: true }],
      ownerKind: 'operator',
      ownerAppId: null,
      downReason: null,
      probe: null,
      accessHostAllowlisted: false,
      createdAt: '2026-10-17T10:00:00Z',
      updatedAt: '2026-10-18T18:02:00Z',
    };

    it('listHeartbeats GETs the admin list and maps snake_case to camelCase', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ body: { checks: [checkWire] } }));

      const checks = await makeClient().listHeartbeats();

      const { url, init, headers } = lastCall();
      expect(url).toBe('https://admin.test/delivery/v1/admin/heartbeats');
      expect(init.method).toBe('GET');
      expect(headers['X-Requested-With']).toBeUndefined();
      expect(checks).toEqual([checkSummary]);
    });

    it('listHeartbeats maps a null list and null destinations to empty arrays', async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse({ body: { checks: null } }));
      expect(await makeClient().listHeartbeats()).toEqual([]);

      fetchMock.mockResolvedValueOnce(
        jsonResponse({ body: { checks: [{ ...checkWire, destinations: null }] } }),
      );
      const [check] = await makeClient().listHeartbeats();
      expect(check.destinations).toEqual([]);
    });

    it('createHeartbeat POSTs the snake_case body with the CSRF header', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ status: 201, body: { check: checkWire } }));

      const created = await makeClient().createHeartbeat({
        kind: 'push',
        appId: 'minecrafting',
        name: 'daily_report',
        periodSeconds: 86400,
        graceSeconds: 7200,
        destinations: ['ops_discord'],
      });

      const { url, init, headers } = lastCall();
      expect(url).toBe('https://admin.test/delivery/v1/admin/heartbeats');
      expect(init.method).toBe('POST');
      expect(headers['X-Requested-With']).toBe('admin-ui');
      expect(JSON.parse(init.body as string)).toEqual({
        app_id: 'minecrafting',
        name: 'daily_report',
        period_seconds: 86400,
        grace_seconds: 7200,
        destinations: ['ops_discord'],
      });
      expect(created).toEqual(checkSummary);
    });

    it('updateHeartbeat PATCHes only the provided fields and never sends app_id or name', async () => {
      fetchMock.mockImplementation(() =>
        Promise.resolve(jsonResponse({ body: { check: checkWire } })),
      );

      await makeClient().updateHeartbeat({ id: 12, graceSeconds: 3600 });

      const { url, init } = lastCall();
      expect(url).toBe('https://admin.test/delivery/v1/admin/heartbeats/12');
      expect(init.method).toBe('PATCH');
      expect(lastCall().headers['X-Requested-With']).toBe('admin-ui');
      expect(JSON.parse(init.body as string)).toEqual({ grace_seconds: 3600 });

      await makeClient().updateHeartbeat({
        id: 12,
        periodSeconds: 60,
        graceSeconds: 120,
        destinations: ['a', 'b'],
      });
      expect(JSON.parse(lastCall().init.body as string)).toEqual({
        period_seconds: 60,
        grace_seconds: 120,
        destinations: ['a', 'b'],
      });
    });

    it.each([
      ['an absent key', undefined, null],
      ['null', null, null],
      ['whitespace only', '   ', null],
      ['a padded string', '  Billing site  ', 'Billing site'],
    ])('listHeartbeats maps a label of %s', async (_name, wireLabel, expected) => {
      const wire = wireLabel === undefined ? checkWire : { ...checkWire, label: wireLabel };
      fetchMock.mockResolvedValue(jsonResponse({ body: { checks: [wire] } }));

      const [check] = await makeClient().listHeartbeats();

      expect(check.label).toBe(expected);
    });

    it('createHeartbeat sends label only when its trimmed value is non-empty', async () => {
      fetchMock.mockImplementation(() =>
        Promise.resolve(jsonResponse({ status: 201, body: { check: checkWire } })),
      );
      const base = {
        appId: 'minecrafting',
        name: 'daily_report',
        destinations: ['ops_discord'],
      };
      const push = { kind: 'push' as const, periodSeconds: 60, graceSeconds: 120, ...base };
      const probe = {
        kind: 'probe' as const,
        ...base,
        probe: {
          url: 'https://example.com/',
          expectedStatuses: [200],
          bodyMatch: null,
          timeoutSeconds: 10,
          intervalSeconds: 60,
        },
      };

      for (const params of [push, probe]) {
        await makeClient().createHeartbeat({ ...params, label: '  Billing site ' });
        expect(JSON.parse(lastCall().init.body as string).label).toBe('Billing site');

        await makeClient().createHeartbeat({ ...params, label: '   ' });
        expect('label' in JSON.parse(lastCall().init.body as string)).toBe(false);

        await makeClient().createHeartbeat(params);
        expect('label' in JSON.parse(lastCall().init.body as string)).toBe(false);
      }
    });

    it('updateHeartbeat omits label on undefined, sends null to clear and sends a string as-is', async () => {
      fetchMock.mockImplementation(() =>
        Promise.resolve(jsonResponse({ body: { check: checkWire } })),
      );

      await makeClient().updateHeartbeat({ id: 12, graceSeconds: 3600 });
      expect('label' in JSON.parse(lastCall().init.body as string)).toBe(false);

      await makeClient().updateHeartbeat({ id: 12, label: null });
      expect(JSON.parse(lastCall().init.body as string)).toEqual({ label: null });

      await makeClient().updateHeartbeat({ id: 12, label: 'Billing site' });
      expect(JSON.parse(lastCall().init.body as string)).toEqual({ label: 'Billing site' });
    });

    it('deleteHeartbeat DELETEs by id', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ body: { id: 12, deleted: true } }));

      await makeClient().deleteHeartbeat({ id: 12 });

      const { url, init, headers } = lastCall();
      expect(url).toBe('https://admin.test/delivery/v1/admin/heartbeats/12');
      expect(init.method).toBe('DELETE');
      expect(headers['X-Requested-With']).toBe('admin-ui');
      expect(init.body).toBeUndefined();
    });

    it('pauseHeartbeat and resumeHeartbeat POST the action path and map the check', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({ body: { check: { ...checkWire, paused: true } } }),
      );
      const paused = await makeClient().pauseHeartbeat({ id: 12 });
      expect(lastCall().url).toBe('https://admin.test/delivery/v1/admin/heartbeats/12/pause');
      expect(lastCall().init.method).toBe('POST');
      expect(lastCall().headers['X-Requested-With']).toBe('admin-ui');
      expect(paused.paused).toBe(true);

      fetchMock.mockResolvedValue(jsonResponse({ body: { check: checkWire } }));
      const resumed = await makeClient().resumeHeartbeat({ id: 12 });
      expect(lastCall().url).toBe('https://admin.test/delivery/v1/admin/heartbeats/12/resume');
      expect(lastCall().init.method).toBe('POST');
      expect(resumed.paused).toBe(false);
    });

    it('throws ApiError with the server message on a heartbeat failure', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({ status: 404, body: { error: 'heartbeat check not found' } }),
      );

      await expect(makeClient().pauseHeartbeat({ id: 99 })).rejects.toMatchObject({
        constructor: ApiError,
        status: 404,
        message: 'heartbeat check not found',
      });
    });
  });

  describe('app identities', () => {
    const requestWire = {
      id: 7,
      kind: 'app',
      app_id: 'urls4irl',
      github_repository: '4IRL/urls4irl',
      github_repository_id: 812345678,
      workflow_path: '.github/workflows/prod-deploy.yml',
      git_ref: 'refs/heads/main',
      environment: 'production',
      github_run_id: '14022',
      status: 'pending',
      created_at: '2026-10-21T18:04:00Z',
      updated_at: '2026-10-21T18:04:00Z',
    };

    const requestSummary = {
      id: 7,
      kind: 'app',
      appId: 'urls4irl',
      githubRepository: '4IRL/urls4irl',
      githubRepositoryId: 812345678,
      workflowPath: '.github/workflows/prod-deploy.yml',
      gitRef: 'refs/heads/main',
      environment: 'production',
      githubRunId: '14022',
      status: 'pending',
      createdAt: '2026-10-21T18:04:00Z',
      updatedAt: '2026-10-21T18:04:00Z',
    };

    const keyWire = {
      id: 3,
      app_id: 'urls4irl',
      key_hint: 'dak_7Q2m',
      state: 'active',
      created_at: '2026-10-21T16:40:00Z',
      superseded_at: null,
      revoked_at: null,
      revoked_reason: null,
      last_used_at: '2026-10-21T18:00:00Z',
    };

    const keySummary = {
      id: 3,
      appId: 'urls4irl',
      keyHint: 'dak_7Q2m',
      state: 'active',
      createdAt: '2026-10-21T16:40:00Z',
      supersededAt: null,
      revokedAt: null,
      revokedReason: null,
      lastUsedAt: '2026-10-21T18:00:00Z',
    };

    const bindingWire = {
      app_id: 'urls4irl',
      github_repository: '4IRL/urls4irl',
      github_repository_id: 812345678,
      github_owner_id: 55,
      workflow_path: '.github/workflows/prod-deploy.yml',
      git_ref: 'refs/heads/main',
      environment: null,
      approved_at: '2026-10-21T18:06:00Z',
      registrar: null,
      acknowledged_at: '2026-10-21T18:06:00Z',
      keys: [keyWire],
    };

    const bindingSummary = {
      appId: 'urls4irl',
      githubRepository: '4IRL/urls4irl',
      githubRepositoryId: 812345678,
      githubOwnerId: 55,
      workflowPath: '.github/workflows/prod-deploy.yml',
      gitRef: 'refs/heads/main',
      environment: null,
      approvedAt: '2026-10-21T18:06:00Z',
      registrar: null,
      acknowledgedAt: '2026-10-21T18:06:00Z',
      keys: [keySummary],
    };

    const registrarWire = {
      id: 2,
      prefix: 'hosted_',
      github_repository: 'GPropersi/apps',
      github_repository_id: 99,
      github_owner_id: 55,
      workflow_path: '.github/workflows/deploy.yml',
      git_ref: 'refs/heads/main',
      environment: null,
      approved_at: '2026-10-22T12:00:00Z',
      app_count: 3,
      app_limit: 50,
    };

    const registrarSummary = {
      id: 2,
      prefix: 'hosted_',
      githubRepository: 'GPropersi/apps',
      githubRepositoryId: 99,
      githubOwnerId: 55,
      workflowPath: '.github/workflows/deploy.yml',
      gitRef: 'refs/heads/main',
      environment: null,
      approvedAt: '2026-10-22T12:00:00Z',
      appCount: 3,
      appLimit: 50,
    };

    it('maps registrar requests, and an unknown or inconsistent kind, fail closed', async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({
          body: {
            requests: [
              { ...requestWire, kind: 'registrar', app_id: null },
              { ...requestWire, kind: 'future' },
              { ...requestWire, kind: 'app', app_id: null },
              { ...requestWire, kind: 'registrar', app_id: 'urls4irl' },
              { ...requestWire, kind: undefined },
            ],
          },
        }),
      );
      const mapped = await makeClient().listIdentityRequests();
      expect(mapped.map((entry) => [entry.kind, entry.appId])).toEqual([
        ['registrar', null],
        ['unknown', 'urls4irl'],
        ['unknown', null],
        ['unknown', 'urls4irl'],
        ['unknown', 'urls4irl'],
      ]);
    });

    it('maps a binding registrar and acknowledgedAt, failing closed when absent', async () => {
      const { registrar: omittedRegistrar, acknowledged_at: omittedAck, ...bare } = bindingWire;
      expect(omittedRegistrar).toBeNull();
      expect(omittedAck).not.toBeNull();
      fetchMock.mockResolvedValueOnce(
        jsonResponse({
          body: {
            bindings: [
              { ...bindingWire, registrar: { id: 2, prefix: 'hosted_' }, acknowledged_at: null },
              bare,
              { ...bare, registrar: { id: 2, prefix: 'hosted_' } },
            ],
          },
        }),
      );
      const [unseen, legacy, absentWithRegistrar] = await makeClient().listIdentityBindings();
      expect(unseen.registrar).toEqual({ id: 2, prefix: 'hosted_' });
      expect(unseen.acknowledgedAt).toBeNull();
      expect(legacy.registrar).toBeNull();
      expect(legacy.acknowledgedAt).toBe('2026-10-21T18:06:00Z');
      expect(absentWithRegistrar.acknowledgedAt).toBeNull();
    });

    it('approveRegistrarRequest POSTs the prefix and maps the registrar', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({ status: 201, body: { registrar: registrarWire } }),
      );

      const registrar = await makeClient().approveRegistrarRequest({ id: 7, prefix: 'hosted_' });

      const { url, init, headers } = lastCall();
      expect(url).toBe(
        'https://admin.test/delivery/v1/admin/app-identity/requests/7/approve-registrar',
      );
      expect(init.method).toBe('POST');
      expect(headers['X-Requested-With']).toBe('admin-ui');
      expect(JSON.parse(init.body as string)).toEqual({ prefix: 'hosted_' });
      expect(registrar).toEqual(registrarSummary);
    });

    it('listRegistrars GETs and maps registrars, and a null list to []', async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse({ body: { registrars: [registrarWire] } }));
      expect(await makeClient().listRegistrars()).toEqual([registrarSummary]);
      expect(lastCall().url).toBe('https://admin.test/delivery/v1/admin/app-identity/registrars');
      expect(lastCall().init.method).toBe('GET');

      fetchMock.mockResolvedValueOnce(jsonResponse({ body: { registrars: null } }));
      expect(await makeClient().listRegistrars()).toEqual([]);
    });

    it('fails the registrars mapping when app_limit is absent or not positive', async () => {
      const { app_limit: omitted, ...withoutLimit } = registrarWire;
      expect(omitted).toBe(50);
      for (const wire of [withoutLimit, { ...registrarWire, app_limit: 0 }]) {
        fetchMock.mockResolvedValueOnce(jsonResponse({ body: { registrars: [wire] } }));
        await expect(makeClient().listRegistrars()).rejects.toThrow('app_limit');
      }
    });

    it('deleteRegistrar DELETEs the path and maps unbound_apps', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({ body: { id: 2, deleted: true, unbound_apps: 4 } }),
      );

      const result = await makeClient().deleteRegistrar({ id: 2 });

      expect(lastCall().url).toBe('https://admin.test/delivery/v1/admin/app-identity/registrars/2');
      expect(lastCall().init.method).toBe('DELETE');
      expect(lastCall().headers['X-Requested-With']).toBe('admin-ui');
      expect(result).toEqual({ id: 2, deleted: true, unboundApps: 4 });
    });

    it('acknowledgeBinding and acknowledgeAllBindings post to their paths', async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse({ body: { binding: bindingWire } }));
      expect(await makeClient().acknowledgeBinding({ appId: 'hosted_a' })).toEqual(bindingSummary);
      expect(lastCall().url).toBe(
        'https://admin.test/delivery/v1/admin/app-identity/bindings/hosted_a/acknowledge',
      );
      expect(lastCall().init.method).toBe('POST');

      fetchMock.mockResolvedValueOnce(jsonResponse({ body: { acknowledged: 2 } }));
      const count = await makeClient().acknowledgeAllBindings({ appIds: ['hosted_a', 'hosted_b'] });
      expect(count).toBe(2);
      expect(lastCall().url).toBe(
        'https://admin.test/delivery/v1/admin/app-identity/bindings/acknowledge-all',
      );
      expect(JSON.parse(lastCall().init.body as string)).toEqual({
        app_ids: ['hosted_a', 'hosted_b'],
      });
    });

    it('listIdentityRequests GETs the admin list and maps snake_case to camelCase', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ body: { requests: [requestWire] } }));

      const requests = await makeClient().listIdentityRequests();

      const { url, init, headers } = lastCall();
      expect(url).toBe('https://admin.test/delivery/v1/admin/app-identity/requests');
      expect(init.method).toBe('GET');
      expect(headers['X-Requested-With']).toBeUndefined();
      expect(requests).toEqual([requestSummary]);
    });

    it('listIdentityRequests maps a null list to an empty array and a missing environment to null', async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse({ body: { requests: null } }));
      expect(await makeClient().listIdentityRequests()).toEqual([]);

      const { environment: omitted, ...withoutEnvironment } = requestWire;
      expect(omitted).toBe('production');
      fetchMock.mockResolvedValueOnce(jsonResponse({ body: { requests: [withoutEnvironment] } }));
      const [mapped] = await makeClient().listIdentityRequests();
      expect(mapped.environment).toBeNull();
    });

    it('maps an unrecognised request status or key state to unknown (fail closed)', async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ body: { requests: [{ ...requestWire, status: 'approved' }] } }),
      );
      const [request] = await makeClient().listIdentityRequests();
      expect(request.status).toBe('unknown');

      fetchMock.mockResolvedValueOnce(
        jsonResponse({
          body: { bindings: [{ ...bindingWire, keys: [{ ...keyWire, state: 'frozen' }] }] },
        }),
      );
      const [binding] = await makeClient().listIdentityBindings();
      expect(binding.keys[0].state).toBe('unknown');
    });

    it('approveIdentityRequest POSTs the approve path and maps the binding', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({ status: 201, body: { binding: { ...bindingWire, keys: [] } } }),
      );

      const binding = await makeClient().approveIdentityRequest({ id: 7 });

      const { url, init, headers } = lastCall();
      expect(url).toBe('https://admin.test/delivery/v1/admin/app-identity/requests/7/approve');
      expect(init.method).toBe('POST');
      expect(headers['X-Requested-With']).toBe('admin-ui');
      expect(init.body).toBeUndefined();
      expect(binding).toEqual({ ...bindingSummary, keys: [] });
    });

    it('rejectIdentityRequest POSTs the reject path and maps the request', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({ body: { request: { ...requestWire, status: 'rejected' } } }),
      );

      const rejected = await makeClient().rejectIdentityRequest({ id: 7 });

      expect(lastCall().url).toBe(
        'https://admin.test/delivery/v1/admin/app-identity/requests/7/reject',
      );
      expect(lastCall().init.method).toBe('POST');
      expect(lastCall().headers['X-Requested-With']).toBe('admin-ui');
      expect(rejected).toEqual({ ...requestSummary, status: 'rejected' });
    });

    it('listIdentityBindings GETs the admin list and maps bindings with their keys', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ body: { bindings: [bindingWire] } }));

      const bindings = await makeClient().listIdentityBindings();

      expect(lastCall().url).toBe('https://admin.test/delivery/v1/admin/app-identity/bindings');
      expect(lastCall().init.method).toBe('GET');
      expect(bindings).toEqual([bindingSummary]);
    });

    it('listIdentityBindings maps null bindings and null keys to empty arrays', async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse({ body: { bindings: null } }));
      expect(await makeClient().listIdentityBindings()).toEqual([]);

      fetchMock.mockResolvedValueOnce(
        jsonResponse({ body: { bindings: [{ ...bindingWire, keys: null }] } }),
      );
      const [binding] = await makeClient().listIdentityBindings();
      expect(binding.keys).toEqual([]);
    });

    it('never maps a key value, even one a misbehaving server sends', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({
          body: {
            bindings: [{ ...bindingWire, keys: [{ ...keyWire, key: 'dak_SECRETSECRETSECRET' }] }],
          },
        }),
      );

      const bindings = await makeClient().listIdentityBindings();

      expect(JSON.stringify(bindings)).not.toContain('SECRETSECRET');
      expect(Object.keys(bindings[0].keys[0]).sort()).toEqual(Object.keys(keySummary).sort());
    });

    it('revokeIdentityKey POSTs the revoke path and maps the key', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({
          body: {
            key: {
              ...keyWire,
              state: 'revoked',
              revoked_at: '2026-10-22T09:00:00Z',
              revoked_reason: 'operator',
            },
          },
        }),
      );

      const revoked = await makeClient().revokeIdentityKey({ id: 3 });

      expect(lastCall().url).toBe(
        'https://admin.test/delivery/v1/admin/app-identity/keys/3/revoke',
      );
      expect(lastCall().init.method).toBe('POST');
      expect(lastCall().headers['X-Requested-With']).toBe('admin-ui');
      expect(revoked).toEqual({
        ...keySummary,
        state: 'revoked',
        revokedAt: '2026-10-22T09:00:00Z',
        revokedReason: 'operator',
      });
    });

    it('unbindApp DELETEs the binding path and maps the result', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ body: { app_id: 'urls4irl', deleted: true } }));

      const result = await makeClient().unbindApp({ appId: 'urls4irl' });

      expect(lastCall().url).toBe(
        'https://admin.test/delivery/v1/admin/app-identity/bindings/urls4irl',
      );
      expect(lastCall().init.method).toBe('DELETE');
      expect(lastCall().headers['X-Requested-With']).toBe('admin-ui');
      expect(result).toEqual({ appId: 'urls4irl', deleted: true });
    });

    it('unbindApp percent-encodes the app id and maps deleted:false', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ body: { app_id: 'a b', deleted: false } }));

      const result = await makeClient().unbindApp({ appId: 'a b' });

      expect(lastCall().url).toBe(
        'https://admin.test/delivery/v1/admin/app-identity/bindings/a%20b',
      );
      expect(result).toEqual({ appId: 'a b', deleted: false });
    });

    it('throws ApiError with the server message on a 409 approve', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({ status: 409, body: { error: 'request is not pending' } }),
      );

      await expect(makeClient().approveIdentityRequest({ id: 7 })).rejects.toMatchObject({
        constructor: ApiError,
        status: 409,
        message: 'request is not pending',
      });
    });
  });

  describe('personal destinations', () => {
    const personalWire = {
      id: 4,
      person_hash: '76gzqgp4byjl6dje',
      label: 'Phone',
      type: 'discord',
      config: {},
      secrets: { webhook_url: 'https://discord.com/****' },
      enabled: false,
      disabled_by: 'operator',
      disabled_reason: 'spam',
      registered_by_app_id: 'urls4irl',
      registrar_removed: true,
      opted_in_app_ids: ['urls4irl', 'chores'],
      created_at: '2026-10-21T18:04:00Z',
      updated_at: '2026-10-21T19:00:00Z',
    };

    it('lists with no query and maps snake_case to camelCase', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({ body: { personal_destinations: [personalWire], total: 9 } }),
      );

      const result = await makeClient().listPersonalDestinations();

      expect(lastCall().url).toBe('https://admin.test/delivery/v1/admin/personal-destinations');
      expect(lastCall().init.method).toBe('GET');
      expect(result.total).toBe(9);
      expect(result.personalDestinations).toEqual([
        {
          id: 4,
          personHash: '76gzqgp4byjl6dje',
          label: 'Phone',
          type: 'discord',
          config: {},
          secrets: { webhook_url: 'https://discord.com/****' },
          enabled: false,
          disabledBy: 'operator',
          disabledReason: 'spam',
          registeredByAppId: 'urls4irl',
          registrarRemoved: true,
          optedInAppIds: ['urls4irl', 'chores'],
          createdAt: '2026-10-21T18:04:00Z',
          updatedAt: '2026-10-21T19:00:00Z',
        },
      ]);
    });

    it('filters by an encoded person_hash', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ body: { personal_destinations: [], total: 0 } }));

      await makeClient().listPersonalDestinations({ personHash: 'a b' });

      expect(lastCall().url).toBe(
        'https://admin.test/delivery/v1/admin/personal-destinations?person_hash=a%20b',
      );
    });

    it('never reports a total smaller than the rows, and tolerates null rows', async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ body: { personal_destinations: [personalWire, personalWire], total: 1 } }),
      );
      expect((await makeClient().listPersonalDestinations()).total).toBe(2);

      fetchMock.mockResolvedValueOnce(jsonResponse({ body: { personal_destinations: null } }));
      expect(await makeClient().listPersonalDestinations()).toEqual({
        personalDestinations: [],
        total: 0,
      });
    });

    it('maps an unknown disabled_by to null (fail closed)', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({
          body: {
            personal_destinations: [{ ...personalWire, disabled_by: 'martian' }],
            total: 1,
          },
        }),
      );

      const result = await makeClient().listPersonalDestinations();

      expect(result.personalDestinations[0].disabledBy).toBeNull();
    });

    it('PATCHes enabled with an optional reason and maps the row', async () => {
      fetchMock.mockImplementation(() =>
        Promise.resolve(jsonResponse({ body: { personal_destination: personalWire } })),
      );

      const row = await makeClient().setPersonalDestinationEnabled({
        id: 4,
        enabled: false,
        disabledReason: 'spam',
      });

      expect(lastCall().url).toBe('https://admin.test/delivery/v1/admin/personal-destinations/4');
      expect(lastCall().init.method).toBe('PATCH');
      expect(JSON.parse(lastCall().init.body as string)).toEqual({
        enabled: false,
        disabled_reason: 'spam',
      });
      expect(row.id).toBe(4);

      await makeClient().setPersonalDestinationEnabled({ id: 4, enabled: true });
      expect(JSON.parse(lastCall().init.body as string)).toEqual({ enabled: true });
    });

    it('DELETEs the row path', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ body: { id: 4, deleted: true } }));

      await makeClient().deletePersonalDestination({ id: 4 });

      expect(lastCall().url).toBe('https://admin.test/delivery/v1/admin/personal-destinations/4');
      expect(lastCall().init.method).toBe('DELETE');
      expect(lastCall().headers['X-Requested-With']).toBe('admin-ui');
    });

    it('throws ApiError on a 404', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ status: 404, body: { error: 'missing' } }));

      await expect(makeClient().deletePersonalDestination({ id: 4 })).rejects.toMatchObject({
        constructor: ApiError,
        status: 404,
      });
    });
  });

  describe('getReadiness', () => {
    it('maps 200 ok', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({
          body: {
            status: 'ok',
            schema_version: 5,
            expected_schema_version: 5,
            last_migration_failure: null,
            heartbeat_checker: { last_tick_at: '2026-10-19T09:00:00Z', stale: false },
          },
        }),
      );

      expect(await makeClient().getReadiness()).toEqual({
        kind: 'ok',
        schemaVersion: 5,
        expectedSchemaVersion: 5,
        lastMigrationFailure: null,
        heartbeatChecker: { lastTickAt: '2026-10-19T09:00:00Z', stale: false },
      });
      expect(lastCall().url).toBe('https://admin.test/delivery/readyz');
    });

    it('maps a stale heartbeat checker with a last tick', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({
          body: {
            status: 'ok',
            schema_version: 5,
            expected_schema_version: 5,
            last_migration_failure: null,
            heartbeat_checker: { last_tick_at: '2026-10-19T08:50:00Z', stale: true },
          },
        }),
      );

      expect(await makeClient().getReadiness()).toMatchObject({
        kind: 'ok',
        heartbeatChecker: { lastTickAt: '2026-10-19T08:50:00Z', stale: true },
      });
    });

    it('maps a never-ticked heartbeat checker (null last tick, stale)', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({
          body: {
            status: 'ok',
            schema_version: 5,
            expected_schema_version: 5,
            last_migration_failure: null,
            heartbeat_checker: { last_tick_at: null, stale: true },
          },
        }),
      );

      expect(await makeClient().getReadiness()).toMatchObject({
        heartbeatChecker: { lastTickAt: null, stale: true },
      });
    });

    it('treats stale:false without a last tick as stale (fail closed)', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({
          body: {
            status: 'ok',
            schema_version: 5,
            expected_schema_version: 5,
            last_migration_failure: null,
            heartbeat_checker: { last_tick_at: null, stale: false },
          },
        }),
      );

      expect(await makeClient().getReadiness()).toMatchObject({
        heartbeatChecker: { lastTickAt: null, stale: true },
      });
    });

    it('treats an absent heartbeat_checker as stale instead of throwing', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({
          body: {
            status: 'ok',
            schema_version: 5,
            expected_schema_version: 5,
            last_migration_failure: null,
          },
        }),
      );

      expect(await makeClient().getReadiness()).toMatchObject({
        kind: 'ok',
        heartbeatChecker: { lastTickAt: null, stale: true },
      });
    });

    it('treats a malformed heartbeat_checker as stale', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({
          body: {
            status: 'ok',
            schema_version: 5,
            expected_schema_version: 5,
            last_migration_failure: null,
            heartbeat_checker: { last_tick_at: 12, stale: 'no' },
          },
        }),
      );

      expect(await makeClient().getReadiness()).toMatchObject({
        heartbeatChecker: { lastTickAt: null, stale: true },
      });
    });

    it('maps a recorded migration failure on a 200', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({
          body: {
            status: 'ok',
            schema_version: 5,
            expected_schema_version: 5,
            last_migration_failure: {
              version: 6,
              error: 'boom',
              failed_at: '2026-10-17T09:00:00Z',
            },
          },
        }),
      );

      const result = await makeClient().getReadiness();

      expect(result).toMatchObject({
        kind: 'ok',
        lastMigrationFailure: { version: 6, error: 'boom', failedAt: '2026-10-17T09:00:00Z' },
      });
    });

    it('maps a 503 schema_mismatch with versions', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({
          status: 503,
          body: {
            status: 'schema_mismatch',
            schema_version: 4,
            expected_schema_version: 5,
            last_migration_failure: null,
            heartbeat_checker: { last_tick_at: null, stale: true },
          },
        }),
      );

      expect(await makeClient().getReadiness()).toEqual({
        kind: 'schema_mismatch',
        schemaVersion: 4,
        expectedSchemaVersion: 5,
        lastMigrationFailure: null,
        heartbeatChecker: { lastTickAt: null, stale: true },
      });
    });

    it('maps a 503 unavailable', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ status: 503, body: { status: 'unavailable' } }));

      expect(await makeClient().getReadiness()).toEqual({ kind: 'unavailable' });
    });

    it('maps other statuses to unreachable with the body error or a fallback', async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ status: 502, body: { error: 'bad gateway' } }),
      );
      expect(await makeClient().getReadiness()).toEqual({
        kind: 'unreachable',
        message: 'bad gateway',
      });

      fetchMock.mockResolvedValueOnce(new Response('oops', { status: 500 }));
      expect(await makeClient().getReadiness()).toEqual({
        kind: 'unreachable',
        message: 'request failed (500)',
      });
    });

    it('maps a network error to unreachable without throwing', async () => {
      fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));

      expect(await makeClient().getReadiness()).toEqual({
        kind: 'unreachable',
        message: 'Failed to fetch',
      });
    });
  });
});
