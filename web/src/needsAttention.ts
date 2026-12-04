import { DEFAULT_DELIVERIES_LIMIT } from './api/deliveryClient';
import type {
  DeliverySummary,
  DestinationSummary,
  HeartbeatCheck,
  IdentityRequest,
  ReadinessResult,
} from './api/deliveryClient';
import type { AttentionKey } from './attentionKey';
import type { TabId } from './components/AppTabs';
import { rowStateOf } from './components/heartbeatRowState';

export type { AttentionKey };

export type AttentionState =
  | { status: 'loading' }
  | { status: 'unavailable' }
  | { status: 'ready'; count: number; capped: boolean }; // capped only ever true for 'dead'

export interface AttentionItem {
  key: AttentionKey;
  state: AttentionState;
}

export type AttentionSummary =
  | { kind: 'checking' }
  | { kind: 'attention'; needing: number; unavailable: number }
  | { kind: 'unavailableOnly'; unavailable: number }
  | { kind: 'clear' };

export type AttentionTone = 'fail' | 'warn' | 'neutral';

/** Requests an action is offered on: pending and of a recognised kind. */
export function pendingIdentityCount(requests: readonly IdentityRequest[]): number {
  return requests.filter((request) => request.status === 'pending' && request.kind !== 'unknown')
    .length;
}

/** Health destinations still waiting for a URL (business ones are filled by the app admin). */
export function waitingHealthCount(destinations: readonly DestinationSummary[]): number {
  return destinations.filter((destination) => destination.pending && destination.kind === 'health')
    .length;
}

/** Checks the Heartbeats tab shows with the Down pill. */
export function downCheckCount({
  checks,
  now,
}: {
  checks: readonly HeartbeatCheck[];
  now: number;
}): number {
  return checks.filter((check) => rowStateOf({ check, now }) === 'down').length;
}

/** Dead deliveries, capped when the list hit the request limit (more may exist). */
export function deadState(rows: readonly DeliverySummary[]): AttentionState {
  return {
    status: 'ready',
    count: rows.length,
    capped: rows.length === DEFAULT_DELIVERIES_LIMIT,
  };
}

/** The heartbeat checker is one item: stale counts 1. An absent wire field is
 *  already mapped to `stale: true` by the client, so no optional chain here. */
export function stalledState(result: ReadinessResult): AttentionState {
  if (result.kind === 'unavailable' || result.kind === 'unreachable') {
    return { status: 'unavailable' };
  }
  return { status: 'ready', count: result.heartbeatChecker.stale ? 1 : 0, capped: false };
}

export function summarizeAttention(items: readonly AttentionItem[]): AttentionSummary {
  if (items.some((item) => item.state.status === 'loading')) {
    return { kind: 'checking' };
  }
  let needing = 0;
  let unavailable = 0;
  for (const item of items) {
    if (item.state.status === 'unavailable') {
      unavailable += 1;
    } else if (item.state.status === 'ready' && item.state.count > 0) {
      needing += 1;
    }
  }
  if (needing > 0) {
    return { kind: 'attention', needing, unavailable };
  }
  if (unavailable > 0) {
    return { kind: 'unavailableOnly', unavailable };
  }
  return { kind: 'clear' };
}

export function attentionTone(item: AttentionItem): AttentionTone {
  if (item.state.status === 'loading') {
    return 'neutral';
  }
  if (item.state.status === 'unavailable') {
    return 'warn';
  }
  switch (item.key) {
    case 'down':
    case 'stalled':
    case 'dead':
      return 'fail';
    case 'pending':
    case 'unprovisioned':
    case 'waitingUrl':
      return 'warn';
  }
}

export function attentionTarget(key: AttentionKey): TabId {
  switch (key) {
    case 'down':
    case 'stalled':
      return 'heartbeats';
    case 'pending':
    case 'unprovisioned':
      return 'apps';
    case 'dead':
      return 'activity';
    case 'waitingUrl':
      return 'routing';
  }
}
