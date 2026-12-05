import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import golden from '../../delivery-api/internal/httpapi/testdata/readyz_pending_health.golden.json';
import { DISCORD_CONTENT_LIMIT } from '../src/format';
import { parseHeldBlock } from '../src/held';
import { dropUnpostedAlerts, parsePendingHealthBlock } from '../src/pending-health';
import { probeTarget } from '../src/probe';
import { HARDCODED_TARGETS } from '../src/targets';
import { parseState } from '../src/state';
import {
  MINUTE,
  MORNING,
  REPORT_URL,
  buildEnv,
  healthyDelivery,
  healthyRoutes,
  heldBlock,
  pendingHealthBlock,
  pendingHealthDelivery,
  readStoredState,
  runScheduled,
  spyKv,
  stubFetch,
  type Route,
  type Routes,
} from './harness';

describe('parsePendingHealthBlock', () => {
  it('parses the Go golden fixture', () => {
    const parsed = parsePendingHealthBlock(golden);
    expect(parsed?.stale).toBe(false);
    expect(parsed?.more).toBe(1);
    expect(parsed?.destinations.length).toBe(2);
    const [first, second] = parsed?.destinations ?? [];
    expect(first?.id).toBe(42);
    expect(first?.name).toBe('minecrafting_backups_ops');
    expect(first?.appId).toBe('minecrafting-backups');
    expect(first?.enabled).toBe(true);
    expect(first?.waitingCount).toBe(3);
    expect(first?.oldestAgeSeconds).toBe(5400);
    expect(second?.id).toBe(57);
    expect(second?.appId).toBeNull();
    expect(second?.enabled).toBe(false);
    expect(second?.waitingCount).toBe(1);
    expect(second?.oldestAgeSeconds).toBe(900);
  });

  it('de-duplicates destinations by id, first occurrence wins', () => {
    const base = pendingHealthBlock() as { destinations: Array<Record<string, unknown>> };
    const first = base.destinations[0]!;
    const parsed = parsePendingHealthBlock(
      pendingHealthBlock({ destinations: [first, { ...first, name: 'second_copy' }, { ...first, id: 43, name: 'other' }] }),
    );
    expect(parsed?.destinations.map((destination) => destination.id)).toEqual([42, 43]);
    expect(parsed?.destinations[0]?.name).toBe('minecrafting_backups_ops');
  });

  it('ignores unknown keys', () => {
    expect(parsePendingHealthBlock(pendingHealthBlock({ extra: 1 }))?.destinations.length).toBe(1);
  });

  const destination = (overrides: Record<string, unknown>) => ({
    id: 1,
    name: 'n',
    owner_app_id: null,
    enabled: true,
    waiting_count: 1,
    oldest_age_seconds: 10,
    ...overrides,
  });

  it('ignores unknown keys inside a destination entry', () => {
    const parsed = parsePendingHealthBlock(pendingHealthBlock({ destinations: [destination({ extra: 1 })] }));
    expect(parsed?.destinations.length).toBe(1);
    expect(parsed?.destinations[0]?.id).toBe(1);
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['an array', []],
    ['a string', 'x'],
    ['available:false', { available: false }],
    ['non-integer count', pendingHealthBlock({ destinations: [destination({ waiting_count: 1.5 })] })],
    ['negative age', pendingHealthBlock({ destinations: [destination({ oldest_age_seconds: -1 })] })],
    ['missing name', pendingHealthBlock({ destinations: [destination({ name: undefined })] })],
    ['empty name', pendingHealthBlock({ destinations: [destination({ name: '' })] })],
    ['numeric owner_app_id', pendingHealthBlock({ destinations: [destination({ owner_app_id: 7 })] })],
    ['non-boolean enabled', pendingHealthBlock({ destinations: [destination({ enabled: 'yes' })] })],
    ['non-array destinations', pendingHealthBlock({ destinations: {} })],
    ['bad destinations_more', pendingHealthBlock({ destinations_more: -2 })],
    ['missing stale', pendingHealthBlock({ stale: undefined })],
  ])('returns null for %s', (_label, value) => {
    expect(parsePendingHealthBlock(value)).toBeNull();
  });
});

