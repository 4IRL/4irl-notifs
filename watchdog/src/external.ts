import { STATUS_OK, discardBody, hasProbeAccessPair, retryDelayMs, setAccessHeaders } from './probe';
import { MAX_EXTERNAL_TARGETS, TARGETS_URL } from './targets';
import type { Env, ExternalProbeSpec, ExternalTargetsCache, ExternalTargetsOutcome, ParsedExternalTargets } from './types';

export const EXTERNAL_TARGETS_KEY = 'external_targets';
export const TARGETS_FETCH_TIMEOUT_MS = 5_000;

const HTTPS_PREFIX = 'https://';
const ID_PATTERN = /^probe-[1-9][0-9]{0,18}$/;
const LABEL_PATTERN = /^[a-z0-9][a-z0-9_]{0,62}\/[a-z0-9][a-z0-9_]{0,62}$/;
const MAX_URL_LENGTH = 2048;
const MIN_STATUS_CODE = 100;
const MAX_STATUS_CODE = 599;
const MAX_EXPECTED_STATUSES = 10;
const MAX_BODY_MATCH_LENGTH = 256;
const MIN_TIMEOUT_SECONDS = 1;
const MAX_TIMEOUT_SECONDS = 8;
const IPV4_PATTERN = /^\d{1,3}(\.\d{1,3}){3}$/;
// eslint-disable-next-line no-control-regex
const FORBIDDEN_URL_CHARS = /[\\\u0000-\u001f\u007f]/;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** The cached Access-token flag is trusted while the list was last confirmed within this window (inclusive). */
export const CACHED_FLAG_MAX_AGE_MS = 90 * 60_000;
/** A fresh run re-puts an otherwise unchanged cache once its `confirmed_at` is at least this old. */
export const CACHE_CONFIRM_REFRESH_MS = 30 * 60_000;

/**
 * Decides whether a target gets the dedicated Access token. Only a flagged spec whose URL passes
 * `validProbeUrl` is ever considered: from a fresh list it is `send` (pair configured) or `missing`;
 * from a cache it is the same while the cache's `confirmedAt` is within `CACHED_FLAG_MAX_AGE_MS`
 * (and not in the future), else `untrusted` (never probed). Anything else, including `none`, is
 * undefined: it never yields `send`.
 */
export function probeAccessFor({
  spec,
  source,
  confirmedAt,
  now,
  env,
}: {
  spec: ExternalProbeSpec;
  source: ExternalTargetsOutcome['source'];
  confirmedAt: number | null;
  now: number;
  env: Env;
}): 'send' | 'missing' | 'untrusted' | undefined {
  if (spec.sendAccessToken !== true || !validProbeUrl(spec.url)) {
    return undefined;
  }
  if (source === 'fresh') {
    return hasProbeAccessPair(env) ? 'send' : 'missing';
  }
  if (source === 'cache') {
    const trusted = confirmedAt !== null && now - confirmedAt >= 0 && now - confirmedAt <= CACHED_FLAG_MAX_AGE_MS;
    if (!trusted) {
      return 'untrusted';
    }
    return hasProbeAccessPair(env) ? 'send' : 'missing';
  }
  return undefined;
}

/**
 * Mirrors delivery-api `validProbeURL`: https only, no userinfo/fragment, no backslash or ASCII control
 * character (U+0000-U+001F, U+007F; `URL` would silently rewrite or strip them, a parser differential
 * with Go), no localhost or IP-literal host. A space is not rejected, same as Go.
 */
function validProbeUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length > MAX_URL_LENGTH || !raw.startsWith(HTTPS_PREFIX) || raw.includes('#')) {
    return false;
  }
  if (FORBIDDEN_URL_CHARS.test(raw)) {
    return false;
  }
  // Go rejects empty userinfo (`https://@host/`) that `URL` normalizes away, so check the raw authority.
  if (raw.slice(HTTPS_PREFIX.length).split(/[/?]/)[0]?.includes('@')) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '' || parsed.hash !== '') {
    return false;
  }
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (host === '' || host === 'localhost' || host.endsWith('.localhost')) {
    return false;
  }
  // `URL` keeps IPv6 hosts bracketed; an IPv4 literal is four dotted numbers.
  return !(host.startsWith('[') || IPV4_PATTERN.test(host));
}

