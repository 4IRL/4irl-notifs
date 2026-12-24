import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CACHED_FLAG_MAX_AGE_MS,
  EXTERNAL_TARGETS_KEY,
  fetchExternalTargets,
  parseExternalTargets,
  probeAccessFor,
  readExternalCache,
  resolveExternalTargets,
  TARGETS_FETCH_TIMEOUT_MS,
  writeExternalCache,
} from '../src/external';
import { HARDCODED_TARGETS, MAX_EXTERNAL_TARGETS, TARGETS_URL } from '../src/targets';
import goldenTargets from './fixtures/watchdog-targets.golden.json';
import noFlagTargets from './fixtures/watchdog-targets-no-flag.json';
import {
  ACCESS_ID,
  ACCESS_SECRET,
  MORNING,
  PROBE_ACCESS_ID,
  PROBE_ACCESS_SECRET,
  REPORT_TOKEN,
  buildEnv,
  externalTarget,
  healthyRoutes,
  spyKv,
  stubFetch,
} from './harness';

function validParsed(entries: unknown[]) {
  const parsed = parseExternalTargets({ targets: entries });
  if (!parsed.valid) throw new Error('expected a valid parse');
  return parsed;
}

function callsFor({ mock, key }: { mock: ReturnType<typeof vi.fn>; key: string }): unknown[][] {
  return mock.mock.calls.filter((call) => call[0] === key);
}

/** Spec objects use `displayLabel`; the cache document and the wire use `display_label`. */
function toWire(target: unknown): unknown {
  if (typeof target !== 'object' || target === null || !('displayLabel' in target)) {
    return target;
  }
  const { displayLabel, sendAccessToken, ...rest } = target as Record<string, unknown>;
  const { id, label, ...tail } = rest;
  return { id, label, display_label: displayLabel, ...tail, ...(sendAccessToken === true ? { send_access_token: true } : {}) };
}

const MORNING_ISO = new Date(MORNING).toISOString();

/** The cache document in contract key order; a null `confirmedAt` omits the key (a legacy document). */
function cacheDoc(targets: unknown[], confirmedAt: string | null = MORNING_ISO): string {
  return JSON.stringify({
    version: 1,
    ...(confirmedAt === null ? {} : { confirmed_at: confirmedAt }),
    targets: targets.map(toWire),
  });
}

async function seedCache(targets: unknown[], confirmedAt: string | null = MORNING_ISO): Promise<void> {
  await env.WATCHDOG_STATE.put(EXTERNAL_TARGETS_KEY, cacheDoc(targets, confirmedAt));
}

function entry(override: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...externalTarget(), ...override };
}

describe('constants', () => {
  it('leaves room for external targets and never collides with hardcoded ids', () => {
    expect(MAX_EXTERNAL_TARGETS).toBeGreaterThanOrEqual(0);
    expect(HARDCODED_TARGETS.some((target) => target.id.startsWith('probe-'))).toBe(false);
    expect(HARDCODED_TARGETS[0]?.id).toBe('delivery-api');
  });
});

