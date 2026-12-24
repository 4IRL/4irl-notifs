import { probeAccessFor, resolveExternalTargets } from './external';
import { buildNameResolver, formatDuration, formatSince, truncateContent } from './format';
import { decideHeld } from './held';
import { decideListOutage, fetchReason } from './list-outage';
import { decidePendingHealth, dropUnpostedAlerts, type OpenedAlert } from './pending-health';
import { PROBE_TIMEOUT_MS, discardBody, probeWithRetry } from './probe';
import { buildReport, pushReport } from './report';
import { readState, writeState } from './state';
import type { StateRead } from './state';
import { HARDCODED_TARGETS, externalTarget } from './targets';
import type { Env, ExternalTargetsOutcome, ProbeResult, ReportOutcome, TargetState, WatchdogState } from './types';

/** How many external targets are probed at once. */
export const EXTERNAL_PROBE_CONCURRENCY = 4;

/** The first run at or after this UTC hour on a new UTC date also posts the daily summary. */
export const SUMMARY_HOUR_UTC = 16;

const UNKNOWN_STATE_WARNING = '⚠️ Previous state unavailable, reporting all failing targets.';

const HARDCODED_IDS: ReadonlySet<string> = new Set(HARDCODED_TARGETS.map((target) => target.id));

interface Reconciled {
  next: WatchdogState;
  changeLines: string[];
}

/**
 * Compares this run's probe results with the previous state. A target with no prior record that is
 * down is reported as newly down; one that is up is recorded silently. A target that stays down
 * keeps its original `since` and `detail`, so a changing detail never causes a write by itself.
 */
function reconcile({
  previous,
  results,
  nowIso,
  nowMs,
  nameOf,
  untrustedIds,
  source,
}: {
  previous: WatchdogState | null;
  results: readonly ProbeResult[];
  nowIso: string;
  nowMs: number;
  nameOf: (id: string) => string;
  /** Flagged cache entries that were not probed: their prior state is carried forward unchanged. */
  untrustedIds: readonly string[];
  source: ExternalTargetsOutcome['source'];
}): Reconciled {
  const targets: Record<string, TargetState> = {};
  const changeLines: string[] = [];
  // With no list at all nothing external is probed: keep every prior external state so nothing flaps.
  const carried = new Set(untrustedIds);
  if (source === 'none') {
    for (const id of Object.keys(previous?.targets ?? {})) {
      if (!HARDCODED_IDS.has(id)) {
        carried.add(id);
      }
    }
  }
  for (const id of carried) {
    const prior = previous?.targets[id];
    if (prior !== undefined) {
      targets[id] = prior;
    }
  }
  for (const { id, verdict } of results) {
    const prior = previous?.targets[id];
    const named = nameOf(id);
    if (!verdict.ok) {
      if (prior?.status === 'down') {
        targets[id] = prior;
        continue;
      }
      const detail = verdict.detail ?? 'unknown failure';
      targets[id] = { status: 'down', since: nowIso, detail };
      changeLines.push(`🔴 **DOWN** ${named}: ${detail}`);
      continue;
    }
    if (prior?.status === 'up') {
      targets[id] = prior;
      continue;
    }
    targets[id] = { status: 'up', since: nowIso, detail: null };
    if (prior?.status === 'down') {
      const elapsed = formatDuration(nowMs - Date.parse(prior.since));
      changeLines.push(`🟢 **RECOVERED** ${named} after ${elapsed}`);
    }
  }
  return {
    next: { version: 1, targets, last_summary_date: previous?.last_summary_date ?? null },
    changeLines,
  };
}

/** The summary's stale-list line: only when this run used the cache or no list; names the fetch failure. */
function staleListLine({ source, httpStatus }: { source: ExternalTargetsOutcome['source']; httpStatus: number | null }): string | null {
  if (source === 'fresh') {
    return null;
  }
  const list = source === 'cache' ? 'the cached list' : 'no list';
  return `⚠️ External probe list is stale: using ${list} (fetch ${fetchReason(httpStatus)})`;
}

