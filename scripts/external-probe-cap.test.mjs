// The Go cap on externally probed checks and the Worker's report capacity are coupled only by
// numbers in two languages; this pins them together.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const readRepoFile = (relativePath) => readFileSync(join(repoRoot, relativePath), 'utf8');

test('Go MaxExternalProbes equals the Worker report cap minus its hardcoded targets', () => {
  const typesSource = readRepoFile('delivery-api/internal/heartbeat/types.go');
  const targetsSource = readRepoFile('watchdog/src/targets.ts');

  const goCap = /MaxExternalProbes\s*=\s*(\d+)/.exec(typesSource);
  assert.ok(goCap, 'types.go no longer defines MaxExternalProbes');
  const reportCap = /const MAX_REPORT_TARGETS\s*=\s*(\d+)/.exec(targetsSource);
  assert.ok(reportCap, 'targets.ts no longer defines MAX_REPORT_TARGETS');

  const listStart = targetsSource.indexOf('export const HARDCODED_TARGETS');
  assert.ok(listStart >= 0, 'targets.ts no longer defines HARDCODED_TARGETS');
  const listEnd = targetsSource.indexOf('\n];', listStart);
  assert.ok(listEnd > listStart, 'could not find the end of HARDCODED_TARGETS');
  const hardcodedCount = (targetsSource.slice(listStart, listEnd).match(/^ {4}id: '/gm) ?? [])
    .length;
  assert.ok(hardcodedCount > 0, 'found no hardcoded target ids');

  assert.equal(Number(goCap[1]), Number(reportCap[1]) - hardcodedCount);
});
