import { act, renderHook } from '@testing-library/react';
import { StrictMode, createElement } from 'react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_DELIVERIES_LIMIT } from '../api/deliveryClient';
import type {
  DeliveryApiClient,
  DeliverySummary,
  DestinationSummary,
  HeartbeatCheck,
  IdentityRequest,
  ReadinessResult,
} from '../api/deliveryClient';
import type { AttentionItem, AttentionKey } from '../needsAttention';
import { ATTENTION_SOURCE_TIMEOUT_MS, useNeedsAttention } from './useNeedsAttention';
import type { UnprovisionedInput } from './useNeedsAttention';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const OK: ReadinessResult = {
  kind: 'ok',
  schemaVersion: 4,
  expectedSchemaVersion: 4,
  heartbeatChecker: { lastTickAt: '2026-10-19T09:00:00Z', stale: false },
  lastMigrationFailure: null,
};
const STALE: ReadinessResult = {
  kind: 'ok',
  schemaVersion: 4,
  expectedSchemaVersion: 4,
  heartbeatChecker: { lastTickAt: '2026-10-19T09:00:00Z', stale: true },
  lastMigrationFailure: null,
};

function pendingRequest(id: string): IdentityRequest {
  return { id, status: 'pending', kind: 'new_app' } as unknown as IdentityRequest;
}

function deliveries(count: number): DeliverySummary[] {
  return Array.from(
    { length: count },
    (_, index) => ({ id: `d${index}` }) as unknown as DeliverySummary,
  );
}

function destination(overrides: Partial<DestinationSummary>): DestinationSummary {
  return { pending: false, kind: 'health', ...overrides } as DestinationSummary;
}

type Mocks = {
  listDestinations: ReturnType<typeof vi.fn>;
  listHeartbeats: ReturnType<typeof vi.fn>;
  listIdentityRequests: ReturnType<typeof vi.fn>;
  listDeliveries: ReturnType<typeof vi.fn>;
};

function buildClient(overrides: Partial<Mocks> = {}): { client: DeliveryApiClient } & Mocks {
  const mocks: Mocks = {
    listDestinations: vi.fn(() =>
      Promise.resolve([
        destination({ pending: true, kind: 'health' }),
        destination({ pending: true, kind: 'health', state: 'disabled' }),
        destination({ pending: true, kind: 'business' }),
        destination({ pending: false, kind: 'health' }),
      ]),
    ),
    listHeartbeats: vi.fn(() => Promise.resolve([] as HeartbeatCheck[])),
    listIdentityRequests: vi.fn(() => Promise.resolve([pendingRequest('a'), pendingRequest('b')])),
    listDeliveries: vi.fn(() =>
      Promise.resolve({ deliveries: deliveries(3), parkedTtlDays: null }),
    ),
    ...overrides,
  };
  return { client: mocks as unknown as DeliveryApiClient, ...mocks };
}

interface HookProps {
  client: DeliveryApiClient | undefined;
  started: boolean;
  heartbeatsSectionEnabled: boolean;
  appIdentitiesEnabled: boolean;
  deliveryLogEnabled: boolean;
  appsSectionEnabled: boolean;
  destinationsEnabled: boolean;
  readinessResult: ReadinessResult | null;
  unprovisioned: UnprovisionedInput;
}

const IDLE_UNPROVISIONED: UnprovisionedInput = {
  failed: false,
  evaluated: false,
  refreshing: false,
  count: 0,
};

function props(overrides: Partial<HookProps> = {}): HookProps {
  return {
    client: undefined,
    started: true,
    heartbeatsSectionEnabled: false,
    appIdentitiesEnabled: false,
    deliveryLogEnabled: false,
    appsSectionEnabled: false,
    destinationsEnabled: false,
    readinessResult: null,
    unprovisioned: IDLE_UNPROVISIONED,
    ...overrides,
  };
}

function render(
  initial: HookProps,
  wrapper?: ({ children }: { children: ReactNode }) => ReactNode,
) {
  return renderHook((hookProps: HookProps) => useNeedsAttention(hookProps), {
    initialProps: initial,
    wrapper,
  });
}

function strict({ children }: { children: ReactNode }) {
  return createElement(StrictMode, null, children);
}

