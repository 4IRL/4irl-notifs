import type { DeliveryApiClient } from './api/deliveryClient';
import { DeliveryStatusCard } from './components/DeliveryStatusCard';
import type { HeldCounts } from './heldCounts';
import { useReadiness } from './hooks/useReadiness';

const READY_EMPTY: HeldCounts = { status: 'ready', byApp: new Map(), unassignedTotal: 0 };

/**
 * Test host for the status card: drives it through `useReadiness` the way App
 * does (loads on mount, reloads only on Refresh). Held defaults to a ready, empty snapshot.
 */
export function StatusCardHost({
  client,
  held = READY_EMPTY,
  onRefreshHeld = () => undefined,
}: {
  client: DeliveryApiClient;
  held?: HeldCounts;
  onRefreshHeld?: () => void;
}) {
  const readiness = useReadiness({
    client,
    consumers: { statusCard: true, heartbeatChecker: false },
    started: true,
  });
  return (
    <DeliveryStatusCard
      result={readiness.result}
      loadedAt={readiness.loadedAt}
      onReload={() => void readiness.reload({ quiet: false })}
      held={held}
      onRefreshHeld={onRefreshHeld}
    />
  );
}
