// Offline docs check for the reminders chapter of docs/app-integration-guide.md: every reminders route
// registered in server.go has at least one replayable example, every example parses, and no example
// carries a real-looking identifier. `make docs-replay` runs the examples against a live stack.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { extractExamples } from './docs-replay.mjs';
import { realIdentifiersIn, sectionOf } from './docs-helpers.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const readRepoFile = (relativePath) => readFileSync(join(repoRoot, relativePath), 'utf8');

const CHAPTER_HEADING = '## Reminders (time-based notifications the hub sends for you)';
const ROUTE_PATTERN =
  /HandleFunc\("(GET|POST|PUT|PATCH|DELETE) (\/v1\/(?:apps\/\{app_id\}|admin)\/reminders[^"]*)"/g;

function normalize(routePath) {
  return routePath.split('?')[0].replace(/\{[^}]*\}/g, '{}');
}

// "METHOD /normalized/path" for every reminders route registered in the server source.
export function registeredReminderRoutes(serverSource) {
  return new Set(
    [...serverSource.matchAll(ROUTE_PATTERN)].map((match) => `${match[1]} ${normalize(match[2])}`),
  );
}

// The registered routes that no example exercises.
export function routesWithoutExample(routes, examples) {
  const covered = new Set(
    examples.map((example) => `${example.method} ${normalize(example.path)}`),
  );
  return [...routes].filter((route) => !covered.has(route)).sort();
}

const serverSource = readRepoFile('delivery-api/internal/httpapi/server.go');
const guide = readRepoFile('docs/app-integration-guide.md');
const chapter = sectionOf(guide, CHAPTER_HEADING);

test('the guide has the reminders chapter', () => {
  assert.ok(chapter, `the guide misses the heading "${CHAPTER_HEADING}"`);
});

// extractExamples throws on an orphan fence, a duplicate id, an unbound path param or a body that is not JSON.
test('every reminders example in the chapter parses', () => {
  const examples = extractExamples(chapter);
  assert.ok(examples.length > 0, 'the chapter has no docs-replay examples');
});

test('the 14 reminders routes each have at least one example', () => {
  const routes = registeredReminderRoutes(serverSource);
  assert.equal(routes.size, 14, `expected 14 reminders routes in server.go, got ${routes.size}`);
  assert.deepEqual(routesWithoutExample(routes, extractExamples(chapter)), []);
});

test('docs-replay examples live only in the reminders chapter', () => {
  assert.equal(extractExamples(guide).length, extractExamples(chapter).length);
});

test('no example carries a 32-hex literal or an Access host', () => {
  assert.deepEqual(realIdentifiersIn(chapter), []);
});

test('negative self-test: the matchers fail on bad input', () => {
  const routes = registeredReminderRoutes(serverSource);
  routes.add('GET /v1/apps/{}/reminders/bogus');
  assert.deepEqual(routesWithoutExample(routes, extractExamples(chapter)), [
    'GET /v1/apps/{}/reminders/bogus',
  ]);
  assert.equal(sectionOf('# nothing here\n', CHAPTER_HEADING), null);
  assert.equal(registeredReminderRoutes('no routes here').size, 0);
});
