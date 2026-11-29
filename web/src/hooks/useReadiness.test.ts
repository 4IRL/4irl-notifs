import { act, render, renderHook, waitFor } from '@testing-library/react';
import { createElement, StrictMode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { DeliveryApiClient, ReadinessResult } from '../api/deliveryClient';
import { strings } from '../strings';
import { useReadiness } from './useReadiness';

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
const UNAVAILABLE: ReadinessResult = { kind: 'unavailable' };

function buildClient(getReadiness: () => Promise<ReadinessResult>): {
  client: DeliveryApiClient;
  getReadiness: ReturnType<typeof vi.fn>;
} {
  const mock = vi.fn(getReadiness);
  return { client: { getReadiness: mock } as unknown as DeliveryApiClient, getReadiness: mock };
}

interface HookProps {
  client: DeliveryApiClient | undefined;
  enabled: boolean;
  started: boolean;
}

function renderReadiness(initial: HookProps) {
  return renderHook((props: HookProps) => useReadiness(props), { initialProps: initial });
}

describe('useReadiness gating', () => {
  it('makes no call with no client, before started, or with every consumer off', async () => {
    const { client, getReadiness } = buildClient(() => Promise.resolve(OK));
    const base = { client, enabled: true, started: true };
    renderReadiness({ ...base, client: undefined });
    renderReadiness({ ...base, started: false });
    const off = renderReadiness({ ...base, enabled: false });
    await act(async () => {
      await off.result.current.reload({ quiet: false });
    });
    expect(getReadiness).not.toHaveBeenCalled();
    expect(off.result.current.result).toBeNull();
  });

  it('treats an unset enabled flag as disabled', () => {
    const { client, getReadiness } = buildClient(() => Promise.resolve(OK));
    renderReadiness({ client, enabled: undefined as unknown as boolean, started: true });
    expect(getReadiness).not.toHaveBeenCalled();
  });

  it('makes a no-op reload while not started', async () => {
    const { client, getReadiness } = buildClient(() => Promise.resolve(OK));
    const hook = renderReadiness({ client, enabled: true, started: false });
    await act(async () => {
      await hook.result.current.reload({ quiet: true });
    });
    expect(getReadiness).not.toHaveBeenCalled();
  });

  it('loads exactly once on start', async () => {
    const { client, getReadiness } = buildClient(() => Promise.resolve(OK));
    const hook = renderReadiness({ client, enabled: true, started: false });
    expect(hook.result.current.result).toBeNull();
    hook.rerender({ client, enabled: true, started: true });
    await waitFor(() => expect(hook.result.current.result).toEqual(OK));
    hook.rerender({ client, enabled: true, started: true });
    expect(getReadiness).toHaveBeenCalledTimes(1);
  });

  it('makes exactly one call once enabled and started', async () => {
    const { client, getReadiness } = buildClient(() => Promise.resolve(OK));
    const hook = renderReadiness({ client, enabled: true, started: true });
    await waitFor(() => expect(hook.result.current.result).toEqual(OK));
    expect(getReadiness).toHaveBeenCalledTimes(1);
  });
});

describe('useReadiness reload', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps the previous result through a quiet reload, then updates result and loadedAt together', async () => {
    const second = deferred<ReadinessResult>();
    const { client, getReadiness } = buildClient(() => Promise.resolve(OK));
    const hook = renderReadiness({ client, enabled: true, started: true });
    await waitFor(() => expect(hook.result.current.result).toEqual(OK));
    const firstLoadedAt = hook.result.current.loadedAt;

    getReadiness.mockReturnValueOnce(second.promise);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(firstLoadedAt + 5000);
    let pending!: Promise<void>;
    act(() => {
      pending = hook.result.current.reload({ quiet: true });
    });
    expect(hook.result.current.result).toEqual(OK);
    expect(hook.result.current.loadedAt).toBe(firstLoadedAt);

    await act(async () => {
      second.resolve(UNAVAILABLE);
      await pending;
    });
    vi.useRealTimers();
    expect(hook.result.current.result).toEqual(UNAVAILABLE);
    expect(hook.result.current.loadedAt).toBe(firstLoadedAt + 5000);
  });

  it('nulls the result on a non-quiet reload until it settles', async () => {
    const second = deferred<ReadinessResult>();
    const { client, getReadiness } = buildClient(() => Promise.resolve(OK));
    const hook = renderReadiness({ client, enabled: true, started: true });
    await waitFor(() => expect(hook.result.current.result).toEqual(OK));

    getReadiness.mockReturnValueOnce(second.promise);
    let pending!: Promise<void>;
    act(() => {
      pending = hook.result.current.reload({ quiet: false });
    });
    expect(hook.result.current.result).toBeNull();

    await act(async () => {
      second.resolve(UNAVAILABLE);
      await pending;
    });
    expect(hook.result.current.result).toEqual(UNAVAILABLE);
    expect(getReadiness).toHaveBeenCalledTimes(2);
  });

  it('replaces a good result with unreachable at once when a quiet reload fails', async () => {
    const { client, getReadiness } = buildClient(() => Promise.resolve(OK));
    const hook = renderReadiness({ client, enabled: true, started: true });
    await waitFor(() => expect(hook.result.current.result).toEqual(OK));
    const firstLoadedAt = hook.result.current.loadedAt;

    getReadiness.mockRejectedValueOnce(new Error('down'));
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(firstLoadedAt + 7000);
    await act(async () => {
      await hook.result.current.reload({ quiet: true });
    });
    vi.useRealTimers();
    expect(hook.result.current.result).toEqual({
      kind: 'unreachable',
      message: strings.genericError,
    });
    expect(hook.result.current.loadedAt).toBe(firstLoadedAt + 7000);
  });

  it('never applies a superseded response', async () => {
    const first = deferred<ReadinessResult>();
    const { client, getReadiness } = buildClient(() => first.promise);
    const hook = renderReadiness({ client, enabled: true, started: true });
    getReadiness.mockResolvedValueOnce(OK);
    await act(async () => {
      await hook.result.current.reload({ quiet: true });
    });
    expect(hook.result.current.result).toEqual(OK);

    await act(async () => {
      first.resolve(UNAVAILABLE);
      await first.promise;
    });
    expect(hook.result.current.result).toEqual(OK);
  });

  it('applies at most one result under StrictMode', async () => {
    const first = deferred<ReadinessResult>();
    const { client, getReadiness } = buildClient(() => Promise.resolve(OK));
    getReadiness.mockReturnValueOnce(first.promise);
    let latest: ReturnType<typeof useReadiness> | undefined;
    function Probe() {
      latest = useReadiness({ client, enabled: true, started: true });
      return null;
    }
    // StrictMode runs the mount effect twice, so the first request is superseded
    // by the second while it is still in flight.
    render(createElement(StrictMode, null, createElement(Probe)));
    await waitFor(() => expect(latest?.result).toEqual(OK));
    await act(async () => {
      first.resolve(UNAVAILABLE);
      await first.promise;
    });
    expect(latest?.result).toEqual(OK);
    expect(getReadiness).toHaveBeenCalledTimes(2);
  });
});
