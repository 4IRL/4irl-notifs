import { useState } from 'react';
import type { JSX } from 'react';

import type { DeliveryApiClient, DestinationSummary } from '../api/deliveryClient';
import type { KnownApps } from '../knownApps';
import { DestinationsSection } from './DestinationsSection';
import { RoutesSection } from './RoutesSection';
import type { DestinationsLoadState } from './RoutesSection';

interface DeliveryRegistryProps {
  client: DeliveryApiClient;
  /** The destinations list from App's `useDestinations`, shared with Heartbeats. */
  destinationsState: DestinationsLoadState;
  destinationsError: string | null;
  reloadDestinations: () => Promise<boolean>;
  latestDestinations: () => DestinationSummary[];
  /** The apps the operator can pick for an "Also usable by" share; absent means none known. */
  knownApps?: KnownApps;
  /** Bumped by App when the server-side registry may have changed (an app was removed). */
  refreshSignal?: number;
}

/**
 * Destinations and Routes of the Routing tab. Both read the one shared
 * destinations list; Routes refetch after a destination delete, since delete
 * cascades to routes.
 */
export function DeliveryRegistry({
  client,
  destinationsState,
  destinationsError,
  reloadDestinations,
  latestDestinations,
  knownApps,
  refreshSignal = 0,
}: DeliveryRegistryProps): JSX.Element {
  const [routesRefresh, setRoutesRefresh] = useState(0);

  return (
    <>
      <DestinationsSection
        client={client}
        state={destinationsState}
        errorMessage={destinationsError}
        reload={reloadDestinations}
        latestDestinations={latestDestinations}
        knownApps={knownApps}
        onDestinationDeleted={() => setRoutesRefresh((tick) => tick + 1)}
      />
      <RoutesSection
        client={client}
        destinationsState={destinationsState}
        refreshSignal={routesRefresh + refreshSignal}
      />
    </>
  );
}