describe('parseExternalTargets', () => {
  it('keeps a valid entry', () => {
    const parsed = validParsed([externalTarget()]);
    expect(parsed.targets).toEqual([externalTarget()]);
    expect(parsed.dropped).toBe(0);
  });

  it.each([{}, { targets: null }, { targets: {} }, [], null, 'x', 5])('is invalid for %j', (document) => {
    expect(parseExternalTargets(document)).toEqual({ valid: false });
  });

  it('keeps a genuinely empty list as valid', () => {
    expect(parseExternalTargets({ targets: [] })).toEqual({ valid: true, targets: [], dropped: 0 });
  });

  it.each([
    ['id without prefix', { id: '1' }],
    ['id with a leading zero', { id: 'probe-01' }],
    ['id with underscore', { id: 'probe-1_2' }],
    ['id with a zero number', { id: 'probe-0' }],
    ['uppercase url scheme', { url: 'HTTPS://api.example.com/x' }],
    ['id too long', { id: `probe-${'1'.repeat(20)}` }],
    ['label without slash', { label: 'urls4irl' }],
    ['label with uppercase', { label: 'Urls4irl/site' }],
    ['label half over 63 chars', { label: `${'a'.repeat(64)}/site` }],
    ['label with a trailing slash segment', { label: 'urls4irl/site/extra' }],
    ['url with empty userinfo', { url: 'https://@api.example.com/x' }],
    ['http url', { url: 'http://api.example.com/health' }],
    ['url too long', { url: `https://api.example.com/${'a'.repeat(2048)}` }],
    ['url with fragment', { url: 'https://api.example.com/x#frag' }],
    ['url with userinfo', { url: 'https://user@api.example.com/x' }],
    ['unparseable url', { url: 'https://' }],
    ['no statuses', { expected_statuses: [] }],
    ['11 statuses', { expected_statuses: [200, 201, 202, 203, 204, 205, 206, 207, 208, 226, 300] }],
    ['status below range', { expected_statuses: [99] }],
    ['status above range', { expected_statuses: [600] }],
    ['non-integer status', { expected_statuses: [200.5] }],
    ['statuses not an array', { expected_statuses: 200 }],
    ['empty body_match', { body_match: '' }],
    ['oversize body_match', { body_match: 'a'.repeat(257) }],
    ['non-string body_match', { body_match: 5 }],
    ['timeout 0', { timeout_seconds: 0 }],
    ['timeout 9', { timeout_seconds: 9 }],
    ['fractional timeout', { timeout_seconds: 2.5 }],
  ])('drops an entry with %s', (_name, override) => {
    const parsed = validParsed([entry(override), externalTarget({ id: 'probe-2' })]);
    expect(parsed.targets.map((target) => target.id)).toEqual(['probe-2']);
    expect(parsed.dropped).toBe(1);
  });

  it('reads a valid display_label and keeps the entry as null for an invalid one', () => {
    const wireEntry = (displayLabel: unknown) => ({ ...(toWire(externalTarget()) as object), display_label: displayLabel });
    const parsed = validParsed([
      { ...wireEntry('Chores site'), id: 'probe-1' },
      { ...wireEntry(''), id: 'probe-2' },
      { ...wireEntry('a'.repeat(81)), id: 'probe-3' },
      { ...wireEntry(5), id: 'probe-4' },
      { ...wireEntry('bad\nlabel'), id: 'probe-5' },
      { ...wireEntry('a'.repeat(80)), id: 'probe-6' },
      { ...(toWire(externalTarget()) as object), id: 'probe-7', display_label: undefined },
    ]);
    expect(parsed.dropped).toBe(0);
    expect(parsed.targets.map((target) => target.displayLabel)).toEqual([
      'Chores site',
      null,
      null,
      null,
      null,
      'a'.repeat(80),
      null,
    ]);
  });

  it.each([
    ['DEL', 'bad\u007flabel'],
    ['NEL', 'bad\u0085label'],
    ['LINE SEPARATOR', 'bad\u2028label'],
    ['PARAGRAPH SEPARATOR', 'bad\u2029label'],
  ])('reads a display_label with an embedded %s as null', (_name, displayLabel) => {
    const wire = { ...(toWire(externalTarget()) as object), display_label: displayLabel };
    const parsed = validParsed([wire]);
    expect(parsed.dropped).toBe(0);
    expect(parsed.targets.map((target) => target.displayLabel)).toEqual([null]);
  });

  it('keeps a whitespace-only display_label as is (current behavior, pinned)', () => {
    const wire = { ...(toWire(externalTarget()) as object), display_label: '   ' };
    const parsed = validParsed([wire]);
    expect(parsed.targets.map((target) => target.displayLabel)).toEqual(['   ']);
  });

  it('accepts the boundary values', () => {
    const parsed = validParsed([
      externalTarget({ id: 'probe-1', timeout_seconds: 1, body_match: 'a'.repeat(256) }),
      externalTarget({ id: 'probe-2', timeout_seconds: 8, expected_statuses: [100, 599] }),
      externalTarget({
        id: 'probe-3',
        expected_statuses: [200, 201, 202, 203, 204, 205, 206, 207, 208, 226],
        label: `${'a'.repeat(63)}/${'b'.repeat(63)}`,
      }),
      externalTarget({ id: `probe-${'9'.repeat(19)}` }),
    ]);
    expect(parsed.targets).toHaveLength(4);
    expect(parsed.dropped).toBe(0);
  });

  it('drops a non-object entry', () => {
    const parsed = validParsed([null, 'x', [], externalTarget()]);
    expect(parsed.targets).toHaveLength(1);
    expect(parsed.dropped).toBe(3);
  });

  it('drops a duplicate id and counts it exactly', () => {
    const parsed = validParsed([externalTarget(), externalTarget({ url: 'https://other.example.com/x' })]);
    expect(parsed.targets).toHaveLength(1);
    expect(parsed.targets[0]?.url).toBe('https://api.example.com/health');
    expect(parsed.dropped).toBe(1);
  });

  it.each([
    'https://localhost/x',
    'https://a.localhost/x',
    'https://127.0.0.1/x',
    'https://[::1]/x',
    'https://user@host.example.com/x',
    'https://localhost./x',
    'https://LOCALHOST/x',
    'https://A.localhost./x',
    'https://0.0.0.0/x',
    'https://[2001:db8::1]/x',
    'https://10.0.0.1:8443/x',
  ])('drops the host rule violation %s', (url) => {
    const parsed = validParsed([externalTarget({ url })]);
    expect(parsed.targets).toEqual([]);
    expect(parsed.dropped).toBe(1);
  });

  it('keeps an ordinary host', () => {
    expect(validParsed([externalTarget({ url: 'https://api.example.com/health' })]).targets).toHaveLength(1);
  });

  it('truncates to MAX_EXTERNAL_TARGETS', () => {
    const entries = Array.from({ length: MAX_EXTERNAL_TARGETS + 3 }, (_unused, index) =>
      externalTarget({ id: `probe-${index + 1}` }),
    );
    const parsed = validParsed(entries);
    expect(parsed.targets).toHaveLength(MAX_EXTERNAL_TARGETS);
    expect(parsed.targets[0]?.id).toBe('probe-1');
  });
});

