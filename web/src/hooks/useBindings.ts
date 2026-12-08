import { useCallback, useEffect, useRef, useState } from 'react';

import type { DeliveryApiClient, IdentityBinding } from '../api/deliveryClient';
import { messageOf } from '../components/rowState';
import { strings } from '../strings';
import { useLatestRequest } from './useLatestRequest';

interface UseBindingsParams {
  client: DeliveryApiClient | undefined;
  /** True when the identities panel or the heartbeat form needs the bindings. */
  enabled: boolean;
}

export interface BindingsStore {
  bindings: IdentityBinding[];
  /** The latest bindings, readable synchronously (right after a write). */
  getBindings: () => IdentityBinding[];
  /** Replaces the bindings: updates the ref and the state together. */
  setBindings: (next: IdentityBinding[]) => void;
  /** True until the first (or a non-quiet retry) load settles. */
  loading: boolean;
  error: string | null;
  reload: (options: { quiet: boolean }) => Promise<void>;
}

/**
 * The one shared load of the approved app bindings. A quiet reload that fails
 * after a completed load keeps the last good bindings and sets no error; an
 * initial or non-quiet failure clears the bindings and sets the error. A late
 * response from an older request is dropped.
 */
export function useBindings({ client, enabled }: UseBindingsParams): BindingsStore {
  const [bindings, setBindingsState] = useState<IdentityBinding[]>([]);
  const [loading, setLoading] = useState(enabled);
  const [error, setError] = useState<string | null>(null);
  const bindingsRef = useRef<IdentityBinding[]>([]);
  const loadingRef = useRef(enabled);
  const track = useLatestRequest();
  const activeClient = enabled ? client : undefined;

  const setBindings = useCallback((next: IdentityBinding[]) => {
    bindingsRef.current = next;
    setBindingsState(next);
  }, []);

  const getBindings = useCallback((): IdentityBinding[] => bindingsRef.current, []);

  const reload = useCallback(
    ({ quiet }: { quiet: boolean }): Promise<void> => {
      if (activeClient === undefined) {
        return Promise.resolve();
      }
      return track(activeClient.listIdentityBindings()).then((outcome) => {
        if (outcome.stale) {
          return;
        }
        const stayQuiet = quiet && !loadingRef.current;
        if (outcome.ok) {
          setBindings(outcome.value);
          setError(null);
        } else if (!stayQuiet) {
          setBindings([]);
          setError(
            messageOf({
              rejection: outcome.error,
              fallback: strings.identitiesLoadFailedFallback,
            }),
          );
        } else {
          return;
        }
        loadingRef.current = false;
        setLoading(false);
      });
    },
    [activeClient, track, setBindings],
  );

  useEffect(() => {
    void reload({ quiet: false });
  }, [reload]);

  return { bindings, getBindings, setBindings, loading, error, reload };
}
