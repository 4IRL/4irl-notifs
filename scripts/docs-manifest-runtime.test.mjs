// Keeps the docs honest about the manifest runtime destination form (master Step 4): the guide's
// manifest section and ARCHITECTURE.md must keep naming the form, the prune rule and the warning codes.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const readRepoFile = (relativePath) => readFileSync(join(repoRoot, relativePath), 'utf8');

const MANIFEST_HEADING = '## Onboarding with a manifest (recommended)';
const GUIDE_NEEDLES = [
  '"registered": "runtime"',
  'Prune rule',
  'Kind rule',
  '`{env:}` feeds are business-only',
  'health_secret_operator_only',
  'An app key can never write a health destination',
  'Deploy order',
  'apply did not converge',
  'kind-mismatch',
  'reclassify',
  'unmanaged',
  'notifs-app',
  'manifest_declared',
  'manifest_form',
  'operator_disabled',
  'health_delete_operator_only',
];
const ARCHITECTURE_NEEDLES = [
  'manifest_declared',
  'manifest_form',
  '0022',
  'fail closed',
  'kind-mismatch',
  'reclassify',
  'before bumping',
];

// The text from the heading line to the next level-2 heading (null when the heading is absent).
function sectionOf(text, heading) {
  const start = text.indexOf('\n' + heading + '\n');
  if (start === -1) return null;
  const next = text.indexOf('\n## ', start + heading.length + 2);
  return next === -1 ? text.slice(start) : text.slice(start, next);
}

function missingNeedles(text, needles) {
  return needles.filter((needle) => !text.includes(needle));
}

const guideSection = () =>
  sectionOf(readRepoFile('docs/app-integration-guide.md'), MANIFEST_HEADING);

test('the guide manifest section documents the runtime form, prune and kind rules, warning codes', () => {
  const section = guideSection();
  assert.notEqual(section, null, 'guide manifest section is missing');
  assert.deepEqual(missingNeedles(section, GUIDE_NEEDLES), []);
});

test('ARCHITECTURE.md documents the prune rule, kind-mismatch and deploy order', () => {
  assert.deepEqual(missingNeedles(readRepoFile('ARCHITECTURE.md'), ARCHITECTURE_NEEDLES), []);
});

test('apps/README.md shows the runtime entry', () => {
  assert.deepEqual(missingNeedles(readRepoFile('apps/README.md'), ['"registered": "runtime"']), []);
});

test('negative self-test: a removed needle is reported', () => {
  assert.deepEqual(missingNeedles('has kind only', ['kind', 'manifest_declared']), [
    'manifest_declared',
  ]);
});

test('the real guide section without its Prune rule line fails the needle check', () => {
  const section = guideSection();
  assert.notEqual(section, null, 'guide manifest section is missing');
  const stripped = section
    .split('\n')
    .filter((line) => !line.includes('Prune rule'))
    .join('\n');
  assert.ok(missingNeedles(stripped, GUIDE_NEEDLES).includes('Prune rule'));
});
