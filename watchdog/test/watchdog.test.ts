import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import { DISCORD_CONTENT_LIMIT, formatDuration, truncateContent } from '../src/format';
import { probeTarget } from '../src/probe';
import { buildReport } from '../src/report';
import { externalTarget } from '../src/targets';
import type { ProbeResult, Target } from '../src/types';
import {
  ACCESS_ID,
  ACCESS_SECRET,
  DELIVERY_URL,
  HEALTH_TOKEN,
  MINUTE,
  MORNING,
  NTFY_URL,
  PROBE_ACCESS_ID,
  PROBE_ACCESS_SECRET,
  PROVISIONING_URL,
  REPORT_URL,
  URLS4IRL_URL,
  WEBHOOK_URL,
  buildEnv,
  externalTarget as externalSpec,
  healthyDelivery,
  healthyRoutes,
  heldBlock,
  heldDelivery,
  readStoredState,
  runScheduled,
  spyKv,
  stubFetch,
} from './harness';
import type { Routes } from './harness';

let errorSpy: MockInstance<typeof console.error>;
let warnSpy: MockInstance<typeof console.warn>;
let logSpy: MockInstance<typeof console.log>;

// Storage isolation is per test FILE, so clear the state key before every test.
beforeEach(async () => {
  await env.WATCHDOG_STATE.delete('state');
  await env.WATCHDOG_STATE.delete('external_targets');
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function consoleOutput(): string {
  return [...errorSpy.mock.calls, ...warnSpy.mock.calls, ...logSpy.mock.calls].flat().map(String).join('\n');
}

function logLines(): string[] {
  return logSpy.mock.calls.flat().map(String);
}

function warnLines(): string[] {
  return warnSpy.mock.calls.flat().map(String);
}

/** Time to let a retried probe's own 10 s timeout elapse, with margin over the retry timer offset. */
const RETRY_TIMEOUT_ADVANCE_MS = 10_100;

/** Fails with `status` on the first call and answers with `after` on every later call. */
function failThenRecover({ status, after }: { status: number; after: Routes['ntfy'] }): Routes['ntfy'] {
  let calls = 0;
  return (call) => {
    calls += 1;
    return calls === 1 ? new Response('boom', { status }) : after(call);
  };
}

/** Runs the scheduled handler once with a fresh spy KV over the shared real KV state. */
async function run({ at, routes, kvOptions }: { at: number; routes: Routes; kvOptions?: Parameters<typeof spyKv>[0] }) {
  const stub = stubFetch(routes);
  const kv = spyKv(kvOptions);
  await runScheduled({ at, workerEnv: buildEnv({ kv: kv.kv }) });
  expect(stub.callsTo(REPORT_URL)).toHaveLength(1);
  return { stub, kv };
}

function downDelivery(status: number): Routes['delivery'] {
  return () => new Response('boom', { status });
}

describe('quiet runs', () => {
  it('records an up target silently on first run, then does nothing while nothing changes', async () => {
    const first = await run({ at: MORNING, routes: healthyRoutes(MORNING) });
    expect(first.stub.discordPosts()).toHaveLength(0);
    expect(first.stub.callsTo(REPORT_URL)).toHaveLength(1);
    expect(first.kv.get).toHaveBeenCalledTimes(2);
    expect(first.kv.put).toHaveBeenCalledTimes(1);
    const stored = await readStoredState();
    expect(Object.keys(stored?.targets ?? {})).toEqual(['delivery-api', 'provisioning-api', 'ntfy', 'urls4irl-site']);
    expect(stored?.targets['delivery-api']?.status).toBe('up');

    const second = await run({ at: MORNING + 5 * MINUTE, routes: healthyRoutes(MORNING + 5 * MINUTE) });
    expect(second.stub.discordPosts()).toHaveLength(0);
    expect(second.kv.get).toHaveBeenCalledTimes(2);
    expect(second.kv.put).not.toHaveBeenCalled();
  });
});

describe('state transitions', () => {
  it('posts once on up to down, stays quiet while down, and posts recovery with the duration', async () => {
    await run({ at: MORNING, routes: healthyRoutes(MORNING) });

    const downAt = MORNING + 5 * MINUTE;
    const down = await run({ at: downAt, routes: { ...healthyRoutes(downAt), provisioning: downDelivery(502) } });
    const posts = down.stub.discordPosts();
    expect(posts).toHaveLength(1);
    expect(posts[0]?.content).toBe('🔴 **DOWN** `provisioning-api`: HTTP 502');
    expect(posts[0]?.allowed_mentions).toEqual({ parse: [] });
    expect(down.kv.put).toHaveBeenCalledTimes(1);

    const stillDownAt = MORNING + 10 * MINUTE;
    const stillDown = await run({
      at: stillDownAt,
      routes: { ...healthyRoutes(stillDownAt), provisioning: downDelivery(503) },
    });
    expect(stillDown.stub.discordPosts()).toHaveLength(0);
    expect(stillDown.kv.put).not.toHaveBeenCalled();

    const recoveredAt = MORNING + 25 * MINUTE;
    const recovered = await run({ at: recoveredAt, routes: healthyRoutes(recoveredAt) });
    expect(recovered.stub.discordPosts().map((post) => post.content)).toEqual([
      '🟢 **RECOVERED** `provisioning-api` after 20 min',
    ]);
    expect(recovered.kv.put).toHaveBeenCalledTimes(1);
    expect((await readStoredState())?.targets['provisioning-api']?.status).toBe('up');
  });

  it('posts a down target that has no prior record, and records an up target silently', async () => {
    const result = await run({
      at: MORNING,
      routes: { ...healthyRoutes(MORNING), ntfy: () => new Response('nope', { status: 500 }) },
    });
    expect(result.stub.discordPosts().map((post) => post.content)).toEqual(['🔴 **DOWN** `ntfy`: HTTP 500']);
    const stored = await readStoredState();
    expect(stored?.targets['ntfy']).toEqual({
      status: 'down',
      since: new Date(MORNING).toISOString(),
      detail: 'HTTP 500',
    });
    expect(stored?.targets['delivery-api']?.status).toBe('up');
  });

  it('posts urls4irl-site down on first run and recovered after a later healthy run', async () => {
    const down = await run({
      at: MORNING,
      routes: { ...healthyRoutes(MORNING), urls4irl: () => new Response('x', { status: 503 }) },
    });
    expect(down.stub.discordPosts().map((post) => post.content)).toEqual(['🔴 **DOWN** `urls4irl-site`: HTTP 503']);
    const recoveredAt = MORNING + 10 * MINUTE;
    const recovered = await run({ at: recoveredAt, routes: healthyRoutes(recoveredAt) });
    expect(recovered.stub.discordPosts().map((post) => post.content)).toEqual([
      '🟢 **RECOVERED** `urls4irl-site` after 10 min',
    ]);
  });

  it('records a healthy urls4irl-site silently on first run', async () => {
    const result = await run({ at: MORNING, routes: healthyRoutes(MORNING) });
    expect(result.stub.discordPosts()).toHaveLength(0);
    expect((await readStoredState())?.targets['urls4irl-site']?.status).toBe('up');
  });

  it('groups several transitions of one run into a single message', async () => {
    await run({ at: MORNING, routes: healthyRoutes(MORNING) });
    const at = MORNING + 5 * MINUTE;
    const result = await run({
      at,
      routes: { ...healthyRoutes(at), delivery: downDelivery(500), provisioning: downDelivery(502) },
    });
    expect(result.stub.discordPosts()).toHaveLength(1);
    expect(result.stub.discordPosts()[0]?.content).toBe(
      '🔴 **DOWN** `delivery-api`: HTTP 500\n🔴 **DOWN** `provisioning-api`: HTTP 502',
    );
  });

  it('does not write when only the failure detail of a still-down target changes', async () => {
    await run({ at: MORNING, routes: { ...healthyRoutes(MORNING), ntfy: () => new Response('x', { status: 500 }) } });
    const at = MORNING + 5 * MINUTE;
    const result = await run({ at, routes: { ...healthyRoutes(at), ntfy: () => new Response('x', { status: 503 }) } });
    expect(result.stub.discordPosts()).toHaveLength(0);
    expect(result.kv.put).not.toHaveBeenCalled();
  });
});

describe('probe verdicts', () => {
  async function firstDetail(routes: Routes, target: string): Promise<string | null | undefined> {
    await run({ at: MORNING, routes });
    return (await readStoredState())?.targets[target]?.detail;
  }

  it('treats delivery-api 200 ok with a stale heartbeat checker as down, naming the age', async () => {
    const routes = {
      ...healthyRoutes(MORNING),
      delivery: () =>
        Response.json({
          status: 'ok',
          heartbeat_checker: { last_tick_at: new Date(MORNING - 7 * MINUTE).toISOString(), stale: true },
        }),
    };
    expect(await firstDetail(routes, 'delivery-api')).toBe('heartbeat checker stale (last run 7 min ago)');
  });

  it('treats a heartbeat checker that never ran as stale', async () => {
    const routes = {
      ...healthyRoutes(MORNING),
      delivery: () => Response.json({ status: 'ok', heartbeat_checker: { last_tick_at: null, stale: true } }),
    };
    expect(await firstDetail(routes, 'delivery-api')).toBe('heartbeat checker stale (never ran)');
  });

  it('fails closed when the heartbeat_checker field is missing or malformed', async () => {
    const missing = { ...healthyRoutes(MORNING), delivery: () => Response.json({ status: 'ok' }) };
    expect(await firstDetail(missing, 'delivery-api')).toBe('heartbeat checker missing');
  });

  it('names a non-ok readiness status alongside a stale checker', async () => {
    const routes = {
      ...healthyRoutes(MORNING),
      delivery: () =>
        Response.json(
          { status: 'schema_mismatch', heartbeat_checker: { last_tick_at: null, stale: true } },
          { status: 503 },
        ),
    };
    expect(await firstDetail(routes, 'delivery-api')).toBe(
      'HTTP 503; readiness status schema_mismatch; heartbeat checker stale (never ran)',
    );
  });

  describe('heartbeat prober field', () => {
    const freshChecker = () => ({ last_tick_at: new Date(MORNING - 10_000).toISOString(), stale: false });
    const staleChecker = () => ({ last_tick_at: new Date(MORNING - 7 * MINUTE).toISOString(), stale: true });

    function deliveryWith(body: Record<string, unknown>, init?: ResponseInit): Routes {
      return { ...healthyRoutes(MORNING), delivery: () => Response.json(body, init) };
    }

    async function healthyWith(prober: unknown): Promise<string | null | undefined> {
      return firstDetail(
        deliveryWith({ status: 'ok', heartbeat_checker: freshChecker(), heartbeat_prober: prober }),
        'delivery-api',
      );
    }

    it('passes a fresh prober', async () => {
      const detail = await healthyWith({ last_tick_at: new Date(MORNING - 10_000).toISOString(), stale: false });
      expect(detail ?? null).toBeNull();
    });

    it('passes when the field is explicitly absent', async () => {
      const detail = await firstDetail(
        deliveryWith({ status: 'ok', heartbeat_checker: freshChecker() }),
        'delivery-api',
      );
      expect(detail ?? null).toBeNull();
    });

    it('names the age of a stale prober', async () => {
      const detail = await healthyWith({ last_tick_at: new Date(MORNING - 7 * MINUTE).toISOString(), stale: true });
      expect(detail).toBe('heartbeat prober stale (last run 7 min ago)');
    });

    it('treats a stale prober with no time as never ran', async () => {
      expect(await healthyWith({ last_tick_at: null, stale: true })).toBe('heartbeat prober stale (never ran)');
    });

    it.each([
      ['null', null],
      ['an array', []],
      ['a string', 'x'],
      ['an empty object', {}],
      ['a non-boolean stale', { stale: 'no' }],
    ])('fails closed on a malformed prober (%s)', async (_name, prober) => {
      expect(await healthyWith(prober)).toBe('heartbeat prober state unknown');
    });

    it('joins a stale checker and a stale prober', async () => {
      const detail = await firstDetail(
        deliveryWith({
          status: 'ok',
          heartbeat_checker: staleChecker(),
          heartbeat_prober: { last_tick_at: null, stale: true },
        }),
        'delivery-api',
      );
      expect(detail).toBe('heartbeat checker stale (last run 7 min ago); heartbeat prober stale (never ran)');
    });

    it('names a stale prober on a schema_mismatch 503', async () => {
      const detail = await firstDetail(
        deliveryWith(
          {
            status: 'schema_mismatch',
            heartbeat_checker: freshChecker(),
            heartbeat_prober: { last_tick_at: null, stale: true },
          },
          { status: 503 },
        ),
        'delivery-api',
      );
      expect(detail).toBe('HTTP 503; readiness status schema_mismatch; heartbeat prober stale (never ran)');
    });
  });

  it('treats an Access login redirect on an Access target as down with access denied', async () => {
    const routes = {
      ...healthyRoutes(MORNING),
      delivery: () => new Response(null, { status: 302, headers: { location: 'https://example.cloudflareaccess.com/' } }),
    };
    expect(await firstDetail(routes, 'delivery-api')).toBe('access denied (HTTP 302)');
  });

  it('treats a 403 from an Access target as access denied', async () => {
    const routes = { ...healthyRoutes(MORNING), provisioning: () => new Response('no', { status: 403 }) };
    expect(await firstDetail(routes, 'provisioning-api')).toBe('access denied (HTTP 403)');
  });

  it('labels a redirect from the non-Access ntfy target as an unexpected redirect', async () => {
    const routes = { ...healthyRoutes(MORNING), ntfy: () => new Response(null, { status: 301 }) };
    expect(await firstDetail(routes, 'ntfy')).toBe('unexpected redirect (HTTP 301)');
  });

  it('treats provisioning-api non-200 as down', async () => {
    const routes = { ...healthyRoutes(MORNING), provisioning: downDelivery(500) };
    expect(await firstDetail(routes, 'provisioning-api')).toBe('HTTP 500');
  });

  it.each([
    ['503', () => new Response('x', { status: 503 }), 'HTTP 503'],
    ['404 (older delivery-api)', () => new Response('x', { status: 404 }), 'HTTP 404'],
    ['200 status unavailable', () => Response.json({ status: 'unavailable' }), 'provisioning status unavailable'],
    ['200 non-JSON body', () => new Response('ok'), 'invalid JSON response'],
    ['200 non-object JSON body', () => Response.json([]), 'invalid JSON response'],
    ['200 body without status', () => Response.json({}), 'provisioning status missing'],
  ])('treats provisioning-api %s as down', async (_name, provisioning, detail) => {
    const routes = { ...healthyRoutes(MORNING), provisioning };
    expect(await firstDetail(routes, 'provisioning-api')).toBe(detail);
  });

  it.each([
    ['healthy:false', () => Response.json({ healthy: false }), 'reported unhealthy'],
    ['missing healthy', () => Response.json({ other: true }), 'reported unhealthy'],
    ['non-boolean healthy', () => Response.json({ healthy: 'true' }), 'reported unhealthy'],
    ['non-JSON body', () => new Response('healthy'), 'invalid JSON response'],
  ])('treats ntfy 200 with %s as down', async (_label, ntfy, expectedDetail) => {
    const routes = { ...healthyRoutes(MORNING), ntfy };
    expect(await firstDetail(routes, 'ntfy')).toBe(expectedDetail);
    expect((await readStoredState())?.targets['ntfy']?.status).toBe('down');
  });

  const allUp = { postgres: 'up', session_redis: 'up', metrics_redis: 'up' };
  it.each([
    [
      '200 session_redis down',
      () => Response.json({ status: 'Success', components: { ...allUp, session_redis: 'down' } }),
      'unhealthy: session_redis=down',
    ],
    [
      '200 metrics_redis not configured',
      () => Response.json({ status: 'Success', components: { ...allUp, metrics_redis: 'not configured' } }),
      'unhealthy: metrics_redis=not configured',
    ],
    [
      '200 two components down',
      () =>
        Response.json({ status: 'Success', components: { ...allUp, postgres: 'down', metrics_redis: 'down' } }),
      'unhealthy: postgres=down, metrics_redis=down',
    ],
    [
      '200 postgres UP (wrong case)',
      () => Response.json({ status: 'Success', components: { ...allUp, postgres: 'UP' } }),
      'unhealthy: postgres=invalid',
    ],
    [
      '200 key missing',
      () =>
        Response.json({ status: 'Success', components: { postgres: 'up', metrics_redis: 'up' } }),
      'unhealthy: session_redis=missing',
    ],
    ['200 no components', () => Response.json({ status: 'Success' }), 'components missing'],
    [
      '200 status Failure',
      () => Response.json({ status: 'Failure', components: allUp }),
      'deep health status Failure',
    ],
    ['200 HTML', () => new Response('<html>fallback</html>'), 'invalid JSON response'],
    ['200 array', () => Response.json([]), 'invalid JSON response'],
    [
      '200 components array',
      () => Response.json({ status: 'Success', components: [] }),
      'components missing',
    ],
    [
      '200 postgres null',
      () => Response.json({ status: 'Success', components: { ...allUp, postgres: null } }),
      'unhealthy: postgres=invalid',
    ],
    [
      '503 postgres null',
      () =>
        Response.json({ status: 'Failure', components: { ...allUp, postgres: null } }, { status: 503 }),
      'unhealthy: postgres=invalid',
    ],
    [
      '503 Failure without components',
      () => Response.json({ status: 'Failure' }, { status: 503 }),
      'HTTP 503',
    ],
    [
      '503 with components',
      () =>
        Response.json(
          {
            status: 'Failure',
            message: 'Unhealthy components: session_redis',
            components: { ...allUp, session_redis: 'down' },
          },
          { status: 503 },
        ),
      'unhealthy: session_redis=down',
    ],
    ['503 HTML', () => new Response('<html>x</html>', { status: 503 }), 'HTTP 503'],
    [
      '401',
      () => Response.json({ status: 'Failure', message: 'Unauthorized' }, { status: 401 }),
      'unauthorized: check HEALTH_TOKEN_URLS4IRL',
    ],
    [
      '429',
      () => Response.json({ message: 'rate limited' }, { status: 429 }),
      'rate limited (HTTP 429): check HEALTH_TOKEN_URLS4IRL',
    ],
    [
      '200 extra reported component down',
      () => Response.json({ status: 'Success', components: { ...allUp, search_index: 'down' } }),
      'unhealthy: search_index=down',
    ],
    ['403', () => new Response('x', { status: 403 }), 'HTTP 403'],
    ['404', () => new Response('x', { status: 404 }), 'HTTP 404'],
    ['301', () => new Response(null, { status: 301 }), 'unexpected redirect (HTTP 301)'],
  ])('treats urls4irl %s as down', async (_label, urls4irl, expectedDetail) => {
    const routes = { ...healthyRoutes(MORNING), urls4irl };
    expect(await firstDetail(routes, 'urls4irl-site')).toBe(expectedDetail);
    expect((await readStoredState())?.targets['urls4irl-site']?.status).toBe('down');
  });

  it('treats a network error as down without leaking the error message', async () => {
    const routes = {
      ...healthyRoutes(MORNING),
      ntfy: () => {
        throw new TypeError('connect ECONNREFUSED 10.0.0.1');
      },
    };
    expect(await firstDetail(routes, 'ntfy')).toBe('request failed (TypeError)');
  });

  it('treats a probe that outlives 10 s as down with a timeout detail', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let aborted = false;
    const hang: Routes['ntfy'] = ({ init }) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          aborted = true;
          reject(new DOMException('aborted', 'AbortError'));
        });
      });
    const stub = stubFetch({ ...healthyRoutes(MORNING), ntfy: hang });
    const kv = spyKv();
    const pending = runScheduled({ at: MORNING, workerEnv: buildEnv({ kv: kv.kv }) });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(aborted).toBe(true);
    // The retry hangs too: it needs its own 10 s before the target is reported down. The margin
    // keeps the test independent of the zero-delay retry timer firing a millisecond into the tick.
    await vi.advanceTimersByTimeAsync(RETRY_TIMEOUT_ADVANCE_MS);
    await pending;
    expect(stub.callsTo(NTFY_URL)).toHaveLength(2);
    expect(logLines()).toContainEqual(
      expect.stringMatching(
        /^watchdog: probe id=ntfy attempt=2 ok=false http=none duration_ms=\d+ detail="timeout after 10 s"$/,
      ),
    );
    expect(stub.discordPosts().map((post) => post.content)).toEqual(['🔴 **DOWN** `ntfy`: timeout after 10 s']);
  });

  it('reports a response body that stalls past 10 s as a timeout, not as invalid JSON', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const stalledBody: Routes['ntfy'] = ({ init }) =>
      new Response(
        new ReadableStream({
          start(controller) {
            init.signal?.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')));
          },
        }),
      );
    const stub = stubFetch({ ...healthyRoutes(MORNING), ntfy: stalledBody });
    const kv = spyKv();
    const pending = runScheduled({ at: MORNING, workerEnv: buildEnv({ kv: kv.kv }) });
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(RETRY_TIMEOUT_ADVANCE_MS);
    await pending;
    expect(stub.discordPosts().map((post) => post.content)).toEqual(['🔴 **DOWN** `ntfy`: timeout after 10 s']);
  });

  it('sends every probe with redirect manual', async () => {
    const { stub } = await run({ at: MORNING, routes: healthyRoutes(MORNING) });
    for (const url of [DELIVERY_URL, PROVISIONING_URL, NTFY_URL, URLS4IRL_URL]) {
      expect(stub.callsTo(url)[0]?.init.redirect).toBe('manual');
    }
  });
});

