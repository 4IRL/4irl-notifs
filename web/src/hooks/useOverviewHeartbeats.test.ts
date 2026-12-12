import { act, renderHook, waitFor } from '@testing-library/react';
import { createElement, StrictMode } from 'react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../api/client';
import type { DeliveryApiClient, HeartbeatCheck } from '../api/deliveryClient';
import { useOverviewHeartbeats } from './useOverviewHeartbeats';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function buildChecks(...ids: number[]): HeartbeatCheck[] {
  return ids.map((id) => ({ id }) as unknown as HeartbeatCheck);
}

function buildClient(listHeartbeats: ReturnType<typeof vi.fn>): DeliveryApiClient {
  return { listHeartbeats } as unknown as DeliveryApiClient;
}

interface HookProps {
  client: DeliveryApiClient | undefined;
  enabled: boolean;
  started: boolean;
}

function renderOverview(initial: HookProps, options?: { strict?: boolean }) {
  const wrapper = options?.strict
    ? ({ children }: { children: ReactNode }) => createElement(StrictMode, null, children)
    : undefined;
  return renderHook((props: HookProps) => useOverviewHeartbeats(props), {
    initialProps: initial,
    wrapper,
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('useOverviewHeartbeats', () => {
  it.each([
    ['disabled', { enabled: false, started: true, hasClient: true }],
    ['unset', { enabled: undefined as unknown as boolean, started: true, hasClient: true }],
    ['not started', { enabled: true, started: false, hasClient: true }],
    ['no client', { enabled: true, started: true, hasClient: false }],
  ])('makes no call while %s, including reload', async (_name, cfg) => {
    const listHeartbeats = vi.fn().mockResolvedValue(buildChecks(1));
    const { result } = renderOverview({
      client: cfg.hasClient ? buildClient(listHeartbeats) : undefined,
      enabled: cfg.enabled,
      started: cfg.started,
    });

    await act(async () => {
      await result.current.reload();
    });

    expect(listHeartbeats).not.toHaveBeenCalled();
    expect(result.current.checks).toBeNull();
  });

  it('calls exactly once on activation under StrictMode', async () => {
    const listHeartbeats = vi.fn().mockResolvedValue(buildChecks(1));
    const { result } = renderOverview(
      { client: buildClient(listHeartbeats), enabled: true, started: true },
      { strict: true },
    );

    await waitFor(() => expect(result.current.checks).not.toBeNull());
    expect(listHeartbeats).toHaveBeenCalledTimes(1);
  });

  it('keeps the previous checks when a later reload rejects', async () => {
    const first = buildChecks(1);
    const listHeartbeats = vi
      .fn()
      .mockResolvedValueOnce(first)
      .mockRejectedValueOnce(new ApiError({ status: 500, message: 'x' }));
    const { result } = renderOverview({
      client: buildClient(listHeartbeats),
      enabled: true,
      started: true,
    });
    await waitFor(() => expect(result.current.checks).toBe(first));

    await act(async () => {
      await result.current.reload();
    });

    expect(listHeartbeats).toHaveBeenCalledTimes(2);
    expect(result.current.checks).toBe(first);
  });

  it('leaves checks null when the first load rejects, and a later reload sets them', async () => {
    const later = buildChecks(2);
    const firstLoad = deferred<HeartbeatCheck[]>();
    const listHeartbeats = vi
      .fn()
      .mockReturnValueOnce(firstLoad.promise)
      .mockResolvedValueOnce(later);
    const { result } = renderOverview({
      client: buildClient(listHeartbeats),
      enabled: true,
      started: true,
    });
    await waitFor(() => expect(listHeartbeats).toHaveBeenCalledTimes(1));
    await act(async () => {
      firstLoad.reject(new Error('down'));
      // The hook attached its handlers first, so this settles after they ran.
      await firstLoad.promise.catch(() => undefined);
    });
    expect(result.current.checks).toBeNull();

    await act(async () => {
      await result.current.reload();
    });

    expect(result.current.checks).toBe(later);
  });

  it('catches a synchronous throw and keeps checks unchanged', async () => {
    const first = buildChecks(1);
    const listHeartbeats = vi
      .fn()
      .mockResolvedValueOnce(first)
      .mockImplementationOnce(() => {
        throw new TypeError('missing');
      });
    const { result } = renderOverview({
      client: buildClient(listHeartbeats),
      enabled: true,
      started: true,
    });
    await waitFor(() => expect(result.current.checks).toBe(first));

    await act(async () => {
      await expect(result.current.reload()).resolves.toBeUndefined();
    });

    expect(result.current.checks).toBe(first);
  });

  it('resolves reload when listHeartbeats returns a non-promise', async () => {
    const listHeartbeats = vi.fn().mockReturnValue(undefined);
    const { result } = renderOverview({
      client: buildClient(listHeartbeats),
      enabled: true,
      started: true,
    });

    await act(async () => {
      await expect(result.current.reload()).resolves.toBeUndefined();
    });

    expect(result.current.checks).toBeNull();
  });

  it('does not let a slow first response overwrite a newer one', async () => {
    const slow = deferred<HeartbeatCheck[]>();
    const newer = buildChecks(9);
    const listHeartbeats = vi.fn().mockReturnValueOnce(slow.promise).mockResolvedValueOnce(newer);
    const { result } = renderOverview({
      client: buildClient(listHeartbeats),
      enabled: true,
      started: true,
    });

    await act(async () => {
      await result.current.reload();
    });
    expect(result.current.checks).toBe(newer);

    await act(async () => {
      slow.resolve(buildChecks(1));
      await slow.promise;
    });

    expect(result.current.checks).toBe(newer);
  });

  it('replaces checks on a successful reload', async () => {
    const first = buildChecks(1);
    const second = buildChecks(1, 2);
    const listHeartbeats = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    const { result } = renderOverview({
      client: buildClient(listHeartbeats),
      enabled: true,
      started: true,
    });
    await waitFor(() => expect(result.current.checks).toBe(first));

    await act(async () => {
      await result.current.reload();
    });

    expect(result.current.checks).toBe(second);
  });

  it('returns null once deactivated, makes no reload call, and reloads on reactivation', async () => {
    const first = buildChecks(1);
    const fresh = buildChecks(1, 2);
    const listHeartbeats = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(fresh);
    const client = buildClient(listHeartbeats);
    const { result, rerender } = renderOverview({ client, enabled: true, started: true });
    await waitFor(() => expect(result.current.checks).toBe(first));

    rerender({ client, enabled: false, started: true });
    expect(result.current.checks).toBeNull();
    await act(async () => {
      await result.current.reload();
    });
    expect(listHeartbeats).toHaveBeenCalledTimes(1);

    rerender({ client, enabled: true, started: true });
    expect(result.current.checks).toBeNull();
    await waitFor(() => expect(result.current.checks).toBe(fresh));
    expect(listHeartbeats).toHaveBeenCalledTimes(2);
  });

  it('loads exactly once when started flips false to true from a fresh mount', async () => {
    const list = buildChecks(3);
    const listHeartbeats = vi.fn().mockResolvedValue(list);
    const client = buildClient(listHeartbeats);
    const { result, rerender } = renderOverview({ client, enabled: true, started: false });
    expect(listHeartbeats).not.toHaveBeenCalled();

    rerender({ client, enabled: true, started: true });

    await waitFor(() => expect(result.current.checks).toBe(list));
    expect(listHeartbeats).toHaveBeenCalledTimes(1);
  });

  it('updates nothing when a response settles after unmount', async () => {
    const pending = deferred<HeartbeatCheck[]>();
    const listHeartbeats = vi.fn().mockReturnValue(pending.promise);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const client = buildClient(listHeartbeats);
    let renders = 0;
    const { unmount } = renderHook(
      () => {
        renders += 1;
        return useOverviewHeartbeats({
          client,
          enabled: true,
          started: true,
        });
      },
      {
        wrapper: ({ children }: { children: ReactNode }) =>
          createElement(StrictMode, null, children),
      },
    );
    expect(listHeartbeats).toHaveBeenCalledTimes(1);
    const rendersBeforeUnmount = renders;

    unmount();
    await act(async () => {
      pending.resolve(buildChecks(1));
      await pending.promise;
    });

    expect(errorSpy).not.toHaveBeenCalled();
    expect(renders).toBe(rendersBeforeUnmount);
  });
});
