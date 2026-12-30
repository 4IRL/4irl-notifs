import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { ReminderPage } from '../api/deliveryClient';
import { usePagedList } from './usePagedList';
import type { PagedListErrorClassifier } from './usePagedList';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  let reject: (reason: unknown) => void = () => undefined;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function pageOf(rows: string[], nextCursor: string | null): ReminderPage<string> {
  return { rows, nextCursor };
}

type LoadMock = ReturnType<typeof vi.fn<(cursor?: string) => Promise<ReminderPage<string>>>>;

function loadMock(): LoadMock {
  return vi.fn<(cursor?: string) => Promise<ReminderPage<string>>>();
}

interface HookProps {
  load: LoadMock;
  resetKey: string;
  scopeKey?: string;
  errorClassifier?: PagedListErrorClassifier;
}

function mount(initialProps: HookProps) {
  return renderHook((props: HookProps) => usePagedList<string>(props), { initialProps });
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
  });
}

/** Mounts with a settled first page `a, b` and cursor `c1`. */
async function mountReady(extra: Partial<HookProps> = {}) {
  const load = loadMock();
  load.mockResolvedValueOnce(pageOf(['a', 'b'], 'c1'));
  const view = mount({ load, resetKey: 'k1', ...extra });
  await flush();
  return { load, view };
}

const BAD_FILTER = new Error('bad filter');
const FILTER_CLASSIFIER: PagedListErrorClassifier = {
  isFilterError: (rejection) => rejection === BAD_FILTER,
};

