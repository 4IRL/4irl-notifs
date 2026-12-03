import { useCallback, useEffect, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';

import { DEFAULT_DELIVERIES_LIMIT } from '../api/deliveryClient';
import type { DeliveryApiClient, ReadinessResult } from '../api/deliveryClient';
import {
  deadState,
  downCheckCount,
  pendingIdentityCount,
  stalledState,
  waitingHealthCount,
} from '../needsAttention';
import type { AttentionItem, AttentionState } from '../needsAttention';

/** Matches the repo's other client-side timeout (`RESET_TIMEOUT_MS`) and the 30 s tick. */
export const ATTENTION_SOURCE_TIMEOUT_MS = 30_000;

export interface UnprovisionedInput {
  /** usersLoadFailed || appsError !== null || held unavailable. */
  failed: boolean;
  /** The union is computable now. */
  evaluated: boolean;
  /** heldRefreshing. */
  refreshing: boolean;
  /** unregisteredAppIds.length. */
  count: number;
}

interface UseNeedsAttentionArgs {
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

const UNAVAILABLE: AttentionState = { status: 'unavailable' };
const LOADING: AttentionState = { status: 'loading' };

function readyCount(count: number): AttentionState {
  return { status: 'ready', count, capped: false };
}

function sameState(left: AttentionState | null, right: AttentionState): boolean {
  if (left === null || left.status !== right.status) {
    return false;
  }
  if (left.status === 'ready' && right.status === 'ready') {
    return left.count === right.count && left.capped === right.capped;
  }
  return true;
}

interface FetchedSourceArgs {
  client: DeliveryApiClient | undefined;
  started: boolean;
  enabled: boolean;
  mounted: MutableRefObject<boolean>;
  fetchState: (client: DeliveryApiClient) => Promise<AttentionState>;
}

/**
 * One fetched source: loads once on start (a latch that cleanup never resets,
 * so StrictMode still makes one call), keeps the previous state while a reload
 * is in flight, and turns unavailable after ATTENTION_SOURCE_TIMEOUT_MS. A
 * call token supersedes older calls, including a call that timed out.
 */
function useFetchedSource({ client, started, enabled, mounted, fetchState }: FetchedSourceArgs): {
  state: AttentionState;
  reload: () => Promise<void>;
} {
  const [state, setState] = useState<AttentionState>(LOADING);
  const latch = useRef(false);
  const callToken = useRef(0);
  const inFlight = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fetchRef = useRef(fetchState);

  // Declared first so the start effect below sees the latest fetcher.
  useEffect(() => {
    fetchRef.current = fetchState;
  });

  const clearTimer = useCallback((): void => {
    if (timer.current !== null) {
      clearTimeout(timer.current);
      timer.current = null;
    }
  }, []);

  const armTimer = useCallback((): void => {
    clearTimer();
    timer.current = setTimeout(() => {
      timer.current = null;
      if (!mounted.current || !inFlight.current) {
        return;
      }
      inFlight.current = false;
      callToken.current += 1; // supersede: the late response is dropped
      setState(UNAVAILABLE);
    }, ATTENTION_SOURCE_TIMEOUT_MS);
  }, [clearTimer, mounted]);

  const active = client !== undefined && enabled;

  const load = useCallback((): Promise<void> => {
    if (client === undefined) {
      return Promise.resolve();
    }
    latch.current = true;
    callToken.current += 1;
    const token = callToken.current;
    inFlight.current = true;
    armTimer();
    let request: Promise<AttentionState>;
    try {
      request = fetchRef.current(client);
    } catch (error) {
      request = Promise.reject(error);
    }
    return request
      .catch((): AttentionState => UNAVAILABLE)
      .then((next) => {
        if (token !== callToken.current || !mounted.current) {
          return;
        }
        inFlight.current = false;
        clearTimer();
        setState(next);
      });
  }, [client, armTimer, clearTimer, mounted]);

  // Declared before the start effect: re-arms an in-flight call's timer after a
  // StrictMode simulated unmount/remount; cleanup clears it.
  useEffect(() => {
    if (inFlight.current && timer.current === null) {
      armTimer();
    }
    return () => {
      clearTimer();
    };
  }, [armTimer, clearTimer]);

  useEffect(() => {
    if (!started || !active || latch.current) {
      return;
    }
    void load();
  }, [started, active, load]);

  const reload = useCallback((): Promise<void> => {
    if (!started || !active) {
      return Promise.resolve();
    }
    return load();
  }, [started, active, load]);

  return { state, reload };
}

/** A one-shot timeout that is armed while `needed` and cleared when it flips off or on cleanup. */
function useTimeoutFlag({
  needed,
  mounted,
}: {
  needed: boolean;
  mounted: MutableRefObject<boolean>;
}): boolean {
  const [timedOut, setTimedOut] = useState(false);
  const armed = needed && !timedOut;
  useEffect(() => {
    if (!armed) {
      return undefined;
    }
    const handle = setTimeout(() => {
      if (mounted.current) {
        setTimedOut(true);
      }
    }, ATTENTION_SOURCE_TIMEOUT_MS);
    return () => {
      clearTimeout(handle);
    };
  }, [armed, mounted]);
  return timedOut;
}

export function useNeedsAttention({
  client,
  started,
  heartbeatsSectionEnabled,
  appIdentitiesEnabled,
  deliveryLogEnabled,
  appsSectionEnabled,
  destinationsEnabled,
  readinessResult,
  unprovisioned,
}: UseNeedsAttentionArgs): { items: AttentionItem[]; reload: () => Promise<void> } {
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const down = useFetchedSource({
    client,
    started,
    enabled: heartbeatsSectionEnabled,
    mounted,
    fetchState: async (apiClient) =>
      readyCount(downCheckCount({ checks: await apiClient.listHeartbeats(), now: Date.now() })),
  });
  const pending = useFetchedSource({
    client,
    started,
    enabled: appIdentitiesEnabled,
    mounted,
    fetchState: async (apiClient) =>
      readyCount(pendingIdentityCount(await apiClient.listIdentityRequests())),
  });
  const waitingUrl = useFetchedSource({
    client,
    started,
    enabled: destinationsEnabled,
    mounted,
    fetchState: async (apiClient) =>
      readyCount(waitingHealthCount(await apiClient.listDestinations())),
  });
  const dead = useFetchedSource({
    client,
    started,
    enabled: deliveryLogEnabled,
    mounted,
    fetchState: async (apiClient) =>
      deadState(
        (await apiClient.listDeliveries({ state: 'dead', limit: DEFAULT_DELIVERIES_LIMIT }))
          .deliveries,
      ),
  });

  // Stalled: keep the last settled value (derived during render, no effect setState).
  const [lastStalled, setLastStalled] = useState<AttentionState | null>(null);
  if (readinessResult !== null) {
    const next = stalledState(readinessResult);
    if (!sameState(lastStalled, next)) {
      setLastStalled(next);
    }
  }
  const stalledTimedOut = useTimeoutFlag({
    needed: started && heartbeatsSectionEnabled && lastStalled === null,
    mounted,
  });

  // Unprovisioned: latch the last evaluated count.
  const [lastCount, setLastCount] = useState<number | null>(null);
  const evaluatedNow = unprovisioned.evaluated && !unprovisioned.failed;
  // The first evaluation latches even while refreshing (so the timer stops); later
  // refreshes keep the last evaluated count.
  const mayLatch = !unprovisioned.refreshing || lastCount === null;
  if (evaluatedNow && mayLatch && lastCount !== unprovisioned.count) {
    setLastCount(unprovisioned.count);
  }
  const unprovisionedTimedOut = useTimeoutFlag({
    needed: started && appsSectionEnabled && lastCount === null,
    mounted,
  });

  const items: AttentionItem[] = [];
  if (heartbeatsSectionEnabled) {
    items.push({ key: 'down', state: down.state });
    items.push({
      key: 'stalled',
      state: lastStalled ?? (stalledTimedOut ? UNAVAILABLE : LOADING),
    });
  }
  if (appIdentitiesEnabled) {
    items.push({ key: 'pending', state: pending.state });
  }
  if (appsSectionEnabled) {
    let state: AttentionState;
    if (unprovisioned.failed) {
      state = UNAVAILABLE;
    } else if (evaluatedNow && !unprovisioned.refreshing) {
      state = readyCount(unprovisioned.count);
    } else if (lastCount !== null) {
      state = readyCount(lastCount);
    } else if (evaluatedNow) {
      state = readyCount(unprovisioned.count);
    } else {
      state = unprovisionedTimedOut ? UNAVAILABLE : LOADING;
    }
    items.push({ key: 'unprovisioned', state });
  }
  if (destinationsEnabled) {
    items.push({ key: 'waitingUrl', state: waitingUrl.state });
  }
  if (deliveryLogEnabled) {
    items.push({ key: 'dead', state: dead.state });
  }

  const reloadDown = down.reload;
  const reloadPending = pending.reload;
  const reloadWaitingUrl = waitingUrl.reload;
  const reloadDead = dead.reload;
  const reload = useCallback(async (): Promise<void> => {
    await Promise.all([reloadDown(), reloadPending(), reloadWaitingUrl(), reloadDead()]);
  }, [reloadDown, reloadPending, reloadWaitingUrl, reloadDead]);

  return { items, reload };
}
