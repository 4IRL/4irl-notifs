// Typed client for the delivery-api operator tier, reached same-origin through
// the `/delivery/*` Pages Function. The wire shape is snake_case JSON; this
// module maps it to camelCase TypeScript at the boundary, mirroring
// personClient.ts.

import { strings } from '../strings';
import { trimHeartbeatLabel } from '../validation';
import { ApiError } from './client';

export type DestinationType = 'ntfy' | 'discord' | 'webhook';
export type PersonalDestinationType = DestinationType | 'webpush';
export type DeliveryDestinationType = DestinationType | 'webpush';

export type DeliveryState = 'pending' | 'parked' | 'delivered' | 'dead';

/** Who owns a registry object. `unknown` is the fail-closed reading of a missing,
 *  unrecognised or inconsistent wire owner; it is never shown as `operator`. */
export type OwnerKind = 'operator' | 'app' | 'unknown';

/** The owner fields every destination, route and check view carries. */
export interface OwnerFields {
  ownerKind: OwnerKind;
  /** The owning app's id; non-null only when `ownerKind` is `app`. */
  ownerAppId: string | null;
}

export type DestinationState = 'pending' | 'active' | 'disabled';
export type DestinationKind = 'business' | 'health';
/** How an app's manifest declares a destination: `env` (the deploy supplies the
 *  URL) or `runtime` (the operator fills it in the hub). */
export type ManifestForm = 'env' | 'runtime';
export type DestinationActor = 'app' | 'operator';
export type DestinationDisabledBy = 'app' | 'operator' | 'system';

/** A delivery destination as listed by the registry. Secret values are masked
 *  by the server and are display-only. */
export interface DestinationSummary extends OwnerFields {
  id: number;
  state: DestinationState;
  pending: boolean;
  kind: DestinationKind;
  filledBy: DestinationActor | null;
  disabledBy: DestinationDisabledBy | null;
  lastChangedBy: DestinationActor | null;
  lastChangedAt: string;
  /** Deliveries parked on this destination (operator-only; not rendered yet). */
  waitingCount: number;
  /** When the oldest parked delivery began waiting; null when none. */
  oldestWaitingAt: string | null;
  name: string;
  type: DestinationType;
  enabled: boolean;
  disabledReason: string | null;
  config: Record<string, string>;
  secrets: Record<string, string>;
  createdAt: string;
  updatedAt: string;
  /** 8-hex keyed URL digest; null when the row has no readable URL (admin list only). */
  fingerprint: string | null;
  /** Other destinations on the same URL; null when unknown (list only, never from a mutation). */
  sharedWith: SharedDestination[] | null;
  /** Other apps the operator lets use this app-owned destination ("Also usable by"); `[]` when none. */
  sharedApps: string[];
  /** The manifest form an app's deploy reported; null when unknown or not app-declared. */
  manifestForm: ManifestForm | null;
}

/** Another destination whose URL equals this one's. */
export interface SharedDestination {
  name: string;
  source: 'destination' | 'personal';
  enabled: boolean;
}

