import { asRecord, isCount } from './held';
import type { PendingHealthDestination, PendingHealthSnapshot } from './types';

function parseDestination(value: unknown): PendingHealthDestination | null {
  const record = asRecord(value);
  if (record === null) {
    return null;
  }
  const { id, name, owner_app_id: ownerAppId, enabled, waiting_count: waitingCount, oldest_age_seconds: age } = record;
  if (
    !isCount(id) ||
    typeof name !== 'string' ||
    name === '' ||
    (ownerAppId !== null && typeof ownerAppId !== 'string') ||
    typeof enabled !== 'boolean' ||
    !isCount(waitingCount) ||
    !isCount(age)
  ) {
    return null;
  }
  return { id, name, appId: ownerAppId, enabled, waitingCount, oldestAgeSeconds: age };
}

/**
 * Validates delivery-api's `pending_health` block. Fails closed to null (no snapshot) when the value
 * is not a record, is not `available:true`, or any field is malformed. Unknown keys are ignored.
 */
export function parsePendingHealthBlock(value: unknown): PendingHealthSnapshot | null {
  const block = asRecord(value);
  if (block === null || block.available !== true || typeof block.stale !== 'boolean') {
    return null;
  }
  if (!Array.isArray(block.destinations) || !isCount(block.destinations_more)) {
    return null;
  }
  const destinations: PendingHealthDestination[] = [];
  for (const entry of block.destinations) {
    const destination = parseDestination(entry);
    if (destination === null) {
      return null;
    }
    destinations.push(destination);
  }
  return { stale: block.stale, destinations, more: block.destinations_more };
}
