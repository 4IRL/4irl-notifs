import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import golden from '../../delivery-api/internal/httpapi/testdata/readyz_pending_health.golden.json';
import { parseHeldBlock } from '../src/held';
import { parsePendingHealthBlock } from '../src/pending-health';
import { probeTarget } from '../src/probe';
import { TARGETS } from '../src/targets';
import {
  MORNING,
  buildEnv,
  healthyDelivery,
  healthyRoutes,
  heldBlock,
  pendingHealthBlock,
  pendingHealthDelivery,
  spyKv,
  stubFetch,
  type Route,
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

describe('delivery-api probe with pending_health', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const deliveryTarget = TARGETS[0]!;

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
