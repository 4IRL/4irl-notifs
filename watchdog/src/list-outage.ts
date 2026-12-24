import { formatDuration } from './format';
import { STATUS_OK } from './probe';
import type { ExternalTargetsOutcome, ListOutageState } from './types';

/** The alert fires once the outage has lasted this long (the second consecutive failed run). */
export const LIST_OUTAGE_ALERT_AFTER_MS = 5 * 60_000;

/** Fixed share of the post for the whole outage section, header lines included. */
export const OUTAGE_SECTION_MAX_CHARS = 800;

/** Most sites any bullet list shows before `+N more`. */
export const MAX_BULLETS = 8;

/** Why the list fetch failed, worded for a Discord line. */
export function fetchReason(httpStatus: number | null): string {
  if (httpStatus === STATUS_OK) {
    return 'returned an invalid list';
  }
  if (httpStatus !== null) {
    return `failed with HTTP ${httpStatus}`;
  }
  return 'got no response';
}

export interface ListOutageDecision {
  /** The `list_outage` block to store; undefined means omit it. */
  next: ListOutageState | undefined;
  /** The outage section's lines (header lines first, then bullets); empty when nothing is posted. */
  lines: string[];
  /** For the run line. */
  status: 'none' | 'pending' | 'alerted';
}

/** Header lines are kept whole; bullets are cut by count (8) and by the section's remaining characters. */
function bulletLines({ names, headerChars }: { names: readonly string[]; headerChars: number }): string[] {
  const budget = OUTAGE_SECTION_MAX_CHARS - headerChars;
  const bullets = names.map((name) => `• ${name}`);
  const moreLine = (hidden: number): string => `• +${hidden} more`;
  let shown = 0;
  let used = 0;
  while (shown < bullets.length && shown < MAX_BULLETS) {
    const cost = 1 + (bullets[shown] as string).length;
    if (used + cost > budget) {
      break;
    }
    used += cost;
    shown += 1;
  }
  // Make room for the `+N more` line, dropping shown bullets as needed.
  while (shown > 0 && shown < bullets.length && used + 1 + moreLine(bullets.length - shown).length > budget) {
    shown -= 1;
    used -= 1 + (bullets[shown] as string).length;
  }
  const lines = bullets.slice(0, shown);
  if (shown < bullets.length) {
    lines.push(moreLine(bullets.length - shown));
  }
  return lines;
}

function section({ headers, names }: { headers: string[]; names: readonly string[] }): string[] {
  const headerChars = headers.reduce((total, header) => total + header.length + 1, 0);
  return [...headers, ...bulletLines({ names, headerChars })];
}

function utcClock(iso: string): string {
  return `${iso.slice(11, 16)} UTC`;
}

function confirmedAge({ confirmedAt, now }: { confirmedAt: number | null; now: number }): string | null {
  return confirmedAt === null ? null : `${formatDuration(now - confirmedAt)} ago`;
}

function unavailableLine({ since, outcome, now }: { since: string; outcome: ExternalTargetsOutcome; now: number }): string {
  const age = confirmedAge({ confirmedAt: outcome.confirmedAt, now });
  let using = 'no saved list, outside checks paused';
  if (outcome.source === 'cache') {
    using = age === null ? 'using the saved list (confirmation time unknown)' : `using the saved list confirmed ${age}`;
  }
  return `⚠️ **TARGET LIST UNAVAILABLE** since ${utcClock(since)} (fetch ${fetchReason(outcome.httpStatus)}): ${using}`;
}

/**
 * Decides the target-list outage alert, the NOT CHECKED announcement and the BACK line. Pure; the
 * only writer of `list_outage`. `untrustedIds` are this run's flagged cache entries that were not
 * probed. A single failed run posts nothing; the alert falls due on the second consecutive one.
 */
export function decideListOutage({
  previous,
  outcome,
  untrustedIds,
  now,
  nameOf,
}: {
  previous: ListOutageState | undefined;
  outcome: ExternalTargetsOutcome;
  untrustedIds: readonly string[];
  now: number;
  nameOf: (id: string) => string;
}): ListOutageDecision {
  if (outcome.source === 'fresh') {
    if (previous === undefined || !previous.alerted) {
      return { next: undefined, lines: [], status: 'none' };
    }
    const specIds = new Set(outcome.targets.map((spec) => spec.id));
    const back = previous.not_checked.filter((id) => specIds.has(id));
    const duration = formatDuration(now - Date.parse(previous.since));
    if (back.length === 0) {
      return { next: undefined, lines: [`✅ **TARGET LIST BACK** after ${duration}`], status: 'none' };
    }
    const header = `✅ **TARGET LIST BACK** after ${duration}; checking these Access sites again:`;
    return { next: undefined, lines: section({ headers: [header], names: back.map(nameOf) }), status: 'none' };
  }

  const nowIso = new Date(now).toISOString();
  if (previous === undefined) {
    return { next: { since: nowIso, alerted: false, not_checked: [] }, lines: [], status: 'pending' };
  }
  if (!previous.alerted) {
    if (now - Date.parse(previous.since) < LIST_OUTAGE_ALERT_AFTER_MS) {
      return { next: previous, lines: [], status: 'pending' };
    }
    const headers = [unavailableLine({ since: previous.since, outcome, now })];
    if (untrustedIds.length > 0) {
      const age = confirmedAge({ confirmedAt: outcome.confirmedAt, now });
      headers.push(
        age === null ? 'Not checked, Access permission never confirmed:' : `Not checked, Access permission last confirmed ${age}:`,
      );
    }
    return {
      next: { since: previous.since, alerted: true, not_checked: [...untrustedIds] },
      lines: section({ headers, names: untrustedIds.map(nameOf) }),
      status: 'alerted',
    };
  }

  const known = new Set(previous.not_checked);
  const added = untrustedIds.filter((id) => !known.has(id));
  if (added.length === 0) {
    return { next: previous, lines: [], status: 'alerted' };
  }
  const age = confirmedAge({ confirmedAt: outcome.confirmedAt, now });
  const plural = added.length === 1;
  const sites = plural ? '1 Access site' : `${added.length} Access sites`;
  const confirmed = age === null ? '(never confirmed)' : `(last confirmed ${age})`;
  const header =
    `⏸️ **NOT CHECKED** ${sites}: delivery-api's target list has been unavailable since ${utcClock(previous.since)} ` +
    `(fetch ${fetchReason(outcome.httpStatus)}), so the watchdog can't confirm ${plural ? 'it is' : 'they are'} still allowed the Access token ${confirmed}`;
  return {
    next: { since: previous.since, alerted: true, not_checked: [...previous.not_checked, ...added] },
    lines: section({ headers: [header], names: added.map(nameOf) }),
    status: 'alerted',
  };
}
