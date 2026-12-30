import { useCallback, useEffect, useRef, useState } from 'react';

import type { ReminderPage } from '../api/deliveryClient';
import { useLatestRequest } from './useLatestRequest';

/**
 * Where a cursor-paged list stands: `idle` (nothing requested yet), `loading` (first page in
 * flight), `loadingMore` (next page in flight), `ready` (last request succeeded), `error` (last
 * request failed) and `retrying` (Retry in flight). `error` and `retrying` keep any rows already
 * shown; `filterError` means the server rejected the filter and the last settled rows are restored.
 */
export type PagedListStatus =
  'idle' | 'loading' | 'loadingMore' | 'ready' | 'error' | 'retrying' | 'filterError';

/** The kind of request that is in flight, or that failed last. */
export type PagedListOp = 'first' | 'loadMore' | 'reload';

/** Decides whether a rejection is a bad filter (restore the old rows, no Retry). */
export interface PagedListErrorClassifier {
  isFilterError(rejection: unknown): boolean;
}

/** The last successful request, for callers that announce a settle. A new object per settle. */
export interface PagedListSettle {
  op: PagedListOp;
  /** The request was started by `retry()`. */
  retried: boolean;
  /** Rows the settled page carried. */
  added: number;
}

export interface UsePagedListOptions<T> {
  /** Requests one page; `cursor` is absent for the first page. */
  load: (cursor?: string) => Promise<ReminderPage<T>>;
  /** A change drops the rows and in-flight page and fetches the first page again. */
  resetKey: string;
  /** A change discards the filterError snapshot. Defaults to `resetKey`. */
  scopeKey?: string;
  errorClassifier?: PagedListErrorClassifier;
}

export interface PagedList<T> {
  rows: T[];
  nextCursor: string | null;
  status: PagedListStatus;
  error: unknown;
  failedOp: PagedListOp | null;
  /** Set on every successful settle; null until the first one and after a `resetKey` change. */
  lastSettle: PagedListSettle | null;
  /** True only when the Load more button is active (`ready` or `error`, with a cursor). */
  canLoadMore: boolean;
  loadMore: () => void;
  reload: () => void;
  retry: () => void;
}

interface PagedListState<T> {
  rows: T[];
  nextCursor: string | null;
  status: PagedListStatus;
  error: unknown;
  failedOp: PagedListOp | null;
  lastSettle: PagedListSettle | null;
}

interface Snapshot<T> {
  rows: T[];
  nextCursor: string | null;
}

function emptyState<T>(): PagedListState<T> {
  return {
    rows: [],
    nextCursor: null,
    status: 'idle',
    error: null,
    failedOp: null,
    lastSettle: null,
  };
}

function settledState<T>({
  current,
  op,
  retried,
  page,
}: {
  current: PagedListState<T>;
  op: PagedListOp;
  retried: boolean;
  page: ReminderPage<T>;
}): PagedListState<T> {
  return {
    rows: op === 'loadMore' ? [...current.rows, ...page.rows] : page.rows,
    nextCursor: page.nextCursor,
    status: 'ready',
    error: null,
    failedOp: null,
    lastSettle: { op, retried, added: page.rows.length },
  };
}

function failedState<T>({
  current,
  op,
  rejection,
  snapshot,
  isFilterError,
}: {
  current: PagedListState<T>;
  op: PagedListOp;
  rejection: unknown;
  snapshot: Snapshot<T> | null;
  isFilterError: boolean;
}): PagedListState<T> {
  if (isFilterError) {
    return {
      rows: snapshot?.rows ?? [],
      nextCursor: snapshot?.nextCursor ?? null,
      status: 'filterError',
      error: rejection,
      failedOp: null,
      lastSettle: current.lastSettle,
    };
  }
  return { ...current, status: 'error', error: rejection, failedOp: op };
}

/** Fetches a cursor-paged list: first page on mount and on a `resetKey` change, then Load more. */
export function usePagedList<T>({
  load,
  resetKey,
  scopeKey,
  errorClassifier,
}: UsePagedListOptions<T>): PagedList<T> {
  const track = useLatestRequest();
  const [state, setState] = useState<PagedListState<T>>(emptyState<T>);
  // The status is read from this ref (not the render) so a stale render cannot start a request.
  const stateRef = useRef(state);
  const snapshotRef = useRef<Snapshot<T> | null>(null);
  const loadRef = useRef(load);
  const classifierRef = useRef(errorClassifier);
  const scope = scopeKey ?? resetKey;
  const scopeRef = useRef(scope);

  // A changed `load` identity alone never refetches: only the latest one is remembered.
  useEffect(() => {
    loadRef.current = load;
    classifierRef.current = errorClassifier;
  });

  const commit = useCallback((next: PagedListState<T>) => {
    stateRef.current = next;
    setState(next);
  }, []);

  const begin = useCallback(
    ({ op, retrying }: { op: PagedListOp; retrying: boolean }) => {
      const current = stateRef.current;
      const cursor = op === 'loadMore' ? (current.nextCursor ?? undefined) : undefined;
      let status: PagedListStatus = 'loading';
      if (retrying) {
        status = 'retrying';
      } else if (op === 'loadMore') {
        status = 'loadingMore';
      }
      // `error` stays set while retrying so the alert and Retry stay mounted.
      commit({ ...current, status, error: retrying ? current.error : null, failedOp: op });
      void track(loadRef.current(cursor)).then((outcome) => {
        if (outcome.stale) {
          return;
        }
        const latest = stateRef.current;
        if (outcome.ok) {
          const next = settledState({
            current: latest,
            op,
            retried: retrying,
            page: outcome.value,
          });
          snapshotRef.current = { rows: next.rows, nextCursor: next.nextCursor };
          commit(next);
          return;
        }
        commit(
          failedState({
            current: latest,
            op,
            rejection: outcome.error,
            snapshot: snapshotRef.current,
            isFilterError: classifierRef.current?.isFilterError(outcome.error) ?? false,
          }),
        );
      });
    },
    [commit, track],
  );

  useEffect(() => {
    if (scopeRef.current !== scope) {
      scopeRef.current = scope;
      snapshotRef.current = null;
    }
    // eslint-disable-next-line react-hooks/set-state-in-effect -- a new key starts a new list: drop the old rows, then fetch
    commit(emptyState<T>());
    begin({ op: 'first', retrying: false });
  }, [resetKey, scope, begin, commit]);

  const loadMore = useCallback(() => {
    const { status, nextCursor } = stateRef.current;
    if ((status !== 'ready' && status !== 'error') || nextCursor === null) {
      return;
    }
    begin({ op: 'loadMore', retrying: false });
  }, [begin]);

  const reload = useCallback(() => {
    // With nothing shown there is nothing to keep on screen: it is a first-page request.
    const op: PagedListOp = stateRef.current.rows.length === 0 ? 'first' : 'reload';
    begin({ op, retrying: false });
  }, [begin]);

  const retry = useCallback(() => {
    const { status, failedOp } = stateRef.current;
    if (status !== 'error') {
      return;
    }
    begin({ op: failedOp ?? 'first', retrying: true });
  }, [begin]);

  return {
    rows: state.rows,
    nextCursor: state.nextCursor,
    status: state.status,
    error: state.error,
    failedOp: state.failedOp,
    lastSettle: state.lastSettle,
    canLoadMore:
      (state.status === 'ready' || state.status === 'error') && state.nextCursor !== null,
    loadMore,
    reload,
    retry,
  };
}