describe('Access headers and secrets', () => {
  it('attaches Access headers only to the Access targets', async () => {
    const { stub } = await run({ at: MORNING, routes: healthyRoutes(MORNING) });
    for (const url of [DELIVERY_URL, PROVISIONING_URL]) {
      const headers = new Headers(stub.callsTo(url)[0]?.init.headers);
      expect(headers.get('CF-Access-Client-Id')).toBe(ACCESS_ID);
      expect(headers.get('CF-Access-Client-Secret')).toBe(ACCESS_SECRET);
    }
    const ntfyHeaders = new Headers(stub.callsTo(NTFY_URL)[0]?.init.headers);
    expect(ntfyHeaders.get('CF-Access-Client-Id')).toBeNull();
    expect(ntfyHeaders.get('CF-Access-Client-Secret')).toBeNull();
    const urls4irlHeaders = new Headers(stub.callsTo(URLS4IRL_URL)[0]?.init.headers);
    expect(urls4irlHeaders.get('CF-Access-Client-Id')).toBeNull();
    expect(urls4irlHeaders.get('CF-Access-Client-Secret')).toBeNull();
  });

  it('sends X-Health-Token only to urls4irl', async () => {
    const { stub } = await run({ at: MORNING, routes: healthyRoutes(MORNING) });
    const urls4irlHeaders = new Headers(stub.callsTo(URLS4IRL_URL)[0]?.init.headers);
    expect(urls4irlHeaders.get('X-Health-Token')).toBe(HEALTH_TOKEN);
    for (const url of [DELIVERY_URL, PROVISIONING_URL, NTFY_URL]) {
      expect(new Headers(stub.callsTo(url)[0]?.init.headers).get('X-Health-Token')).toBeNull();
    }
  });

  it('omits X-Health-Token, warns once and stores the 401 detail when the secret is unset', async () => {
    const routes = {
      ...healthyRoutes(MORNING),
      urls4irl: () => Response.json({ status: 'Failure', message: 'Unauthorized' }, { status: 401 }),
    };
    const stub = stubFetch(routes);
    const kv = spyKv();
    await runScheduled({ at: MORNING, workerEnv: buildEnv({ kv: kv.kv, HEALTH_TOKEN_URLS4IRL: undefined }) });
    expect(new Headers(stub.callsTo(URLS4IRL_URL)[0]?.init.headers).get('X-Health-Token')).toBeNull();
    expect(warnLines()).toContain(
      'watchdog: HEALTH_TOKEN_URLS4IRL is not configured; target urls4irl-site will fail',
    );
    expect(warnLines().filter((line) => line.includes('is not configured'))).toHaveLength(1);
    expect((await readStoredState())?.targets['urls4irl-site']?.detail).toBe('unauthorized: check HEALTH_TOKEN_URLS4IRL');
  });

  it('never posts or logs the secrets or the webhook URL, even when everything fails', async () => {
    const routes: Routes = {
      delivery: downDelivery(500),
      provisioning: downDelivery(500),
      ntfy: () => {
        throw new Error(`failed for ${ACCESS_SECRET}`);
      },
      urls4irl: downDelivery(500),
      discord: () => new Response('denied', { status: 500 }),
      report: () => new Response('denied', { status: 500 }),
      targets: () => Response.json({ targets: [] }),
    };
    const { stub } = await run({ at: MORNING, routes, kvOptions: { getThrows: true } });
    const everything = JSON.stringify(stub.discordPosts()) + consoleOutput();
    for (const secret of [ACCESS_ID, ACCESS_SECRET, HEALTH_TOKEN, 'webhook-token-abc', WEBHOOK_URL]) {
      expect(everything).not.toContain(secret);
    }
  });

  it('does not log the webhook URL when the Discord request itself throws with it in the message', async () => {
    const routes: Routes = {
      ...healthyRoutes(MORNING),
      ntfy: () => new Response('x', { status: 500 }),
      discord: () => {
        throw new TypeError(`fetch failed for ${WEBHOOK_URL}`);
      },
    };
    await run({ at: MORNING, routes });
    expect(errorSpy).toHaveBeenCalled();
    const logged = consoleOutput();
    expect(logged).not.toContain(WEBHOOK_URL);
    expect(logged).not.toContain('webhook-token-abc');
  });

  it('logs one config error and does nothing when DISCORD_WEBHOOK_URL is missing', async () => {
    const stub = stubFetch(healthyRoutes(MORNING));
    const kv = spyKv();
    await runScheduled({ at: MORNING, workerEnv: buildEnv({ kv: kv.kv, DISCORD_WEBHOOK_URL: undefined }) });
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(stub.calls).toHaveLength(0);
    expect(kv.get).not.toHaveBeenCalled();
    expect(kv.put).not.toHaveBeenCalled();
  });
});