/** A routing rule mapping an app/channel pattern to destinations. */
export interface RouteSummary extends OwnerFields {
  id: number;
  appPattern: string;
  channelPattern: string;
  destinations: string[];
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

/** An operator-view delivery (admin list and replay). */
export interface DeliverySummary {
  id: number;
  messageId: string;
  appId: string;
  channel: string;
  destination: string;
  destinationType: DeliveryDestinationType;
  state: DeliveryState;
  deadReason: string | null;
  attemptCount: number;
  lastStatusCode: number | null;
  nextAttemptAt: string | null;
  deliveredAt: string | null;
  createdAt: string;
  updatedAt: string;
  targetKind: DeliveryTargetKind;
  /** The message's recipient hash for recipient and personal rows, else null. */
  personHash: string | null;
  /** True while the destination exists with no URL (a snapshot; a missing flag reads false). */
  destinationPending: boolean;
  /** The first-park expiry; null until the delivery was parked. */
  parkedUntil: string | null;
}

/** Which kind of target a delivery went to. */
export type DeliveryTargetKind = 'destination' | 'recipient' | 'personal' | 'broadcast';

/** One delivery attempt. */
export interface AttemptSummary {
  attemptNumber: number;
  outcome: string;
  statusCode: number | null;
  latencyMs: number;
  error: string | null;
  responseSnippet: string | null;
  startedAt: string;
}

/** A delivery as embedded in an app-facing message response. */
export interface SubmittedDelivery {
  id: number;
  destination: string;
  state: string;
  deadReason: string | null;
  attemptCount: number;
  lastStatusCode: number | null;
  nextAttemptAt: string | null;
  deliveredAt: string | null;
}

/** The app-facing message response used by send-test. */
export interface MessageSummary {
  messageId: string;
  /**
   * Message-level statuses also include `unrouted` (held, no destination yet) and
   * `release_failed`. This stays a plain string and `DeliveryState` is not widened.
   */
  status: string;
  deliveries: SubmittedDelivery[];
}

export interface MigrationFailure {
  version: number;
  error: string;
  failedAt: string;
}

/** Freshness of the heartbeat checker loop as reported by GET /readyz. */
export interface HeartbeatCheckerStatus {
  lastTickAt: string | null;
  stale: boolean;
}

/** Outcome of GET /readyz. getReadiness never throws: every failure mode is a
 *  member of this union. */
export type ReadinessResult =
  | {
      kind: 'ok' | 'schema_mismatch';
      schemaVersion: number;
      expectedSchemaVersion: number;
      lastMigrationFailure: MigrationFailure | null;
      /** An absent or malformed wire field reads as stale, never as an error. */
      heartbeatChecker: HeartbeatCheckerStatus;
    }
  | { kind: 'unavailable' }
  | { kind: 'unreachable'; message: string };

export interface CreateDestinationParams {
  name: string;
  type: DestinationType;
  enabled?: boolean;
  kind?: DestinationKind;
  config: Record<string, string>;
  secrets: Record<string, string>;
}

/** An omitted field is left unchanged server-side; name and type are never sent. */
export interface UpdateDestinationParams {
  name: string;
  enabled?: boolean;
  config?: Record<string, string>;
  secrets?: Record<string, string>;
  kind?: DestinationKind;
}

export interface DestinationNameParam {
  name: string;
}

export interface DestinationSharedAppParams {
  name: string;
  appId: string;
}

export interface RotateSecretParams {
  name: string;
  overlapHours: number;
}

export interface RotateSecretResult {
  destination: DestinationSummary;
  signingSecret: string;
}

/** A same-type URL the owning app already holds; only the masked form ever reaches the browser. */
export interface UrlSuggestion {
  name: string;
  kind: DestinationKind;
  maskedUrl: string;
  /** 8 lowercase hex characters of the keyed URL digest; null when absent or malformed. */
  fingerprint: string | null;
  enabled: boolean;
}

export interface CopyDestinationUrlParams {
  name: string;
  /** The suggestion row whose URL is copied server-side. */
  source: string;
}

export interface SendTestParams {
  destination: string;
  /** The destination's owning app: the hub lets only that app send to an app-owned row. */
  ownerAppId: string | null;
}

export interface CreateRouteParams {
  appPattern: string;
  channelPattern: string;
  destinations: string[];
  enabled?: boolean;
}

export interface UpdateRouteParams {
  id: number;
  appPattern?: string;
  channelPattern?: string;
  destinations?: string[];
  enabled?: boolean;
}

export interface RouteIdParam {
  id: number;
}

export interface ListDeliveriesParams {
  state: DeliveryState;
  limit?: number;
}

/** The operator delivery list plus how long delivery-api lets a delivery stay parked. */
export interface DeliveryList {
  deliveries: DeliverySummary[];
  /** Days a parked delivery waits for its destination; null when the server did not say. */
  parkedTtlDays: number | null;
}

export interface DeliveryIdParam {
  deliveryId: number;
}

/** A scheduled (not yet released) message in the operator Pending sends list. */
export interface ScheduledMessageSummary {
  messageId: string;
  appId: string;
  channel: string;
  idempotencyKey: string;
  deliverAt: string;
  createdAt: string;
  /**
   * True when the message targets `to.recipient`; `destinations` is then empty.
   * A recipient message fans out to the person's ntfy topic plus their opted-in
   * personal destinations (`@personal_<id>` deliveries), none of which are listed here.
   */
  recipient: boolean;
  /** True when the message targets `to.broadcast`; `destinations` is then empty. */
  broadcast: boolean;
  destinations: { name: string; type: DestinationType }[];
}

export interface ListScheduledMessagesParams {
  limit?: number;
}

export interface ScheduledMessagesList {
  items: ScheduledMessageSummary[];
  /** Every scheduled message, so the UI can say the list is truncated. */
  total: number;
}

/** Held (unrouted) messages waiting for a destination, per app. */
export interface HeldAppCount {
  appId: string;
  count: number;
  oldestAt: string;
}

/** A heartbeat check whose pending alert has no deliverable destination. */
export interface UnassignedCheck {
  checkId: number;
  appId: string;
  name: string;
  pendingAlert: string;
}

export interface HeldMessages {
  apps: HeldAppCount[];
  unassignedChecks: UnassignedCheck[];
  unassignedTotal: number;
}

/** A held message whose release failed. */
export interface HeldFailure {
  messageId: string;
  appId: string;
  channel: string;
  reason: string;
  failedAt: string;
}

export interface HeldFailuresList {
  items: HeldFailure[];
  /** Every release failure, so the UI can say the list is truncated. */
  total: number;
}

/** One probed target in the watchdog's latest report. */
export interface WatchdogTarget {
  id: string;
  ok: boolean;
  detail: string | null;
  httpStatus: number | null;
  durationMs: number | null;
}

/** The watchdog's latest report; `reportedAt`/`runAt` are null when never reported. */
export interface WatchdogStatus {
  reportedAt: string | null;
  runAt: string | null;
  stale: boolean;
  staleAfterSeconds: number;
  targets: WatchdogTarget[];
}

interface WatchdogTargetWire {
  id: string;
  ok: boolean;
  detail: string | null;
  http_status: number | null;
  duration_ms: number | null;
}

interface WatchdogStatusWire {
  reported_at: string | null;
  run_at: string | null;
  stale: boolean;
  stale_after_seconds: number;
  targets: WatchdogTargetWire[] | null;
}

interface HeldAppWire {
  app_id: string;
  count: number;
  oldest_at: string;
}

interface UnassignedCheckWire {
  check_id: number;
  app_id: string;
  name: string;
  pending_alert: string;
}

interface HeldMessagesWire {
  apps?: HeldAppWire[] | null;
  unassigned_checks?: UnassignedCheckWire[] | null;
  unassigned_total: number;
}

interface HeldFailureWire {
  message_id: string;
  app_id: string;
  channel: string;
  reason: string;
  failed_at: string;
}

interface HeldFailuresWire {
  failures?: HeldFailureWire[] | null;
  total: number;
}

export interface CancelScheduledMessageParams {
  id: string;
}

export interface CancelScheduledMessageResult {
  messageId: string;
  cancelled: boolean;
  /** The message status, or `not_found`. */
  status: string;
}

/** The derived state of a heartbeat check; `late` is computed server-side and never alerted on. */
export type HeartbeatState = 'new' | 'up' | 'late' | 'down';

export type HeartbeatPingKind = 'success' | 'fail';

/** An alert destination of a check, as embedded in the check view. */
export interface HeartbeatDestination {
  name: string;
  type: DestinationType;
  enabled: boolean;
}

/** A heartbeat check as listed by the operator API. */
export interface HeartbeatCheck extends OwnerFields {
  id: number;
  appId: string;
  name: string;
  /** Operator-set display label (trimmed, non-empty) or null; never part of the ping identity. */
  label: string | null;
  periodSeconds: number;
  graceSeconds: number;
  paused: boolean;
  state: HeartbeatState;
  lastPingAt: string | null;
  lastPingKind: HeartbeatPingKind | null;
  /** Only populated while the check is down. */
  downSince: string | null;
  /** anchor + period + grace; rendered even for paused and down checks. */
  deadlineAt: string;
  destinations: HeartbeatDestination[];
  /** Why the check is down; non-null only while down. An unknown value is kept raw. */
  downReason: string | null;
  /** Website probe settings; null for a push check (kind is derived from this). */
  probe: HeartbeatProbe | null;
  /** True when the check's host is registered under Access hosts (admin view field). */
  accessHostAllowlisted: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AccessHost {
  host: string;
  externalCheckCount: number;
}

export interface RemoveAccessHostResult {
  removed: boolean;
  affectedExternalChecks: number;
}

export interface AccessHostParam {
  host: string;
}

export interface HeartbeatProbeResult {
  at: string;
  status: number | null;
  reason: string | null;
}

export interface HeartbeatProbe {
  url: string;
  expectedStatuses: number[];
  bodyMatch: string | null;
  timeoutSeconds: number;
  intervalSeconds: number;
  consecutiveFailures: number;
  /** Null when the server sent anything but a positive integer: show no progress. */
  failureThreshold: number | null;
  hasAccessToken: boolean;
  /** True when the watchdog Worker also probes this check from outside the VPS. */
  external: boolean;
  lastResult: HeartbeatProbeResult | null;
}

export interface ProbeConfigInput {
  url: string;
  expectedStatuses: number[];
  bodyMatch: string | null;
  timeoutSeconds: number;
  intervalSeconds: number;
  external?: boolean;
}

export interface AccessTokenInput {
  clientId: string;
  clientSecret: string;
}

export type CreateHeartbeatParams =
  | {
      kind: 'push';
      appId: string;
      name: string;
      label?: string;
      destinations: string[];
      periodSeconds: number;
      graceSeconds: number;
    }
  | {
      kind: 'probe';
      appId: string;
      name: string;
      label?: string;
      destinations: string[];
      probe: ProbeConfigInput;
      accessToken?: AccessTokenInput;
    };

/**
 * An omitted field is left unchanged server-side; app_id and name are immutable and never sent.
 * `accessToken`: undefined omits the key, null clears the stored credentials, an object replaces them.
 * `label`: undefined omits the key, null clears the display label, a string is sent as-is.
 */
export interface UpdateHeartbeatParams {
  id: number;
  label?: string | null;
  periodSeconds?: number;
  graceSeconds?: number;
  destinations?: string[];
  probe?: Partial<ProbeConfigInput>;
  accessToken?: AccessTokenInput | null;
}

export interface HeartbeatIdParam {
  id: number;
}

/**
 * Status of an identity request. `unknown` is anything this build does not
 * recognise (fail closed: it renders as an explicit unknown state, offers no
 * Approve, and is never read as pending).
 */
export type IdentityRequestStatus = 'pending' | 'rejected' | 'unknown';

/**
 * What an identity request asks for. `unknown` is anything this build does not recognise
 * (fail closed: no actions are offered for it).
 */
export type IdentityRequestKind = 'app' | 'registrar' | 'unknown';

/** A workflow's request (filed by its first deploy) for a delivery identity, for one app or a registrar. */
export interface IdentityRequest {
  id: number;
  kind: IdentityRequestKind;
  /** Null for a registrar request (it names no single app) and for an unknown kind. */
  appId: string | null;
  githubRepository: string;
  githubRepositoryId: number;
  workflowPath: string;
  gitRef: string;
  environment: string | null;
  githubRunId: string;
  status: IdentityRequestStatus;
  createdAt: string;
  updatedAt: string;
}

/** `unknown` is anything this build does not recognise (fail closed: shown, never read as active). */
export type IdentityKeyState = 'active' | 'superseded' | 'revoked' | 'unknown';

/** A delivery key as the operator sees it: only the hint, never the key itself. */
export interface IdentityKey {
  id: number;
  appId: string;
  keyHint: string;
  state: IdentityKeyState;
  createdAt: string;
  supersededAt: string | null;
  revokedAt: string | null;
  revokedReason: string | null;
  lastUsedAt: string | null;
}

/** An approved app identity: the GitHub workflow bound to an app id, with its keys. */
export interface IdentityBinding {
  appId: string;
  githubRepository: string;
  githubRepositoryId: number;
  githubOwnerId: number;
  workflowPath: string;
  gitRef: string;
  environment: string | null;
  approvedAt: string;
  /** The registrar that created this app, or null for an app approved one by one. */
  registrar: { id: number; prefix: string } | null;
  /** When the operator first saw this app; null for a registrar-created app not yet seen. */
  acknowledgedAt: string | null;
  keys: IdentityKey[];
}

/** A workflow approved to create apps under a reserved prefix. */
export interface IdentityRegistrar {
  id: number;
  prefix: string;
  githubRepository: string;
  githubRepositoryId: number;
  githubOwnerId: number;
  workflowPath: string;
  gitRef: string;
  environment: string | null;
  approvedAt: string;
  appCount: number;
  /** The server's cap on apps per registrar; the UI never hard-codes it. */
  appLimit: number;
}

export interface IdentityRequestIdParam {
  id: number;
}

export interface ApproveRegistrarParam {
  id: number;
  prefix: string;
}

export interface DeleteRegistrarParam {
  id: number;
}

export interface DeleteRegistrarResult {
  id: number;
  deleted: boolean;
  unboundApps: number;
}

export interface AcknowledgeBindingParam {
  appId: string;
}

export interface AcknowledgeAllBindingsParam {
  appIds: string[];
}

export interface IdentityKeyIdParam {
  id: number;
}

export interface UnbindAppParam {
  appId: string;
}

export interface UnbindAppResult {
  appId: string;
  deleted: boolean;
}

/** Who disabled a personal destination; `null` while it is enabled. */
export type PersonalDisabledBy = 'app' | 'operator' | 'system';

/** A person's own endpoint as the operator sees it (the admin view). Secrets are masked. */
export interface PersonalDestinationSummary {
  id: number;
  personHash: string;
  label: string;
  type: PersonalDestinationType;
  config: Record<string, string>;
  secrets: Record<string, string>;
  enabled: boolean;
  /** `null` while enabled, and for a disabler this build does not recognise. */
  disabledBy: PersonalDisabledBy | null;
  disabledReason: string | null;
  registeredByAppId: string;
  /** True when the registering app was removed; no app can edit the row any more. */
  registrarRemoved: boolean;
  /** The apps this endpoint receives messages from, sorted. */
  optedInAppIds: string[];
  createdAt: string;
  updatedAt: string;
}

export interface ListPersonalDestinationsParams {
  /** Narrows the list to one person; omitted lists everyone's. */
  personHash?: string;
}

export interface PersonalDestinationsList {
  personalDestinations: PersonalDestinationSummary[];
  /** The full count, which exceeds `personalDestinations.length` when the list is capped. */
  total: number;
}

export interface SetPersonalDestinationEnabledParams {
  id: number;
  enabled: boolean;
  disabledReason?: string;
}

export interface PersonalDestinationIdParam {
  id: number;
}

export type ReminderCapSource = 'override' | 'catalog' | 'default';

/** Exactly one settings key per write: the type forbids both and neither. */
export type RemindersSettingsPatch = { paused: boolean } | { capOverride: number | null };

export interface ReminderSettings {
  paused: boolean;
  capOverride: number | null;
  effectiveCap: number;
  capSource: ReminderCapSource;
  capBounds: { min: number; max: number } | null;
}

export interface ReminderLoop {
  enabled: boolean;
  lastRunAt: string | null;
  stale: boolean;
}

export interface ReminderSummary {
  appId: string;
  catalogExists: boolean;
  settings: ReminderSettings;
  loop: ReminderLoop;
  counts: { groups: number; items: number; preferences: number };
  fallbacks: { windowDays: number; byPerson: Record<string, number> };
}

export interface ReminderGroupDestination {
  destinationId: number;
  name: string | null;
  status: string;
}

export interface ReminderGroup {
  groupKey: string;
  label: string;
  zone: string | null;
  members: string[];
  destinations: ReminderGroupDestination[];
}

export interface ReminderStage {
  stage: string;
  at: string;
}

export interface ReminderItem {
  itemId: string;
  type: string;
  groupKey: string;
  label: string;
  url: string | null;
  actor: string | null;
  audience: string[];
  zone: string | null;
  stageEpoch: number;
  expiresAt: string;
  stages: ReminderStage[];
}

export interface ReminderPreferenceType {
  type: string;
  enabled: boolean | null;
  routing: string | null;
  personalDestinationId: number | null;
}

export interface ReminderPreference {
  personHash: string;
  zone: string | null;
  enabled: boolean;
  types: ReminderPreferenceType[];
  mutedItems: string[];
}

export interface ReminderFire {
  status: string;
  outcome: string | null;
  reason: string | null;
  personHash: string | null;
  destinationId: number | null;
  groupKey: string | null;
  type: string;
  item: string | null;
  slotAt: string;
  zone: string | null;
}

export interface ReminderPage<T> {
  rows: T[];
  nextCursor: string | null;
}

export interface ListRemindersParams {
  appId: string;
  cursor?: string;
  limit?: number;
}

export interface ListReminderFiresParams extends ListRemindersParams {
  reason?: string;
  person?: string;
}

/** Configuration for createDeliveryApiClient. */
export interface DeliveryApiClientConfig {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

/** The delivery-api surface consumed by the admin UI. */
export interface DeliveryApiClient {
  getReadiness(): Promise<ReadinessResult>;
  listDestinations(): Promise<DestinationSummary[]>;
  getDestination(params: DestinationNameParam): Promise<DestinationSummary>;
  createDestination(params: CreateDestinationParams): Promise<DestinationSummary>;
  updateDestination(params: UpdateDestinationParams): Promise<DestinationSummary>;
  deleteDestination(param: DestinationNameParam): Promise<void>;
  addDestinationSharedApp(params: DestinationSharedAppParams): Promise<DestinationSummary>;
  removeDestinationSharedApp(params: DestinationSharedAppParams): Promise<DestinationSummary>;
  rotateSecret(params: RotateSecretParams): Promise<RotateSecretResult>;
  listUrlSuggestions(params: DestinationNameParam): Promise<UrlSuggestion[]>;
  copyDestinationUrl(params: CopyDestinationUrlParams): Promise<DestinationSummary>;
  sendTest(params: SendTestParams): Promise<MessageSummary>;
  listRoutes(): Promise<RouteSummary[]>;
  createRoute(params: CreateRouteParams): Promise<RouteSummary>;
  updateRoute(params: UpdateRouteParams): Promise<RouteSummary>;
  deleteRoute(param: RouteIdParam): Promise<void>;
  listDeliveries(params: ListDeliveriesParams): Promise<DeliveryList>;
  listAttempts(param: DeliveryIdParam): Promise<AttemptSummary[]>;
  replayDelivery(param: DeliveryIdParam): Promise<DeliverySummary>;
  listScheduledMessages(params: ListScheduledMessagesParams): Promise<ScheduledMessagesList>;
  cancelScheduledMessage(
    params: CancelScheduledMessageParams,
  ): Promise<CancelScheduledMessageResult>;
  getHeldMessages(): Promise<HeldMessages>;
  getWatchdogStatus(): Promise<WatchdogStatus>;
  getRemindersSummary(params: { appId: string }): Promise<ReminderSummary>;
  updateRemindersSettings(params: {
    appId: string;
    patch: RemindersSettingsPatch;
  }): Promise<ReminderSettings>;
  listReminderGroups(params: ListRemindersParams): Promise<ReminderPage<ReminderGroup>>;
  listReminderItems(params: ListRemindersParams): Promise<ReminderPage<ReminderItem>>;
  listReminderPreferences(params: ListRemindersParams): Promise<ReminderPage<ReminderPreference>>;
  listReminderFires(params: ListReminderFiresParams): Promise<ReminderPage<ReminderFire>>;
  listHeldFailures(): Promise<HeldFailuresList>;
  listHeartbeats(): Promise<HeartbeatCheck[]>;
  createHeartbeat(params: CreateHeartbeatParams): Promise<HeartbeatCheck>;
  updateHeartbeat(params: UpdateHeartbeatParams): Promise<HeartbeatCheck>;
  deleteHeartbeat(param: HeartbeatIdParam): Promise<void>;
  pauseHeartbeat(param: HeartbeatIdParam): Promise<HeartbeatCheck>;
  resumeHeartbeat(param: HeartbeatIdParam): Promise<HeartbeatCheck>;
  listAccessHosts(): Promise<AccessHost[]>;
  registerAccessHost(params: AccessHostParam): Promise<AccessHost>;
  removeAccessHost(params: AccessHostParam): Promise<RemoveAccessHostResult>;
  listIdentityRequests(): Promise<IdentityRequest[]>;
  approveIdentityRequest(param: IdentityRequestIdParam): Promise<IdentityBinding>;
  rejectIdentityRequest(param: IdentityRequestIdParam): Promise<IdentityRequest>;
  approveRegistrarRequest(param: ApproveRegistrarParam): Promise<IdentityRegistrar>;
  listRegistrars(): Promise<IdentityRegistrar[]>;
  deleteRegistrar(param: DeleteRegistrarParam): Promise<DeleteRegistrarResult>;
  listIdentityBindings(): Promise<IdentityBinding[]>;
  acknowledgeBinding(param: AcknowledgeBindingParam): Promise<IdentityBinding>;
  acknowledgeAllBindings(param: AcknowledgeAllBindingsParam): Promise<number>;
  revokeIdentityKey(param: IdentityKeyIdParam): Promise<IdentityKey>;
  unbindApp(param: UnbindAppParam): Promise<UnbindAppResult>;
  listPersonalDestinations(
    params?: ListPersonalDestinationsParams,
  ): Promise<PersonalDestinationsList>;
  setPersonalDestinationEnabled(
    params: SetPersonalDestinationEnabledParams,
  ): Promise<PersonalDestinationSummary>;
  deletePersonalDestination(param: PersonalDestinationIdParam): Promise<void>;
}

/** Owner fields as sent on the wire; optional because an older server omits them. */
interface OwnerWire {
  owner_kind?: string | null;
  owner_app_id?: string | null;
}

export interface DestinationWire extends OwnerWire {
  id: number;
  state: string;
  pending: boolean;
  kind: string;
  manifest_declared: boolean;
  manifest_form?: string | null;
  filled_by: string | null;
  disabled_by: string | null;
  last_changed_by: string;
  last_changed_at: string;
  name: string;
  type: DestinationType;
  enabled: boolean;
  disabled_reason: string | null;
  config: Record<string, string> | null;
  secrets: Record<string, string> | null;
  created_at: string;
  updated_at: string;
  waiting_count: number;
  oldest_waiting_at: string | null;
  fingerprint?: string | null;
  shared_with?: SharedDestinationWire[] | null;
  shared_apps?: string[] | null;
}

interface SharedDestinationWire {
  name: string;
  source: string;
  enabled: boolean;
}

interface RouteWire extends OwnerWire {
  id: number;
  app_pattern: string;
  channel_pattern: string;
  destinations: string[];
  enabled: boolean;
  created_at: string;
  updated_at: string;
}

interface DeliveryWire {
  id: number;
  message_id: string;
  app_id: string;
  channel: string;
  destination: string;
  destination_type: DeliveryDestinationType;
  state: DeliveryState;
  dead_reason: string | null;
  attempt_count: number;
  last_status_code: number | null;
  next_attempt_at: string | null;
  delivered_at: string | null;
  created_at: string;
  updated_at: string;
  target_kind: DeliveryTargetKind;
  person_hash: string | null;
  destination_pending?: boolean;
  parked_until?: string | null;
}

interface ScheduledMessageWire {
  message_id: string;
  app_id: string;
  channel: string;
  idempotency_key: string;
  deliver_at: string;
  created_at: string;
  recipient: boolean;
  broadcast?: boolean;
  destinations: { name: string; type: DestinationType }[] | null;
}

interface CancelWire {
  message_id: string;
  cancelled: boolean;
  status: string;
}

interface AttemptWire {
  attempt_number: number;
  outcome: string;
  status_code: number | null;
  latency_ms: number;
  error: string | null;
  response_snippet: string | null;
  started_at: string;
}

interface SubmittedDeliveryWire {
  id: number;
  destination: string;
  state: string;
  dead_reason: string | null;
  attempt_count: number;
  last_status_code: number | null;
  next_attempt_at: string | null;
  delivered_at: string | null;
}

interface MessageWire {
  message_id: string;
  status: string;
  deliveries: SubmittedDeliveryWire[] | null;
}

interface HeartbeatWire extends OwnerWire {
  id: number;
  app_id: string;
  name: string;
  label?: string | null;
  period_seconds: number;
  grace_seconds: number;
  paused: boolean;
  state: HeartbeatState;
  last_ping_at: string | null;
  last_ping_kind: HeartbeatPingKind | null;
  down_since: string | null;
  deadline_at: string;
  destinations: HeartbeatDestination[] | null;
  down_reason?: string | null;
  probe?: HeartbeatProbeWire | null;
  access_host_allowlisted?: unknown;
  created_at: string;
  updated_at: string;
}

interface HeartbeatProbeWire {
  url: string;
  expected_statuses: number[] | null;
  body_match?: string | null;
  timeout_seconds: number;
  interval_seconds: number;
  consecutive_failures: number;
  failure_threshold?: unknown;
  has_access_token?: unknown;
  external?: unknown;
  last_result?: { at: string; status?: unknown; reason?: unknown } | null;
}

interface IdentityRequestWire {
  id: number;
  kind?: string;
  app_id?: string | null;
  github_repository: string;
  github_repository_id: number;
  workflow_path: string;
  git_ref: string;
  environment: string | null;
  github_run_id: string;
  status: string;
  created_at: string;
  updated_at: string;
}

interface IdentityKeyWire {
  id: number;
  app_id: string;
  key_hint: string;
  state: string;
  created_at: string;
  superseded_at: string | null;
  revoked_at: string | null;
  revoked_reason: string | null;
  last_used_at: string | null;
}

interface IdentityBindingWire {
  app_id: string;
  github_repository: string;
  github_repository_id: number;
  github_owner_id: number;
  workflow_path: string;
  git_ref: string;
  environment: string | null;
  approved_at: string;
  registrar?: { id: number; prefix: string } | null;
  acknowledged_at?: string | null;
  keys: IdentityKeyWire[] | null;
}

interface IdentityRegistrarWire {
  id: number;
  prefix: string;
  github_repository: string;
  github_repository_id: number;
  github_owner_id: number;
  workflow_path: string;
  git_ref: string;
  environment: string | null;
  approved_at: string;
  app_count: number;
  app_limit?: unknown;
}

interface PersonalDestinationWire {
  id: number;
  person_hash: string;
  label: string;
  type: PersonalDestinationType;
  config?: Record<string, string> | null;
  secrets?: Record<string, string> | null;
  enabled: boolean;
  disabled_by?: string | null;
  disabled_reason?: string | null;
  registered_by_app_id: string;
  registrar_removed?: boolean;
  opted_in_app_ids?: string[] | null;
  created_at: string;
  updated_at: string;
}

interface ReadinessWire {
  status?: string;
  schema_version?: number;
  expected_schema_version?: number;
  last_migration_failure?: { version: number; error: string; failed_at: string } | null;
  heartbeat_checker?: { last_tick_at?: unknown; stale?: unknown } | null;
}

/** Fail closed: only a well-formed pair reads as operator or app; everything else
 *  (absent, unrecognised kind, app without an id, operator with an id) is `unknown`. */
function mapOwner(wire: OwnerWire): OwnerFields {
  const appId = typeof wire.owner_app_id === 'string' ? wire.owner_app_id : null;
  if (wire.owner_kind === 'operator' && wire.owner_app_id == null) {
    return { ownerKind: 'operator', ownerAppId: null };
  }
  if (wire.owner_kind === 'app' && appId !== null && appId !== '') {
    return { ownerKind: 'app', ownerAppId: appId };
  }
  return { ownerKind: 'unknown', ownerAppId: null };
}

/** Fail closed: odd wire values read as "unknown" (null/false), never as a usable number or flag. */
function mapHeartbeatProbe(wire: HeartbeatProbeWire): HeartbeatProbe {
  const threshold = wire.failure_threshold;
  const lastResult = wire.last_result ?? null;
  return {
    url: wire.url,
    expectedStatuses: wire.expected_statuses ?? [],
    bodyMatch: wire.body_match ?? null,
    timeoutSeconds: wire.timeout_seconds,
    intervalSeconds: wire.interval_seconds,
    consecutiveFailures: wire.consecutive_failures,
    failureThreshold:
      typeof threshold === 'number' && Number.isInteger(threshold) && threshold > 0
        ? threshold
        : null,
    hasAccessToken: wire.has_access_token === true,
    external: wire.external === true,
    lastResult:
      lastResult === null
        ? null
        : {
            at: lastResult.at,
            status: typeof lastResult.status === 'number' ? lastResult.status : null,
            reason: typeof lastResult.reason === 'string' ? lastResult.reason : null,
          },
  };
}

/** Absent, null and whitespace-only labels are no label; anything else is trimmed. */
function normalizeHeartbeatLabel(label: string | null | undefined): string | null {
  if (label == null) {
    return null;
  }
  const trimmed = trimHeartbeatLabel(label);
  return trimmed === '' ? null : trimmed;
}

function mapHeartbeat(wire: HeartbeatWire): HeartbeatCheck {
  return {
    ...mapOwner(wire),
    id: wire.id,
    appId: wire.app_id,
    name: wire.name,
    label: normalizeHeartbeatLabel(wire.label),
    periodSeconds: wire.period_seconds,
    graceSeconds: wire.grace_seconds,
    paused: wire.paused,
    state: wire.state,
    lastPingAt: wire.last_ping_at,
    lastPingKind: wire.last_ping_kind,
    downSince: wire.down_since,
    deadlineAt: wire.deadline_at,
    destinations: (wire.destinations ?? []).map(({ name, type, enabled }) => ({
      name,
      type,
      enabled,
    })),
    downReason: wire.down_reason ?? null,
    probe: wire.probe == null ? null : mapHeartbeatProbe(wire.probe),
    accessHostAllowlisted: wire.access_host_allowlisted === true,
    createdAt: wire.created_at,
    updatedAt: wire.updated_at,
  };
}

/** Fail closed: only the two statuses this build knows read as such; anything else is `unknown`. */
function mapIdentityRequestStatus(status: string): IdentityRequestStatus {
  return status === 'pending' || status === 'rejected' ? status : 'unknown';
}

/** Fail closed: only the three states this build knows read as such; anything else is `unknown`. */
function mapIdentityKeyState(state: string): IdentityKeyState {
  return state === 'active' || state === 'superseded' || state === 'revoked' ? state : 'unknown';
}

/**
 * Fail closed: an `app` request needs an app id, a `registrar` request must carry none;
 * anything else (absent or unrecognised kind, mismatched app id) reads as `unknown`.
 */
function mapIdentityRequestKind(wire: IdentityRequestWire): IdentityRequestKind {
  const hasAppId = typeof wire.app_id === 'string' && wire.app_id !== '';
  if (wire.kind === 'app' && hasAppId) {
    return 'app';
  }
  if (wire.kind === 'registrar' && wire.app_id == null) {
    return 'registrar';
  }
  return 'unknown';
}

function mapIdentityRequest(wire: IdentityRequestWire): IdentityRequest {
  return {
    id: wire.id,
    kind: mapIdentityRequestKind(wire),
    appId: typeof wire.app_id === 'string' ? wire.app_id : null,
    githubRepository: wire.github_repository,
    githubRepositoryId: wire.github_repository_id,
    workflowPath: wire.workflow_path,
    gitRef: wire.git_ref,
    environment: wire.environment ?? null,
    githubRunId: wire.github_run_id,
    status: mapIdentityRequestStatus(wire.status),
    createdAt: wire.created_at,
    updatedAt: wire.updated_at,
  };
}

/** Copies only the display fields, so a key value can never ride along into the UI. */
function mapIdentityKey(wire: IdentityKeyWire): IdentityKey {
  return {
    id: wire.id,
    appId: wire.app_id,
    keyHint: wire.key_hint,
    state: mapIdentityKeyState(wire.state),
    createdAt: wire.created_at,
    supersededAt: wire.superseded_at ?? null,
    revokedAt: wire.revoked_at ?? null,
    revokedReason: wire.revoked_reason ?? null,
    lastUsedAt: wire.last_used_at ?? null,
  };
}

function mapIdentityBinding(wire: IdentityBindingWire): IdentityBinding {
  const registrar = wire.registrar ?? null;
  return {
    appId: wire.app_id,
    githubRepository: wire.github_repository,
    githubRepositoryId: wire.github_repository_id,
    githubOwnerId: wire.github_owner_id,
    workflowPath: wire.workflow_path,
    gitRef: wire.git_ref,
    environment: wire.environment ?? null,
    approvedAt: wire.approved_at,
    registrar: registrar === null ? null : { id: registrar.id, prefix: registrar.prefix },
    // Fail closed: a registrar-created app with no acknowledged_at is "not yet seen"; only an
    // app with no registrar (always seen at approval) falls back to its approval time.
    acknowledgedAt: wire.acknowledged_at ?? (registrar === null ? wire.approved_at : null),
    keys: (wire.keys ?? []).map(mapIdentityKey),
  };
}

/** The server's app cap must be a positive integer; a missing one fails the mapping, never defaults. */
function mapIdentityRegistrar(wire: IdentityRegistrarWire): IdentityRegistrar {
  const limit = wire.app_limit;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit <= 0) {
    throw new Error('registrar response is missing a valid app_limit');
  }
  return {
    id: wire.id,
    prefix: wire.prefix,
    githubRepository: wire.github_repository,
    githubRepositoryId: wire.github_repository_id,
    githubOwnerId: wire.github_owner_id,
    workflowPath: wire.workflow_path,
    gitRef: wire.git_ref,
    environment: wire.environment ?? null,
    approvedAt: wire.approved_at,
    appCount: wire.app_count,
    appLimit: limit,
  };
}

/** Fail closed: anything but a well-formed `stale: false` with a last tick reads as stale. */
function mapHeartbeatChecker(wire: ReadinessWire['heartbeat_checker']): HeartbeatCheckerStatus {
  const lastTickAt = typeof wire?.last_tick_at === 'string' ? wire.last_tick_at : null;
  return { lastTickAt, stale: wire?.stale !== false || lastTickAt === null };
}

function mapDestination(wire: DestinationWire): DestinationSummary {
  return {
    ...mapOwner(wire),
    name: wire.name,
    type: wire.type,
    enabled: wire.enabled,
    disabledReason: wire.disabled_reason,
    config: wire.config ?? {},
    secrets: wire.secrets ?? {},
    createdAt: wire.created_at,
    updatedAt: wire.updated_at,
    id: wire.id,
    state: mapDestinationState(wire),
    pending: wire.pending,
    kind: wire.kind === 'business' ? 'business' : 'health',
    filledBy: mapDestinationActor(wire.filled_by),
    disabledBy: mapDestinationDisabledBy(wire.disabled_by),
    lastChangedBy: mapDestinationActor(wire.last_changed_by),
    lastChangedAt: wire.last_changed_at,
    waitingCount: wire.waiting_count ?? 0,
    oldestWaitingAt: wire.oldest_waiting_at ?? null,
    fingerprint: mapFingerprint(wire.fingerprint),
    sharedWith: mapSharedWith(wire.shared_with),
    sharedApps: mapSharedApps(wire.shared_apps),
    manifestForm: mapManifestForm(wire.manifest_form),
  };
}

/** Fail closed: a missing or malformed list (or any non-string entry) grants no apps. */
function mapSharedApps(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const apps: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || entry === '') {
      return [];
    }
    apps.push(entry);
  }
  return apps;
}