function item(items: AttentionItem[], key: AttentionKey): AttentionItem['state'] | undefined {
  return items.find((entry) => entry.key === key)?.state;
}

function summary(items: AttentionItem[], key: AttentionKey): string {
  const state = item(items, key);
  if (state === undefined) {
    return 'absent';
  }
  return state.status === 'ready' ? `ready:${state.count}:${state.capped}` : state.status;
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

function useFakeClock(): void {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
  });
}

afterEach(() => {
  vi.useRealTimers();
});

const FETCHED = {
  heartbeatsSectionEnabled: true,
  appIdentitiesEnabled: true,
  deliveryLogEnabled: true,
};

describe('useNeedsAttention gating', () => {
  it('makes no call and has no item for a flag that is off', async () => {
    const mocks = buildClient();
    const hook = render(props({ client: mocks.client, appIdentitiesEnabled: true }));
    await flush();
    expect(mocks.listHeartbeats).not.toHaveBeenCalled();
    expect(mocks.listDeliveries).not.toHaveBeenCalled();
    expect(mocks.listIdentityRequests).toHaveBeenCalledTimes(1);
    expect(hook.result.current.items.map((entry) => entry.key)).toEqual(['pending']);
  });

  it('treats an unset flag as off', async () => {
    const mocks = buildClient();
    render(
      props({
        client: mocks.client,
        deliveryLogEnabled: undefined as unknown as boolean,
      }),
    );
    await flush();
    expect(mocks.listDeliveries).not.toHaveBeenCalled();
  });

  it('makes no calls before started, and reload is a no-op when not started', async () => {
    useFakeClock();
    const mocks = buildClient();
    const hook = render(props({ client: mocks.client, started: false, ...FETCHED }));
    await act(async () => {
      await hook.result.current.reload();
    });
    expect(mocks.listHeartbeats).not.toHaveBeenCalled();
    expect(mocks.listIdentityRequests).not.toHaveBeenCalled();
    expect(mocks.listDeliveries).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('makes zero source calls on reload with no client', async () => {
    const mocks = buildClient();
    const hook = render(props({ client: undefined, ...FETCHED }));
    await act(async () => {
      await hook.result.current.reload();
    });
    expect(summary(hook.result.current.items, 'down')).toBe('loading');
    // The no-op reload must not have latched: the real client then loads once per source.
    hook.rerender(props({ client: mocks.client, ...FETCHED }));
    await flush();
    expect(mocks.listHeartbeats).toHaveBeenCalledTimes(1);
    expect(mocks.listIdentityRequests).toHaveBeenCalledTimes(1);
    expect(mocks.listDeliveries).toHaveBeenCalledTimes(1);
  });

  it('makes exactly one call per enabled source, including under StrictMode', async () => {
    const mocks = buildClient();
    render(props({ client: mocks.client, ...FETCHED }), strict);
    await flush();
    expect(mocks.listHeartbeats).toHaveBeenCalledTimes(1);
    expect(mocks.listIdentityRequests).toHaveBeenCalledTimes(1);
    expect(mocks.listDeliveries).toHaveBeenCalledTimes(1);
  });

  it('latches a source whose client is still undefined only once it loads', async () => {
    const mocks = buildClient();
    const hook = render(props({ client: undefined, ...FETCHED }));
    hook.rerender(props({ client: mocks.client, ...FETCHED }));
    await flush();
    expect(mocks.listHeartbeats).toHaveBeenCalledTimes(1);
    hook.rerender(props({ client: mocks.client, ...FETCHED, deliveryLogEnabled: false }));
    hook.rerender(props({ client: mocks.client, ...FETCHED }));
    await flush();
    expect(mocks.listDeliveries).toHaveBeenCalledTimes(1);
  });

  it('asks for dead deliveries with the default limit', async () => {
    const mocks = buildClient();
    render(props({ client: mocks.client, deliveryLogEnabled: true }));
    await flush();
    expect(mocks.listDeliveries.mock.calls[0][0]).toEqual({
      state: 'dead',
      limit: DEFAULT_DELIVERIES_LIMIT,
    });
  });
});

describe('useNeedsAttention waitingUrl source', () => {
  it('counts only pending health rows (disabled+pending counts, business and filled do not)', async () => {
    const mocks = buildClient();
    const hook = render(props({ client: mocks.client, destinationsEnabled: true }));
    expect(summary(hook.result.current.items, 'waitingUrl')).toBe('loading');
    await flush();
    expect(summary(hook.result.current.items, 'waitingUrl')).toBe('ready:2:false');
  });

  it('keeps waitingUrl distinct from the identity-request pending item', async () => {
    const mocks = buildClient();
    const hook = render(
      props({ client: mocks.client, destinationsEnabled: true, appIdentitiesEnabled: true }),
    );
    await flush();
    expect(hook.result.current.items.map((entry) => entry.key)).toEqual(['pending', 'waitingUrl']);
    expect(summary(hook.result.current.items, 'pending')).toBe('ready:2:false');
    expect(summary(hook.result.current.items, 'waitingUrl')).toBe('ready:2:false');
  });

  it('reads zero when no health destination waits', async () => {
    const mocks = buildClient({
      listDestinations: vi.fn(() => Promise.resolve([destination({ pending: false })])),
    });
    const hook = render(props({ client: mocks.client, destinationsEnabled: true }));
    await flush();
    expect(summary(hook.result.current.items, 'waitingUrl')).toBe('ready:0:false');
  });

  it('drops the item after a fill when the Overview reactivation reloads', async () => {
    const listDestinations = vi
      .fn()
      .mockResolvedValueOnce([destination({ pending: true })])
      .mockResolvedValueOnce([destination({ pending: false })]);
    const mocks = buildClient({ listDestinations });
    const hook = render(props({ client: mocks.client, destinationsEnabled: true }));
    await flush();
    expect(summary(hook.result.current.items, 'waitingUrl')).toBe('ready:1:false');
    await act(async () => {
      await hook.result.current.reload();
    });
    expect(mocks.listDestinations).toHaveBeenCalledTimes(2);
    expect(summary(hook.result.current.items, 'waitingUrl')).toBe('ready:0:false');
  });

  it('is unavailable on a failed read, never a false zero', async () => {
    const mocks = buildClient({
      listDestinations: vi.fn(() => Promise.reject(new Error('boom'))),
    });
    const hook = render(props({ client: mocks.client, destinationsEnabled: true }));
    await flush();
    expect(summary(hook.result.current.items, 'waitingUrl')).toBe('unavailable');
  });

  it('turns unavailable after the source timeout', async () => {
    useFakeClock();
    const mocks = buildClient({
      listDestinations: vi.fn(() => new Promise<DestinationSummary[]>(() => {})),
    });
    const hook = render(props({ client: mocks.client, destinationsEnabled: true }));
    await flush();
    expect(summary(hook.result.current.items, 'waitingUrl')).toBe('loading');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ATTENTION_SOURCE_TIMEOUT_MS);
    });
    expect(summary(hook.result.current.items, 'waitingUrl')).toBe('unavailable');
  });

  it('makes no fetch and adds no item when the destinations flag is off', async () => {
    const mocks = buildClient();
    const hook = render(props({ client: mocks.client, appIdentitiesEnabled: true }));
    await flush();
    await act(async () => {
      await hook.result.current.reload();
    });
    expect(mocks.listDestinations).not.toHaveBeenCalled();
    expect(summary(hook.result.current.items, 'waitingUrl')).toBe('absent');
  });
});

