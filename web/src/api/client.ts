// Typed client for the operator provisioning actions. Every call goes through
// delivery-api's `/v1/admin/*` (via the same-origin `/delivery` Pages Function).
// The wire shape is snake_case Go JSON;
// this module maps it to camelCase TypeScript at the boundary so components
// never touch snake_case.

/** A provisioned user with the apps derived from their wildcard topic grants. */
export interface UserSummary {
  userId: string;
  apps: string[];
  topicPatterns: string[];
}

/** The result of a successful provision: the app-labeled ntfy access token. */
export interface ProvisionResult {
  userId: string;
  appId: string;
  personHash: string;
  topicPattern: string;
  broadcastTopic: string;
  token: string;
  /** Present only when this call generated the person's password (shown once). */
  password?: string;
}

/** An app/user pair identifying a deprovision target; userId is the ntfy user id. */
export interface AppUserPair {
  appId: string;
  userId: string;
}

/** Parameters for provisioning a person into an app. Identity is email-keyed;
 *  the app's own user id is not needed (the ntfy user derives from the email). */
export interface ProvisionParams {
  appId: string;
  email: string;
}

/** Identifies a user for deletion. */
export interface UserIdParam {
  userId: string;
}

/** The result of minting an app's publisher identity. There is no token:
 *  delivery-api stores it sealed and never returns it. */
export interface ProvisionAppResult {
  appId: string;
  publisherUserId: string;
  topicPattern: string;
  createdAt: string;
  updatedAt: string;
}

/** Parameters for minting/rotating an app's publisher token. `rotate` false
 *  (default) mints an additional token (existing ones stay valid); `rotate`
 *  true revokes every existing publisher token first, then mints one fresh. */
export interface ProvisionAppParams {
  appId: string;
  rotate?: boolean;
}

/** Identifies an app (for the full-cascade deprovision). */
export interface AppIdParam {
  appId: string;
}

/** Parameters for dispatching a test notification to selected recipients. */
export interface TestNotifyParams {
  appId: string;
  recipients: string[];
  channel: string;
  message: string;
  title: string;
}

/** The per-recipient outcome of a test-notify dispatch. */
export interface TestNotifyRecipientResult {
  recipient: string;
  userId: string;
  topic: string;
  ok: boolean;
  messageId: string;
  error: string;
}

/** The result of a test-notify dispatch: one entry per recipient. */
export interface TestNotifyResult {
  results: TestNotifyRecipientResult[];
}

/** Configuration for createApiClient. */
export interface ApiClientConfig {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

/** Error thrown for non-2xx API responses, carrying the HTTP status. */
export class ApiError extends Error {
  readonly status: number;
  /** Seconds from a valid `Retry-After` response header; absent when missing or invalid. */
  readonly retryAfterSeconds?: number;

  /** Machine-readable error code from the response body; absent when none was sent. */
  readonly code?: string;

  constructor({
    status,
    message,
    retryAfterSeconds,
    code,
  }: {
    code?: string;
    status: number;
    message: string;
    retryAfterSeconds?: number;
  }) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    if (retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = retryAfterSeconds;
    }
    if (code !== undefined) {
      this.code = code;
    }
  }
}

/** Parses a `Retry-After` header as a positive whole number of seconds, else undefined. */
function parseRetryAfter(value: string | null): number | undefined {
  if (value === null || !/^\d+$/.test(value.trim())) {
    return undefined;
  }
  const seconds = Number(value.trim());
  return seconds > 0 ? seconds : undefined;
}

/** Parameters for an operator password reset. */
export interface ResetPasswordParams {
  appId: string;
  email: string;
}

/** The result of a password reset: the new password, shown once. */
export interface ResetPasswordResult {
  userId: string;
  appId: string;
  password: string;
}

/** Wire shape of a reset-password response. */
interface ResetPasswordResponseWire {
  user_id: string;
  app_id: string;
  password: string;
}

/** Wire shape of the users list response. */
interface UsersResponseWire {
  users: Array<{ user_id: string; apps: string[]; topic_patterns: string[] }>;
}