/** Fail closed: only the exact strings `env` and `runtime` are a known form. */
function mapManifestForm(value: unknown): ManifestForm | null {
  return value === 'env' || value === 'runtime' ? value : null;
}

const FINGERPRINT_PATTERN = /^[0-9a-f]{8}$/;

/** Fail closed: anything but exactly 8 lowercase hex characters is no fingerprint. */
function mapFingerprint(value: unknown): string | null {
  return typeof value === 'string' && FINGERPRINT_PATTERN.test(value) ? value : null;
}

/** Fail closed: one malformed entry or unknown source makes the whole list unavailable. */
function mapSharedWith(
  entries: SharedDestinationWire[] | null | undefined,
): SharedDestination[] | null {
  if (!Array.isArray(entries)) {
    return null;
  }
  const mapped: SharedDestination[] = [];
  for (const entry of entries) {
    if (
      entry === null ||
      typeof entry !== 'object' ||
      typeof entry.name !== 'string' ||
      (entry.source !== 'destination' && entry.source !== 'personal')
    ) {
      return null;
    }
    mapped.push({ name: entry.name, source: entry.source, enabled: entry.enabled === true });
  }
  return mapped;
}

/** Fail closed: a state this build does not know is derived, never read as `active`. */
function mapDestinationState(wire: DestinationWire): DestinationState {
  if (wire.state === 'pending' || wire.state === 'active' || wire.state === 'disabled') {
    return wire.state;
  }
  if (!wire.enabled) {
    return 'disabled';
  }
  return wire.pending ? 'pending' : 'disabled';
}

