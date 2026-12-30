import { expect } from '@playwright/test';
import type { Locator, Page, Route } from '@playwright/test';

import type { DestinationType, DestinationWire } from '../../src/api/deliveryClient';

// Shared fake-server and layout helpers for the admin browser tests. This is a plain module
// (not a spec), so several spec files can import it without importing each other.

// ---------------------------------------------------------------------------
// Routing and Activity tabs. delivery-api is reached through the same-origin `/delivery/*`
// Pages Function; here every `/delivery/**` request is answered by a small
// stateful mock, and any request the mock does not know fails the test.
// ---------------------------------------------------------------------------

export type Json = Record<string, unknown>;

export interface RecordedRequest {
  method: string;
  pathname: string;
  search: string;
  body: unknown;
}

export interface DeliveryMockSeed {
  readiness?: { status: number; body: Json };
  destinations?: DestinationWire[];
  routes?: Json[];
  /** Deliveries by state, as the admin list returns them. */
  deliveries?: Record<string, Json[]>;
  attempts?: Record<number, Json[]>;
  /** Scheduled messages, as the admin list returns them (soonest first). */
  scheduled?: Json[];
  /** When set, DELETE of a scheduled message fails with this status and message. */
  cancelError?: { status: number; message: string };
  /** When set, PATCH of any destination fails with this status, message and optional code. */
  destinationPatchError?: { status: number; message: string; code?: string };
  /** When set, DELETE of any destination's shared app fails with this status, message and optional code. */
  sharedAppRemoveError?: { status: number; message: string; code?: string };
  /** When set, GET of any destination's url-suggestions fails with this status and message. */
  urlSuggestionsError?: { status: number; message: string };
  /** Makes `GET /v1/admin/heartbeats` fail. */
  heartbeatsListError?: { status: number; message: string };
  /** Registered Access hosts (normalised on load; the default is none). */
  accessHosts?: Array<{ host: string }>;
  /** Makes `GET /v1/admin/access-hosts` fail. */
  accessHostsListError?: { status: number; message: string };
  /** Makes `POST /v1/admin/access-hosts` fail. */
  accessHostRegisterError?: { status: number; message: string };
  /**
   * When true, an external probe (a create with `external`, or a patch whose probe block sets or keeps it) is
   * refused with the server's Access-gated 400 unless its URL's host is already in the mutable
   * `accessHosts` list, so a save that runs before the host POST fails (default off).
   */
  heartbeatCreateRequiresHost?: boolean;
  /** Makes `GET /v1/admin/routes` fail. */
  routesListError?: { status: number; message: string };
  /** When true the list answers `shared_with: null` on every row (the sharing lookup failed). */
  sharingFailed?: boolean;
  /** When set, every copy-url POST answers this 409 and changes nothing. */
  copyUrlRefusal?: 'copy_source_unavailable' | 'destination_already_filled';
  /** Heartbeat checks, as the admin list returns them. */
  heartbeats?: Json[];
  /** When set, creating a heartbeat check fails with this status and message. */
  heartbeatCreateError?: { status: number; message: string };
  /** Forces every heartbeat PATCH to fail with this error (e.g. the external-probe 400s). */
  heartbeatPatchError?: { status: number; message: string };
  /** App identity requests, as the operator list returns them. */
  identityRequests?: Json[];
  /** Approved app identities with their keys, as the operator list returns them. */
  identityBindings?: Json[];
  /** Registrars, as the operator list returns them; empty by default (richer mocks come with the registrar e2e tests). */
  identityRegistrars?: Json[];
  /** When set, approving any request fails with this status and message. */
  approveError?: { status: number; message: string };
  /** When set, revoking any key fails with this status and message. */
  revokeError?: { status: number; message: string };
  /** When set, approving a registrar request fails with this status and message. */
  approveRegistrarError?: { status: number; message: string };
  /**
   * When set, the single-app acknowledge fails with this status and message; a 404 also
   * removes the binding, as if it had been unbound since the page loaded.
   */
  acknowledgeError?: { status: number; message: string };
  /** When set, acknowledge-all fails with this status and message. */
  acknowledgeAllError?: { status: number; message: string };
  /** Personal destinations, as the operator list returns them (empty by default). */
  personalDestinations?: Json[];
  /** The `total` the list reports; defaults to the number of rows served. */
  personalDestinationsTotal?: number;
  /** Body of GET /v1/admin/held-messages; defaults to an empty snapshot. */
  heldMessages?: Json;
  /** Body of GET /v1/admin/held-failures; defaults to an empty list. */
  heldFailures?: Json;
  /** When set, held-messages answers this status with an `{error}` body. */
  heldMessagesStatus?: number;
  /** When set, held-failures answers this status with an `{error}` body. */
  heldFailuresStatus?: number;
  /** Body of GET /v1/admin/watchdog; defaults to a fresh report with every target up. */
  watchdog?: Json;
  /** When set, the watchdog route answers this status with an `{error}` body. */
  watchdogStatus?: number;
  /**
   * Reminders read views by app id. An app with no entry answers no catalog and empty lists; an
   * entry answers a catalog (`catalog_exists` true) unless its `summary` says otherwise.
   */
  reminders?: Record<string, RemindersSeed>;
}

/**
 * What the reminders admin routes answer for one app. A list is served in pages of `pageSize`
 * (default: the requested limit) with a numeric-offset string as the fake opaque cursor.
 */
type RemindersList = 'groups' | 'items' | 'preferences' | 'fires';

export interface RemindersSeed {
  /** Summary body; defaults to `reminderSummaryWire` with counts taken from the lists. */
  summary?: Json;
  /** Status for failed summary requests (default 500). Alone, it fails every request. */
  summaryStatus?: number;
  /** The `{error}` message of a failed summary request. */
  summaryError?: string;
  /** The `code` of a failed summary request (e.g. `unknown_app`). */
  summaryCode?: string;
  groups?: Json[];
  items?: Json[];
  preferences?: Json[];
  fires?: Json[];
  /** Status for failed list requests (default 500). Alone, it fails every list request. */
  listStatus?: number;
  pageSize?: number;
  /** The first N summary requests fail, then every later one succeeds. */
  summaryFailCount?: number;
  /** The first N requests to each of the four list routes fail, then later ones succeed. */
  listFailCount?: number;
  /** Holds every successful reminders response by this many ms. */
  delayMs?: number;
  /**
   * Makes the settings PATCH answer 404 `unknown_app`. Any other app, seeded or not, is
   * PATCH-able, because the summary GET answers 200 for every app (an unseeded one has no
   * catalog).
   */
  unknownApp?: boolean;
  /**
   * The cap `cap_override: null` restores. Default: the seeded summary's `effective_cap` when
   * its `cap_source` is `catalog` or `default`, else 100.
   */
  catalogCap?: number;
  /** Status of a failed settings PATCH (default 500). Alone, it fails every PATCH. */
  settingsStatus?: number;
  /** The `{error}` message of a failed settings PATCH. */
  settingsError?: string;
  /** The `code` of a failed settings PATCH (e.g. `unknown_app`). */
  settingsCode?: string;
  /** The first N settings PATCHes fail (and change nothing), then later ones succeed. */
  settingsFailCount?: number;
  /** A settings PATCH is aborted with a network failure (the first N when a fail count is set). */
  settingsAbort?: boolean;
  /** Holds a successful settings PATCH by this many ms before it applies, to show a busy state. */
  settingsDelayMs?: number;
}

export function reminderSummaryWire({
  appId,
  catalogExists = true,
  paused = false,
  capOverride = null,
  effectiveCap = 100,
  capSource = 'default',
  capBounds = null,
  loopEnabled = true,
  lastRunAt = '2026-12-29T14:02:00Z',
  stale = false,
  counts = { groups: 0, items: 0, preferences: 0 },
  fallbackByPerson = {},
}: {
  appId: string;
  catalogExists?: boolean;
  paused?: boolean;
  capOverride?: number | null;
  effectiveCap?: number;
  capSource?: 'override' | 'catalog' | 'default';
  capBounds?: { min: number; max: number } | null;
  loopEnabled?: boolean;
  lastRunAt?: string | null;
  stale?: boolean;
  counts?: { groups: number; items: number; preferences: number };
  fallbackByPerson?: Record<string, number>;
}): Json {
  return {
    app_id: appId,
    catalog_exists: catalogExists,
    settings: {
      paused,
      cap_override: capOverride,
      effective_cap: effectiveCap,
      cap_source: capSource,
      cap_bounds: capBounds,
    },
    loop: { enabled: loopEnabled, last_run_at: lastRunAt, stale },
    counts,
    fallbacks: { window_days: 7, by_person: fallbackByPerson },
  };
}

export function reminderGroupWire({
  groupKey = 'household-1',
  label = 'Household one',
  zone = 'America/Los_Angeles',
  members = ['aaaaaaaaaaaaaaaa'],
  destinations = [{ destination_id: 7, name: 'family-discord', status: 'active' }],
}: {
  groupKey?: string;
  label?: string;
  zone?: string | null;
  members?: string[];
  destinations?: Json[];
} = {}): Json {
  return { group_key: groupKey, label, zone, members, destinations };
}

export function reminderItemWire({
  itemId = 'item-1',
  type = 'chore',
  groupKey = 'household-1',
  label = 'Take out the bins',
  zone = 'America/Los_Angeles',
  audience = [],
  expiresAt = '2026-12-31T08:00:00Z',
  stages = [
    { stage: 'lookahead', at: '2026-12-30T17:00:00Z' },
    { stage: 'due', at: '2026-12-31T08:00:00Z' },
  ],
}: {
  itemId?: string;
  type?: string;
  groupKey?: string;
  label?: string;
  zone?: string | null;
  audience?: string[];
  expiresAt?: string;
  stages?: Json[];
} = {}): Json {
  return {
    item_id: itemId,
    type,
    group_key: groupKey,
    label,
    url: null,
    actor: null,
    audience,
    zone,
    stage_epoch: 1,
    expires_at: expiresAt,
    stages,
  };
}

export function reminderPreferenceWire({
  personHash = 'aaaaaaaaaaaaaaaa',
  zone = 'America/Los_Angeles',
  enabled = true,
  types = [{ type: 'chore', enabled: true, routing: null, destination_id: null }],
  mutedItems = [],
}: {
  personHash?: string;
  zone?: string | null;
  enabled?: boolean;
  types?: Json[];
  mutedItems?: string[];
} = {}): Json {
  return {
    person_hash: personHash,
    zone,
    enabled,
    types,
    muted_items: mutedItems,
  };
}

export function reminderFireWire({
  status = 'sent',
  outcome = 'sent',
  reason = null,
  personHash = 'aaaaaaaaaaaaaaaa',
  type = 'chore',
  item = 'item-1',
  slotAt = '2026-12-29T08:00:00Z',
  zone = 'America/Los_Angeles',
}: {
  status?: string;
  outcome?: string | null;
  reason?: string | null;
  personHash?: string | null;
  type?: string;
  item?: string | null;
  slotAt?: string;
  zone?: string | null;
} = {}): Json {
  return {
    status,
    outcome,
    reason,
    person_hash: personHash,
    destination_id: null,
    group_key: null,
    type,
    item,
    slot_at: slotAt,
    zone,
  };
}

/** One target of the watchdog report, as the admin route returns it. */
export function watchdogTargetWire({
  id,
  ok = true,
  detail = null,
  httpStatus = 200,
  durationMs = 142,
}: {
  id: string;
  ok?: boolean;
  detail?: string | null;
  httpStatus?: number | null;
  durationMs?: number | null;
}): Json {
  return { id, ok, detail, http_status: httpStatus, duration_ms: durationMs };
}