describe('pending-health alerts end to end', () => {
  let warnSpy: MockInstance<typeof console.warn>;
  let logSpy: MockInstance<typeof console.log>;

  beforeEach(async () => {
    await env.WATCHDOG_STATE.delete('state');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const at = (minutes: number) => MORNING + minutes * MINUTE;

  function destinationJson(id: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      id,
      name: `dest${id}`,
      owner_app_id: 'app-one',
      enabled: true,
      waiting_count: 2,
      oldest_waiting_at: '2026-10-19T08:00:00Z',
      oldest_age_seconds: 7200,
      ...overrides,
    };
  }

  function routesFor({ now, pendingHealth, held, overrides = {} }: {
    now: number;
    pendingHealth: unknown;
    held?: unknown;
    overrides?: Partial<Routes>;
  }): Routes {
    return { ...healthyRoutes(now), delivery: pendingHealthDelivery({ now, pendingHealth, held }), ...overrides };
  }

  function block(destinations: Array<Record<string, unknown>>, overrides: Record<string, unknown> = {}) {
    return pendingHealthBlock({ destinations, ...overrides });
  }

  async function run({ now, routes }: { now: number; routes: Routes }) {
    const stub = stubFetch(routes);
    const kv = spyKv();
    await runScheduled({ at: now, workerEnv: buildEnv({ kv: kv.kv }) });
    expect(stub.callsTo(REPORT_URL)).toHaveLength(1);
    return { stub, kv };
  }

  async function seed(): Promise<void> {
    await run({ now: at(0), routes: healthyRoutes(at(0)) });
  }

  async function raw(): Promise<string | null> {
    return env.WATCHDOG_STATE.get('state');
  }

  it('alerts once, stays quiet while listed, and posts one neutral recovery', async () => {
    await seed();
    const opened = await run({ now: at(5), routes: routesFor({ now: at(5), pendingHealth: block([destinationJson(42)]) }) });
    const posts = opened.stub.discordPosts();
    expect(posts.length).toBe(1);
    expect(posts[0]?.content).toContain('PENDING HEALTH');
    expect(posts[0]?.content).toContain('`dest42` from `app-one`: 2 messages waiting');
    expect((await readStoredState())?.pending_health).toEqual({
      '42': { alert_since: new Date(at(5)).toISOString(), name: 'dest42' },
    });
    const before = await raw();
    const quiet = await run({ now: at(10), routes: routesFor({ now: at(10), pendingHealth: block([destinationJson(42)]) }) });
    expect(quiet.stub.discordPosts().length).toBe(0);
    expect(quiet.kv.put).not.toHaveBeenCalled();
    expect(await raw()).toBe(before);
    const cleared = await run({ now: at(15), routes: routesFor({ now: at(15), pendingHealth: block([]) }) });
    expect(cleared.stub.discordPosts().length).toBe(1);
    expect(cleared.stub.discordPosts()[0]?.content).toContain(
      '`dest42` no longer has messages waiting (filled, expired or removed) (open 10 min)',
    );
    expect(await raw()).not.toContain('pending_health');
    const after = await run({ now: at(20), routes: routesFor({ now: at(20), pendingHealth: block([]) }) });
    expect(after.stub.discordPosts().length).toBe(0);
  });

  it('does not alert for a destination under an hour old, whatever its count', async () => {
    await seed();
    const result = await run({
      now: at(5),
      routes: routesFor({ now: at(5), pendingHealth: block([destinationJson(42, { waiting_count: 900, oldest_age_seconds: 3600 })]) }),
    });
    expect(result.stub.discordPosts().length).toBe(0);
    expect((await readStoredState())?.pending_health).toBeUndefined();
  });

  it('never alerts for a business-kind destination because the block omits it', async () => {
    await seed();
    const result = await run({ now: at(5), routes: routesFor({ now: at(5), pendingHealth: block([]) }) });
    expect(result.stub.discordPosts().length).toBe(0);
  });

  it('skips the decision when the stored state was not loaded', async () => {
    await env.WATCHDOG_STATE.put('state', 'not json');
    const result = await run({ now: at(5), routes: routesFor({ now: at(5), pendingHealth: block([destinationJson(42)]) }) });
    expect(result.stub.discordPosts().length).toBe(0);
    expect(await raw()).not.toContain('pending_health');
  });

  it('opens an alert from a stale snapshot but never clears on one or on a truncated one', async () => {
    await seed();
    const stale = await run({
      now: at(5),
      routes: routesFor({ now: at(5), pendingHealth: block([destinationJson(42)], { stale: true }) }),
    });
    expect(stale.stub.discordPosts().length).toBe(1);
    const before = await raw();
    for (const [minutes, overrides] of [
      [10, { stale: true }],
      [15, { destinations_more: 3 }],
    ] as const) {
      const result = await run({
        now: at(minutes),
        routes: routesFor({ now: at(minutes), pendingHealth: block([], overrides) }),
      });
      expect(result.stub.discordPosts().length).toBe(0);
      expect(result.kv.put).not.toHaveBeenCalled();
      expect(await raw()).toBe(before);
    }
  });

  it.each([
    ['absent', undefined],
    ['unavailable', { available: false }],
    ['malformed', { available: true, stale: false, destinations: 'x', destinations_more: 0 }],
  ])('leaves an open entry untouched when the block is %s', async (_label, pendingHealth) => {
    await seed();
    await run({ now: at(5), routes: routesFor({ now: at(5), pendingHealth: block([destinationJson(42)]) }) });
    const before = await raw();
    const routes =
      pendingHealth === undefined
        ? healthyRoutes(at(10))
        : routesFor({ now: at(10), pendingHealth });
    const result = await run({ now: at(10), routes });
    expect(result.stub.discordPosts().length).toBe(0);
    expect(result.kv.put).not.toHaveBeenCalled();
    expect(await raw()).toBe(before);
  });

  it('keeps an entry open when the age dips under the threshold and does not re-alert', async () => {
    await seed();
    await run({ now: at(5), routes: routesFor({ now: at(5), pendingHealth: block([destinationJson(42)]) }) });
    const dipped = await run({
      now: at(10),
      routes: routesFor({ now: at(10), pendingHealth: block([destinationJson(42, { oldest_age_seconds: 60 })]) }),
    });
    expect(dipped.stub.discordPosts().length).toBe(0);
    const crossed = await run({ now: at(15), routes: routesFor({ now: at(15), pendingHealth: block([destinationJson(42)]) }) });
    expect(crossed.stub.discordPosts().length).toBe(0);
    expect(Object.keys((await readStoredState())?.pending_health ?? {})).toEqual(['42']);
  });

  it('alerts and recovers two destinations independently', async () => {
    await seed();
    await run({
      now: at(5),
      routes: routesFor({ now: at(5), pendingHealth: block([destinationJson(7), destinationJson(9)]) }),
    });
    const cleared = await run({ now: at(10), routes: routesFor({ now: at(10), pendingHealth: block([destinationJson(9)]) }) });
    const content = cleared.stub.discordPosts()[0]?.content ?? '';
    expect(content).toContain('`dest7` no longer');
    expect(content).not.toContain('dest9');
    expect(Object.keys((await readStoredState())?.pending_health ?? {})).toEqual(['9']);
  });

  it('caps a mass clear at 5 named lines, keeps the message under 2000 characters and empties the state', async () => {
    await seed();
    const stored = JSON.parse((await raw()) ?? '{}');
    stored.pending_health = {};
    for (let id = 1; id <= 40; id += 1) {
      stored.pending_health[String(id)] = { alert_since: '2026-10-19T08:00:00.000Z', name: 'n'.repeat(80) };
    }
    await env.WATCHDOG_STATE.put('state', JSON.stringify(stored));
    const result = await run({ now: at(5), routes: routesFor({ now: at(5), pendingHealth: block([]) }) });
    const content = result.stub.discordPosts()[0]?.content ?? '';
    expect(content.length).toBeLessThanOrEqual(DISCORD_CONTENT_LIMIT);
    expect(content).toContain('…and 35 more pending health destinations cleared');
    expect(await raw()).not.toContain('pending_health');
  });

  it('drops a malformed stored entry with a warning and keeps targets and held', async () => {
    await seed();
    const stored = JSON.parse((await raw()) ?? '{}');
    stored.held = { alert_since: '2026-10-19T09:00:00.000Z', last_reminder_date: '2026-10-19', zero_seen_at: null };
    stored.pending_health = {
      '42': { alert_since: '2026-10-19T09:00:00.000Z', name: 'kept' },
      abc: { alert_since: '2026-10-19T09:00:00.000Z', name: 'bad key' },
      '43': { alert_since: 'nope', name: 'bad time' },
      '44': { alert_since: '2026-10-19T09:00:00.000Z', name: 5 },
    };
    const parsed = parseState(JSON.stringify(stored));
    expect(Object.keys(parsed?.pending_health ?? {})).toEqual(['42']);
    expect(parsed?.held?.last_reminder_date).toBe('2026-10-19');
    expect(Object.keys(parsed?.targets ?? {}).length).toBe(4);
    expect(warnSpy).toHaveBeenCalled();
    expect(parseState(JSON.stringify({ ...stored, pending_health: [] }))?.pending_health).toBeUndefined();
    expect(parseState(JSON.stringify({ ...stored, pending_health: 'x' }))?.targets).toBeDefined();
  });

  const validEntry = { alert_since: '2026-10-19T09:00:00.000Z', name: 'entry' };
  it.each([
    ['an empty record', {}],
    ["the key '0'", { '0': validEntry }],
    ["the key '01'", { '01': validEntry }],
    ['a key above MAX_SAFE_INTEGER', { '9007199254740993': validEntry }],
    ['a null entry value', { '42': null }],
    ['an array entry value', { '42': [validEntry] }],
  ])('drops pending_health for %s and keeps targets', async (_label, pendingHealth) => {
    await seed();
    const stored = JSON.parse((await raw()) ?? '{}');
    stored.pending_health = pendingHealth;
    const parsed = parseState(JSON.stringify(stored));
    expect(parsed?.pending_health).toBeUndefined();
    expect(Object.keys(parsed?.targets ?? {}).length).toBe(4);
  });

  it('writes no state after a failed Discord post and posts the same alert next run', async () => {
    await seed();
    const failing = await run({
      now: at(5),
      routes: routesFor({
        now: at(5),
        pendingHealth: block([destinationJson(42)]),
        overrides: { discord: () => new Response('no', { status: 500 }) },
      }),
    });
    expect(failing.stub.discordPosts().length).toBe(1);
    expect(failing.kv.put).not.toHaveBeenCalled();
    expect((await readStoredState())?.pending_health).toBeUndefined();
    const retry = await run({ now: at(10), routes: routesFor({ now: at(10), pendingHealth: block([destinationJson(42)]) }) });
    expect(retry.stub.discordPosts()[0]?.content).toContain('`dest42`');
  });

  it('names at most 5 new destinations per run and the rest on the next run', async () => {
    await seed();
    const seven = Array.from({ length: 7 }, (_unused, index) => destinationJson(index + 1));
    const first = await run({ now: at(5), routes: routesFor({ now: at(5), pendingHealth: block(seven) }) });
    const firstContent = first.stub.discordPosts()[0]?.content ?? '';
    expect(firstContent).toContain('…and 2 more pending health destinations');
    expect(firstContent).not.toContain('`dest6`');
    expect(Object.keys((await readStoredState())?.pending_health ?? {}).length).toBe(5);
    const second = await run({ now: at(10), routes: routesFor({ now: at(10), pendingHealth: block(seven) }) });
    const secondContent = second.stub.discordPosts()[0]?.content ?? '';
    expect(secondContent).toContain('`dest6`');
    expect(secondContent).toContain('`dest7`');
    expect(secondContent).not.toContain('more pending health');
    expect(Object.keys((await readStoredState())?.pending_health ?? {}).length).toBe(7);
  });

  it('logs the pending_health and pending_alerts tokens and no URL or secret', async () => {
    await seed();
    await run({ now: at(5), routes: routesFor({ now: at(5), pendingHealth: block([destinationJson(42)]) }) });
    const line = logSpy.mock.calls.flat().map(String).filter((text) => text.startsWith('watchdog: run')).pop() ?? '';
    expect(line).toContain('pending_health=ok pending_alerts=1');
    const absent = await run({ now: at(10), routes: healthyRoutes(at(10)) });
    expect(absent.stub.discordPosts().length).toBe(0);
    const absentLine = logSpy.mock.calls.flat().map(String).filter((text) => text.startsWith('watchdog: run')).pop() ?? '';
    expect(absentLine).toContain('pending_health=absent pending_alerts=1');
    expect(absentLine).not.toContain('https://');
  });

  it('keeps the held headline and the 2000 character limit with the held worst case plus 20 alerting destinations', async () => {
    await seed();
    const apps = Array.from({ length: 20 }, (_unused, index) => ({
      app_id: String.fromCharCode(97 + index).repeat(40),
      count: 100 - index,
    }));
    const heldWorst = heldBlock({
      stale: true,
      total: 400,
      messages: { count: 300, oldest_held_at: '2026-10-19T09:00:00Z', oldest_age_seconds: 200_000 },
      unassigned_alerts: { count: 40 },
      apps,
      apps_more: 15,
    });
    const twenty = Array.from({ length: 20 }, (_unused, index) =>
      destinationJson(index + 1, { name: 'n'.repeat(80), owner_app_id: 'o'.repeat(80) }),
    );
    const first = await run({
      now: at(5),
      routes: routesFor({ now: at(5), pendingHealth: block(twenty), held: heldWorst }),
    });
    const content = first.stub.discordPosts()[0]?.content ?? '';
    expect(content.length).toBeLessThanOrEqual(DISCORD_CONTENT_LIMIT);
    expect(content).toContain('HELD');
    expect(content.indexOf('HELD')).toBeLessThan(content.indexOf('PENDING HEALTH'));
    // Every destination stored open was announced: one posted alert line per stored entry.
    const storedIds = Object.keys((await readStoredState())?.pending_health ?? {});
    const postedAlertLines = content.split('\n').filter((line) => line.startsWith('🟠 **PENDING HEALTH**'));
    expect(storedIds.length).toBe(postedAlertLines.length);
  });

  it('stores only the destinations whose alert line is in the posted content', async () => {
    await seed();
    const five = Array.from({ length: 5 }, (_unused, index) =>
      destinationJson(index + 1, { name: `dest${index + 1}-${'n'.repeat(35)}`, owner_app_id: 'o'.repeat(40) }),
    );
    const heldWorst = heldBlock({
      stale: true,
      total: 400,
      messages: { count: 300, oldest_held_at: '2026-10-19T09:00:00Z', oldest_age_seconds: 200_000 },
      unassigned_alerts: { count: 40 },
      apps: Array.from({ length: 20 }, (_unused, index) => ({
        app_id: String.fromCharCode(97 + index).repeat(40),
        count: 100 - index,
      })),
      apps_more: 15,
    });
    const first = await run({
      now: at(5),
      routes: routesFor({ now: at(5), pendingHealth: block(five), held: heldWorst }),
    });
    const content = first.stub.discordPosts()[0]?.content ?? '';
    const storedIds = Object.keys((await readStoredState())?.pending_health ?? {});
    for (const id of storedIds) {
      expect(content.includes(`dest${id}-`)).toBe(true);
    }
  });
});

describe('dropUnpostedAlerts', () => {
  const entry = (name: string) => ({ alert_since: '2026-10-19T09:00:00.000Z', name });
  const state = { '1': entry('one'), '2': entry('two'), '3': entry('three') };

  it('drops a newly opened entry whose line was cut and keeps previously open entries', () => {
    const kept = dropUnpostedAlerts({
      state,
      opened: [
        { id: 2, line: 'line two' },
        { id: 3, line: 'line three' },
      ],
      postedContent: 'header\nline two\nline thr…',
    });
    expect(Object.keys(kept ?? {})).toEqual(['1', '2']);
  });

  it('matches repeated identical lines one posted line each', () => {
    const kept = dropUnpostedAlerts({
      state,
      opened: [
        { id: 2, line: 'same' },
        { id: 3, line: 'same' },
      ],
      postedContent: 'same',
    });
    expect(Object.keys(kept ?? {})).toEqual(['1', '2']);
  });

  it('returns undefined when no entry remains and the state untouched when nothing opened', () => {
    expect(
      dropUnpostedAlerts({ state: { '2': entry('two') }, opened: [{ id: 2, line: 'x' }], postedContent: 'y' }),
    ).toBeUndefined();
    expect(dropUnpostedAlerts({ state, opened: [], postedContent: '' })).toBe(state);
  });
});

describe('delivery-api probe with pending_health', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const deliveryTarget = HARDCODED_TARGETS[0]!;

  async function probe(delivery: Route) {
    stubFetch({ ...healthyRoutes(MORNING), delivery });
    return probeTarget({ target: deliveryTarget, env: buildEnv({ kv: spyKv().kv }), now: MORNING });
  }

  it('carries a valid block through the probe result', async () => {
    const result = await probe(pendingHealthDelivery({ now: MORNING, pendingHealth: pendingHealthBlock() }));
    expect(result.verdict.ok).toBe(true);
    expect(result.pendingHealth).toEqual(parsePendingHealthBlock(pendingHealthBlock()));
    expect(result.held).toBeUndefined();
  });

  it('carries both held and pending_health when both are valid', async () => {
    const result = await probe(
      pendingHealthDelivery({ now: MORNING, pendingHealth: pendingHealthBlock(), held: heldBlock() }),
    );
    expect(result.held).toEqual(parseHeldBlock(heldBlock()));
    expect(result.pendingHealth?.destinations.length).toBe(1);
    expect(result.verdict.pendingHealth?.destinations.length).toBe(1);
  });

  it.each([
    ['available:false', { available: false }],
    ['a malformed block', pendingHealthBlock({ destinations: [{ id: 1.5 }] })],
    ['a non-record', 'nope'],
  ])('yields no pendingHealth for %s and leaves the verdict ok', async (_label, pendingHealth) => {
    const result = await probe(pendingHealthDelivery({ now: MORNING, pendingHealth }));
    expect(result.verdict).toEqual({ ok: true, detail: null });
    expect(result.pendingHealth).toBeUndefined();
  });

  it('yields no pendingHealth when the block is absent', async () => {
    stubFetch({ ...healthyRoutes(MORNING), delivery: healthyDelivery(MORNING) });
    const result = await probeTarget({ target: deliveryTarget, env: buildEnv({ kv: spyKv().kv }), now: MORNING });
    expect(result.verdict).toEqual({ ok: true, detail: null });
    expect(result.pendingHealth).toBeUndefined();
  });

  it('keeps a valid held when pending_health is malformed', async () => {
    const result = await probe(pendingHealthDelivery({ now: MORNING, pendingHealth: 'bad', held: heldBlock() }));
    expect(result.held).toEqual(parseHeldBlock(heldBlock()));
    expect(result.pendingHealth).toBeUndefined();
  });

  it('keeps a valid pending_health when held is malformed', async () => {
    const result = await probe(
      pendingHealthDelivery({
        now: MORNING,
        pendingHealth: pendingHealthBlock(),
        held: { available: true, messages: 'many' },
      }),
    );
    expect(result.held).toBeUndefined();
    expect(result.pendingHealth?.destinations.length).toBe(1);
  });

  it('yields no pendingHealth on a 503 schema_mismatch body carrying the golden block', async () => {
    const result = await probe(
      pendingHealthDelivery({ now: MORNING, pendingHealth: golden, status: 503, bodyStatus: 'schema_mismatch' }),
    );
    expect(result.verdict.ok).toBe(false);
    expect(result.pendingHealth).toBeUndefined();
  });

  it('drops pendingHealth from a timed-out probe', async () => {
    vi.useFakeTimers();
    stubFetch({
      ...healthyRoutes(MORNING),
      delivery: (call) =>
        new Promise<Response>((_resolve, reject) => {
          call.init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        }),
    });
    const pending = probeTarget({ target: deliveryTarget, env: buildEnv({ kv: spyKv().kv }), now: MORNING });
    await vi.advanceTimersByTimeAsync(10_100);
    const result = await pending;
    expect(result.verdict.ok).toBe(false);
    expect(result.pendingHealth).toBeUndefined();
  });

  it('does not share a snapshot through the OK verdict constant', async () => {
    await probe(pendingHealthDelivery({ now: MORNING, pendingHealth: pendingHealthBlock() }));
    const result = await probe(healthyDelivery(MORNING));
    expect(result.pendingHealth).toBeUndefined();
    expect(result.verdict).toEqual({ ok: true, detail: null });
  });
});