describe('external targets resolution', () => {
  beforeEach(async () => {
    await env.WATCHDOG_STATE.delete(EXTERNAL_TARGETS_KEY);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function resolveWith({ targets, kv = spyKv() }: { targets: Response | (() => Response); kv?: ReturnType<typeof spyKv> }) {
    const routes = { ...healthyRoutes(MORNING), targets: typeof targets === 'function' ? targets : () => targets.clone() };
    const stub = stubFetch(routes);
    const workerEnv = buildEnv({ kv: kv.kv });
    return { stub, kv, run: (now = MORNING) => resolveExternalTargets({ env: workerEnv, kv: kv.kv, now }) };
  }

  it('returns fresh and writes the cache once', async () => {
    const { kv, run } = resolveWith({ targets: Response.json({ targets: [externalTarget()] }) });
    const outcome = await run();
    expect(outcome.source).toBe('fresh');
    expect(outcome.targets).toEqual([externalTarget()]);
    expect(outcome.httpStatus).toBe(200);
    expect(callsFor({ mock: kv.put, key: EXTERNAL_TARGETS_KEY })).toHaveLength(1);
    expect(await readExternalCache(env.WATCHDOG_STATE)).toEqual({ targets: [externalTarget()], confirmedAt: MORNING });
  });

  it('overwrites the cache when the list changed', async () => {
    await seedCache([externalTarget()]);
    const added = externalTarget({ id: 'probe-2' });
    const { kv, run } = resolveWith({ targets: Response.json({ targets: [externalTarget(), added] }) });
    await run();
    expect(callsFor({ mock: kv.put, key: EXTERNAL_TARGETS_KEY })).toEqual([
      [EXTERNAL_TARGETS_KEY, cacheDoc([externalTarget(), added])],
    ]);
  });

  it('reads an absent cache as null and skips writing an equal list', async () => {
    expect(await readExternalCache(env.WATCHDOG_STATE)).toBeNull();
    await seedCache([externalTarget()]);
    const kv = spyKv();
    expect(await writeExternalCache({ kv: kv.kv, targets: [externalTarget()], now: MORNING })).toBe(false);
    expect(kv.put).not.toHaveBeenCalled();
    expect(await writeExternalCache({ kv: kv.kv, targets: [externalTarget({ id: 'probe-2' })], now: MORNING })).toBe(true);
  });

  describe('write rule', () => {
    const MIN = 60_000;
    const writesAt = async ({ confirmedAt, now }: { confirmedAt: string | null; now: number }) => {
      await seedCache([externalTarget()], confirmedAt);
      const kv = spyKv();
      const wrote = await writeExternalCache({ kv: kv.kv, targets: [externalTarget()], now });
      return { wrote, puts: callsFor({ mock: kv.put, key: EXTERNAL_TARGETS_KEY }) };
    };

    it('writes nothing for an unchanged list with a stamp under 30 minutes old', async () => {
      const { wrote } = await writesAt({ confirmedAt: MORNING_ISO, now: MORNING + 29 * MIN });
      expect(wrote).toBe(false);
    });

    it('does not write at 30 minutes minus 1 ms but writes at exactly 30 minutes, with a new stamp', async () => {
      expect((await writesAt({ confirmedAt: MORNING_ISO, now: MORNING + 30 * MIN - 1 })).wrote).toBe(false);
      const { wrote, puts } = await writesAt({ confirmedAt: MORNING_ISO, now: MORNING + 30 * MIN });
      expect(wrote).toBe(true);
      expect(puts).toEqual([[EXTERNAL_TARGETS_KEY, cacheDoc([externalTarget()], new Date(MORNING + 30 * MIN).toISOString())]]);
    });

    it.each([
      ['a legacy document without confirmed_at', null],
      ['an unparseable confirmed_at', 'not a date'],
      ['a confirmed_at in the future', new Date(MORNING + 5 * MIN).toISOString()],
    ])('refreshes the stamp for %s', async (_name, confirmedAt) => {
      expect((await writesAt({ confirmedAt, now: MORNING })).wrote).toBe(true);
    });

    it('writes once for a flag-only change', async () => {
      await seedCache([externalTarget()]);
      const kv = spyKv();
      expect(await writeExternalCache({ kv: kv.kv, targets: [externalTarget({ sendAccessToken: true })], now: MORNING })).toBe(true);
      expect(kv.put).toHaveBeenCalledTimes(1);
    });

    it('writes nothing for an absent cache and an empty list', async () => {
      const kv = spyKv();
      expect(await writeExternalCache({ kv: kv.kv, targets: [], now: MORNING })).toBe(false);
    });
  });

  describe('list fetch retry', () => {
    it('uses a good second attempt: 502 then 200 is fresh with one retry warning', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      let calls = 0;
      const { stub, run } = resolveWith({
        targets: () => (++calls === 1 ? new Response('no', { status: 502 }) : Response.json({ targets: [externalTarget()] })),
      });
      const outcome = await run();
      expect(outcome.source).toBe('fresh');
      expect(stub.callsTo(TARGETS_URL)).toHaveLength(2);
      const retries = warn.mock.calls.map((call) => String(call[0])).filter((line) => line.includes('external_targets retry'));
      expect(retries).toEqual(['watchdog: external_targets retry first_http=502']);
    });

    it('retries when every entry of the first answer was dropped', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      let calls = 0;
      const { run } = resolveWith({
        targets: () => (++calls === 1 ? Response.json({ targets: [{ id: 'bad' }] }) : Response.json({ targets: [externalTarget()] })),
      });
      expect((await run()).source).toBe('fresh');
    });

    it('logs the external_targets source line once, for the final outcome', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const { run } = resolveWith({ targets: new Response('no', { status: 502 }) });
      await run();
      const lines = log.mock.calls.map((call) => String(call[0])).filter((line) => line.includes('external_targets source='));
      expect(lines).toHaveLength(1);
    });

    it('both attempts failing uses the cache', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      await seedCache([externalTarget()]);
      const { stub, run } = resolveWith({ targets: () => new Response('no', { status: 502 }) });
      const outcome = await run();
      expect(outcome.source).toBe('cache');
      expect(stub.callsTo(TARGETS_URL)).toHaveLength(2);
    });

    it('does not send the second request until PROBE_RETRY_DELAY_MS elapses', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      vi.useFakeTimers();
      try {
        const stub = stubFetch({ ...healthyRoutes(MORNING), targets: () => new Response('no', { status: 502 }) });
        const workerEnv = buildEnv({ kv: env.WATCHDOG_STATE, PROBE_RETRY_DELAY_MS: '30000' });
        const pending = resolveExternalTargets({ env: workerEnv, kv: env.WATCHDOG_STATE, now: MORNING });
        await vi.advanceTimersByTimeAsync(29_999);
        expect(stub.callsTo(TARGETS_URL)).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1);
        await pending;
        expect(stub.callsTo(TARGETS_URL)).toHaveLength(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('makes no request and waits for no retry delay without a report token', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      vi.useFakeTimers();
      try {
        const stub = stubFetch(healthyRoutes(MORNING));
        const workerEnv = buildEnv({ kv: env.WATCHDOG_STATE, WATCHDOG_REPORT_TOKEN: undefined, PROBE_RETRY_DELAY_MS: '30000' });
        const outcome = await resolveExternalTargets({ env: workerEnv, kv: env.WATCHDOG_STATE, now: MORNING });
        expect(outcome.source).toBe('none');
        expect(stub.callsTo(TARGETS_URL)).toHaveLength(0);
        expect(warn.mock.calls.some((call) => String(call[0]).includes('external_targets retry'))).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('routes external URLs through the harness and throws on an unrouted one', async () => {
    const url = 'https://api.example.com/health';
    const stub = stubFetch({
      ...healthyRoutes(MORNING),
      external: { [url]: () => new Response('ok') },
    });
    expect(await (await fetch(url)).text()).toBe('ok');
    expect(stub.callsTo(url)).toHaveLength(1);
    await expect(fetch('https://unrouted.example.com/x')).rejects.toThrow('unexpected outbound fetch');
  });

  it('does not rewrite an unchanged list', async () => {
    await seedCache([externalTarget()]);
    const { kv, run } = resolveWith({ targets: Response.json({ targets: [externalTarget()] }) });
    const outcome = await run();
    expect(outcome.source).toBe('fresh');
    expect(callsFor({ mock: kv.put, key: EXTERNAL_TARGETS_KEY })).toHaveLength(0);
  });

  it('reports the dropped count of a fresh list', async () => {
    const { run } = resolveWith({ targets: Response.json({ targets: [externalTarget(), { id: 'bad' }] }) });
    const outcome = await run();
    expect(outcome.source).toBe('fresh');
    expect(outcome.dropped).toBe(1);
    expect(outcome.targets).toHaveLength(1);
  });

  it('treats an empty valid list with no cache as fresh and makes no put', async () => {
    const { kv, run } = resolveWith({ targets: Response.json({ targets: [] }) });
    const outcome = await run();
    expect(outcome.source).toBe('fresh');
    expect(outcome.targets).toEqual([]);
    expect(kv.put).not.toHaveBeenCalled();
  });

  it('lets an empty valid list clear a non-empty cache', async () => {
    await seedCache([externalTarget()]);
    const { run } = resolveWith({ targets: Response.json({ targets: [] }) });
    const outcome = await run();
    expect(outcome.source).toBe('fresh');
    expect(await env.WATCHDOG_STATE.get(EXTERNAL_TARGETS_KEY)).toBe(cacheDoc([]));
  });

  it('treats a structurally invalid document as failed and falls back to the cache', async () => {
    await seedCache([externalTarget()]);
    const { kv, run } = resolveWith({ targets: Response.json({}) });
    const outcome = await run();
    expect(outcome.source).toBe('cache');
    expect(outcome.targets).toEqual([externalTarget()]);
    expect(kv.put).not.toHaveBeenCalled();
    expect(await env.WATCHDOG_STATE.get(EXTERNAL_TARGETS_KEY)).toBe(cacheDoc([externalTarget()]));
  });

  it('treats an invalid document with no cache as none', async () => {
    const { run } = resolveWith({ targets: Response.json({}) });
    const outcome = await run();
    expect(outcome.source).toBe('none');
    expect(outcome.targets).toEqual([]);
  });

  it('treats dropped entries with zero survivors as failed and keeps the cache', async () => {
    await seedCache([externalTarget()]);
    const { kv, run } = resolveWith({ targets: Response.json({ targets: [{ id: 'bad' }] }) });
    const outcome = await run();
    expect(outcome.source).toBe('cache');
    expect(outcome.targets).toEqual([externalTarget()]);
    expect(outcome.dropped).toBe(1);
    expect(kv.put).not.toHaveBeenCalled();
  });

  it('treats dropped entries with zero survivors and no cache as none', async () => {
    const { run } = resolveWith({ targets: Response.json({ targets: [{ id: 'bad' }] }) });
    expect((await run()).source).toBe('none');
  });

  it('re-validates the cache and truncates it', async () => {
    const oversize = Array.from({ length: MAX_EXTERNAL_TARGETS + 2 }, (_unused, index) =>
      externalTarget({ id: `probe-${index + 10}` }),
    );
    await seedCache([{ id: 'broken' }, ...oversize]);
    const { run } = resolveWith({ targets: new Response('boom', { status: 500 }) });
    const outcome = await run();
    expect(outcome.source).toBe('cache');
    expect(outcome.targets).toHaveLength(MAX_EXTERNAL_TARGETS);
    const expectedIds = Array.from({ length: MAX_EXTERNAL_TARGETS }, (_unused, index) => `probe-${index + 10}`);
    expect(outcome.targets.map((target) => target.id)).toEqual(expectedIds);
  });

  it('drops a duplicate id in the cache document', async () => {
    await seedCache([externalTarget(), externalTarget({ url: 'https://other.example.com/x' })]);
    const { run } = resolveWith({ targets: new Response('boom', { status: 500 }) });
    const outcome = await run();
    expect(outcome.targets).toEqual([externalTarget()]);
  });

  it('keeps only the valid cached entries', async () => {
    await seedCache([externalTarget(), { id: 'broken' }]);
    const { run } = resolveWith({ targets: new Response('boom', { status: 500 }) });
    const outcome = await run();
    expect(outcome.source).toBe('cache');
    expect(outcome.targets).toEqual([externalTarget()]);
  });

  it.each([
    ['401', () => new Response('no', { status: 401 }), 401],
    ['500', () => new Response('no', { status: 500 }), 500],
    ['invalid JSON', () => new Response('{not json', { status: 200 }), 200],
    [
      'network error',
      () => {
        throw new Error('network down');
      },
      null,
    ],
  ])('falls back to the cache on %s', async (_name, route, httpStatus) => {
    await seedCache([externalTarget()]);
    const cached = await resolveWith({ targets: route as () => Response }).run();
    expect(cached.source).toBe('cache');
    expect(cached.targets).toEqual([externalTarget()]);
    expect(cached.httpStatus).toBe(httpStatus);
  });

  it.each([
    ['500', () => new Response('no', { status: 500 })],
    [
      'network error',
      () => {
        throw new Error('network down');
      },
    ],
  ])('is none without a cache on %s', async (_name, route) => {
    const none = await resolveWith({ targets: route as () => Response }).run();
    expect(none.source).toBe('none');
    expect(none.targets).toEqual([]);
  });

  it('falls back on a timeout at exactly 5s', async () => {
    await seedCache([externalTarget()]);
    vi.useFakeTimers();
    try {
      let fetchCalls = 0;
      vi.stubGlobal('fetch', (_input: unknown, init: RequestInit) => {
        fetchCalls += 1;
        const signal = init.signal as AbortSignal;
        return new Promise<Response>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')));
        });
      });
      let settled = false;
      const pending = resolveExternalTargets({
        env: buildEnv({ kv: env.WATCHDOG_STATE }),
        kv: env.WATCHDOG_STATE,
        now: MORNING,
      }).finally(() => {
        settled = true;
      });
      // The first attempt times out at 5 s, the retry (delay 0 in tests) starts at once and times out 5 s later.
      await vi.advanceTimersByTimeAsync(TARGETS_FETCH_TIMEOUT_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      // Let the aborted attempt unwind (promise microtasks only, the clock stays at 5 s), then fire the 0 ms retry delay.
      for (let tick = 0; tick < 50; tick += 1) {
        await Promise.resolve();
      }
      await vi.runOnlyPendingTimersAsync();
      for (let tick = 0; tick < 50; tick += 1) {
        await Promise.resolve();
      }
      expect(fetchCalls).toBe(2);
      await vi.advanceTimersByTimeAsync(TARGETS_FETCH_TIMEOUT_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const outcome = await pending;
      expect(outcome.source).toBe('cache');
      expect(outcome.httpStatus).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('treats a malformed cache as none', async () => {
    await env.WATCHDOG_STATE.put(EXTERNAL_TARGETS_KEY, '{not json');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { run } = resolveWith({ targets: new Response('boom', { status: 500 }) });
    expect((await run()).source).toBe('none');
    expect(warn).toHaveBeenCalled();
  });

  it('treats a cache with the wrong version as none', async () => {
    await env.WATCHDOG_STATE.put(EXTERNAL_TARGETS_KEY, JSON.stringify({ version: 2, targets: [externalTarget()] }));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { run } = resolveWith({ targets: new Response('boom', { status: 500 }) });
    expect((await run()).source).toBe('none');
  });

  it('never throws when KV get throws', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { kv, run } = resolveWith({
      targets: Response.json({ targets: [externalTarget()] }),
      kv: spyKv({ getThrows: true }),
    });
    const outcome = await run();
    expect(outcome.source).toBe('fresh');
    expect(outcome.targets).toHaveLength(1);
    expect(kv.get).toHaveBeenCalled();
    expect(kv.put).not.toHaveBeenCalled();
  });

  it('never throws when KV put throws', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { kv, run } = resolveWith({
      targets: Response.json({ targets: [externalTarget()] }),
      kv: spyKv({ putThrows: true }),
    });
    expect((await run()).source).toBe('fresh');
    expect(kv.put).toHaveBeenCalled();
  });

  it('is none with a throwing KV and a failed fetch', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { run } = resolveWith({
      targets: new Response('boom', { status: 500 }),
      kv: spyKv({ getThrows: true }),
    });
    expect((await run()).source).toBe('none');
  });

  it('sends the bearer and Access headers, GET, manual redirect', async () => {
    const { stub, run } = resolveWith({ targets: Response.json({ targets: [] }) });
    await run();
    const call = stub.callsTo(TARGETS_URL)[0];
    const headers = new Headers(call?.init.headers);
    expect(call?.init.method).toBe('GET');
    expect(call?.init.redirect).toBe('manual');
    expect(headers.get('Authorization')).toBe(`Bearer ${REPORT_TOKEN}`);
    expect(headers.get('CF-Access-Client-Id')).toBe(ACCESS_ID);
    expect(headers.get('CF-Access-Client-Secret')).toBe(ACCESS_SECRET);
  });

  it('does not fetch without a report token', async () => {
    const stub = stubFetch(healthyRoutes(MORNING));
    const result = await fetchExternalTargets({ env: buildEnv({ kv: env.WATCHDOG_STATE, WATCHDOG_REPORT_TOKEN: undefined }) });
    expect(result).toEqual({ parsed: { valid: false }, httpStatus: null });
    expect(stub.callsTo(TARGETS_URL)).toHaveLength(0);
  });

  it('logs one line with no URL', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { run } = resolveWith({ targets: Response.json({ targets: [externalTarget()] }) });
    await run();
    const lines = log.mock.calls.map((call) => String(call[0])).filter((line) => line.includes('external_targets'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^watchdog: external_targets source=fresh count=1 dropped=0 http=200 duration_ms=\d+$/);
    expect(lines[0]).not.toContain('https://');
  });
});

describe('send_access_token flag', () => {
  beforeEach(async () => {
    await env.WATCHDOG_STATE.delete(EXTERNAL_TARGETS_KEY);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function resolveFresh({ body, kv = spyKv() }: { body: unknown; kv?: ReturnType<typeof spyKv> }) {
    const routes = { ...healthyRoutes(MORNING), targets: () => Response.json(body) };
    stubFetch(routes);
    return { kv, run: () => resolveExternalTargets({ env: buildEnv({ kv: kv.kv }), kv: kv.kv, now: MORNING }) };
  }

  it('parses the golden payload with the flag on probe-7 only', () => {
    const parsed = validParsed(goldenTargets.targets);
    expect(parsed.targets.map((target) => target.id)).toEqual(['probe-7', 'probe-9']);
    expect(parsed.targets[0]?.sendAccessToken).toBe(true);
    expect('sendAccessToken' in (parsed.targets[1] ?? {})).toBe(false);
  });

  it('parses the no-flag fixture with both targets unflagged', () => {
    const parsed = validParsed(noFlagTargets.targets);
    expect(parsed.targets).toHaveLength(2);
    expect(parsed.targets.every((target) => !('sendAccessToken' in target))).toBe(true);
  });

  it.each([
    ['null', null],
    ['string true', 'true'],
    ['number 1', 1],
    ['object', {}],
    ['false', false],
  ])('treats a %s flag as unflagged without dropping the entry', (_name, value) => {
    const parsed = validParsed([entry({ send_access_token: value })]);
    expect(parsed.targets).toHaveLength(1);
    expect(parsed.dropped).toBe(0);
    expect('sendAccessToken' in (parsed.targets[0] ?? {})).toBe(false);
  });

  it.each([
    ['backslash', 'https://app.example.com/he\\alth'],
    ['tab', 'https://app.example.com/he\talth'],
    ['LF', 'https://app.example.com/he\nalth'],
    ['CR', 'https://app.example.com/he\ralth'],
    ['NUL', 'https://app.example.com/he\u0000alth'],
    ['DEL', 'https://app.example.com/he\u007falth'],
    ['@ in authority', 'https://app.example.com@evil.example.com/health'],
  ])('drops a URL with a %s', (_name, url) => {
    const parsed = validParsed([externalTarget({ url })]);
    expect(parsed.targets).toHaveLength(0);
    expect(parsed.dropped).toBe(1);
  });

  it('does not reject a space', () => {
    expect(validParsed([externalTarget({ url: 'https://app.example.com/a b' })]).targets).toHaveLength(1);
  });

  it('reads the flag and the stamp from a cached entry', async () => {
    await seedCache([externalTarget({ sendAccessToken: true })]);
    const cached = await readExternalCache(env.WATCHDOG_STATE);
    expect(cached).toEqual({ targets: [externalTarget({ sendAccessToken: true })], confirmedAt: MORNING });
  });

  it.each([
    ['absent', null],
    ['invalid', 'not a date'],
  ])('reads a %s confirmed_at as null and still keeps the entry', async (_name, confirmedAt) => {
    await seedCache([externalTarget({ sendAccessToken: true })], confirmedAt);
    const cached = await readExternalCache(env.WATCHDOG_STATE);
    expect(cached?.confirmedAt).toBeNull();
    expect(cached?.targets).toHaveLength(1);
  });

  it.each([null, 'true', 1, {}, false])('treats a cached flag of %j as unflagged', async (value) => {
    await env.WATCHDOG_STATE.put(
      EXTERNAL_TARGETS_KEY,
      JSON.stringify({ version: 1, confirmed_at: MORNING_ISO, targets: [{ ...toWire(externalTarget()) as object, send_access_token: value }] }),
    );
    const cached = await readExternalCache(env.WATCHDOG_STATE);
    expect(cached?.targets).toHaveLength(1);
    expect('sendAccessToken' in (cached?.targets[0] ?? {})).toBe(false);
  });

  it('honours the flag on the fetch-failure fallback', async () => {
    await seedCache([externalTarget({ sendAccessToken: true })]);
    stubFetch({ ...healthyRoutes(MORNING), targets: () => new Response('boom', { status: 500 }) });
    const kv = spyKv();
    const outcome = await resolveExternalTargets({ env: buildEnv({ kv: kv.kv }), kv: kv.kv, now: MORNING });
    expect(outcome.source).toBe('cache');
    expect(outcome.confirmedAt).toBe(MORNING);
    expect(outcome.targets[0]?.sendAccessToken).toBe(true);
  });

  it('stores the flag only on the flagged entry, in contract key order', async () => {
    const { run } = resolveFresh({ body: goldenTargets });
    const outcome = await run();
    expect(outcome.targets[0]?.sendAccessToken).toBe(true);
    const stored = (await env.WATCHDOG_STATE.get(EXTERNAL_TARGETS_KEY)) ?? '';
    expect(stored.startsWith(`{"version":1,"confirmed_at":"${MORNING_ISO}","targets":[`)).toBe(true);
    expect(stored.split('"send_access_token":true')).toHaveLength(2);
    expect(stored.includes('"send_access_token":false')).toBe(false);
    expect(stored.includes('sendAccessToken')).toBe(false);
    const entries = (JSON.parse(stored) as { targets: Record<string, unknown>[] }).targets;
    expect(Object.keys(entries[0] ?? {}).at(-1)).toBe('send_access_token');
    expect('send_access_token' in (entries[1] ?? {})).toBe(false);
  });

  it('writes once when a fresh response differs from the cache only by the flag', async () => {
    await seedCache(noFlagTargets.targets);
    const { kv, run } = resolveFresh({ body: goldenTargets });
    await run();
    expect(callsFor({ mock: kv.put, key: EXTERNAL_TARGETS_KEY })).toHaveLength(1);
  });

  it('stays readable by the version 1 rules of an older Worker (extra keys ignored)', async () => {
    const { run } = resolveFresh({ body: goldenTargets });
    await run();
    const stored = JSON.parse((await env.WATCHDOG_STATE.get(EXTERNAL_TARGETS_KEY)) ?? 'null') as {
      version: number;
      targets: unknown[];
    };
    // Copy of the old v1 acceptance rule: version === 1 and an array of targets.
    expect(stored.version === 1 && Array.isArray(stored.targets)).toBe(true);
    // And the current parser tolerates unknown top-level and entry keys the same way.
    await env.WATCHDOG_STATE.put(
      EXTERNAL_TARGETS_KEY,
      JSON.stringify({
        version: 1,
        confirmed_at: MORNING_ISO,
        future_key: 1,
        targets: [{ ...(toWire(externalTarget()) as object), future_entry_key: 'x' }],
      }),
    );
    expect((await readExternalCache(env.WATCHDOG_STATE))?.targets).toEqual([externalTarget()]);
  });

  it('reads a non-ISO confirmed_at such as "2026" as null', async () => {
    await seedCache([externalTarget()], '2026');
    expect((await readExternalCache(env.WATCHDOG_STATE))?.confirmedAt).toBeNull();
  });
});

describe('probeAccessFor', () => {
  const flagged = (override: Partial<ReturnType<typeof externalTarget>> = {}) =>
    externalTarget({ sendAccessToken: true, ...override });
  const pairEnv = () =>
    buildEnv({
      kv: spyKv().kv,
      CF_ACCESS_PROBE_CLIENT_ID: PROBE_ACCESS_ID,
      CF_ACCESS_PROBE_CLIENT_SECRET: PROBE_ACCESS_SECRET,
    });

  const MIN = 60_000;
  const NOW = MORNING;
  const fromCache = ({
    ageMs,
    confirmedAt = NOW - ageMs,
    spec = flagged(),
    env: workerEnv = pairEnv(),
  }: {
    ageMs: number;
    confirmedAt?: number | null;
    spec?: ReturnType<typeof flagged>;
    env?: ReturnType<typeof pairEnv>;
  }) => probeAccessFor({ spec, source: 'cache', confirmedAt, now: NOW, env: workerEnv });

  it('returns undefined for a none source even with the pair set', () => {
    expect(probeAccessFor({ spec: flagged(), source: 'none', confirmedAt: null, now: NOW, env: pairEnv() })).toBeUndefined();
  });

  it('returns send for a trusted cached flagged target with the pair', () => {
    expect(fromCache({ ageMs: 10 * MIN })).toBe('send');
  });

  it('returns missing for a trusted cached flagged target without the pair', () => {
    expect(fromCache({ ageMs: 10 * MIN, env: buildEnv({ kv: spyKv().kv }) })).toBe('missing');
  });

  it('trusts a cache at exactly 90 minutes (inclusive) and not at 90 minutes plus 1 ms', () => {
    expect(fromCache({ ageMs: CACHED_FLAG_MAX_AGE_MS })).toBe('send');
    expect(fromCache({ ageMs: CACHED_FLAG_MAX_AGE_MS + 1 })).toBe('untrusted');
  });

  it('returns untrusted for a cache with a null confirmedAt', () => {
    expect(fromCache({ ageMs: 0, confirmedAt: null })).toBe('untrusted');
  });

  it('returns untrusted for a confirmedAt in the future', () => {
    expect(fromCache({ ageMs: -1 })).toBe('untrusted');
  });

  it('never trusts an unflagged or invalid-URL cached spec', () => {
    expect(fromCache({ ageMs: 0, spec: externalTarget() })).toBeUndefined();
    expect(fromCache({ ageMs: 0, spec: flagged({ url: 'http://app.example.com/health' }) })).toBeUndefined();
  });

  it.each([
    ['http', 'http://app.example.com/health'],
    ['IP literal', 'https://10.0.0.1/health'],
    ['backslash', 'https://app.example.com\\evil.test/health'],
  ])('returns undefined for a flagged %s URL built past the parser', (_name, url) => {
    expect(probeAccessFor({ spec: flagged({ url }), source: 'fresh', confirmedAt: null, now: NOW, env: pairEnv() })).toBeUndefined();
  });

  it('returns send for a fresh flagged valid target with both secrets', () => {
    expect(probeAccessFor({ spec: flagged(), source: 'fresh', confirmedAt: null, now: NOW, env: pairEnv() })).toBe('send');
  });

  it.each([
    ['only the id', { CF_ACCESS_PROBE_CLIENT_ID: PROBE_ACCESS_ID }],
    ['only the secret', { CF_ACCESS_PROBE_CLIENT_SECRET: PROBE_ACCESS_SECRET }],
    ['neither', {}],
  ])('returns missing when the pair has %s', (_name, overrides) => {
    const workerEnv = buildEnv({ kv: spyKv().kv, ...overrides });
    expect(probeAccessFor({ spec: flagged(), source: 'fresh', confirmedAt: null, now: NOW, env: workerEnv })).toBe('missing');
  });

  it('returns undefined for an unflagged spec', () => {
    expect(probeAccessFor({ spec: externalTarget(), source: 'fresh', confirmedAt: null, now: NOW, env: pairEnv() })).toBeUndefined();
  });
});