function summaryBlock({
  targets,
  nameOf,
  external,
  untrustedIds,
  specIds,
  outageSince,
  now,
}: {
  now: number;
  targets: Record<string, TargetState>;
  /** Resolves a target id to its Discord name from this run's specs; state stores no labels. */
  nameOf: (id: string) => string;
  external: { source: ExternalTargetsOutcome['source']; httpStatus: number | null; confirmedAt: number | null };
  untrustedIds: readonly string[];
  /** Ids of this run's external specs; carried-forward ids outside it (and the hardcoded ones) have no per-target line. */
  specIds: ReadonlySet<string>;
  /** `list_outage.since` (ISO), set whenever the list source is not fresh. */
  outageSince: string;
}): string {
  const untrusted = new Set(untrustedIds);
  const allEntries = Object.entries(targets);
  const entries = allEntries.filter(([id]) => !untrusted.has(id) && (HARDCODED_IDS.has(id) || specIds.has(id)));
  const unspecced = allEntries.filter(([id]) => !HARDCODED_IDS.has(id) && !specIds.has(id)).length;
  const notChecked = untrusted.size + unspecced;
  const upCount = entries.filter(([, state]) => state.status === 'up').length;
  const suffix = notChecked > 0 ? `, ${notChecked} not checked` : '';
  const lines = [`📋 Daily watchdog summary: ${upCount}/${entries.length} up${suffix}`];
  for (const [id, state] of entries) {
    const since = formatSince(state.since);
    const named = nameOf(id);
    lines.push(
      state.status === 'up'
        ? `🟢 ${named} up since ${since}`
        : `🔴 ${named} down since ${since}: ${state.detail ?? 'unknown failure'}`,
    );
  }
  const sinceText = formatSince(outageSince);
  const permission =
    external.confirmedAt === null
      ? 'Access permission never confirmed'
      : `Access permission last confirmed ${formatDuration(now - external.confirmedAt)} ago`;
  for (const id of untrustedIds) {
    lines.push(`⏸️ ${nameOf(id)} not checked: target list unavailable since ${sinceText}, ${permission}`);
  }
  if (unspecced > 0) {
    lines.push(
      `⏸️ ${unspecced} outside ${unspecced === 1 ? 'check' : 'checks'} not checked: target list unavailable since ${sinceText}`,
    );
  }
  const stale = staleListLine(external);
  if (stale !== null) {
    lines.push(stale);
  }
  return lines.join('\n');
}

