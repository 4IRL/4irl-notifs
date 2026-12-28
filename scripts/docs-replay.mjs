// Replays the machine-readable request/response example pairs in docs/app-integration-guide.md
// against a local delivery-api, in document order, as one sequence against one fresh app. A status
// code or response shape that drifted from the shipped code fails the run and names the example.
//
// Loopback only: it mints and deprovisions a real app, so `runReplay` refuses (exit 2, no request)
// any delivery URL whose host is not 127.0.0.1, localhost or ::1, and any unparseable URL.
//
// Run with `make docs-replay` (needs `make local-up`; the default flag-off stack is enough).
// Importing this module has no side effects: the entry point runs only when the file is executed
// directly, and `runReplay` takes injectable `fetchImpl`, `mint`, `now`, `log`, `sleep` and
// `readyTimeoutMs`.
//
// Fence format:
//   ```http docs-replay:<id> [auth=app|none] [<param>=<value> ...]
//   METHOD /path/{param}
//
//   {json body}
//   ```
//   ```json docs-replay:<id> status=<code>
//   {expected response}
//   ```
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { errorSummary, mintAppKey } from './dev-app-key.mjs';

export const DEFAULT_GUIDE_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../docs/app-integration-guide.md',
);
export const DEFAULT_READY_TIMEOUT_MS = 30000;

const READY_INTERVAL_MS = 500;
const REQUEST_TIMEOUT_MS = 15000;
const BODY_EXCERPT_LENGTH = 200;
const APP_ID_PREFIX = 'docsrp_';
const APP_ID_SUFFIX_LENGTH = 8;
const APP_ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
const MS_PER_HOUR = 3600 * 1000;

const ID_PATTERN = /^[a-z0-9_]+$/;
const STATUS_PATTERN = /^\d{3}$/;
const REQUEST_LINE_PATTERN = /^(GET|POST|PUT|PATCH|DELETE) (\/\S*)$/;
const PATH_PARAM_PATTERN = /\{([a-z0-9_]+)\}/g;
const IN_TOKEN_PATTERN = /^\{\{in:(\d+)h\}\}$/;
const CAPTURE_TOKEN_PATTERN = /^\{\{capture:([a-z0-9_]+)\}\}$/;
const SHAPE_TOKEN_PATTERN = /^<(string|int|bool|timestamp|hex32|cursor|any)>(\|null)?$/;
const CAPTURE_SHAPE_PATTERN = /^<capture:([a-z0-9_]+)>(\|null)?$/;
const RFC3339_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const HEX32_PATTERN = /^[0-9a-f]{32}$/;
const FENCE_OPEN_PATTERN = /^(`{3,})(.*)$/;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const RESERVED_NAMES = new Set(['__proto__', 'constructor', 'prototype']);
const SECRET_KEY_PATTERN = /key|token|password|secret/i;
const REDACTED = '[redacted]';

/** Masks delivery keys, bearer tokens and secret-named JSON string values in free text. */
function redactText(text) {
  return text
    .replace(/dak_[A-Za-z0-9_-]+/g, 'dak_[redacted]')
    .replace(/Bearer\s+[^\s"']+/gi, 'Bearer [redacted]')
    .replace(
      /("[^"]*(?:key|token|password|secret)[^"]*"\s*:\s*)"(?:[^"\\]|\\.)*"/gi,
      `$1"${REDACTED}"`,
    );
}

/** Copy of a parsed JSON value with secret-named keys masked and every string redacted. */
function redactValue(value) {
  if (typeof value === 'string') {
    return redactText(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item));
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        SECRET_KEY_PATTERN.test(key) && item !== null ? REDACTED : redactValue(item),
      ]),
    );
  }
  return value;
}

/** Message text of a thrown value, which need not be an Error. */
function errorText(error) {
  return String(error?.message ?? error);
}

function rejectReservedName(name, what) {
  if (RESERVED_NAMES.has(name)) {
    throw new Error(`${what} "${name}" is a reserved name`);
  }
}

/** Walks a parsed JSON value and returns a copy with `transform` applied to every string. */
function mapStrings(value, transform) {
  if (typeof value === 'string') {
    return transform(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => mapStrings(item, transform));
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, mapStrings(item, transform)]),
    );
  }
  return value;
}

/** Names of the `<capture:name>` shape tokens an expected body stores. */
function captureNamesIn(expectedBody) {
  const names = [];
  mapStrings(expectedBody, (text) => {
    const found = CAPTURE_SHAPE_PATTERN.exec(text);
    if (found) {
      names.push(found[1]);
    }
    return text;
  });
  return names;
}

function parseInfoString(info) {
  const tokens = info.trim().split(/\s+/);
  const [language, marker, ...rest] = tokens;
  if (!marker?.startsWith('docs-replay:')) {
    return null;
  }
  const id = marker.slice('docs-replay:'.length);
  if (language !== 'http' && language !== 'json') {
    throw new Error(
      `${id}: docs-replay fence language must be "http" or "json", got "${language}"`,
    );
  }
  const pairs = Object.create(null);
  for (const token of rest) {
    const separator = token.indexOf('=');
    if (separator <= 0) {
      throw new Error(`bad info-string token "${token}" (want name=value)`);
    }
    const name = token.slice(0, separator);
    rejectReservedName(name, `${id}: info-string key`);
    pairs[name] = token.slice(separator + 1);
  }
  return { language, id, pairs };
}

/** Every fenced block of the markdown whose info string carries a docs-replay marker. */
function replayFences(markdown) {
  const fences = [];
  const lines = markdown.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const opening = FENCE_OPEN_PATTERN.exec(lines[index]);
    if (!opening) {
      continue;
    }
    const ticks = opening[1];
    const info = opening[2];
    const content = [];
    let cursor = index + 1;
    while (cursor < lines.length && !lines[cursor].startsWith(ticks)) {
      content.push(lines[cursor]);
      cursor += 1;
    }
    if (cursor >= lines.length) {
      throw new Error(`unterminated code fence opened at line ${index + 1}`);
    }
    const parsed = parseInfoString(info);
    if (parsed) {
      fences.push({ ...parsed, content: content.join('\n'), line: index + 1 });
    }
    index = cursor;
  }
  return fences;
}

function parseJson(text, what) {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${what} is not valid JSON: ${error.message}`);
  }
}

