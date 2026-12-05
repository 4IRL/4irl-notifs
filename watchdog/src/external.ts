import { STATUS_OK, discardBody, setAccessHeaders } from './probe';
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

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Mirrors delivery-api `validProbeURL`: https only, no userinfo/fragment, no localhost or IP-literal host. */
function validProbeUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length > MAX_URL_LENGTH || !raw.startsWith(HTTPS_PREFIX) || raw.includes('#')) {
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
  return { id, label, url, expected_statuses: [...statuses], body_match: bodyMatch, timeout_seconds: timeout };
}

/** Validates entries, dropping invalid and duplicate ones, then truncates to `MAX_EXTERNAL_TARGETS`. */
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

function parseCache(raw: string | null): ExternalProbeSpec[] | null {
  if (raw === null) {
    return null;
  }
  let targets: ExternalProbeSpec[] | null = null;
  try {
    const document = asRecord(JSON.parse(raw));
    if (document !== null && document.version === 1 && Array.isArray(document.targets)) {
      targets = validateEntries(document.targets).targets;
    }
  } catch {
    targets = null;
  }
  if (targets === null) {
    console.warn('watchdog: external_targets cache is malformed, ignoring it');
  }
  return targets;
}

/** The re-validated last good list; null when absent, unreadable or malformed. Never throws. */
export async function readExternalCache(kv: KVNamespace): Promise<ExternalProbeSpec[] | null> {
  const cache = await readRawCache(kv);
  return cache.failed ? null : parseCache(cache.raw);
}

function serializeCache(targets: ExternalProbeSpec[]): string {
  const cache: ExternalTargetsCache = { version: 1, targets };
  return JSON.stringify(cache);
}

/**
 * Writes the list unless it equals the raw cached value. An absent cache equals an empty list.
 * `rawCached` is the caller's already-read raw value (saves a second KV read); omit it to read here.
 * A failed read skips the write. Never throws.
 */
export async function writeExternalCache({
  kv,
  targets,
  rawCached,
}: {
  kv: KVNamespace;
  targets: ExternalProbeSpec[];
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
  const serialized = serializeCache(targets);
  if (raw === serialized || (raw === null && targets.length === 0)) {
    return false;
  }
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

/** Fresh list when the fetch is good, else the cache, else none. Never throws. */
export async function resolveExternalTargets({ env, kv }: { env: Env; kv: KVNamespace }): Promise<ExternalTargetsOutcome> {
  const started = Date.now();
  const { parsed, httpStatus } = await fetchExternalTargets({ env });
  const cache = await readRawCache(kv);
  let base: Omit<ExternalTargetsOutcome, 'durationMs'>;
  if (parsed.valid && !(parsed.dropped > 0 && parsed.targets.length === 0)) {
    if (!cache.failed) {
      await writeExternalCache({ kv, targets: parsed.targets, rawCached: cache.raw });
    }
    base = { source: 'fresh', targets: parsed.targets, dropped: parsed.dropped, httpStatus };
  } else {
    const dropped = parsed.valid ? parsed.dropped : 0;
    if (parsed.valid) {
      console.warn('watchdog: external_targets fetch dropped every entry, keeping the cache');
    }
    const cached = cache.failed ? null : parseCache(cache.raw);
    base =
      cached === null
        ? { source: 'none', targets: [], dropped, httpStatus }
        : { source: 'cache', targets: cached, dropped, httpStatus };
  }
  const outcome: ExternalTargetsOutcome = { ...base, durationMs: Date.now() - started };
  logOutcome(outcome);
  return outcome;
}
