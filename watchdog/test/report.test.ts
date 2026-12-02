import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import { REPORT_TIMEOUT_MS, buildReport } from '../src/report';
import type { Env, ProbeResult } from '../src/types';
import {
  ACCESS_ID,
  ACCESS_SECRET,
  MORNING,
  REPORT_TOKEN,
  REPORT_URL,
  WEBHOOK_URL,
  buildEnv,
  healthyRoutes,
  readStoredState,
  runScheduled,
  spyKv,
  stubFetch,
} from './harness';
import type { Routes } from './harness';

let errorSpy: MockInstance<typeof console.error>;
let warnSpy: MockInstance<typeof console.warn>;
let logSpy: MockInstance<typeof console.log>;

beforeEach(async () => {
  await env.WATCHDOG_STATE.delete('state');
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

function runLine(): string {
  const lines = logSpy.mock.calls.flat().map(String).filter((line) => line.startsWith('watchdog: run '));
  return lines[lines.length - 1] ?? '';
}

async function run({
  routes,
  envOverrides = {},
  kvOptions,
}: {
  routes: Routes;
  envOverrides?: Partial<Env>;
  kvOptions?: Parameters<typeof spyKv>[0];
}) {
  const stub = stubFetch(routes);
  const kv = spyKv(kvOptions);
  await runScheduled({ at: MORNING, workerEnv: buildEnv({ kv: kv.kv, ...envOverrides }) });
  return { stub, kv };
}

describe('buildReport', () => {
  const result = ({
    detail = null,
    httpStatus = 200,
    held,
  }: {
    detail?: string | null;
    httpStatus?: number | null;
    held?: ProbeResult['held'];
  }): ProbeResult => ({
    id: 'ntfy',
    verdict: { ok: detail === null, detail },
    httpStatus,
    durationMs: 12,
    ...(held === undefined ? {} : { held }),
  });

  it('maps fields to the wire format and truncates detail to 500 characters', () => {
    const report = buildReport({ results: [result({ detail: 'x'.repeat(501), httpStatus: null })], now: MORNING });
    expect(report.run_at).toBe(new Date(MORNING).toISOString());
    expect(report.targets).toHaveLength(1);
    const [target] = report.targets;
    expect(target?.id).toBe('ntfy');
    expect(target?.ok).toBe(false);
    expect(target?.detail).toBe('x'.repeat(500));
    expect(target?.http_status).toBeNull();
    expect(target?.duration_ms).toBe(12);
  });

  it('strips NUL characters from detail before sending', () => {
    const report = buildReport({ results: [result({ detail: 'a\u0000b\u0000' })], now: MORNING });
    expect(report.targets[0]?.detail).toBe('ab');
  });

  it('never sends held', () => {
    const held = { stale: false, messages: 1, oldestAgeSeconds: null, unassigned: 0, apps: [], appsMore: 0 };
    const report = buildReport({ results: [result({ held })], now: MORNING });
    expect(Object.keys(report.targets[0] ?? {}).sort()).toEqual(['detail', 'duration_ms', 'http_status', 'id', 'ok']);
  });
});

describe('report push', () => {
  it('pushes once after the Discord post with all four targets and the bearer and Access headers', async () => {
    const routes = { ...healthyRoutes(MORNING), ntfy: () => new Response('x', { status: 500 }) };
    const { stub } = await run({ routes });
    expect(stub.callsTo(REPORT_URL)).toHaveLength(1);
    expect(stub.calls[stub.calls.length - 1]?.url).toBe(REPORT_URL);
    expect(stub.discordPosts()).toHaveLength(1);
    expect(stub.calls.findIndex((call) => call.url === WEBHOOK_URL)).toBeLessThan(stub.calls.length - 1);
    const [post] = stub.reportPosts();
    expect(post?.targets.map((target) => target.id)).toEqual(['delivery-api', 'provisioning-api', 'ntfy', 'urls4irl-site']);
    const ntfy = post?.targets.find((target) => target.id === 'ntfy');
    expect(ntfy?.ok).toBe(false);
    expect(ntfy?.http_status).toBe(500);
    expect(typeof ntfy?.duration_ms).toBe('number');
    const call = stub.callsTo(REPORT_URL)[0];
    expect(call?.init.method).toBe('POST');
    expect(call?.init.redirect).toBe('manual');
    const headers = new Headers(call?.init.headers);
    expect(headers.get('Authorization')).toBe(`Bearer ${REPORT_TOKEN}`);
    expect(headers.get('Content-Type')).toBe('application/json');
    expect(headers.get('CF-Access-Client-Id')).toBe(ACCESS_ID);
    expect(headers.get('CF-Access-Client-Secret')).toBe(ACCESS_SECRET);
    expect(runLine()).toContain('report=pushed');
  });

  it('does not call the report URL without a token, and logs why', async () => {
    const { stub } = await run({ routes: healthyRoutes(MORNING), envOverrides: { WATCHDOG_REPORT_TOKEN: undefined } });
    expect(stub.callsTo(REPORT_URL)).toHaveLength(0);
    expect(runLine()).toContain('report=skipped');
    expect(consoleOutput()).toContain('report push skipped reason=no_token');
  });

  it('omits the Access headers when the Access credentials are unset, still sending Authorization', async () => {
    const { stub } = await run({
      routes: healthyRoutes(MORNING),
      envOverrides: { CF_ACCESS_CLIENT_ID: undefined, CF_ACCESS_CLIENT_SECRET: undefined },
    });
    const headers = new Headers(stub.callsTo(REPORT_URL)[0]?.init.headers);
    expect(headers.get('CF-Access-Client-Id')).toBeNull();
    expect(headers.get('CF-Access-Client-Secret')).toBeNull();
    expect(headers.get('Authorization')).toBe(`Bearer ${REPORT_TOKEN}`);
  });

  it('omits both Access headers when only the Access client id is set', async () => {
    const { stub } = await run({
      routes: healthyRoutes(MORNING),
      envOverrides: { CF_ACCESS_CLIENT_ID: ACCESS_ID, CF_ACCESS_CLIENT_SECRET: undefined },
    });
    const headers = new Headers(stub.callsTo(REPORT_URL)[0]?.init.headers);
    expect(headers.get('CF-Access-Client-Id')).toBeNull();
    expect(headers.get('CF-Access-Client-Secret')).toBeNull();
    expect(headers.get('Authorization')).toBe(`Bearer ${REPORT_TOKEN}`);
  });

  it('treats a 302 from the report route as failed', async () => {
    const { stub } = await run({
      routes: { ...healthyRoutes(MORNING), report: () => new Response(null, { status: 302 }) },
    });
    expect(stub.callsTo(REPORT_URL)).toHaveLength(1);
    expect(runLine()).toContain('report=failed');
  });

  it('warns at startup when the report token is not configured', async () => {
    await run({ routes: healthyRoutes(MORNING), envOverrides: { WATCHDOG_REPORT_TOKEN: undefined } });
    expect(consoleOutput()).toContain('WATCHDOG_REPORT_TOKEN is not configured');
  });

  it('pushes when the Discord post fails', async () => {
    const routes = {
      ...healthyRoutes(MORNING),
      ntfy: () => new Response('x', { status: 500 }),
      discord: () => new Response('no', { status: 500 }),
    };
    const { stub } = await run({ routes });
    expect(stub.discordPosts()).toHaveLength(1);
    expect(stub.callsTo(REPORT_URL)).toHaveLength(1);
    expect(runLine()).toContain('discord=failed');
    expect(runLine()).toContain('report=pushed');
  });

  it('pushes when the KV read fails with nothing to post', async () => {
    const { stub, kv } = await run({ routes: healthyRoutes(MORNING), kvOptions: { getThrows: true } });
    expect(stub.discordPosts()).toHaveLength(0);
    expect(kv.put).not.toHaveBeenCalled();
    expect(stub.callsTo(REPORT_URL)).toHaveLength(1);
    expect(runLine()).toContain('report=pushed');
  });

  describe('a failing push changes nothing else', () => {
    const downNtfy = (): Routes => ({ ...healthyRoutes(MORNING), ntfy: () => new Response('x', { status: 500 }) });

    async function baseline() {
      const result = await run({ routes: downNtfy() });
      const state = await readStoredState();
      await env.WATCHDOG_STATE.delete('state');
      return {
        posts: result.stub.discordPosts().map((post) => post.content),
        puts: result.kv.put.mock.calls.length,
        state,
      };
    }

    it('on a 500 response', async () => {
      const healthy = await baseline();
      const { stub, kv } = await run({ routes: { ...downNtfy(), report: () => new Response('boom', { status: 500 }) } });
      expect(stub.discordPosts().map((post) => post.content)).toEqual(healthy.posts);
      expect(kv.put.mock.calls.length).toBe(healthy.puts);
      expect(kv.put.mock.calls.length).toBeLessThanOrEqual(1);
      expect(await readStoredState()).toEqual(healthy.state);
      expect(stub.callsTo(REPORT_URL)).toHaveLength(1);
      expect(runLine()).toContain('report=failed');
      expect(consoleOutput()).toContain('report push failed http=500');
    });

    it('on a rejected fetch', async () => {
      const healthy = await baseline();
      const reject: Routes['report'] = () => {
        throw new TypeError(`network down ${REPORT_URL} ${REPORT_TOKEN}`);
      };
      const { stub, kv } = await run({ routes: { ...downNtfy(), report: reject } });
      expect(stub.discordPosts().map((post) => post.content)).toEqual(healthy.posts);
      expect(kv.put.mock.calls.length).toBe(healthy.puts);
      expect(await readStoredState()).toEqual(healthy.state);
      expect(runLine()).toContain('report=failed');
      expect(consoleOutput()).toContain('report push threw TypeError');
    });

    it('on a hang past the timeout', async () => {
      const healthy = await baseline();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const hang: Routes['report'] = ({ init }) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        });
      const stub = stubFetch({ ...downNtfy(), report: hang });
      const kv = spyKv();
      let settled = false;
      const pending = runScheduled({ at: MORNING, workerEnv: buildEnv({ kv: kv.kv }) }).then(() => {
        settled = true;
      });
      await vi.waitFor(async () => {
        await vi.advanceTimersByTimeAsync(0);
        expect(stub.callsTo(REPORT_URL)).toHaveLength(1);
      });
      await vi.advanceTimersByTimeAsync(REPORT_TIMEOUT_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(settled).toBe(true);
      expect(consoleOutput()).toContain('report push threw AbortError');
      expect(stub.discordPosts().map((post) => post.content)).toEqual(healthy.posts);
      expect(kv.put.mock.calls.length).toBe(healthy.puts);
      expect(await readStoredState()).toEqual(healthy.state);
      expect(runLine()).toContain('report=failed');
    });
  });

  it('never logs the report URL or the token', async () => {
    const reject: Routes['report'] = () => {
      throw new TypeError(`network down ${REPORT_URL} ${REPORT_TOKEN}`);
    };
    await run({ routes: { ...healthyRoutes(MORNING), report: reject } });
    await run({ routes: { ...healthyRoutes(MORNING), report: () => new Response('boom', { status: 502 }) } });
    await run({ routes: healthyRoutes(MORNING) });
    await run({ routes: healthyRoutes(MORNING), envOverrides: { WATCHDOG_REPORT_TOKEN: undefined } });
    const logged = consoleOutput();
    expect(logged).toContain('report push threw');
    expect(logged).toContain('report push failed http=502');
    expect(logged).toContain('report push skipped');
    expect(logged).not.toContain(REPORT_URL);
    expect(logged).not.toContain('/v1/watchdog/report');
    expect(logged).not.toContain(REPORT_TOKEN);
  });
});