/** Wire shape of a provision response. */
interface ProvisionResponseWire {
  user_id: string;
  app_id: string;
  person_hash: string;
  topic_pattern: string;
  broadcast_topic: string;
  token: string;
  password?: string;
}

/** Wire shape of an ntfy-publisher mint response (the token is never returned). */
interface ProvisionAppResponseWire {
  publisher: {
    app_id: string;
    publisher_user_id: string;
    topic_pattern: string;
    created_at: string;
    updated_at: string;
  };
}

/** Wire shape of a test-notify response (snake_case per-recipient results). */
interface TestNotifyResponseWire {
  results: Array<{
    recipient: string;
    user_id: string;
    topic: string;
    ok: boolean;
    message_id: string;
    error: string;
  }>;
}

const DEFAULT_BASE_URL = '';
// Mirrors `DELIVERY_PREFIX` in deliveryClient.ts.
const DELIVERY_PREFIX = '/delivery';
const REQUESTED_WITH_VALUE = 'admin-ui';
const APP_NOT_BOUND_MESSAGE = 'app has no approved binding';

/**
 * True only for the delivery-api "app has no approved binding" 404: an
 * `ApiError` with status 404 AND exactly that message. Never a status-only
 * check, because `writePublisherError` also returns 404 for
 * `registry.ErrNoPublisher` with a different message.
 *
 * Keep in sync with delivery-api: the message is `errMsgAdminAppNotBound`
 * (`internal/httpapi/admin_provisioning.go`, used by provision and test-notify
 * via `requireBoundApp`) and `publisher.ErrAppNotBound`
 * (`internal/publisher/types.go`, the mint), both "app has no approved
 * binding". The sibling 404 that must NOT match is `errMsgPublisherNotFound`
 * = "publisher not found" (`internal/httpapi/publishers.go`). Change the
 * string here whenever those constants change.
 */
export function isAppNotBound(error: unknown): boolean {
  return (
    error instanceof ApiError && error.status === 404 && error.message === APP_NOT_BOUND_MESSAGE
  );
}

/** The provisioning API surface consumed by the admin UI. */
export interface ApiClient {
  provision(params: ProvisionParams): Promise<ProvisionResult>;
  resetPassword(params: ResetPasswordParams): Promise<ResetPasswordResult>;
  deprovision(pair: AppUserPair): Promise<void>;
  listUsers(): Promise<UserSummary[]>;
  deleteUser(param: UserIdParam): Promise<void>;
  provisionApp(params: ProvisionAppParams): Promise<ProvisionAppResult>;
  deprovisionApp(param: AppIdParam): Promise<void>;
  testNotify(params: TestNotifyParams): Promise<TestNotifyResult>;
}