describe('useNeedsAttention fetched sources', () => {
  it('loads counts, caps dead at the limit, and leaves one failing source from blanking the others', async () => {
    const mocks = buildClient({
      listHeartbeats: vi.fn(() => Promise.reject(new Error('boom'))),
      listDeliveries: vi.fn(() =>
        Promise.resolve({ deliveries: deliveries(DEFAULT_DELIVERIES_LIMIT), parkedTtlDays: null }),
      ),
    });
    const hook = render(props({ client: mocks.client, ...FETCHED }));
    expect(summary(hook.result.current.items, 'pending')).toBe('loading');
    await flush();
    expect(summary(hook.result.current.items, 'down')).toBe('unavailable');
    expect(summary(hook.result.current.items, 'pending')).toBe('ready:2:false');
    expect(summary(hook.result.current.items, 'dead')).toBe(
      `ready:${DEFAULT_DELIVERIES_LIMIT}:true`,
    );
  });

  it('keeps the previous count while a reload is in flight, then updates', async () => {
    const second = deferred<IdentityRequest[]>();
    const listIdentityRequests = vi
      .fn()
      .mockResolvedValueOnce([pendingRequest('a')])
      .mockReturnValueOnce(second.promise);
    const mocks = buildClient({ listIdentityRequests });
    const hook = render(props({ client: mocks.client, appIdentitiesEnabled: true }));
    await flush();
    expect(summary(hook.result.current.items, 'pending')).toBe('ready:1:false');
    let reloading!: Promise<void>;
    act(() => {
      reloading = hook.result.current.reload();
    });
    expect(summary(hook.result.current.items, 'pending')).toBe('ready:1:false');
    await act(async () => {
      second.resolve([pendingRequest('a'), pendingRequest('b'), pendingRequest('c')]);
      await reloading;
    });
    expect(summary(hook.result.current.items, 'pending')).toBe('ready:3:false');
  });

  it('gives unavailable, not the stale count, when a reload rejects after the first settle', async () => {
    const listIdentityRequests = vi
      .fn()
      .mockResolvedValueOnce([pendingRequest('a')])
      .mockRejectedValueOnce(new Error('boom'));
    const mocks = buildClient({ listIdentityRequests });
    const hook = render(props({ client: mocks.client, appIdentitiesEnabled: true }));
    await flush();
    await act(async () => {
      await hook.result.current.reload();
    });
    expect(summary(hook.result.current.items, 'pending')).toBe('unavailable');
  });

  it('drops an older reload that resolves after a newer one', async () => {
    const older = deferred<IdentityRequest[]>();
    const newer = deferred<IdentityRequest[]>();
    const listIdentityRequests = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockReturnValueOnce(older.promise)
      .mockReturnValueOnce(newer.promise);
    const mocks = buildClient({ listIdentityRequests });
    const hook = render(props({ client: mocks.client, appIdentitiesEnabled: true }));
    await flush();
    let first!: Promise<void>;
    let second!: Promise<void>;
    act(() => {
      first = hook.result.current.reload();
      second = hook.result.current.reload();
    });
    await act(async () => {
      newer.resolve([pendingRequest('n')]);
      await second;
    });
    await act(async () => {
      older.resolve([pendingRequest('x'), pendingRequest('y')]);
      await first;
    });
    expect(summary(hook.result.current.items, 'pending')).toBe('ready:1:false');
  });
});

