import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { ApiError, isAppNotBound } from './api/client';
import type {
  ApiClient,
  AppUserPair,
  ProvisionAppResult,
  ProvisionParams,
  ProvisionResult,
  ResetPasswordParams,
  TestNotifyParams,
  UserSummary,
} from './api/client';
import type {
  AppSummary,
  CreateAppParams,
  PersonApiClient,
  PersonSummary,
  UpdateAppParams,
} from './api/personClient';
import type { DeliveryApiClient } from './api/deliveryClient';
import type { HeldCounts } from './heldCounts';
import { buildKnownApps } from './knownApps';
import type { KnownAppsSourceStatus } from './knownApps';
import { useBindings } from './hooks/useBindings';
import { useDestinations } from './hooks/useDestinations';
import { useReadiness } from './hooks/useReadiness';
import { useLatestRequest } from './hooks/useLatestRequest';
import { useNeedsAttention } from './hooks/useNeedsAttention';
import { AppNamesContext } from './components/AppLabel';
import { AppTabs } from './components/AppTabs';
import type { TabId } from './components/AppTabs';
import { DeliveryStatusCard } from './components/DeliveryStatusCard';
import { WatchdogStatusCard } from './components/WatchdogStatusCard';
import { useWatchdogStatus } from './hooks/useWatchdogStatus';
import { useOverviewHeartbeats } from './hooks/useOverviewHeartbeats';
import { DeliveryLog } from './components/DeliveryLog';
import { AccessHosts } from './components/AccessHosts';
import { AppIdentities } from './components/AppIdentities';
import { DeliveryRegistry } from './components/DeliveryRegistry';
import { HeartbeatCheckerBlock } from './components/HeartbeatCheckerBlock';
import { Heartbeats } from './components/Heartbeats';
import { NeedsAttention } from './components/NeedsAttention';
import { OverviewPanel } from './components/OverviewPanel';
import { PendingSends } from './components/PendingSends';
import { PersonalDestinations } from './components/PersonalDestinations';
import { ProvisionForm } from './components/ProvisionForm';
import { Reminders } from './components/Reminders';
import { SendTestNotification } from './components/SendTestNotification';
import { UsersTable } from './components/UsersTable';
import { PeopleTable } from './components/PeopleTable';
import { AddAppForm, type AddAppResult } from './components/AddAppForm';
import { AppsTable } from './components/AppsTable';
import { UnregisteredApps } from './components/UnregisteredApps';
import { strings } from './strings';
import { buildPersonRows } from './personRows';
import { tabVisibility } from './tabVisibility';
import './App.css';

// Old bookmarks: the retired Provisioning and Delivery tabs map to the tabs that now hold their
// sections.
const LEGACY_TAB_HASHES: Readonly<Record<string, TabId>> = {
  provisioning: 'people',
  delivery: 'overview',
};

/**
 * Maps the delivery-api "app has no approved binding" 404 to the neutral
 * not-bound copy; any other rejection (including any other 404) is returned
 * untouched so the caller rethrows it as is.
 */
function mapNotBoundRejection({
  rejection,
  appId,
}: {
  rejection: unknown;
  appId: string;
}): unknown {
  if (isAppNotBound(rejection)) {
    return new ApiError({ status: 404, message: strings.appNotBoundRetryError({ appId }) });
  }
  return rejection;
}

type SharedErrorSource = 'users-load' | 'action';

interface SharedError {
  text: string;
  source: SharedErrorSource;
  seq: number;
}

/**
 * Props for App. The API client is injected so tests can supply a double.
 * personClient is optional: locally there is no person-service Worker, so the
 * people/apps views must not render at all when it is absent. appsEnabled
 * additionally gates the Apps section (VITE_APPS_ENABLED); like the People
 * view, it also requires a personClient since the app registry lives in the
 * person-service.
 */
interface AppProps {
  client: ApiClient;
  personClient?: PersonApiClient;
  appsEnabled?: boolean;
  /** delivery-api client; the tabs render only with it AND a delivery flag on. */
  deliveryClient?: DeliveryApiClient;
  /** VITE_DESTINATIONS_ENABLED: status card, Destinations and Routes. */
  destinationsEnabled?: boolean;
  /** VITE_DELIVERY_LOG_ENABLED: the Delivery Log. */
  deliveryLogEnabled?: boolean;
  /** VITE_PENDING_SENDS_ENABLED: the Pending sends (scheduled messages) section. */
  pendingSendsEnabled?: boolean;
  /** VITE_HEARTBEATS_ENABLED (and destinationsEnabled): the Heartbeats section. */
  heartbeatsEnabled?: boolean;
  /** VITE_APP_IDENTITIES_ENABLED: the App identities section. */
  appIdentitiesEnabled?: boolean;
  /** VITE_PERSONAL_DESTINATIONS_ENABLED: the Personal destinations section. */
  personalDestinationsEnabled?: boolean;
  /** VITE_REMINDERS_ENABLED: the Reminders tab (view, pause and send-cap controls). */
  remindersEnabled?: boolean;
}