describe('failure handling', () => {
  it('prefixes a warning and posts every down target when the KV read throws, then writes', async () => {
    const routes = {
      ...healthyRoutes(MORNING),
      delivery: downDelivery(500),
      ntfy: () => new Response('x', { status: 500 }),
    };
    const { stub, kv } = await run({ at: MORNING, routes, kvOptions: { getThrows: true } });
    expect(stub.discordPosts().map((post) => post.content)).toEqual([
      '⚠️ Previous state unavailable, reporting all failing targets.\n' +
        '🔴 **DOWN** `delivery-api`: HTTP 500\n🔴 **DOWN** `ntfy`: HTTP 500',
    ]);
    expect(kv.get).toHaveBeenCalledTimes(2);
    expect(kv.put).toHaveBeenCalledTimes(1);
  });

  it('does not write when the KV read throws, every target is up and nothing is posted', async () => {
    await env.WATCHDOG_STATE.put('state', JSON.stringify({ version: 1, targets: {}, last_summary_date: '2026-10-19' }));
    const { stub, kv } = await run({ at: MORNING, routes: healthyRoutes(MORNING), kvOptions: { getThrows: true } });
    expect(stub.discordPosts()).toHaveLength(0);
    expect(kv.get).toHaveBeenCalledTimes(2);
    expect(kv.put).not.toHaveBeenCalled();
  });

  it('still writes after a throwing KV read when a target is down and the post is made', async () => {
    const routes = { ...healthyRoutes(MORNING), ntfy: () => new Response('x', { status: 500 }) };
    const { stub, kv } = await run({ at: MORNING, routes, kvOptions: { getThrows: true } });
    expect(stub.discordPosts()).toHaveLength(1);
    expect(kv.put).toHaveBeenCalledTimes(1);
  });

  it('still repairs an unparseable stored state when every target is up and nothing is posted', async () => {
    await env.WATCHDOG_STATE.put('state', '{not json');
    const { stub, kv } = await run({ at: MORNING, routes: healthyRoutes(MORNING) });
    expect(stub.discordPosts()).toHaveLength(0);
    expect(kv.put).toHaveBeenCalledTimes(1);
    expect((await readStoredState())?.targets['ntfy']?.status).toBe('up');
    expect(logLines()).toContainEqual(expect.stringMatching(/^watchdog: run state=invalid .* kv_write=written /));
  });

  it('treats an unparseable stored state as unavailable and repairs it', async () => {
    await env.WATCHDOG_STATE.put('state', '{not json');
    const routes = { ...healthyRoutes(MORNING), ntfy: () => new Response('x', { status: 500 }) };
    const { stub, kv } = await run({ at: MORNING, routes });
    expect(stub.discordPosts()[0]?.content.startsWith('⚠️ Previous state unavailable')).toBe(true);
    expect(kv.put).toHaveBeenCalledTimes(1);
    expect((await readStoredState())?.targets['ntfy']?.status).toBe('down');
  });

  it('treats a delivered post as delivered even if releasing the response body throws', async () => {
    const delivered = {
      ok: true,
      status: 204,
      body: {
        cancel: () => {
          throw new Error('cancel failed');
        },
      },
    } as unknown as Response;
    const routes = { ...healthyRoutes(MORNING), ntfy: () => new Response('x', { status: 500 }), discord: () => delivered };
    const { kv } = await run({ at: MORNING, routes });
    expect(kv.put).toHaveBeenCalledTimes(1);
  });

  it('gives up on a Discord post that hangs past 10 s and writes no state', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const hang: Routes['discord'] = ({ init }) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
    const stub = stubFetch({ ...healthyRoutes(MORNING), ntfy: () => new Response('x', { status: 500 }), discord: hang });
    const kv = spyKv();
    const pending = runScheduled({ at: MORNING, workerEnv: buildEnv({ kv: kv.kv }) });
    await vi.advanceTimersByTimeAsync(10_000);
    await pending;
    expect(stub.discordPosts()).toHaveLength(1);
    expect(kv.put).not.toHaveBeenCalled();
  });

  it('still posts when the KV write fails', async () => {
    const routes = { ...healthyRoutes(MORNING), ntfy: () => new Response('x', { status: 500 }) };
    const { stub, kv } = await run({ at: MORNING, routes, kvOptions: { putThrows: true } });
    expect(stub.discordPosts()).toHaveLength(1);
    expect(kv.put).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalled();
  });

  it.each([
    ['a non-2xx answer', () => new Response('nope', { status: 500 })],
    [
      'a throw',
      () => {
        throw new TypeError('network down');
      },
    ],
  ])('does not write state when the Discord post fails with %s, and retries on the next run', async (_label, failing) => {
    await run({ at: MORNING, routes: healthyRoutes(MORNING) });
    const at = MORNING + 5 * MINUTE;
    const down = { ...healthyRoutes(at), ntfy: () => new Response('x', { status: 500 }) };

    const failed = await run({ at, routes: { ...down, discord: failing } });
    expect(failed.stub.discordPosts()).toHaveLength(1);
    expect(failed.kv.put).not.toHaveBeenCalled();
    expect((await readStoredState())?.targets['ntfy']?.status).toBe('up');

    const retryAt = at + 5 * MINUTE;
    const retried = await run({
      at: retryAt,
      routes: { ...healthyRoutes(retryAt), ntfy: () => new Response('x', { status: 500 }) },
    });
    expect(retried.stub.discordPosts().map((post) => post.content)).toEqual(['🔴 **DOWN** `ntfy`: HTTP 500']);
    expect(retried.kv.put).toHaveBeenCalledTimes(1);
  });
});

describe('retry before alerting', () => {
  it('stays quiet when the first attempt fails and the retry passes, and warns in the log', async () => {
    await run({ at: MORNING, routes: healthyRoutes(MORNING) });
    const at = MORNING + 5 * MINUTE;
    const routes = {
      ...healthyRoutes(at),
      delivery: failThenRecover({ status: 520, after: healthyDelivery(at) }),
    };
    const result = await run({ at, routes });
    expect(result.stub.discordPosts()).toHaveLength(0);
    expect(result.stub.callsTo(DELIVERY_URL)).toHaveLength(2);
    expect(result.kv.put).not.toHaveBeenCalled();
    expect((await readStoredState())?.targets['delivery-api']?.status).toBe('up');
    expect(warnLines()).toContain('watchdog: probe recovered on retry id=delivery-api first_detail="HTTP 520"');
    expect(logLines()).toContainEqual(
      expect.stringMatching(/^watchdog: probe id=delivery-api attempt=2 ok=true http=200 duration_ms=\d+$/),
    );
  });

  it('retries an Access 403 first attempt and stays quiet when the retry passes', async () => {
    const routes = {
      ...healthyRoutes(MORNING),
      provisioning: failThenRecover({ status: 403, after: () => Response.json({ status: 'ok' }) }),
    };
    const result = await run({ at: MORNING, routes });
    expect(result.stub.discordPosts()).toHaveLength(0);
    expect(result.stub.callsTo(PROVISIONING_URL)).toHaveLength(2);
    expect(logLines()).toContainEqual(
      expect.stringMatching(
        /^watchdog: probe id=provisioning-api attempt=1 ok=false http=403 duration_ms=\d+ detail="access denied \(HTTP 403\)"$/,
      ),
    );
  });

  it('alerts with the retry verdict when both attempts fail', async () => {
    let calls = 0;
    const routes = {
      ...healthyRoutes(MORNING),
      delivery: () => new Response('boom', { status: ++calls === 1 ? 520 : 503 }),
    };
    const result = await run({ at: MORNING, routes });
    expect(result.stub.callsTo(DELIVERY_URL)).toHaveLength(2);
    expect(result.stub.discordPosts().map((post) => post.content)).toEqual([
      '🔴 **DOWN** `delivery-api`: HTTP 503',
    ]);
    expect(warnLines().join('\n')).not.toContain('recovered on retry');
  });

  it('retries only the failing target, once, and never a passing one', async () => {
    const routes = { ...healthyRoutes(MORNING), ntfy: () => new Response('x', { status: 500 }) };
    const { stub } = await run({ at: MORNING, routes });
    expect(stub.callsTo(NTFY_URL)).toHaveLength(2);
    expect(stub.callsTo(DELIVERY_URL)).toHaveLength(1);
    expect(stub.callsTo(PROVISIONING_URL)).toHaveLength(1);
  });

  it.each([
    ['no override', undefined],
    ['a non-numeric override', 'abc'],
    ['a negative override', '-5'],
    ['an empty override', ''],
    ['a blank override', '   '],
    ['an override above the 60 s ceiling', '60001'],
  ])('waits 30 s before the retry with %s', async (_label, override) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const stub = stubFetch({
      ...healthyRoutes(MORNING),
      ntfy: failThenRecover({ status: 500, after: () => Response.json({ healthy: true }) }),
    });
    const kv = spyKv();
    const pending = runScheduled({
      at: MORNING,
      workerEnv: buildEnv({ kv: kv.kv, PROBE_RETRY_DELAY_MS: override }),
    });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(stub.callsTo(NTFY_URL)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(stub.callsTo(NTFY_URL)).toHaveLength(2);
    expect(stub.discordPosts()).toHaveLength(0);
  });

  it.each([
    ['500', 500],
    ['60000', 60_000],
  ])('honours a valid PROBE_RETRY_DELAY_MS override of %s ms', async (override, delayMs) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const stub = stubFetch({
      ...healthyRoutes(MORNING),
      ntfy: failThenRecover({ status: 500, after: () => Response.json({ healthy: true }) }),
    });
    const kv = spyKv();
    const pending = runScheduled({
      at: MORNING,
      workerEnv: buildEnv({ kv: kv.kv, PROBE_RETRY_DELAY_MS: override }),
    });
    await vi.advanceTimersByTimeAsync(delayMs - 1);
    expect(stub.callsTo(NTFY_URL)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(stub.callsTo(NTFY_URL)).toHaveLength(2);
  });
});

describe('probe and run logging', () => {
  it('logs one line per probe attempt with the status and duration', async () => {
    await run({ at: MORNING, routes: healthyRoutes(MORNING) });
    const probeLines = logLines().filter((line) => line.startsWith('watchdog: probe '));
    expect(probeLines).toHaveLength(4);
    expect(probeLines).toContainEqual(
      expect.stringMatching(/^watchdog: probe id=delivery-api attempt=1 ok=true http=200 duration_ms=\d+$/),
    );
    expect(probeLines).toContainEqual(
      expect.stringMatching(/^watchdog: probe id=ntfy attempt=1 ok=true http=200 duration_ms=\d+$/),
    );
  });

  it('logs the failure detail and both attempts of a probe that stays down', async () => {
    const routes = { ...healthyRoutes(MORNING), ntfy: () => new Response('x', { status: 500 }) };
    await run({ at: MORNING, routes });
    const lines = logLines();
    for (const attempt of [1, 2]) {
      expect(lines).toContainEqual(
        expect.stringMatching(
          new RegExp(`^watchdog: probe id=ntfy attempt=${attempt} ok=false http=500 duration_ms=\\d+ detail="HTTP 500"$`),
        ),
      );
    }
  });

  it('logs http=none when no response arrived', async () => {
    const routes = {
      ...healthyRoutes(MORNING),
      ntfy: () => {
        throw new TypeError('connect ECONNREFUSED 10.0.0.1');
      },
    };
    await run({ at: MORNING, routes });
    expect(logLines()).toContainEqual(
      expect.stringMatching(
        /^watchdog: probe id=ntfy attempt=1 ok=false http=none duration_ms=\d+ detail="request failed \(TypeError\)"$/,
      ),
    );
  });

  it('logs a run summary: written on the first run, unchanged on the next', async () => {
    await run({ at: MORNING, routes: healthyRoutes(MORNING) });
    expect(logLines()).toContainEqual(
      expect.stringMatching(
        /^watchdog: run state=loaded up=4 down=0 transitions=0 discord=none kv_write=written duration_ms=\d+ held=absent held_alert=closed pending_health=absent pending_alerts=0 report=pushed external=\d+ external_source=\w+ list_outage=none not_checked=0$/,
      ),
    );
    logSpy.mockClear();
    const at = MORNING + 5 * MINUTE;
    await run({ at, routes: healthyRoutes(at) });
    expect(logLines()).toContainEqual(
      expect.stringMatching(/^watchdog: run state=loaded up=4 down=0 transitions=0 discord=none kv_write=unchanged /),
    );
  });

  it('logs discord=failed and kv_write=skipped when the post fails', async () => {
    const routes = {
      ...healthyRoutes(MORNING),
      ntfy: () => new Response('x', { status: 500 }),
      discord: () => new Response('no', { status: 500 }),
    };
    await run({ at: MORNING, routes });
    expect(logLines()).toContainEqual(
      expect.stringMatching(
        /^watchdog: run state=loaded up=3 down=1 transitions=1 discord=failed kv_write=skipped duration_ms=\d+ held=absent held_alert=closed pending_health=absent pending_alerts=0 report=pushed external=\d+ external_source=\w+ list_outage=none not_checked=0$/,
      ),
    );
  });

  it('logs state=read_failed when the KV read throws', async () => {
    await run({ at: MORNING, routes: healthyRoutes(MORNING), kvOptions: { getThrows: true } });
    expect(logLines()).toContainEqual(
      expect.stringMatching(/^watchdog: run state=read_failed up=4 down=0 transitions=0 discord=none kv_write=skipped /),
    );
  });

  it('logs kv_write=failed when the post went out but the write threw', async () => {
    const routes = { ...healthyRoutes(MORNING), ntfy: () => new Response('x', { status: 500 }) };
    await run({ at: MORNING, routes, kvOptions: { putThrows: true } });
    expect(logLines()).toContainEqual(
      expect.stringMatching(/^watchdog: run state=loaded up=3 down=1 transitions=1 discord=posted kv_write=failed /),
    );
  });
});

