// Pins the web's unknown-app literal to delivery-api's. The admin envelope has
// no machine code, so the web matches the 400 message text; a change on either
// side must fail here.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const readRepoFile = (relativePath) => readFileSync(join(repoRoot, relativePath), 'utf8');

const goSource = readRepoFile('delivery-api/internal/httpapi/heartbeats.go');
const webSource = readRepoFile('web/src/heartbeatErrors.ts');

test('the web unknown-app message equals the Go errMsgUnknownApp literal', () => {
  const goMatch = /errMsgUnknownApp\s*=\s*"([^"]+)"/.exec(goSource);
  const webMatch = /HEARTBEAT_UNKNOWN_APP_MESSAGE\s*=\s*'([^']+)'/.exec(webSource);
  assert.ok(goMatch, 'errMsgUnknownApp not found in heartbeats.go');
  assert.ok(webMatch, 'HEARTBEAT_UNKNOWN_APP_MESSAGE not found in heartbeatErrors.ts');
  assert.equal(webMatch[1], goMatch[1]);
});