describe('usePagedList first page and appends', () => {
  it('mount makes exactly one first-page call, status idle then loading, and never reloads', async () => {
    const load = loadMock();
    const first = deferred<ReminderPage<string>>();
    load.mockReturnValueOnce(first.promise);
    const view = mount({ load, resetKey: 'k1' });
    expect(load).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledWith(undefined);
    expect(view.result.current.status).toBe('loading');
    expect(view.result.current.rows).toEqual([]);
    await act(async () => {
      first.resolve(pageOf(['a'], null));
      await first.promise;
    });
    expect(view.result.current.status).toBe('ready');
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('appends pages in order with the cursor', async () => {
    const { load, view } = await mountReady();
    expect(view.result.current.rows).toEqual(['a', 'b']);
    expect(view.result.current.nextCursor).toBe('c1');
    load.mockResolvedValueOnce(pageOf(['c', 'd'], null));
    act(() => view.result.current.loadMore());
    expect(view.result.current.status).toBe('loadingMore');
    await flush();
    expect(load).toHaveBeenLastCalledWith('c1');
    expect(view.result.current.rows).toEqual(['a', 'b', 'c', 'd']);
    expect(view.result.current.nextCursor).toBeNull();
    expect(view.result.current.canLoadMore).toBe(false);
  });

  it('blocks a second loadMore while one is in flight (double-load guard)', async () => {
    const { load, view } = await mountReady();
    const more = deferred<ReminderPage<string>>();
    load.mockReturnValueOnce(more.promise);
    act(() => view.result.current.loadMore());
    act(() => view.result.current.loadMore());
    expect(load).toHaveBeenCalledTimes(2);
    await act(async () => {
      more.resolve(pageOf(['c'], null));
      await more.promise;
    });
    expect(view.result.current.rows).toEqual(['a', 'b', 'c']);
  });

  it('a new load identity with the same resetKey makes no extra call', async () => {
    const { load, view } = await mountReady();
    const other = loadMock();
    view.rerender({ load: other, resetKey: 'k1' });
    await flush();
    expect(other).not.toHaveBeenCalled();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('a resetKey change drops the rows and an in-flight page of the old key', async () => {
    const load = loadMock();
    const oldPage = deferred<ReminderPage<string>>();
    load.mockReturnValueOnce(oldPage.promise);
    const view = mount({ load, resetKey: 'k1' });
    load.mockResolvedValueOnce(pageOf(['new'], null));
    view.rerender({ load, resetKey: 'k2' });
    await flush();
    await act(async () => {
      oldPage.resolve(pageOf(['old'], null));
      await oldPage.promise;
    });
    expect(view.result.current.rows).toEqual(['new']);
    expect(view.result.current.status).toBe('ready');
  });

  it('a resetKey change clears rows, cursor and error before the new page settles', async () => {
    const { load, view } = await mountReady();
    const next = deferred<ReminderPage<string>>();
    load.mockReturnValueOnce(next.promise);
    view.rerender({ load, resetKey: 'k2' });
    expect(view.result.current.rows).toEqual([]);
    expect(view.result.current.nextCursor).toBeNull();
    expect(view.result.current.status).toBe('loading');
    expect(view.result.current.error).toBeNull();
  });
});

describe('usePagedList failures and Retry', () => {
  it('a failed loadMore keeps rows and cursor and retry re-sends that cursor and appends', async () => {
    const { load, view } = await mountReady();
    const failure = new Error('boom');
    load.mockRejectedValueOnce(failure);
    act(() => view.result.current.loadMore());
    await flush();
    expect(view.result.current.status).toBe('error');
    expect(view.result.current.error).toBe(failure);
    expect(view.result.current.failedOp).toBe('loadMore');
    expect(view.result.current.rows).toEqual(['a', 'b']);
    expect(view.result.current.nextCursor).toBe('c1');
    const retried = deferred<ReminderPage<string>>();
    load.mockReturnValueOnce(retried.promise);
    act(() => view.result.current.retry());
    expect(view.result.current.status).toBe('retrying');
    expect(view.result.current.error).toBe(failure);
    expect(view.result.current.failedOp).toBe('loadMore');
    expect(load).toHaveBeenLastCalledWith('c1');
    await act(async () => {
      retried.resolve(pageOf(['c'], null));
      await retried.promise;
    });
    expect(view.result.current.status).toBe('ready');
    expect(view.result.current.error).toBeNull();
    expect(view.result.current.failedOp).toBeNull();
    expect(view.result.current.rows).toEqual(['a', 'b', 'c']);
  });

  it('a failed first load has no rows and retry re-sends no cursor', async () => {
    const load = loadMock();
    load.mockRejectedValueOnce(new Error('boom'));
    const view = mount({ load, resetKey: 'k1' });
    await flush();
    expect(view.result.current.status).toBe('error');
    expect(view.result.current.failedOp).toBe('first');
    expect(view.result.current.rows).toEqual([]);
    expect(view.result.current.canLoadMore).toBe(false);
    load.mockResolvedValueOnce(pageOf(['a'], null));
    act(() => view.result.current.retry());
    await flush();
    expect(load).toHaveBeenLastCalledWith(undefined);
    expect(view.result.current.rows).toEqual(['a']);
    expect(view.result.current.status).toBe('ready');
  });

  it('a list 404 surfaces as an ordinary error', async () => {
    const load = loadMock();
    load.mockRejectedValueOnce(Object.assign(new Error('unknown app'), { status: 404 }));
    const view = mount({ load, resetKey: 'k1' });
    await flush();
    expect(view.result.current.status).toBe('error');
    expect(view.result.current.rows).toEqual([]);
  });

  it('retry sets retrying with error still set and clears it only on settle', async () => {
    const load = loadMock();
    load.mockRejectedValueOnce(new Error('boom'));
    const view = mount({ load, resetKey: 'k1' });
    await flush();
    const again = deferred<ReminderPage<string>>();
    load.mockReturnValueOnce(again.promise);
    act(() => view.result.current.retry());
    expect(view.result.current.status).toBe('retrying');
    expect(view.result.current.error).not.toBeNull();
    await act(async () => {
      again.reject(new Error('still'));
      await again.promise.catch(() => undefined);
    });
    expect(view.result.current.status).toBe('error');
    expect(view.result.current.failedOp).toBe('first');
  });
});

describe('usePagedList reload', () => {
  it('keeps rows and cursor while a reload is in flight and replaces them when it settles', async () => {
    const { load, view } = await mountReady();
    const fresh = deferred<ReminderPage<string>>();
    load.mockReturnValueOnce(fresh.promise);
    act(() => view.result.current.reload());
    expect(view.result.current.status).toBe('loading');
    expect(view.result.current.failedOp).toBe('reload');
    expect(view.result.current.rows).toEqual(['a', 'b']);
    expect(view.result.current.nextCursor).toBe('c1');
    await act(async () => {
      fresh.resolve(pageOf(['x'], null));
      await fresh.promise;
    });
    expect(view.result.current.rows).toEqual(['x']);
    expect(view.result.current.status).toBe('ready');
  });

  it('a failed reload sets error and keeps the stale rows; retry re-runs the reload and replaces them', async () => {
    const { load, view } = await mountReady();
    load.mockRejectedValueOnce(new Error('boom'));
    act(() => view.result.current.reload());
    await flush();
    expect(view.result.current.status).toBe('error');
    expect(view.result.current.failedOp).toBe('reload');
    expect(view.result.current.rows).toEqual(['a', 'b']);
    load.mockResolvedValueOnce(pageOf(['x'], null));
    act(() => view.result.current.retry());
    await flush();
    expect(load).toHaveBeenLastCalledWith(undefined);
    expect(view.result.current.rows).toEqual(['x']);
    expect(view.result.current.failedOp).toBeNull();
  });

  it('drops a late reload response after a resetKey change', async () => {
    const { load, view } = await mountReady();
    const late = deferred<ReminderPage<string>>();
    load.mockReturnValueOnce(late.promise);
    act(() => view.result.current.reload());
    load.mockResolvedValueOnce(pageOf(['new'], null));
    view.rerender({ load, resetKey: 'k2' });
    await flush();
    await act(async () => {
      late.resolve(pageOf(['late'], null));
      await late.promise;
    });
    expect(view.result.current.rows).toEqual(['new']);
  });

  it('a reload after a failed loadMore replaces rows from the first page', async () => {
    const { load, view } = await mountReady();
    load.mockRejectedValueOnce(new Error('boom'));
    act(() => view.result.current.loadMore());
    await flush();
    load.mockResolvedValueOnce(pageOf(['z'], null));
    act(() => view.result.current.reload());
    await flush();
    expect(view.result.current.rows).toEqual(['z']);
    expect(view.result.current.status).toBe('ready');
    expect(view.result.current.error).toBeNull();
  });

  it('a reload while a loadMore is in flight drops that page and clears the guard', async () => {
    const { load, view } = await mountReady();
    const more = deferred<ReminderPage<string>>();
    const fresh = deferred<ReminderPage<string>>();
    load.mockReturnValueOnce(more.promise);
    act(() => view.result.current.loadMore());
    load.mockReturnValueOnce(fresh.promise);
    act(() => view.result.current.reload());
    expect(view.result.current.status).toBe('loading');
    await act(async () => {
      more.resolve(pageOf(['dropped'], null));
      await more.promise;
    });
    expect(view.result.current.rows).toEqual(['a', 'b']);
    await act(async () => {
      fresh.resolve(pageOf(['f1'], 'c9'));
      await fresh.promise;
    });
    expect(view.result.current.status).toBe('ready');
    expect(view.result.current.rows).toEqual(['f1']);
    load.mockResolvedValueOnce(pageOf(['f2'], null));
    act(() => view.result.current.loadMore());
    expect(load).toHaveBeenLastCalledWith('c9');
  });
});

describe('usePagedList inert loadMore', () => {
  it('is a no-op while a reload is in flight and the reload still settles', async () => {
    const { load, view } = await mountReady();
    const fresh = deferred<ReminderPage<string>>();
    load.mockReturnValueOnce(fresh.promise);
    act(() => view.result.current.reload());
    const calls = load.mock.calls.length;
    act(() => view.result.current.loadMore());
    expect(load.mock.calls.length).toBe(calls);
    expect(view.result.current.status).toBe('loading');
    expect(view.result.current.canLoadMore).toBe(false);
    await act(async () => {
      fresh.resolve(pageOf(['x'], null));
      await fresh.promise;
    });
    expect(view.result.current.rows).toEqual(['x']);
    expect(view.result.current.error).toBeNull();
  });

  it('is a no-op while retrying and the retry still settles', async () => {
    const { load, view } = await mountReady();
    load.mockRejectedValueOnce(new Error('boom'));
    act(() => view.result.current.loadMore());
    await flush();
    const retried = deferred<ReminderPage<string>>();
    load.mockReturnValueOnce(retried.promise);
    act(() => view.result.current.retry());
    const calls = load.mock.calls.length;
    act(() => view.result.current.loadMore());
    expect(load.mock.calls.length).toBe(calls);
    expect(view.result.current.status).toBe('retrying');
    await act(async () => {
      retried.resolve(pageOf(['c'], null));
      await retried.promise;
    });
    expect(view.result.current.rows).toEqual(['a', 'b', 'c']);
    expect(view.result.current.error).toBeNull();
  });

  it('is a no-op while loadingMore', async () => {
    const { load, view } = await mountReady();
    load.mockReturnValueOnce(deferred<ReminderPage<string>>().promise);
    act(() => view.result.current.loadMore());
    const calls = load.mock.calls.length;
    act(() => view.result.current.loadMore());
    expect(load.mock.calls.length).toBe(calls);
    expect(view.result.current.status).toBe('loadingMore');
  });

  it('starts a request with the kept cursor from error and clears error on start', async () => {
    const { load, view } = await mountReady();
    load.mockRejectedValueOnce(new Error('boom'));
    act(() => view.result.current.reload());
    await flush();
    expect(view.result.current.status).toBe('error');
    expect(view.result.current.canLoadMore).toBe(true);
    load.mockReturnValueOnce(deferred<ReminderPage<string>>().promise);
    act(() => view.result.current.loadMore());
    expect(load).toHaveBeenLastCalledWith('c1');
    expect(view.result.current.status).toBe('loadingMore');
    expect(view.result.current.error).toBeNull();
  });

  it('canLoadMore is true only in ready and error with a cursor', async () => {
    const { load, view } = await mountReady();
    expect(view.result.current.canLoadMore).toBe(true);
    load.mockReturnValueOnce(deferred<ReminderPage<string>>().promise);
    act(() => view.result.current.loadMore());
    expect(view.result.current.canLoadMore).toBe(false);
  });

  it('failedOp is first, loadMore or reload for the matching failure and is kept through retrying', async () => {
    const { load, view } = await mountReady();
    load.mockRejectedValueOnce(new Error('boom'));
    act(() => view.result.current.loadMore());
    await flush();
    expect(view.result.current.failedOp).toBe('loadMore');
    load.mockRejectedValueOnce(new Error('boom'));
    act(() => view.result.current.reload());
    await flush();
    expect(view.result.current.failedOp).toBe('reload');
    load.mockReturnValueOnce(deferred<ReminderPage<string>>().promise);
    act(() => view.result.current.retry());
    expect(view.result.current.status).toBe('retrying');
    expect(view.result.current.failedOp).toBe('reload');
  });
});

describe('usePagedList filterError', () => {
  it('restores the last settled rows and cursor, has no retry path, and clears on the next request', async () => {
    const { load, view } = await mountReady({ errorClassifier: FILTER_CLASSIFIER });
    load.mockRejectedValueOnce(BAD_FILTER);
    view.rerender({ load, resetKey: 'k2', scopeKey: 'k1', errorClassifier: FILTER_CLASSIFIER });
    await flush();
    expect(view.result.current.status).toBe('filterError');
    expect(view.result.current.error).toBe(BAD_FILTER);
    expect(view.result.current.rows).toEqual(['a', 'b']);
    expect(view.result.current.nextCursor).toBe('c1');
    expect(view.result.current.failedOp).toBeNull();
    expect(view.result.current.canLoadMore).toBe(false);
    const calls = load.mock.calls.length;
    act(() => view.result.current.retry());
    act(() => view.result.current.loadMore());
    expect(load.mock.calls.length).toBe(calls);
    load.mockReturnValueOnce(deferred<ReminderPage<string>>().promise);
    act(() => view.result.current.reload());
    expect(view.result.current.status).toBe('loading');
    expect(view.result.current.error).toBeNull();
  });

  it('with no prior settle gives no rows, no cursor and no snapshot', async () => {
    const load = loadMock();
    load.mockRejectedValueOnce(BAD_FILTER);
    const view = mount({ load, resetKey: 'k1', errorClassifier: FILTER_CLASSIFIER });
    await flush();
    expect(view.result.current.status).toBe('filterError');
    expect(view.result.current.rows).toEqual([]);
    expect(view.result.current.nextCursor).toBeNull();
  });

  it('on a loadMore keeps the rows loaded so far and the cursor', async () => {
    const { load, view } = await mountReady({ errorClassifier: FILTER_CLASSIFIER });
    load.mockResolvedValueOnce(pageOf(['c'], 'c2'));
    act(() => view.result.current.loadMore());
    await flush();
    load.mockRejectedValueOnce(BAD_FILTER);
    act(() => view.result.current.loadMore());
    await flush();
    expect(view.result.current.status).toBe('filterError');
    expect(view.result.current.rows).toEqual(['a', 'b', 'c']);
    expect(view.result.current.nextCursor).toBe('c2');
  });

  it('a scopeKey change discards the snapshot while a resetKey change within one scope keeps it', async () => {
    const { load, view } = await mountReady({ scopeKey: 's1', errorClassifier: FILTER_CLASSIFIER });
    load.mockRejectedValueOnce(BAD_FILTER);
    view.rerender({ load, resetKey: 'k2', scopeKey: 's1', errorClassifier: FILTER_CLASSIFIER });
    await flush();
    expect(view.result.current.rows).toEqual(['a', 'b']);
    load.mockRejectedValueOnce(BAD_FILTER);
    view.rerender({ load, resetKey: 'k3', scopeKey: 's2', errorClassifier: FILTER_CLASSIFIER });
    await flush();
    expect(view.result.current.status).toBe('filterError');
    expect(view.result.current.rows).toEqual([]);
    expect(view.result.current.nextCursor).toBeNull();
  });
});
