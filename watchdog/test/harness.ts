import { createScheduledController, env } from 'cloudflare:test';
import { vi } from 'vitest';
import worker from '../src/index';
import { REPORT_URL, TARGETS_URL } from '../src/targets';
import type { Env, ExternalProbeSpec } from '../src/types';

export { REPORT_URL, TARGETS_URL };
export const REPORT_TOKEN = 'fake-report-token-0123456789abcdef0123456789abcdef';

export const WEBHOOK_URL = 'https://discord.test/api/webhooks/123456/webhook-token-abc';
export const ACCESS_ID = 'access-id-123';
export const ACCESS_SECRET = 'access-secret-456';

/** The dedicated probe Access token pair; tests set it through `buildEnv` overrides (never defaulted). */
export const PROBE_ACCESS_ID = 'probe-access-id-321';
export const PROBE_ACCESS_SECRET = 'probe-access-secret-654';

export const DELIVERY_URL = 'https://notifs-delivery.4irl.app/readyz';
export const PROVISIONING_URL = 'https://notifs-delivery.4irl.app/healthz/provisioning';
export const NTFY_URL = 'https://notifs.4irl.app/v1/health';
export const URLS4IRL_URL = 'https://urls.4irl.app/health/deep';
export const HEALTH_TOKEN = 'fake-health-token-789';

export const MINUTE = 60_000;
/** A UTC instant well before the 16:00 daily-summary hour. */
export const MORNING = Date.UTC(2026, 9, 19, 10, 0, 0);

export interface FetchCall {
  url: string;
  init: RequestInit;
}

export type Route = (call: FetchCall) => Response | Promise<Response>;

export interface Routes {
  delivery: Route;
  provisioning: Route;
  ntfy: Route;
  urls4irl: Route;
  discord: Route;
  report: Route;
  /** The external probe list (`GET /v1/watchdog/targets`). */
  targets: Route;
  /** Exact-URL routes for external probe targets; a route may throw to simulate a network error. */
  external?: Record<string, Route>;
}

/** A valid external probe spec; override any field. */
export function externalTarget(overrides: Partial<ExternalProbeSpec> = {}): ExternalProbeSpec {
  return {
    id: 'probe-1',
    label: 'urls4irl/site',
    displayLabel: null,
    url: 'https://api.example.com/health',
    expected_statuses: [200],
    body_match: null,
    timeout_seconds: 5,
    ...overrides,
  };
}

export function healthyDelivery(now: number): Route {
  return () =>
    Response.json({
      status: 'ok',
      heartbeat_checker: { last_tick_at: new Date(now - 10_000).toISOString(), stale: false },
    });
}

/** A valid `available:true` held block with one waiting message group; override any field. */
export function heldBlock(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    available: true,
    total: 3,
    messages: { count: 3, oldest_held_at: '2026-10-19T09:00:00Z', oldest_age_seconds: 3600 },
    unassigned_alerts: { count: 0 },
    apps: [{ app_id: 'urls4irl', count: 3 }],
    ...overrides,
  };
}

/** `healthyDelivery(now)` plus a `held` key (any value, so malformed blocks can be tested). */
export function heldDelivery({
  now,
  held,
  status = 200,
  bodyStatus = 'ok',
}: {
  now: number;
  held: unknown;
  status?: number;
  bodyStatus?: string;
}): Route {
  return () =>
    Response.json(
      {
        status: bodyStatus,
        heartbeat_checker: { last_tick_at: new Date(now - 10_000).toISOString(), stale: false },
        held,
      },
      { status },
    );
}

/** A valid `available:true` pending_health block with one waiting destination; override any field. */
export function pendingHealthBlock(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    available: true,
    stale: false,
    as_of: '2026-10-19T10:00:00Z',
    destinations: [
      {
        id: 42,
        name: 'minecrafting_backups_ops',
        owner_app_id: 'minecrafting-backups',
        enabled: true,
        waiting_count: 3,
        oldest_waiting_at: '2026-10-19T08:30:00Z',
        oldest_age_seconds: 5400,
      },
    ],
    destinations_more: 0,
    ...overrides,
  };
}

/** `healthyDelivery(now)` plus optional `held` and `pending_health` keys (any value, so malformed blocks can be tested). */
export function pendingHealthDelivery({
  now,
  pendingHealth,
  held,
  status = 200,
  bodyStatus = 'ok',
}: {
  now: number;
  pendingHealth: unknown;
  held?: unknown;
  status?: number;
  bodyStatus?: string;
}): Route {
  return () =>
    Response.json(
      {
        status: bodyStatus,
        heartbeat_checker: { last_tick_at: new Date(now - 10_000).toISOString(), stale: false },
        ...(held === undefined ? {} : { held }),
        pending_health: pendingHealth,
      },
      { status },
    );
}