describe('daily summary', () => {
  const day = (hour: number, minute = 0) => Date.UTC(2026, 9, 19, hour, minute, 0);

  it('posts once per UTC date at or after 16:00 and not again that day', async () => {
    await run({ at: day(9), routes: healthyRoutes(day(9)) });

    const early = await run({ at: day(15, 55), routes: healthyRoutes(day(15, 55)) });
    expect(early.stub.discordPosts()).toHaveLength(0);

    const due = await run({ at: day(16), routes: healthyRoutes(day(16)) });
    expect(due.stub.discordPosts().map((post) => post.content)).toEqual([
      '📋 Daily watchdog summary: 4/4 up\n' +
        '🟢 `delivery-api` up since 10-19 09:00\n' +
        '🟢 `provisioning-api` up since 10-19 09:00\n' +
        '🟢 `ntfy` up since 10-19 09:00\n' +
        '🟢 `urls4irl-site` up since 10-19 09:00',
    ]);
    expect(due.kv.put).toHaveBeenCalledTimes(1);
    expect((await readStoredState())?.last_summary_date).toBe('2026-10-19');

    const later = await run({ at: day(16, 5), routes: healthyRoutes(day(16, 5)) });
    expect(later.stub.discordPosts()).toHaveLength(0);
    expect(later.kv.put).not.toHaveBeenCalled();

    const nextDay = Date.UTC(2026, 9, 20, 16, 0, 0);
    const again = await run({ at: nextDay, routes: healthyRoutes(nextDay) });
    expect(again.stub.discordPosts()).toHaveLength(1);
    expect((await readStoredState())?.last_summary_date).toBe('2026-10-20');
  });

  it('does not post a summary while the state is unreadable, so it cannot repeat every run', async () => {
    const result = await run({ at: day(16), routes: healthyRoutes(day(16)), kvOptions: { getThrows: true } });
    expect(result.stub.discordPosts()).toHaveLength(0);
  });

  it('retries a failed summary post on the next run', async () => {
    await run({ at: day(9), routes: healthyRoutes(day(9)) });
    const failed = await run({
      at: day(16),
      routes: { ...healthyRoutes(day(16)), discord: () => new Response('x', { status: 500 }) },
    });
    expect(failed.kv.put).not.toHaveBeenCalled();
    expect((await readStoredState())?.last_summary_date).toBeNull();

    const retried = await run({ at: day(16, 5), routes: healthyRoutes(day(16, 5)) });
    expect(retried.stub.discordPosts()).toHaveLength(1);
    expect((await readStoredState())?.last_summary_date).toBe('2026-10-19');
  });

  it('shares the run message with state changes and lists down targets', async () => {
    await run({ at: day(9), routes: healthyRoutes(day(9)) });
    const routes = { ...healthyRoutes(day(16)), ntfy: () => new Response('x', { status: 500 }) };
    const result = await run({ at: day(16), routes });
    expect(result.stub.discordPosts()).toHaveLength(1);
    expect(result.stub.discordPosts()[0]?.content).toBe(
      '🔴 **DOWN** `ntfy`: HTTP 500\n\n' +
        '📋 Daily watchdog summary: 3/4 up\n' +
        '🟢 `delivery-api` up since 10-19 09:00\n' +
        '🟢 `provisioning-api` up since 10-19 09:00\n' +
        '🔴 `ntfy` down since 10-19 16:00: HTTP 500\n' +
        '🟢 `urls4irl-site` up since 10-19 09:00',
    );
  });
});

describe('held messages', () => {
  const day = (hour: number, minute = 0) => Date.UTC(2026, 9, 19, hour, minute, 0);
  const nextDay16 = Date.UTC(2026, 9, 20, 16, 0, 0);

  const ALERT_LINES =
    '🟠 **HELD** 3 app messages waiting, oldest 1 h: add a route or destination\n↳ `urls4irl` 3';
  const SUMMARY_9AM =
    '📋 Daily watchdog summary: 4/4 up\n' +
    '🟢 `delivery-api` up since 10-19 09:00\n' +
    '🟢 `provisioning-api` up since 10-19 09:00\n' +
    '🟢 `ntfy` up since 10-19 09:00\n' +
    '🟢 `urls4irl-site` up since 10-19 09:00';

  function zeroBlock(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return heldBlock({
      total: 0,
      messages: { count: 0, oldest_held_at: null, oldest_age_seconds: null },
      unassigned_alerts: { count: 0 },
      apps: [],
      ...overrides,
    });
  }

  function withHeld(
    at: number,
    held: unknown,
    overrides: Partial<Routes> = {},
    status = 200,
    bodyStatus = 'ok',
  ): Routes {
    return { ...healthyRoutes(at), delivery: heldDelivery({ now: at, held, status, bodyStatus }), ...overrides };
  }

  async function storedRaw(): Promise<string | null> {
    return env.WATCHDOG_STATE.get('state');
  }

  async function storedHeldJson(): Promise<string> {
    return JSON.stringify((await readStoredState())?.held);
  }

  async function openAlertAt(at: number): Promise<void> {
    await run({ at: day(9), routes: healthyRoutes(day(9)) });
    await run({ at, routes: withHeld(at, heldBlock()) });
  }

  function allContent(stub: { discordPosts: () => Array<{ content: string }> }): string {
    return stub.discordPosts().map((post) => post.content).join('\n');
  }

  it('ignores an older /readyz without a held block: no line, no key, no extra write', async () => {
    await run({ at: MORNING, routes: healthyRoutes(MORNING) });
    const second = await run({ at: MORNING + 5 * MINUTE, routes: healthyRoutes(MORNING + 5 * MINUTE) });
    expect(second.stub.discordPosts()).toHaveLength(0);
    expect(second.kv.put).not.toHaveBeenCalled();
    expect((await readStoredState())?.held).toBeUndefined();
    expect(await storedRaw()).not.toContain('held');
  });

  it('posts the first alert once and stays quiet on later runs with the same stored document', async () => {
    await run({ at: day(9), routes: healthyRoutes(day(9)) });
    const first = await run({ at: day(10), routes: withHeld(day(10), heldBlock()) });
    expect(first.stub.discordPosts().map((post) => post.content)).toEqual([ALERT_LINES]);
    expect(first.kv.put).toHaveBeenCalledTimes(1);
    expect((await readStoredState())?.held).toEqual({
      alert_since: '2026-10-19T10:00:00.000Z',
      last_reminder_date: '2026-10-18',
      zero_seen_at: null,
    });

    const rawBefore = await storedRaw();
    for (const step of [1, 2, 3]) {
      const at = day(10) + step * 5 * MINUTE;
      const quiet = await run({ at, routes: withHeld(at, heldBlock()) });
      expect(quiet.stub.discordPosts()).toHaveLength(0);
      expect(quiet.kv.put).not.toHaveBeenCalled();
    }
    expect(await storedRaw()).toBe(rawBefore);
  });

  it('puts held lines and a DOWN line in one message: change lines, then the held section', async () => {
    await run({ at: day(9), routes: healthyRoutes(day(9)) });
    const routes = withHeld(day(10), heldBlock(), { ntfy: () => new Response('x', { status: 500 }) });
    const result = await run({ at: day(10), routes });
    expect(result.stub.discordPosts().map((post) => post.content)).toEqual([
      '🔴 **DOWN** `ntfy`: HTTP 500\n\n' + ALERT_LINES,
    ]);
  });

  it('puts the held alert before the daily summary in the same message', async () => {
    await run({ at: day(9), routes: healthyRoutes(day(9)) });
    const result = await run({ at: day(16), routes: withHeld(day(16), heldBlock()) });
    expect(result.stub.discordPosts().map((post) => post.content)).toEqual([ALERT_LINES + '\n\n' + SUMMARY_9AM]);
  });

  it('posts the daily reminder once on the next date at 16:00', async () => {
    await run({ at: day(9), routes: healthyRoutes(day(9)) });
    await run({ at: day(12), routes: withHeld(day(12), heldBlock()) });
    expect((await readStoredState())?.held?.last_reminder_date).toBe('2026-10-19');

    const sameDay = await run({ at: day(16, 5), routes: withHeld(day(16, 5), heldBlock()) });
    expect(allContent(sameDay.stub)).not.toContain('STILL HELD');

    const reminder = await run({ at: nextDay16, routes: withHeld(nextDay16, heldBlock()) });
    const content = reminder.stub.discordPosts()[0]?.content ?? '';
    expect(reminder.stub.discordPosts()).toHaveLength(1);
    expect(content).toContain(
      '⏰ **STILL HELD** (since 10-19 12:00) 3 app messages waiting, oldest 1 h: add a route or destination\n' +
        '↳ `urls4irl` 3\n' +
        'ℹ️ Held messages are deleted after 7 days (default).',
    );
    expect((await readStoredState())?.held?.last_reminder_date).toBe('2026-10-20');

    const again = await run({ at: nextDay16 + 5 * MINUTE, routes: withHeld(nextDay16 + 5 * MINUTE, heldBlock()) });
    expect(allContent(again.stub)).not.toContain('STILL HELD');
    expect(again.kv.put).not.toHaveBeenCalled();
  });

  it('posts the recovery once after two consecutive fresh zero runs and removes held from KV', async () => {
    await openAlertAt(day(12));
    const firstZero = await run({ at: day(12, 5), routes: withHeld(day(12, 5), zeroBlock()) });
    expect(firstZero.stub.discordPosts()).toHaveLength(0);
    // A zero-streak write (nothing posted) goes through the normal write path.
    expect(firstZero.kv.put).toHaveBeenCalledTimes(1);
    expect((await readStoredState())?.held?.zero_seen_at).toBe('2026-10-19T12:05:00.000Z');

    const secondZero = await run({ at: day(12, 10), routes: withHeld(day(12, 10), zeroBlock()) });
    expect(secondZero.stub.discordPosts().map((post) => post.content)).toEqual(['🟢 **HELD CLEARED** after 10 min']);
    expect((await readStoredState())?.held).toBeUndefined();
    expect(await storedRaw()).not.toContain('held');

    const third = await run({ at: day(12, 15), routes: withHeld(day(12, 15), zeroBlock()) });
    expect(third.stub.discordPosts()).toHaveLength(0);
    expect(third.kv.put).not.toHaveBeenCalled();
  });

  it('leaves held byte-identical and posts no held line for a non-200, a timeout, available:false and malformed blocks', async () => {
    await openAlertAt(day(12));
    const heldBefore = await storedHeldJson();
    const cases: Array<{ name: string; routes: (at: number) => Routes }> = [
      { name: 'non-200', routes: (at) => ({ ...healthyRoutes(at), delivery: downDelivery(500) }) },
      { name: 'unavailable', routes: (at) => withHeld(at, { available: false }) },
      { name: 'malformed', routes: (at) => withHeld(at, heldBlock({ messages: { count: 'many' } })) },
      { name: 'schema_mismatch', routes: (at) => withHeld(at, zeroBlock(), {}, 503, 'schema_mismatch') },
    ];
    for (const [index, { name, routes }] of cases.entries()) {
      const at = day(12, 5 + index * 5);
      const result = await run({ at, routes: routes(at) });
      expect(allContent(result.stub), name).not.toContain('HELD');
      expect(await storedHeldJson(), name).toBe(heldBefore);
    }
  });

  it('leaves held byte-identical when the delivery probe times out', async () => {
    await openAlertAt(day(12));
    const heldBefore = await storedHeldJson();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const hang: Routes['delivery'] = ({ init }) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
    const at = day(12, 5);
    const stub = stubFetch({ ...healthyRoutes(at), delivery: hang });
    const kv = spyKv();
    const pending = runScheduled({ at, workerEnv: buildEnv({ kv: kv.kv }) });
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(RETRY_TIMEOUT_ADVANCE_MS);
    await pending;
    expect(allContent(stub)).not.toContain('HELD');
    expect(await storedHeldJson()).toBe(heldBefore);
  });

  it('decides a stale block on its counts and adds the stale line', async () => {
    await run({ at: day(9), routes: healthyRoutes(day(9)) });
    const result = await run({ at: day(10), routes: withHeld(day(10), heldBlock({ stale: true })) });
    expect(result.stub.discordPosts().map((post) => post.content)).toEqual([
      ALERT_LINES + '\n⚠️ Held counts are stale (delivery-api could not refresh them).',
    ]);
  });

  it('writes no state when the first alert post fails, and posts the same alert next run', async () => {
    await run({ at: day(9), routes: healthyRoutes(day(9)) });
    const failed = await run({
      at: day(10),
      routes: withHeld(day(10), heldBlock(), { discord: () => new Response('no', { status: 500 }) }),
    });
    expect(failed.kv.put).not.toHaveBeenCalled();
    expect((await readStoredState())?.held).toBeUndefined();

    const retried = await run({ at: day(10, 5), routes: withHeld(day(10, 5), heldBlock()) });
    expect(retried.stub.discordPosts().map((post) => post.content)).toEqual([ALERT_LINES]);
    expect((await readStoredState())?.held?.alert_since).toBe('2026-10-19T10:05:00.000Z');
  });

  it('keeps the alert open when the recovery post fails', async () => {
    await openAlertAt(day(12));
    await run({ at: day(12, 5), routes: withHeld(day(12, 5), zeroBlock()) });
    const failed = await run({
      at: day(12, 10),
      routes: withHeld(day(12, 10), zeroBlock(), { discord: () => new Response('no', { status: 500 }) }),
    });
    expect(failed.kv.put).not.toHaveBeenCalled();
    expect((await readStoredState())?.held).toBeDefined();
  });

  it('posts no held line when the state read throws', async () => {
    const result = await run({
      at: day(10),
      routes: withHeld(day(10), heldBlock()),
      kvOptions: { getThrows: true },
    });
    expect(allContent(result.stub)).not.toContain('HELD');
    expect(result.kv.put).not.toHaveBeenCalled();
  });

  it('posts no held line and writes no held for a stored invalid state', async () => {
    await env.WATCHDOG_STATE.put('state', 'not json at all');
    const result = await run({ at: day(10), routes: withHeld(day(10), heldBlock()) });
    expect(allContent(result.stub)).not.toContain('HELD');
    expect((await readStoredState())?.held).toBeUndefined();
  });

  it('repairs an invalid state on a DOWN post without held (accepted one-time reset)', async () => {
    await env.WATCHDOG_STATE.put('state', 'not json at all');
    const routes = withHeld(day(10), heldBlock(), { ntfy: () => new Response('x', { status: 500 }) });
    const result = await run({ at: day(10), routes });
    expect(allContent(result.stub)).toContain('DOWN');
    expect(allContent(result.stub)).not.toContain('HELD');
    expect((await readStoredState())?.held).toBeUndefined();
  });

  it('does not close the alert on stale all-zero blocks, and a fresh zero afterwards starts the streak', async () => {
    await openAlertAt(day(12));
    const heldBefore = await storedHeldJson();
    for (const step of [1, 2]) {
      const at = day(12) + step * 5 * MINUTE;
      const result = await run({ at, routes: withHeld(at, zeroBlock({ stale: true })) });
      expect(result.stub.discordPosts()).toHaveLength(0);
      expect(result.kv.put).not.toHaveBeenCalled();
      expect(await storedHeldJson()).toBe(heldBefore);
    }
    const at = day(12, 15);
    const fresh = await run({ at, routes: withHeld(at, zeroBlock()) });
    expect(fresh.stub.discordPosts()).toHaveLength(0);
    expect((await readStoredState())?.held?.zero_seen_at).toBe('2026-10-19T12:15:00.000Z');
  });

  it('keeps the worst-case combined message within 2000 characters and keeps the STILL HELD headline', async () => {
    await run({ at: day(9), routes: healthyRoutes(day(9)) });
    const apps = Array.from({ length: 20 }, (_unused, index) => ({
      app_id: `${String.fromCharCode(97 + index)}`.repeat(40),
      count: 100 - index,
    }));
    const block = heldBlock({
      stale: true,
      total: 400,
      messages: { count: 300, oldest_held_at: '2026-10-19T09:00:00Z', oldest_age_seconds: 200_000 },
      unassigned_alerts: { count: 40 },
      apps,
      apps_more: 15,
    });
    await run({ at: day(12), routes: withHeld(day(12), block) });
    const routes = withHeld(nextDay16, block, {
      provisioning: () => new Response('x', { status: 500 }),
      ntfy: () => new Response('x', { status: 500 }),
    });
    const result = await run({ at: nextDay16, routes });
    const content = result.stub.discordPosts()[0]?.content ?? '';
    expect(content.length).toBeLessThanOrEqual(DISCORD_CONTENT_LIMIT);
    expect(content).toContain('STILL HELD');
    expect(content).toContain('DOWN');
    expect(content).toContain('Daily watchdog summary');
  });

  it('keeps one get and at most one put per run across alert, reminder and recovery', async () => {
    await run({ at: day(9), routes: healthyRoutes(day(9)) });
    const sequence: Array<{ at: number; held: unknown }> = [
      { at: day(12), held: heldBlock() },
      { at: day(12, 5), held: heldBlock() },
      { at: nextDay16, held: heldBlock() },
      { at: nextDay16 + 5 * MINUTE, held: zeroBlock() },
      { at: nextDay16 + 10 * MINUTE, held: zeroBlock() },
    ];
    for (const { at, held } of sequence) {
      const { kv } = await run({ at, routes: withHeld(at, held) });
      expect(kv.get).toHaveBeenCalledTimes(2);
      expect(kv.put.mock.calls.length).toBeLessThanOrEqual(1);
    }
    expect((await readStoredState())?.held).toBeUndefined();
  });

  it('logs held=ok/stale/none and held_alert=open/closed on the run line', async () => {
    await run({ at: day(9), routes: healthyRoutes(day(9)) });
    logSpy.mockClear();
    await run({ at: day(10), routes: withHeld(day(10), heldBlock()) });
    expect(logLines()).toContainEqual(expect.stringMatching(/^watchdog: run .* held=ok held_alert=open pending_health=absent pending_alerts=0 report=pushed external=\d+ external_source=\w+ list_outage=\w+ not_checked=0$/));
    logSpy.mockClear();
    await run({ at: day(10, 5), routes: withHeld(day(10, 5), heldBlock({ stale: true })) });
    expect(logLines()).toContainEqual(expect.stringMatching(/^watchdog: run .* held=stale held_alert=open pending_health=absent pending_alerts=0 report=pushed external=\d+ external_source=\w+ list_outage=\w+ not_checked=0$/));
    logSpy.mockClear();
    await run({ at: day(10, 10), routes: withHeld(day(10, 10), heldBlock()), kvOptions: { getThrows: true } });
    expect(logLines()).toContainEqual(expect.stringMatching(/^watchdog: run .* held=none held_alert=closed pending_health=none pending_alerts=0 report=pushed external=\d+ external_source=\w+ list_outage=skipped not_checked=0$/));
  });

  it('never puts the webhook URL or Access secrets in held lines', async () => {
    await run({ at: day(9), routes: healthyRoutes(day(9)) });
    const result = await run({ at: day(10), routes: withHeld(day(10), heldBlock()) });
    const content = allContent(result.stub);
    expect(content).toContain('HELD');
    expect(content).not.toContain(WEBHOOK_URL);
    expect(content).not.toContain('webhook-token-abc');
    expect(content).not.toContain(ACCESS_SECRET);
    expect(content).not.toContain(ACCESS_ID);
  });
});

