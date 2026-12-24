/** Bindings of the watchdog Worker. The secrets are optional so a missing one is detectable at runtime. */
export interface Env {
  WATCHDOG_STATE: KVNamespace;
  DISCORD_WEBHOOK_URL?: string;
  CF_ACCESS_CLIENT_ID?: string;
  CF_ACCESS_CLIENT_SECRET?: string;
  /** Deep-health token for urls4irl `/health/deep`; equal to urls4irl's prod `HEALTH_CHECK_TOKEN`. */
  HEALTH_TOKEN_URLS4IRL?: string;
  /** Bearer token for delivery-api `POST /v1/watchdog/report`; equal to its `DELIVERY_WATCHDOG_REPORT_TOKEN`. */
  WATCHDOG_REPORT_TOKEN?: string;
  /** Dedicated Cloudflare Access service token id for outside-probed Access apps; never the notifs-watchdog pair. */
  CF_ACCESS_PROBE_CLIENT_ID?: string;
  /** Secret of the dedicated Access service token (see `CF_ACCESS_PROBE_CLIENT_ID`). */
  CF_ACCESS_PROBE_CLIENT_SECRET?: string;
  /** Pause before the single retry of a failed probe, in ms. Unset, empty, invalid or above 60000 means 30000; tests set 0. */
  PROBE_RETRY_DELAY_MS?: string;
}

/** One target of the run summary pushed to delivery-api (wire format, snake_case). */
export interface ReportTarget {
  id: string;
  ok: boolean;
  detail: string | null;
  http_status: number | null;
  duration_ms: number;
}

/** The body of `POST /v1/watchdog/report`. */
export interface WatchdogReport {
  run_at: string;
  targets: ReportTarget[];
}

export type ReportOutcome = 'pushed' | 'failed' | 'skipped';

export type TargetStatus = 'up' | 'down';

/** Last-known state of one probe target. */
export interface TargetState {
  status: TargetStatus;
  /** ISO timestamp of the last status change (or of the first observation). */
  since: string;
  /** Failure detail while down; null while up. */
  detail: string | null;
}

/** The single KV document stored under STATE_KEY. */
export interface WatchdogState {
  version: 1;
  targets: Record<string, TargetState>;
  /** UTC date (YYYY-MM-DD) of the last daily summary that was posted. */
  last_summary_date: string | null;
  /** Present only while a held-message alert is open; omitted (never null) otherwise. */
  held?: HeldState;
  /** Open pending-health alerts keyed by destination id; omitted (never null or empty) when none is open. */
  pending_health?: PendingHealthState;
  /** Present only while the external target list is unavailable (source is not fresh); omitted (never null) otherwise. */
  list_outage?: ListOutageState;
}

/** An open target-list outage. */
export interface ListOutageState {
  /** ISO timestamp of the first failed run. */
  since: string;
  /** Whether the TARGET LIST UNAVAILABLE alert has been posted. */
  alerted: boolean;
  /** Target ids announced NOT CHECKED during this outage (always every id, never capped). */
  not_checked: string[];
}

/** One open pending-health alert. */
export interface PendingHealthEntry {
  /** ISO timestamp of the run that named the destination in an alert. */
  alert_since: string;
  /** Destination name at alert time, used for the recovery line. */
  name: string;
}

export type PendingHealthState = Record<string, PendingHealthEntry>;

/** An open held-message alert. */
export interface HeldState {
  /** ISO timestamp of the first alert. */
  alert_since: string;
  /** UTC date (YYYY-MM-DD) of the last reminder posted (or the date that suppresses one). */
  last_reminder_date: string;
  /** ISO timestamp of the first run of the current all-zero streak; null when not counting. */
  zero_seen_at: string | null;
}

export interface HeldApp {
  appId: string;
  count: number;
}

/** The validated in-memory form of one probe's `held` block from delivery-api `/readyz`. */
export interface HeldSnapshot {
  /** delivery-api could not refresh the counts (block.stale === true). */
  stale: boolean;
  /** Held app messages (block.messages.count; 0 when absent). */
  messages: number;
  /** Age in seconds of the oldest held message; null when none or unknown. */
  oldestAgeSeconds: number | null;
  /** Heartbeat alerts waiting for a destination (block.unassigned_alerts.count; 0 when absent). */
  unassigned: number;
  apps: HeldApp[];
  /** Apps beyond the capped `apps` list. */
  appsMore: number;
}

/** One health destination with no webhook URL yet and messages waiting for it. */
export interface PendingHealthDestination {
  id: number;
  name: string;
  /** Owning app id; null for an operator-owned destination. */
  appId: string | null;
  enabled: boolean;
  waitingCount: number;
  oldestAgeSeconds: number;
}