export function healthyRoutes(now: number): Routes {
  return {
    delivery: healthyDelivery(now),
    provisioning: () => Response.json({ status: 'ok' }),
    ntfy: () => Response.json({ healthy: true }),
    urls4irl: () =>
      Response.json({
        status: 'Success',
        components: { postgres: 'up', session_redis: 'up', metrics_redis: 'up' },
      }),
    discord: () => new Response(null, { status: 204 }),
    report: () => Response.json({ stored: true }),
    targets: () => Response.json({ targets: [] }),
  };
}

export interface FetchStub {
  calls: FetchCall[];
  /** Parsed JSON bodies of every request that went to the Discord webhook. */
  discordPosts: () => Array<{ content: string; allowed_mentions: { parse: string[] } }>;
  callsTo: (url: string) => FetchCall[];
  /** Parsed JSON bodies of every request that went to the report URL. */
  reportPosts: () => Array<{ run_at: string; targets: Array<Record<string, unknown>> }>;
}

/** Replaces the global fetch with a router over the four outbound hosts the Worker may call. */
export function stubFetch(routes: Routes): FetchStub {
  const calls: FetchCall[] = [];
  const routeFor = (url: string): Route => {
    if (url === DELIVERY_URL) return routes.delivery;
    if (url === PROVISIONING_URL) return routes.provisioning;
    if (url === NTFY_URL) return routes.ntfy;
    if (url === URLS4IRL_URL) return routes.urls4irl;
    if (url === WEBHOOK_URL) return routes.discord;
    if (url === REPORT_URL) return routes.report;
    if (url === TARGETS_URL) return routes.targets;
    const externalRoute = routes.external?.[url];
    if (externalRoute !== undefined) return externalRoute;
    throw new Error(`unexpected outbound fetch to ${url}`);
  };
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const call = { url: String(input), init };
    calls.push(call);
    return routeFor(call.url)(call);
  });
  return {
    calls,
    callsTo: (url) => calls.filter((call) => call.url === url),
    reportPosts: () =>
      calls.filter((call) => call.url === REPORT_URL).map((call) => JSON.parse(String(call.init.body))),
    discordPosts: () =>
      calls
        .filter((call) => call.url === WEBHOOK_URL)
        .map((call) => JSON.parse(String(call.init.body))),
  };
}

export interface KvSpy {
  kv: KVNamespace;
  get: ReturnType<typeof vi.fn>;
  put: ReturnType<typeof vi.fn>;
}

/** Wraps the real miniflare KV binding so tests can count reads/writes and force failures. */
export function spyKv({ getThrows = false, putThrows = false } = {}): KvSpy {
  const real = env.WATCHDOG_STATE;
  const get = vi.fn(async (key: string) => {
    if (getThrows) throw new Error('kv read unavailable');
    return real.get(key);
  });
  const put = vi.fn(async (key: string, value: string) => {
    if (putThrows) throw new Error('kv write unavailable');
    return real.put(key, value);
  });
  return { kv: { get, put } as unknown as KVNamespace, get, put };
}

export function buildEnv({ kv, ...overrides }: { kv: KVNamespace } & Partial<Env>): Env {
  return {
    WATCHDOG_STATE: kv,
    DISCORD_WEBHOOK_URL: WEBHOOK_URL,
    CF_ACCESS_CLIENT_ID: ACCESS_ID,
    CF_ACCESS_CLIENT_SECRET: ACCESS_SECRET,
    HEALTH_TOKEN_URLS4IRL: HEALTH_TOKEN,
    WATCHDOG_REPORT_TOKEN: REPORT_TOKEN,
    // Real timers would make every failing probe wait the production retry delay.
    PROBE_RETRY_DELAY_MS: '0',
    ...overrides,
  };
}

/** Invokes the real exported `scheduled` handler once, at the given scheduled time. */
export async function runScheduled({
  at,
  workerEnv,
}: {
  at: number;
  workerEnv: Env;
}): Promise<void> {
  const controller = createScheduledController({ scheduledTime: at, cron: '*/5 * * * *' });
  await worker.scheduled(controller, workerEnv);
}

export async function readStoredState(): Promise<{
  targets: Record<string, { status: string; since: string; detail: string | null }>;
  last_summary_date: string | null;
  held?: { alert_since: string; last_reminder_date: string; zero_seen_at: string | null };
  pending_health?: Record<string, { alert_since: string; name: string }>;
  list_outage?: { since: string; alerted: boolean; not_checked: string[] };
} | null> {
  const raw = await env.WATCHDOG_STATE.get('state');
  return raw === null ? null : JSON.parse(raw);
}