function buildRequest(fence) {
  if (fence.language !== 'http') {
    throw new Error(`${fence.id}: request fence must be "http", got "${fence.language}"`);
  }
  const lines = fence.content.split('\n');
  const requestLine = REQUEST_LINE_PATTERN.exec((lines[0] ?? '').trim());
  if (!requestLine) {
    throw new Error(`${fence.id}: first line must be "METHOD /path", got "${lines[0] ?? ''}"`);
  }
  const [, method, requestPath] = requestLine;
  const { auth: authPair, ...params } = fence.pairs;
  const defaultAuth = requestPath.startsWith('/v1/admin/') ? 'none' : 'app';
  const auth = authPair ?? defaultAuth;
  if (auth !== 'app' && auth !== 'none') {
    throw new Error(`${fence.id}: auth must be app or none, got "${auth}"`);
  }
  const bodyText = lines.slice(1).join('\n').trim();
  const body = bodyText === '' ? null : parseJson(bodyText, `${fence.id}: request body`);
  return { id: fence.id, method, path: requestPath, auth, params, body };
}

function buildResponse(fence) {
  if (fence.language !== 'json') {
    throw new Error(`${fence.id}: response fence must be "json", got "${fence.language}"`);
  }
  const statusText = fence.pairs.status ?? '';
  if (!STATUS_PATTERN.test(statusText)) {
    throw new Error(`${fence.id}: response fence needs status=<3-digit code>, got "${statusText}"`);
  }
  const bodyText = fence.content.trim();
  if (bodyText === '') {
    throw new Error(`${fence.id}: expected body is empty (write {} for an empty object)`);
  }
  const expectedBody = parseJson(bodyText, `${fence.id}: expected body`);
  return { expectedStatus: Number.parseInt(statusText, 10), expectedBody };
}

/** Path params the request must bind (everything but {app_id}); the query is never scanned. */
function pathParamNames(requestPath) {
  const pathname = requestPath.split('?')[0];
  const names = [];
  for (const found of pathname.matchAll(PATH_PARAM_PATTERN)) {
    if (found[1] !== 'app_id') {
      names.push(found[1]);
    }
  }
  return names;
}

/**
 * Reads the docs-replay example pairs out of the guide, in document order. Throws on an orphan
 * request or response, a duplicate id, a path param bound by neither an info-string pair nor an
 * EARLIER example's capture, and a body that is not JSON.
 */
