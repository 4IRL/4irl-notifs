import type { HeldState, ListOutageState, PendingHealthEntry, PendingHealthState, TargetState, WatchdogState } from './types';

export const STATE_KEY = 'state';

export type StateRead =
  /** `state` is null when nothing is stored yet (first run). `raw` is what was read, for change detection. */
  | { kind: 'loaded'; state: WatchdogState | null; raw: string | null }
  /** `read_failed`: the KV read threw. `invalid`: the stored value is not a valid state document. */
  | { kind: 'unavailable'; reason: 'read_failed' | 'invalid' };

export function emptyState(): WatchdogState {
  return { version: 1, targets: {}, last_summary_date: null };
}

function isTargetState(value: unknown): value is TargetState {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    (candidate.status === 'up' || candidate.status === 'down') &&
    typeof candidate.since === 'string' &&
    !Number.isNaN(Date.parse(candidate.since)) &&
    (candidate.detail === null || typeof candidate.detail === 'string')
  );
}

const HELD_MALFORMED_WARNING = 'watchdog: stored held state is malformed, dropping it';
const PENDING_HEALTH_MALFORMED_WARNING = 'watchdog: stored pending_health state is malformed, dropping the bad part';
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function isParseableTimestamp(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value));
}

/** A `YYYY-MM-DD` that is a real calendar date (rejects roll-overs such as 2026-02-30). */
function isRealDate(value: string): boolean {
  const parsed = Date.parse(value);
  return !Number.isNaN(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
}

function isHeldState(value: unknown): value is HeldState {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    isParseableTimestamp(candidate.alert_since) &&
    typeof candidate.last_reminder_date === 'string' &&
    ISO_DATE_PATTERN.test(candidate.last_reminder_date) &&
    isRealDate(candidate.last_reminder_date) &&
    (candidate.zero_seen_at === null || isParseableTimestamp(candidate.zero_seen_at))
  );
}

const LIST_OUTAGE_MALFORMED_WARNING = 'watchdog: state list_outage malformed, dropping it';
const PROBE_ID_PATTERN = /^probe-[1-9]\d*$/;

function isListOutageState(value: unknown): value is ListOutageState {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    isParseableTimestamp(candidate.since) &&
    typeof candidate.alerted === 'boolean' &&
    Array.isArray(candidate.not_checked) &&
    candidate.not_checked.every((id) => typeof id === 'string' && PROBE_ID_PATTERN.test(id))
  );
}

const POSITIVE_INTEGER_KEY = /^[1-9]\d*$/;

/** Keeps the valid entries of a stored `pending_health` record (ascending id order); undefined when none is left. */
function parsePendingHealthState(value: unknown): PendingHealthState | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    console.warn(PENDING_HEALTH_MALFORMED_WARNING);
    return undefined;
  }
  const valid: Array<[number, PendingHealthEntry]> = [];
  for (const [key, entry] of Object.entries(value)) {
    const candidate = typeof entry === 'object' && entry !== null ? (entry as Record<string, unknown>) : null;
    if (
      !POSITIVE_INTEGER_KEY.test(key) ||
      !Number.isSafeInteger(Number(key)) ||
      candidate === null ||
      !isParseableTimestamp(candidate.alert_since) ||
      typeof candidate.name !== 'string'
    ) {
      console.warn(PENDING_HEALTH_MALFORMED_WARNING);
      continue;
    }
    valid.push([Number(key), { alert_since: candidate.alert_since, name: candidate.name }]);
  }
  if (valid.length === 0) {
    return undefined;
  }
  valid.sort((left, right) => left[0] - right[0]);
  const result: PendingHealthState = {};
  for (const [id, entry] of valid) {
    result[String(id)] = entry;
  }
  return result;
}

/** Parses a stored state document; returns null for anything that is not a valid version-1 state. */
export function parseState(raw: string): WatchdogState | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return null;
  }
  const candidate = parsed as Record<string, unknown>;
  if (candidate.version !== 1) {
    return null;
  }
  const summaryDate = candidate.last_summary_date;
  if (summaryDate !== null && typeof summaryDate !== 'string') {
    return null;
  }
  const rawTargets = candidate.targets;
  if (typeof rawTargets !== 'object' || rawTargets === null) {
    return null;
  }
  const targets: Record<string, TargetState> = {};
  for (const [id, value] of Object.entries(rawTargets)) {
    if (!isTargetState(value)) {
      return null;
    }
    targets[id] = { status: value.status, since: value.since, detail: value.detail };
  }
  const state: WatchdogState = { version: 1, targets, last_summary_date: summaryDate };
  if (candidate.held !== undefined) {
    if (isHeldState(candidate.held)) {
      const { alert_since, last_reminder_date, zero_seen_at } = candidate.held;
      state.held = { alert_since, last_reminder_date, zero_seen_at };
    } else {
      console.warn(HELD_MALFORMED_WARNING);
    }
  }
  if (candidate.pending_health !== undefined) {
    const pendingHealth = parsePendingHealthState(candidate.pending_health);
    if (pendingHealth !== undefined) {
      state.pending_health = pendingHealth;
    }
  }
  if (candidate.list_outage !== undefined) {
    if (isListOutageState(candidate.list_outage)) {
      const { since, alerted, not_checked } = candidate.list_outage;
      state.list_outage = { since, alerted, not_checked: [...not_checked] };
    } else {
      console.warn(LIST_OUTAGE_MALFORMED_WARNING);
    }
  }
  return state;
}

/** Exactly one `get` per run. A throw or an unparseable value is reported as unavailable. */
export async function readState(kv: KVNamespace): Promise<StateRead> {
  let raw: string | null;
  try {
    raw = await kv.get(STATE_KEY);
  } catch (error) {
    console.error('watchdog: KV state read failed', error instanceof Error ? error.name : 'Error');
    return { kind: 'unavailable', reason: 'read_failed' };
  }
  if (raw === null) {
    return { kind: 'loaded', state: null, raw: null };
  }
  const state = parseState(raw);
  if (state === null) {
    console.error('watchdog: stored state is not a valid version-1 document');
    return { kind: 'unavailable', reason: 'invalid' };
  }
  return { kind: 'loaded', state, raw };
}

/** A failed write is logged and never propagated (the post, if any, has already gone out); returns whether it succeeded. */
export async function writeState({ kv, serialized }: { kv: KVNamespace; serialized: string }): Promise<boolean> {
  try {
    await kv.put(STATE_KEY, serialized);
    return true;
  } catch (error) {
    console.error('watchdog: KV state write failed', error instanceof Error ? error.name : 'Error');
    return false;
  }
}
