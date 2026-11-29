import { useCallback, useEffect, useState } from 'react';

import type { DeliveryApiClient, ReadinessResult } from '../api/deliveryClient';
import { strings } from '../strings';
import { useLatestRequest } from './useLatestRequest';

/** Which parts of the UI read the readiness result; the hook loads only while one does. */
export interface ReadinessConsumers {
  statusCard: boolean;
  heartbeatChecker: boolean;
}

interface UseReadinessParams {
  client: DeliveryApiClient | undefined;
  consumers: ReadinessConsumers;
  /** True once a tab that needs readiness has been opened; nothing loads before that. */
  started: boolean;
}

interface ReadinessState {
  result: ReadinessResult | null;
  loadedAt: number;
}

interface UseReadinessResult {
  /** null before the first settle and while a non-quiet reload is in flight. */
  result: ReadinessResult | null;
  /** When `result` settled; "last run" facts are relative to it, not to render time. */
  loadedAt: number;
  /** A no-op while inactive. A quiet reload keeps `result` until it settles. */
  reload: (options: { quiet: boolean }) => Promise<void>;
}

/**
 * The one shared readiness load. Active only with a client, a consuming tab
 * visited and at least one consumer explicitly true (an unset consumer counts as
 * disabled); it loads when it becomes active. A not-ok outcome becomes an
 * `unreachable` result, replacing the last good one immediately.
 */
export function useReadiness({
  client,
  consumers,
  started,
}: UseReadinessParams): UseReadinessResult {
  const [state, setState] = useState<ReadinessState>(() => ({
    result: null,
    loadedAt: Date.now(),
  }));
  const track = useLatestRequest();
  const anyConsumer = Object.values(consumers).some((enabled) => enabled === true);
  const activeClient = started && anyConsumer ? client : undefined;

  // Promise-chain style (see useDestinations): every effect-driven setState runs in a promise callback.
  const load = useCallback((): Promise<void> => {
    if (activeClient === undefined) {
      return Promise.resolve();
    }
    return track(activeClient.getReadiness()).then((outcome) => {
      if (outcome.stale) {
        return;
      }
      setState({
        result: outcome.ok ? outcome.value : { kind: 'unreachable', message: strings.genericError },
        loadedAt: Date.now(),
      });
    });
  }, [activeClient, track]);

  useEffect(() => {
    void load();
  }, [load]);

  const reload = useCallback(
    ({ quiet }: { quiet: boolean }): Promise<void> => {
      if (activeClient === undefined) {
        return Promise.resolve();
      }
      if (!quiet) {
        setState((previous) => ({ result: null, loadedAt: previous.loadedAt }));
      }
      return load();
    },
    [activeClient, load],
  );

  return { result: state.result, loadedAt: state.loadedAt, reload };
}
