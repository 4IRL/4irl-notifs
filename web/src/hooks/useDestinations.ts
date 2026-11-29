import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { ApiError } from '../api/client';
import type { DeliveryApiClient, DestinationSummary } from '../api/deliveryClient';
import type { DestinationsLoadState } from '../components/RoutesSection';
import { strings } from '../strings';
import { useLatestRequest } from './useLatestRequest';

interface UseDestinationsParams {
  client: DeliveryApiClient | undefined;
  enabled: boolean;
  /** True once a tab that needs the list has been opened; nothing loads before that. */
  started: boolean;
  /** Bumped by the owner when the list may have changed server-side; a change reloads. */
  refreshSignal: number;
}

interface UseDestinationsResult {
  state: DestinationsLoadState;
  errorMessage: string | null;
  /** Resolves true when this request's outcome was applied, false when superseded or inactive. */
  reload: () => Promise<boolean>;
  /** The newest applied list, readable right after an awaited `reload()` resolves true. */
  latestDestinations: () => DestinationSummary[];
}

/**
 * The one shared load of the destinations list. Active only with a client, the
 * flag on and a consuming tab visited; it loads when it becomes active and on
 * each later `refreshSignal` change. A failed reload keeps the last list.
 */
export function useDestinations({
  client,
  enabled,
  started,
  refreshSignal,
}: UseDestinationsParams): UseDestinationsResult {
  const [destinations, setDestinations] = useState<DestinationSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const destinationsRef = useRef<DestinationSummary[]>([]);
  const track = useLatestRequest();
  const activeClient = enabled && started ? client : undefined;

  const reload = useCallback((): Promise<boolean> => {
    if (activeClient === undefined) {
      return Promise.resolve(false);
    }
    return track(activeClient.listDestinations()).then((outcome) => {
      if (outcome.stale) {
        return false;
      }
      if (outcome.ok) {
        // Updated before resolving so a caller awaiting `reload()` reads the new list.
        destinationsRef.current = outcome.value;
        setDestinations(outcome.value);
        setErrorMessage(null);
      } else {
        setErrorMessage(
          outcome.error instanceof ApiError ? outcome.error.message : strings.destinationsLoadError,
        );
      }
      setLoading(false);
      return true;
    });
  }, [activeClient, track]);

  useEffect(() => {
    void reload();
  }, [reload, refreshSignal]);

  const latestDestinations = useCallback(() => destinationsRef.current, []);

  const state = useMemo<DestinationsLoadState>(() => {
    let status: DestinationsLoadState['status'] = 'ready';
    if (loading) {
      status = 'loading';
    } else if (errorMessage !== null) {
      status = 'error';
    }
    return { status, destinations };
  }, [loading, errorMessage, destinations]);

  return { state, errorMessage, reload, latestDestinations };
}