/** The default GET /v1/admin/watchdog body: a fresh report with four targets up. */
export function watchdogFreshBody(): Json {
  return {
    reported_at: new Date(Date.now() - 3 * 60_000).toISOString(),
    run_at: new Date(Date.now() - 3 * 60_000 - 3_000).toISOString(),
    stale: false,
    stale_after_seconds: 900,
    targets: ['delivery-api', 'provisioning-api', 'ntfy', 'urls4irl-site'].map((id) =>
      watchdogTargetWire({ id }),
    ),
  };
}

export interface DeliveryMock {
  /** Every non-GET request, in order. */
  mutations: RecordedRequest[];
  /** Every GET request, in order. */
  reads: RecordedRequest[];
  /** Requests the mock had no handler for (must stay empty). */
  unmocked: string[];
}

/** `DeliveryMock` plus the destination helper only `mockDelivery` offers. */
export interface DestinationDeliveryMock extends DeliveryMock {
  /**
   * Changes a destination's last-changed fields as if another operator (`by`) had just edited
   * it, so a dialog open on the old state is stale.
   */
  bumpDestination: (params: { name: string; by: string }) => void;
}

export const TIMESTAMP = '2026-10-17T08:12:44Z';
/** The server derives a probe's grace; the exact value is irrelevant to the UI. */
const PROBE_DERIVED_GRACE_SECONDS = 300;
export const READY_BODY: Json = {
  status: 'ok',
  schema_version: 5,
  expected_schema_version: 5,
  last_migration_failure: null,
  heartbeat_checker: { last_tick_at: '2026-10-17T08:12:30Z', stale: false },
};

/** The wire owner fields; the default is the operator, as admin create always makes. */
export interface OwnerWireSeed {
  ownerKind?: string | null;
  ownerAppId?: string | null;
}

export function ownerWire({ ownerKind = 'operator', ownerAppId = null }: OwnerWireSeed): Json {
  return { owner_kind: ownerKind, owner_app_id: ownerAppId };
}

let nextDestinationId = 0;

/** The reason the hub records when an operator switches a destination off. */
const OPERATOR_DISABLED_REASON = 'disabled by an operator';

/**
 * A destination as the admin API serves it. A pending seed (an app registered it, nobody has
 * filled the URL yet) has no secrets, no `filled_by`, and state `pending` (`disabled` when it
 * is also switched off).
 */
export function destinationWire({
  name,
  type,
  enabled = true,
  config = {},
  secrets,
  kind = 'business',
  pending = false,
  filled_by,
  disabled_by,
  disabled_reason,
  last_changed_by = 'operator',
  last_changed_at = TIMESTAMP,
  waiting_count = 0,
  oldest_waiting_at = null,
  fingerprint,
  shared_with = null,
  shared_apps = [],
  manifest_form = null,
  ...owner
}: {
  name: string;
  type: DestinationType;
  enabled?: boolean;
  config?: Record<string, string>;
  secrets?: Record<string, string>;
  kind?: string;
  pending?: boolean;
  filled_by?: string | null;
  disabled_by?: string | null;
  disabled_reason?: string | null;
  last_changed_by?: string;
  last_changed_at?: string;
  waiting_count?: number;
  oldest_waiting_at?: string | null;
  /**
   * 8 hex characters. Default: a hash of the name for a filled discord or webhook (so rows share
   * only when a spec gives them the same value), null for pending, ntfy and unreadable rows.
   */
  fingerprint?: string | null;
  /** Explicit list value; null (default) lets the mock's list compute it from equal fingerprints. */
  shared_with?: DestinationWire['shared_with'];
  /** Other apps the operator lets use this app-owned destination. */
  shared_apps?: string[];
  /** The manifest form the hub reports: `env`, `runtime` or null (unknown). */
  manifest_form?: string | null;
} & OwnerWireSeed): DestinationWire {
  nextDestinationId += 1;
  let state = 'active';
  if (!enabled) {
    state = 'disabled';
  } else if (pending) {
    state = 'pending';
  }
  return {
    id: nextDestinationId,
    state,
    pending,
    kind,
    manifest_declared: false,
    manifest_form,
    filled_by: filled_by === undefined ? (pending ? null : 'operator') : filled_by,
    disabled_by: disabled_by === undefined ? (enabled ? null : 'operator') : disabled_by,
    last_changed_by,
    last_changed_at,
    name,
    type,
    enabled,
    disabled_reason:
      disabled_reason === undefined ? (enabled ? null : OPERATOR_DISABLED_REASON) : disabled_reason,
    config,
    secrets: secrets ?? {},
    ...ownerWire(owner),
    created_at: TIMESTAMP,
    updated_at: TIMESTAMP,
    waiting_count,
    oldest_waiting_at,
    fingerprint:
      fingerprint !== undefined
        ? fingerprint
        : pending || secrets === undefined || 'error' in secrets
          ? null
          : defaultFingerprint({ name, type }),
    shared_with,
    shared_apps,
  };
}