function validStatuses(value: unknown): value is number[] {
  return (
    Array.isArray(value) &&
    value.length >= 1 &&
    value.length <= MAX_EXPECTED_STATUSES &&
    value.every((status) => Number.isInteger(status) && status >= MIN_STATUS_CODE && status <= MAX_STATUS_CODE)
  );
}

function validTimeout(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= MIN_TIMEOUT_SECONDS && (value as number) <= MAX_TIMEOUT_SECONDS;
}

function validBodyMatch(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && value.length >= 1 && value.length <= MAX_BODY_MATCH_LENGTH);
}

const MAX_DISPLAY_LABEL_CHARS = 80;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u{2028}\u{2029}]/u;

/** A display label of 1-80 code points with no control characters; anything else is `null`. */
function parseDisplayLabel(value: unknown): string | null {
  if (typeof value !== 'string' || value === '' || CONTROL_CHARS.test(value)) {
    return null;
  }
  return Array.from(value).length <= MAX_DISPLAY_LABEL_CHARS ? value : null;
}

function parseEntry(raw: unknown): ExternalProbeSpec | null {
  const entry = asRecord(raw);
  if (entry === null) {
    return null;
  }
  const { id, label, url, expected_statuses: statuses, body_match: bodyMatch, timeout_seconds: timeout } = entry;
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) {
    return null;
  }
  if (typeof label !== 'string' || !LABEL_PATTERN.test(label)) {
    return null;
  }
  if (!validProbeUrl(url) || !validStatuses(statuses) || !validBodyMatch(bodyMatch) || !validTimeout(timeout)) {
    return null;
  }
  const spec: ExternalProbeSpec = {
    id,
    label,
    displayLabel: parseDisplayLabel(entry.display_label),
    url,
    expected_statuses: [...statuses],
    body_match: bodyMatch,
    timeout_seconds: timeout,
  };
  if (entry.send_access_token === true) {
    spec.sendAccessToken = true;
  }
  return spec;
}

/**
 * Validates entries, dropping invalid and duplicate ones, then truncates to `MAX_EXTERNAL_TARGETS`.
 * Both fresh and cached entries read `send_access_token`; the trust decision for a cached flag is made
 * later by `probeAccessFor`.
 */
function validateEntries(entries: unknown[]): { targets: ExternalProbeSpec[]; dropped: number } {
  const seen = new Set<string>();
  const targets: ExternalProbeSpec[] = [];
  let dropped = 0;
  for (const raw of entries) {
    const spec = parseEntry(raw);
    if (spec === null || seen.has(spec.id)) {
      dropped += 1;
      continue;
    }
    seen.add(spec.id);
    targets.push(spec);
  }
  return { targets: targets.slice(0, MAX_EXTERNAL_TARGETS), dropped };
}

/** Fail closed: anything but `{targets: array}` is `{valid: false}`, never an empty list. */
export function parseExternalTargets(json: unknown): ParsedExternalTargets {
  const document = asRecord(json);
  if (document === null || !Array.isArray(document.targets)) {
    return { valid: false };
  }
  return { valid: true, ...validateEntries(document.targets) };
}

interface FetchedList {
  parsed: ParsedExternalTargets;
  httpStatus: number | null;
}