describe('useNeedsAttention timeouts', () => {
  it('turns a hung source unavailable at the timeout and not before, leaving the others ready', async () => {
    useFakeClock();
    const hung = deferred<IdentityRequest[]>();
    const mocks = buildClient({ listIdentityRequests: vi.fn(() => hung.promise) });
    const hook = render(props({ client: mocks.client, ...FETCHED }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ATTENTION_SOURCE_TIMEOUT_MS - 1);
    });
    expect(summary(hook.result.current.items, 'pending')).toBe('loading');
    expect(summary(hook.result.current.items, 'dead')).toBe('ready:3:false');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(summary(hook.result.current.items, 'pending')).toBe('unavailable');
    expect(summary(hook.result.current.items, 'dead')).toBe('ready:3:false');
  });

  it('does not let a response after the timeout overwrite unavailable', async () => {
    useFakeClock();
    const hung = deferred<IdentityRequest[]>();
    const mocks = buildClient({ listIdentityRequests: vi.fn(() => hung.promise) });
    const hook = render(props({ client: mocks.client, appIdentitiesEnabled: true }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ATTENTION_SOURCE_TIMEOUT_MS);
    });
    await act(async () => {
      hung.resolve([pendingRequest('late')]);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(summary(hook.result.current.items, 'pending')).toBe('unavailable');
  });

  it('times out a hung reload after the first settle, and a later reload recovers', async () => {
    const hung = deferred<IdentityRequest[]>();
    const listIdentityRequests = vi
      .fn()
      .mockResolvedValueOnce([pendingRequest('a')])
      .mockReturnValueOnce(hung.promise)
      .mockResolvedValueOnce([pendingRequest('a'), pendingRequest('b')]);
    const mocks = buildClient({ listIdentityRequests });
    const hook = render(props({ client: mocks.client, appIdentitiesEnabled: true }));
    await flush();
    useFakeClock();
    act(() => {
      void hook.result.current.reload();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ATTENTION_SOURCE_TIMEOUT_MS);
    });
    expect(summary(hook.result.current.items, 'pending')).toBe('unavailable');
    await act(async () => {
      await hook.result.current.reload();
    });
    expect(summary(hook.result.current.items, 'pending')).toBe('ready:2:false');
  });

  it('clears the timer when the source settles', async () => {
    useFakeClock();
    const mocks = buildClient();
    render(props({ client: mocks.client, appIdentitiesEnabled: true }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps one timer per hung source and still times out under StrictMode with one call', async () => {
    useFakeClock();
    const hung = deferred<IdentityRequest[]>();
    const mocks = buildClient({ listIdentityRequests: vi.fn(() => hung.promise) });
    const hook = render(props({ client: mocks.client, appIdentitiesEnabled: true }), strict);
    expect(mocks.listIdentityRequests).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ATTENTION_SOURCE_TIMEOUT_MS);
    });
    expect(summary(hook.result.current.items, 'pending')).toBe('unavailable');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears every timer on real unmount and writes or re-arms nothing afterwards', async () => {
    useFakeClock();
    const hung = deferred<IdentityRequest[]>();
    const mocks = buildClient({ listIdentityRequests: vi.fn(() => hung.promise) });
    const hook = render(props({ client: mocks.client, appIdentitiesEnabled: true }));
    expect(vi.getTimerCount()).toBe(1);
    hook.unmount();
    expect(vi.getTimerCount()).toBe(0);
    await act(async () => {
      hung.resolve([pendingRequest('late')]);
      await vi.advanceTimersByTimeAsync(ATTENTION_SOURCE_TIMEOUT_MS * 2);
    });
    expect(vi.getTimerCount()).toBe(0);
    expect(mocks.listIdentityRequests).toHaveBeenCalledTimes(1);
  });

  it('turns a never-settling stalled item unavailable, and a later result replaces it', async () => {
    useFakeClock();
    const base = props({ heartbeatsSectionEnabled: true });
    const hook = render(base);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ATTENTION_SOURCE_TIMEOUT_MS - 1);
    });
    expect(summary(hook.result.current.items, 'stalled')).toBe('loading');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(summary(hook.result.current.items, 'stalled')).toBe('unavailable');
    hook.rerender({ ...base, readinessResult: STALE });
    expect(summary(hook.result.current.items, 'stalled')).toBe('ready:1:false');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('turns a never-evaluated unprovisioned item unavailable, and a later evaluation replaces it', async () => {
    useFakeClock();
    const base = props({ appsSectionEnabled: true });
    const hook = render(base);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ATTENTION_SOURCE_TIMEOUT_MS - 1);
    });
    expect(summary(hook.result.current.items, 'unprovisioned')).toBe('loading');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(summary(hook.result.current.items, 'unprovisioned')).toBe('unavailable');
    hook.rerender({
      ...base,
      unprovisioned: { failed: false, evaluated: true, refreshing: false, count: 2 },
    });
    expect(summary(hook.result.current.items, 'unprovisioned')).toBe('ready:2:false');
  });

  it('keeps the stalled and unprovisioned timers across a StrictMode remount', async () => {
    useFakeClock();
    const hook = render(
      props({ heartbeatsSectionEnabled: true, appsSectionEnabled: true }),
      strict,
    );
    expect(vi.getTimerCount()).toBe(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ATTENTION_SOURCE_TIMEOUT_MS);
    });
    expect(summary(hook.result.current.items, 'stalled')).toBe('unavailable');
    expect(summary(hook.result.current.items, 'unprovisioned')).toBe('unavailable');
  });
});