/** A stable 8-hex stand-in for the server's keyed URL digest; null for a type with no URL. */
function defaultFingerprint({
  name,
  type,
}: {
  name: string;
  type: DestinationType;
}): string | null {
  if (type === 'ntfy') {
    return null;
  }
  let hash = 0x811c9dc5;
  for (const character of name) {
    hash = Math.imul(hash ^ character.charCodeAt(0), 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

export function routeWire({
  id,
  appPattern = 'urls4irl',
  channelPattern = 'alerts*',
  destinations = ['hook1'],
  ...owner
}: {
  id: number;
  appPattern?: string;
  channelPattern?: string;
  destinations?: string[];
} & OwnerWireSeed): Json {
  return {
    id,
    app_pattern: appPattern,
    channel_pattern: channelPattern,
    destinations,
    enabled: true,
    ...ownerWire(owner),
    created_at: TIMESTAMP,
    updated_at: TIMESTAMP,
  };
}

export function deliveryWire({
  id,
  state = 'dead',
  targetKind = 'destination',
  personHash = null,
  destination = 'hook1',
  deadReason = 'max_attempts',
  destinationPending,
  parkedUntil,
}: {
  id: number;
  state?: string;
  targetKind?: 'destination' | 'recipient' | 'personal' | 'broadcast';
  personHash?: string | null;
  destination?: string;
  deadReason?: string;
  destinationPending?: boolean;
  parkedUntil?: string | null;
}): Json {
  return {
    ...(destinationPending === undefined ? {} : { destination_pending: destinationPending }),
    ...(parkedUntil === undefined ? {} : { parked_until: parkedUntil }),
    target_kind: targetKind,
    person_hash: personHash,
    id,
    message_id: 'b3a1c6f0-1111-4222-8333-444455556666',
    app_id: 'urls4irl',
    channel: 'alerts',
    destination,
    destination_type: 'webhook',
    state,
    dead_reason: state === 'dead' ? deadReason : null,
    attempt_count: 3,
    last_status_code: 500,
    next_attempt_at: null,
    delivered_at: null,
    created_at: TIMESTAMP,
    updated_at: TIMESTAMP,
  };
}

export function scheduledWire({
  id,
  key,
  deliverAt = '2099-01-01T08:00:00Z',
  broadcast = false,
}: {
  id: string;
  key: string;
  deliverAt?: string;
  broadcast?: boolean;
}): Json {
  return {
    message_id: id,
    app_id: 'urls4irl',
    channel: 'digest',
    idempotency_key: key,
    deliver_at: deliverAt,
    created_at: TIMESTAMP,
    recipient: false,
    broadcast,
    destinations: broadcast ? [] : [{ name: 'hook1', type: 'webhook' }],
  };
}

/** One app's held-message count, as an entry of the held-messages `apps` list. */
export function heldAppWire({
  appId,
  count,
  oldestAt = TIMESTAMP,
}: {
  appId: string;
  count: number;
  oldestAt?: string;
}): Json {
  return { app_id: appId, count, oldest_at: oldestAt };
}

/** A heartbeat check whose pending alert has no deliverable destination. */
export function unassignedCheckWire({
  checkId,
  appId = 'urls4irl',
  name = 'nightly',
  pendingAlert = TIMESTAMP,
}: {
  checkId: number;
  appId?: string;
  name?: string;
  pendingAlert?: string;
}): Json {
  return { check_id: checkId, app_id: appId, name, pending_alert: pendingAlert };
}

/** A held message whose release failed, as an entry of the held-failures list. */
export function heldFailureWire({
  messageId,
  appId = 'urls4irl',
  channel = 'digest',
  reason = 'no deliverable destination',
  failedAt = TIMESTAMP,
}: {
  messageId: string;
  appId?: string;
  channel?: string;
  reason?: string;
  failedAt?: string;
}): Json {
  return { message_id: messageId, app_id: appId, channel, reason, failed_at: failedAt };
}

/** A probe check's settings and live status, as the `probe` object of the check view. */
export interface ProbeWireSeed {
  url?: string;
  expectedStatuses?: number[];
  bodyMatch?: string | null;
  timeoutSeconds?: number;
  intervalSeconds?: number;
  consecutiveFailures?: number;
  failureThreshold?: number;
  hasAccessToken?: boolean;
  /** Also probed from outside by the watchdog (default false). */
  external?: boolean;
  lastResult?: { at: string; status?: number | null; reason?: string | null } | null;
}

/** The full `probe` view for a seed; `body_match` is absent when unset, as on the real wire. */
export function probeWire({
  url = 'https://status.example.com/health',
  expectedStatuses = [200],
  bodyMatch = null,
  timeoutSeconds = 5,
  intervalSeconds = 300,
  consecutiveFailures = 0,
  failureThreshold = 3,
  hasAccessToken = false,
  external = false,
  lastResult = null,
}: ProbeWireSeed): Json {
  return {
    url,
    expected_statuses: expectedStatuses,
    ...(bodyMatch === null ? {} : { body_match: bodyMatch }),
    timeout_seconds: timeoutSeconds,
    interval_seconds: intervalSeconds,
    consecutive_failures: consecutiveFailures,
    failure_threshold: failureThreshold,
    has_access_token: hasAccessToken,
    external,
    last_result:
      lastResult === null
        ? null
        : {
            at: lastResult.at,
            ...(lastResult.status == null ? {} : { status: lastResult.status }),
            ...(lastResult.reason == null ? {} : { reason: lastResult.reason }),
          },
  };
}

/** The server's host normalisation: trimmed, lowercased, one trailing dot stripped. */
export function normalizeAccessHost(raw: string): string {
  const lowered = raw.trim().toLowerCase();
  return lowered.endsWith('.') ? lowered.slice(0, -1) : lowered;
}

/** The host an Access-host entry would match: the probe URL's host, or null for a non-default port. */
function probeAccessHost(probe: Json | undefined): string | null {
  if (probe === undefined || typeof probe.url !== 'string') {
    return null;
  }
  try {
    const parsed = new URL(probe.url);
    if (parsed.port !== '' && parsed.port !== '443') {
      return null;
    }
    return normalizeAccessHost(parsed.hostname);
  } catch {
    return null;
  }
}

/** The server predicate: a probe check whose URL host equals a registered host (default port only). */
function matchesAccessHost({
  probe,
  hosts,
}: {
  probe: Json | undefined;
  hosts: string[];
}): boolean {
  const host = probeAccessHost(probe);
  return host !== null && hosts.includes(host);
}

/** A label the mock stores: trimmed, with absent, null and blank all meaning no label. */
function mockLabel(label: string | null | undefined): string | undefined {
  const trimmed = label?.trim();
  return trimmed === undefined || trimmed === '' ? undefined : trimmed;
}

export function heartbeatWire({
  id,
  appId = 'urls4irl',
  name,
  state = 'up',
  paused = false,
  lastPingAt = '2099-01-01T07:00:00Z',
  lastPingKind = 'success',
  downSince = null,
  downReason = null,
  periodSeconds = 86400,
  graceSeconds = 3600,
  deadlineAt = '2099-01-02T08:00:00Z',
  destinations = [{ name: 'hook1', type: 'webhook', enabled: true }],
  probe,
  displayLabel = null,
  ...owner
}: {
  id: number;
  appId?: string;
  name: string;
  /** The operator display label; null on the wire when unset. */
  displayLabel?: string | null;
  state?: string;
  paused?: boolean;
  lastPingAt?: string | null;
  lastPingKind?: string | null;
  downSince?: string | null;
  downReason?: string | null;
  periodSeconds?: number;
  graceSeconds?: number;
  deadlineAt?: string;
  destinations?: Array<{ name: string; type: string; enabled: boolean }>;
  /** When set the check is a website probe; absent (not null) on a push check, as on the wire. */
  probe?: ProbeWireSeed;
} & OwnerWireSeed): Json {
  return {
    id,
    app_id: appId,
    name,
    label: displayLabel,
    period_seconds: periodSeconds,
    grace_seconds: graceSeconds,
    paused,
    state,
    last_ping_at: lastPingAt,
    last_ping_kind: lastPingKind,
    down_since: downSince,
    down_reason: downReason,
    deadline_at: deadlineAt,
    destinations,
    ...(probe === undefined ? {} : { probe: probeWire(probe) }),
    // Default false; the mock handlers overlay the real value from the registered hosts.
    access_host_allowlisted: false,
    ...ownerWire(owner),
    created_at: TIMESTAMP,
    updated_at: TIMESTAMP,
  };
}

export function identityRequestWire({
  id,
  appId,
  kind = 'app',
  status = 'pending',
  repository = `4IRL/${appId}`,
  environment = 'production',
}: {
  id: number;
  /** Null for a registrar request. */
  appId: string | null;
  /** `app` by default, matching the Go body. */
  kind?: string;
  status?: string;
  repository?: string;
  environment?: string | null;
}): Json {
  return {
    id,
    kind,
    app_id: appId,
    github_repository: repository,
    github_repository_id: 812345000 + id,
    workflow_path: '.github/workflows/prod-deploy.yml',
    git_ref: 'refs/heads/main',
    environment,
    github_run_id: String(14000 + id),
    status,
    created_at: TIMESTAMP,
    updated_at: TIMESTAMP,
  };
}

export function identityKeyWire({
  id,
  appId,
  hint,
  state = 'active',
}: {
  id: number;
  appId: string;
  hint: string;
  state?: string;
}): Json {
  return {
    id,
    app_id: appId,
    key_hint: hint,
    state,
    created_at: TIMESTAMP,
    superseded_at: state === 'superseded' ? TIMESTAMP : null,
    revoked_at: state === 'revoked' ? TIMESTAMP : null,
    revoked_reason: state === 'revoked' ? 'operator' : null,
    last_used_at: null,
  };
}

export function identityBindingWire({
  appId,
  keys = [],
  registrar = null,
  acknowledgedAt,
}: {
  appId: string;
  keys?: Json[];
  /** The creating registrar, or null for an app approved one by one. */
  registrar?: { id: number; prefix: string } | null;
  /** Null marks a registrar app New; defaults to seen (approval time) as the Go body does. */
  acknowledgedAt?: string | null;
}): Json {
  return {
    app_id: appId,
    github_repository: registrar === null ? `4IRL/${appId}` : '4IRL/hosting',
    github_repository_id: registrar === null ? 812345678 : 900100,
    github_owner_id: 55,
    workflow_path: '.github/workflows/prod-deploy.yml',
    git_ref: 'refs/heads/main',
    environment: 'production',
    approved_at: TIMESTAMP,
    registrar,
    // An app approved one by one counts as seen at approval.
    acknowledged_at: acknowledgedAt === undefined ? TIMESTAMP : acknowledgedAt,
    keys,
  };
}

/**
 * Approved bindings that make `minecrafting` and `urls4irl` choosable in the heartbeat add
 * form's App ID select (the known-app set is the registry apps plus approved bindings).
 */
export function heartbeatAppBindings(): Json[] {
  return [
    identityBindingWire({ appId: 'minecrafting' }),
    identityBindingWire({ appId: 'urls4irl' }),
  ];
}

export const REGISTRAR_APP_LIMIT = 50;

export function identityRegistrarWire({
  id,
  prefix = 'hosted_',
  repository = '4IRL/hosting',
  appCount = 0,
}: {
  id: number;
  prefix?: string;
  repository?: string;
  appCount?: number;
}): Json {
  return {
    id,
    prefix,
    github_repository: repository,
    github_repository_id: 900100,
    github_owner_id: 55,
    workflow_path: '.github/workflows/prod-deploy.yml',
    git_ref: 'refs/heads/main',
    environment: 'production',
    approved_at: TIMESTAMP,
    app_count: appCount,
    app_limit: REGISTRAR_APP_LIMIT,
  };
}

export interface PersonalDestinationWireSeed {
  id: number;
  personHash?: string;
  label?: string;
  type?: 'discord' | 'webhook' | 'webpush';
  registeredByAppId?: string;
  registrarRemoved?: boolean;
  optedInAppIds?: string[];
  enabled?: boolean;
  disabledBy?: 'app' | 'operator' | 'system' | null;
  disabledReason?: string | null;
}

function personalSecretsWire(type: 'discord' | 'webhook' | 'webpush'): Json {
  if (type === 'discord') {
    return { webhook_url: 'https://discord.com/****' };
  }
  if (type === 'webpush') {
    return { endpoint: 'https://web.push.apple.com/****', p256dh: '****', auth: '****' };
  }
  return { url: 'https://hooks.example.net/****', signing_secret: '****' };
}

/** The operator (admin) view of a personal destination, secrets masked like the server does. */
export function personalDestinationWire({
  id,
  personHash = '76gzqgp4byjl6dje',
  label = `Endpoint ${id}`,
  type = 'discord',
  registeredByAppId = 'urls4irl',
  registrarRemoved = false,
  optedInAppIds = [registeredByAppId],
  enabled = true,
  disabledBy = null,
  disabledReason = null,
}: PersonalDestinationWireSeed): Json {
  return {
    id,
    person_hash: personHash,
    label,
    type,
    config: type === 'webpush' ? { device: 'iPhone' } : {},
    secrets: personalSecretsWire(type),
    enabled,
    disabled_by: enabled ? null : (disabledBy ?? 'operator'),
    disabled_reason: enabled ? null : disabledReason,
    registered_by_app_id: registeredByAppId,
    registrar_removed: registrarRemoved,
    opted_in_app_ids: [...optedInAppIds].sort(),
    created_at: TIMESTAMP,
    updated_at: TIMESTAMP,
  };
}

/**
 * The largest number of rendered lines of any single text node under `root`
 * (the elements matching `skip` are left out): 1 means nothing wraps.
 */
export async function maxRenderedLines({
  root,
  skip = ':not(*)',
}: {
  root: Locator;
  skip?: string;
}): Promise<number> {
  return root.evaluate((element, skipSelector) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let most = 0;
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      if (
        (node.textContent ?? '').trim() === '' ||
        node.parentElement?.closest(skipSelector) != null
      ) {
        continue;
      }
      const range = document.createRange();
      range.selectNodeContents(node);
      const tops = new Set(Array.from(range.getClientRects(), (rect) => Math.round(rect.top)));
      most = Math.max(most, tops.size);
    }
    return most;
  }, skip);
}

/** Asserts the document itself never scrolls sideways: only a table wrapper may. */
export async function expectNoPageOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth);
}

/**
 * Asserts the open dialog sits wholly inside the viewport (a small tolerance for rounding) and
 * that the document does not scroll sideways.
 */
export async function expectDialogInViewport(
  page: Page,
  { pageOverflow = true }: { pageOverflow?: boolean } = {},
): Promise<void> {
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  const box = await dialog.boundingBox();
  const viewport = page.viewportSize();
  if (box === null || viewport === null) {
    throw new Error('dialog or viewport has no size');
  }
  expect(box.x).toBeGreaterThanOrEqual(-1);
  expect(box.y).toBeGreaterThanOrEqual(-1);
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width + 1);
  expect(box.y + box.height).toBeLessThanOrEqual(viewport.height + 1);
  if (pageOverflow) {
    await expectNoPageOverflow(page);
  }
}

/** Asserts a touch control is at least 44x44. */
export async function expectTouchTarget(locator: Locator): Promise<void> {
  const box = await locator.boundingBox();
  expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
  expect(box?.width ?? 0).toBeGreaterThanOrEqual(44);
}

/** The element's text wraps onto more than one line (retried). */
export async function expectWrapped(target: Locator): Promise<void> {
  await expect
    .poll(() =>
      target.evaluate(
        (element) => element.clientHeight > 1.5 * parseFloat(getComputedStyle(element).lineHeight),
      ),
    )
    .toBe(true);
}

/**
 * The element's text sits on exactly one rendered line (retried). A Range over the contents
 * reports one client rect per line box, which holds whatever `line-height` is.
 */
export async function expectOneLine(target: Locator): Promise<void> {
  await expect
    .poll(() =>
      target.evaluate((element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        return range.getClientRects().length;
      }),
    )
    .toBe(1);
}

/** Mocks the stack, opens the Heartbeats tab and waits until Add check is enabled. */
export async function openHeartbeats({
  page,
  seed = {},
  viewport = { width: 1280, height: 900 },
}: {
  page: Page;
  seed?: DeliveryMockSeed;
  viewport?: { width: number; height: number };
}): Promise<{ mock: DeliveryMock; section: Locator }> {
  await mockProvisioning(page);
  const mock = await mockDelivery(page, {
    destinations: [destinationWire({ name: 'hook1', type: 'webhook' })],
    identityBindings: heartbeatAppBindings(),
    ...seed,
  });
  await page.setViewportSize(viewport);
  await page.goto('/#heartbeats');
  const section = page.getByRole('region', { name: 'Heartbeats' });
  await expect(section.getByRole('button', { name: 'Add check', exact: true })).toBeEnabled();
  return { mock, section };
}

/**
 * Asserts every cell of the table row `row` has its content centred vertically on the row (each
 * cell's content-box centre within 2px of the row centre). A cell with no content is skipped.
 */
export async function expectCellsCenteredInRow({ row }: { row: Locator }): Promise<void> {
  await expect(row).toBeVisible();
  const cells = await row.evaluate((element) => {
    const rowBox = element.getBoundingClientRect();
    const rowCentre = rowBox.top + rowBox.height / 2;
    return Array.from(element.querySelectorAll(':scope > td, :scope > th'), (cell) => {
      // A block wrapper (put back at once) measures the cell's line boxes, not a text node's
      // font box, whose centre is skewed by the font's ascent/descent (monospace ids).
      const wrapper = document.createElement('div');
      while (cell.firstChild !== null) {
        wrapper.appendChild(cell.firstChild);
      }
      cell.appendChild(wrapper);
      const box = wrapper.getBoundingClientRect();
      while (wrapper.firstChild !== null) {
        cell.insertBefore(wrapper.firstChild, wrapper);
      }
      cell.removeChild(wrapper);
      return {
        text: (cell.textContent ?? '').trim().slice(0, 30),
        empty: box.height === 0,
        offset: Math.abs(box.top + box.height / 2 - rowCentre),
      };
    });
  });
  expect(cells.length).toBeGreaterThan(0);
  for (const cell of cells) {
    if (!cell.empty) {
      expect(cell.offset, `cell "${cell.text}" is off the row centre`).toBeLessThanOrEqual(2);
    }
  }
}

/** The Actions kebab of the row named `row` (rendered at every width). */
export function rowKebab({ page, row }: { page: Page; row: string }): Locator {
  return page.getByRole('button', { name: `Actions for ${row}`, exact: true });
}

