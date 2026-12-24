import type { Env, ProbeResult, ProbeVerdict, Target } from './types';

export const PROBE_TIMEOUT_MS = 10_000;

export const STATUS_OK = 200;
export const STATUS_REDIRECT_MIN = 300;
export const STATUS_REDIRECT_MAX = 399;
const STATUS_UNAUTHORIZED = 401;
const STATUS_FORBIDDEN = 403;

function timeoutVerdict(timeoutMs: number): ProbeVerdict {
  return { ok: false, detail: `timeout after ${timeoutMs / 1000} s` };
}

/** Sets the Cloudflare Access service-token headers on `headers` when both credentials are configured. */
export function setAccessHeaders({ headers, env }: { headers: Headers; env: Env }): void {
  if (env.CF_ACCESS_CLIENT_ID && env.CF_ACCESS_CLIENT_SECRET) {
    headers.set('CF-Access-Client-Id', env.CF_ACCESS_CLIENT_ID);
    headers.set('CF-Access-Client-Secret', env.CF_ACCESS_CLIENT_SECRET);
  }
}

/** True when both credentials of the dedicated probe Access token are configured (narrows both to `string`). */
export function hasProbeAccessPair(
  env: Env,
): env is Env & { CF_ACCESS_PROBE_CLIENT_ID: string; CF_ACCESS_PROBE_CLIENT_SECRET: string } {
  return Boolean(env.CF_ACCESS_PROBE_CLIENT_ID && env.CF_ACCESS_PROBE_CLIENT_SECRET);
}

/** Sets the dedicated probe Access token headers on `headers` when both of its credentials are configured. */
export function setProbeAccessHeaders({ headers, env }: { headers: Headers; env: Env }): void {
  if (hasProbeAccessPair(env)) {
    headers.set('CF-Access-Client-Id', env.CF_ACCESS_PROBE_CLIENT_ID);
    headers.set('CF-Access-Client-Secret', env.CF_ACCESS_PROBE_CLIENT_SECRET);
  }
}

/**
 * Cloudflare Access service-token headers (the notifs-watchdog pair only for targets with
 * `access: true`; the dedicated probe pair only for `probeAccess: 'send'` targets with `access: false`)
 * and the `X-Health-Token` from the target's own `tokenSecret` (only for targets that name one). None
 * is ever logged.
 */
function buildHeaders({ target, env }: { target: Target; env: Env }): Headers {
  const headers = new Headers();
  if (target.access) {
    setAccessHeaders({ headers, env });
  } else if (target.probeAccess === 'send') {
    setProbeAccessHeaders({ headers, env });
  }
  const healthToken = target.tokenSecret === undefined ? undefined : env[target.tokenSecret];
  if (healthToken) {
    headers.set('X-Health-Token', healthToken);
  }
  return headers;
}

/**
 * Failures that are decided from the status line alone: a redirect (an Access login redirect for
 * Access-protected targets) or, for Access targets, a 401/403. Returns null when the response
 * should be judged by the target's own `evaluate`.
 */
function classifyStatus({ target, status }: { target: Target; status: number }): ProbeVerdict | null {
  if (status >= STATUS_REDIRECT_MIN && status <= STATUS_REDIRECT_MAX) {
    if (target.allowedRedirects?.includes(status)) {
      return null;
    }
    const label = target.access ? 'access denied' : 'unexpected redirect';
    return { ok: false, detail: `${label} (HTTP ${status})` };
  }
  if (target.access && (status === STATUS_UNAUTHORIZED || status === STATUS_FORBIDDEN)) {
    return { ok: false, detail: `access denied (HTTP ${status})` };
  }
  return null;
}

function isRejectableStatus(status: number): boolean {
  return (
    status === STATUS_UNAUTHORIZED ||
    status === STATUS_FORBIDDEN ||
    (status >= STATUS_REDIRECT_MIN && status <= STATUS_REDIRECT_MAX)
  );
}

/** Adds the Access token explanation to the detail of a failed flagged-target verdict; never changes `ok`. */
function decorateVerdict({
  target,
  verdict,
  httpStatus,
  statusDecided,
}: {
  target: Target;
  verdict: ProbeVerdict;
  httpStatus: number | null;
  statusDecided: boolean;
}): ProbeVerdict {
  if (verdict.ok || target.probeAccess === undefined || target.probeAccess === 'untrusted') {
    return verdict;
  }
  const original = verdict.detail ?? 'probe failed';
  if (target.probeAccess === 'missing') {
    return { ...verdict, detail: `Access token not set (${original})` };
  }
  if (statusDecided && httpStatus !== null && isRejectableStatus(httpStatus)) {
    return { ...verdict, detail: `${original}; Access token rejected` };
  }
  return verdict;
}

/** Releases an unread response body; never throws. */
export async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Nothing to do: the body is only being released.
  }
}

/**
 * Probes one target. Never throws: a network error, a timeout or a malformed body becomes a down
 * verdict. The timeout covers the response body read as well as the request itself, and
 * `redirect: "manual"` keeps an Access login redirect from being followed into a 200 login page.
 * A failed verdict of a flagged target (`probeAccess`) gets its detail decorated: `Access token not set
 * (...)` when the token is not configured, `...; Access token rejected` when it was sent and the failure
 * was decided purely by a received 401, 403 or 3xx status. The verdict's `ok` never changes.
 */
