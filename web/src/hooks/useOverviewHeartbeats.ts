import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { DeliveryApiClient, HeartbeatCheck } from '../api/deliveryClient';
import { useLatestRequest } from './useLatestRequest';

interface UseOverviewHeartbeatsParams {
  client: DeliveryApiClient | undefined;
  /** Only an explicit true loads (the heartbeats feature gate). */
  enabled: boolean;
  /** True once the Overview tab has been opened; nothing loads before that. */
  started: boolean;
}

interface UseOverviewHeartbeatsResult {
  /** null until a first success, and always null while inactive. */
  checks: readonly HeartbeatCheck[] | null;
  /** Always resolves; a no-op while inactive. A failure keeps the last good list. */
  reload: () => Promise<void>;
}

/**
 * The heartbeat check list for the Overview watchdog card's names. Keeps the
 * last good list when a reload fails, and never throws.
 */
export function useOverviewHeartbeats({
  client,
  enabled,
  started,
}: UseOverviewHeartbeatsParams): UseOverviewHeartbeatsResult {
  const [loaded, setLoaded] = useState<{
    checks: readonly HeartbeatCheck[];
    source: object;
  } | null>(null);
  const track = useLatestRequest();
  const mounted = useRef(false);
  const activeClient = started && enabled === true ? client : undefined;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // A fresh token per activation (activeClient going undefined and back recomputes it).
  const activation = useMemo(() => ({}), [activeClient]); // eslint-disable-line react-hooks/exhaustive-deps

  const load = useCallback((): Promise<void> => {
    if (activeClient === undefined) {
      return Promise.resolve();
    }
    let request: Promise<HeartbeatCheck[]>;
    try {
      request = Promise.resolve(activeClient.listHeartbeats());
    } catch {
      // A synchronous throw (e.g. a partial client) leaves the last good list.
      return Promise.resolve();
    }
    return track(request).then((outcome) => {
      if (outcome.stale || !outcome.ok || !mounted.current || !Array.isArray(outcome.value)) {
        return;
      }
      setLoaded({ checks: outcome.value, source: activation });
    });
  }, [activeClient, activation, track]);

  useEffect(() => {
    void load();
  }, [load]);

  // `source` ties a list to the activation that loaded it, so a list from before
  // a deactivate/reactivate cycle is never shown while the fresh load is pending.
  return {
    checks:
      loaded !== null && activeClient !== undefined && loaded.source === activation
        ? loaded.checks
        : null,
    reload: load,
  };
}
