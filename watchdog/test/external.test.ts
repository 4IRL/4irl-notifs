import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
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
  const { displayLabel, ...rest } = target as Record<string, unknown>;
  const { id, label, ...tail } = rest;
  return { id, label, display_label: displayLabel, ...tail };
}

function cacheDoc(targets: unknown[]): string {
  return JSON.stringify({ version: 1, targets: targets.map(toWire) });
}

async function seedCache(targets: unknown[]): Promise<void> {
  await env.WATCHDOG_STATE.put(EXTERNAL_TARGETS_KEY, cacheDoc(targets));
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
    return { stub, kv, run: () => resolveExternalTargets({ env: workerEnv, kv: kv.kv }) };
  }

  it('returns fresh and writes the cache once', async () => {
    const { kv, run } = resolveWith({ targets: Response.json({ targets: [externalTarget()] }) });
    const outcome = await run();
    expect(outcome.source).toBe('fresh');
    expect(outcome.targets).toEqual([externalTarget()]);
    expect(outcome.httpStatus).toBe(200);
    expect(callsFor({ mock: kv.put, key: EXTERNAL_TARGETS_KEY })).toHaveLength(1);
    expect(await readExternalCache(env.WATCHDOG_STATE)).toEqual([externalTarget()]);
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
    expect(await writeExternalCache({ kv: kv.kv, targets: [externalTarget()] })).toBe(false);
    expect(kv.put).not.toHaveBeenCalled();
    expect(await writeExternalCache({ kv: kv.kv, targets: [externalTarget({ id: 'probe-2' })] })).toBe(true);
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
      vi.stubGlobal('fetch', (_input: unknown, init: RequestInit) => {
        const signal = init.signal as AbortSignal;
        return new Promise<Response>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')));
        });
      });
      let settled = false;
      const pending = resolveExternalTargets({ env: buildEnv({ kv: env.WATCHDOG_STATE }), kv: env.WATCHDOG_STATE }).finally(
        () => {
          settled = true;
        },
      );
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
    return { kv, run: () => resolveExternalTargets({ env: buildEnv({ kv: kv.kv }), kv: kv.kv }) };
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

  it('ignores the flag in a cached entry', async () => {
    await seedCache([entry({ send_access_token: true, sendAccessToken: true })]);
    const cached = await readExternalCache(env.WATCHDOG_STATE);
    expect(cached).toEqual([externalTarget()]);
    expect('sendAccessToken' in (cached?.[0] ?? {})).toBe(false);
  });

  it('ignores the flag in a cached entry on the fetch-failure fallback', async () => {
    await seedCache([entry({ send_access_token: true, sendAccessToken: true })]);
    stubFetch({ ...healthyRoutes(MORNING), targets: () => new Response('boom', { status: 500 }) });
    const kv = spyKv();
    const outcome = await resolveExternalTargets({ env: buildEnv({ kv: kv.kv }), kv: kv.kv });
    expect(outcome.source).toBe('cache');
    expect('sendAccessToken' in (outcome.targets[0] ?? {})).toBe(false);
  });

  it('keeps the flag out of the stored cache string', async () => {
    const { run } = resolveFresh({ body: goldenTargets });
    const outcome = await run();
    expect(outcome.targets[0]?.sendAccessToken).toBe(true);
    const stored = (await env.WATCHDOG_STATE.get(EXTERNAL_TARGETS_KEY)) ?? '';
    expect(stored.length).toBeGreaterThan(0);
    expect(stored.includes('send_access_token')).toBe(false);
    expect(stored.includes('sendAccessToken')).toBe(false);
  });

  it('writes nothing when a fresh response differs from the cache only by the flag', async () => {
    await seedCache(noFlagTargets.targets);
    const { kv, run } = resolveFresh({ body: goldenTargets });
    await run();
    expect(callsFor({ mock: kv.put, key: EXTERNAL_TARGETS_KEY })).toHaveLength(0);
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

  it.each(['cache', 'none'] as const)('returns undefined for a %s source even with the pair set', (source) => {
    expect(probeAccessFor({ spec: flagged(), source, env: pairEnv() })).toBeUndefined();
  });

  it.each([
    ['http', 'http://app.example.com/health'],
    ['IP literal', 'https://10.0.0.1/health'],
    ['backslash', 'https://app.example.com\\evil.test/health'],
  ])('returns undefined for a flagged %s URL built past the parser', (_name, url) => {
    expect(probeAccessFor({ spec: flagged({ url }), source: 'fresh', env: pairEnv() })).toBeUndefined();
  });

  it('returns send for a fresh flagged valid target with both secrets', () => {
    expect(probeAccessFor({ spec: flagged(), source: 'fresh', env: pairEnv() })).toBe('send');
  });

  it.each([
    ['only the id', { CF_ACCESS_PROBE_CLIENT_ID: PROBE_ACCESS_ID }],
    ['only the secret', { CF_ACCESS_PROBE_CLIENT_SECRET: PROBE_ACCESS_SECRET }],
    ['neither', {}],
  ])('returns missing when the pair has %s', (_name, overrides) => {
    const workerEnv = buildEnv({ kv: spyKv().kv, ...overrides });
    expect(probeAccessFor({ spec: flagged(), source: 'fresh', env: workerEnv })).toBe('missing');
  });

  it('returns undefined for an unflagged spec', () => {
    expect(probeAccessFor({ spec: externalTarget(), source: 'fresh', env: pairEnv() })).toBeUndefined();
  });
});