/** Runs `task` over `items` with at most `limit` in flight; results keep the item order. */
async function runPool<Item, Result>({
  items,
  limit,
  task,
}: {
  items: readonly Item[];
  limit: number;
  task: (item: Item) => Promise<Result>;
}): Promise<Result[]> {
  const results: Result[] = new Array(items.length);
  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await task(items[index] as Item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** One message per run. Returns false on a non-2xx answer or a throw; the webhook URL is never logged. */
async function postToDiscord({ webhookUrl, content }: { webhookUrl: string; content: string }): Promise<boolean> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), PROBE_TIMEOUT_MS);
  try {
    const response = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: truncateContent(content), allowed_mentions: { parse: [] } }),
      signal: abort.signal,
    });
    await discardBody(response);
    if (!response.ok) {
      console.error(`watchdog: Discord post failed with HTTP ${response.status}`);
    }
    return response.ok;
  } catch (error) {
    console.error('watchdog: Discord post threw', error instanceof Error ? error.name : 'Error');
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function buildMessage({
  stateRead,
  outageLines,
  changeLines,
  heldLines,
  pendingHealthLines,
  summary,
}: {
  stateRead: StateRead;
  outageLines: readonly string[];
  changeLines: readonly string[];
  heldLines: readonly string[];
  pendingHealthLines: readonly string[];
  summary: string | null;
}): string | null {
  const sections: string[] = [];
  // First, so the end-of-post truncation can never cut away an outage alert whose `alerted` is persisted.
  // It is built within OUTAGE_SECTION_MAX_CHARS, which leaves the rest of the post to the sections below.
  if (outageLines.length > 0) {
    sections.push(outageLines.join('\n'));
  }
  if (changeLines.length > 0) {
    const header = stateRead.kind === 'unavailable' ? [UNKNOWN_STATE_WARNING] : [];
    sections.push([...header, ...changeLines].join('\n'));
  }
  if (heldLines.length > 0) {
    sections.push(heldLines.join('\n'));
  }
  if (pendingHealthLines.length > 0) {
    sections.push(pendingHealthLines.join('\n'));
  }
  if (summary !== null) {
    sections.push(summary);
  }
  return sections.length === 0 ? null : sections.join('\n\n');
}

/**
 * One cron run: probe every target while reading the state key once, work out what changed, post at
 * most one Discord message, then write the state at most once. If the Discord post fails the state
 * is not written, so the next run retries the same transitions and summary. If the KV read threw and
 * nothing was posted, the state is not written either.
 */
export async function runWatchdog({ env, now }: { env: Env; now: number }): Promise<void> {
  const webhookUrl = env.DISCORD_WEBHOOK_URL;
  if (!webhookUrl) {
    console.error('watchdog: DISCORD_WEBHOOK_URL is not configured; skipping this run');
    return;
  }
  if (!env.CF_ACCESS_CLIENT_ID || !env.CF_ACCESS_CLIENT_SECRET) {
    console.warn('watchdog: Cloudflare Access credentials are not configured; Access-protected probes will fail');
  }
  if (!env.WATCHDOG_REPORT_TOKEN) {
    console.warn('watchdog: WATCHDOG_REPORT_TOKEN is not configured; run reports will not be pushed');
  }
  for (const target of HARDCODED_TARGETS) {
    if (target.tokenSecret !== undefined && !env[target.tokenSecret]) {
      console.warn(`watchdog: ${target.tokenSecret} is not configured; target ${target.id} will fail`);
    }
  }

  const startedAt = Date.now();
  // The hardcoded probes are dispatched first and never wait on the list or the pool; the external
  // targets are probed once the list resolves (fetch or cache).
  const hardcodedPromise = Promise.all(HARDCODED_TARGETS.map((target) => probeWithRetry({ target, env, now })));
  const statePromise = readState(env.WATCHDOG_STATE);
  const externalPromise = resolveExternalTargets({ env, kv: env.WATCHDOG_STATE, now }).then(async (outcome) => {
    const allExternalTargets = outcome.targets.map((spec) =>
      externalTarget({
        spec,
        probeAccess: probeAccessFor({ spec, source: outcome.source, confirmedAt: outcome.confirmedAt, now, env }),
      }),
    );
    // An untrusted target (flagged in a cache too old to trust) is never fetched; it is reported as NOT CHECKED.
    const externalTargets = allExternalTargets.filter((target) => target.probeAccess !== 'untrusted');
    const untrustedIds = allExternalTargets.filter((target) => target.probeAccess === 'untrusted').map((target) => target.id);
    const missing = externalTargets.filter((target) => target.probeAccess === 'missing').length;
    if (missing > 0) {
      console.warn(`watchdog: probe access token not set flagged=${missing}`);
    }
    const results = await runPool({
      items: externalTargets,
      limit: EXTERNAL_PROBE_CONCURRENCY,
      task: (target) => probeWithRetry({ target, env, now }),
    });
    return { outcome, results, untrustedIds };
  });
  const [stateRead, hardcodedResults, external] = await Promise.all([statePromise, hardcodedPromise, externalPromise]);
  const results = [...hardcodedResults, ...external.results];

  const previous = stateRead.kind === 'loaded' ? stateRead.state : null;
  const nowIso = new Date(now).toISOString();
  const nameOf = buildNameResolver(
    new Map(
      external.outcome.targets.map((spec) => [spec.id, { label: spec.label, displayLabel: spec.displayLabel }] as const),
    ),
  );
  const { untrustedIds } = external;
  const { next, changeLines } = reconcile({
    previous,
    results,
    nowIso,
    nowMs: now,
    nameOf,
    untrustedIds,
    source: external.outcome.source,
  });

  let listOutageStatus: 'skipped' | 'none' | 'pending' | 'alerted' = 'skipped';
  let discord: 'none' | 'posted' | 'failed' = 'none';
  let heldStatus: 'none' | 'absent' | 'ok' | 'stale' = 'none';
  let pendingHealthStatus: 'none' | 'absent' | 'ok' | 'stale' = 'none';
  let kvWrite: 'skipped' | 'unchanged' | 'written' | 'failed' = 'skipped';
  try {
    const today = nowIso.slice(0, 10);
    // The summary is only decided on a run that could read the state: with an unreadable state the
    // last summary date is unknown and the summary would otherwise repeat on every run after 16:00.
    const summaryDue =
      stateRead.kind === 'loaded' &&
      new Date(now).getUTCHours() >= SUMMARY_HOUR_UTC &&
      next.last_summary_date !== today;
    if (summaryDue) {
      next.last_summary_date = today;
    }

    // Held alerts are only decided on a loaded state, for the same reason as the summary: an
    // unreadable state would otherwise re-alert on every run.
    let heldLines: string[] = [];
    if (stateRead.kind === 'loaded') {
      const snapshot = results.find((result) => result.id === 'delivery-api')?.held;
      if (snapshot === undefined) {
        heldStatus = 'absent';
      } else if (snapshot.stale) {
        heldStatus = 'stale';
      } else {
        heldStatus = 'ok';
      }
      const decision = decideHeld({
        previous: stateRead.state?.held,
        snapshot,
        nowIso,
        nowMs: now,
        today,
        hourUtc: new Date(now).getUTCHours(),
        reminderHourUtc: SUMMARY_HOUR_UTC,
      });
      heldLines = decision.lines;
      if (decision.next !== undefined) {
        next.held = decision.next;
      }
    }

    // Pending-health alerts follow the same rule: decided only on a loaded state.
    let pendingHealthLines: string[] = [];
    let openedAlerts: OpenedAlert[] = [];
    if (stateRead.kind === 'loaded') {
      const snapshot = results.find((result) => result.id === 'delivery-api')?.pendingHealth;
      if (snapshot === undefined) {
        pendingHealthStatus = 'absent';
      } else {
        pendingHealthStatus = snapshot.stale ? 'stale' : 'ok';
      }
      const decision = decidePendingHealth({
        previous: stateRead.state?.pending_health,
        snapshot,
        nowIso,
        nowMs: now,
      });
      pendingHealthLines = decision.lines;
      openedAlerts = decision.opened;
      if (decision.next !== undefined) {
        next.pending_health = decision.next;
      }
    }

    // The target-list outage follows the same rule: decided only on a loaded state.
    let outageLines: string[] = [];
    if (stateRead.kind === 'loaded') {
      const decision = decideListOutage({
        previous: stateRead.state?.list_outage,
        outcome: external.outcome,
        untrustedIds,
        now,
        nameOf,
      });
      outageLines = decision.lines;
      listOutageStatus = decision.status;
      if (decision.next !== undefined) {
        next.list_outage = decision.next;
      }
    }

    const builtContent = buildMessage({
      stateRead,
      outageLines,
      changeLines,
      heldLines,
      pendingHealthLines,
      summary: summaryDue
        ? summaryBlock({
            targets: next.targets,
            nameOf,
            external: {
              source: external.outcome.source,
              httpStatus: external.outcome.httpStatus,
              confirmedAt: external.outcome.confirmedAt,
            },
            untrustedIds,
            specIds: new Set(external.outcome.targets.map((spec) => spec.id)),
            outageSince: next.list_outage?.since ?? nowIso,
            now,
          })
        : null,
    });
    // Cut here (postToDiscord's own cut is then a no-op) so a pending-health entry opened this run is
    // only stored when its alert line is in the posted text; a cut line is re-alerted on the next run.
    const content = builtContent === null ? null : truncateContent(builtContent);
    if (content !== null && openedAlerts.length > 0) {
      const kept = dropUnpostedAlerts({ state: next.pending_health, opened: openedAlerts, postedContent: content });
      if (kept === undefined) {
        delete next.pending_health;
      } else {
        next.pending_health = kept;
      }
    }
    if (content !== null) {
      const posted = await postToDiscord({ webhookUrl, content });
      discord = posted ? 'posted' : 'failed';
      if (!posted) {
        return;
      }
    } else if (stateRead.kind === 'unavailable' && stateRead.reason === 'read_failed') {
      // A transient KV read failure with nothing to post: `next` was reconciled against no previous
      // state, so writing it would reset last_summary_date and every up target's `since`.
      return;
    }

    const serialized = JSON.stringify(next);
    if (stateRead.kind === 'loaded' && stateRead.raw === serialized) {
      kvWrite = 'unchanged';
    } else {
      kvWrite = (await writeState({ kv: env.WATCHDOG_STATE, serialized })) ? 'written' : 'failed';
    }
  } finally {
    // Last outbound call of the run, and on every path (including both early returns), so a Discord
    // or KV outage does not blank the admin card. pushReport never throws and is bounded by its timeout.
    let report: ReportOutcome = 'skipped';
    if (results.length > 0) {
      report = await pushReport({ env, report: buildReport({ results, now }) });
    }
    const states = Object.values(next.targets);
    const downCount = states.filter((state) => state.status === 'down').length;
    // pending_alerts counts next.pending_health, which is only carried over when KV state loaded, so it is 0 on an unreadable-state run (paired with pending_health=none).
    console.log(
      `watchdog: run state=${stateRead.kind === 'loaded' ? 'loaded' : stateRead.reason} ` +
        `up=${states.length - downCount} down=${downCount} transitions=${changeLines.length} ` +
        `discord=${discord} kv_write=${kvWrite} duration_ms=${Date.now() - startedAt} ` +
        `held=${heldStatus} held_alert=${next.held === undefined ? 'closed' : 'open'} ` +
        `pending_health=${pendingHealthStatus} pending_alerts=${Object.keys(next.pending_health ?? {}).length} ` +
        `report=${report} external=${external.results.length} external_source=${external.outcome.source} ` +
        `list_outage=${listOutageStatus} not_checked=${untrustedIds.length}`,
    );
  }
}