/** A row's menu. It is portalled to <body>, so it is found from the page, not the table. */
export function rowMenu({ page, row }: { page: Page; row: string }): Locator {
  return page.getByRole('menu', { name: `Actions for ${row}`, exact: true });
}

/** Opens a row's menu with a click and returns it, once visible. */
export async function openRowMenu({ page, row }: { page: Page; row: string }): Promise<Locator> {
  await rowKebab({ page, row }).click();
  const menu = rowMenu({ page, row });
  await expect(menu).toBeVisible();
  return menu;
}

/** Seed for the stateful provisioning mock, in the wire shapes the two APIs return. */
export interface ProvisioningSeed {
  /** `{ user_id, apps, topic_patterns }` rows of `GET /delivery/v1/admin/users`. */
  users?: Json[];
  /** `{ person_hash, email, created_at }` rows of `GET /people`. */
  people?: Json[];
  /** `{ app_id, display_name, description, created_at }` rows of `GET /apps`. */
  apps?: Json[];
  /** App ids whose publisher mint returns 404 `app has no approved binding` (default none). */
  unboundAppIds?: string[];
  /**
   * When set, the app cascade deprovision (`POST /delivery/v1/admin/apps/{id}/deprovision`)
   * replies with this status and `{ error: message }` and leaves `apps` unchanged (default: the
   * success path).
   */
  deprovisionAppFailure?: { status: number; message: string };
}

/** A request log like `DeliveryMock`'s, plus the live seeded state (mutated by the handlers). */
export interface ProvisioningMock extends DeliveryMock {
  users: Json[];
  people: Json[];
  apps: Json[];
}

export function appWire({
  appId,
  displayName,
  description = null,
}: {
  appId: string;
  displayName: string;
  description?: string | null;
}): Json {
  return {
    app_id: appId,
    display_name: displayName,
    description,
    created_at: '2026-07-25T10:00:00Z',
  };
}

/**
 * A fixture-only token-like field the mint mock adds to its response. The real wire shape has
 * no token (delivery-api keeps it sealed), so a spec asserting this text is absent from the page
 * proves the UI never surfaces a token-like field.
 */
export const DECOY_TOKEN = 'DECOY-TOKEN-SHOULD-NEVER-SURFACE';

// The relayed calls live at `/delivery/v1/admin/...` (users, users/{id}, provision,
// deprovision, reset-password, test-notify, apps/{id}/deprovision, apps/{id}/ntfy-publisher).
// `mockDelivery`'s `**/delivery/**` catch-all
// defers these paths with `route.fallback()` (see RELAYED_ADMIN_PATH), so this mock serves
// them whether it is registered before or after `mockDelivery`. Only users, people and apps
// take an `/<id>` suffix (capture group 1). A spec that installs `mockDelivery` without
// `mockProvisioning` and hits one of these paths reaches the network unrecorded, as it did
// with the old `/v1/...` paths; such specs must also install `mockProvisioning`.
const PROVISIONING_PATH =
  /^\/(?:delivery\/v1\/admin\/(?:provision|deprovision|reset-password|test-notify)|delivery\/v1\/admin\/apps\/[^/]+\/(?:deprovision|ntfy-publisher)|(?:delivery\/v1\/admin\/users|people|apps)(?:\/([^/]+))?)$/;

/** The relayed `/delivery/v1/admin/*` paths `mockProvisioning` owns (keep in sync with PROVISIONING_PATH). */
const RELAYED_ADMIN_PATH =
  /^\/delivery\/v1\/admin\/(?:users(?:\/[^/]+)?|provision|deprovision|reset-password|test-notify|apps\/[^/]+\/(?:deprovision|ntfy-publisher))$/;

/**
 * A stateful fake of the provisioning API and the person service: list, edit and delete users,
 * people and apps, mint and re-mint tokens, deprovision and reset passwords. Every non-GET is
 * recorded in `mutations`; a request with no handler lands in `unmocked`. With no seed every
 * list is empty, so a one-argument call stays valid.
 */
export async function mockProvisioning(
  page: Page,
  seed: ProvisioningSeed = {},
): Promise<ProvisioningMock> {
  const mock: ProvisioningMock = {
    mutations: [],
    reads: [],
    unmocked: [],
    users: [...(seed.users ?? [])],
    people: [...(seed.people ?? [])],
    apps: [...(seed.apps ?? [])],
  };
  // Every other app id counts as bound and mints.
  const unboundAppIds = seed.unboundAppIds ?? [];

  async function reply({
    route,
    status = 200,
    body,
  }: {
    route: Route;
    status?: number;
    body: unknown;
  }) {
    await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  }

  await page.route(
    (url) => PROVISIONING_PATH.test(url.pathname),
    async (route) => {
      const request = route.request();
      // Page navigations and assets under these paths are not API calls.
      if (request.resourceType() !== 'fetch' && request.resourceType() !== 'xhr') {
        await route.fallback();
        return;
      }
      const url = new URL(request.url());
      const method = request.method();
      const raw = request.postData();
      const recorded: RecordedRequest = {
        method,
        pathname: url.pathname,
        search: url.search,
        body: raw === null ? null : (JSON.parse(raw) as unknown),
      };
      if (method === 'GET') {
        mock.reads.push(recorded);
      } else {
        mock.mutations.push(recorded);
      }
      const body = (recorded.body ?? {}) as Json;
      const match = PROVISIONING_PATH.exec(url.pathname);
      const id = match?.[1] === undefined ? undefined : decodeURIComponent(match[1]);

      if (method === 'GET' && url.pathname === '/delivery/v1/admin/users') {
        await reply({ route, body: { users: mock.users } });
        return;
      }
      if (method === 'GET' && url.pathname === '/people') {
        await reply({ route, body: { people: mock.people } });
        return;
      }
      if (method === 'GET' && url.pathname === '/apps') {
        await reply({ route, body: { apps: mock.apps } });
        return;
      }
      if (method === 'POST' && url.pathname === '/apps') {
        const created = appWire({
          appId: body.app_id as string,
          displayName: body.display_name as string,
          description: (body.description as string | null | undefined) ?? null,
        });
        mock.apps.push(created);
        await reply({ route, status: 201, body: created });
        return;
      }
      if (url.pathname.startsWith('/apps/') && id !== undefined) {
        const target = mock.apps.find((candidate) => candidate.app_id === id);
        if (target === undefined) {
          await reply({ route, status: 404, body: { error: 'app not found' } });
          return;
        }
        if (method === 'PATCH') {
          // An omitted field is left unchanged; `description: null` clears it.
          if (body.display_name !== undefined) target.display_name = body.display_name;
          if (body.description !== undefined) target.description = body.description;
          await reply({ route, body: target });
          return;
        }
        if (method === 'DELETE') {
          mock.apps = mock.apps.filter((candidate) => candidate !== target);
          await reply({ route, body: {} });
          return;
        }
      }
      if (method === 'DELETE' && url.pathname.startsWith('/people/') && id !== undefined) {
        mock.people = mock.people.filter((candidate) => candidate.person_hash !== id);
        await reply({ route, body: {} });
        return;
      }
      if (
        method === 'DELETE' &&
        url.pathname.startsWith('/delivery/v1/admin/users/') &&
        id !== undefined
      ) {
        mock.users = mock.users.filter((candidate) => candidate.user_id !== id);
        await reply({ route, body: {} });
        return;
      }
      const mint = /^\/delivery\/v1\/admin\/apps\/([^/]+)\/ntfy-publisher$/.exec(url.pathname);
      if (method === 'POST' && mint !== null) {
        const mintAppId = decodeURIComponent(mint[1]);
        if (unboundAppIds.includes(mintAppId)) {
          await reply({ route, status: 404, body: { error: 'app has no approved binding' } });
          return;
        }
        await reply({
          route,
          body: {
            publisher: {
              app_id: mintAppId,
              publisher_user_id: `${mintAppId}-publisher`,
              topic_pattern: `${mintAppId}-*`,
              created_at: '2026-11-03T10:00:00Z',
              updated_at: '2026-11-03T10:00:00Z',
              // Deliberate fixture-only deviation from the real wire shape (see DECOY_TOKEN).
              token: DECOY_TOKEN,
            },
          },
        });
        return;
      }
      const cascade = /^\/delivery\/v1\/admin\/apps\/([^/]+)\/deprovision$/.exec(url.pathname);
      if (method === 'POST' && cascade !== null) {
        const pathAppId = decodeURIComponent(cascade[1]);
        // delivery-api requires the body's app_id to equal the path id.
        if (body.app_id !== pathAppId) {
          await reply({ route, status: 400, body: { error: 'app_id in body must match path' } });
          return;
        }
        if (seed.deprovisionAppFailure !== undefined) {
          await reply({
            route,
            status: seed.deprovisionAppFailure.status,
            body: { error: seed.deprovisionAppFailure.message },
          });
          return;
        }
        mock.apps = mock.apps.filter((candidate) => candidate.app_id !== pathAppId);
        await reply({
          route,
          body: {
            app_id: pathAppId,
            removed: true,
            unbound: true,
            deleted: { checks: 0, routes: 0, destinations: 0 },
          },
        });
        return;
      }
      if (method === 'POST' && url.pathname === '/delivery/v1/admin/deprovision') {
        mock.users = mock.users.filter((candidate) => candidate.user_id !== body.user_id);
        await reply({ route, body: { app_id: body.app_id, user_id: body.user_id, removed: true } });
        return;
      }
      if (method === 'POST' && url.pathname === '/delivery/v1/admin/reset-password') {
        await reply({
          route,
          body: { user_id: 'u_reset', app_id: body.app_id, password: 'reset-password-e2e-0123' },
        });
        return;
      }

      mock.unmocked.push(`${method} ${url.pathname}${url.search}`);
      await reply({ route, status: 404, body: { error: 'unmocked' } });
    },
  );
  return mock;
}

