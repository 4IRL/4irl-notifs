import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from './client';
import { createDeliveryApiClient } from './deliveryClient';

describe('delivery api client: access hosts', () => {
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

  const badCounts: Array<[string, unknown]> = [
    ['missing', undefined],
    ['null', null],
    ['negative', -1],
    ['fractional', 1.5],
    ['a string', '2'],
  ];

  describe('listAccessHosts', () => {
    it('GETs the list and maps counts', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({
          body: {
            hosts: [
              { host: 'chores.4irl.app', external_check_count: 2 },
              { host: 'dates.propersi.app', external_check_count: 0 },
            ],
          },
        }),
      );
      const hosts = await makeClient().listAccessHosts();
      expect(lastCall().url).toBe('https://admin.test/delivery/v1/admin/access-hosts');
      expect(lastCall().init.method).toBe('GET');
      expect(hosts).toEqual([
        { host: 'chores.4irl.app', externalCheckCount: 2 },
        { host: 'dates.propersi.app', externalCheckCount: 0 },
      ]);
    });

    it('maps an empty array to an empty list', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ body: { hosts: [] } }));
      expect(await makeClient().listAccessHosts()).toEqual([]);
    });

    it.each([
      ['missing', {}],
      ['null', { hosts: null }],
      ['not an array', { hosts: 'x' }],
    ])('throws when hosts is %s', async (_label, body) => {
      fetchMock.mockResolvedValue(jsonResponse({ body }));
      await expect(makeClient().listAccessHosts()).rejects.toThrow('malformed response');
    });

    it.each([
      ['missing', undefined],
      ['not a string', 5],
      ['empty', ''],
    ])('throws when an entry host is %s', async (_label, host) => {
      fetchMock.mockResolvedValue(
        jsonResponse({ body: { hosts: [{ host, external_check_count: 1 }] } }),
      );
      await expect(makeClient().listAccessHosts()).rejects.toThrow('malformed response');
    });

    it.each(badCounts)('throws when external_check_count is %s', async (_label, count) => {
      fetchMock.mockResolvedValue(
        jsonResponse({ body: { hosts: [{ host: 'a.example', external_check_count: count }] } }),
      );
      await expect(makeClient().listAccessHosts()).rejects.toThrow('malformed response');
    });

    it('surfaces the server message on 503', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({ status: 503, body: { error: 'access hosts unavailable' } }),
      );
      const error = await makeClient()
        .listAccessHosts()
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).status).toBe(503);
      expect((error as ApiError).message).toBe('access hosts unavailable');
    });
  });

  describe('registerAccessHost', () => {
    it('POSTs the raw host with the admin header and maps the 201 body', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({ status: 201, body: { host: 'chores.4irl.app', external_check_count: 1 } }),
      );
      const result = await makeClient().registerAccessHost({ host: ' Chores.4irl.app. ' });
      const call = lastCall();
      expect(call.url).toBe('https://admin.test/delivery/v1/admin/access-hosts');
      expect(call.init.method).toBe('POST');
      expect(JSON.parse(call.init.body as string)).toEqual({ host: ' Chores.4irl.app. ' });
      expect(call.headers['X-Requested-With']).toBe('admin-ui');
      expect(result).toEqual({ host: 'chores.4irl.app', externalCheckCount: 1 });
    });

    it.each([
      ['missing', undefined],
      ['not a string', 3],
      ['empty', ''],
    ])('throws when the response host is %s', async (_label, host) => {
      fetchMock.mockResolvedValue(
        jsonResponse({ status: 201, body: { host, external_check_count: 0 } }),
      );
      await expect(makeClient().registerAccessHost({ host: 'a.example' })).rejects.toThrow(
        'malformed response',
      );
    });

    it.each(badCounts)('throws when the response count is %s', async (_label, count) => {
      fetchMock.mockResolvedValue(
        jsonResponse({ status: 201, body: { host: 'a.example', external_check_count: count } }),
      );
      await expect(makeClient().registerAccessHost({ host: 'a.example' })).rejects.toThrow(
        'malformed response',
      );
    });

    it.each([
      [400, 'access host must be a bare hostname'],
      [409, 'access host already registered'],
      [503, 'access hosts unavailable'],
    ])('passes %i through with the server message', async (status, message) => {
      fetchMock.mockResolvedValue(jsonResponse({ status, body: { error: message } }));
      const error = await makeClient()
        .registerAccessHost({ host: 'a.example' })
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).status).toBe(status);
      expect((error as ApiError).message).toBe(message);
    });
  });

  describe('removeAccessHost', () => {
    it('DELETEs the encoded host and maps the result', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({ body: { removed: true, affected_external_checks: 3 } }),
      );
      const result = await makeClient().removeAccessHost({ host: 'chores.4irl.app.' });
      const call = lastCall();
      expect(call.url).toBe('https://admin.test/delivery/v1/admin/access-hosts/chores.4irl.app.');
      expect(call.init.method).toBe('DELETE');
      expect(call.headers['X-Requested-With']).toBe('admin-ui');
      expect(result).toEqual({ removed: true, affectedExternalChecks: 3 });
    });

    it('encodes reserved characters in the path', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({ body: { removed: true, affected_external_checks: 0 } }),
      );
      await makeClient().removeAccessHost({ host: 'a b/c' });
      expect(lastCall().url).toBe('https://admin.test/delivery/v1/admin/access-hosts/a%20b%2Fc');
    });

    it.each(badCounts)('throws when affected_external_checks is %s', async (_label, count) => {
      fetchMock.mockResolvedValue(
        jsonResponse({ body: { removed: true, affected_external_checks: count } }),
      );
      await expect(makeClient().removeAccessHost({ host: 'a.example' })).rejects.toThrow(
        'malformed response',
      );
    });

    it('passes 404 through with the server message', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({ status: 404, body: { error: 'access host not found' } }),
      );
      const error = await makeClient()
        .removeAccessHost({ host: 'a.example' })
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).status).toBe(404);
      expect((error as ApiError).message).toBe('access host not found');
    });
  });

  describe('accessHostAllowlisted mapping', () => {
    const wire = {
      id: 1,
      app_id: 'a',
      name: 'n',
      period_seconds: 60,
      grace_seconds: 60,
      paused: false,
      state: 'up',
      last_ping_at: null,
      last_ping_kind: null,
      down_since: null,
      deadline_at: '2026-10-19T20:02:00Z',
      destinations: [],
      owner_kind: 'operator',
      owner_app_id: null,
      created_at: '2026-10-17T10:00:00Z',
      updated_at: '2026-10-18T18:02:00Z',
    };

    it.each([
      [true, true],
      [false, false],
      [undefined, false],
      [null, false],
      ['true', false],
    ])('maps %s to %s', async (value, expected) => {
      fetchMock.mockResolvedValue(
        jsonResponse({ body: { checks: [{ ...wire, access_host_allowlisted: value }] } }),
      );
      const [check] = await makeClient().listHeartbeats();
      expect(check.accessHostAllowlisted).toBe(expected);
    });
  });
});