export function extractExamples(markdown) {
  const fences = replayFences(markdown);
  const examples = [];
  const seenIds = new Set();
  const captured = new Set();
  for (let index = 0; index < fences.length; index += 2) {
    const requestFence = fences[index];
    const responseFence = fences[index + 1];
    if (!ID_PATTERN.test(requestFence.id)) {
      throw new Error(`bad example id "${requestFence.id}" (want [a-z0-9_]+)`);
    }
    if (requestFence.language !== 'http') {
      throw new Error(`${requestFence.id}: response fence without a request`);
    }
    if (!responseFence || responseFence.language !== 'json') {
      throw new Error(`${requestFence.id}: request fence without a response fence (orphan)`);
    }
    if (responseFence.id !== requestFence.id) {
      throw new Error(
        `${requestFence.id}: request is followed by a response for "${responseFence.id}" (orphan)`,
      );
    }
    if (seenIds.has(requestFence.id)) {
      throw new Error(`duplicate example id "${requestFence.id}"`);
    }
    seenIds.add(requestFence.id);
    const request = buildRequest(requestFence);
    const response = buildResponse(responseFence);
    const pathNames = pathParamNames(request.path);
    for (const name of pathNames) {
      if (!Object.hasOwn(request.params, name) && !captured.has(name)) {
        throw new Error(
          `${request.id}: path param {${name}} is bound by neither an info-string pair nor an earlier capture`,
        );
      }
    }
    for (const name of Object.keys(request.params)) {
      if (!pathNames.includes(name)) {
        throw new Error(
          `${request.id}: info-string key "${name}" does not name a {${name}} path param (typo?)`,
        );
      }
    }
    examples.push({
      ...request,
      expectedStatus: response.expectedStatus,
      expectedBody: response.expectedBody,
    });
    for (const name of captureNamesIn(response.expectedBody)) {
      rejectReservedName(name, `${request.id}: capture name`);
      captured.add(name);
    }
  }
  return examples;
}