export async function mockDelivery(
  page: Page,
  seed: DeliveryMockSeed = {},
): Promise<DestinationDeliveryMock> {
  const destinations: DestinationWire[] = [...(seed.destinations ?? [])];
  // Every write gets its own, later last-changed time, as the real hub's clock would give.
  let changeTick = 0;
  function nextChangeAt(): string {
    changeTick += 1;
    return new Date(Date.parse(TIMESTAMP) + changeTick * 60_000).toISOString();
  }
  const mock: DestinationDeliveryMock = {
    mutations: [],
    reads: [],
    unmocked: [],
    bumpDestination: ({ name, by }) => {
      const target = destinations.find((candidate) => candidate.name === name);
      if (target === undefined) {
        throw new Error(`bumpDestination: no destination named ${name}`);
      }
      target.last_changed_by = by;
      target.last_changed_at = nextChangeAt();
    },
  };
  const routes = [...(seed.routes ?? [])];
  const deliveries: Record<string, Json[]> = {
    dead: [],
    pending: [],
    parked: [],
    delivered: [],
    ...seed.deliveries,
  };
  let scheduled = [...(seed.scheduled ?? [])];
  let heartbeats = [...(seed.heartbeats ?? [])];
  let identityRequests = [...(seed.identityRequests ?? [])];
  let identityBindings = [...(seed.identityBindings ?? [])];
  let identityRegistrars = [...(seed.identityRegistrars ?? [])];
  let personalDestinations = [...(seed.personalDestinations ?? [])];
  let accessHosts = (seed.accessHosts ?? []).map(({ host }) => normalizeAccessHost(host));
  let nextRouteId = 100;
  let nextHeartbeatId = 100;

  /** A check view with `access_host_allowlisted` derived from the current registered hosts. */
  function withAllowlist(check: Json): Json {
    return {
      ...check,
      access_host_allowlisted: matchesAccessHost({
        probe: check.probe as Json | undefined,
        hosts: accessHosts,
      }),
    };
  }

  /** The server's refusal of an external probe on a host that is not registered. */
  const ACCESS_GATED_REFUSAL =
    'probe.external is unavailable: this URL needs Cloudflare Access sign-in, so it cannot be probed from outside';
  function refusesUnregisteredExternal(probe: Json | undefined): boolean {
    return (
      seed.heartbeatCreateRequiresHost === true &&
      probe?.external === true &&
      !matchesAccessHost({ probe, hosts: accessHosts })
    );
  }

  /** Mocked external probe checks on a registered host (paused or not). */
  function externalCheckCount(host: string): number {
    return heartbeats.filter(
      (check) =>
        (check.probe as Json | undefined)?.external === true &&
        matchesAccessHost({ probe: check.probe as Json | undefined, hosts: [host] }),
    ).length;
  }

  /** The check view's embedded destinations for a list of names, or null when one is unknown. */
  function embeddedDestinations(
    names: string[],
  ): Array<{ name: string; type: string; enabled: boolean }> | null {
    const embedded: Array<{ name: string; type: string; enabled: boolean }> = [];
    for (const name of names) {
      const found = destinations.find((destination) => destination.name === name);
      if (found === undefined) {
        return null;
      }
      embedded.push({
        name,
        type: found.type as string,
        enabled: found.enabled as boolean,
      });
    }
    return embedded;
  }

  async function reply({
    route,
    status = 200,
    body,
  }: {
    route: Route;
    status?: number;
    body: unknown;
  }) {
    await route.fulfill({
      status,
      contentType: 'application/json',
      body: JSON.stringify(body),
    });
  }

  // Request counters for the fail-then-succeed knobs; they live and reset with this mock.
  const remindersRequestCounts = new Map<string, number>();

  function nextReminderRequestNumber(key: string): number {
    const number = (remindersRequestCounts.get(key) ?? 0) + 1;
    remindersRequestCounts.set(key, number);
    return number;
  }

  async function fulfillReminders({
    route,
    body,
    delayMs,
  }: {
    route: Route;
    body: unknown;
    delayMs?: number;
  }) {
    if (delayMs !== undefined && delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    await reply({ route, body });
  }

  /** A fail count fails the first N requests; a status alone fails every request. */
  function shouldFailReminders({
    requestNumber,
    failCount,
    status,
  }: {
    requestNumber: number;
    failCount: number | undefined;
    status: number | undefined;
  }): boolean {
    return failCount !== undefined ? requestNumber <= failCount : status !== undefined;
  }

  /** A cursor or limit query value; anything malformed or below `min` falls back. */
  function parsePageNumber({
    raw,
    fallback,
    min,
  }: {
    raw: string | null;
    fallback: number;
    min: number;
  }): number {
    const parsed = raw === null ? Number.NaN : Number(raw);
    return Number.isInteger(parsed) && parsed >= min ? parsed : fallback;
  }

  /** The seeded rows of one list after the fires filters, before paging. */
  function remindersRows({
    seeded,
    list,
    search,
  }: {
    seeded: RemindersSeed;
    list: RemindersList;
    search: URLSearchParams;
  }): Json[] {
    const rows = seeded[list] ?? [];
    if (list !== 'fires') {
      return rows;
    }
    const reason = search.get('reason');
    const person = search.get('person');
    return rows.filter(
      (row) =>
        (reason === null || row.reason === reason) &&
        (person === null || row.person_hash === person),
    );
  }

  // The mutable per-app settings object (the wire `settings`: paused, cap_override,
  // effective_cap, cap_source, cap_bounds), created on first use from the seeded summary.
  const remindersSettings = new Map<string, Json>();

  function remindersSettingsFor({ appId, base }: { appId: string; base: Json }): Json {
    const existing = remindersSettings.get(appId);
    if (existing !== undefined) {
      return existing;
    }
    const created = { ...(base.settings as Json) };
    remindersSettings.set(appId, created);
    return created;
  }

  /** The summary body an app's GET starts from, before the settings copy is applied. */
  function baseSummary({
    appId,
    counts,
  }: {
    appId: string;
    counts?: { groups: number; items: number; preferences: number };
  }): Json {
    const seeded = seed.reminders?.[appId] ?? {};
    return (
      seeded.summary ??
      reminderSummaryWire({ appId, catalogExists: seed.reminders?.[appId] !== undefined, counts })
    );
  }

  function catalogCapFor({ appId, base }: { appId: string; base: Json }): number {
    const seeded = seed.reminders?.[appId] ?? {};
    if (seeded.catalogCap !== undefined) {
      return seeded.catalogCap;
    }
    const baseSettings = base.settings as Json;
    return baseSettings.cap_source === 'catalog' || baseSettings.cap_source === 'default'
      ? (baseSettings.effective_cap as number)
      : 100;
  }

  /**
   * The bodies below mirror the Go handler's order. In the mock `no_catalog` follows `cap_bounds`
   * being null (Go decides from catalog existence; the real server keeps the two aligned, the
   * mock can express a catalog with null bounds that it cannot), and a summary's `catalog_exists`
   * is not consulted.
   */
  function applyRemindersPatch({ appId, body }: { appId: string; body: unknown }): {
    status: number;
    body: Json;
  } {
    const base = baseSummary({ appId });
    const current = remindersSettingsFor({ appId, base });
    if (seed.reminders?.[appId]?.unknownApp === true) {
      return { status: 404, body: { error: 'unknown app', code: 'unknown_app' } };
    }
    const invalidJson = { status: 400, body: { error: 'invalid JSON body' } };
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      return invalidJson;
    }
    const patch = body as Json;
    if (Object.keys(patch).some((key) => key !== 'paused' && key !== 'cap_override')) {
      return invalidJson;
    }
    const hasPaused = 'paused' in patch;
    const hasCap = 'cap_override' in patch;
    if (!hasPaused && !hasCap) {
      return {
        status: 400,
        body: { error: 'at least one of paused, cap_override is required' },
      };
    }
    if (hasPaused && typeof patch.paused !== 'boolean') {
      return { status: 400, body: { error: 'invalid paused' } };
    }
    const cap = patch.cap_override;
    if (hasCap && cap !== null && !Number.isInteger(cap)) {
      return { status: 400, body: { error: 'invalid cap_override' } };
    }
    const bounds = current.cap_bounds as { min: number; max: number } | null;
    if (hasCap && cap !== null) {
      if (bounds === null) {
        return { status: 422, body: { error: 'app has no reminders catalog', code: 'no_catalog' } };
      }
      if ((cap as number) < bounds.min || (cap as number) > bounds.max) {
        return {
          status: 422,
          body: { error: 'cap_override out of range', code: 'cap_out_of_range' },
        };
      }
    }
    if (hasPaused) {
      current.paused = patch.paused;
    }
    if (hasCap) {
      current.cap_override = cap;
      if (cap !== null) {
        current.effective_cap = cap;
        current.cap_source = 'override';
      } else if (bounds !== null) {
        current.effective_cap = catalogCapFor({ appId, base });
        current.cap_source = 'catalog';
      } else {
        current.effective_cap = 100;
        current.cap_source = 'default';
      }
    }
    return { status: 200, body: { settings: { ...current } } };
  }

  async function answerRemindersPatch({
    route,
    appId,
    body,
  }: {
    route: Route;
    appId: string;
    body: unknown;
  }) {
    const seeded = seed.reminders?.[appId] ?? {};
    const requestNumber = nextReminderRequestNumber(`${appId}/settings-patch`);
    const withinFailCount =
      seeded.settingsFailCount === undefined || requestNumber <= seeded.settingsFailCount;
    if (seeded.settingsAbort === true && withinFailCount) {
      await route.abort('failed');
      return;
    }
    if (
      shouldFailReminders({
        requestNumber,
        failCount: seeded.settingsFailCount,
        status: seeded.settingsStatus,
      })
    ) {
      await reply({
        route,
        status: seeded.settingsStatus ?? 500,
        body: { error: seeded.settingsError ?? 'boom', code: seeded.settingsCode },
      });
      return;
    }
    if (seeded.settingsDelayMs !== undefined && seeded.settingsDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, seeded.settingsDelayMs));
    }
    const result = applyRemindersPatch({ appId, body });
    await reply({ route, status: result.status, body: result.body });
  }

  async function answerReminders({
    route,
    appId,
    list,
    search,
  }: {
    route: Route;
    appId: string;
    list: RemindersList | undefined;
    search: URLSearchParams;
  }) {
    const seeded = seed.reminders?.[appId] ?? {};
    const requestKey = `${appId}/${list ?? 'summary'}`;
    const requestNumber = nextReminderRequestNumber(requestKey);
    if (list === undefined) {
      if (
        shouldFailReminders({
          requestNumber,
          failCount: seeded.summaryFailCount,
          status: seeded.summaryStatus,
        })
      ) {
        await reply({
          route,
          status: seeded.summaryStatus ?? 500,
          body: { error: seeded.summaryError ?? 'boom', code: seeded.summaryCode },
        });
        return;
      }
      const counts = {
        groups: seeded.groups?.length ?? 0,
        items: seeded.items?.length ?? 0,
        preferences: seeded.preferences?.length ?? 0,
      };
      const base = baseSummary({ appId, counts });
      // The settings copy replaces only `settings`, `effective_cap`, `cap_source` and `cap_bounds`.
      const current = remindersSettingsFor({ appId, base });
      await fulfillReminders({
        route,
        body: { ...base, settings: { ...current } },
        delayMs: seeded.delayMs,
      });
      return;
    }
    if (
      shouldFailReminders({
        requestNumber,
        failCount: seeded.listFailCount,
        status: seeded.listStatus,
      })
    ) {
      await reply({
        route,
        status: seeded.listStatus ?? 500,
        body: { error: 'boom' },
      });
      return;
    }
    const rows = remindersRows({ seeded, list, search });
    const offset = parsePageNumber({ raw: search.get('cursor'), fallback: 0, min: 0 });
    const size =
      seeded.pageSize ??
      parsePageNumber({ raw: search.get('limit'), fallback: rows.length, min: 1 });
    const end = offset + size;
    await fulfillReminders({
      route,
      body: {
        [list]: rows.slice(offset, end),
        next_cursor: end < rows.length ? String(end) : null,
      },
      delayMs: seeded.delayMs,
    });
  }

  await page.route('**/delivery/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const pathname = url.pathname;
    // The six relayed provisioning calls belong to `mockProvisioning` (which matches them via
    // PROVISIONING_PATH); defer so they are neither recorded nor counted as unmocked here.
    if (RELAYED_ADMIN_PATH.test(pathname)) {
      await route.fallback();
      return;
    }
    const raw = request.postData();
    // A body that is not JSON is recorded as its raw text, so a spec can send one on purpose.
    let parsedBody: unknown = null;
    let bodyIsJson = true;
    if (raw !== null) {
      try {
        parsedBody = JSON.parse(raw) as unknown;
      } catch {
        parsedBody = raw;
        bodyIsJson = false;
      }
    }
    const recorded: RecordedRequest = {
      method,
      pathname,
      search: url.search,
      body: parsedBody,
    };
    if (method === 'GET') {
      mock.reads.push(recorded);
    } else {
      mock.mutations.push(recorded);
    }

    if (method === 'GET' && pathname === '/delivery/readyz') {
      const readiness = seed.readiness ?? { status: 200, body: READY_BODY };
      await reply({ route, status: readiness.status, body: readiness.body });
      return;
    }
    if (pathname === '/delivery/v1/admin/destinations') {
      if (method === 'GET') {
        // Only the list computes `shared_with`: rows with equal fingerprints list each other;
        // an explicit seed value wins. Single-row responses carry the stored null.
        const listed = destinations.map((row) => ({
          ...row,
          shared_with:
            (seed.sharingFailed === true ? null : row.shared_with) ??
            (row.fingerprint === null ||
            row.fingerprint === undefined ||
            seed.sharingFailed === true
              ? null
              : destinations
                  .filter(
                    (other) => other.name !== row.name && other.fingerprint === row.fingerprint,
                  )
                  .sort((left, right) => (left.name < right.name ? -1 : 1))
                  .map((other) => ({
                    name: other.name,
                    source: 'destination',
                    enabled: other.enabled,
                  }))),
        }));
        await reply({ route, body: { destinations: listed } });
        return;
      }
      if (method === 'POST') {
        const body = recorded.body as {
          name: string;
          type: DestinationType;
          kind?: string;
          config: Record<string, string>;
          secrets: Record<string, string>;
        };
        const created = destinationWire({
          name: body.name,
          type: body.type,
          kind: typeof body.kind === 'string' ? body.kind : undefined,
          config: body.config,
          secrets: Object.fromEntries(
            Object.keys(body.secrets).map((key) => [
              key,
              key === 'url' ? 'https://hooks.example.com/****' : '****',
            ]),
          ),
        });
        destinations.push(created);
        await reply({ route, status: 201, body: { destination: created } });
        return;
      }
    }
    const urlKeyOf = (type: DestinationType): string =>
      type === 'webhook' ? 'url' : 'webhook_url';
    // A source is eligible by the server's rules: same app and type, filled, not the target.
    // Kind and enabled are not filters; a row with no URL secret is skipped.
    const eligibleSources = (target: DestinationWire): DestinationWire[] =>
      destinations.filter(
        (candidate) =>
          candidate.name !== target.name &&
          candidate.owner_app_id === target.owner_app_id &&
          candidate.type === target.type &&
          !candidate.pending &&
          candidate.secrets?.[urlKeyOf(candidate.type)] !== undefined,
      );
    // A target is eligible when an app owns it and it is a discord or webhook destination.
    const targetEligible = (target: DestinationWire): boolean =>
      target.owner_kind === 'app' &&
      Boolean(target.owner_app_id) &&
      (target.type === 'discord' || target.type === 'webhook');
    const suggestionsMatch =
      /^\/delivery\/v1\/admin\/destinations\/([^/]+)\/(url-suggestions|copy-url)$/.exec(pathname);
    if (suggestionsMatch !== null) {
      const target = destinations.find((candidate) => candidate.name === suggestionsMatch[1]);
      if (target === undefined) {
        await reply({ route, status: 404, body: { error: 'destination does not exist' } });
        return;
      }
      if (method === 'GET' && suggestionsMatch[2] === 'url-suggestions') {
        if (seed.urlSuggestionsError !== undefined) {
          const { status, message } = seed.urlSuggestionsError;
          await reply({ route, status, body: { error: message } });
          return;
        }
        const suggestions =
          target.pending && targetEligible(target)
            ? eligibleSources(target)
                // The server leaves out a candidate whose fingerprint cannot be computed.
                .filter((source) => typeof source.fingerprint === 'string')
                .map((source) => ({
                  name: source.name,
                  kind: source.kind,
                  masked_url: source.secrets?.[urlKeyOf(source.type)] ?? '',
                  fingerprint: source.fingerprint ?? null,
                  enabled: source.enabled,
                }))
            : [];
        await reply({ route, body: { suggestions } });
        return;
      }
      if (method === 'POST' && suggestionsMatch[2] === 'copy-url') {
        const source = (recorded.body as { source?: string }).source;
        const refusal = ({ code, message }: { code: string; message: string }) =>
          reply({ route, status: 409, body: { error: message, code } });
        if (seed.copyUrlRefusal !== undefined) {
          await refusal({ code: seed.copyUrlRefusal, message: 'copy refused' });
          return;
        }
        if (!target.pending) {
          await refusal({
            code: 'destination_already_filled',
            message: 'destination already has a URL',
          });
          return;
        }
        const origin = targetEligible(target)
          ? eligibleSources(target).find((candidate) => candidate.name === source)
          : undefined;
        if (origin === undefined) {
          await refusal({ code: 'copy_source_unavailable', message: 'source cannot be copied' });
          return;
        }
        const key = urlKeyOf(target.type);
        target.secrets = {
          ...target.secrets,
          [key]: origin.secrets?.[key] ?? '****',
          ...(target.type === 'webhook' ? { signing_secret: '****' } : {}),
        };
        target.pending = false;
        target.filled_by = 'operator';
        // A copy has the source's URL, so it has the source's fingerprint.
        target.fingerprint = origin.fingerprint ?? null;
        target.last_changed_by = 'operator';
        target.state = target.enabled ? 'active' : 'disabled';
        target.last_changed_at = nextChangeAt();
        await reply({ route, body: { destination: target } });
        return;
      }
    }
    const destinationMatch =
      /^\/delivery\/v1\/admin\/destinations\/([^/]+)(\/rotate-secret)?$/.exec(pathname);
    const sharedAppsMatch =
      /^\/delivery\/v1\/admin\/destinations\/([^/]+)\/shared-apps(?:\/([^/]+))?$/.exec(pathname);
    if (sharedAppsMatch !== null) {
      const sharedTarget = destinations.find((candidate) => candidate.name === sharedAppsMatch[1]);
      if (sharedTarget === undefined) {
        await reply({ route, status: 404, body: { error: 'destination does not exist' } });
        return;
      }
      const current = (sharedTarget.shared_apps as string[] | undefined) ?? [];
      if (method === 'POST' && sharedAppsMatch[2] === undefined) {
        const { app_id: appId } = recorded.body as { app_id: string };
        if (!current.includes(appId)) {
          sharedTarget.shared_apps = [...current, appId].sort();
        }
        sharedTarget.last_changed_by = 'operator';
        sharedTarget.last_changed_at = nextChangeAt();
        await reply({ route, body: { destination: sharedTarget } });
        return;
      }
      if (method === 'DELETE' && sharedAppsMatch[2] !== undefined) {
        if (seed.sharedAppRemoveError !== undefined) {
          const { status, message, code } = seed.sharedAppRemoveError;
          await reply({
            route,
            status,
            body: code === undefined ? { error: message } : { error: message, code },
          });
          return;
        }
        const appId = decodeURIComponent(sharedAppsMatch[2]);
        sharedTarget.shared_apps = current.filter((existing) => existing !== appId);
        sharedTarget.last_changed_by = 'operator';
        sharedTarget.last_changed_at = nextChangeAt();
        await reply({ route, body: { destination: sharedTarget } });
        return;
      }
    }
    if (destinationMatch !== null) {
      const target = destinations.find((candidate) => candidate.name === destinationMatch[1]);
      if (target === undefined) {
        await reply({ route, status: 404, body: { error: 'destination does not exist' } });
        return;
      }
      if (method === 'GET' && destinationMatch[2] === undefined) {
        await reply({ route, body: { destination: target } });
        return;
      }
      if (method === 'DELETE' && destinationMatch[2] === undefined) {
        destinations.splice(destinations.indexOf(target), 1);
        await reply({ route, body: { name: target.name, deleted: true } });
        return;
      }
      if (method === 'PATCH' && destinationMatch[2] === undefined) {
        const body = recorded.body as {
          enabled?: boolean;
          kind?: string;
          config?: Record<string, string>;
          secrets?: Record<string, string>;
        };
        if (seed.destinationPatchError !== undefined) {
          const { status, message, code } = seed.destinationPatchError;
          await reply({
            route,
            status,
            body: code === undefined ? { error: message } : { error: message, code },
          });
          return;
        }
        if (body.kind !== undefined && body.kind !== 'business' && body.kind !== 'health') {
          await reply({ route, status: 400, body: { error: 'invalid kind' } });
          return;
        }
        if (body.kind !== undefined) {
          target.kind = body.kind;
        }
        const filling = body.secrets !== undefined && Object.keys(body.secrets).length > 0;
        // The real hub needs the signing secret in the same PATCH that fills a pending webhook.
        if (
          filling &&
          target.pending &&
          target.type === 'webhook' &&
          body.secrets?.signing_secret === undefined
        ) {
          await reply({ route, status: 400, body: { error: 'invalid secrets.signing_secret' } });
          return;
        }
        if (typeof body.enabled === 'boolean') {
          target.enabled = body.enabled;
          target.disabled_reason = body.enabled ? null : OPERATOR_DISABLED_REASON;
          target.disabled_by = body.enabled ? null : 'operator';
        }
        // Config edits merge into the stored config; typed secrets stay masked on the wire.
        if (body.config !== undefined) {
          target.config = { ...target.config, ...body.config };
        }
        if (body.secrets !== undefined) {
          target.secrets = {
            ...target.secrets,
            ...Object.fromEntries(Object.keys(body.secrets).map((key) => [key, '****'])),
          };
        }
        if (filling) {
          target.pending = false;
          target.filled_by = 'operator';
          target.fingerprint = defaultFingerprint({ name: target.name, type: target.type });
        }
        if (!target.enabled) {
          target.state = 'disabled';
        } else {
          target.state = target.pending ? 'pending' : 'active';
        }
        target.last_changed_by = 'operator';
        target.last_changed_at = nextChangeAt();
        await reply({ route, body: { destination: target } });
        return;
      }
      if (method === 'POST' && destinationMatch[2] !== undefined) {
        target.config = { previous_secret_expires_at: '2026-10-18T08:12:44Z' };
        await reply({
          route,
          body: {
            destination: target,
            signing_secret: 'rotated_signing_secret_e2e_0123456789abcdef',
          },
        });
        return;
      }
    }
    if (pathname === '/delivery/v1/admin/routes') {
      if (method === 'GET') {
        if (seed.routesListError !== undefined) {
          const { status, message } = seed.routesListError;
          await reply({ route, status, body: { error: message } });
          return;
        }
        await reply({ route, body: { routes } });
        return;
      }
      if (method === 'POST') {
        const body = recorded.body as Json;
        const created = {
          id: (nextRouteId += 1),
          ...body,
          ...ownerWire({}),
          created_at: TIMESTAMP,
          updated_at: TIMESTAMP,
        };
        routes.push(created);
        await reply({ route, status: 201, body: { route: created } });
        return;
      }
    }
    const routeMatch = /^\/delivery\/v1\/admin\/routes\/(\d+)$/.exec(pathname);
    if (method === 'PATCH' && routeMatch !== null) {
      const target = routes.find((candidate) => candidate.id === Number(routeMatch[1]));
      if (target === undefined) {
        await reply({ route, status: 404, body: { error: 'route does not exist' } });
        return;
      }
      // An omitted field is left unchanged, as on the real endpoint.
      Object.assign(target, recorded.body as Json, { updated_at: TIMESTAMP });
      await reply({ route, body: { route: target } });
      return;
    }
    if (method === 'DELETE' && routeMatch !== null) {
      const index = routes.findIndex((candidate) => candidate.id === Number(routeMatch[1]));
      if (index === -1) {
        await reply({ route, status: 404, body: { error: 'route does not exist' } });
        return;
      }
      routes.splice(index, 1);
      await route.fulfill({ status: 204 });
      return;
    }
    if (method === 'GET' && pathname === '/delivery/v1/admin/deliveries') {
      const state = url.searchParams.get('state') ?? '';
      await reply({ route, body: { deliveries: deliveries[state] ?? [], parked_ttl_days: 7 } });
      return;
    }
    const attemptsMatch = /^\/delivery\/v1\/admin\/deliveries\/(\d+)\/attempts$/.exec(pathname);
    if (method === 'GET' && attemptsMatch !== null) {
      await reply({ route, body: { attempts: seed.attempts?.[Number(attemptsMatch[1])] ?? [] } });
      return;
    }
    const replayMatch = /^\/delivery\/v1\/admin\/deliveries\/(\d+)\/replay$/.exec(pathname);
    if (method === 'POST' && replayMatch !== null) {
      const id = Number(replayMatch[1]);
      deliveries.dead = deliveries.dead.filter((delivery) => delivery.id !== id);
      await reply({
        route,
        body: {
          delivery: {
            ...deliveryWire({ id, state: 'pending' }),
            attempt_count: 0,
            next_attempt_at: '2026-10-17T08:15:00Z',
          },
        },
      });
      return;
    }
    if (method === 'GET' && pathname === '/delivery/v1/admin/scheduled-messages') {
      await reply({ route, body: { scheduled_messages: scheduled, total: scheduled.length } });
      return;
    }
    if (method === 'GET' && pathname === '/delivery/v1/admin/held-messages') {
      if (seed.heldMessagesStatus !== undefined) {
        await reply({
          route,
          status: seed.heldMessagesStatus,
          body: { error: 'held messages unavailable' },
        });
        return;
      }
      await reply({
        route,
        body: seed.heldMessages ?? { apps: [], unassigned_checks: [], unassigned_total: 0 },
      });
      return;
    }
    if (method === 'GET' && pathname === '/delivery/v1/admin/watchdog') {
      if (seed.watchdogStatus !== undefined) {
        await reply({
          route,
          status: seed.watchdogStatus,
          body: { error: 'watchdog reports unavailable' },
        });
        return;
      }
      await reply({ route, body: seed.watchdog ?? watchdogFreshBody() });
      return;
    }
    if (method === 'GET' && pathname === '/delivery/v1/admin/held-failures') {
      if (seed.heldFailuresStatus !== undefined) {
        await reply({
          route,
          status: seed.heldFailuresStatus,
          body: { error: 'held failures unavailable' },
        });
        return;
      }
      await reply({ route, body: seed.heldFailures ?? { failures: [], total: 0 } });
      return;
    }
    const scheduledMatch = /^\/delivery\/v1\/admin\/scheduled-messages\/([^/]+)$/.exec(pathname);
    if (method === 'DELETE' && scheduledMatch !== null) {
      if (seed.cancelError !== undefined) {
        await reply({
          route,
          status: seed.cancelError.status,
          body: { error: seed.cancelError.message },
        });
        return;
      }
      const id = scheduledMatch[1];
      const found = scheduled.some((message) => message.message_id === id);
      scheduled = scheduled.filter((message) => message.message_id !== id);
      await reply({
        route,
        body: found
          ? { message_id: id, cancelled: true, status: 'cancelled' }
          : { message_id: id, cancelled: false, status: 'not_found' },
      });
      return;
    }
    // Reminders read views: seeded per app, else a no-catalog app with empty lists. Matched
    // on the path alone, so any query (cursor, limit, reason, person) is answered too.
    const remindersMatch =
      /^\/delivery\/v1\/admin\/reminders\/apps\/([^/]+)(?:\/(groups|items|preferences|fires))?$/.exec(
        pathname,
      );
    const remindersSettingsMatch =
      /^\/delivery\/v1\/admin\/reminders\/apps\/([^/]+)\/settings$/.exec(pathname);
    if (method === 'PATCH' && remindersSettingsMatch !== null) {
      await answerRemindersPatch({
        route,
        appId: decodeURIComponent(remindersSettingsMatch[1]),
        // A non-JSON body reaches the handler as a value it rejects as an invalid body.
        body: bodyIsJson ? parsedBody : [],
      });
      return;
    }
    if (method === 'GET' && remindersMatch !== null) {
      await answerReminders({
        route,
        appId: decodeURIComponent(remindersMatch[1]),
        list: remindersMatch[2] as RemindersList | undefined,
        search: url.searchParams,
      });
      return;
    }
    if (method === 'GET' && pathname === '/delivery/v1/admin/heartbeats') {
      if (seed.heartbeatsListError !== undefined) {
        const { status, message } = seed.heartbeatsListError;
        await reply({ route, status, body: { error: message } });
        return;
      }
      await reply({ route, body: { checks: heartbeats.map(withAllowlist) } });
      return;
    }
    if (pathname === '/delivery/v1/admin/access-hosts') {
      if (method === 'GET') {
        if (seed.accessHostsListError !== undefined) {
          const { status, message } = seed.accessHostsListError;
          await reply({ route, status, body: { error: message } });
          return;
        }
        await reply({
          route,
          body: {
            hosts: [...accessHosts].sort().map((host) => ({
              host,
              external_check_count: externalCheckCount(host),
            })),
          },
        });
        return;
      }
      if (method === 'POST') {
        if (seed.accessHostRegisterError !== undefined) {
          const { status, message } = seed.accessHostRegisterError;
          await reply({ route, status, body: { error: message } });
          return;
        }
        const host = normalizeAccessHost(String((recorded.body as Json).host ?? ''));
        if (accessHosts.includes(host)) {
          await reply({ route, status: 409, body: { error: 'access host already registered' } });
          return;
        }
        accessHosts = [...accessHosts, host];
        await reply({
          route,
          status: 201,
          body: { host, external_check_count: externalCheckCount(host) },
        });
        return;
      }
    }
    const accessHostMatch = /^\/delivery\/v1\/admin\/access-hosts\/([^/]+)$/.exec(pathname);
    if (method === 'DELETE' && accessHostMatch !== null) {
      const host = normalizeAccessHost(decodeURIComponent(accessHostMatch[1]));
      if (!accessHosts.includes(host)) {
        await reply({ route, status: 404, body: { error: 'access host not found' } });
        return;
      }
      const affected = externalCheckCount(host);
      accessHosts = accessHosts.filter((registered) => registered !== host);
      await reply({ route, body: { removed: true, affected_external_checks: affected } });
      return;
    }
    if (method === 'POST' && pathname === '/delivery/v1/admin/heartbeats') {
      const body = recorded.body as {
        app_id: string;
        name: string;
        label?: string | null;
        period_seconds: number;
        grace_seconds: number;
        destinations: string[];
        probe?: {
          url: string;
          expected_statuses: number[];
          body_match?: string;
          timeout_seconds: number;
          interval_seconds: number;
          access_token?: { client_id: string; client_secret: string };
          external?: boolean;
        };
      };
      if (seed.heartbeatCreateError !== undefined) {
        await reply({
          route,
          status: seed.heartbeatCreateError.status,
          body: { error: seed.heartbeatCreateError.message },
        });
        return;
      }
      // The real server refuses an app with no approved binding (the specs seed those).
      if (!identityBindings.some((binding) => binding.app_id === body.app_id)) {
        await reply({ route, status: 400, body: { error: 'unknown app' } });
        return;
      }
      if (heartbeats.some((check) => check.app_id === body.app_id && check.name === body.name)) {
        await reply({ route, status: 409, body: { error: 'check already exists' } });
        return;
      }
      // Probe period and grace are derived by the server: sending either is a 400.
      const sentBody = recorded.body as Json;
      if (
        body.probe !== undefined &&
        (sentBody.period_seconds !== undefined || sentBody.grace_seconds !== undefined)
      ) {
        await reply({
          route,
          status: 400,
          body: { error: 'period_seconds and grace_seconds are derived for probe checks' },
        });
        return;
      }
      if (body.probe !== undefined && !body.probe.url.startsWith('https://')) {
        await reply({ route, status: 400, body: { error: 'invalid probe.url' } });
        return;
      }
      if (refusesUnregisteredExternal(body.probe)) {
        await reply({ route, status: 400, body: { error: ACCESS_GATED_REFUSAL } });
        return;
      }
      const embedded = embeddedDestinations(body.destinations);
      if (embedded === null) {
        await reply({ route, status: 400, body: { error: 'unknown destination' } });
        return;
      }
      // A new check has not been pinged: it waits, with its first deadline ahead.
      const created = heartbeatWire({
        id: nextHeartbeatId,
        appId: body.app_id,
        name: body.name,
        displayLabel: mockLabel(body.label) ?? null,
        state: 'new',
        lastPingAt: null,
        lastPingKind: null,
        periodSeconds: body.probe === undefined ? body.period_seconds : body.probe.interval_seconds,
        graceSeconds: body.probe === undefined ? body.grace_seconds : PROBE_DERIVED_GRACE_SECONDS,
        destinations: embedded,
        ...(body.probe === undefined
          ? {}
          : {
              probe: {
                url: body.probe.url,
                expectedStatuses: body.probe.expected_statuses,
                bodyMatch: body.probe.body_match ?? null,
                timeoutSeconds: body.probe.timeout_seconds,
                intervalSeconds: body.probe.interval_seconds,
                hasAccessToken: body.probe.access_token !== undefined,
                external: body.probe.external === true,
              },
            }),
      });
      nextHeartbeatId += 1;
      // The real list is ordered by app_id, then name.
      heartbeats = [...heartbeats, created].sort((left, right) =>
        `${left.app_id as string}/${left.name as string}`.localeCompare(
          `${right.app_id as string}/${right.name as string}`,
        ),
      );
      await reply({ route, status: 201, body: { check: withAllowlist(created) } });
      return;
    }
    const heartbeatMatch = /^\/delivery\/v1\/admin\/heartbeats\/(\d+)(?:\/(pause|resume))?$/.exec(
      pathname,
    );
    if (heartbeatMatch !== null) {
      const id = Number(heartbeatMatch[1]);
      const action = heartbeatMatch[2] as string | undefined;
      if (method === 'DELETE' && action === undefined) {
        const found = heartbeats.some((check) => check.id === id);
        heartbeats = heartbeats.filter((check) => check.id !== id);
        await reply({ route, body: { id, deleted: found } });
        return;
      }
      if (method === 'PATCH' && action === undefined) {
        const body = recorded.body as {
          app_id?: string;
          name?: string;
          label?: string | null;
          period_seconds?: number;
          grace_seconds?: number;
          destinations?: string[];
          probe?: Json;
        };
        const existing = heartbeats.find((check) => check.id === id);
        if (existing === undefined) {
          await reply({ route, status: 404, body: { error: 'check not found' } });
          return;
        }
        if (seed.heartbeatPatchError !== undefined) {
          await reply({
            route,
            status: seed.heartbeatPatchError.status,
            body: { error: seed.heartbeatPatchError.message },
          });
          return;
        }
        // Probe settings merge into the stored probe; a push row has none to merge into.
        let mergedProbe: Json | undefined;
        if (body.probe !== undefined) {
          const storedProbe = existing.probe as Json | undefined;
          if (storedProbe === undefined) {
            await reply({
              route,
              status: 400,
              body: { error: 'probe config is not allowed on a push check' },
            });
            return;
          }
          mergedProbe = { ...storedProbe };
          let effectiveChange = false;
          for (const [key, value] of Object.entries(body.probe)) {
            if (key === 'access_token') {
              // Tri-state: absent keeps, null clears, an object replaces.
              mergedProbe.has_access_token = value !== null;
              effectiveChange = true;
              continue;
            }
            if (key === 'external') {
              // Not a VPS probe config change: no failure-streak or last-result reset.
              mergedProbe.external = value === true;
              continue;
            }
            if (JSON.stringify(mergedProbe[key]) !== JSON.stringify(value)) {
              effectiveChange = true;
            }
            if (value === null) {
              delete mergedProbe[key];
            } else {
              mergedProbe[key] = value;
            }
          }
          if (effectiveChange) {
            mergedProbe.consecutive_failures = 0;
            mergedProbe.last_result = null;
          }
          if (refusesUnregisteredExternal(mergedProbe)) {
            await reply({ route, status: 400, body: { error: ACCESS_GATED_REFUSAL } });
            return;
          }
        }
        // The identity is immutable: the real endpoint rejects any attempt to send it.
        if (body.app_id !== undefined || body.name !== undefined) {
          await reply({ route, status: 400, body: { error: 'app_id and name are immutable' } });
          return;
        }
        const embedded =
          body.destinations === undefined ? undefined : embeddedDestinations(body.destinations);
        if (embedded === null) {
          await reply({ route, status: 400, body: { error: 'unknown destination' } });
          return;
        }
        // An omitted field is left unchanged, as on the real endpoint.
        const updated: Json = {
          ...existing,
          ...(body.label === undefined ? {} : { label: mockLabel(body.label) ?? null }),
          ...(body.period_seconds === undefined ? {} : { period_seconds: body.period_seconds }),
          ...(body.grace_seconds === undefined ? {} : { grace_seconds: body.grace_seconds }),
          ...(embedded === undefined ? {} : { destinations: embedded }),
          ...(mergedProbe === undefined ? {} : { probe: mergedProbe }),
        };
        heartbeats = heartbeats.map((check) => (check.id === id ? updated : check));
        await reply({ route, body: { check: withAllowlist(updated) } });
        return;
      }
      if (method === 'POST' && action !== undefined) {
        heartbeats = heartbeats.map((check) =>
          check.id === id ? { ...check, paused: action === 'pause' } : check,
        );
        const updated = heartbeats.find((check) => check.id === id);
        if (updated === undefined) {
          await reply({ route, status: 404, body: { error: 'check not found' } });
          return;
        }
        await reply({ route, body: { check: withAllowlist(updated) } });
        return;
      }
    }
    if (method === 'GET' && pathname === '/delivery/v1/admin/app-identity/requests') {
      await reply({ route, body: { requests: identityRequests } });
      return;
    }
    if (method === 'GET' && pathname === '/delivery/v1/admin/app-identity/registrars') {
      // The real list counts the registrar's bindings; derive it so Unbind and delete stay honest.
      await reply({
        route,
        body: {
          registrars: identityRegistrars.map((registrar) => ({
            ...registrar,
            app_count: identityBindings.filter(
              (binding) => (binding.registrar as { id: number } | null)?.id === registrar.id,
            ).length,
          })),
        },
      });
      return;
    }
    const approveRegistrarMatch =
      /^\/delivery\/v1\/admin\/app-identity\/requests\/(\d+)\/approve-registrar$/.exec(pathname);
    if (method === 'POST' && approveRegistrarMatch !== null) {
      const id = Number(approveRegistrarMatch[1]);
      const found = identityRequests.find((candidate) => candidate.id === id);
      if (found === undefined) {
        await reply({ route, status: 404, body: { error: 'request does not exist' } });
        return;
      }
      if (seed.approveRegistrarError !== undefined) {
        await reply({
          route,
          status: seed.approveRegistrarError.status,
          body: { error: seed.approveRegistrarError.message },
        });
        return;
      }
      const registrar = identityRegistrarWire({
        id: Math.max(0, ...identityRegistrars.map((candidate) => candidate.id as number)) + 1,
        prefix: (recorded.body as { prefix: string }).prefix,
        repository: found.github_repository as string,
      });
      identityRegistrars = [...identityRegistrars, registrar];
      identityRequests = identityRequests.filter((candidate) => candidate.id !== id);
      await reply({ route, status: 201, body: { registrar } });
      return;
    }
    const registrarMatch = /^\/delivery\/v1\/admin\/app-identity\/registrars\/(\d+)$/.exec(
      pathname,
    );
    if (method === 'DELETE' && registrarMatch !== null) {
      const id = Number(registrarMatch[1]);
      const deleted = identityRegistrars.some((candidate) => candidate.id === id);
      const owned = identityBindings.filter(
        (binding) => (binding.registrar as { id: number } | null)?.id === id,
      );
      identityRegistrars = identityRegistrars.filter((candidate) => candidate.id !== id);
      identityBindings = identityBindings.filter((binding) => !owned.includes(binding));
      await reply({ route, body: { id, deleted, unbound_apps: owned.length } });
      return;
    }
    const acknowledgeMatch =
      /^\/delivery\/v1\/admin\/app-identity\/bindings\/([^/]+)\/acknowledge$/.exec(pathname);
    if (method === 'POST' && acknowledgeMatch !== null) {
      const appId = decodeURIComponent(acknowledgeMatch[1]);
      if (seed.acknowledgeError !== undefined) {
        if (seed.acknowledgeError.status === 404) {
          identityBindings = identityBindings.filter((binding) => binding.app_id !== appId);
        }
        await reply({
          route,
          status: seed.acknowledgeError.status,
          body: { error: seed.acknowledgeError.message },
        });
        return;
      }
      const existing = identityBindings.find((binding) => binding.app_id === appId);
      if (existing === undefined) {
        await reply({ route, status: 404, body: { error: 'binding does not exist' } });
        return;
      }
      // Idempotent: the first acknowledge time is kept.
      const acknowledged = {
        ...existing,
        acknowledged_at: existing.acknowledged_at ?? TIMESTAMP,
      };
      identityBindings = identityBindings.map((binding) =>
        binding.app_id === appId ? acknowledged : binding,
      );
      await reply({ route, body: { binding: acknowledged } });
      return;
    }
    if (
      method === 'POST' &&
      pathname === '/delivery/v1/admin/app-identity/bindings/acknowledge-all'
    ) {
      if (seed.acknowledgeAllError !== undefined) {
        await reply({
          route,
          status: seed.acknowledgeAllError.status,
          body: { error: seed.acknowledgeAllError.message },
        });
        return;
      }
      const listed = new Set((recorded.body as { app_ids: string[] }).app_ids);
      let acknowledged = 0;
      identityBindings = identityBindings.map((binding) => {
        // Only still-unseen registrar apps in the list change; anything else is skipped silently.
        if (
          listed.has(binding.app_id as string) &&
          binding.registrar !== null &&
          binding.acknowledged_at === null
        ) {
          acknowledged += 1;
          return { ...binding, acknowledged_at: TIMESTAMP };
        }
        return binding;
      });
      await reply({ route, body: { acknowledged } });
      return;
    }
    if (method === 'GET' && pathname === '/delivery/v1/admin/app-identity/bindings') {
      await reply({ route, body: { bindings: identityBindings } });
      return;
    }
    const identityRequestMatch =
      /^\/delivery\/v1\/admin\/app-identity\/requests\/(\d+)\/(approve|reject)$/.exec(pathname);
    if (method === 'POST' && identityRequestMatch !== null) {
      const id = Number(identityRequestMatch[1]);
      const action = identityRequestMatch[2];
      const found = identityRequests.find((candidate) => candidate.id === id);
      if (found === undefined) {
        await reply({ route, status: 404, body: { error: 'request not found' } });
        return;
      }
      if (seed.approveError !== undefined && action === 'approve') {
        await reply({
          route,
          status: seed.approveError.status,
          body: { error: seed.approveError.message },
        });
        return;
      }
      if (action === 'approve') {
        identityRequests = identityRequests.filter((candidate) => candidate.id !== id);
        const binding = identityBindingWire({ appId: found.app_id as string });
        identityBindings = [...identityBindings, binding];
        await reply({ route, status: 201, body: { binding } });
        return;
      }
      const rejected = { ...found, status: 'rejected' };
      identityRequests = identityRequests.map((candidate) =>
        candidate.id === id ? rejected : candidate,
      );
      await reply({ route, body: { request: rejected } });
      return;
    }
    const identityKeyMatch = /^\/delivery\/v1\/admin\/app-identity\/keys\/(\d+)\/revoke$/.exec(
      pathname,
    );
    if (method === 'POST' && identityKeyMatch !== null) {
      if (seed.revokeError !== undefined) {
        await reply({
          route,
          status: seed.revokeError.status,
          body: { error: seed.revokeError.message },
        });
        return;
      }
      const id = Number(identityKeyMatch[1]);
      const existing = identityBindings
        .flatMap((binding) => binding.keys as Json[])
        .find((identityKey) => identityKey.id === id);
      if (existing === undefined) {
        await reply({ route, status: 404, body: { error: 'key not found' } });
        return;
      }
      const revoked = {
        ...existing,
        state: 'revoked',
        revoked_at: TIMESTAMP,
        revoked_reason: 'operator',
      };
      identityBindings = identityBindings.map((binding) => ({
        ...binding,
        keys: (binding.keys as Json[]).map((identityKey) =>
          identityKey.id === id ? revoked : identityKey,
        ),
      }));
      await reply({ route, body: { key: revoked } });
      return;
    }
    const identityBindingMatch = /^\/delivery\/v1\/admin\/app-identity\/bindings\/([^/]+)$/.exec(
      pathname,
    );
    if (method === 'DELETE' && identityBindingMatch !== null) {
      const appId = decodeURIComponent(identityBindingMatch[1]);
      const deleted = identityBindings.some((binding) => binding.app_id === appId);
      identityBindings = identityBindings.filter((binding) => binding.app_id !== appId);
      await reply({ route, body: { app_id: appId, deleted } });
      return;
    }
    if (method === 'GET' && pathname === '/delivery/v1/admin/personal-destinations') {
      const personHash = url.searchParams.get('person_hash');
      const served =
        personHash === null
          ? personalDestinations
          : personalDestinations.filter((row) => row.person_hash === personHash);
      await reply({
        route,
        body: {
          personal_destinations: served,
          total: seed.personalDestinationsTotal ?? served.length,
        },
      });
      return;
    }
    const personalMatch = /^\/delivery\/v1\/admin\/personal-destinations\/(\d+)$/.exec(pathname);
    if (personalMatch !== null && (method === 'PATCH' || method === 'DELETE')) {
      const id = Number(personalMatch[1]);
      const existing = personalDestinations.find((row) => row.id === id);
      if (existing === undefined) {
        await reply({
          route,
          status: 404,
          body: { error: 'personal destination does not exist' },
        });
        return;
      }
      if (method === 'DELETE') {
        personalDestinations = personalDestinations.filter((row) => row.id !== id);
        await reply({ route, body: { id, deleted: true } });
        return;
      }
      const body = recorded.body as { enabled: boolean; disabled_reason?: string };
      const updated: Json = {
        ...existing,
        enabled: body.enabled,
        disabled_by: body.enabled ? null : 'operator',
        disabled_reason: body.enabled ? null : (body.disabled_reason ?? null),
      };
      personalDestinations = personalDestinations.map((row) => (row.id === id ? updated : row));
      await reply({ route, body: { personal_destination: updated } });
      return;
    }
    if (method === 'POST' && pathname === '/delivery/v1/admin/messages') {
      // Like the hub: an app-owned destination is usable only by its owning app; any other app
      // id reads as unknown.
      const envelope = recorded.body as { app_id: string; to: { destination: string } };
      const named = destinations.find(
        (destination) => destination.name === envelope.to.destination,
      );
      if (named?.owner_kind === 'app' && named.owner_app_id !== envelope.app_id) {
        await reply({ route, status: 400, body: { error: 'unknown destination' } });
        return;
      }
      await reply({
        route,
        status: 201,
        body: {
          message: {
            message_id: 'b3a1c6f0-1111-4222-8333-444455556666',
            status: 'delivered',
            deliveries: [
              {
                id: 1,
                destination: (recorded.body as { to: { destination: string } }).to.destination,
                state: 'delivered',
                dead_reason: null,
                attempt_count: 1,
                last_status_code: 200,
                next_attempt_at: null,
                delivered_at: TIMESTAMP,
              },
            ],
          },
        },
      });
      return;
    }

    mock.unmocked.push(`${method} ${pathname}${url.search}`);
    await reply({ route, status: 404, body: { error: 'unmocked' } });
  });
  return mock;
}