describe('write budget', () => {
  it('writes the external list exactly 48 times across 288 healthy runs (30-minute stamp refresh)', async () => {
    let listPuts = 0;
    for (let runIndex = 0; runIndex < 288; runIndex += 1) {
      const at = MORNING + runIndex * 5 * MINUTE;
      const routes: Routes = {
        ...healthyRoutes(at),
        targets: () => Response.json({ targets: [externalSpec()] }),
        external: { 'https://api.example.com/health': () => new Response('ok') },
      };
      const { kv } = await run({ at, routes });
      listPuts += kv.put.mock.calls.filter(([key]) => key === 'external_targets').length;
    }
    expect(listPuts).toBe(48);
  });

  it('never performs more than two puts per run, so 288 runs cannot exceed 336 writes', async () => {
    let totalPuts = 0;
    for (let runIndex = 0; runIndex < 288; runIndex += 1) {
      const at = MORNING + runIndex * 5 * MINUTE;
      // Worst case: ntfy flaps every run, so every run changes state and posts.
      const flapping = runIndex % 2 === 0 ? () => new Response('x', { status: 500 }) : () => Response.json({ healthy: true });
      const { kv } = await run({ at, routes: { ...healthyRoutes(at), ntfy: flapping } });
      expect(kv.get.mock.calls.length).toBe(2);
      expect(kv.put.mock.calls.length).toBeLessThanOrEqual(2);
      totalPuts += kv.put.mock.calls.length;
    }
    expect(totalPuts).toBeLessThanOrEqual(288 + 48);
  });
});

