import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from './client';
import { createDeliveryApiClient } from './deliveryClient';

describe('delivery api client: destination shared apps', () => {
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

  function destinationWire(extra: Record<string, unknown> = {}) {
    return {
      id: 1,
      state: 'active',
      pending: false,
      kind: 'business',
      manifest_declared: false,
      filled_by: null,
      disabled_by: null,
      last_changed_by: 'operator',
      last_changed_at: '2026-12-01T00:00:00Z',
      name: 'ops_ntfy',
      type: 'webhook',
      enabled: true,
      disabled_reason: null,
      config: {},
      secrets: {},
      created_at: '2026-12-01T00:00:00Z',
      updated_at: '2026-12-01T00:00:00Z',
      waiting_count: 0,
      oldest_waiting_at: null,
      owner_kind: 'app',
      owner_app_id: 'owner_app',
      ...extra,
    };
  }

  describe('addDestinationSharedApp', () => {
    it('POSTs the app id with the admin header and maps shared_apps', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({
          body: { destination: destinationWire({ shared_apps: ['other_app', 'third_app'] }) },
        }),
      );
      const result = await makeClient().addDestinationSharedApp({
        name: 'ops_ntfy',
        appId: 'other_app',
      });
      const call = lastCall();
      expect(call.url).toBe(
        'https://admin.test/delivery/v1/admin/destinations/ops_ntfy/shared-apps',
      );
      expect(call.init.method).toBe('POST');
      expect(JSON.parse(call.init.body as string)).toEqual({ app_id: 'other_app' });
      expect(call.headers['X-Requested-With']).toBe('admin-ui');
      expect(result.sharedApps).toEqual(['other_app', 'third_app']);
      expect(result.name).toBe('ops_ntfy');
    });

    it.each([
      [400, 'unknown app'],
      [409, 'app already shared'],
    ])('passes %i through with the server message and code', async (status, message) => {
      fetchMock.mockResolvedValue(
        jsonResponse({ status, body: { error: message, code: 'some_code' } }),
      );
      const error = await makeClient()
        .addDestinationSharedApp({ name: 'ops_ntfy', appId: 'x' })
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).status).toBe(status);
      expect((error as ApiError).message).toBe(message);
      expect((error as ApiError).code).toBe('some_code');
    });
  });

  describe('removeDestinationSharedApp', () => {
    it('DELETEs the path-encoded app id and maps the response', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({ body: { destination: destinationWire({ shared_apps: [] }) } }),
      );
      const result = await makeClient().removeDestinationSharedApp({
        name: 'ops_ntfy',
        appId: 'a/b c',
      });
      const call = lastCall();
      expect(call.url).toBe(
        'https://admin.test/delivery/v1/admin/destinations/ops_ntfy/shared-apps/a%2Fb%20c',
      );
      expect(call.init.method).toBe('DELETE');
      expect(call.headers['X-Requested-With']).toBe('admin-ui');
      expect(result.sharedApps).toEqual([]);
    });

    it('surfaces a 409 shared_app_in_use code and message', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({
          status: 409,
          body: { error: 'other_app still uses it: 2 checks', code: 'shared_app_in_use' },
        }),
      );
      const error = await makeClient()
        .removeDestinationSharedApp({ name: 'ops_ntfy', appId: 'other_app' })
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).status).toBe(409);
      expect((error as ApiError).code).toBe('shared_app_in_use');
      expect((error as ApiError).message).toBe('other_app still uses it: 2 checks');
    });
  });

  describe('sharedApps mapping', () => {
    it.each([
      ['missing', undefined],
      ['null', null],
      ['not an array', 'x'],
      ['a non-string entry', ['ok', 3]],
      ['an empty entry', ['ok', '']],
    ])('maps %s to an empty list', async (_label, sharedApps) => {
      fetchMock.mockResolvedValue(
        jsonResponse({ body: { destination: destinationWire({ shared_apps: sharedApps }) } }),
      );
      const result = await makeClient().addDestinationSharedApp({ name: 'ops_ntfy', appId: 'x' });
      expect(result.sharedApps).toEqual([]);
    });
  });
});