function rfc3339(milliseconds) {
  return new Date(milliseconds).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function captureValue(captures, name) {
  if (!Object.hasOwn(captures, name)) {
    throw new Error(`capture "${name}" is not captured by an earlier example`);
  }
  return captures[name];
}

function substituteString(text, { appId, now, captures, allowIn }) {
  const withApp = text.replaceAll('{app_id}', appId);
  const capture = CAPTURE_TOKEN_PATTERN.exec(withApp);
  if (capture) {
    return captureValue(captures, capture[1]);
  }
  const inToken = IN_TOKEN_PATTERN.exec(withApp);
  if (inToken) {
    if (!allowIn) {
      throw new Error(`"${withApp}" is only valid in a request body`);
    }
    const hours = Number.parseInt(inToken[1], 10);
    if (hours <= 0) {
      throw new Error(`"${withApp}": N must be a positive integer`);
    }
    return rfc3339(now + hours * MS_PER_HOUR);
  }
  if (withApp.includes('{{')) {
    throw new Error(
      `"${withApp}": a {{...}} token must be the whole string value and a known token (in:<N>h, capture:<name>)`,
    );
  }
  return withApp;
}

/**
 * Resolves one example's path and body. `now` is epoch milliseconds. Path `{name}` segments bind
 * from the info-string pair first, then from the capture store; a body string exactly equal to
 * `"{{capture:x}}"` keeps the captured value's type, and `"{{in:<N>h}}"` becomes now + N hours.
 */
export function substitute(request, { appId, now, captures }) {
  const queryAt = request.path.indexOf('?');
  const rawPath = queryAt === -1 ? request.path : request.path.slice(0, queryAt);
  const query = queryAt === -1 ? '' : request.path.slice(queryAt);
  const pathname =
    rawPath.replaceAll('{app_id}', appId).replace(PATH_PARAM_PATTERN, (_match, name) => {
      if (Object.hasOwn(request.params, name)) {
        return encodeURIComponent(request.params[name]);
      }
      return encodeURIComponent(String(captureValue(captures, name)));
    }) + query;
  const body =
    request.body === null || request.body === undefined
      ? undefined
      : mapStrings(request.body, (text) =>
          substituteString(text, { appId, now, captures, allowIn: true }),
        );
  return { path: pathname, body };
}

/** Substitutes `{app_id}` and typed `"{{capture:x}}"` in an expected response body. */
export function substituteExpected(expectedBody, { appId, captures }) {
  if (expectedBody === undefined) {
    return undefined;
  }
  return mapStrings(expectedBody, (text) =>
    substituteString(text, { appId, now: 0, captures, allowIn: false }),
  );
}

function describe(value) {
  return JSON.stringify(redactValue(value)) ?? 'undefined';
}

function matchToken(token, actual, captures, jsonPath) {
  const capture = CAPTURE_SHAPE_PATTERN.exec(token);
  if (capture) {
    const [, name, nullable] = capture;
    if (actual === null && nullable) {
      return null;
    }
    const usable =
      (typeof actual === 'string' && actual !== '') ||
      typeof actual === 'number' ||
      typeof actual === 'boolean';
    if (!usable) {
      return { ok: false, path: jsonPath, expected: token, actual };
    }
    captures[name] = actual;
    return null;
  }
  const shape = SHAPE_TOKEN_PATTERN.exec(token);
  const [, kind, nullable] = shape;
  if (actual === null) {
    return nullable ? null : { ok: false, path: jsonPath, expected: token, actual };
  }
  let accepted = false;
  if (kind === 'string') {
    accepted = typeof actual === 'string';
  } else if (kind === 'int') {
    accepted = Number.isInteger(actual);
  } else if (kind === 'bool') {
    accepted = typeof actual === 'boolean';
  } else if (kind === 'timestamp') {
    accepted =
      typeof actual === 'string' &&
      RFC3339_PATTERN.test(actual) &&
      !Number.isNaN(Date.parse(actual));
  } else if (kind === 'hex32') {
    accepted = typeof actual === 'string' && HEX32_PATTERN.test(actual);
  } else if (kind === 'cursor') {
    accepted = typeof actual === 'string' && actual !== '';
  } else if (kind === 'any') {
    accepted = true;
  }
  return accepted ? null : { ok: false, path: jsonPath, expected: token, actual };
}

function matchNode(expected, actual, captures, jsonPath, key) {
  if (typeof expected === 'string') {
    if (SHAPE_TOKEN_PATTERN.test(expected) || CAPTURE_SHAPE_PATTERN.test(expected)) {
      return matchToken(expected, actual, captures, jsonPath);
    }
    if (key === 'error' && expected.endsWith('…')) {
      const prefix = expected.slice(0, -1);
      const hit = typeof actual === 'string' && actual.startsWith(prefix);
      return hit ? null : { ok: false, path: jsonPath, expected, actual };
    }
    return actual === expected ? null : { ok: false, path: jsonPath, expected, actual };
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) {
      return { ok: false, path: jsonPath, expected, actual };
    }
    if (actual.length !== expected.length) {
      return {
        ok: false,
        path: `${jsonPath}.length`,
        expected: expected.length,
        actual: actual.length,
      };
    }
    for (let index = 0; index < expected.length; index += 1) {
      const problem = matchNode(expected[index], actual[index], captures, `${jsonPath}[${index}]`);
      if (problem) {
        return problem;
      }
    }
    return null;
  }
  if (expected !== null && typeof expected === 'object') {
    if (actual === null || typeof actual !== 'object' || Array.isArray(actual)) {
      return { ok: false, path: jsonPath, expected, actual };
    }
    for (const name of Object.keys(expected)) {
      if (!Object.hasOwn(actual, name)) {
        return {
          ok: false,
          path: `${jsonPath}.${name}`,
          expected: expected[name],
          actual: undefined,
        };
      }
    }
    for (const name of Object.keys(actual)) {
      if (!Object.hasOwn(expected, name)) {
        return {
          ok: false,
          path: `${jsonPath}.${name}`,
          expected: undefined,
          actual: actual[name],
        };
      }
    }
    for (const name of Object.keys(expected)) {
      const problem = matchNode(
        expected[name],
        actual[name],
        captures,
        `${jsonPath}.${name}`,
        name,
      );
      if (problem) {
        return problem;
      }
    }
    return null;
  }
  return actual === expected ? null : { ok: false, path: jsonPath, expected, actual };
}

/**
 * Compares an actual response body to the documented one: exact key set, element-wise arrays of
 * equal length, equal scalars, and shape tokens (`<string>`, `<int>`, `<bool>`, `<timestamp>`,
 * `<hex32>`, `<cursor>`, `<any>`, `<capture:name>`, each optionally `|null`). `<capture:name>`
 * stores the actual value into `captures` (when given). Returns `{ok: true}` or
 * `{ok: false, path, expected, actual}`.
 */
export function matchShape(expected, actual, captures = {}) {
  const problem = matchNode(expected, actual, captures, '$');
  return problem ?? { ok: true };
}

function defaultSleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function randomAppId() {
  let suffix = '';
  for (const byte of crypto.randomBytes(APP_ID_SUFFIX_LENGTH)) {
    suffix += APP_ID_ALPHABET[byte % APP_ID_ALPHABET.length];
  }
  return `${APP_ID_PREFIX}${suffix}`;
}

function mismatchMessage({ id, status, problem }) {
  const secretLeaf = SECRET_KEY_PATTERN.test(problem.path.split('.').at(-1));
  return (
    `${id}: mismatch at ${problem.path}: expected ${describeLeaf(problem.expected, secretLeaf)}, ` +
    `got ${describeLeaf(problem.actual, secretLeaf)} (HTTP ${status})`
  );
}

/** `describe`, but a value under a secret-named key is masked whole. */
function describeLeaf(value, secretLeaf) {
  if (secretLeaf && value !== undefined && value !== null) {
    return describe(REDACTED);
  }
  return describe(value);
}

function logVerdict({ log, passed, deprovisionOk }) {
  log(`docs-replay: FAILED (${passed} example(s), deprovision ${deprovisionOk ? 'ok' : 'failed'})`);
}

class ReplayRun {
  constructor({ deliveryUrl, fetchImpl, log }) {
    this.deliveryUrl = deliveryUrl;
    this.fetchImpl = fetchImpl;
    this.log = log;
  }