describe('external targets', () => {
  const EXT_URL = 'https://api.example.com/health';
  const SUMMARY_AT = Date.UTC(2026, 9, 19, 16, 0, 0);

  function listOf(...specs: ReturnType<typeof externalSpec>[]): Routes['targets'] {
    return () => Response.json({ targets: specs });
  }

  function externalRoutes({
    at,
    specs,
    routes,
  }: {
    at: number;
    specs: ReturnType<typeof externalSpec>[];
    routes: Record<string, Routes['ntfy']>;
  }): Routes {
    return { ...healthyRoutes(at), targets: listOf(...specs), external: routes };
  }

  const okRoute: Routes['ntfy'] = () => new Response('ok');
  const boomRoute: Routes['ntfy'] = () => new Response('boom', { status: 500 });

  function hang(): Routes['ntfy'] {
    return ({ init }) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
  }

  it('alerts DOWN with the label, then RECOVERED with the label', async () => {
    const specs = [externalSpec()];
    const down = await run({ at: MORNING, routes: externalRoutes({ at: MORNING, specs, routes: { [EXT_URL]: boomRoute } }) });
    expect(down.stub.discordPosts().map((post) => post.content)).toEqual([
      '🔴 **DOWN** **urls4irl / site**: unexpected status (HTTP 500)',
    ]);
    const later = MORNING + 5 * MINUTE;
    const up = await run({ at: later, routes: externalRoutes({ at: later, specs, routes: { [EXT_URL]: okRoute } }) });
    expect(up.stub.discordPosts().map((post) => post.content)).toEqual([
      '🟢 **RECOVERED** **urls4irl / site** after 5 min',
    ]);
  });

  it('still probes the cached list and alerts when delivery-api and the list route are both down', async () => {
    const specs = [externalSpec()];
    await run({ at: MORNING, routes: externalRoutes({ at: MORNING, specs, routes: { [EXT_URL]: okRoute } }) });
    const later = MORNING + 5 * MINUTE;
    const outage: Routes = {
      ...externalRoutes({ at: later, specs, routes: { [EXT_URL]: boomRoute } }),
      delivery: downDelivery(502),
      targets: () => new Response('bad gateway', { status: 502 }),
    };
    const { stub } = await run({ at: later, routes: outage });
    const content = stub.discordPosts().map((post) => post.content).join('\n');
    expect(content).toContain('🔴 **DOWN** `delivery-api`');
    expect(content).toContain('🔴 **DOWN** **urls4irl / site**: unexpected status (HTTP 500)');
  });

  it('probes hardcoded targets only, without throwing, when the list fails and there is no cache', async () => {
    const routes: Routes = { ...healthyRoutes(MORNING), targets: () => new Response('no', { status: 500 }) };
    const { stub } = await run({ at: MORNING, routes });
    expect(stub.callsTo(EXT_URL)).toHaveLength(0);
    expect(stub.reportPosts()[0]!.targets).toHaveLength(4);
    expect(logLines()).toContainEqual(expect.stringContaining('external=0 external_source=none'));
  });

  it('counts a listed 301 as up, an unlisted one as down, and keeps a hardcoded 3xx down', async () => {
    const redirect: Routes['ntfy'] = () => new Response(null, { status: 301, headers: { Location: 'https://x.test/' } });
    const listed = await run({
      at: MORNING,
      routes: externalRoutes({
        at: MORNING,
        specs: [externalSpec({ expected_statuses: [200, 301] })],
        routes: { [EXT_URL]: redirect },
      }),
    });
    expect(listed.stub.discordPosts()).toHaveLength(0);
    expect(listed.stub.callsTo(EXT_URL)).toHaveLength(1);
    expect((await readStoredState())?.targets['probe-1']?.status).toBe('up');
    await env.WATCHDOG_STATE.delete('state');
    const unlisted = await run({
      at: MORNING,
      routes: externalRoutes({ at: MORNING, specs: [externalSpec()], routes: { [EXT_URL]: redirect } }),
    });
    expect(unlisted.stub.discordPosts().map((post) => post.content)).toEqual([
      '🔴 **DOWN** **urls4irl / site**: unexpected redirect (HTTP 301)',
    ]);
    await env.WATCHDOG_STATE.delete('state');
    const hardcoded = await run({
      at: MORNING,
      routes: { ...externalRoutes({ at: MORNING, specs: [], routes: {} }), ntfy: redirect },
    });
    expect(hardcoded.stub.discordPosts().map((post) => post.content)).toEqual([
      '🔴 **DOWN** `ntfy`: unexpected redirect (HTTP 301)',
    ]);
  });

  it('judges body_match on a hit and a miss', async () => {
    const specs = [externalSpec({ body_match: 'all systems go' })];
    const hit = await run({
      at: MORNING,
      routes: externalRoutes({ at: MORNING, specs, routes: { [EXT_URL]: () => new Response('status: all systems go') } }),
    });
    expect(hit.stub.discordPosts()).toHaveLength(0);
    await env.WATCHDOG_STATE.delete('state');
    const miss = await run({
      at: MORNING,
      routes: externalRoutes({ at: MORNING, specs, routes: { [EXT_URL]: () => new Response('nope') } }),
    });
    expect(miss.stub.discordPosts().map((post) => post.content)).toEqual([
      '🔴 **DOWN** **urls4irl / site**: expected text not found',
    ]);
  });

  it('reads at most 64 KiB when matching a body', async () => {
    const specs = [externalSpec({ body_match: 'NEEDLE' })];
    const late = await run({
      at: MORNING,
      routes: externalRoutes({
        at: MORNING,
        specs,
        routes: { [EXT_URL]: () => new Response('a'.repeat(64 * 1024) + 'NEEDLE') },
      }),
    });
    expect(late.stub.discordPosts().map((post) => post.content)).toEqual([
      '🔴 **DOWN** **urls4irl / site**: expected text not found',
    ]);
    await env.WATCHDOG_STATE.delete('state');
    const early = await run({
      at: MORNING,
      routes: externalRoutes({
        at: MORNING,
        specs,
        routes: { [EXT_URL]: () => new Response('a'.repeat(60 * 1024) + 'NEEDLE') },
      }),
    });
    expect(early.stub.discordPosts()).toHaveLength(0);
  });

  it('honors the per-target timeout and names it (hardcoded targets keep "10 s" in the tests above)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let aborted = false;
    const hung = hang();
    const stub = stubFetch(
      externalRoutes({
        at: MORNING,
        specs: [externalSpec({ timeout_seconds: 5 })],
        routes: {
          [EXT_URL]: (call) => {
            call.init.signal?.addEventListener('abort', () => {
              aborted = true;
            });
            return hung(call);
          },
        },
      }),
    );
    const kv = spyKv();
    const pending = runScheduled({ at: MORNING, workerEnv: buildEnv({ kv: kv.kv }) });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(5_100);
    await pending;
    expect(stub.discordPosts().map((post) => post.content)).toEqual([
      '🔴 **DOWN** **urls4irl / site**: timeout after 5 s',
    ]);
  });

  it('bounds a multi-chunk body read at 64 KiB, including a needle straddling the edge', async () => {
    const chunked = (...parts: string[]): Response =>
      new Response(
        new ReadableStream({
          start(controller) {
            for (const part of parts) controller.enqueue(new TextEncoder().encode(part));
            controller.close();
          },
        }),
      );
    const target = externalTarget({ spec: externalSpec({ body_match: 'NEEDLE' }) });
    const verdictOf = async (response: Response) => (await target.evaluate({ response, now: MORNING })).ok;
    expect(await verdictOf(chunked('a'.repeat(60 * 1024), 'b'.repeat(10 * 1024) + 'NEEDLE'))).toBe(false);
    expect(await verdictOf(chunked('a'.repeat(64 * 1024 - 3) + 'NEEDLE'))).toBe(false);
    expect(await verdictOf(chunked('a'.repeat(60 * 1024), 'NEEDLE'))).toBe(true);
  });

  it('releases the body on every path that does not read it all', async () => {
    let cancels = 0;
    const tracked = (status: number): Response =>
      new Response(
        new ReadableStream({
          pull(controller) {
            controller.enqueue(new TextEncoder().encode('x'.repeat(1024)));
          },
          cancel() {
            cancels += 1;
          },
        }),
        { status },
      );
    const mismatch = externalTarget({ spec: externalSpec() });
    await mismatch.evaluate({ response: tracked(500), now: MORNING });
    await mismatch.evaluate({ response: tracked(200), now: MORNING });
    await externalTarget({ spec: externalSpec({ body_match: 'never' }) }).evaluate({
      response: tracked(200),
      now: MORNING,
    });
    expect(cancels).toBe(3);
  });

  it('caps an external timeout at 10 s', () => {
    expect(externalTarget({ spec: externalSpec({ timeout_seconds: 30 }) }).timeoutMs).toBe(10_000);
    expect(externalTarget({ spec: externalSpec({ timeout_seconds: 5 }) }).timeoutMs).toBe(5_000);
  });

  it('probes at most 4 external targets at once and arms each timeout at dispatch', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const specs = Array.from({ length: 12 }, (_unused, index) =>
      externalSpec({ id: `probe-${index + 1}`, url: `https://api${index + 1}.example.com/health`, timeout_seconds: 1 }),
    );
    let inFlight = 0;
    let peak = 0;
    const tracked = (inner: Routes['ntfy']): Routes['ntfy'] => async (call) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      try {
        return await inner(call);
      } finally {
        inFlight -= 1;
      }
    };
    const routes: Record<string, Routes['ntfy']> = {};
    specs.forEach((spec, index) => {
      routes[spec.url] = tracked(index < 4 ? hang() : okRoute);
    });
    stubFetch(externalRoutes({ at: MORNING, specs, routes }));
    const kv = spyKv();
    const pending = runScheduled({ at: MORNING, workerEnv: buildEnv({ kv: kv.kv }) });
    await vi.advanceTimersByTimeAsync(10_000);
    await pending;
    expect(peak).toBe(4);
    const state = await readStoredState();
    expect(state?.targets['probe-1']?.status).toBe('down');
    expect(state?.targets['probe-12']?.status).toBe('up');
    expect(state?.targets['probe-5']?.status).toBe('up');
  });

  it('names external targets by label in the daily summary and logs the external tokens', async () => {
    const { stub } = await run({
      at: SUMMARY_AT,
      routes: externalRoutes({ at: SUMMARY_AT, specs: [externalSpec()], routes: { [EXT_URL]: okRoute } }),
    });
    const summary = stub.discordPosts().map((post) => post.content).join('\n');
    expect(summary).toContain('**urls4irl / site** up since');
    expect(summary).toContain('`ntfy` up since');
    expect(summary).not.toContain('External probe list is stale');
    expect(logLines()).toContainEqual(expect.stringMatching(/^watchdog: run .* external=1 external_source=fresh list_outage=none not_checked=0$/));
  });

  it('names a down external target by label in the daily summary and keeps hardcoded lines id-only', async () => {
    const { stub } = await run({
      at: SUMMARY_AT,
      routes: externalRoutes({ at: SUMMARY_AT, specs: [externalSpec()], routes: { [EXT_URL]: boomRoute } }),
    });
    const summary = stub.discordPosts().map((post) => post.content).join('\n');
    expect(summary).toMatch(/\*\*urls4irl \/ site\*\* down since [^\n]*: unexpected status \(HTTP 500\)/);
    expect(summary).toMatch(/`ntfy` up since/);
    expect(summary).not.toContain('`ntfy` urls4irl');
  });

  describe('readable names', () => {
    const NAME_AT = MORNING;

    /** A wire entry: the spec plus the wire-only `display_label` key. */
    function wire(id: string, label: string, displayLabel: unknown, url: string): ReturnType<typeof externalSpec> {
      return { ...externalSpec({ id, label, url }), display_label: displayLabel } as unknown as ReturnType<typeof externalSpec>;
    }

    async function downPosts(specs: ReturnType<typeof externalSpec>[]): Promise<string[]> {
      const routes: Record<string, Routes['ntfy']> = {};
      for (const spec of specs) routes[spec.url] = boomRoute;
      const { stub } = await run({ at: NAME_AT, routes: externalRoutes({ at: NAME_AT, specs, routes }) });
      return stub.discordPosts().map((post) => post.content);
    }

    it('shows only the label for a labelled target', async () => {
      const posts = await downPosts([wire('probe-1', 'urls4irl/site', 'Chores site', EXT_URL)]);
      expect(posts).toEqual(['🔴 **DOWN** **Chores site**: unexpected status (HTTP 500)']);
    });

    it('escapes markdown, link, heading and mention syntax in a label', async () => {
      const posts = await downPosts([
        wire('probe-1', 'urls4irl/site', 'a*b_c [x](http://e) <@everyone> # h', EXT_URL),
      ]);
      expect(posts[0]).toBe(
        '🔴 **DOWN** **a\\*b\\_c \\[x\\]\\(http://e\\) \\<@everyone\\> \\# h**: unexpected status (HTTP 500)',
      );
    });

    it('falls back to app / name for an over-long display label without dropping the target', async () => {
      const posts = await downPosts([wire('probe-1', 'urls4irl/site', '*'.repeat(90), EXT_URL)]);
      expect(posts).toEqual(['🔴 **DOWN** **urls4irl / site**: unexpected status (HTTP 500)']);
    });

    it('disambiguates two targets with the same name, cutting each part on its own', async () => {
      const posts = await downPosts([
        wire('probe-1', 'urls4irl/site', 'Same', EXT_URL),
        wire('probe-2', 'chores4irl/chores_site', 'Same', 'https://b.example.com/health'),
        wire('probe-3', 'x/y', 'Unique', 'https://c.example.com/health'),
      ]);
      const content = posts.join('\n');
      expect(content).toContain('**Same (urls4irl / site)**');
      expect(content).toContain('**Same (chores4irl / chores\\_site)**');
      expect(content).toContain('**Unique**:');
      const long = 'a'.repeat(80);
      const longPosts = await downPosts([
        wire('probe-4', `${'b'.repeat(63)}/${'c'.repeat(63)}`, long, 'https://d.example.com/health'),
        wire('probe-5', `${'b'.repeat(63)}/${'c'.repeat(63)}`, long, 'https://e.example.com/health'),
      ]);
      expect(longPosts.join('\n')).toContain(`**${long} (${'b'.repeat(63)} / ${'c'.repeat(63)})**`);
    });

    it('never posts a probe id, in DOWN, RECOVERED or the summary', async () => {
      const specs = [wire('probe-1', 'urls4irl/site', null, EXT_URL), wire('probe-2', 'a/b', 'Named', 'https://b.example.com/health')];
      const contents: string[] = [];
      const down = await run({
        at: SUMMARY_AT,
        routes: externalRoutes({ at: SUMMARY_AT, specs, routes: { [EXT_URL]: boomRoute, 'https://b.example.com/health': okRoute } }),
      });
      contents.push(...down.stub.discordPosts().map((post) => post.content));
      const later = SUMMARY_AT + 5 * MINUTE;
      const up = await run({
        at: later,
        routes: externalRoutes({ at: later, specs, routes: { [EXT_URL]: okRoute, 'https://b.example.com/health': okRoute } }),
      });
      contents.push(...up.stub.discordPosts().map((post) => post.content));
      expect(contents.join('\n')).toMatch(/up since/);
      expect(contents.join('\n')).toContain('RECOVERED');
      for (const content of contents) {
        expect(content).not.toMatch(/probe-\d/);
      }
    });

    it('shows the label on the summary healthy line', async () => {
      const { stub } = await run({
        at: SUMMARY_AT,
        routes: externalRoutes({
          at: SUMMARY_AT,
          specs: [wire('probe-1', 'urls4irl/site', 'Chores site', EXT_URL)],
          routes: { [EXT_URL]: okRoute },
        }),
      });
      expect(stub.discordPosts().map((post) => post.content).join('\n')).toContain('🟢 **Chores site** up since');
    });
  });

  it('adds the stale-list line to the summary for a cached list after a 401', async () => {
    const specs = [externalSpec()];
    await run({ at: MORNING, routes: externalRoutes({ at: MORNING, specs, routes: { [EXT_URL]: okRoute } }) });
    const { stub } = await run({
      at: SUMMARY_AT,
      routes: {
        ...externalRoutes({ at: SUMMARY_AT, specs, routes: { [EXT_URL]: okRoute } }),
        targets: () => new Response('no', { status: 401 }),
      },
    });
    expect(stub.discordPosts().map((post) => post.content).join('\n')).toContain(
      '⚠️ External probe list is stale: using the cached list (fetch failed with HTTP 401)',
    );
  });

  it('adds the stale-list line with no list and no response, and for an invalid list', async () => {
    const none = await run({
      at: SUMMARY_AT,
      routes: {
        ...healthyRoutes(SUMMARY_AT),
        targets: () => {
          throw new TypeError('network');
        },
      },
    });
    expect(none.stub.discordPosts().map((post) => post.content).join('\n')).toContain(
      '⚠️ External probe list is stale: using no list (fetch got no response)',
    );
    await env.WATCHDOG_STATE.delete('state');
    const invalid = await run({
      at: SUMMARY_AT,
      routes: { ...healthyRoutes(SUMMARY_AT), targets: () => Response.json({ nope: true }) },
    });
    expect(invalid.stub.discordPosts().map((post) => post.content).join('\n')).toContain(
      'using no list (fetch returned an invalid list)',
    );
  });

  it('retries a failing external target once before reporting it down', async () => {
    const { stub } = await run({
      at: MORNING,
      routes: externalRoutes({
        at: MORNING,
        specs: [externalSpec()],
        routes: { [EXT_URL]: failThenRecover({ status: 500, after: okRoute }) },
      }),
    });
    expect(stub.callsTo(EXT_URL)).toHaveLength(2);
    expect(stub.discordPosts()).toHaveLength(0);
  });

  it('sends no Access, Authorization or health-token header to an external target', async () => {
    const { stub } = await run({
      at: MORNING,
      routes: externalRoutes({ at: MORNING, specs: [externalSpec()], routes: { [EXT_URL]: okRoute } }),
    });
    expect(stub.callsTo(EXT_URL)[0]!.init.redirect).toBe('manual');
    const headers = new Headers(stub.callsTo(EXT_URL)[0]!.init.headers);
    expect(headers.get('CF-Access-Client-Id')).toBeNull();
    expect(headers.get('CF-Access-Client-Secret')).toBeNull();
    expect(headers.get('Authorization')).toBeNull();
    expect(headers.get('X-Health-Token')).toBeNull();
  });

  it('drops a target removed from the list silently', async () => {
    await run({
      at: MORNING,
      routes: externalRoutes({ at: MORNING, specs: [externalSpec()], routes: { [EXT_URL]: boomRoute } }),
    });
    expect((await readStoredState())?.targets['probe-1']?.status).toBe('down');
    const later = MORNING + 5 * MINUTE;
    const { stub } = await run({ at: later, routes: externalRoutes({ at: later, specs: [], routes: {} }) });
    expect(stub.discordPosts()).toHaveLength(0);
    expect((await readStoredState())?.targets['probe-1']).toBeUndefined();
  });

  it('keeps an open external DOWN state, with no RECOVERED line, when there is no list and no cache', async () => {
    await run({
      at: MORNING,
      routes: externalRoutes({ at: MORNING, specs: [externalSpec()], routes: { [EXT_URL]: boomRoute } }),
    });
    await env.WATCHDOG_STATE.delete('external_targets');
    const later = MORNING + 5 * MINUTE;
    const { stub } = await run({
      at: later,
      routes: { ...healthyRoutes(later), targets: () => new Response('no', { status: 500 }) },
    });
    expect(stub.discordPosts()).toHaveLength(0);
    expect((await readStoredState())?.targets['probe-1']?.status).toBe('down');
    // The list returns: the carried state reconciles normally (still down, no repeat DOWN line).
    const back = later + 5 * MINUTE;
    const returned = await run({
      at: back,
      routes: externalRoutes({ at: back, specs: [externalSpec()], routes: { [EXT_URL]: boomRoute } }),
    });
    expect(returned.stub.discordPosts().filter((post) => post.content.includes('DOWN'))).toHaveLength(0);
    // A fresh list that omits the carried id drops it, with no line.
    const dropped = back + 5 * MINUTE;
    const gone = await run({ at: dropped, routes: externalRoutes({ at: dropped, specs: [], routes: {} }) });
    expect(gone.stub.discordPosts().filter((post) => post.content.includes('RECOVERED'))).toHaveLength(0);
    expect((await readStoredState())?.targets['probe-1']).toBeUndefined();
  });

  it('starts the hardcoded probes before the list fetch resolves', async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stub = stubFetch({
      ...externalRoutes({ at: MORNING, specs: [externalSpec()], routes: { [EXT_URL]: okRoute } }),
      targets: async () => {
        await gate;
        return Response.json({ targets: [externalSpec()] });
      },
    });
    const kv = spyKv();
    const pending = runScheduled({ at: MORNING, workerEnv: buildEnv({ kv: kv.kv }) });
    await vi.waitFor(() => {
      for (const url of [DELIVERY_URL, PROVISIONING_URL, NTFY_URL, URLS4IRL_URL]) {
        expect(stub.callsTo(url)).toHaveLength(1);
      }
    });
    expect(stub.callsTo(EXT_URL)).toHaveLength(0);
    release?.();
    await pending;
    expect(stub.callsTo(EXT_URL)).toHaveLength(1);
  });

  it('writes the external list to KV only when it changes', async () => {
    const routes = externalRoutes({ at: MORNING, specs: [externalSpec()], routes: { [EXT_URL]: okRoute } });
    const first = await run({ at: MORNING, routes });
    expect(first.kv.put.mock.calls.filter(([key]) => key === 'external_targets')).toHaveLength(1);
    const second = await run({ at: MORNING + 5 * MINUTE, routes });
    expect(second.kv.put.mock.calls.filter(([key]) => key === 'external_targets')).toHaveLength(0);
    expect(second.kv.get.mock.calls.map(([key]) => key).sort()).toEqual(['external_targets', 'state']);
    const refreshed = await run({ at: MORNING + 30 * MINUTE, routes });
    expect(refreshed.kv.put.mock.calls.filter(([key]) => key === 'external_targets')).toHaveLength(1);
  });

  it('builds a valid report for 4 hardcoded and 12 external targets under 16 KiB', () => {
    const awkward = '"\\'.repeat(250);
    const hardcodedIds = ['delivery-api', 'provisioning-api', 'ntfy', 'urls4irl-site'];
    const results: ProbeResult[] = [
      ...hardcodedIds.map((id) => ({
        id,
        verdict: { ok: false, detail: awkward },
        httpStatus: 599,
        durationMs: 2_147_483_647,
      })),
      ...Array.from({ length: 12 }, (_unused, index) => ({
        id: `probe-${'9'.repeat(17)}${String(index).padStart(2, '0')}`,
        label: 'a'.repeat(63) + '/' + 'b'.repeat(63),
        verdict: { ok: false, detail: 'unexpected status (HTTP 599)' },
        httpStatus: 599,
        durationMs: 2_147_483_647,
      })),
    ];
    const report = buildReport({ results, now: MORNING });
    const body = JSON.stringify(report);
    expect(report.targets).toHaveLength(16);
    for (const target of report.targets) {
      expect(target.id).toMatch(/^[a-z0-9][a-z0-9-]{0,62}$/);
    }
    expect(new TextEncoder().encode(body).length).toBeLessThan(16 * 1024);
    expect(body).not.toContain('a'.repeat(63) + '/');
  });
});