function App({
  client,
  personClient,
  appsEnabled = false,
  deliveryClient,
  destinationsEnabled = false,
  deliveryLogEnabled = false,
  pendingSendsEnabled = false,
  heartbeatsEnabled = false,
  appIdentitiesEnabled = false,
  personalDestinationsEnabled = false,
  remindersEnabled = false,
}: AppProps) {
  const [users, setUsers] = useState<UserSummary[]>([]);
  const [loading, setLoading] = useState(true);
  // Whether the newest users load failed. Written only by refreshUsers (newest call only); never
  // derived from the banner, which an action error can replace.
  const [usersLoadFailed, setUsersLoadFailed] = useState(false);
  // Counter: each bump asks the mounted Delivery Log for the Dead filter (the Overview link).
  const [deadFilterRequest, setDeadFilterRequest] = useState(0);
  // Bumped when a removal may have deleted checks/routes/destinations; the Delivery sections reload on change.
  const [appRemovedSignal, setAppRemovedSignal] = useState(0);
  // Bumped after an Access host is registered or removed: the checks' outside-only notes follow.
  const [accessHostsSignal, setAccessHostsSignal] = useState(0);
  // Bumped after a check is added, edited, paused, resumed or deleted: the host counts follow.
  const [heartbeatsChangedSignal, setHeartbeatsChangedSignal] = useState(0);
  // Bumped when a check save may have registered an Access host without completing: only the
  // Access hosts list reloads.
  const [accessHostRegisteredSignal, setAccessHostRegisteredSignal] = useState(0);
  // Bumped after a People delete, which removes that person's personal destinations server-side.
  const [personDeletedSignal, setPersonDeletedSignal] = useState(0);
  // appIds with a removal running: the ref dedupes synchronously, the state drives rendering.
  const inFlightRemovalsRef = useRef<Set<string>>(new Set());
  const [removingAppIds, setRemovingAppIds] = useState<ReadonlySet<string>>(new Set());
  // Shared banner error. `source` lets a background users load clear or skip only its own error;
  // `seq` is unique and increasing so each failure re-mounts the alert and is announced again.
  const [error, setErrorState] = useState<SharedError | null>(null);
  const errorSeqRef = useRef(0);
  // Latest-wins id for refreshUsers: only the newest call may write on settle.
  const usersRequestIdRef = useRef(0);
  // Stable (empty deps) so refreshUsers' identity, and the mount effect, never depend on the error.
  const raiseError = useCallback(
    ({ text, source }: { text: string; source: SharedErrorSource }) => {
      errorSeqRef.current += 1;
      const seq = errorSeqRef.current;
      setErrorState((previous) =>
        source === 'users-load' && previous !== null && previous.source !== 'users-load'
          ? previous
          : { text, source, seq },
      );
    },
    [],
  );
  const clearError = useCallback(() => {
    setErrorState(null);
  }, []);
  const clearUsersLoadError = useCallback(() => {
    setErrorState((previous) => (previous?.source === 'users-load' ? null : previous));
  }, []);
  const [people, setPeople] = useState<PersonSummary[]>([]);
  const [personalHashes, setPersonalHashes] = useState<string[]>([]);
  const [peopleLoading, setPeopleLoading] = useState(personClient !== undefined);
  const [peopleError, setPeopleError] = useState<string | null>(null);
  const appsSectionEnabled = personClient !== undefined && appsEnabled;
  // Heartbeats alert through registered destinations, so it never mounts without
  // the Destinations section (mirrors appsSectionEnabled's gating).
  const heartbeatsSectionEnabled = destinationsEnabled && heartbeatsEnabled;
  const [apps, setApps] = useState<AppSummary[]>([]);
  const [appsLoading, setAppsLoading] = useState(appsSectionEnabled);
  const [appsError, setAppsError] = useState<string | null>(null);

  // `loading` starts true and flips off after the first load; later refreshes
  // (post-provision/deprovision/delete) update the list in place without
  // re-entering the loading state. Written as a promise chain (not async/await)
  // so every setState is inside a promise callback and therefore provably
  // asynchronous to the react-hooks/set-state-in-effect lint rule.
  const refreshUsers = useCallback((): Promise<void> => {
    usersRequestIdRef.current += 1;
    const requestId = usersRequestIdRef.current;
    const isLatest = (): boolean => requestId === usersRequestIdRef.current;
    return client
      .listUsers()
      .then((nextUsers) => {
        if (isLatest()) {
          setUsers(nextUsers);
          setUsersLoadFailed(false);
          clearUsersLoadError();
        }
      })
      .catch((rejection: unknown) => {
        if (isLatest()) {
          // Set even when raiseError's source gate skips the banner write.
          setUsersLoadFailed(true);
          raiseError({
            text: strings.usersLoadFailed({
              detail: rejection instanceof ApiError ? rejection.message : strings.genericError,
            }),
            source: 'users-load',
          });
        }
      })
      .finally(() => {
        if (isLatest()) {
          setLoading(false);
        }
      });
  }, [client, raiseError, clearUsersLoadError]);

  useEffect(() => {
    void refreshUsers();
  }, [refreshUsers]);

  // Mirrors refreshUsers' promise-chain style (see the lint-rule comment
  // above). A no-op when personClient is undefined so App never touches the
  // people state absent a configured person service. Failures set peopleError
  // only — never the shared `error` state — so a person-service outage never
  // blocks user management.
  const refreshPeople = useCallback((): Promise<void> => {
    if (personClient === undefined) {
      return Promise.resolve();
    }
    return personClient
      .listPeople()
      .then((nextPeople) => {
        setPeople(nextPeople);
        setPeopleError(null);
      })
      .catch((rejection: unknown) => {
        setPeopleError(rejection instanceof ApiError ? rejection.message : strings.peopleLoadError);
      })
      .finally(() => {
        setPeopleLoading(false);
      });
  }, [personClient]);

  useEffect(() => {
    void refreshPeople();
  }, [refreshPeople]);

  // Same promise-chain style and same isolation as refreshPeople: an apps-load
  // failure sets only appsError, never the shared banner. No-op unless the Apps
  // section is enabled (requires personClient + the build flag).
  const refreshApps = useCallback((): Promise<void> => {
    if (personClient === undefined || !appsEnabled) {
      return Promise.resolve();
    }
    return personClient
      .listApps()
      .then((nextApps) => {
        setApps(nextApps);
        setAppsError(null);
      })
      .catch((rejection: unknown) => {
        setAppsError(rejection instanceof ApiError ? rejection.message : strings.appsLoadError);
      })
      .finally(() => {
        setAppsLoading(false);
      });
  }, [personClient, appsEnabled]);

  useEffect(() => {
    void refreshApps();
  }, [refreshApps]);

  // Held-message snapshot, fetched once here and shared by the Apps tables and the status card.
  // Gate: a delivery client AND (the Apps section or the Destinations section); no tab visit needed.
  const [visitedTabs, setVisitedTabs] = useState<ReadonlySet<TabId>>(new Set());
  const gateOpen = deliveryClient !== undefined && (appsSectionEnabled || destinationsEnabled);
  // undefined until the first fetch settles; a re-fetch keeps the previous value until it settles.
  const [held, setHeld] = useState<HeldCounts | undefined>(undefined);
  // True from a mutation/Refresh until the newest held re-fetch settles (Unprovisioned union only).
  const [heldRefreshing, setHeldRefreshing] = useState(false);
  const trackHeld = useLatestRequest();

  // Promise-chain style (see refreshUsers): setState only inside promise callbacks. Any
  // rejection (404 from an older backend, 5xx, network, malformed body) is just "unavailable".
  const refreshHeld = useCallback((): Promise<void> => {
    if (!gateOpen || deliveryClient === undefined) {
      return Promise.resolve();
    }
    return trackHeld(deliveryClient.getHeldMessages()).then((outcome) => {
      if (outcome.stale) {
        return;
      }
      setHeld(
        outcome.ok
          ? {
              status: 'ready',
              byApp: new Map(outcome.value.apps.map((entry) => [entry.appId, entry.count])),
              unassignedTotal: outcome.value.unassignedTotal,
            }
          : { status: 'unavailable' },
      );
      setHeldRefreshing(false);
    });
  }, [gateOpen, deliveryClient, trackHeld]);

  useEffect(() => {
    void refreshHeld();
  }, [refreshHeld]);

  // Event-handler entry point: marks a re-fetch in flight synchronously, then fetches.
  const startHeldRefresh = useCallback(() => {
    if (!gateOpen) {
      return;
    }
    setHeldRefreshing(true);
    void refreshHeld();
  }, [gateOpen, refreshHeld]);

  // The approved bindings, owned here so the identities panel and the heartbeat App ID select
  // share one fetch. It runs whenever either needs it, regardless of the other's flag.
  const bindingsEnabled =
    deliveryClient !== undefined &&
    (appIdentitiesEnabled || heartbeatsSectionEnabled || remindersEnabled);
  const bindingsStore = useBindings({ client: deliveryClient, enabled: bindingsEnabled });
  const reloadBindings = bindingsStore.reload;

  // Every registry mutation refreshes apps and held counts together (held messages are deleted
  // with their app). The held re-fetch starts first so heldRefreshing is true before listApps settles.
  // Bindings reload too, so the heartbeat App ID select follows an added or removed app.
  const refreshAppsAndHeld = useCallback((): Promise<void> => {
    startHeldRefresh();
    void reloadBindings({ quiet: true });
    return refreshApps();
  }, [startHeldRefresh, refreshApps, reloadBindings]);

  // The heartbeat App ID select's options: the union of registry apps and approved bindings.
  let appsSourceStatus: KnownAppsSourceStatus = 'ok';
  if (!appsSectionEnabled) {
    appsSourceStatus = 'disabled';
  } else if (appsLoading) {
    appsSourceStatus = 'loading';
  } else if (appsError !== null) {
    appsSourceStatus = 'error';
  }
  let bindingsSourceStatus: KnownAppsSourceStatus = 'ok';
  if (!bindingsEnabled) {
    bindingsSourceStatus = 'disabled';
  } else if (bindingsStore.loading) {
    bindingsSourceStatus = 'loading';
  } else if (bindingsStore.error !== null) {
    bindingsSourceStatus = 'error';
  }
  const knownApps = useMemo(
    () =>
      buildKnownApps({
        apps,
        appsStatus: appsSourceStatus,
        bindings: bindingsStore.bindings,
        bindingsStatus: bindingsSourceStatus,
      }),
    [apps, appsSourceStatus, bindingsStore.bindings, bindingsSourceStatus],
  );
  const reloadKnownApps = useCallback(() => {
    void refreshApps();
    void reloadBindings({ quiet: true });
  }, [refreshApps, reloadBindings]);

  // The one shared destinations load for Routing (Destinations, Routes) and Heartbeats; it starts
  // once either tab is first visited and reloads when an app removal may have cascaded. Overview
  // never starts it.
  const destinationsStarted =
    visitedTabs.has('routing') || (heartbeatsSectionEnabled && visitedTabs.has('heartbeats'));
  const destinations = useDestinations({
    client: deliveryClient,
    enabled: destinationsEnabled,
    started: destinationsStarted,
    refreshSignal: appRemovedSignal,
  });

  // The one shared readiness load for the status card and the checker status; it starts once the
  // Overview (the default landing) or Heartbeats tab is first visited. Reloads: the card's
  // Refresh and the Overview reactivation edge (via refreshOverview) and the Heartbeats ticks.
  const readinessStarted =
    visitedTabs.has('overview') || (heartbeatsSectionEnabled && visitedTabs.has('heartbeats'));
  const readiness = useReadiness({
    client: deliveryClient,
    enabled: destinationsEnabled || heartbeatsSectionEnabled,
    started: readinessStarted,
  });
  const reloadReadiness = readiness.reload;

  // The watchdog card's own load: gated on the Overview tab alone (not readinessStarted), so a
  // Heartbeats-only visit fetches nothing, and independent of readiness.
  const watchdog = useWatchdogStatus({
    client: deliveryClient,
    enabled: destinationsEnabled,
    started: visitedTabs.has('overview'),
  });

  // Check names for the watchdog card; reloaded on the card's own edges (see the wrapper below).
  const overviewHeartbeats = useOverviewHeartbeats({
    client: deliveryClient,
    enabled: heartbeatsSectionEnabled,
    started: visitedTabs.has('overview'),
  });
  const reloadOverviewHeartbeats = overviewHeartbeats.reload;
  const reloadWatchdog = watchdog.reload;
  const reloadWatchdogCard = useCallback(
    ({ quiet }: { quiet: boolean }): Promise<void> => {
      void reloadOverviewHeartbeats();
      return reloadWatchdog({ quiet });
    },
    [reloadOverviewHeartbeats, reloadWatchdog],
  );

  const handleTabVisit = useCallback((tabId: TabId) => {
    setVisitedTabs((previous) => (previous.has(tabId) ? previous : new Set(previous).add(tabId)));
  }, []);

  // Join key: a ntfy userId is "u_" + personHash. Memoised on
  // `people`, which is empty when there is no personClient, so UsersTable always falls
  // back to displaying the raw userId in that case.
  const emailByPersonHash = useMemo(
    () => new Map(people.map((person) => [person.personHash, person.email])),
    [people],
  );
  // People lists person-service people plus hashes seen only on personal destinations
  // (reported up by PersonalDestinations, so no extra delivery call).
  const personRows = useMemo(
    () => buildPersonRows({ people, personalHashes }),
    [people, personalHashes],
  );

  // app_id -> registry display name, for the test-notification title. Empty
  // without a registry (no personClient), so the title falls back to the app_id.
  const displayNameByAppId = useMemo(
    () => new Map(apps.map((app) => [app.appId, app.displayName])),
    [apps],
  );

  // Live subscriber count per app, keyed over every app_id in play (registered
  // AND merely in-use), so both the Apps table and the Unprovisioned-apps
  // section can read it. Only "u_"-prefixed users (real subscribers) count;
  // publisher identities surface via the app-wide wildcard and are excluded.
  const registeredAppIds = new Set(apps.map((app) => app.appId));
  const inUseAppIds = new Set(users.flatMap((user) => user.apps));
  const subscriberCountByApp = new Map<string, number>();
  for (const appId of new Set([...registeredAppIds, ...inUseAppIds])) {
    const count = users.filter(
      (user) => user.userId.startsWith('u_') && user.apps.includes(appId),
    ).length;
    subscriberCountByApp.set(appId, count);
  }

  // "Unprovisioned" apps: an app_id that is in use (a user/topic references it)
  // but has no registry row — the ghost-app case. Sorted for stable display.
  // Card: never undefined whenever a delivery client exists (independent of the fetch gate).
  const cardHeld: HeldCounts = held ?? { status: 'loading' };
  // Tables: undefined (no Held column) only while the gate is closed.
  const heldForView: HeldCounts | undefined = gateOpen ? cardHeld : undefined;
  // Held-only ids join the list only once the registry is known and no held re-fetch is pending
  // (a kept snapshot may still list an app that was just removed).
  const unionEvaluated =
    heldForView?.status === 'ready' && appsError === null && !appsLoading && !heldRefreshing;
  const heldOnlyAppIds: string[] = [];
  if (heldForView?.status === 'ready' && unionEvaluated) {
    for (const [appId, count] of heldForView.byApp) {
      if (count > 0) {
        heldOnlyAppIds.push(appId);
      }
    }
  }
  const unregisteredAppIds = [...new Set([...inUseAppIds, ...heldOnlyAppIds])]
    .filter((appId) => !registeredAppIds.has(appId))
    .sort();

  const attention = useNeedsAttention({
    client: deliveryClient,
    started: visitedTabs.has('overview'),
    heartbeatsSectionEnabled,
    appIdentitiesEnabled,
    deliveryLogEnabled,
    appsSectionEnabled,
    destinationsEnabled,
    readinessResult: readiness.result,
    unprovisioned: {
      failed: usersLoadFailed || appsError !== null || held?.status === 'unavailable',
      evaluated: unionEvaluated && !loading && !usersLoadFailed,
      refreshing: heldRefreshing,
      count: unregisteredAppIds.length,
    },
  });
  const reloadAttention = attention.reload;

  // One Overview refresh: readiness plus every attention source. A non-quiet call (the card's
  // Refresh) also retries a failed users or apps load; the quiet reactivation edge never does.
  const refreshOverview = useCallback(
    ({ quiet }: { quiet: boolean }): Promise<unknown> => {
      const loads: Promise<unknown>[] = [reloadReadiness({ quiet }), reloadAttention()];
      if (!quiet && usersLoadFailed) {
        loads.push(refreshUsers());
      }
      if (!quiet && appsError !== null) {
        loads.push(refreshApps());
      }
      return Promise.all(loads);
    },
    [reloadReadiness, reloadAttention, usersLoadFailed, appsError, refreshUsers, refreshApps],
  );
  const handleStatusCardRefresh = useCallback(() => {
    void refreshOverview({ quiet: false });
  }, [refreshOverview]);
  const handleOverviewReactivate = useCallback(() => {
    void refreshOverview({ quiet: true });
  }, [refreshOverview]);
  const requestDeadFilter = useCallback(() => {
    setDeadFilterRequest((count) => count + 1);
  }, []);

  const handleProvision = useCallback(
    async (params: ProvisionParams): Promise<ProvisionResult> => {
      let result: ProvisionResult;
      try {
        result = await client.provision(params);
      } catch (rejection: unknown) {
        throw mapNotBoundRejection({ rejection, appId: params.appId });
      }
      await refreshUsers();
      await refreshPeople();
      return result;
    },
    [client, refreshUsers, refreshPeople],
  );

  const handleDeprovision = useCallback(
    ({ userId, appId }: AppUserPair) => {
      void client
        .deprovision({ userId, appId })
        .then(() => {
          clearError();
          return refreshUsers();
        })
        .catch((rejection: unknown) => {
          if (rejection instanceof ApiError && rejection.status === 404) {
            // 404 covers both a vanished user and one with no grant in this app.
            raiseError({
              text: strings.deprovisionFailed({ appId, detail: strings.deprovisionNotFound }),
              source: 'action',
            });
            return;
          }
          raiseError({
            text: strings.deprovisionFailed({
              appId,
              detail: rejection instanceof ApiError ? rejection.message : strings.genericError,
            }),
            source: 'action',
          });
        });
    },
    [client, refreshUsers, raiseError, clearError],
  );

  // Thin pass-through, like handleTestNotify: UsersTable owns the reveal and
  // failure state, and the password is stored nowhere else.
  const handleResetPassword = useCallback(
    (params: ResetPasswordParams) => client.resetPassword(params),
    [client],
  );

  const handleDelete = useCallback(
    ({ userId }: { userId: string }) => {
      void client
        .deleteUser({ userId })
        .then(() => {
          clearError();
          return refreshUsers();
        })
        .catch((rejection: unknown) => {
          raiseError({
            text: strings.deleteUserFailed({
              detail: rejection instanceof ApiError ? rejection.message : strings.genericError,
            }),
            source: 'action',
          });
        });
    },
    [client, refreshUsers, raiseError, clearError],
  );

  // People-row delete = full teardown. The People row carries the personHash;
  // the ntfy user id is "u_" + personHash. Deleting that user tears down every
  // app grant + token AND (server-side dual-delete) the person row, so refresh
  // both lists afterward.
  const handleDeletePerson = useCallback(
    ({ personHash }: { personHash: string }) => {
      void client
        .deleteUser({ userId: `u_${personHash}` })
        .then(() => {
          clearError();
          setPersonDeletedSignal((value) => value + 1);
          return Promise.all([refreshUsers(), refreshPeople()]);
        })
        .then(() => undefined)
        .catch((rejection: unknown) => {
          raiseError({
            text: strings.deletePersonFailed({
              detail: rejection instanceof ApiError ? rejection.message : strings.genericError,
            }),
            source: 'action',
          });
        });
    },
    [client, refreshUsers, refreshPeople, raiseError, clearError],
  );

  // Add app = mint first, then register. Any mint error aborts before the app
  // row is touched, so an unbound app (no approved delivery key) never leaves a
  // row with no publisher. After a successful mint, a 409 on createApp means
  // approval already created the row, so update it instead. A row-step failure
  // after the mint is prefixed so the operator knows the mint happened; a
  // retry mints one more token (earlier ones live until Revoke & re-mint).
  const handleAddApp = useCallback(
    async ({ appId, displayName }: CreateAppParams): Promise<AddAppResult> => {
      if (personClient === undefined) {
        throw new Error('person service not configured');
      }
      let result: ProvisionAppResult;
      try {
        result = await client.provisionApp({ appId });
      } catch (rejection: unknown) {
        if (isAppNotBound(rejection)) {
          throw new ApiError({ status: 404, message: strings.appNotBoundError({ appId }) });
        }
        throw rejection;
      }
      let alreadyRegistered = false;
      try {
        try {
          await personClient.createApp({ appId, displayName });
        } catch (rejection: unknown) {
          // 409: approval already created the row. Apply the operator's values.
          if (!(rejection instanceof ApiError && rejection.status === 409)) {
            throw rejection;
          }
          alreadyRegistered = true;
          await personClient.updateApp({ appId, displayName });
        }
      } catch (rejection: unknown) {
        const detail = rejection instanceof Error ? rejection.message : String(rejection);
        await refreshAppsAndHeld();
        throw new ApiError({
          status: rejection instanceof ApiError ? rejection.status : 0,
          message: `${strings.publisherMintedButRegisterFailed}${detail}`,
        });
      }
      await refreshUsers();
      await refreshAppsAndHeld();
      return alreadyRegistered ? { ...result, alreadyRegistered: true } : result;
    },
    [personClient, client, refreshAppsAndHeld, refreshUsers],
  );

  const handleUpdateApp = useCallback(
    async (params: UpdateAppParams): Promise<void> => {
      if (personClient === undefined) {
        return;
      }
      await personClient.updateApp(params);
      await refreshAppsAndHeld();
    },
    [personClient, refreshAppsAndHeld],
  );

  // Thin pass-through to the API client. SendTestNotification owns its own
  // selection/send/results state (mirroring ProvisionForm), so this never
  // touches the shared `error` banner or refreshes any list.
  const handleTestNotify = useCallback(
    async (params: TestNotifyParams) => {
      try {
        return await client.testNotify(params);
      } catch (rejection: unknown) {
        throw mapNotBoundRejection({ rejection, appId: params.appId });
      }
    },
    [client],
  );

  // Re-mint / rotate the publisher token. The token is never returned; the
  // edit form only announces success. Nothing in the tables changes.
  const handleRemintToken = useCallback(
    async ({ appId, rotate }: { appId: string; rotate: boolean }): Promise<ProvisionAppResult> => {
      try {
        return await client.provisionApp({ appId, rotate });
      } catch (rejection: unknown) {
        throw mapNotBoundRejection({ rejection, appId });
      }
    },
    [client],
  );

  // Remove app = full cascade (server-side). Refresh apps (row gone) and users
  // (grants gone). The cascade is not atomic, so a 409/503 may follow committed
  // phases: show the message and refresh too. 400/502/other change nothing.
  // Resolves true on success, false on any failure (never rejects).
  const handleRemoveApp = useCallback(
    async ({ appId }: { appId: string }): Promise<boolean> => {
      if (inFlightRemovalsRef.current.has(appId)) {
        return false;
      }
      inFlightRemovalsRef.current.add(appId);
      setRemovingAppIds(new Set(inFlightRemovalsRef.current));
      // The id stays in flight through the refresh, so Remove is not re-enabled early.
      try {
        try {
          await client.deprovisionApp({ appId });
        } catch (rejection: unknown) {
          if (
            rejection instanceof ApiError &&
            (rejection.status === 409 || rejection.status === 503)
          ) {
            setAppRemovedSignal((value) => value + 1);
            await Promise.all([refreshAppsAndHeld(), refreshUsers()]);
          }
          // After the refresh, so a refresh failure cannot overwrite the server's reason.
          raiseError({
            text: strings.removeAppFailed({
              appId,
              detail: rejection instanceof ApiError ? rejection.message : strings.genericError,
            }),
            source: 'action',
          });
          return false;
        }
        clearError();
        setAppRemovedSignal((value) => value + 1);
        await Promise.all([refreshAppsAndHeld(), refreshUsers()]);
        return true;
      } finally {
        inFlightRemovalsRef.current.delete(appId);
        setRemovingAppIds(new Set(inFlightRemovalsRef.current));
      }
    },
    [client, refreshAppsAndHeld, refreshUsers, raiseError, clearError],
  );

  // The shared error banner: rendered once, outside every panel (AppTabs' banner slot, or the
  // first child of the no-tabs <main>). Keyed by seq so a repeated identical failure re-mounts
  // the alert and is announced again.
  const banner = error !== null && (
    <p key={error.seq} role="alert" className="app__error">
      {error.text}
    </p>
  );

  // The no-tabs page: today's single page in today's order, after the banner. With tabs the same
  // sections are split across the Apps, People and Activity panels below.
  const singlePageContent = (
    <>
      <div className="app__forms">
        <ProvisionForm onProvision={handleProvision} apps={apps} />
        {appsSectionEnabled && <AddAppForm onAddApp={handleAddApp} />}
      </div>
      <SendTestNotification
        users={users}
        loading={loading}
        emailByPersonHash={emailByPersonHash}
        displayNameByAppId={displayNameByAppId}
        onSendTest={handleTestNotify}
      />
      <UsersTable
        users={users}
        loading={loading}
        emailByPersonHash={emailByPersonHash}
        onDeprovision={handleDeprovision}
        onDelete={handleDelete}
        onResetPassword={handleResetPassword}
      />
      {appsSectionEnabled && (
        <AppsTable
          apps={apps}
          subscriberCountByApp={subscriberCountByApp}
          loading={appsLoading}
          error={appsError}
          onUpdateApp={handleUpdateApp}
          onRemintToken={handleRemintToken}
          onRemoveApp={handleRemoveApp}
          removingAppIds={removingAppIds}
          held={heldForView}
        />
      )}
      {appsSectionEnabled && (
        <UnregisteredApps
          appIds={unregisteredAppIds}
          subscriberCountByApp={subscriberCountByApp}
          loading={loading || appsLoading || heldForView?.status === 'loading'}
          held={heldForView}
          unionEvaluated={unionEvaluated}
        />
      )}
      {personClient !== undefined && (
        <PeopleTable
          people={personRows}
          loading={peopleLoading}
          error={peopleError}
          onDelete={handleDeletePerson}
        />
      )}
    </>
  );

  const tabsEnabled =
    deliveryClient !== undefined &&
    (destinationsEnabled ||
      deliveryLogEnabled ||
      pendingSendsEnabled ||
      heartbeatsSectionEnabled ||
      appIdentitiesEnabled ||
      personalDestinationsEnabled ||
      remindersEnabled);

  const visibleTabs = tabVisibility({
    remindersEnabled,
    destinationsEnabled,
    appsSectionEnabled,
    appIdentitiesEnabled,
    heartbeatsSectionEnabled,
    deliveryLogEnabled,
  });

  return (
    <AppNamesContext.Provider value={displayNameByAppId}>
      <div className="app">
        <header className="app__header">
          <h1>{strings.appTitle}</h1>
          <span className="app__badge">{strings.headerBadge}</span>
        </header>
        {tabsEnabled ? (
          <AppTabs
            onVisit={handleTabVisit}
            legacyHashes={LEGACY_TAB_HASHES}
            banner={banner}
            tabs={[
              {
                id: 'overview',
                label: strings.tabOverview,
                visible: visibleTabs.overview,
                render: ({ isActive, onNavigate }) => (
                  <OverviewPanel isActive={isActive} onReactivate={handleOverviewReactivate}>
                    {destinationsEnabled && (
                      <DeliveryStatusCard
                        result={readiness.result}
                        onRefresh={handleStatusCardRefresh}
                        held={cardHeld}
                        onRefreshHeld={startHeldRefresh}
                      />
                    )}
                    {destinationsEnabled && (
                      <WatchdogStatusCard
                        result={watchdog.result}
                        loadedAt={watchdog.loadedAt}
                        reload={reloadWatchdogCard}
                        isActive={isActive}
                        checks={overviewHeartbeats.checks}
                      />
                    )}
                    <NeedsAttention
                      items={attention.items}
                      canRefresh={destinationsEnabled}
                      onNavigate={onNavigate}
                      onRequestDeadFilter={requestDeadFilter}
                    />
                  </OverviewPanel>
                ),
              },
              {
                id: 'apps',
                label: strings.tabApps,
                visible: visibleTabs.apps,
                render: () => (
                  <>
                    {appsSectionEnabled && <AddAppForm onAddApp={handleAddApp} />}
                    {appIdentitiesEnabled && (
                      <AppIdentities
                        client={deliveryClient}
                        bindingsStore={bindingsStore}
                        refreshSignal={appRemovedSignal}
                        onBindingApproved={() => {
                          void refreshAppsAndHeld();
                        }}
                      />
                    )}
                    {appsSectionEnabled && (
                      <AppsTable
                        apps={apps}
                        subscriberCountByApp={subscriberCountByApp}
                        loading={appsLoading}
                        error={appsError}
                        onUpdateApp={handleUpdateApp}
                        onRemintToken={handleRemintToken}
                        onRemoveApp={handleRemoveApp}
                        removingAppIds={removingAppIds}
                        held={heldForView}
                      />
                    )}
                    {appsSectionEnabled && (
                      <UnregisteredApps
                        appIds={unregisteredAppIds}
                        subscriberCountByApp={subscriberCountByApp}
                        loading={loading || appsLoading || heldForView?.status === 'loading'}
                        held={heldForView}
                        unionEvaluated={unionEvaluated}
                      />
                    )}
                  </>
                ),
              },
              {
                id: 'people',
                label: strings.tabPeople,
                visible: visibleTabs.people,
                render: () => (
                  <>
                    <ProvisionForm onProvision={handleProvision} apps={apps} />
                    <UsersTable
                      users={users}
                      loading={loading}
                      emailByPersonHash={emailByPersonHash}
                      onDeprovision={handleDeprovision}
                      onDelete={handleDelete}
                      onResetPassword={handleResetPassword}
                    />
                    {personClient !== undefined && (
                      <PeopleTable
                        people={personRows}
                        loading={peopleLoading}
                        error={peopleError}
                        onDelete={handleDeletePerson}
                      />
                    )}
                    {personalDestinationsEnabled && (
                      <PersonalDestinations
                        client={deliveryClient}
                        emailByPersonHash={emailByPersonHash}
                        onPersonHashes={setPersonalHashes}
                        refreshSignal={appRemovedSignal + personDeletedSignal}
                      />
                    )}
                  </>
                ),
              },
              {
                id: 'routing',
                label: strings.tabRouting,
                visible: visibleTabs.routing,
                render: () => (
                  <>
                    {destinationsEnabled && (
                      <DeliveryRegistry
                        client={deliveryClient}
                        destinationsState={destinations.state}
                        destinationsError={destinations.errorMessage}
                        reloadDestinations={destinations.reload}
                        latestDestinations={destinations.latestDestinations}
                        knownApps={knownApps}
                        refreshSignal={appRemovedSignal}
                      />
                    )}
                  </>
                ),
              },
              {
                id: 'heartbeats',
                label: strings.tabHeartbeats,
                visible: visibleTabs.heartbeats,
                render: () => (
                  <>
                    <HeartbeatCheckerBlock
                      result={readiness.result}
                      loadedAt={readiness.loadedAt}
                      reload={reloadReadiness}
                      refreshSignal={appRemovedSignal}
                    />
                    <Heartbeats
                      client={deliveryClient}
                      destinationsState={destinations.state}
                      reloadDestinations={destinations.reload}
                      latestDestinations={destinations.latestDestinations}
                      refreshSignal={appRemovedSignal + accessHostsSignal}
                      onListChanged={() => setHeartbeatsChangedSignal((value) => value + 1)}
                      onAccessHostRegistered={() =>
                        setAccessHostRegisteredSignal((value) => value + 1)
                      }
                      knownApps={knownApps}
                      reloadKnownApps={reloadKnownApps}
                    />
                    <AccessHosts
                      client={deliveryClient}
                      onChanged={() => setAccessHostsSignal((value) => value + 1)}
                      refreshSignal={
                        appRemovedSignal + heartbeatsChangedSignal + accessHostRegisteredSignal
                      }
                    />
                  </>
                ),
              },
              {
                id: 'reminders',
                label: strings.tabReminders,
                visible: visibleTabs.reminders,
                render: () => <Reminders client={deliveryClient} knownApps={knownApps} />,
              },
              {
                id: 'activity',
                label: strings.tabActivity,
                visible: visibleTabs.activity,
                render: () => (
                  <>
                    <SendTestNotification
                      users={users}
                      loading={loading}
                      emailByPersonHash={emailByPersonHash}
                      displayNameByAppId={displayNameByAppId}
                      onSendTest={handleTestNotify}
                    />
                    {pendingSendsEnabled && <PendingSends client={deliveryClient} />}
                    {deliveryLogEnabled && (
                      <DeliveryLog client={deliveryClient} deadFilterRequest={deadFilterRequest} />
                    )}
                  </>
                ),
              },
            ]}
          />
        ) : (
          <main className="app__main">
            {banner}
            {singlePageContent}
          </main>
        )}
      </div>
    </AppNamesContext.Provider>
  );
}

export default App;
