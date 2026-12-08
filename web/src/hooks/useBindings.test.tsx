import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { ApiError } from '../api/client';
import type { DeliveryApiClient, IdentityBinding } from '../api/deliveryClient';
import { strings } from '../strings';
import { useBindings } from './useBindings';

function binding(appId: string): IdentityBinding {
  return { appId } as IdentityBinding;
}

const clients = new WeakMap<object, DeliveryApiClient>();

/** One stable client per list function: the hook keys its reload on the client identity. */
function clientWith(listIdentityBindings: DeliveryApiClient['listIdentityBindings']) {
  const existing = clients.get(listIdentityBindings);
  if (existing !== undefined) {
    return existing;
  }
  const created = { listIdentityBindings } as DeliveryApiClient;
  clients.set(listIdentityBindings, created);
  return created;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe('useBindings', () => {
  it('loads once on mount and settles loading', async () => {
    const list = vi.fn().mockResolvedValue([binding('a')]);
    const { result } = renderHook(() => useBindings({ client: clientWith(list), enabled: true }));
    expect(result.current.loading).toBe(true);
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.bindings.map((entry) => entry.appId)).toEqual(['a']);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('does nothing when disabled', () => {
    const list = vi.fn();
    const { result } = renderHook(() => useBindings({ client: clientWith(list), enabled: false }));
    expect(result.current.loading).toBe(false);
    expect(list).not.toHaveBeenCalled();
  });

  it('clears the bindings and sets the error on an initial failure', async () => {
    const list = vi.fn().mockRejectedValue(new ApiError({ message: 'down', status: 503 }));
    const { result } = renderHook(() => useBindings({ client: clientWith(list), enabled: true }));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBe('down');
    expect(result.current.bindings).toEqual([]);
  });

  it('uses the fallback text for a non-API failure', async () => {
    const list = vi.fn().mockRejectedValue(new Error('boom'));
    const { result } = renderHook(() => useBindings({ client: clientWith(list), enabled: true }));
    await waitFor(() => expect(result.current.error).toBe(strings.identitiesLoadFailedFallback));
  });

  it('keeps the last good bindings and sets no error when a quiet reload fails after a load', async () => {
    const list = vi
      .fn()
      .mockResolvedValueOnce([binding('a')])
      .mockRejectedValue(new ApiError({ message: 'down', status: 503 }));
    const { result } = renderHook(() => useBindings({ client: clientWith(list), enabled: true }));
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      await result.current.reload({ quiet: true });
    });

    expect(result.current.error).toBeNull();
    expect(result.current.bindings.map((entry) => entry.appId)).toEqual(['a']);
  });

  it('clears the bindings and sets the error when a non-quiet reload fails', async () => {
    const list = vi
      .fn()
      .mockResolvedValueOnce([binding('a')])
      .mockRejectedValue(new ApiError({ message: 'down', status: 503 }));
    const { result } = renderHook(() => useBindings({ client: clientWith(list), enabled: true }));
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      await result.current.reload({ quiet: false });
    });

    expect(result.current.error).toBe('down');
    expect(result.current.bindings).toEqual([]);
  });

  it('drops a late response from an older request', async () => {
    const first = deferred<IdentityBinding[]>();
    const second = deferred<IdentityBinding[]>();
    const list = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const { result } = renderHook(() => useBindings({ client: clientWith(list), enabled: true }));

    let reloading!: Promise<void>;
    act(() => {
      reloading = result.current.reload({ quiet: true });
    });
    await act(async () => {
      second.resolve([binding('new')]);
      await reloading;
    });
    await act(async () => {
      first.resolve([binding('old')]);
      await first.promise;
    });

    expect(result.current.bindings.map((entry) => entry.appId)).toEqual(['new']);
  });

  it('applies two quick setter writes through the ref-backed getter without losing one', async () => {
    const list = vi.fn().mockResolvedValue([]);
    const { result } = renderHook(() => useBindings({ client: clientWith(list), enabled: true }));
    await waitFor(() => expect(result.current.loading).toBe(false));

    act(() => {
      result.current.setBindings([...result.current.getBindings(), binding('a')]);
      result.current.setBindings([...result.current.getBindings(), binding('b')]);
    });

    expect(result.current.bindings.map((entry) => entry.appId)).toEqual(['a', 'b']);
    expect(result.current.getBindings().map((entry) => entry.appId)).toEqual(['a', 'b']);
  });
});
