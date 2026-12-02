import { useCallback, useEffect, useState } from 'react';

import { ApiError } from '../api/client';
import type { DeliveryApiClient, WatchdogStatus } from '../api/deliveryClient';
import { strings } from '../strings';
import { useLatestRequest } from './useLatestRequest';

export type WatchdogResult =
  | { kind: 'ok'; status: WatchdogStatus }
  | { kind: 'unavailable' }
  | { kind: 'error'; message: string };

interface UseWatchdogStatusParams {
  client: DeliveryApiClient | undefined;
  /** Only an explicit true loads. */
  enabled: boolean;
  /** True once the Overview tab has been opened; nothing loads before that. */
  started: boolean;
}

interface WatchdogState {
  result: WatchdogResult | null;
  loadedAt: number;
}

interface UseWatchdogStatusResult {
  /** null before the first settle and while a non-quiet reload is in flight. */
  result: WatchdogResult | null;
  loadedAt: number;
  /** A no-op while inactive. A quiet reload keeps `result` until it settles. */
  reload: (options: { quiet: boolean }) => Promise<void>;
}

function failureResult(error: unknown): WatchdogResult {
  if (error instanceof ApiError && (error.status === 404 || error.status === 503)) {
    return { kind: 'unavailable' };
  }
  return { kind: 'error', message: strings.genericError };
}

/**
 * The watchdog status load, independent of readiness. A failed load (even a quiet
 * one after an ok result) settles at once to error or unavailable, never keeping
 * the old ok result.
 */
export function useWatchdogStatus({
  client,
  enabled,
  started,
}: UseWatchdogStatusParams): UseWatchdogStatusResult {
  const [state, setState] = useState<WatchdogState>(() => ({
    result: null,
    loadedAt: Date.now(),
  }));
  const track = useLatestRequest();
  const activeClient = started && enabled === true ? client : undefined;

  const load = useCallback((): Promise<void> => {
    if (activeClient === undefined) {
      return Promise.resolve();
    }
    return track(activeClient.getWatchdogStatus()).then((outcome) => {
      if (outcome.stale) {
        return;
      }
      setState({
        result: outcome.ok ? { kind: 'ok', status: outcome.value } : failureResult(outcome.error),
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