export async function probeTarget({
  target,
  env,
  now,
}: {
  target: Target;
  env: Env;
  now: number;
}): Promise<ProbeResult> {
  const startedAt = Date.now();
  if (target.probeAccess === 'untrusted') {
    // Log-only, fail-closed backstop: `runScheduled` filters untrusted targets out, so this is
    // unreachable from a run. It never fetches, so an Access host is never probed unauthenticated.
    return {
      id: target.id,
      verdict: { ok: false, detail: 'not checked: Access permission could not be confirmed (target list unavailable)' },
      httpStatus: null,
      durationMs: 0,
      ...(target.label === undefined ? {} : { label: target.label }),
      ...(target.displayLabel === undefined ? {} : { displayLabel: target.displayLabel }),
    };
  }
  const abort = new AbortController();
  const timeoutMs = target.timeoutMs ?? PROBE_TIMEOUT_MS;
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  let httpStatus: number | null = null;
  const finish = (rawVerdict: ProbeVerdict, statusDecided = false): ProbeResult => ({
    id: target.id,
    verdict: decorateVerdict({ target, verdict: rawVerdict, httpStatus, statusDecided }),
    httpStatus,
    durationMs: Date.now() - startedAt,
    ...(target.label === undefined ? {} : { label: target.label }),
    ...(target.displayLabel === undefined ? {} : { displayLabel: target.displayLabel }),
  });
  try {
    const response = await fetch(target.url, {
      method: 'GET',
      headers: buildHeaders({ target, env }),
      redirect: 'manual',
      signal: abort.signal,
    });
    httpStatus = response.status;
    const decided = classifyStatus({ target, status: response.status });
    if (decided !== null) {
      await discardBody(response);
      return finish(decided, true);
    }
    const verdict = await target.evaluate({ response, now });
    // A body read that was cut off by the timeout is swallowed by the evaluators' JSON parsing, so
    // the abort flag, not the verdict text, decides whether this was a timeout.
    if (abort.signal.aborted) {
      return finish(timeoutVerdict(timeoutMs));
    }
    const statusDecided = verdict.detail === `unexpected status (HTTP ${response.status})`;
    const result = finish(verdict, statusDecided);
    return {
      ...result,
      ...(verdict.held === undefined ? {} : { held: verdict.held }),
      ...(verdict.pendingHealth === undefined ? {} : { pendingHealth: verdict.pendingHealth }),
    };
  } catch (error) {
    if (abort.signal.aborted) {
      return finish(timeoutVerdict(timeoutMs));
    }
    const name = error instanceof Error ? error.name : 'Error';
    return finish({ ok: false, detail: `request failed (${name})` });
  } finally {
    clearTimeout(timer);
  }
}

// Long enough to outlast a production deploy recreating the containers (about 8 to 10 s of refused connections).
const DEFAULT_RETRY_DELAY_MS = 30_000;
const MAX_RETRY_DELAY_MS = 60_000;

/** The override must be a finite number between 0 and 60 s; anything else gets the default. */
export function retryDelayMs(env: Env): number {
  const raw = env.PROBE_RETRY_DELAY_MS?.trim();
  if (raw === undefined || raw === '') {
    return DEFAULT_RETRY_DELAY_MS;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= MAX_RETRY_DELAY_MS ? parsed : DEFAULT_RETRY_DELAY_MS;
}

function describeDetail(verdict: ProbeVerdict): string {
  return JSON.stringify(verdict.detail ?? 'unknown failure');
}

/**
 * One line per attempt: enough to see afterwards what each probe returned and how long it took.
 * Logging convention: `watchdog: <event> key=value ...`, one line per event, no secrets or URLs.
 */
function logProbe({ result, attempt }: { result: ProbeResult; attempt: number }): void {
  const detail = result.verdict.ok ? '' : ` detail=${describeDetail(result.verdict)}`;
  console.log(
    `watchdog: probe id=${result.id} attempt=${attempt} ok=${result.verdict.ok} ` +
      `http=${result.httpStatus ?? 'none'} duration_ms=${result.durationMs}${detail}`,
  );
}

/**
 * Probes a target and, when the first attempt fails, probes it once more after a short pause, so one
 * transient failure (a stray 520, a dropped connection) does not alert. The retry's verdict is the
 * one reported. Both attempts are logged, and a failure that the retry cleared is logged as a warning.
 */
export async function probeWithRetry({
  target,
  env,
  now,
}: {
  target: Target;
  env: Env;
  now: number;
}): Promise<ProbeResult> {
  const first = await probeTarget({ target, env, now });
  logProbe({ result: first, attempt: 1 });
  if (first.verdict.ok) {
    return first;
  }
  await new Promise<void>((resolve) => setTimeout(resolve, retryDelayMs(env)));
  const second = await probeTarget({ target, env, now });
  logProbe({ result: second, attempt: 2 });
  if (second.verdict.ok) {
    console.warn(`watchdog: probe recovered on retry id=${target.id} first_detail=${describeDetail(first.verdict)}`);
  }
  return second;
}