/** The validated in-memory form of one probe's `pending_health` block from delivery-api `/readyz`. */
export interface PendingHealthSnapshot {
  /** delivery-api could not refresh the block (block.stale === true). */
  stale: boolean;
  destinations: PendingHealthDestination[];
  /** Qualifying destinations beyond the capped list. */
  more: number;
}

export interface ProbeVerdict {
  ok: boolean;
  /** Human-readable failure detail; null when ok. */
  detail: string | null;
  /** Waiting-health destinations, set only by the delivery-api evaluator for an HTTP 200 body with a valid block. */
  pendingHealth?: PendingHealthSnapshot;
  /** Held-message counts, set only by the delivery-api evaluator for an HTTP 200 body with a valid block. */
  held?: HeldSnapshot;
}

/**
 * The `Env` secrets that hold a deep-health token: one `HEALTH_TOKEN_<APP>` per app, so a leaked
 * token exposes one app only. Adding an app adds its field to `Env`.
 */
export type HealthTokenSecret = Extract<keyof Env, `HEALTH_TOKEN_${string}`>;

/** One external health probe. `evaluate` judges a response that already passed the redirect/auth checks. */
export interface Target {
  id: string;
  url: string;
  /** Whether the Cloudflare Access service-token headers are sent to this target. */
  access: boolean;
  /**
   * External targets only, independent of `access`: `send` means the dedicated probe Access token is
   * sent (flagged target from a fresh list or a recently confirmed cache, pair configured); `missing`
   * means it was flagged but the pair is not configured (probe runs unauthenticated, failures say so);
   * `untrusted` means flagged in a cache too old to trust, so the target is never fetched.
   */
  probeAccess?: 'send' | 'missing' | 'untrusted';
  /** The secret sent to this target as `X-Health-Token`; absent means no token is sent. */
  tokenSecret?: HealthTokenSecret;
  /** `<app_id>/<name>` of an external target, shown in DOWN/RECOVERED lines; absent for hardcoded targets. */
  label?: string;
  /** The operator display label of an external target (null when unset); absent for hardcoded targets. */
  displayLabel?: string | null;
  /** Per-target timeout in ms; absent means `PROBE_TIMEOUT_MS`. */
  timeoutMs?: number;
  /** 3xx codes that reach `evaluate` instead of failing as an unexpected redirect. */
  allowedRedirects?: number[];
  evaluate: ({ response, now }: { response: Response; now: number }) => Promise<ProbeVerdict>;
}

export interface ProbeResult {
  id: string;
  verdict: ProbeVerdict;
  /** HTTP status of the response, or null when none arrived (network error, or a timeout before the headers). */
  httpStatus: number | null;
  durationMs: number;
  /** The target's label (external targets only). */
  label?: string;
  /** The target's display label (external targets only; null when unset). */
  displayLabel?: string | null;
  /** Copied from the verdict only for a non-aborted probe. */
  held?: HeldSnapshot;
  /** Copied from the verdict only for a non-aborted probe. */
  pendingHealth?: PendingHealthSnapshot;
}

/** One operator-chosen probe check served by delivery-api `GET /v1/watchdog/targets`, validated. */
export interface ExternalProbeSpec {
  /** `probe-<check id>`. */
  id: string;
  /** `<app_id>/<name>` of the check. */
  label: string;
  /** The check's operator display label (wire `display_label`); null when unset or invalid. */
  displayLabel: string | null;
  url: string;
  expected_statuses: number[];
  body_match: string | null;
  timeout_seconds: number;
  /** Set from fresh responses (wire `send_access_token === true`), or from a cache confirmed within `CACHED_FLAG_MAX_AGE_MS`. */
  sendAccessToken?: true;
}

/** The KV document stored under `external_targets`: the last good list and when it was last confirmed. */
export interface ExternalTargetsCache {
  version: 1;
  /** ISO time of the run that last confirmed the list with a fresh fetch. */
  confirmed_at: string;
  targets: ExternalCacheEntry[];
}

/** One cached target: the wire shape of a list entry; the flag is written only when true. */
export interface ExternalCacheEntry {
  id: string;
  label: string;
  display_label: string | null;
  url: string;
  expected_statuses: number[];
  body_match: string | null;
  timeout_seconds: number;
  send_access_token?: true;
}

/** Where this run's external list came from, plus the fetch facts the summary status line needs. */
export interface ExternalTargetsOutcome {
  source: 'fresh' | 'cache' | 'none';
  targets: ExternalProbeSpec[];
  dropped: number;
  /** Status of this run's list fetch; null for a network error, timeout or missing token. */
  httpStatus: number | null;
  /** Epoch ms of the cache's `confirmed_at` when `source === 'cache'`; null otherwise or when it is unknown. */
  confirmedAt: number | null;
  durationMs: number;
}

export type ParsedExternalTargets = { valid: false } | { valid: true; targets: ExternalProbeSpec[]; dropped: number };
