// Docs check for the website probe admin contract: the documented routes and
// field names must still exist in the delivery-api source, and the gating
// runbook must keep its shape and stay free of real identifiers.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { jsonTagsOf, realIdentifiersIn } from './docs-helpers.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const readRepoFile = (relativePath) => readFileSync(join(repoRoot, relativePath), 'utf8');

const serverSource = readRepoFile('delivery-api/internal/httpapi/server.go');
const heartbeatsSource = readRepoFile('delivery-api/internal/httpapi/heartbeats.go');
const architectureDoc = readRepoFile('ARCHITECTURE.md');
const guideDoc = readRepoFile('docs/app-integration-guide.md');

const WATCHDOG_LIST_FIELDS = ['targets', 'label', 'display_label'];

const PROBE_JSON_TAGS = [
  'url',
  'expected_statuses',
  'body_match',
  'timeout_seconds',
  'interval_seconds',
  'access_token',
  'client_id',
  'client_secret',
  'consecutive_failures',
  'failure_threshold',
  'has_access_token',
  'external',
  'last_result',
  'down_reason',
];

const VPS_CAVEAT =
  'Probe checks run from the VPS, so they cannot see a VPS or Cloudflare Tunnel outage; mark a probe check "Also probe from outside" to have the watchdog probe it too (up to 12; Access credentials only for hosts registered under Access hosts).';

const GATING_HEADING = '#### Gating a health endpoint for probes';

// Route patterns ("POST /v1/admin/heartbeats/{id}/pause" -> the path part) of the
// admin heartbeat HandleFunc registrations.
export function adminHeartbeatRoutesOf(goSource) {
  return new Set(
    [...goSource.matchAll(/HandleFunc\("[A-Z]+ (\/v1\/admin\/heartbeats[^"]*)"/g)].map(
      (match) => match[1],
    ),
  );
}

// Every /v1/admin/heartbeats path a doc mentions.
export function documentedAdminRoutes(docText) {
  return new Set(
    [...docText.matchAll(/\/v1\/admin\/heartbeats(?:\/\{id\})?(?:\/(?:pause|resume))?/g)].map(
      (match) => match[0],
    ),
  );
}

// Field names inside the doc's inline `{...}` body/view shapes that mention "url"
// (the probe shapes), returned when they are not a json tag in the source.
export function unknownDocumentedFields(docText, knownTags) {
  const unknown = new Set();
  for (const [, span] of docText.matchAll(/`([^`]+)`/g)) {
    if (!span.startsWith('{') || !span.includes('"url"')) continue;
    for (const [, field] of span.matchAll(/"([a-z_]+)"/g)) {
      if (!knownTags.has(field)) unknown.add(field);
    }
  }
  return [...unknown];
}

// The text from a heading to the next heading of the same or higher level.
export function sectionOf(docText, heading) {
  const start = docText.indexOf(`${heading}\n`);
  if (start === -1) return null;
  const level = heading.match(/^#+/)[0].length;
  const rest = docText.slice(start + heading.length + 1);
  const nextHeading = rest.match(new RegExp(`^#{1,${level}} `, 'm'));
  return nextHeading ? rest.slice(0, nextHeading.index) : rest;
}

test('every documented /v1/admin/heartbeats route exists in server.go', () => {
  const sourceRoutes = adminHeartbeatRoutesOf(serverSource);
  assert.ok(sourceRoutes.size >= 4, 'expected the admin heartbeat routes in server.go');
  for (const [name, doc] of [
    ['ARCHITECTURE.md', architectureDoc],
    ['docs/app-integration-guide.md', guideDoc],
  ]) {
    const documented = documentedAdminRoutes(doc);
    assert.ok(documented.size > 0, `${name} documents no admin heartbeat route`);
    for (const route of documented) {
      assert.ok(
        sourceRoutes.has(route),
        `${name} mentions ${route}, which server.go does not register`,
      );
    }
  }
});

// Route paths of the admin access-hosts HandleFunc registrations.
export function accessHostRoutesOf(goSource) {
  return new Set(
    [...goSource.matchAll(/HandleFunc\("[A-Z]+ (\/v1\/admin\/access-hosts[^"]*)"/g)].map(
      (match) => match[1],
    ),
  );
}

// Every /v1/admin/access-hosts path a doc mentions (collection and {host} forms).
export function documentedAccessHostRoutes(docText) {
  return new Set(
    [...docText.matchAll(/\/v1\/admin\/access-hosts(?:\/\{[a-z_]+\})?/g)].map((match) => match[0]),
  );
}

test('every documented /v1/admin/access-hosts route exists in server.go', () => {
  const sourceRoutes = accessHostRoutesOf(serverSource);
  assert.ok(sourceRoutes.has('/v1/admin/access-hosts'));
  assert.ok(sourceRoutes.has('/v1/admin/access-hosts/{host}'));
  for (const [name, doc] of [
    ['ARCHITECTURE.md', architectureDoc],
    ['docs/app-integration-guide.md', guideDoc],
  ]) {
    const documented = documentedAccessHostRoutes(doc);
    assert.ok(documented.has('/v1/admin/access-hosts'), `${name} misses the collection route`);
    assert.ok(documented.has('/v1/admin/access-hosts/{host}'), `${name} misses the {host} route`);
    for (const route of documented) {
      assert.ok(
        sourceRoutes.has(route),
        `${name} mentions ${route}, which server.go does not register`,
      );
    }
  }
  // Negative: a made-up route form is extracted from a doc and is not registered.
  const madeUp = documentedAccessHostRoutes('see /v1/admin/access-hosts/{id}');
  assert.ok(madeUp.has('/v1/admin/access-hosts/{id}'));
  assert.ok(!sourceRoutes.has('/v1/admin/access-hosts/{id}'));
});