describe('useNeedsAttention stalled item', () => {
  it('is loading before settle, keeps its last value while readiness goes null, and maps each kind', () => {
    const base = props({ heartbeatsSectionEnabled: true });
    const hook = render(base);
    expect(summary(hook.result.current.items, 'stalled')).toBe('loading');
    hook.rerender({ ...base, readinessResult: STALE });
    expect(summary(hook.result.current.items, 'stalled')).toBe('ready:1:false');
    hook.rerender({ ...base, readinessResult: null });
    expect(summary(hook.result.current.items, 'stalled')).toBe('ready:1:false');
    hook.rerender({ ...base, readinessResult: OK });
    expect(summary(hook.result.current.items, 'stalled')).toBe('ready:0:false');
    hook.rerender({ ...base, readinessResult: { kind: 'unavailable' } });
    expect(summary(hook.result.current.items, 'stalled')).toBe('unavailable');
    hook.rerender({ ...base, readinessResult: { kind: 'unreachable', message: 'x' } });
    expect(summary(hook.result.current.items, 'stalled')).toBe('unavailable');
  });
});

describe('useNeedsAttention unprovisioned item', () => {
  it('follows the precedence across failed, loading, evaluated, refreshing and re-evaluated', () => {
    const base = props({ appsSectionEnabled: true });
    const hook = render(base);
    const set = (unprovisioned: Partial<UnprovisionedInput>) =>
      hook.rerender({ ...base, unprovisioned: { ...IDLE_UNPROVISIONED, ...unprovisioned } });
    expect(summary(hook.result.current.items, 'unprovisioned')).toBe('loading');
    set({ failed: true, evaluated: true, count: 9 });
    expect(summary(hook.result.current.items, 'unprovisioned')).toBe('unavailable');
    set({ evaluated: true, count: 3 });
    expect(summary(hook.result.current.items, 'unprovisioned')).toBe('ready:3:false');
    set({ evaluated: true, refreshing: true, count: 0 });
    expect(summary(hook.result.current.items, 'unprovisioned')).toBe('ready:3:false');
    set({ evaluated: false, count: 0 });
    expect(summary(hook.result.current.items, 'unprovisioned')).toBe('ready:3:false');
    set({ failed: true, evaluated: true, count: 3 });
    expect(summary(hook.result.current.items, 'unprovisioned')).toBe('unavailable');
    set({ evaluated: true, count: 1 });
    expect(summary(hook.result.current.items, 'unprovisioned')).toBe('ready:1:false');
  });

  it('latches a first evaluation that arrives while refreshing and stops the timer', async () => {
    useFakeClock();
    const base = props({ appsSectionEnabled: true });
    const hook = render(base);
    expect(vi.getTimerCount()).toBe(1);
    hook.rerender({
      ...base,
      unprovisioned: { failed: false, evaluated: true, refreshing: true, count: 4 },
    });
    expect(summary(hook.result.current.items, 'unprovisioned')).toBe('ready:4:false');
    expect(vi.getTimerCount()).toBe(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ATTENTION_SOURCE_TIMEOUT_MS * 2);
    });
    expect(summary(hook.result.current.items, 'unprovisioned')).toBe('ready:4:false');
  });

  it('clears the stalled and unprovisioned timers on their first settle, before the timeout', async () => {
    useFakeClock();
    const base = props({ heartbeatsSectionEnabled: true, appsSectionEnabled: true });
    const hook = render(base);
    expect(vi.getTimerCount()).toBe(2);
    hook.rerender({
      ...base,
      readinessResult: OK,
      unprovisioned: { failed: false, evaluated: true, refreshing: false, count: 0 },
    });
    expect(vi.getTimerCount()).toBe(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ATTENTION_SOURCE_TIMEOUT_MS * 2);
    });
    expect(summary(hook.result.current.items, 'stalled')).toBe('ready:0:false');
    expect(summary(hook.result.current.items, 'unprovisioned')).toBe('ready:0:false');
  });

  it('makes no call of its own', async () => {
    const mocks = buildClient();
    render(props({ client: mocks.client, appsSectionEnabled: true }));
    await flush();
    expect(mocks.listHeartbeats).not.toHaveBeenCalled();
    expect(mocks.listIdentityRequests).not.toHaveBeenCalled();
    expect(mocks.listDeliveries).not.toHaveBeenCalled();
  });
});