/** GETs the list. Never throws; any failure is `{valid: false}` with the HTTP status when one arrived. */
export async function fetchExternalTargets({ env }: { env: Env }): Promise<FetchedList> {
  const token = env.WATCHDOG_REPORT_TOKEN;
  if (!token) {
    return { parsed: { valid: false }, httpStatus: null };
  }
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), TARGETS_FETCH_TIMEOUT_MS);
  let httpStatus: number | null = null;
  try {
    const headers = new Headers({ Authorization: `Bearer ${token}` });
    setAccessHeaders({ headers, env });
    const response = await fetch(TARGETS_URL, { method: 'GET', headers, redirect: 'manual', signal: abort.signal });
    httpStatus = response.status;
    if (response.status !== STATUS_OK) {
      await discardBody(response);
      return { parsed: { valid: false }, httpStatus };
    }
    return { parsed: parseExternalTargets(await response.json()), httpStatus };
  } catch {
    return { parsed: { valid: false }, httpStatus };
  } finally {
    clearTimeout(timer);
  }
}

type RawCache = { failed: false; raw: string | null } | { failed: true };

/** The raw cached value (null when absent); `failed` when KV could not be read. */
async function readRawCache(kv: KVNamespace): Promise<RawCache> {
  try {
    return { failed: false, raw: await kv.get(EXTERNAL_TARGETS_KEY) };
  } catch {
    console.warn('watchdog: external_targets cache read failed');
    return { failed: true };
  }
}

export interface ParsedCache {
  targets: ExternalProbeSpec[];
  /** Epoch ms of `confirmed_at`; null when missing or not a valid ISO string (a legacy document). */
  confirmedAt: number | null;
}

const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

