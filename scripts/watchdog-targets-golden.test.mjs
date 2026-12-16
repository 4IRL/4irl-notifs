// The Go writer's golden targets payload and the Worker's copy of it must stay byte-identical,
// so a format change on either side fails here instead of silently desyncing.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const GO_GOLDEN = 'delivery-api/internal/httpapi/testdata/watchdog-targets.golden.json';
const WORKER_GOLDEN = 'watchdog/test/fixtures/watchdog-targets.golden.json';

const readRepoFile = (relativePath) => readFileSync(join(repoRoot, relativePath));

test('the Worker golden targets file is byte-identical to the Go golden file', () => {
  const goBytes = readRepoFile(GO_GOLDEN);
  const workerBytes = readRepoFile(WORKER_GOLDEN);
  assert.ok(
    goBytes.equals(workerBytes),
    `${WORKER_GOLDEN} differs from ${GO_GOLDEN}; re-copy it byte for byte (keep the trailing newline)`,
  );
});

test('the golden source holds one true and one false send_access_token', () => {
  const document = JSON.parse(readRepoFile(GO_GOLDEN).toString('utf8'));
  const flags = document.targets.map((target) => target.send_access_token);
  assert.equal(flags.filter((flag) => flag === true).length, 1);
  assert.equal(flags.filter((flag) => flag === false).length, 1);
});