  /** One request through the injected fetch; `payload` is null for a non-JSON body. */
  async call(method, pathname, { token, body } = {}) {
    const headers = {};
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    const response = await this.fetchImpl(`${this.deliveryUrl}${pathname}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    let text = '';
    let bodyReadError = null;
    try {
      text = await response.text();
    } catch (error) {
      bodyReadError = `body read failed: ${errorText(error)}`;
    }
    let payload = null;
    let parseError = null;
    try {
      payload = JSON.parse(text);
    } catch (error) {
      parseError = `JSON parse failed: ${errorText(error)}`;
    }
    return {
      status: response.status,
      payload,
      text,
      bodyProblem: bodyReadError ?? parseError,
      bodyReadFailed: bodyReadError !== null,
    };
  }

  /** One readiness probe: `{ready, outcome}`, where outcome names a failed probe's cause. */
  async probeReady() {
    try {
      const status = (await this.call('GET', '/readyz')).status;
      return status === 200
        ? { ready: true, outcome: null }
        : { ready: false, outcome: `HTTP ${status}` };
    } catch (error) {
      return { ready: false, outcome: redactText(errorText(error)) };
    }
  }

  async waitReady({ timeoutMs, sleep }) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const { ready, outcome } = await this.probeReady();
      if (ready) {
        return null;
      }
      if (Date.now() >= deadline) {
        return (
          `readyz: delivery-api not ready at ${this.deliveryUrl} within ${timeoutMs} ms ` +
          `(last: ${outcome}); run make local-up first`
        );
      }
      await sleep(Math.min(READY_INTERVAL_MS, Math.max(1, deadline - Date.now())));
    }
  }

  /** Runs one example; returns a failure string or null. Updates `captures` on a match. */
  async runExample(example, { appId, key, now, captures }) {
    let resolved;
    let expectedBody;
    try {
      resolved = substitute(example, { appId, now: now(), captures });
      expectedBody = substituteExpected(example.expectedBody, { appId, captures });
    } catch (error) {
      return `${example.id}: ${error.message}`;
    }
    const started = Date.now();
    let result;
    try {
      result = await this.call(example.method, resolved.path, {
        token: example.auth === 'app' ? key : undefined,
        body: resolved.body,
      });
    } catch (error) {
      return `${example.id}: ${example.method} ${resolved.path} request failed: ${error.message}`;
    }
    this.log(
      `${new Date().toISOString()} ${example.id} ${example.method} ${resolved.path} ` +
        `${result.status} ${Date.now() - started} ms`,
    );
    if (result.status !== example.expectedStatus) {
      return (
        `${example.id}: expected HTTP ${example.expectedStatus}, got HTTP ${result.status}: ` +
        redactText(result.text).slice(0, BODY_EXCERPT_LENGTH) +
        (result.bodyReadFailed ? ` (${redactText(result.bodyProblem)})` : '')
      );
    }
    if (expectedBody === undefined) {
      return null;
    }
    if (result.payload === null && result.text.trim() !== 'null') {
      return (
        `${example.id}: mismatch: response body is not JSON (HTTP ${result.status}, ` +
        `${redactText(result.bodyProblem ?? 'no parse error recorded')}): ` +
        redactText(result.text).slice(0, BODY_EXCERPT_LENGTH)
      );
    }
    const stored = Object.create(null);
    const verdict = matchShape(expectedBody, result.payload, stored);
    if (!verdict.ok) {
      return mismatchMessage({ id: example.id, status: result.status, problem: verdict });
    }
    Object.assign(captures, stored);
    return null;
  }

  /** Operator deprovision of the run's app; returns an error line or null. */
  async deprovision(appId) {
    try {
      const result = await this.call('POST', `/v1/admin/apps/${appId}/deprovision`, {
        body: { app_id: appId },
      });
      if (result.status !== 200) {
        return `docs-replay: deprovision failed: app ${appId}: ${errorSummary(result)}`;
      }
      this.log(`docs-replay: deprovision ${appId}: 200`);
      return null;
    } catch (error) {
      return `docs-replay: deprovision failed: app ${appId}: ${error.message}`;
    }
  }
}

/**
 * Fail-closed loopback check: `{ok: true}` only when the URL parses and its hostname is exactly
 * 127.0.0.1, localhost or ::1; otherwise `{ok: false, host}` (host is "(unparseable)" for a bad URL).
 */
export function loopbackTarget(url) {
  let hostname;
  try {
    hostname = new URL(url).hostname;
  } catch {
    return { ok: false, host: '(unparseable)' };
  }
  const bare = hostname.replace(/^\[|\]$/g, '');
  return LOOPBACK_HOSTS.has(bare) ? { ok: true, host: bare } : { ok: false, host: bare };
}

/**
 * Replays the guide's examples. Returns the exit code: 0 all passed and cleaned up, 1 a failure,
 * 2 a missing `deliveryUrl` or a non-loopback or unparseable one (no request sent).
 */
export async function runReplay({
  deliveryUrl: rawDeliveryUrl,
  guidePath = DEFAULT_GUIDE_PATH,
  fetchImpl = globalThis.fetch,
  mint = mintAppKey,
  now = Date.now,
  log = console.log,
  sleep = defaultSleep,
  readyTimeoutMs = DEFAULT_READY_TIMEOUT_MS,
} = {}) {
  if (!rawDeliveryUrl) {
    log('docs-replay: NOTIFS_DELIVERY_URL is not set; run it through make docs-replay');
    return 2;
  }
  const target = loopbackTarget(rawDeliveryUrl);
  if (!target.ok) {
    log(
      `docs-replay: refusing non-loopback target ${target.host}; it mints and deprovisions an app`,
    );
    return 2;
  }
  const deliveryUrl = rawDeliveryUrl.replace(/\/+$/, '');

  let examples;
  try {
    examples = extractExamples(fs.readFileSync(guidePath, 'utf8'));
  } catch (error) {
    log(`docs-replay: cannot extract examples from ${guidePath}: ${error.message}`);
    logVerdict({ log, passed: 0, deprovisionOk: true });
    return 1;
  }
  if (examples.length === 0) {
    log(`docs-replay: no examples found in ${guidePath}`);
    logVerdict({ log, passed: 0, deprovisionOk: true });
    return 1;
  }

  const appId = randomAppId();
  log(`docs-replay: app ${appId}`);
  const run = new ReplayRun({ deliveryUrl, fetchImpl, log });

  let key;
  try {
    key = await mint({ deliveryUrl, appId });
  } catch (error) {
    log(`docs-replay: mint app key failed: ${error.message}`);
    logVerdict({ log, passed: 0, deprovisionOk: true });
    return 1;
  }

  let failure = null;
  let passed = 0;
  const captures = Object.create(null);
  try {
    failure = await run.waitReady({ timeoutMs: readyTimeoutMs, sleep });
    for (const example of failure ? [] : examples) {
      failure = await run.runExample(example, { appId, key, now, captures });
      if (failure) {
        break;
      }
      passed += 1;
    }
  } catch (error) {
    failure = `unexpected: ${error.message}`;
  }
  const deprovisionFailure = await run.deprovision(appId);

  if (failure) {
    log(`docs-replay: ${failure}`);
  }
  if (deprovisionFailure) {
    log(deprovisionFailure);
  }
  if (failure || deprovisionFailure) {
    logVerdict({ log, passed, deprovisionOk: !deprovisionFailure });
    return 1;
  }
  log(`docs-replay: ${passed} examples passed`);
  return 0;
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  process.exitCode = await runReplay({ deliveryUrl: process.env.NOTIFS_DELIVERY_URL });
}
