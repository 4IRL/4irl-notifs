// The heartbeat label cap lives in three places (Go constant, SQL CHECK bound, TypeScript constant)
// that nothing else couples; this pins them together.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const readRepoFile = (relativePath) => readFileSync(join(repoRoot, relativePath), 'utf8');

test('Go MaxCheckLabelChars, the 0021 migration bound and the web cap are equal', () => {
  const goCap = /MaxCheckLabelChars\s*=\s*(\d+)/.exec(
    readRepoFile('delivery-api/internal/heartbeat/types.go'),
  );
  assert.ok(goCap, 'types.go no longer defines MaxCheckLabelChars');
  const webCap = /export const HEARTBEAT_LABEL_MAX_CHARS\s*=\s*(\d+)/.exec(
    readRepoFile('web/src/validation.ts'),
  );
  assert.ok(webCap, 'validation.ts no longer defines HEARTBEAT_LABEL_MAX_CHARS');
  const sqlCap = /BETWEEN\s+1\s+AND\s+(\d+)/i.exec(
    readRepoFile('delivery-api/migrations/0021_heartbeat_check_label.sql'),
  );
  assert.ok(sqlCap, '0021 migration no longer has a BETWEEN 1 AND N bound');

  assert.equal(Number(goCap[1]), Number(webCap[1]));
  assert.equal(Number(goCap[1]), Number(sqlCap[1]));
});