describe('probeTarget with both Access markers', () => {
  it('never sends the dedicated pair to an access:true target', async () => {
    const target: Target = {
      id: 'both',
      url: 'https://api.example.com/health',
      access: true,
      probeAccess: 'send',
      evaluate: async (): Promise<ProbeResult['verdict']> => ({ ok: true, detail: null }),
    };
    const stub = stubFetch({ ...healthyRoutes(MORNING), external: { [target.url]: () => new Response('ok') } });
    const kv = spyKv();
    const workerEnv = buildEnv({
      kv: kv.kv,
      CF_ACCESS_PROBE_CLIENT_ID: PROBE_ACCESS_ID,
      CF_ACCESS_PROBE_CLIENT_SECRET: PROBE_ACCESS_SECRET,
    });
    await probeTarget({ target, env: workerEnv, now: MORNING });
    const headers = new Headers(stub.callsTo(target.url)[0]!.init.headers);
    expect(headers.get('CF-Access-Client-Id')).toBe(ACCESS_ID);
    expect(headers.get('CF-Access-Client-Secret')).toBe(ACCESS_SECRET);
  });

  it('fails closed without any request for an untrusted target', async () => {
    const target: Target = {
      id: 'untrusted',
      url: 'https://api.example.com/health',
      access: false,
      probeAccess: 'untrusted',
      evaluate: async (): Promise<ProbeResult['verdict']> => ({ ok: true, detail: null }),
    };
    const stub = stubFetch({ ...healthyRoutes(MORNING), external: { [target.url]: () => new Response('ok') } });
    const workerEnv = buildEnv({ kv: spyKv().kv, CF_ACCESS_PROBE_CLIENT_ID: PROBE_ACCESS_ID, CF_ACCESS_PROBE_CLIENT_SECRET: PROBE_ACCESS_SECRET });
    const result = await probeTarget({ target, env: workerEnv, now: MORNING });
    expect(result.verdict).toEqual({
      ok: false,
      detail: 'not checked: Access permission could not be confirmed (target list unavailable)',
    });
    expect(result.httpStatus).toBeNull();
    expect(stub.callsTo(target.url)).toHaveLength(0);
  });
});

