import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { ApiError } from '../api/client';
import type { DeliveryApiClient, WatchdogStatus } from '../api/deliveryClient';
import { strings } from '../strings';
import { useWatchdogStatus } from './useWatchdogStatus';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function buildStatus(runAt: string): WatchdogStatus {
  return {
    reportedAt: runAt,
    runAt,
    stale: false,
    staleAfterSeconds: 900,
    targets: [{ id: 'delivery-api', ok: true, detail: null, httpStatus: 200, durationMs: 10 }],
  };
}

function buildClient(getWatchdogStatus: ReturnType<typeof vi.fn>): DeliveryApiClient {
  const fake = { getWatchdogStatus } as unknown as Pick<DeliveryApiClient, 'getWatchdogStatus'>;
  return fake as DeliveryApiClient;
}

interface HookProps {
  client: DeliveryApiClient | undefined;
  enabled: boolean;
  started: boolean;
}

function renderWatchdog(initial: HookProps) {
  return renderHook((props: HookProps) => useWatchdogStatus(props), { initialProps: initial });
}

describe('useWatchdogStatus', () => {
  it('does not fetch before started, then loads once started', async () => {
    const getWatchdogStatus = vi.fn().mockResolvedValue(buildStatus('2026-11-29T18:35:00Z'));
    const client = buildClient(getWatchdogStatus);
    const { result, rerender } = renderWatchdog({ client, enabled: true, started: false });

    expect(getWatchdogStatus).not.toHaveBeenCalled();
    expect(result.current.result).toBeNull();

    rerender({ client, enabled: true, started: true });

    await waitFor(() => expect(result.current.result?.kind).toBe('ok'));
    expect(getWatchdogStatus).toHaveBeenCalledTimes(1);
  });

  it('does not fetch while disabled', () => {
    const getWatchdogStatus = vi.fn().mockResolvedValue(buildStatus('2026-11-29T18:35:00Z'));
    renderWatchdog({ client: buildClient(getWatchdogStatus), enabled: false, started: true });

    expect(getWatchdogStatus).not.toHaveBeenCalled();
  });

  it.each([404, 503])('maps ApiError %i to unavailable', async (status) => {
    const getWatchdogStatus = vi.fn().mockRejectedValue(new ApiError({ status, message: 'x' }));
    const { result } = renderWatchdog({
      client: buildClient(getWatchdogStatus),
      enabled: true,
      started: true,
    });

    await waitFor(() => expect(result.current.result?.kind).toBe('unavailable'));
  });

  it('maps a 500 to a generic error', async () => {
    const getWatchdogStatus = vi
      .fn()
      .mockRejectedValue(new ApiError({ status: 500, message: 'boom' }));
    const { result } = renderWatchdog({
      client: buildClient(getWatchdogStatus),
      enabled: true,
      started: true,
    });

    await waitFor(() => expect(result.current.result?.kind).toBe('error'));
    expect(result.current.result).toEqual({ kind: 'error', message: strings.genericError });
  });

  it('stays null and ignores reload with an undefined client', async () => {
    const { result } = renderWatchdog({ client: undefined, enabled: true, started: true });

    await act(async () => {
      await result.current.reload({ quiet: false });
    });

    expect(result.current.result).toBeNull();
  });

  it('maps a plain Error rejection to a generic error', async () => {
    const getWatchdogStatus = vi.fn().mockRejectedValue(new Error('network down'));
    const { result } = renderWatchdog({
      client: buildClient(getWatchdogStatus),
      enabled: true,
      started: true,
    });

    await waitFor(() => expect(result.current.result?.kind).toBe('error'));
    expect(result.current.result).toEqual({ kind: 'error', message: strings.genericError });
  });

  it('drops a superseded response', async () => {
    const calls: ReturnType<typeof deferred<WatchdogStatus>>[] = [];
    const getWatchdogStatus = vi.fn().mockImplementation(() => {
      const call = deferred<WatchdogStatus>();
      calls.push(call);
      return call.promise;
    });
    const { result } = renderWatchdog({
      client: buildClient(getWatchdogStatus),
      enabled: true,
      started: true,
    });
    await waitFor(() => expect(calls).toHaveLength(1));

    let secondReload: Promise<void> = Promise.resolve();
    act(() => {
      secondReload = result.current.reload({ quiet: true });
    });
    await waitFor(() => expect(calls).toHaveLength(2));

    await act(async () => {
      calls[1]?.resolve(buildStatus('2026-11-29T19:00:00Z'));
      await secondReload;
    });
    await act(async () => {
      calls[0]?.resolve(buildStatus('2026-11-29T18:00:00Z'));
      for (let hop = 0; hop < 10; hop += 1) {
        await Promise.resolve();
      }
    });

    expect(getWatchdogStatus).toHaveBeenCalledTimes(2);
    const settled = result.current.result;
    expect(settled?.kind === 'ok' ? settled.status.runAt : 'not ok').toBe('2026-11-29T19:00:00Z');
  });

  it('keeps the last result during a quiet reload and nulls it on a non-quiet one', async () => {
    const second = deferred<WatchdogStatus>();
    const third = deferred<WatchdogStatus>();
    const getWatchdogStatus = vi
      .fn()
      .mockResolvedValueOnce(buildStatus('2026-11-29T18:00:00Z'))
      .mockReturnValueOnce(second.promise)
      .mockReturnValueOnce(third.promise);
    const { result } = renderWatchdog({
      client: buildClient(getWatchdogStatus),
      enabled: true,
      started: true,
    });
    await waitFor(() => expect(result.current.result?.kind).toBe('ok'));

    act(() => {
      void result.current.reload({ quiet: true });
    });
    expect(result.current.result?.kind).toBe('ok');

    await act(async () => {
      second.resolve(buildStatus('2026-11-29T18:30:00Z'));
    });
    await waitFor(() => {
      const quiet = result.current.result;
      expect(quiet?.kind === 'ok' ? quiet.status.runAt : 'not ok').toBe('2026-11-29T18:30:00Z');
    });

    act(() => {
      void result.current.reload({ quiet: false });
    });
    expect(result.current.result).toBeNull();

    await act(async () => {
      third.resolve(buildStatus('2026-11-29T19:00:00Z'));
    });
    await waitFor(() => {
      const final = result.current.result;
      expect(final?.kind === 'ok' ? final.status.runAt : 'not ok').toBe('2026-11-29T19:00:00Z');
    });
  });

  it.each([
    [500, 'error'],
    [404, 'unavailable'],
    [503, 'unavailable'],
  ])('a failed quiet reload (%i) after an ok result settles to %s', async (status, kind) => {
    const getWatchdogStatus = vi
      .fn()
      .mockResolvedValueOnce(buildStatus('2026-11-29T18:00:00Z'))
      .mockRejectedValueOnce(new ApiError({ status, message: 'x' }));
    const { result } = renderWatchdog({
      client: buildClient(getWatchdogStatus),
      enabled: true,
      started: true,
    });
    await waitFor(() => expect(result.current.result?.kind).toBe('ok'));

    await act(async () => {
      await result.current.reload({ quiet: true });
    });

    expect(result.current.result?.kind).toBe(kind);
  });
});
