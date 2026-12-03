import { formatDuration, sanitiseLine } from './format';
import { asRecord, isCount } from './held';
import type { PendingHealthDestination, PendingHealthSnapshot, PendingHealthState } from './types';

export const PENDING_HEALTH_ALERT_AGE_SECONDS = 3600;
export const PENDING_HEALTH_ALERTS_PER_RUN = 5;
export const PENDING_HEALTH_NAME_MAX = 40;

const MS_PER_SECOND = 1000;
const UNNAMED_DESTINATION = '(unnamed)';
const ALERT_PREFIX = '🟠 **PENDING HEALTH**';
const CLEARED_PREFIX = '🟢 **PENDING HEALTH CLEARED**';

/** A destination whose alert opened this run, with the exact line that announces it. */
export interface OpenedAlert {
  id: number;
  line: string;
}

function cleanName(text: string): string {
  return sanitiseLine({ text, maxLength: PENDING_HEALTH_NAME_MAX, fallback: UNNAMED_DESTINATION });
}

function alertLine(destination: PendingHealthDestination): string {
  const owner = destination.appId === null ? 'operator' : `\`${cleanName(destination.appId)}\``;
  const disabled = destination.enabled ? '' : ' (disabled)';
  const noun = destination.waitingCount === 1 ? 'message' : 'messages';
  const age = formatDuration(destination.oldestAgeSeconds * MS_PER_SECOND);
  return (
    `${ALERT_PREFIX} \`${cleanName(destination.name)}\`${disabled} from ${owner}: ` +
    `${destination.waitingCount} ${noun} waiting for a webhook URL, oldest ${age}`
  );
}

/**
 * Pure pending-health decision. Opens an alert (at most PENDING_HEALTH_ALERTS_PER_RUN per run, only
 * for destinations named in a line) once a listed destination's oldest waiting age exceeds the
 * threshold, keeps it quiet while the destination stays listed, and closes it on a fresh, untruncated
 * snapshot that no longer lists it. A stale or truncated snapshot never closes an alert.
 */
export function decidePendingHealth({
  previous,
  snapshot,
  nowIso,
  nowMs,
}: {
  previous: PendingHealthState | undefined;
  snapshot: PendingHealthSnapshot | undefined;
  nowIso: string;
  nowMs: number;
}): { next: PendingHealthState | undefined; lines: string[]; opened: OpenedAlert[] } {
  if (snapshot === undefined) {
    return { next: previous, lines: [], opened: [] };
  }
  const open = previous ?? {};
  const listed = new Set(snapshot.destinations.map((destination) => String(destination.id)));
  const canClear = !snapshot.stale && snapshot.more === 0;
  const lines: string[] = [];
  const entries = new Map<number, { alert_since: string; name: string }>();
  let clearedCount = 0;

  for (const [key, entry] of Object.entries(open)) {
    if (listed.has(key) || !canClear) {
      entries.set(Number(key), entry);
      continue;
    }
    clearedCount += 1;
    if (clearedCount <= PENDING_HEALTH_ALERTS_PER_RUN) {
      const elapsed = formatDuration(nowMs - Date.parse(entry.alert_since));
      lines.push(`${CLEARED_PREFIX} \`${cleanName(entry.name)}\` no longer has messages waiting (filled, expired or removed) (open ${elapsed})`);
    }
  }
  if (clearedCount > PENDING_HEALTH_ALERTS_PER_RUN) {
    lines.push(`…and ${clearedCount - PENDING_HEALTH_ALERTS_PER_RUN} more pending health destinations cleared`);
  }

  const candidates = snapshot.destinations.filter(
    (destination) =>
      destination.oldestAgeSeconds > PENDING_HEALTH_ALERT_AGE_SECONDS && !Object.hasOwn(open, String(destination.id)),
  );
  const named = candidates.slice(0, PENDING_HEALTH_ALERTS_PER_RUN);
  const opened: OpenedAlert[] = [];
  for (const destination of named) {
    const line = alertLine(destination);
    entries.set(destination.id, { alert_since: nowIso, name: destination.name });
    lines.push(line);
    opened.push({ id: destination.id, line });
  }
  const overCap = candidates.length - named.length;
  if (overCap > 0) {
    lines.push(`…and ${overCap} more pending health destinations`);
  }

  if (entries.size === 0) {
    return { next: undefined, lines, opened };
  }
  const next: PendingHealthState = {};
  for (const id of [...entries.keys()].sort((left, right) => left - right)) {
    next[String(id)] = entries.get(id) as { alert_since: string; name: string };
  }
  return { next, lines, opened };
}

/**
 * Drops the entries opened this run whose alert line is not in the posted content (cut by the Discord
 * length limit), so a destination is never stored open without having been alerted; it is re-alerted
 * on the next run. Entries that were already open and recovery handling are left unchanged. Returns
 * undefined when no entry remains.
 */
export function dropUnpostedAlerts({
  state,
  opened,
  postedContent,
}: {
  state: PendingHealthState | undefined;
  opened: readonly OpenedAlert[];
  postedContent: string;
}): PendingHealthState | undefined {
  if (state === undefined || opened.length === 0) {
    return state;
  }
  // Count whole-line matches so two identical alert lines are each matched by one posted line.
  const postedCounts = new Map<string, number>();
  for (const postedLine of postedContent.split('\n')) {
    postedCounts.set(postedLine, (postedCounts.get(postedLine) ?? 0) + 1);
  }
  const kept: PendingHealthState = { ...state };
  for (const { id, line } of opened) {
    const remaining = postedCounts.get(line) ?? 0;
    if (remaining > 0) {
      postedCounts.set(line, remaining - 1);
    } else {
      delete kept[String(id)];
    }
  }
  return Object.keys(kept).length === 0 ? undefined : kept;
}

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
    if (!destinations.some((existing) => existing.id === destination.id)) {
      destinations.push(destination);
    }
  }
  return { stale: block.stale, destinations, more: block.destinations_more };
}