/** A `confirmed_at` that is an ISO UTC string `Date` can parse; anything else is null. */
function parseConfirmedAt(value: unknown): number | null {
  if (typeof value !== 'string' || !ISO_UTC_PATTERN.test(value)) {
    return null;
  }
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

function parseCache(raw: string | null): ParsedCache | null {
  if (raw === null) {
    return null;
  }
  let parsed: ParsedCache | null = null;
  try {
    const document = asRecord(JSON.parse(raw));
    if (document !== null && document.version === 1 && Array.isArray(document.targets)) {
      parsed = {
        targets: validateEntries(document.targets).targets,
        confirmedAt: parseConfirmedAt(document.confirmed_at),
      };
    }
  } catch {
    parsed = null;
  }
  if (parsed === null) {
    console.warn('watchdog: external_targets cache is malformed, ignoring it');
  }
  return parsed;
}

/** The re-validated last good list; null when absent, unreadable or malformed. Never throws. */
export async function readExternalCache(kv: KVNamespace): Promise<ParsedCache | null> {
  const cache = await readRawCache(kv);
  return cache.failed ? null : parseCache(cache.raw);
}

/** The cache entries in the contract's key order; the flag key is present only when true. */
function serializeEntries(targets: ExternalProbeSpec[]): ExternalTargetsCache['targets'] {
  return targets.map((spec) => ({
    id: spec.id,
    label: spec.label,
    display_label: spec.displayLabel,
    url: spec.url,
    expected_statuses: spec.expected_statuses,
    body_match: spec.body_match,
    timeout_seconds: spec.timeout_seconds,
    ...(spec.sendAccessToken === true ? { send_access_token: true as const } : {}),
  }));
}

function serializeCache({ targets, confirmedAt }: { targets: ExternalProbeSpec[]; confirmedAt: number }): string {
  const cache: ExternalTargetsCache = {
    version: 1,
    confirmed_at: new Date(confirmedAt).toISOString(),
    targets: serializeEntries(targets),
  };
  return JSON.stringify(cache);
}

/** The stored document's `targets` part and `confirmed_at`, or null when the raw value is not a readable document. */
function readStoredCache(raw: string): { targetsJson: string; confirmedAt: number | null } | null {
  try {
    const document = asRecord(JSON.parse(raw));
    if (document === null || !Array.isArray(document.targets)) {
      return null;
    }
    return { targetsJson: JSON.stringify(document.targets), confirmedAt: parseConfirmedAt(document.confirmed_at) };
  } catch {
    return null;
  }
}

/**
 * Writes the list when its targets part (entries including flags) differs from the stored one, or when
 * the stored `confirmed_at` is missing, unparseable, in the future or at least `CACHE_CONFIRM_REFRESH_MS`
 * old. An absent cache equals an empty list. `rawCached` is the caller's already-read raw value (saves a
 * second KV read); omit it to read here. A failed read skips the write. Never throws.
 */
export async function writeExternalCache({
  kv,
  targets,
  now,
  rawCached,
}: {
  kv: KVNamespace;
  targets: ExternalProbeSpec[];
  now: number;
  rawCached?: string | null;
}): Promise<boolean> {
  let raw: string | null;
  if (rawCached === undefined) {
    const cache = await readRawCache(kv);
    if (cache.failed) {
      return false;
    }
    raw = cache.raw;
  } else {
    raw = rawCached;
  }
  if (raw === null && targets.length === 0) {
    return false;
  }
  const stored = raw === null ? null : readStoredCache(raw);
  const targetsChanged = stored === null || stored.targetsJson !== JSON.stringify(serializeEntries(targets));
  const stampDue =
    stored === null ||
    stored.confirmedAt === null ||
    stored.confirmedAt > now ||
    now - stored.confirmedAt >= CACHE_CONFIRM_REFRESH_MS;
  if (!targetsChanged && !stampDue) {
    return false;
  }
  const serialized = serializeCache({ targets, confirmedAt: now });
  try {
    await kv.put(EXTERNAL_TARGETS_KEY, serialized);
    return true;
  } catch {
    console.warn('watchdog: external_targets cache write failed');
    return false;
  }
}

function logOutcome(outcome: ExternalTargetsOutcome): void {
  const http = outcome.httpStatus === null ? 'none' : String(outcome.httpStatus);
  console.log(
    `watchdog: external_targets source=${outcome.source} count=${outcome.targets.length} dropped=${outcome.dropped} http=${http} duration_ms=${outcome.durationMs}`,
  );
}

function listUsable(parsed: ParsedExternalTargets): parsed is Extract<ParsedExternalTargets, { valid: true }> {
  return parsed.valid && !(parsed.dropped > 0 && parsed.targets.length === 0);
}

/**
 * Fresh list when the fetch is good, else the cache, else none. A first attempt that fails (when a
 * request was actually attempted, i.e. a report token is set) is retried once after `retryDelayMs`;
 * the second attempt decides. Never throws.
 */
export async function resolveExternalTargets({
  env,
  kv,
  now,
}: {
  env: Env;
  kv: KVNamespace;
  now: number;
}): Promise<ExternalTargetsOutcome> {
  const started = Date.now();
  let { parsed, httpStatus } = await fetchExternalTargets({ env });
  if (!listUsable(parsed) && env.WATCHDOG_REPORT_TOKEN) {
    console.warn(`watchdog: external_targets retry first_http=${httpStatus === null ? 'none' : httpStatus}`);
    await new Promise<void>((resolve) => setTimeout(resolve, retryDelayMs(env)));
    ({ parsed, httpStatus } = await fetchExternalTargets({ env }));
  }
  const cache = await readRawCache(kv);
  let base: Omit<ExternalTargetsOutcome, 'durationMs'>;
  // The predicate's false branch narrows `parsed` to never-valid, but an all-dropped list is still valid.
  const fetched: ParsedExternalTargets = parsed;
  if (listUsable(parsed)) {
    if (!cache.failed) {
      await writeExternalCache({ kv, targets: parsed.targets, now, rawCached: cache.raw });
    }
    base = { source: 'fresh', targets: parsed.targets, dropped: parsed.dropped, httpStatus, confirmedAt: null };
  } else {
    const dropped = fetched.valid ? fetched.dropped : 0;
    if (fetched.valid) {
      console.warn('watchdog: external_targets fetch dropped every entry, keeping the cache');
    }
    const cached = cache.failed ? null : parseCache(cache.raw);
    base =
      cached === null
        ? { source: 'none', targets: [], dropped, httpStatus, confirmedAt: null }
        : { source: 'cache', targets: cached.targets, dropped, httpStatus, confirmedAt: cached.confirmedAt };
  }
  const outcome: ExternalTargetsOutcome = { ...base, durationMs: Date.now() - started };
  logOutcome(outcome);
  return outcome;
}
