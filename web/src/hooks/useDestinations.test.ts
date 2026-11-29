import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { ApiError } from '../api/client';
import type { DeliveryApiClient, DestinationSummary } from '../api/deliveryClient';
import { strings } from '../strings';
import { useDestinations } from './useDestinations';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function buildDestination(name: string): DestinationSummary {
  return { name } as unknown as DestinationSummary;
}

function buildClient(listDestinations: () => Promise<DestinationSummary[]>): {
  client: DeliveryApiClient;
  listDestinations: ReturnType<typeof vi.fn>;
} {
  const mock = vi.fn(listDestinations);
  return {
    client: { listDestinations: mock } as unknown as DeliveryApiClient,
    listDestinations: mock,
  };
}

interface HookProps {
  client: DeliveryApiClient | undefined;
  enabled: boolean;
  started: boolean;
  refreshSignal: number;
}

function renderDestinations(initial: HookProps) {
  return renderHook((props: HookProps) => useDestinations(props), { initialProps: initial });
}

describe('useDestinations gating', () => {
  it('makes no call when disabled, without a client, or before started', () => {
    const { client, listDestinations } = buildClient(() => Promise.resolve([]));
    const base = { client, enabled: true, started: true, refreshSignal: 0 };
    renderDestinations({ ...base, enabled: false });
    renderDestinations({ ...base, client: undefined });
    const pending = renderDestinations({ ...base, started: false });
    expect(listDestinations).not.toHaveBeenCalled();
    expect(pending.result.current.state).toEqual({ status: 'loading', destinations: [] });
  });

  it('loads once on start and once more per signal change', async () => {
    const { client, listDestinations } = buildClient(() =>
      Promise.resolve([buildDestination('alpha')]),
    );
    const hook = renderDestinations({ client, enabled: true, started: false, refreshSignal: 0 });
    hook.rerender({ client, enabled: true, started: false, refreshSignal: 1 });
    expect(listDestinations).not.toHaveBeenCalled();

    hook.rerender({ client, enabled: true, started: true, refreshSignal: 1 });
    await waitFor(() => expect(hook.result.current.state.status).toBe('ready'));
    expect(listDestinations).toHaveBeenCalledTimes(1);
    expect(hook.result.current.state.destinations).toEqual([buildDestination('alpha')]);

    hook.rerender({ client, enabled: true, started: true, refreshSignal: 2 });
    await waitFor(() => expect(listDestinations).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(hook.result.current.state.status).toBe('ready'));
    expect(listDestinations).toHaveBeenCalledTimes(2);
  });

  it('makes exactly one call when started flips false to true after mount', async () => {
    const { client, listDestinations } = buildClient(() => Promise.resolve([]));
    const hook = renderDestinations({ client, enabled: true, started: false, refreshSignal: 0 });
    expect(listDestinations).not.toHaveBeenCalled();
    hook.rerender({ client, enabled: true, started: true, refreshSignal: 0 });
    await waitFor(() => expect(hook.result.current.state.status).toBe('ready'));
    expect(listDestinations).toHaveBeenCalledTimes(1);
  });

  it('resolves reload false without a call while inactive', async () => {
    const { client, listDestinations } = buildClient(() => Promise.resolve([]));
    const hook = renderDestinations({ client, enabled: true, started: false, refreshSignal: 0 });
    let result: boolean | undefined;
    await act(async () => {
      result = await hook.result.current.reload();
    });
    expect(result).toBe(false);
    expect(listDestinations).not.toHaveBeenCalled();
  });
});

describe('useDestinations outcomes', () => {
  it('keeps the last list and exposes the error message on a failed reload', async () => {
    let fail = false;
    const { client } = buildClient(() =>
      fail
        ? Promise.reject(new ApiError({ status: 500, message: 'boom' }))
        : Promise.resolve([buildDestination('alpha')]),
    );
    const hook = renderDestinations({ client, enabled: true, started: true, refreshSignal: 0 });
    await waitFor(() => expect(hook.result.current.state.status).toBe('ready'));

    fail = true;
    await act(async () => {
      await hook.result.current.reload();
    });
    expect(hook.result.current.state.status).toBe('error');
    expect(hook.result.current.errorMessage).toBe('boom');
    expect(hook.result.current.state.destinations).toEqual([buildDestination('alpha')]);
  });

  it('passes an ApiError message through to errorMessage on the first load', async () => {
    const { client } = buildClient(() =>
      Promise.reject(new ApiError({ status: 500, message: 'x' })),
    );
    const hook = renderDestinations({ client, enabled: true, started: true, refreshSignal: 0 });
    await waitFor(() => expect(hook.result.current.state.status).toBe('error'));
    expect(hook.result.current.errorMessage).toBe('x');
  });

  it('uses the generic load error for a non-ApiError rejection', async () => {
    const { client } = buildClient(() => Promise.reject(new Error('network')));
    const hook = renderDestinations({ client, enabled: true, started: true, refreshSignal: 0 });
    await waitFor(() => expect(hook.result.current.state.status).toBe('error'));
    expect(hook.result.current.errorMessage).toBe(strings.destinationsLoadError);
  });

  it('resolves a superseded reload false and the newest true', async () => {
    const calls: ReturnType<typeof deferred<DestinationSummary[]>>[] = [];
    const { client } = buildClient(() => {
      const call = deferred<DestinationSummary[]>();
      calls.push(call);
      return call.promise;
    });
    const hook = renderDestinations({ client, enabled: true, started: true, refreshSignal: 0 });
    await waitFor(() => expect(calls).toHaveLength(1));
    const { reload } = hook.result.current;
    let older: Promise<boolean> | undefined;
    let newer: Promise<boolean> | undefined;
    act(() => {
      older = reload();
      newer = reload();
    });
    expect(calls).toHaveLength(3);
    await act(async () => {
      calls[1].resolve([buildDestination('stale')]);
      calls[2].resolve([buildDestination('fresh')]);
      await Promise.all([older, newer]);
    });
    expect(await older).toBe(false);
    expect(await newer).toBe(true);
    expect(hook.result.current.state.destinations).toEqual([buildDestination('fresh')]);
  });

  it('reads the new list through latestDestinations right after an awaited reload', async () => {
    let list = [buildDestination('alpha')];
    const { client } = buildClient(() => Promise.resolve(list));
    const hook = renderDestinations({ client, enabled: true, started: true, refreshSignal: 0 });
    await waitFor(() => expect(hook.result.current.state.status).toBe('ready'));

    list = [buildDestination('beta')];
    const reload = hook.result.current.reload;
    const latest = hook.result.current.latestDestinations;
    let ok = false;
    let seen: DestinationSummary[] = [];
    await act(async () => {
      ok = await reload();
      seen = latest();
    });
    expect(ok).toBe(true);
    expect(seen).toEqual([buildDestination('beta')]);
  });
});