/** Fail closed: an actor this build does not know reads as no actor. */
function mapDestinationActor(actor: string | null | undefined): DestinationActor | null {
  return actor === 'app' || actor === 'operator' ? actor : null;
}

/** Fail closed: a disabler this build does not know reads as no disabler, never as an app's. */
function mapDestinationDisabledBy(
  disabledBy: string | null | undefined,
): DestinationDisabledBy | null {
  return disabledBy === 'app' || disabledBy === 'operator' || disabledBy === 'system'
    ? disabledBy
    : null;
}

/** Fail closed: a disabler this build does not know reads as no disabler, never as an app's. */
function mapPersonalDisabledBy(disabledBy: string | null | undefined): PersonalDisabledBy | null {
  return disabledBy === 'app' || disabledBy === 'operator' || disabledBy === 'system'
    ? disabledBy
    : null;
}

function mapPersonalDestination(wire: PersonalDestinationWire): PersonalDestinationSummary {
  return {
    id: wire.id,
    personHash: wire.person_hash,
    label: wire.label,
    type: wire.type,
    config: wire.config ?? {},
    secrets: wire.secrets ?? {},
    enabled: wire.enabled,
    disabledBy: mapPersonalDisabledBy(wire.disabled_by),
    disabledReason: wire.disabled_reason ?? null,
    registeredByAppId: wire.registered_by_app_id,
    registrarRemoved: wire.registrar_removed === true,
    optedInAppIds: wire.opted_in_app_ids ?? [],
    createdAt: wire.created_at,
    updatedAt: wire.updated_at,
  };
}

function mapRoute(wire: RouteWire): RouteSummary {
  return {
    ...mapOwner(wire),
    id: wire.id,
    appPattern: wire.app_pattern,
    channelPattern: wire.channel_pattern,
    destinations: wire.destinations,
    enabled: wire.enabled,
    createdAt: wire.created_at,
    updatedAt: wire.updated_at,
  };
}

function mapDelivery(wire: DeliveryWire): DeliverySummary {
  return {
    id: wire.id,
    messageId: wire.message_id,
    appId: wire.app_id,
    channel: wire.channel,
    destination: wire.destination,
    destinationType: wire.destination_type,
    state: wire.state,
    deadReason: wire.dead_reason,
    attemptCount: wire.attempt_count,
    lastStatusCode: wire.last_status_code,
    nextAttemptAt: wire.next_attempt_at,
    deliveredAt: wire.delivered_at,
    createdAt: wire.created_at,
    updatedAt: wire.updated_at,
    targetKind: wire.target_kind,
    personHash: wire.person_hash,
    destinationPending: wire.destination_pending === true,
    parkedUntil: wire.parked_until ?? null,
  };
}