describe('dedicated Access token', () => {
  const EXT_URL = 'https://api.example.com/health';
  const OTHER_URL = 'https://other.example.com/health';
  const PAIR = { CF_ACCESS_PROBE_CLIENT_ID: PROBE_ACCESS_ID, CF_ACCESS_PROBE_CLIENT_SECRET: PROBE_ACCESS_SECRET };
  const okRoute: Routes['ntfy'] = () => new Response('ok');

  /** Wire form of a spec as the targets route returns it; `flag` is the raw `send_access_token` value. */
  function wire(spec: ReturnType<typeof externalSpec>, flag?: unknown): Record<string, unknown> {
    return flag === undefined ? { ...spec } : { ...spec, send_access_token: flag };
  }

  function routesFor({
    list,
    routes,
    targets,
  }: {
    list: Array<Record<string, unknown>>;
    routes: Record<string, Routes['ntfy']>;
    targets?: Routes['targets'];
  }): Routes {
    return { ...healthyRoutes(MORNING), targets: targets ?? (() => Response.json({ targets: list })), external: routes };
  }

  async function runWith({
    at = MORNING,
    routes,
    overrides = {},
  }: {
    at?: number;
    routes: Routes;
    overrides?: Partial<Parameters<typeof buildEnv>[0]>;
  }) {
    const stub = stubFetch(routes);
    const kv = spyKv();
    await runScheduled({ at, workerEnv: buildEnv({ kv: kv.kv, ...overrides }) });
    return { stub, kv };
  }

  function probeHeaders(call: { init: RequestInit }): { id: string | null; secret: string | null } {
    const headers = new Headers(call.init.headers);
    return { id: headers.get('CF-Access-Client-Id'), secret: headers.get('CF-Access-Client-Secret') };
  }

  function downDetail(stub: ReturnType<typeof stubFetch>): string {
    return String(stub.reportPosts()[0]!.targets.find((target) => target.id === 'probe-1')?.detail);
  }

  it('sends the dedicated pair to a fresh flagged target on every attempt, never the notifs-watchdog pair, and nothing to an unflagged one', async () => {
    const { stub } = await runWith({
      routes: routesFor({
        list: [wire(externalSpec(), true), wire(externalSpec({ id: 'probe-2', url: OTHER_URL }))],
        routes: { [EXT_URL]: () => new Response('boom', { status: 500 }), [OTHER_URL]: okRoute },
      }),
      overrides: PAIR,
    });
    const flaggedCalls = stub.callsTo(EXT_URL);
    expect(flaggedCalls).toHaveLength(2);
    for (const call of flaggedCalls) {
      expect(probeHeaders(call)).toEqual({ id: PROBE_ACCESS_ID, secret: PROBE_ACCESS_SECRET });
    }
    expect(probeHeaders(stub.callsTo(OTHER_URL)[0]!)).toEqual({ id: null, secret: null });
  });

  it('sends the token only to its own URL on a 302 and does not follow the Location', async () => {
    const { stub } = await runWith({
      routes: routesFor({
        list: [wire(externalSpec(), true)],
        routes: {
          [EXT_URL]: () => new Response(null, { status: 302, headers: { Location: 'https://login.example.com/' } }),
        },
      }),
      overrides: PAIR,
    });
    expect(stub.callsTo(EXT_URL)).toHaveLength(2);
    for (const call of stub.callsTo(EXT_URL)) {
      expect(call.init.redirect).toBe('manual');
      expect(probeHeaders(call)).toEqual({ id: PROBE_ACCESS_ID, secret: PROBE_ACCESS_SECRET });
    }
    expect(stub.calls.filter((call) => call.url.startsWith('https://login.example.com'))).toHaveLength(0);
  });

  it.each([
    ['unset', {}],
    ['half set', { CF_ACCESS_PROBE_CLIENT_ID: PROBE_ACCESS_ID }],
  ])('sends no Access headers to a flagged target when the pair is %s', async (_name, overrides) => {
    const { stub } = await runWith({
      routes: routesFor({ list: [wire(externalSpec(), true)], routes: { [EXT_URL]: okRoute } }),
      overrides,
    });
    expect(probeHeaders(stub.callsTo(EXT_URL)[0]!)).toEqual({ id: null, secret: null });
  });

  it('sends nothing and makes no request for a flagged target from a cache older than 90 min', async () => {
    await runWith({
      routes: routesFor({ list: [wire(externalSpec(), true)], routes: { [EXT_URL]: okRoute } }),
      overrides: PAIR,
    });
    const later = await runWith({
      at: MORNING + 90 * MINUTE + 1,
      routes: routesFor({
        list: [],
        routes: { [EXT_URL]: okRoute },
        targets: () => new Response('bad gateway', { status: 502 }),
      }),
      overrides: PAIR,
    });
    expect(later.stub.callsTo(EXT_URL)).toHaveLength(0);
    expect(later.stub.discordPosts()).toHaveLength(0);
    const everything = JSON.stringify(later.stub.reportPosts()) + consoleOutput();
    expect(everything.includes('Access permission could not be confirmed')).toBe(false);
  });

  it('still sends the pair from a cache exactly 90 min after the last fresh run', async () => {
    await runWith({
      routes: routesFor({ list: [wire(externalSpec(), true)], routes: { [EXT_URL]: okRoute } }),
      overrides: PAIR,
    });
    const later = await runWith({
      at: MORNING + 90 * MINUTE,
      routes: routesFor({
        list: [],
        routes: { [EXT_URL]: okRoute },
        targets: () => new Response('bad gateway', { status: 502 }),
      }),
      overrides: PAIR,
    });
    expect(later.stub.callsTo(EXT_URL)).toHaveLength(1);
    expect(probeHeaders(later.stub.callsTo(EXT_URL)[0]!).id).toBe(PROBE_ACCESS_ID);
  });

  it('sends the dedicated pair from a cache confirmed within 90 min', async () => {
    const first = await runWith({
      routes: routesFor({ list: [wire(externalSpec(), true)], routes: { [EXT_URL]: okRoute } }),
      overrides: PAIR,
    });
    expect(probeHeaders(first.stub.callsTo(EXT_URL)[0]!).id).toBe(PROBE_ACCESS_ID);
    const second = await runWith({
      at: MORNING + 5 * MINUTE,
      routes: routesFor({
        list: [],
        routes: { [EXT_URL]: okRoute },
        targets: () => new Response('bad gateway', { status: 502 }),
      }),
      overrides: PAIR,
    });
    expect(second.stub.callsTo(EXT_URL)).toHaveLength(1);
    expect(probeHeaders(second.stub.callsTo(EXT_URL)[0]!)).toEqual({ id: PROBE_ACCESS_ID, secret: PROBE_ACCESS_SECRET });
    expect(second.stub.discordPosts()).toHaveLength(0);
  });

  it('sends no Access headers on run two when the second fresh list omits the flag', async () => {
    const first = await runWith({
      routes: routesFor({ list: [wire(externalSpec(), true)], routes: { [EXT_URL]: okRoute } }),
      overrides: PAIR,
    });
    expect(probeHeaders(first.stub.callsTo(EXT_URL)[0]!).id).toBe(PROBE_ACCESS_ID);
    const second = await runWith({
      at: MORNING + 5 * MINUTE,
      routes: routesFor({ list: [wire(externalSpec())], routes: { [EXT_URL]: okRoute } }),
      overrides: PAIR,
    });
    expect(second.stub.callsTo(EXT_URL)).toHaveLength(1);
    expect(probeHeaders(second.stub.callsTo(EXT_URL)[0]!)).toEqual({ id: null, secret: null });
  });

  it.each([
    [401, 401],
    [302, 302],
  ])('passes a flagged target that expects %i with no decoration', async (status, expected) => {
    const { stub } = await runWith({
      routes: routesFor({
        list: [wire(externalSpec({ expected_statuses: [expected] }), true)],
        routes: { [EXT_URL]: () => new Response(null, { status }) },
      }),
      overrides: PAIR,
    });
    expect(stub.discordPosts()).toHaveLength(0);
    expect(stub.callsTo(EXT_URL)).toHaveLength(1);
  });

  it('prefixes a status failure and a body mismatch with "Access token not set" and warns once per run', async () => {
    const status = await runWith({
      routes: routesFor({ list: [wire(externalSpec(), true)], routes: { [EXT_URL]: () => new Response('x', { status: 500 }) } }),
    });
    expect(downDetail(status.stub)).toBe('Access token not set (unexpected status (HTTP 500))');
    expect(warnLines().filter((line) => line === 'watchdog: probe access token not set flagged=1')).toHaveLength(1);
    await env.WATCHDOG_STATE.delete('state');
    const mismatch = await runWith({
      routes: routesFor({
        list: [wire(externalSpec({ body_match: 'NEEDLE' }), true)],
        routes: { [EXT_URL]: () => new Response('haystack') },
      }),
    });
    expect(downDetail(mismatch.stub)).toBe('Access token not set (expected text not found)');
  });

  it('prefixes a timeout with "Access token not set"', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const stub = stubFetch(
      routesFor({
        list: [wire(externalSpec({ timeout_seconds: 5 }), true)],
        routes: {
          [EXT_URL]: ({ init }) =>
            new Promise<Response>((_resolve, reject) => {
              init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
            }),
        },
      }),
    );
    const kv = spyKv();
    const pending = runScheduled({ at: MORNING, workerEnv: buildEnv({ kv: kv.kv }) });
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.advanceTimersByTimeAsync(5_100);
    await pending;
    expect(downDetail(stub)).toBe('Access token not set (timeout after 5 s)');
  });

  it('warns once per run with the flagged count, not once per target', async () => {
    await runWith({
      routes: routesFor({
        list: [wire(externalSpec(), true), wire(externalSpec({ id: 'probe-2', url: OTHER_URL }), true)],
        routes: { [EXT_URL]: okRoute, [OTHER_URL]: okRoute },
      }),
    });
    expect(warnLines().filter((line) => line.includes('probe access token not set'))).toEqual([
      'watchdog: probe access token not set flagged=2',
    ]);
  });

  it('does not warn when the pair is set', async () => {
    await runWith({
      routes: routesFor({ list: [wire(externalSpec(), true)], routes: { [EXT_URL]: okRoute } }),
      overrides: PAIR,
    });
    expect(warnLines().filter((line) => line.includes('probe access token not set'))).toHaveLength(0);
  });

  it('does not warn when only unflagged targets exist and the pair is unset', async () => {
    await runWith({
      routes: routesFor({ list: [wire(externalSpec({ id: 'probe-2', url: OTHER_URL }))], routes: { [OTHER_URL]: okRoute } }),
    });
    expect(warnLines().filter((line) => line.includes('probe access token not set'))).toHaveLength(0);
  });

  it('warns for a flagged target that is cache-sourced and trusted while the pair is unset', async () => {
    await runWith({
      routes: routesFor({ list: [wire(externalSpec(), true)], routes: { [EXT_URL]: okRoute } }),
      overrides: PAIR,
    });
    const cached = await runWith({
      at: MORNING + 5 * MINUTE,
      routes: routesFor({
        list: [],
        routes: { [EXT_URL]: okRoute },
        targets: () => new Response('no', { status: 502 }),
      }),
    });
    expect(cached.stub.callsTo(EXT_URL)).toHaveLength(1);
    expect(warnLines().filter((line) => line.includes('probe access token not set'))).toEqual([
      'watchdog: probe access token not set flagged=1',
    ]);
  });

  it.each([401, 403, 302])('says "Access token not set" without a rejected hint on a %i when the pair is unset', async (status) => {
    const { stub } = await runWith({
      routes: routesFor({
        list: [wire(externalSpec(), true), wire(externalSpec({ id: 'probe-2', url: OTHER_URL }))],
        routes: { [EXT_URL]: () => new Response(null, { status }), [OTHER_URL]: () => new Response(null, { status }) },
      }),
    });
    const detail = (id: string) => String(stub.reportPosts()[0]!.targets.find((target) => target.id === id)?.detail);
    const label = status === 302 ? 'unexpected redirect' : 'unexpected status';
    expect(detail('probe-1')).toBe(`Access token not set (${label} (HTTP ${status}))`);
    expect(detail('probe-2')).toBe(`${label} (HTTP ${status})`);
  });

  // Coupled to the `unexpected status (HTTP N)` / `unexpected redirect (HTTP N)` detail wording the evaluator
  // builds in targets.ts: probe.ts (statusDecided) string-matches it to decide whether to add the hint.
  it.each([
    [401, 'unexpected status (HTTP 401); Access token rejected'],
    [403, 'unexpected status (HTTP 403); Access token rejected'],
    [302, 'unexpected redirect (HTTP 302); Access token rejected'],
  ])('adds the rejected hint on a %i when the token was sent', async (status, expected) => {
    const { stub } = await runWith({
      routes: routesFor({
        list: [wire(externalSpec(), true)],
        routes: { [EXT_URL]: () => new Response(null, { status }) },
      }),
      overrides: PAIR,
    });
    expect(downDetail(stub)).toBe(expected);
  });

  it('adds no rejected hint on a 500 or a network failure', async () => {
    const five = await runWith({
      routes: routesFor({ list: [wire(externalSpec(), true)], routes: { [EXT_URL]: () => new Response('x', { status: 500 }) } }),
      overrides: PAIR,
    });
    expect(downDetail(five.stub)).toBe('unexpected status (HTTP 500)');
    await env.WATCHDOG_STATE.delete('state');
    const network = await runWith({
      routes: routesFor({
        list: [wire(externalSpec(), true)],
        routes: {
          [EXT_URL]: () => {
            throw new TypeError('connection refused');
          },
        },
      }),
      overrides: PAIR,
    });
    expect(downDetail(network.stub)).toBe('request failed (TypeError)');
  });

  it('adds no rejected hint on a timeout, even after a 401 status line arrived', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const stub = stubFetch(
      routesFor({
        list: [wire(externalSpec({ timeout_seconds: 5, expected_statuses: [401], body_match: 'NEEDLE' }), true)],
        routes: {
          [EXT_URL]: ({ init }) =>
            new Response(
              new ReadableStream({
                start(controller) {
                  init.signal?.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')));
                },
              }),
              { status: 401 },
            ),
        },
      }),
    );
    const kv = spyKv();
    const pending = runScheduled({ at: MORNING, workerEnv: buildEnv({ kv: kv.kv, ...PAIR }) });
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.advanceTimersByTimeAsync(5_100);
    await pending;
    expect(downDetail(stub)).toBe('timeout after 5 s');
  });

  it.each([302, 401, 403])('adds no rejected hint on a body mismatch with an expected %i', async (status) => {
    const { stub } = await runWith({
      routes: routesFor({
        list: [wire(externalSpec({ expected_statuses: [status], body_match: 'NEEDLE' }), true)],
        routes: { [EXT_URL]: () => new Response('haystack', { status }) },
      }),
      overrides: PAIR,
    });
    expect(downDetail(stub)).toBe('expected text not found');
  });

  it('sends the dedicated headers and stores the flag in the external_targets KV string', async () => {
    const { stub } = await runWith({
      routes: routesFor({ list: [wire(externalSpec(), true)], routes: { [EXT_URL]: okRoute } }),
      overrides: PAIR,
    });
    expect(probeHeaders(stub.callsTo(EXT_URL)[0]!).id).toBe(PROBE_ACCESS_ID);
    const stored = (await env.WATCHDOG_STATE.get('external_targets')) ?? '';
    expect(stored.includes('"send_access_token":true')).toBe(true);
    expect(stored.includes('sendAccessToken')).toBe(false);
  });

  it('never leaks the dedicated pair to logs, Discord posts or the report', async () => {
    const { stub } = await runWith({
      routes: routesFor({
        list: [wire(externalSpec(), true)],
        routes: { [EXT_URL]: () => new Response(null, { status: 403 }) },
      }),
      overrides: PAIR,
    });
    const everything = JSON.stringify(stub.discordPosts()) + JSON.stringify(stub.reportPosts()) + consoleOutput();
    expect(everything.includes(PROBE_ACCESS_ID)).toBe(false);
    expect(everything.includes(PROBE_ACCESS_SECRET)).toBe(false);
  });
});

describe('format helpers', () => {
  it('formats durations', () => {
    expect(formatDuration(30_000)).toBe('1 min');
    expect(formatDuration(20 * MINUTE)).toBe('20 min');
    expect(formatDuration(60 * MINUTE)).toBe('1 h');
    expect(formatDuration(125 * MINUTE)).toBe('2 h 5 min');
    expect(formatDuration((50 * 60 + 30) * MINUTE)).toBe('2 d 2 h');
  });

  it('truncates to the 2000 character Discord limit without splitting a surrogate pair', () => {
    expect(truncateContent('short')).toBe('short');
    // Index 1998 is the high surrogate of the first emoji, so a naive slice(0, 1999) would split it.
    const long = 'a'.repeat(1998) + '😀😀';
    const cut = truncateContent(long);
    expect(cut.length).toBeLessThanOrEqual(DISCORD_CONTENT_LIMIT);
    expect(cut).toBe('a'.repeat(1998) + '…');
  });
});
