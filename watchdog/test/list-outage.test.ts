import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import { MAX_BULLETS, OUTAGE_SECTION_MAX_CHARS, decideListOutage } from '../src/list-outage';
import { parseState } from '../src/state';
import type { ExternalTargetsOutcome } from '../src/types';
import {
  MINUTE,
  MORNING,
  REPORT_URL,
  buildEnv,
  externalTarget as externalSpec,
  healthyRoutes,
  readStoredState,
  runScheduled,
  spyKv,
  stubFetch,
} from './harness';
import type { Routes } from './harness';

let warnSpy: MockInstance<typeof console.warn>;
let logSpy: MockInstance<typeof console.log>;

beforeEach(async () => {
  await env.WATCHDOG_STATE.delete('state');
  await env.WATCHDOG_STATE.delete('external_targets');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function logLines(): string[] {
  return logSpy.mock.calls.flat().map(String);
}

async function run({ at, routes, kvOptions }: { at: number; routes: Routes; kvOptions?: Parameters<typeof spyKv>[0] }) {
  const stub = stubFetch(routes);
  const kv = spyKv(kvOptions);
  await runScheduled({ at, workerEnv: buildEnv({ kv: kv.kv }) });
  expect(stub.callsTo(REPORT_URL)).toHaveLength(1);
  return { stub, kv };
}

const SUMMARY_DAY_AT = MORNING + 6 * 60 * MINUTE;
const okRoute: Routes['ntfy'] = () => new Response('ok');
const boomRoute: Routes['ntfy'] = () => new Response('boom', { status: 500 });
const urlOf = (index: number): string => `https://s${index}.example.com/health`;

function flaggedSpecs(count: number): Array<Record<string, unknown>> {
  return Array.from({ length: count }, (_value, index) => ({
    ...externalSpec({ id: `probe-${index + 1}`, label: `app/site${index + 1}`, url: urlOf(index + 1) }),
    send_access_token: true,
  }));
}

function freshRoutes({ at, count, routes = {} }: { at: number; count: number; routes?: Record<string, Routes['ntfy']> }): Routes {
  const external: Record<string, Routes['ntfy']> = {};
  for (let index = 1; index <= count; index += 1) {
    external[urlOf(index)] = routes[urlOf(index)] ?? okRoute;
  }
  return { ...healthyRoutes(at), targets: () => Response.json({ targets: flaggedSpecs(count) }), external };
}

function failingRoutes(at: number): Routes {
  return { ...healthyRoutes(at), targets: () => new Response('bad gateway', { status: 502 }) };
}

const posts = (stub: Awaited<ReturnType<typeof run>>['stub']): string[] => stub.discordPosts().map((post) => post.content);
const runLine = (): string => logLines().filter((line) => line.startsWith('watchdog: run ')).at(-1) ?? '';

describe('target list outage (runs)', () => {
  it('posts nothing for a one-run blip, then one merged block, then BACK with a RECOVERED line', async () => {
    const seedRoutes = freshRoutes({ at: MORNING, count: 3, routes: { [urlOf(1)]: boomRoute } });
    expect(posts((await run({ at: MORNING, routes: seedRoutes })).stub)).toHaveLength(1);

    const first = MORNING + 95 * MINUTE;
    expect(posts((await run({ at: first, routes: failingRoutes(first) })).stub)).toEqual([]);
    expect(runLine()).toContain('list_outage=pending not_checked=3');
    const kept = (await readStoredState())?.targets;
    expect(kept?.['probe-1']?.status).toBe('down');
    expect(kept?.['probe-2']?.status).toBe('up');

    const second = first + 5 * MINUTE;
    const alert = posts((await run({ at: second, routes: failingRoutes(second) })).stub);
    expect(alert).toHaveLength(1);
    const text = alert[0]!;
    expect(text).toContain('⚠️ **TARGET LIST UNAVAILABLE** since 11:35 UTC (fetch failed with HTTP 502): using the saved list confirmed 1 h 40 min ago');
    expect(text).toContain('Not checked, Access permission last confirmed 1 h 40 min ago:');
    expect(text.match(/^• /gm)).toHaveLength(3);
    expect(text.toLowerCase().match(/target list/g)).toHaveLength(1);
    expect(text).not.toMatch(/probe-\d/);
    expect(text).not.toContain('DOWN');
    expect(runLine()).toContain('list_outage=alerted not_checked=3');
    expect((await readStoredState())?.list_outage).toEqual({
      since: new Date(first).toISOString(),
      alerted: true,
      not_checked: ['probe-1', 'probe-2', 'probe-3'],
    });

    const third = second + 5 * MINUTE;
    expect(posts((await run({ at: third, routes: failingRoutes(third) })).stub)).toEqual([]);
    expect(runLine()).toContain('list_outage=alerted not_checked=3');

    const back = third + 5 * MINUTE;
    const recovered = posts((await run({ at: back, routes: freshRoutes({ at: back, count: 3 }) })).stub);
    expect(recovered).toHaveLength(1);
    expect(recovered[0]).toContain('🟢 **RECOVERED** **app / site1**');
    expect(recovered[0]!.match(/RECOVERED/g)).toHaveLength(1);
    expect(alert[0]).not.toContain('RECOVERED');
    expect(recovered[0]).toContain('✅ **TARGET LIST BACK** after 15 min; checking these Access sites again:');
    expect(recovered[0]!.match(/^• /gm)).toHaveLength(3);
    expect(recovered[0]).not.toMatch(/probe-\d/);
    expect((await readStoredState())?.list_outage).toBeUndefined();
    expect(runLine()).toContain('list_outage=none not_checked=0');
  });

  it('posts nothing at all for a blip shorter than one cron interval', async () => {
    await run({ at: MORNING, routes: freshRoutes({ at: MORNING, count: 3 }) });
    const blip = MORNING + 95 * MINUTE;
    await run({ at: blip, routes: failingRoutes(blip) });
    const back = blip + 5 * MINUTE;
    expect(posts((await run({ at: back, routes: freshRoutes({ at: back, count: 3 }) })).stub)).toEqual([]);
    expect((await readStoredState())?.list_outage).toBeUndefined();
  });

  it('lists 8 bullets and +N more but stores every id', async () => {
    await run({ at: MORNING, routes: freshRoutes({ at: MORNING, count: 10 }) });
    const first = MORNING + 95 * MINUTE;
    await run({ at: first, routes: failingRoutes(first) });
    const second = first + 5 * MINUTE;
    const alert = posts((await run({ at: second, routes: failingRoutes(second) })).stub)[0]!;
    expect(alert.match(/^• /gm)).toHaveLength(9);
    expect(alert).toContain('• +2 more');
    expect((await readStoredState())?.list_outage?.not_checked).toHaveLength(10);
  });

  it('announces a site that turns untrusted later in an alerted outage exactly once', async () => {
    await run({ at: MORNING, routes: freshRoutes({ at: MORNING, count: 1 }) });
    const since = MORNING + 80 * MINUTE;
    await env.WATCHDOG_STATE.put(
      'state',
      JSON.stringify({
        ...(await readStoredState()),
        list_outage: { since: new Date(since).toISOString(), alerted: true, not_checked: [] },
      }),
    );
    const at = MORNING + 95 * MINUTE;
    const standalone = posts((await run({ at, routes: failingRoutes(at) })).stub);
    expect(standalone).toHaveLength(1);
    expect(standalone[0]).toContain("⏸️ **NOT CHECKED** 1 Access site: delivery-api's target list has been unavailable since 11:20 UTC (fetch failed with HTTP 502)");
    expect(standalone[0]).toContain('it is still allowed the Access token (last confirmed 1 h 35 min ago)');
    expect(standalone[0]).not.toMatch(/probe-\d/);
    const later = at + 5 * MINUTE;
    expect(posts((await run({ at: later, routes: failingRoutes(later) })).stub)).toEqual([]);
  });

  it('says never confirmed for a flagged entry with no stamp, and unknown time for a legacy cache', async () => {
    const entry = { id: 'probe-1', label: 'app/site1', display_label: null, url: urlOf(1), expected_statuses: [200], body_match: null, timeout_seconds: 5 };
    await env.WATCHDOG_STATE.put('external_targets', JSON.stringify({ version: 1, targets: [{ ...entry, send_access_token: true }] }));
    const since = MORNING - 10 * MINUTE;
    const seedState = (alerted: boolean): string =>
      JSON.stringify({
        version: 1,
        targets: {},
        last_summary_date: null,
        list_outage: { since: new Date(since).toISOString(), alerted, not_checked: [] },
      });
    await env.WATCHDOG_STATE.put('state', seedState(true));
    const never = posts((await run({ at: MORNING, routes: failingRoutes(MORNING) })).stub)[0]!;
    expect(never).toContain('(never confirmed)');
    expect(never).not.toContain(' ago');

    await env.WATCHDOG_STATE.put('external_targets', JSON.stringify({ version: 1, targets: [entry] }));
    await env.WATCHDOG_STATE.put('state', seedState(false));
    const legacy = posts((await run({ at: MORNING, routes: failingRoutes(MORNING) })).stub)[0]!;
    expect(legacy).toContain('using the saved list (confirmation time unknown)');
    expect(legacy).not.toContain(' ago');
  });

  it('retries the alert when the Discord post fails', async () => {
    await run({ at: MORNING, routes: freshRoutes({ at: MORNING, count: 1 }) });
    const first = MORNING + 95 * MINUTE;
    await run({ at: first, routes: failingRoutes(first) });
    const second = first + 5 * MINUTE;
    await run({ at: second, routes: { ...failingRoutes(second), discord: () => new Response('no', { status: 500 }) } });
    expect((await readStoredState())?.list_outage?.alerted).toBe(false);
    const third = second + 5 * MINUTE;
    expect(posts((await run({ at: third, routes: failingRoutes(third) })).stub)).toHaveLength(1);
  });

  it('makes no list-outage decision when the state read fails', async () => {
    const { stub } = await run({ at: MORNING, routes: failingRoutes(MORNING), kvOptions: { getThrows: true } });
    expect(posts(stub).join('\n')).not.toContain('TARGET LIST');
    expect(runLine()).toContain('list_outage=skipped not_checked=0');
  });

  it('summarises untrusted sites with a not-checked header and excludes them from the counts', async () => {
    await run({ at: MORNING, routes: freshRoutes({ at: MORNING, count: 3 }) });
    const { stub } = await run({ at: SUMMARY_DAY_AT, routes: failingRoutes(SUMMARY_DAY_AT) });
    const summary = posts(stub)[0]!;
    expect(summary).toContain('📋 Daily watchdog summary: 4/4 up, 3 not checked');
    expect(summary).toContain('⏸️ **app / site1** not checked: target list unavailable since 10-19 16:00, Access permission last confirmed 6 h ago');
    expect(summary).toContain('External probe list is stale');
    expect(summary).not.toMatch(/probe-\d/);
  });

  it('summarises carried-forward ids with no list as one count-only line', async () => {
    await run({ at: MORNING, routes: freshRoutes({ at: MORNING, count: 3 }) });
    await env.WATCHDOG_STATE.delete('external_targets');
    const { stub } = await run({ at: SUMMARY_DAY_AT, routes: failingRoutes(SUMMARY_DAY_AT) });
    const summary = posts(stub)[0]!;
    expect(summary).toContain('📋 Daily watchdog summary: 4/4 up, 3 not checked');
    expect(summary).toContain('⏸️ 3 outside checks not checked: target list unavailable since 10-19 16:00');
    expect(summary).not.toMatch(/probe-\d/);
    expect(summary).not.toContain('site1');
  });

  it('keeps the outage section intact and at most 800 characters when DOWN lines overflow the post', async () => {
    const long = (index: number): string => `${'n'.repeat(70)}${index}`;
    const mixed = (at: number, bad: boolean): Routes => {
      const specs = [
        ...flaggedSpecs(8),
        ...Array.from({ length: 12 }, (_value, index) => ({
          ...externalSpec({ id: `probe-${index + 20}`, label: `app/${long(index)}`, url: `https://d${index}.example.com/health` }),
        })),
      ];
      const external: Record<string, Routes['ntfy']> = {};
      for (let index = 1; index <= 8; index += 1) external[urlOf(index)] = okRoute;
      for (let index = 0; index < 12; index += 1) external[`https://d${index}.example.com/health`] = bad ? boomRoute : okRoute;
      return { ...healthyRoutes(at), targets: () => Response.json({ targets: specs }), external };
    };
    await run({ at: MORNING, routes: mixed(MORNING, false) });
    const first = MORNING + 95 * MINUTE;
    await run({ at: first, routes: { ...failingRoutes(first), external: mixed(first, false).external } });
    const second = first + 5 * MINUTE;
    const down: Routes['delivery'] = () => new Response('boom', { status: 502 });
    const content = posts(
      (await run({ at: second, routes: { ...failingRoutes(second), delivery: down, external: mixed(second, true).external } })).stub,
    )[0]!;
    const outage = content.split('\n\n')[0]!;
    expect(content.startsWith('⚠️ **TARGET LIST UNAVAILABLE**')).toBe(true);
    expect(outage.length).toBeLessThanOrEqual(OUTAGE_SECTION_MAX_CHARS);
    expect(content.length).toBeLessThanOrEqual(2000);
    expect(content).toContain('🔴 **DOWN** `delivery-api`');
  });

  it('omits untrusted ids from the report and keeps it valid', async () => {
    await run({ at: MORNING, routes: freshRoutes({ at: MORNING, count: 3 }) });
    const first = MORNING + 95 * MINUTE;
    const { stub } = await run({ at: first, routes: failingRoutes(first) });
    const report = stub.reportPosts()[0]!;
    expect(report.targets.length).toBeGreaterThanOrEqual(1);
    expect(report.targets.map((target) => target.id).filter((id) => String(id).startsWith('probe-'))).toEqual([]);
  });

  it('skips a not_checked id missing from the fresh list in the BACK block', async () => {
    await run({ at: MORNING, routes: freshRoutes({ at: MORNING, count: 1 }) });
    const since = MORNING + 80 * MINUTE;
    await env.WATCHDOG_STATE.put(
      'state',
      JSON.stringify({
        ...(await readStoredState()),
        list_outage: { since: new Date(since).toISOString(), alerted: true, not_checked: ['probe-1', 'probe-9'] },
      }),
    );
    const at = MORNING + 95 * MINUTE;
    const back = posts((await run({ at, routes: freshRoutes({ at, count: 1 }) })).stub)[0]!;
    expect(back.match(/^• /gm)).toHaveLength(1);
    expect(back).not.toMatch(/probe-\d/);
  });

  it('retries the BACK line when its Discord post fails', async () => {
    await run({ at: MORNING, routes: freshRoutes({ at: MORNING, count: 1 }) });
    const since = MORNING + 80 * MINUTE;
    await env.WATCHDOG_STATE.put(
      'state',
      JSON.stringify({
        ...(await readStoredState()),
        list_outage: { since: new Date(since).toISOString(), alerted: true, not_checked: ['probe-1'] },
      }),
    );
    const at = MORNING + 95 * MINUTE;
    await run({ at, routes: { ...freshRoutes({ at, count: 1 }), discord: () => new Response('no', { status: 500 }) } });
    expect((await readStoredState())?.list_outage?.alerted).toBe(true);
    const later = at + 5 * MINUTE;
    const retried = posts((await run({ at: later, routes: freshRoutes({ at: later, count: 1 }) })).stub);
    expect(retried).toHaveLength(1);
    expect(retried[0]).toContain('TARGET LIST BACK');
  });

  it('summarises a flagged entry with no stamp and no prior state as never confirmed', async () => {
    const entry = { id: 'probe-1', label: 'app/site1', display_label: null, url: urlOf(1), expected_statuses: [200], body_match: null, timeout_seconds: 5, send_access_token: true };
    await env.WATCHDOG_STATE.put('external_targets', JSON.stringify({ version: 1, targets: [entry] }));
    await env.WATCHDOG_STATE.put('state', JSON.stringify({ version: 1, targets: {}, last_summary_date: null }));
    const summary = posts((await run({ at: SUMMARY_DAY_AT, routes: failingRoutes(SUMMARY_DAY_AT) })).stub)[0]!;
    expect(summary).toContain('📋 Daily watchdog summary: 4/4 up, 1 not checked');
    expect(summary).toContain('⏸️ **app / site1** not checked: target list unavailable since 10-19 16:00, Access permission never confirmed');
    expect(summary).not.toContain(' ago');
  });

  it('uses list_outage.since, not the current run, for the summary on a later outage run', async () => {
    await run({ at: MORNING, routes: freshRoutes({ at: MORNING, count: 1 }) });
    const since = SUMMARY_DAY_AT - 30 * MINUTE;
    await env.WATCHDOG_STATE.put(
      'state',
      JSON.stringify({
        ...(await readStoredState()),
        list_outage: { since: new Date(since).toISOString(), alerted: true, not_checked: ['probe-1'] },
      }),
    );
    const summary = posts((await run({ at: SUMMARY_DAY_AT, routes: failingRoutes(SUMMARY_DAY_AT) })).stub)[0]!;
    expect(summary).toContain('target list unavailable since 10-19 15:30');
    expect(summary).not.toContain('since 10-19 16:00');
  });

  it('retries the standalone NOT CHECKED block when its post fails', async () => {
    await run({ at: MORNING, routes: freshRoutes({ at: MORNING, count: 1 }) });
    const since = MORNING + 80 * MINUTE;
    await env.WATCHDOG_STATE.put(
      'state',
      JSON.stringify({
        ...(await readStoredState()),
        list_outage: { since: new Date(since).toISOString(), alerted: true, not_checked: [] },
      }),
    );
    const at = MORNING + 95 * MINUTE;
    await run({ at, routes: { ...failingRoutes(at), discord: () => new Response('no', { status: 500 }) } });
    expect((await readStoredState())?.list_outage?.not_checked).toEqual([]);
    const later = at + 5 * MINUTE;
    const retried = posts((await run({ at: later, routes: failingRoutes(later) })).stub);
    expect(retried).toHaveLength(1);
    expect(retried[0]).toContain('NOT CHECKED');
    const again = later + 5 * MINUTE;
    expect(posts((await run({ at: again, routes: failingRoutes(again) })).stub)).toEqual([]);
  });

  it('logs exact run-line values under source none: carried ids count in up= but not in not_checked=', async () => {
    await run({ at: MORNING, routes: freshRoutes({ at: MORNING, count: 3 }) });
    await env.WATCHDOG_STATE.delete('external_targets');
    const first = MORNING + 95 * MINUTE;
    await run({ at: first, routes: failingRoutes(first) });
    expect(runLine()).toContain('up=7 down=0 ');
    expect(runLine()).toContain('external=0 external_source=none list_outage=pending not_checked=0');
    const second = first + 5 * MINUTE;
    await run({ at: second, routes: failingRoutes(second) });
    expect(runLine()).toContain('external_source=none list_outage=alerted not_checked=0');
  });

  it('adds the (app / name) suffix to NOT CHECKED and BACK bullets of same-name sites', async () => {
    const twin = (index: number): Record<string, unknown> => ({
      ...flaggedSpecs(2)[index - 1],
      display_label: 'Chores site',
    });
    const routesAt = (at: number): Routes => ({
      ...healthyRoutes(at),
      targets: () => Response.json({ targets: [twin(1), twin(2)] }),
      external: { [urlOf(1)]: okRoute, [urlOf(2)]: okRoute },
    });
    await run({ at: MORNING, routes: routesAt(MORNING) });
    const first = MORNING + 95 * MINUTE;
    await run({ at: first, routes: failingRoutes(first) });
    const second = first + 5 * MINUTE;
    const alert = posts((await run({ at: second, routes: failingRoutes(second) })).stub)[0]!;
    expect(alert).toContain('• **Chores site (app / site1)**');
    expect(alert).toContain('• **Chores site (app / site2)**');
    const back = second + 5 * MINUTE;
    const returned = posts((await run({ at: back, routes: routesAt(back) })).stub)[0]!;
    expect(returned).toContain('• **Chores site (app / site1)**');
    expect(returned).toContain('• **Chores site (app / site2)**');
  });

  it('keeps the outage section first beside DOWN lines', async () => {
    await run({ at: MORNING, routes: freshRoutes({ at: MORNING, count: 10 }) });
    const first = MORNING + 95 * MINUTE;
    await run({ at: first, routes: failingRoutes(first) });
    const second = first + 5 * MINUTE;
    const down: Routes['delivery'] = () => new Response('boom', { status: 502 });
    const content = posts((await run({ at: second, routes: { ...failingRoutes(second), delivery: down } })).stub)[0]!;
    expect(content.startsWith('⚠️ **TARGET LIST UNAVAILABLE**')).toBe(true);
    expect(content).toContain('🔴 **DOWN** `delivery-api`');
    expect(content.indexOf('🔴 **DOWN**')).toBeLessThanOrEqual(OUTAGE_SECTION_MAX_CHARS + 2);
  });
});

describe('decideListOutage', () => {
  const NOW = MORNING;
  const outcome = (overrides: Partial<ExternalTargetsOutcome> = {}): ExternalTargetsOutcome => ({
    source: 'cache',
    targets: [],
    dropped: 0,
    httpStatus: 502,
    confirmedAt: NOW - 95 * MINUTE,
    durationMs: 0,
    ...overrides,
  });
  const nameOf = (id: string): string => `**${id}**`;
  const ids = (count: number): string[] => Array.from({ length: count }, (_value, index) => `probe-${index + 1}`);

  it('caps long bullets by the section character budget and counts the hidden ones', () => {
    const long = (id: string): string => `**${id}${'y'.repeat(170)}**`;
    const decision = decideListOutage({
      previous: { since: new Date(NOW - 6 * MINUTE).toISOString(), alerted: false, not_checked: [] },
      outcome: outcome(),
      untrustedIds: ids(8),
      now: NOW,
      nameOf: long,
    });
    const text = decision.lines.join('\n');
    expect(text.length).toBeLessThanOrEqual(OUTAGE_SECTION_MAX_CHARS);
    expect(text).toMatch(/• \+\d+ more$/);
    expect(decision.next?.not_checked).toHaveLength(8);
  });

  it('keeps every outage section within the 800 budget for the worst-case headers and long names', () => {
    const long = (id: string): string => `**${id}${'y'.repeat(400)}**`;
    const worst = outcome({ httpStatus: 599, confirmedAt: NOW - 400 * 24 * 60 * MINUTE });
    const since = new Date(NOW - 400 * 24 * 60 * MINUTE).toISOString();
    const sections = [
      decideListOutage({ previous: { since, alerted: false, not_checked: [] }, outcome: worst, untrustedIds: ids(12), now: NOW, nameOf: long }),
      decideListOutage({ previous: { since, alerted: true, not_checked: [] }, outcome: worst, untrustedIds: ids(12), now: NOW, nameOf: long }),
      decideListOutage({
        previous: { since, alerted: true, not_checked: ids(12) },
        outcome: outcome({ source: 'fresh', targets: ids(12).map((id) => externalSpec({ id })) }),
        untrustedIds: [],
        now: NOW,
        nameOf: long,
      }),
    ];
    for (const decision of sections) {
      expect(decision.lines.join('\n').length).toBeLessThanOrEqual(OUTAGE_SECTION_MAX_CHARS);
      expect(decision.lines.at(-1)).toMatch(/^• \+\d+ more$/);
    }
  });

  it('never shows more than the bullet cap', () => {
    const decision = decideListOutage({
      previous: { since: new Date(NOW - 6 * MINUTE).toISOString(), alerted: true, not_checked: [] },
      outcome: outcome(),
      untrustedIds: ids(20),
      now: NOW,
      nameOf,
    });
    expect(decision.lines.filter((line) => line.startsWith('• ') && !line.includes('more'))).toHaveLength(MAX_BULLETS);
    expect(decision.lines.at(-1)).toBe('• +12 more');
  });

  it('stays pending one millisecond before the 5-minute alert boundary', () => {
    const previous = { since: new Date(NOW - 5 * MINUTE + 1).toISOString(), alerted: false, not_checked: [] };
    const decision = decideListOutage({ previous, outcome: outcome(), untrustedIds: ids(2), now: NOW, nameOf });
    expect(decision.status).toBe('pending');
    expect(decision.lines).toEqual([]);
    expect(decision.next).toEqual(previous);
  });

  it('alerts exactly at the 5-minute boundary', () => {
    const previous = { since: new Date(NOW - 5 * MINUTE).toISOString(), alerted: false, not_checked: [] };
    const decision = decideListOutage({ previous, outcome: outcome(), untrustedIds: ids(2), now: NOW, nameOf });
    expect(decision.status).toBe('alerted');
    expect(decision.lines[0]).toContain('TARGET LIST UNAVAILABLE');
    expect(decision.next?.alerted).toBe(true);
  });

  it('prints a plain BACK line when every announced id left the list', () => {
    const decision = decideListOutage({
      previous: { since: new Date(NOW - 12 * MINUTE).toISOString(), alerted: true, not_checked: ['probe-9'] },
      outcome: outcome({ source: 'fresh', httpStatus: null, confirmedAt: null }),
      untrustedIds: [],
      now: NOW,
      nameOf,
    });
    expect(decision.lines).toEqual(['✅ **TARGET LIST BACK** after 12 min']);
    expect(decision.next).toBeUndefined();
  });

  it('suffixes the same-name site through the shared resolver', () => {
    const decision = decideListOutage({
      previous: { since: new Date(NOW - 12 * MINUTE).toISOString(), alerted: true, not_checked: ['probe-2'] },
      outcome: outcome({ source: 'fresh', targets: [externalSpec({ id: 'probe-2' })] }),
      untrustedIds: [],
      now: NOW,
      nameOf: () => '**Site (app / site)**',
    });
    expect(decision.lines.join('\n')).toContain('• **Site (app / site)**');
  });

  it('reports no saved list when the source is none', () => {
    const decision = decideListOutage({
      previous: { since: new Date(NOW - 6 * MINUTE).toISOString(), alerted: false, not_checked: [] },
      outcome: outcome({ source: 'none', httpStatus: null, confirmedAt: null }),
      untrustedIds: [],
      now: NOW,
      nameOf,
    });
    expect(decision.lines).toEqual([expect.stringContaining('(fetch got no response): no saved list, outside checks paused')]);
  });
});

describe('list_outage state parsing', () => {
  it('keeps a valid block and drops a malformed one with a warn', () => {
    const base = { version: 1, targets: {}, last_summary_date: null };
    const valid = { since: '2026-10-19T10:00:00.000Z', alerted: true, not_checked: ['probe-3'] };
    expect(parseState(JSON.stringify({ ...base, list_outage: valid }))?.list_outage).toEqual(valid);
    for (const bad of [
      { ...valid, since: 'nope' },
      { ...valid, alerted: 'yes' },
      { ...valid, not_checked: ['delivery-api'] },
      { ...valid, not_checked: 'probe-1' },
    ]) {
      warnSpy.mockClear();
      expect(parseState(JSON.stringify({ ...base, list_outage: bad }))?.list_outage).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith('watchdog: state list_outage malformed, dropping it');
    }
  });
});