/** Builds an ApiClient bound to a base URL and fetch implementation. */
export function createApiClient({
  baseUrl = DEFAULT_BASE_URL,
  fetchImpl = fetch,
}: ApiClientConfig = {}): ApiClient {
  async function request({
    path,
    method,
    body,
  }: {
    path: string;
    method: string;
    body?: unknown;
  }): Promise<unknown> {
    const headers: Record<string, string> = {};
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    // The delivery proxy's cross-site guard 403s a non-GET without this header
    // (or Sec-Fetch-Site: same-origin); send it unconditionally.
    if (method !== 'GET') {
      headers['X-Requested-With'] = REQUESTED_WITH_VALUE;
    }
    const response = await fetchImpl(`${baseUrl}${path}`, {
      method,
      headers: Object.keys(headers).length === 0 ? undefined : headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      // The admin UI calls delivery-api same-origin: in production via the
      // Cloudflare Pages Function that proxies `/delivery/*` to delivery-api
      // server-side (default empty baseUrl → relative `/delivery/v1/admin/...`);
      // locally the request stays on the dev origin.
      // `credentials: 'include'` sends the admin app's own Access session
      // cookie to the same-origin Function.
      credentials: 'include',
    });

    const payload = (await response.json().catch(() => null)) as { error?: string } | null;
    if (!response.ok) {
      const message =
        payload && typeof payload.error === 'string'
          ? payload.error
          : `request failed (${response.status})`;
      throw new ApiError({
        status: response.status,
        message,
        retryAfterSeconds: parseRetryAfter(response.headers.get('Retry-After')),
      });
    }
    return payload;
  }

  return {
    async provision({ appId, email }: ProvisionParams): Promise<ProvisionResult> {
      const wire = (await request({
        path: `${DELIVERY_PREFIX}/v1/admin/provision`,
        method: 'POST',
        body: { app_id: appId, email },
      })) as ProvisionResponseWire;
      return {
        userId: wire.user_id,
        appId: wire.app_id,
        personHash: wire.person_hash,
        topicPattern: wire.topic_pattern,
        broadcastTopic: wire.broadcast_topic,
        token: wire.token,
        ...(typeof wire.password === 'string' && wire.password !== ''
          ? { password: wire.password }
          : {}),
      };
    },

    async resetPassword({ appId, email }: ResetPasswordParams): Promise<ResetPasswordResult> {
      const wire = (await request({
        path: `${DELIVERY_PREFIX}/v1/admin/reset-password`,
        method: 'POST',
        body: { app_id: appId, email },
      })) as ResetPasswordResponseWire;
      return { userId: wire.user_id, appId: wire.app_id, password: wire.password };
    },

    // userId here is the ntfy user id (e.g. "u_<hash>"), not the app's own
    // user id — deprovision resolves against the already-derived ntfy user.
    async deprovision({ appId, userId }: AppUserPair): Promise<void> {
      await request({
        path: `${DELIVERY_PREFIX}/v1/admin/deprovision`,
        method: 'POST',
        body: { app_id: appId, user_id: userId },
      });
    },

    async listUsers(): Promise<UserSummary[]> {
      const wire = (await request({
        path: `${DELIVERY_PREFIX}/v1/admin/users`,
        method: 'GET',
      })) as UsersResponseWire;
      return wire.users.map((user) => ({
        userId: user.user_id,
        apps: user.apps,
        topicPatterns: user.topic_patterns,
      }));
    },

    async deleteUser({ userId }: UserIdParam): Promise<void> {
      await request({
        path: `${DELIVERY_PREFIX}/v1/admin/users/${encodeURIComponent(userId)}`,
        method: 'DELETE',
      });
    },

    async provisionApp({ appId, rotate = false }: ProvisionAppParams): Promise<ProvisionAppResult> {
      const wire = (await request({
        path: `${DELIVERY_PREFIX}/v1/admin/apps/${encodeURIComponent(appId)}/ntfy-publisher`,
        method: 'POST',
        body: { rotate },
      })) as ProvisionAppResponseWire;
      // Field-by-field on purpose: delivery-api keeps the token sealed, and a
      // token-like field on the wire must never reach the UI.
      return {
        appId: wire.publisher.app_id,
        publisherUserId: wire.publisher.publisher_user_id,
        topicPattern: wire.publisher.topic_pattern,
        createdAt: wire.publisher.created_at,
        updatedAt: wire.publisher.updated_at,
      };
    },

    async deprovisionApp({ appId }: AppIdParam): Promise<void> {
      // delivery-api requires the body's app_id to equal the path id (400 otherwise).
      await request({
        path: `${DELIVERY_PREFIX}/v1/admin/apps/${encodeURIComponent(appId)}/deprovision`,
        method: 'POST',
        body: { app_id: appId },
      });
    },

    async testNotify({
      appId,
      recipients,
      channel,
      message,
      title,
    }: TestNotifyParams): Promise<TestNotifyResult> {
      const wire = (await request({
        path: `${DELIVERY_PREFIX}/v1/admin/test-notify`,
        method: 'POST',
        body: { app_id: appId, recipients, channel, message, title },
      })) as TestNotifyResponseWire;
      return {
        results: wire.results.map((result) => ({
          recipient: result.recipient,
          userId: result.user_id,
          topic: result.topic,
          ok: result.ok,
          messageId: result.message_id,
          error: result.error,
        })),
      };
    },
  };
}
