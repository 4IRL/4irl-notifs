import type { DestinationSummary } from '../api/deliveryClient';
import { strings } from '../strings';
import { hasUnreadableSecrets } from './destinationFields';
import { ownerDeleteNoteOf } from './ownership';

export const WAITING_HEADING_KEY = 'waiting-heading';
export const WAITING_URL_PREFIX = 'waiting-url:';
export const WAITING_DELETE_PREFIX = 'waiting-delete:';
/** The `rowErrors` key of a delete started from the Waiting list (the table uses the bare name). */
export const WAITING_ERROR_PREFIX = 'waiting:';

/** Whether the Waiting row offers a Set URL control (so its `waiting-url:` key is registered). */
export function canSetUrlOf(destination: DestinationSummary): boolean {
  return destination.type !== 'ntfy' && !hasUnreadableSecrets(destination.secrets);
}

function waitingAtOf(destination: DestinationSummary): number | null {
  if (destination.oldestWaitingAt === null) {
    return null;
  }
  const at = Date.parse(destination.oldestWaitingAt);
  return Number.isNaN(at) ? null : at;
}

/**
 * The destinations still waiting for a URL (the `pending` boolean, never `state`), oldest waiting
 * message first: a row with nothing waiting sorts last, ties by name.
 */
export function waitingDestinationsOf(destinations: DestinationSummary[]): DestinationSummary[] {
  return destinations
    .filter((destination) => destination.pending)
    .sort((left, right) => {
      const leftAt = waitingAtOf(left);
      const rightAt = waitingAtOf(right);
      if (leftAt !== null && rightAt !== null && leftAt !== rightAt) {
        return leftAt - rightAt;
      }
      if ((leftAt === null) !== (rightAt === null)) {
        return leftAt === null ? 1 : -1;
      }
      return left.name.localeCompare(right.name);
    });
}

/**
 * The notice of every destination delete confirm (table and Waiting list alike): the owner note,
 * then the approximate count of waiting messages the delete discards. Undefined when neither
 * applies.
 */
export function deleteConfirmNotice(destination: DestinationSummary): string | undefined {
  const parts: string[] = [];
  const ownerNote = ownerDeleteNoteOf(destination);
  if (ownerNote !== null) {
    parts.push(ownerNote);
  }
  if (destination.waitingCount > 0) {
    parts.push(strings.deleteWaitingNotice({ count: destination.waitingCount }));
  }
  return parts.length === 0 ? undefined : parts.join(' ');
}