function mapScheduledMessage(wire: ScheduledMessageWire): ScheduledMessageSummary {
  return {
    messageId: wire.message_id,
    appId: wire.app_id,
    channel: wire.channel,
    idempotencyKey: wire.idempotency_key,
    deliverAt: wire.deliver_at,
    createdAt: wire.created_at,
    recipient: wire.recipient,
    broadcast: wire.broadcast === true,
    destinations: (wire.destinations ?? []).map(({ name, type }) => ({ name, type })),
  };
}

/** Fails closed: anything but an object (null, HTML fallback text) is not a valid payload. */
function requireObject({ payload, what }: { payload: unknown; what: string }): object {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new Error(`${what}: malformed response`);
  }
  return payload;
}

/** `null`/absent maps to []; any other non-array value is malformed. */
function requireList<T>({ value, what }: { value: unknown; what: string }): T[] {
  if (value === null || value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error(`${what}: malformed response`);
  }
  return value as T[];
}

function requireFiniteNumber({ value, what }: { value: unknown; what: string }): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${what}: malformed response`);
  }
  return value;
}

function requireNonNegativeInteger({ value, what }: { value: unknown; what: string }): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(`${what}: malformed response`);
  }
  return value;
}

function mapAccessHost(payload: unknown): AccessHost {
  const wire = requireObject({ payload, what: 'access hosts' }) as {
    host?: unknown;
    external_check_count?: unknown;
  };
  if (typeof wire.host !== 'string' || wire.host === '') {
    throw new Error('access hosts: malformed response');
  }
  return {
    host: wire.host,
    externalCheckCount: requireNonNegativeInteger({
      value: wire.external_check_count,
      what: 'access hosts',
    }),
  };
}

function mapAccessHostList(payload: unknown): AccessHost[] {
  const wire = requireObject({ payload, what: 'access hosts' }) as { hosts?: unknown };
  if (!Array.isArray(wire.hosts)) {
    throw new Error('access hosts: malformed response');
  }
  return wire.hosts.map(mapAccessHost);
}

function mapRemoveAccessHost(payload: unknown): RemoveAccessHostResult {
  const wire = requireObject({ payload, what: 'access host removal' }) as {
    removed?: unknown;
    affected_external_checks?: unknown;
  };
  return {
    removed: wire.removed === true,
    affectedExternalChecks: requireNonNegativeInteger({
      value: wire.affected_external_checks,
      what: 'access host removal',
    }),
  };
}

function mapHeldMessages(payload: unknown): HeldMessages {
  const wire = requireObject({ payload, what: 'held messages' }) as Partial<HeldMessagesWire>;
  const apps = requireList<HeldAppWire>({ value: wire.apps, what: 'held messages' });
  const checks = requireList<UnassignedCheckWire>({
    value: wire.unassigned_checks,
    what: 'held messages',
  });
  const unassignedTotal = requireFiniteNumber({
    value: wire.unassigned_total,
    what: 'held messages',
  });
  return {
    apps: apps.map((app) => ({ appId: app.app_id, count: app.count, oldestAt: app.oldest_at })),
    unassignedChecks: checks.map((check) => ({
      checkId: check.check_id,
      appId: check.app_id,
      name: check.name,
      pendingAlert: check.pending_alert,
    })),
    unassignedTotal,
  };
}

function mapWatchdogTarget(item: unknown): WatchdogTarget {
  const wire = requireObject({
    payload: item,
    what: 'watchdog target',
  }) as Partial<WatchdogTargetWire>;
  if (typeof wire.id !== 'string') {
    throw new Error('watchdog target: malformed response');
  }
  return {
    id: wire.id,
    ok: wire.ok === true,
    detail: typeof wire.detail === 'string' ? wire.detail : null,
    httpStatus: typeof wire.http_status === 'number' ? wire.http_status : null,
    durationMs: typeof wire.duration_ms === 'number' ? wire.duration_ms : null,
  };
}

/** Fails closed: an unparseable timestamp reads as never reported, and only an explicit
 *  `stale: false` with a valid `reported_at` counts as fresh. */
function mapWatchdogStatus(payload: unknown): WatchdogStatus {
  const wire = requireObject({ payload, what: 'watchdog status' }) as Partial<WatchdogStatusWire>;
  const reportedAt =
    typeof wire.reported_at === 'string' && !Number.isNaN(Date.parse(wire.reported_at))
      ? wire.reported_at
      : null;
  return {
    reportedAt,
    runAt:
      typeof wire.run_at === 'string' && !Number.isNaN(Date.parse(wire.run_at))
        ? wire.run_at
        : null,
    stale: wire.stale !== false || reportedAt === null,
    staleAfterSeconds:
      typeof wire.stale_after_seconds === 'number' && Number.isFinite(wire.stale_after_seconds)
        ? wire.stale_after_seconds
        : 0,
    targets: Array.isArray(wire.targets) ? wire.targets.map(mapWatchdogTarget) : [],
  };
}

function mapHeldFailures(payload: unknown): HeldFailuresList {
  const wire = requireObject({ payload, what: 'held failures' }) as Partial<HeldFailuresWire>;
  const failures = requireList<HeldFailureWire>({ value: wire.failures, what: 'held failures' });
  const total = requireFiniteNumber({ value: wire.total, what: 'held failures' });
  return {
    items: failures.map((failure) => ({
      messageId: failure.message_id,
      appId: failure.app_id,
      channel: failure.channel,
      reason: failure.reason,
      failedAt: failure.failed_at,
    })),
    total,
  };
}

function mapAttempt(wire: AttemptWire): AttemptSummary {
  return {
    attemptNumber: wire.attempt_number,
    outcome: wire.outcome,
    statusCode: wire.status_code,
    latencyMs: wire.latency_ms,
    error: wire.error,
    responseSnippet: wire.response_snippet,
    startedAt: wire.started_at,
  };
}

function mapMessage(wire: MessageWire): MessageSummary {
  return {
    messageId: wire.message_id,
    status: wire.status,
    deliveries: (wire.deliveries ?? []).map((delivery) => ({
      id: delivery.id,
      destination: delivery.destination,
      state: delivery.state,
      deadReason: delivery.dead_reason,
      attemptCount: delivery.attempt_count,
      lastStatusCode: delivery.last_status_code,
      nextAttemptAt: delivery.next_attempt_at,
      deliveredAt: delivery.delivered_at,
    })),
  };
}

function remindersPath({
  appId,
  suffix,
  query,
}: {
  appId: string;
  suffix: string;
  query: Record<string, string | number | undefined>;
}): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== '') {
      params.set(key, String(value));
    }
  }
  const queryString = params.toString();
  const base = `/v1/admin/reminders/apps/${encodeURIComponent(appId)}${suffix}`;
  return queryString === '' ? base : `${base}?${queryString}`;
}

function malformedReminders(): Error {
  return new Error('reminders: malformed response');
}

function remindersBoolean(value: unknown): boolean {
  if (typeof value !== 'boolean') {
    throw malformedReminders();
  }
  return value;
}

function remindersInteger(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw malformedReminders();
  }
  return value;
}

function remindersCount(value: unknown): number {
  return requireNonNegativeInteger({ value, what: 'reminders' });
}

function remindersString(value: unknown): string {
  if (typeof value !== 'string') {
    throw malformedReminders();
  }
  return value;
}

function remindersNullableString(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return remindersString(value);
}

function remindersStringList(value: unknown): string[] {
  return requireList<unknown>({ value, what: 'reminders' }).map(remindersString);
}

function mapReminderCapBounds(value: unknown): { min: number; max: number } | null {
  if (value === null || value === undefined) {
    return null;
  }
  const wire = requireObject({ payload: value, what: 'reminders' }) as {
    min?: unknown;
    max?: unknown;
  };
  return { min: remindersInteger(wire.min), max: remindersInteger(wire.max) };
}

function mapReminderCapSource(value: unknown): ReminderCapSource {
  if (value === 'override' || value === 'catalog' || value === 'default') {
    return value;
  }
  throw malformedReminders();
}

function mapReminderSettings(payload: unknown): ReminderSettings {
  const wire = requireObject({ payload, what: 'reminders' }) as Record<string, unknown>;
  const capOverride = wire.cap_override;
  return {
    paused: remindersBoolean(wire.paused),
    capOverride:
      capOverride === null || capOverride === undefined ? null : remindersInteger(capOverride),
    effectiveCap: remindersInteger(wire.effective_cap),
    capSource: mapReminderCapSource(wire.cap_source),
    capBounds: mapReminderCapBounds(wire.cap_bounds),
  };
}

function mapReminderLoop(payload: unknown): ReminderLoop {
  const wire = requireObject({ payload, what: 'reminders' }) as Record<string, unknown>;
  return {
    enabled: remindersBoolean(wire.enabled),
    lastRunAt: remindersNullableString(wire.last_run_at),
    stale: remindersBoolean(wire.stale),
  };
}

function mapReminderFallbackCounts(value: unknown): Record<string, number> {
  if (value === null || value === undefined) {
    return {};
  }
  const wire = requireObject({ payload: value, what: 'reminders' }) as Record<string, unknown>;
  const byPerson: Record<string, number> = {};
  for (const [person, count] of Object.entries(wire)) {
    // defineProperty keeps a "__proto__" person key as an own property instead of
    // hitting the prototype setter.
    Object.defineProperty(byPerson, person, {
      value: remindersCount(count),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return byPerson;
}

function mapReminderSummary(payload: unknown): ReminderSummary {
  const wire = requireObject({ payload, what: 'reminders' }) as Record<string, unknown>;
  const counts = requireObject({ payload: wire.counts, what: 'reminders' }) as Record<
    string,
    unknown
  >;
  const fallbacks = requireObject({ payload: wire.fallbacks, what: 'reminders' }) as Record<
    string,
    unknown
  >;
  return {
    appId: remindersString(wire.app_id),
    catalogExists: remindersBoolean(wire.catalog_exists),
    settings: mapReminderSettings(wire.settings),
    loop: mapReminderLoop(wire.loop),
    counts: {
      groups: remindersCount(counts.groups),
      items: remindersCount(counts.items),
      preferences: remindersCount(counts.preferences),
    },
    fallbacks: {
      windowDays: remindersInteger(fallbacks.window_days),
      byPerson: mapReminderFallbackCounts(fallbacks.by_person),
    },
  };
}

function mapReminderPage<T>({
  payload,
  listKey,
  mapRow,
}: {
  payload: unknown;
  listKey: string;
  mapRow: (row: unknown) => T;
}): ReminderPage<T> {
  const wire = requireObject({ payload, what: 'reminders' }) as Record<string, unknown>;
  const nextCursor = wire.next_cursor;
  if (nextCursor !== null && typeof nextCursor !== 'string') {
    throw malformedReminders();
  }
  if (!(listKey in wire)) {
    throw malformedReminders();
  }
  const rows = requireList<unknown>({ value: wire[listKey], what: 'reminders' });
  return { rows: rows.map(mapRow), nextCursor };
}

function mapReminderGroup(row: unknown): ReminderGroup {
  const wire = requireObject({ payload: row, what: 'reminders' }) as Record<string, unknown>;
  return {
    groupKey: remindersString(wire.group_key),
    label: remindersString(wire.label),
    zone: remindersNullableString(wire.zone),
    members: remindersStringList(wire.members),
    destinations: requireList<unknown>({ value: wire.destinations, what: 'reminders' }).map(
      mapReminderGroupDestination,
    ),
  };
}

function mapReminderGroupDestination(entry: unknown): ReminderGroupDestination {
  const destination = requireObject({ payload: entry, what: 'reminders' }) as Record<
    string,
    unknown
  >;
  return {
    destinationId: remindersInteger(destination.destination_id),
    name: remindersNullableString(destination.name),
    status: remindersString(destination.status),
  };
}

function mapReminderStage(entry: unknown): ReminderStage {
  const stage = requireObject({ payload: entry, what: 'reminders' }) as Record<string, unknown>;
  return { stage: remindersString(stage.stage), at: remindersString(stage.at) };
}

function mapReminderPreferenceType(entry: unknown): ReminderPreferenceType {
  const type = requireObject({ payload: entry, what: 'reminders' }) as Record<string, unknown>;
  const enabled = type.enabled;
  const destinationId = type.personal_destination_id;
  return {
    type: remindersString(type.type),
    enabled: enabled === null || enabled === undefined ? null : remindersBoolean(enabled),
    routing: remindersNullableString(type.routing),
    personalDestinationId:
      destinationId === null || destinationId === undefined
        ? null
        : remindersInteger(destinationId),
  };
}

function mapReminderItem(row: unknown): ReminderItem {
  const wire = requireObject({ payload: row, what: 'reminders' }) as Record<string, unknown>;
  return {
    itemId: remindersString(wire.item_id),
    type: remindersString(wire.type),
    groupKey: remindersString(wire.group_key),
    label: remindersString(wire.label),
    url: remindersNullableString(wire.url),
    actor: remindersNullableString(wire.actor),
    audience: remindersStringList(wire.audience),
    zone: remindersNullableString(wire.zone),
    stageEpoch: remindersInteger(wire.stage_epoch),
    expiresAt: remindersString(wire.expires_at),
    stages: requireList<unknown>({ value: wire.stages, what: 'reminders' }).map(mapReminderStage),
  };
}

function mapReminderPreference(row: unknown): ReminderPreference {
  const wire = requireObject({ payload: row, what: 'reminders' }) as Record<string, unknown>;
  return {
    personHash: remindersString(wire.person_hash),
    zone: remindersNullableString(wire.zone),
    enabled: remindersBoolean(wire.enabled),
    types: requireList<unknown>({ value: wire.types, what: 'reminders' }).map(
      mapReminderPreferenceType,
    ),
    mutedItems: remindersStringList(wire.muted_items),
  };
}

function mapReminderFire(row: unknown): ReminderFire {
  const wire = requireObject({ payload: row, what: 'reminders' }) as Record<string, unknown>;
  const destinationId = wire.destination_id;
  return {
    status: remindersString(wire.status),
    outcome: remindersNullableString(wire.outcome),
    reason: remindersNullableString(wire.reason),
    personHash: remindersNullableString(wire.person_hash),
    destinationId:
      destinationId === null || destinationId === undefined
        ? null
        : remindersInteger(destinationId),
    groupKey: remindersNullableString(wire.group_key),
    type: remindersString(wire.type),
    item: remindersNullableString(wire.item),
    slotAt: remindersString(wire.slot_at),
    zone: remindersNullableString(wire.zone),
  };
}

/**
 * Classifies a reminders summary failure. Fail closed: only the dark-config 503 is
 * `not-deployed` and only the unknown_app 404 is `app-not-found`; everything else is `failed`.
 */
export function remindersErrorKind(
  rejection: unknown,
): 'not-deployed' | 'app-not-found' | 'failed' {
  if (!(rejection instanceof ApiError)) {
    return 'failed';
  }
  if (rejection.status === 503 && rejection.message === 'reminders unavailable') {
    return 'not-deployed';
  }
  if (rejection.status === 404 && rejection.code === 'unknown_app') {
    return 'app-not-found';
  }
  return 'failed';
}

export type RemindersSettingsErrorKind =
  'cap-out-of-range' | 'no-catalog' | 'invalid' | 'app-not-found' | 'not-deployed' | 'failed';

/**
 * Classifies a reminders settings write failure. Fail closed: only the exact documented
 * status/code pairs get a specific kind; everything else (other 422 codes, 500, the 503 app
 * lookup, network errors, malformed responses) is `failed`.
 */
export function remindersSettingsErrorKind(rejection: unknown): RemindersSettingsErrorKind {
  if (!(rejection instanceof ApiError)) {
    return 'failed';
  }
  if (rejection.status === 422 && rejection.code === 'cap_out_of_range') {
    return 'cap-out-of-range';
  }
  if (rejection.status === 422 && rejection.code === 'no_catalog') {
    return 'no-catalog';
  }
  if (rejection.status === 400) {
    return 'invalid';
  }
  if (rejection.status === 404 && rejection.code === 'unknown_app') {
    return 'app-not-found';
  }
  if (rejection.status === 503 && rejection.message === 'reminders unavailable') {
    return 'not-deployed';
  }
  return 'failed';
}

/** Classifies a reminders fires failure; anything unrecognised is `failed`. */
export function remindersFiresErrorKind(
  rejection: unknown,
): 'invalid-person' | 'unknown-reason' | 'failed' {
  if (!(rejection instanceof ApiError)) {
    return 'failed';
  }
  if (rejection.status === 400 && rejection.message === 'invalid person') {
    return 'invalid-person';
  }
  if (rejection.status === 422 && rejection.code === 'unknown_reason') {
    return 'unknown-reason';
  }
  return 'failed';
}

const DEFAULT_BASE_URL = '';
/** delivery-api's per-call id limit for acknowledge-all. */
export const ACKNOWLEDGE_ALL_LIMIT = 200;

/** The app-identity failures a screen tells apart; `unknown` is anything unrecognised. */
export type IdentityErrorCode =
  | 'invalid-prefix'
  | 'prefix-taken'
  | 'prefix-overlap'
  | 'request-not-pending'
  | 'request-not-registrar'
  | 'workflow-bound'
  | 'binding-gone'
  | 'not-found'
  | 'unknown';

// delivery-api's app-identity error texts, matched on status and message together.
const IDENTITY_ERROR_TEXTS: ReadonlyArray<{
  status: number;
  message: string;
  code: IdentityErrorCode;
}> = [
  { status: 400, message: 'invalid prefix', code: 'invalid-prefix' },
  { status: 409, message: 'prefix already used', code: 'prefix-taken' },
  {
    status: 409,
    message: 'prefix overlaps an approved app id or registrar',
    code: 'prefix-overlap',
  },
  { status: 409, message: 'request is not pending', code: 'request-not-pending' },
  { status: 409, message: 'request is not a registrar request', code: 'request-not-registrar' },
  { status: 409, message: 'workflow identity already bound', code: 'workflow-bound' },
  { status: 404, message: 'binding does not exist', code: 'binding-gone' },
];

/**
 * The typed code for a delivery-api app-identity failure. Fail closed: a rejection that is not
 * an ApiError, or whose text is not recognised, is `unknown` (any other 404 is `not-found`).
 */
export function identityErrorCode(rejection: unknown): IdentityErrorCode {
  if (!(rejection instanceof ApiError)) {
    return 'unknown';
  }
  const known = IDENTITY_ERROR_TEXTS.find(
    (candidate) => candidate.status === rejection.status && candidate.message === rejection.message,
  );
  if (known) {
    return known.code;
  }
  return rejection.status === 404 ? 'not-found' : 'unknown';
}

const DELIVERY_PREFIX = '/delivery';
export const DEFAULT_DELIVERIES_LIMIT = 50;
const DEFAULT_SCHEDULED_LIMIT = 50;
const SEND_TEST_WAIT_SECONDS = 10;
const SEND_TEST_APP_ID = 'admin_test';
const SEND_TEST_CHANNEL = 'test';
const REQUESTED_WITH_VALUE = 'admin-ui';

/** Builds a DeliveryApiClient bound to a base URL and fetch implementation. */
export function createDeliveryApiClient({
  baseUrl = DEFAULT_BASE_URL,
  fetchImpl = fetch,
}: DeliveryApiClientConfig = {}): DeliveryApiClient {
  const trimmedBaseUrl = baseUrl.replace(/\/+$/, '');

  function buildInit({ method, body }: { method: string; body?: unknown }): RequestInit {
    const headers: Record<string, string> = {};
    // Every non-GET carries the custom header the Function's cross-site guard
    // accepts independent of browser-provided Sec-Fetch-Site.
    if (method !== 'GET') {
      headers['X-Requested-With'] = REQUESTED_WITH_VALUE;
    }
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    return {
      method,
      headers: Object.keys(headers).length === 0 ? undefined : headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: 'include',
    };
  }

  async function request({
    path,
    method,
    body,
  }: {
    path: string;
    method: string;
    body?: unknown;
  }): Promise<unknown> {
    const response = await fetchImpl(
      `${trimmedBaseUrl}${DELIVERY_PREFIX}${path}`,
      buildInit({ method, body }),
    );
    const payload = (await response.json().catch(() => null)) as {
      error?: string;
      code?: string;
    } | null;
    if (!response.ok) {
      const message =
        payload && typeof payload.error === 'string'
          ? payload.error
          : `request failed (${response.status})`;
      const code = payload && typeof payload.code === 'string' ? payload.code : undefined;
      throw new ApiError({ status: response.status, message, code });
    }
    return payload;
  }

  function readinessFromBody({
    kind,
    body,
  }: {
    kind: 'ok' | 'schema_mismatch';
    body: ReadinessWire;
  }): ReadinessResult {
    const failure = body.last_migration_failure;
    return {
      kind,
      schemaVersion: body.schema_version ?? 0,
      expectedSchemaVersion: body.expected_schema_version ?? 0,
      lastMigrationFailure: failure
        ? { version: failure.version, error: failure.error, failedAt: failure.failed_at }
        : null,
      heartbeatChecker: mapHeartbeatChecker(body.heartbeat_checker),
    };
  }

  async function getReadiness(): Promise<ReadinessResult> {
    let response: Response;
    try {
      response = await fetchImpl(
        `${trimmedBaseUrl}${DELIVERY_PREFIX}/readyz`,
        buildInit({ method: 'GET' }),
      );
    } catch (error) {
      return {
        kind: 'unreachable',
        message: error instanceof Error ? error.message : 'request failed',
      };
    }
    const body = (await response.json().catch(() => null)) as
      (ReadinessWire & { error?: string }) | null;
    if (response.status === 200 && body?.status === 'ok') {
      return readinessFromBody({ kind: 'ok', body });
    }
    if (response.status === 503 && body?.status === 'schema_mismatch') {
      return readinessFromBody({ kind: 'schema_mismatch', body });
    }
    if (response.status === 503 && body?.status === 'unavailable') {
      return { kind: 'unavailable' };
    }
    return {
      kind: 'unreachable',
      message:
        body && typeof body.error === 'string' ? body.error : `request failed (${response.status})`,
    };
  }

  return {
    getReadiness,

    async listDestinations(): Promise<DestinationSummary[]> {
      const wire = (await request({ path: '/v1/admin/destinations', method: 'GET' })) as {
        destinations: DestinationWire[] | null;
      };
      return (wire.destinations ?? []).map(mapDestination);
    },

    async getDestination({ name }: DestinationNameParam): Promise<DestinationSummary> {
      const wire = (await request({
        path: `/v1/admin/destinations/${encodeURIComponent(name)}`,
        method: 'GET',
      })) as { destination: DestinationWire };
      return mapDestination(wire.destination);
    },

    async createDestination({
      name,
      type,
      enabled,
      kind,
      config,
      secrets,
    }: CreateDestinationParams): Promise<DestinationSummary> {
      const body: Record<string, unknown> = { name, type, config, secrets };
      if (enabled !== undefined) {
        body.enabled = enabled;
      }
      if (kind !== undefined) {
        body.kind = kind;
      }
      const wire = (await request({
        path: '/v1/admin/destinations',
        method: 'POST',
        body,
      })) as { destination: DestinationWire };
      return mapDestination(wire.destination);
    },

    async updateDestination({
      name,
      enabled,
      config,
      secrets,
      kind,
    }: UpdateDestinationParams): Promise<DestinationSummary> {
      const body: Record<string, unknown> = {};
      if (kind !== undefined) {
        body.kind = kind;
      }
      if (enabled !== undefined) {
        body.enabled = enabled;
      }
      if (config !== undefined) {
        body.config = config;
      }
      if (secrets !== undefined) {
        body.secrets = secrets;
      }
      const wire = (await request({
        path: `/v1/admin/destinations/${encodeURIComponent(name)}`,
        method: 'PATCH',
        body,
      })) as { destination: DestinationWire };
      return mapDestination(wire.destination);
    },

    async deleteDestination({ name }: DestinationNameParam): Promise<void> {
      await request({
        path: `/v1/admin/destinations/${encodeURIComponent(name)}`,
        method: 'DELETE',
      });
    },

    async addDestinationSharedApp({
      name,
      appId,
    }: DestinationSharedAppParams): Promise<DestinationSummary> {
      const wire = (await request({
        path: `/v1/admin/destinations/${encodeURIComponent(name)}/shared-apps`,
        method: 'POST',
        body: { app_id: appId },
      })) as { destination: DestinationWire };
      return mapDestination(wire.destination);
    },

    async removeDestinationSharedApp({
      name,
      appId,
    }: DestinationSharedAppParams): Promise<DestinationSummary> {
      const wire = (await request({
        path: `/v1/admin/destinations/${encodeURIComponent(name)}/shared-apps/${encodeURIComponent(appId)}`,
        method: 'DELETE',
      })) as { destination: DestinationWire };
      return mapDestination(wire.destination);
    },

    async rotateSecret({ name, overlapHours }: RotateSecretParams): Promise<RotateSecretResult> {
      const wire = (await request({
        path: `/v1/admin/destinations/${encodeURIComponent(name)}/rotate-secret`,
        method: 'POST',
        body: { overlap_hours: overlapHours },
      })) as { destination: DestinationWire; signing_secret: string };
      return {
        destination: mapDestination(wire.destination),
        signingSecret: wire.signing_secret,
      };
    },

    async listUrlSuggestions({ name }: DestinationNameParam): Promise<UrlSuggestion[]> {
      const wire = (await request({
        path: `/v1/admin/destinations/${encodeURIComponent(name)}/url-suggestions`,
        method: 'GET',
      })) as {
        suggestions:
          | {
              name: string;
              kind: DestinationKind;
              masked_url: string;
              fingerprint?: string | null;
              enabled: boolean;
            }[]
          | null;
      };
      return (wire.suggestions ?? []).map((suggestion) => ({
        name: suggestion.name,
        kind: suggestion.kind,
        maskedUrl: suggestion.masked_url,
        fingerprint: mapFingerprint(suggestion.fingerprint),
        enabled: suggestion.enabled,
      }));
    },

    async copyDestinationUrl({
      name,
      source,
    }: CopyDestinationUrlParams): Promise<DestinationSummary> {
      const wire = (await request({
        path: `/v1/admin/destinations/${encodeURIComponent(name)}/copy-url`,
        method: 'POST',
        body: { source },
      })) as { destination: DestinationWire };
      return mapDestination(wire.destination);
    },

    async sendTest({ destination, ownerAppId }: SendTestParams): Promise<MessageSummary> {
      const wire = (await request({
        path: `/v1/admin/messages?wait=${SEND_TEST_WAIT_SECONDS}`,
        method: 'POST',
        body: {
          // An app-owned destination reads as unknown to any other app id, admin_test included.
          app_id: ownerAppId ?? SEND_TEST_APP_ID,
          to: { destination },
          channel: SEND_TEST_CHANNEL,
          idempotency_key: crypto.randomUUID(),
          payload: { source: REQUESTED_WITH_VALUE },
          display: {
            title: strings.adminTestDeliveryTitle,
            body: strings.adminTestDeliveryBody({ destination }),
          },
        },
      })) as { message: MessageWire };
      return mapMessage(wire.message);
    },

    async listRoutes(): Promise<RouteSummary[]> {
      const wire = (await request({ path: '/v1/admin/routes', method: 'GET' })) as {
        routes: RouteWire[] | null;
      };
      return (wire.routes ?? []).map(mapRoute);
    },

    async createRoute({
      appPattern,
      channelPattern,
      destinations,
      enabled,
    }: CreateRouteParams): Promise<RouteSummary> {
      const body: Record<string, unknown> = {
        app_pattern: appPattern,
        channel_pattern: channelPattern,
        destinations,
      };
      if (enabled !== undefined) {
        body.enabled = enabled;
      }
      const wire = (await request({ path: '/v1/admin/routes', method: 'POST', body })) as {
        route: RouteWire;
      };
      return mapRoute(wire.route);
    },

    async updateRoute({
      id,
      appPattern,
      channelPattern,
      destinations,
      enabled,
    }: UpdateRouteParams): Promise<RouteSummary> {
      const body: Record<string, unknown> = {};
      if (appPattern !== undefined) {
        body.app_pattern = appPattern;
      }
      if (channelPattern !== undefined) {
        body.channel_pattern = channelPattern;
      }
      if (destinations !== undefined) {
        body.destinations = destinations;
      }
      if (enabled !== undefined) {
        body.enabled = enabled;
      }
      const wire = (await request({
        path: `/v1/admin/routes/${id}`,
        method: 'PATCH',
        body,
      })) as { route: RouteWire };
      return mapRoute(wire.route);
    },

    async deleteRoute({ id }: RouteIdParam): Promise<void> {
      await request({ path: `/v1/admin/routes/${id}`, method: 'DELETE' });
    },

    async listDeliveries({
      state,
      limit = DEFAULT_DELIVERIES_LIMIT,
    }: ListDeliveriesParams): Promise<DeliveryList> {
      const wire = (await request({
        path: `/v1/admin/deliveries?state=${encodeURIComponent(state)}&limit=${limit}`,
        method: 'GET',
      })) as { deliveries: DeliveryWire[] | null; parked_ttl_days?: number | null };
      // Fail closed: anything but a positive whole number is "not told", never a made-up TTL.
      const ttl = wire.parked_ttl_days;
      return {
        deliveries: (wire.deliveries ?? []).map(mapDelivery),
        parkedTtlDays: typeof ttl === 'number' && Number.isInteger(ttl) && ttl > 0 ? ttl : null,
      };
    },

    async listAttempts({ deliveryId }: DeliveryIdParam): Promise<AttemptSummary[]> {
      const wire = (await request({
        path: `/v1/admin/deliveries/${deliveryId}/attempts`,
        method: 'GET',
      })) as { attempts: AttemptWire[] | null };
      return (wire.attempts ?? []).map(mapAttempt);
    },

    async replayDelivery({ deliveryId }: DeliveryIdParam): Promise<DeliverySummary> {
      let wire: { delivery: DeliveryWire };
      try {
        wire = (await request({
          path: `/v1/admin/deliveries/${deliveryId}/replay`,
          method: 'POST',
        })) as { delivery: DeliveryWire };
      } catch (rejection) {
        if (
          rejection instanceof ApiError &&
          rejection.status === 409 &&
          rejection.code === 'destination_pending'
        ) {
          throw new ApiError({
            status: rejection.status,
            code: rejection.code,
            message: strings.replayNeedsDestinationUrl,
          });
        }
        throw rejection;
      }
      return mapDelivery(wire.delivery);
    },

    async listScheduledMessages({
      limit = DEFAULT_SCHEDULED_LIMIT,
    }: ListScheduledMessagesParams): Promise<ScheduledMessagesList> {
      const wire = (await request({
        path: `/v1/admin/scheduled-messages?limit=${limit}`,
        method: 'GET',
      })) as { scheduled_messages: ScheduledMessageWire[] | null; total: number };
      return {
        items: (wire.scheduled_messages ?? []).map(mapScheduledMessage),
        total: wire.total,
      };
    },

    async getHeldMessages(): Promise<HeldMessages> {
      return mapHeldMessages(await request({ path: '/v1/admin/held-messages', method: 'GET' }));
    },

    async getWatchdogStatus(): Promise<WatchdogStatus> {
      return mapWatchdogStatus(await request({ path: '/v1/admin/watchdog', method: 'GET' }));
    },

    async getRemindersSummary({ appId }: { appId: string }): Promise<ReminderSummary> {
      return mapReminderSummary(
        await request({ path: remindersPath({ appId, suffix: '', query: {} }), method: 'GET' }),
      );
    },

    async updateRemindersSettings({
      appId,
      patch,
    }: {
      appId: string;
      patch: RemindersSettingsPatch;
    }): Promise<ReminderSettings> {
      const body =
        'paused' in patch ? { paused: patch.paused } : { cap_override: patch.capOverride };
      const wire = requireObject({
        payload: await request({
          path: remindersPath({ appId, suffix: '/settings', query: {} }),
          method: 'PATCH',
          body,
        }),
        what: 'reminders',
      }) as { settings?: unknown };
      return mapReminderSettings(wire.settings);
    },

    async listReminderGroups({
      appId,
      cursor,
      limit,
    }: ListRemindersParams): Promise<ReminderPage<ReminderGroup>> {
      const path = remindersPath({ appId, suffix: '/groups', query: { cursor, limit } });
      return mapReminderPage({
        payload: await request({ path, method: 'GET' }),
        listKey: 'groups',
        mapRow: mapReminderGroup,
      });
    },

    async listReminderItems({
      appId,
      cursor,
      limit,
    }: ListRemindersParams): Promise<ReminderPage<ReminderItem>> {
      const path = remindersPath({ appId, suffix: '/items', query: { cursor, limit } });
      return mapReminderPage({
        payload: await request({ path, method: 'GET' }),
        listKey: 'items',
        mapRow: mapReminderItem,
      });
    },

    async listReminderPreferences({
      appId,
      cursor,
      limit,
    }: ListRemindersParams): Promise<ReminderPage<ReminderPreference>> {
      const path = remindersPath({ appId, suffix: '/preferences', query: { cursor, limit } });
      return mapReminderPage({
        payload: await request({ path, method: 'GET' }),
        listKey: 'preferences',
        mapRow: mapReminderPreference,
      });
    },

    async listReminderFires({
      appId,
      cursor,
      limit,
      reason,
      person,
    }: ListReminderFiresParams): Promise<ReminderPage<ReminderFire>> {
      const path = remindersPath({
        appId,
        suffix: '/fires',
        query: { cursor, limit, reason, person },
      });
      return mapReminderPage({
        payload: await request({ path, method: 'GET' }),
        listKey: 'fires',
        mapRow: mapReminderFire,
      });
    },

    async listHeldFailures(): Promise<HeldFailuresList> {
      return mapHeldFailures(await request({ path: '/v1/admin/held-failures', method: 'GET' }));
    },

    async cancelScheduledMessage({
      id,
    }: CancelScheduledMessageParams): Promise<CancelScheduledMessageResult> {
      const wire = (await request({
        path: `/v1/admin/scheduled-messages/${encodeURIComponent(id)}`,
        method: 'DELETE',
      })) as CancelWire;
      return { messageId: wire.message_id, cancelled: wire.cancelled, status: wire.status };
    },

    async listHeartbeats(): Promise<HeartbeatCheck[]> {
      const wire = (await request({ path: '/v1/admin/heartbeats', method: 'GET' })) as {
        checks: HeartbeatWire[] | null;
      };
      return (wire.checks ?? []).map(mapHeartbeat);
    },

    async createHeartbeat(params: CreateHeartbeatParams): Promise<HeartbeatCheck> {
      let body: Record<string, unknown>;
      if (params.kind === 'push') {
        body = {
          app_id: params.appId,
          name: params.name,
          period_seconds: params.periodSeconds,
          grace_seconds: params.graceSeconds,
          destinations: params.destinations,
        };
      } else {
        const probeBody: Record<string, unknown> = {
          url: params.probe.url,
          expected_statuses: params.probe.expectedStatuses,
          timeout_seconds: params.probe.timeoutSeconds,
          interval_seconds: params.probe.intervalSeconds,
        };
        if (params.probe.bodyMatch !== null) {
          probeBody.body_match = params.probe.bodyMatch;
        }
        if (params.probe.external === true) {
          probeBody.external = true;
        }
        if (params.accessToken !== undefined) {
          probeBody.access_token = {
            client_id: params.accessToken.clientId,
            client_secret: params.accessToken.clientSecret,
          };
        }
        body = {
          app_id: params.appId,
          name: params.name,
          destinations: params.destinations,
          probe: probeBody,
        };
      }
      const label = normalizeHeartbeatLabel(params.label);
      if (label !== null) {
        body.label = label;
      }
      const wire = (await request({
        path: '/v1/admin/heartbeats',
        method: 'POST',
        body,
      })) as { check: HeartbeatWire };
      return mapHeartbeat(wire.check);
    },

    async updateHeartbeat({
      id,
      label,
      periodSeconds,
      graceSeconds,
      destinations,
      probe,
      accessToken,
    }: UpdateHeartbeatParams): Promise<HeartbeatCheck> {
      const body: Record<string, unknown> = {};
      if (label !== undefined) {
        body.label = label;
      }
      const probeBody: Record<string, unknown> = {};
      if (probe?.url !== undefined) {
        probeBody.url = probe.url;
      }
      if (probe?.expectedStatuses !== undefined) {
        probeBody.expected_statuses = probe.expectedStatuses;
      }
      if (probe?.bodyMatch !== undefined) {
        probeBody.body_match = probe.bodyMatch;
      }
      if (probe?.timeoutSeconds !== undefined) {
        probeBody.timeout_seconds = probe.timeoutSeconds;
      }
      if (probe?.intervalSeconds !== undefined) {
        probeBody.interval_seconds = probe.intervalSeconds;
      }
      if (probe?.external !== undefined) {
        probeBody.external = probe.external;
      }
      if (accessToken !== undefined) {
        probeBody.access_token =
          accessToken === null
            ? null
            : { client_id: accessToken.clientId, client_secret: accessToken.clientSecret };
      }
      if (Object.keys(probeBody).length > 0) {
        body.probe = probeBody;
      }
      if (periodSeconds !== undefined) {
        body.period_seconds = periodSeconds;
      }
      if (graceSeconds !== undefined) {
        body.grace_seconds = graceSeconds;
      }
      if (destinations !== undefined) {
        body.destinations = destinations;
      }
      const wire = (await request({
        path: `/v1/admin/heartbeats/${id}`,
        method: 'PATCH',
        body,
      })) as { check: HeartbeatWire };
      return mapHeartbeat(wire.check);
    },

    async deleteHeartbeat({ id }: HeartbeatIdParam): Promise<void> {
      await request({ path: `/v1/admin/heartbeats/${id}`, method: 'DELETE' });
    },

    async pauseHeartbeat({ id }: HeartbeatIdParam): Promise<HeartbeatCheck> {
      const wire = (await request({
        path: `/v1/admin/heartbeats/${id}/pause`,
        method: 'POST',
      })) as { check: HeartbeatWire };
      return mapHeartbeat(wire.check);
    },

    async resumeHeartbeat({ id }: HeartbeatIdParam): Promise<HeartbeatCheck> {
      const wire = (await request({
        path: `/v1/admin/heartbeats/${id}/resume`,
        method: 'POST',
      })) as { check: HeartbeatWire };
      return mapHeartbeat(wire.check);
    },

    async listAccessHosts(): Promise<AccessHost[]> {
      return mapAccessHostList(await request({ path: '/v1/admin/access-hosts', method: 'GET' }));
    },

    async registerAccessHost({ host }: AccessHostParam): Promise<AccessHost> {
      return mapAccessHost(
        await request({ path: '/v1/admin/access-hosts', method: 'POST', body: { host } }),
      );
    },

    async removeAccessHost({ host }: AccessHostParam): Promise<RemoveAccessHostResult> {
      return mapRemoveAccessHost(
        await request({
          path: `/v1/admin/access-hosts/${encodeURIComponent(host)}`,
          method: 'DELETE',
        }),
      );
    },

    async listIdentityRequests(): Promise<IdentityRequest[]> {
      const wire = (await request({
        path: '/v1/admin/app-identity/requests',
        method: 'GET',
      })) as { requests: IdentityRequestWire[] | null };
      return (wire.requests ?? []).map(mapIdentityRequest);
    },

    async approveIdentityRequest({ id }: IdentityRequestIdParam): Promise<IdentityBinding> {
      const wire = (await request({
        path: `/v1/admin/app-identity/requests/${id}/approve`,
        method: 'POST',
      })) as { binding: IdentityBindingWire };
      return mapIdentityBinding(wire.binding);
    },

    async rejectIdentityRequest({ id }: IdentityRequestIdParam): Promise<IdentityRequest> {
      const wire = (await request({
        path: `/v1/admin/app-identity/requests/${id}/reject`,
        method: 'POST',
      })) as { request: IdentityRequestWire };
      return mapIdentityRequest(wire.request);
    },

    async listIdentityBindings(): Promise<IdentityBinding[]> {
      const wire = (await request({
        path: '/v1/admin/app-identity/bindings',
        method: 'GET',
      })) as { bindings: IdentityBindingWire[] | null };
      return (wire.bindings ?? []).map(mapIdentityBinding);
    },

    async approveRegistrarRequest({
      id,
      prefix,
    }: ApproveRegistrarParam): Promise<IdentityRegistrar> {
      const wire = (await request({
        path: `/v1/admin/app-identity/requests/${id}/approve-registrar`,
        method: 'POST',
        body: { prefix },
      })) as { registrar: IdentityRegistrarWire };
      return mapIdentityRegistrar(wire.registrar);
    },

    async listRegistrars(): Promise<IdentityRegistrar[]> {
      const wire = (await request({
        path: '/v1/admin/app-identity/registrars',
        method: 'GET',
      })) as { registrars: IdentityRegistrarWire[] | null };
      return (wire.registrars ?? []).map(mapIdentityRegistrar);
    },

    async deleteRegistrar({ id }: DeleteRegistrarParam): Promise<DeleteRegistrarResult> {
      const wire = (await request({
        path: `/v1/admin/app-identity/registrars/${id}`,
        method: 'DELETE',
      })) as { id: number; deleted: boolean; unbound_apps: number };
      return { id: wire.id, deleted: wire.deleted, unboundApps: wire.unbound_apps };
    },

    async acknowledgeBinding({ appId }: AcknowledgeBindingParam): Promise<IdentityBinding> {
      const wire = (await request({
        path: `/v1/admin/app-identity/bindings/${encodeURIComponent(appId)}/acknowledge`,
        method: 'POST',
      })) as { binding: IdentityBindingWire };
      return mapIdentityBinding(wire.binding);
    },

    async acknowledgeAllBindings({ appIds }: AcknowledgeAllBindingsParam): Promise<number> {
      const wire = (await request({
        path: '/v1/admin/app-identity/bindings/acknowledge-all',
        method: 'POST',
        body: { app_ids: appIds },
      })) as { acknowledged: number };
      return wire.acknowledged;
    },

    async revokeIdentityKey({ id }: IdentityKeyIdParam): Promise<IdentityKey> {
      const wire = (await request({
        path: `/v1/admin/app-identity/keys/${id}/revoke`,
        method: 'POST',
      })) as { key: IdentityKeyWire };
      return mapIdentityKey(wire.key);
    },

    async unbindApp({ appId }: UnbindAppParam): Promise<UnbindAppResult> {
      const wire = (await request({
        path: `/v1/admin/app-identity/bindings/${encodeURIComponent(appId)}`,
        method: 'DELETE',
      })) as { app_id: string; deleted: boolean };
      return { appId: wire.app_id, deleted: wire.deleted };
    },

    async listPersonalDestinations({
      personHash,
    }: ListPersonalDestinationsParams = {}): Promise<PersonalDestinationsList> {
      const query =
        personHash === undefined ? '' : `?person_hash=${encodeURIComponent(personHash)}`;
      const wire = (await request({
        path: `/v1/admin/personal-destinations${query}`,
        method: 'GET',
      })) as { personal_destinations: PersonalDestinationWire[] | null; total?: number | null };
      const rows = (wire.personal_destinations ?? []).map(mapPersonalDestination);
      // A missing or short total never reads smaller than the rows in hand.
      return { personalDestinations: rows, total: Math.max(wire.total ?? 0, rows.length) };
    },

    async setPersonalDestinationEnabled({
      id,
      enabled,
      disabledReason,
    }: SetPersonalDestinationEnabledParams): Promise<PersonalDestinationSummary> {
      const body: { enabled: boolean; disabled_reason?: string } = { enabled };
      if (disabledReason !== undefined) {
        body.disabled_reason = disabledReason;
      }
      const wire = (await request({
        path: `/v1/admin/personal-destinations/${id}`,
        method: 'PATCH',
        body,
      })) as { personal_destination: PersonalDestinationWire };
      return mapPersonalDestination(wire.personal_destination);
    },

    async deletePersonalDestination({ id }: PersonalDestinationIdParam): Promise<void> {
      await request({ path: `/v1/admin/personal-destinations/${id}`, method: 'DELETE' });
    },
  };
}