test('the guide documents the admin-only access_host_allowlisted view field', () => {
  assert.ok(guideDoc.includes('access_host_allowlisted'));
  assert.ok(!'no such field here'.includes('access_host_allowlisted'));
});

test('documented probe field names exist as json tags in heartbeats.go', () => {
  const knownTags = jsonTagsOf(heartbeatsSource);
  for (const tag of PROBE_JSON_TAGS) {
    assert.ok(knownTags.has(tag), `heartbeats.go no longer has json tag ${tag}`);
  }
  // The doc's `GET /v1/watchdog/targets` body shape mentions "url" too; its own envelope fields are
  // served by httpapi/watchdog_targets.go, not by heartbeats.go.
  const documentedTags = new Set([...knownTags, ...WATCHDOG_LIST_FIELDS]);
  assert.deepEqual(unknownDocumentedFields(architectureDoc, documentedTags), [], 'ARCHITECTURE.md');
  assert.deepEqual(
    unknownDocumentedFields(guideDoc, documentedTags),
    [],
    'app-integration-guide.md',
  );
});

test('every probe json tag appears in the integration guide', () => {
  for (const tag of PROBE_JSON_TAGS) {
    assert.ok(
      guideDoc.includes(`"${tag}"`) || guideDoc.includes(`\`${tag}\``),
      `guide misses ${tag}`,
    );
  }
});

const APP_SECTION_HEADING = '### App-facing endpoints (Access token plus delivery key)';
const LABEL_REFUSAL = 'label can only be set by the operator';

// Whether the heading's section of docText contains the refusal message.
export function sectionHasRefusal(docText, heading, message) {
  const section = sectionOf(docText, heading);
  return section !== null && section.includes(message);
}

test('label is a json tag in heartbeats.go', () => {
  assert.ok(
    jsonTagsOf(heartbeatsSource).has('label'),
    'heartbeats.go no longer has json tag label',
  );
});

function validateGoDeclaresLabelRefusal() {
  return readRepoFile('delivery-api/internal/heartbeat/validate.go').includes(
    `MessageLabelOnAppRoute = "${LABEL_REFUSAL}"`,
  );
}

test('the guide states the app-route label refusal inside the app-facing section', () => {
  assert.ok(
    sectionHasRefusal(guideDoc, APP_SECTION_HEADING, LABEL_REFUSAL),
    `the app-facing section of the guide must state "${LABEL_REFUSAL}"`,
  );
  assert.ok(validateGoDeclaresLabelRefusal(), 'the refusal message drifted from validate.go');
});

test('negative self-test: the refusal pin fails when the text moves or drifts', () => {
  const inApp = `${APP_SECTION_HEADING}\nsays ${LABEL_REFUSAL}\n### Operator endpoints\nother\n`;
  assert.ok(sectionHasRefusal(inApp, APP_SECTION_HEADING, LABEL_REFUSAL));
  const moved = `${APP_SECTION_HEADING}\nnothing\n### Operator endpoints\nsays ${LABEL_REFUSAL}\n`;
  assert.ok(!sectionHasRefusal(moved, APP_SECTION_HEADING, LABEL_REFUSAL));
  assert.ok(!sectionHasRefusal(inApp, APP_SECTION_HEADING, 'label is refused'));
  assert.ok(!sectionHasRefusal('# none\n', APP_SECTION_HEADING, LABEL_REFUSAL));
});

test('ARCHITECTURE.md carries the VPS-outage caveat', () => {
  assert.ok(architectureDoc.includes(VPS_CAVEAT));
});

test('the gating runbook keeps its shape and has no real identifiers', () => {
  const section = sectionOf(architectureDoc, GATING_HEADING);
  assert.ok(section, `ARCHITECTURE.md misses the heading "${GATING_HEADING}"`);
  for (const label of ['**Pi apps.**', '**VPS apps.**', '**Workers/Pages.**']) {
    assert.ok(section.includes(label), `runbook misses ${label}`);
  }
  assert.ok(section.includes('developers.cloudflare.com'), 'runbook has no Cloudflare docs link');
  assert.deepEqual(realIdentifiersIn(section), []);
});

test('negative self-test: the matchers fail on bad input', () => {
  const knownTags = jsonTagsOf(heartbeatsSource);
  assert.deepEqual(
    unknownDocumentedFields('`{"url","bogus_field"}`', knownTags),
    ['bogus_field'],
    'a bogus documented field must be reported',
  );
  assert.ok(!adminHeartbeatRoutesOf(serverSource).has('/v1/admin/heartbeats/{id}/bogus'));
  assert.ok(documentedAdminRoutes('see /v1/admin/heartbeats/{id}/pause').size === 1);
  assert.equal(sectionOf('# nothing here\n', GATING_HEADING), null);
  const fixtureHex = `token id ${'a1'.repeat(16)}`;
  assert.equal(realIdentifiersIn(fixtureHex).length, 1);
  assert.equal(realIdentifiersIn('https://acme.cloudflareaccess.com/x').length, 1);
  assert.deepEqual(realIdentifiersIn('use <team-domain> and <probe-token>'), []);
});
