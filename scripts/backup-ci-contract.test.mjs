// Structural contract test for the CI wiring of the ops/backup suites: lint.yml installs the pinned shellcheck and
// then runs `make backup-lint`, the `BackupTests` job in test.yml runs `make backup-test`, and test-integration.yml
// installs the pinned restic before `make backup-test-live` with REQUIRE_DOCKER=1 (so CI fails instead of skipping).
// No YAML parser: the comment-stripped text is split into steps at the indent-6 `- ` markers. Every assertion has a
// positive control: a minimal mutation of a fixture STRING (never the real file) must make the same assertion
// throw.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readRepo = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

const LINT = readRepo('.github/workflows/lint.yml');
const TEST = readRepo('.github/workflows/test.yml');
const INTEGRATION = readRepo('.github/workflows/test-integration.yml');

const SHELLCHECK_INSTALL = 'bash ops/backup/fetch-pinned.sh shellcheck --dest .local/bin';
const RESTIC_INSTALL = 'bash ops/backup/fetch-pinned.sh restic --dest .local/bin';

function stripComments(text) {
  return text
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n');
}

/** Steps of the whole workflow in file order: the lines of each `      - ` item up to the next one. */
function stepsOf(text) {
  const steps = [];
  for (const line of stripComments(text).split('\n')) {
    if (/^ {6}- /.test(line)) steps.push([line]);
    else if (steps.length > 0 && /^ {8}/.test(line)) steps[steps.length - 1].push(line);
  }
  return steps.map((lines) => lines.join('\n'));
}

const runLine = (step) => /^ {8}run: (.+)$/m.exec(step)?.[1].trim();

function indexOfRun(steps, command) {
  const index = steps.findIndex((step) => runLine(step) === command);
  assert.ok(index !== -1, `a step runs exactly: ${command}`);
  return index;
}

function assertLintWiring(text) {
  const steps = stepsOf(text);
  const install = indexOfRun(steps, SHELLCHECK_INSTALL);
  const lint = indexOfRun(steps, 'make backup-lint');
  assert.ok(install < lint, 'the pinned shellcheck is installed before make backup-lint');
  assert.ok(
    !stripComments(text).includes('apt-get install'),
    'shellcheck never comes from apt (it must be the sha256-pinned release)',
  );
}

/** One job's slice of the comment-stripped workflow: its `  Name:` line up to the next indent-2 key. */
function jobText(text, jobName) {
  const lines = stripComments(text).split('\n');
  const start = lines.findIndex((line) => line === `  ${jobName}:`);
  assert.ok(start !== -1, `job ${jobName} exists`);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^ {2}\S/.test(line));
  return [lines[start], ...(end === -1 ? rest : rest.slice(0, end))].join('\n');
}

/** Steps of one job in file order. */
function jobStepsOf(text, jobName) {
  return stepsOf(jobText(text, jobName));
}

/** The comment-stripped workflow with only `jobName`'s slice rewritten by `transform`. */
function mutateJobSlice(workflow, jobName, transform) {
  const stripped = stripComments(workflow);
  const slice = jobText(stripped, jobName);
  const mutated = transform(slice);
  assert.notEqual(mutated, slice, `mutation changed the ${jobName} slice`);
  return stripped.replace(slice, () => mutated);
}

const CHECKOUT_SHA = /^ {8}uses: actions\/checkout@[0-9a-f]{40}(?: |$)/m;

function assertBackupTestsJob(text) {
  const job = jobText(text, 'BackupTests');
  const steps = jobStepsOf(text, 'BackupTests');
  indexOfRun(steps, 'make backup-test');
  assert.ok(
    steps.some((step) => CHECKOUT_SHA.test(step)),
    'BackupTests checks out with a 40-hex pinned SHA',
  );
  assert.ok(!/^ {4}needs:/m.test(job), 'BackupTests has no needs: (it runs in parallel)');
  assert.ok(
    !jobText(text, 'Test').includes('make backup-test'),
    'the Test job no longer runs make backup-test',
  );
}

function assertIntegrationWiring(text) {
  const steps = stepsOf(text);
  const install = indexOfRun(steps, RESTIC_INSTALL);
  const live = indexOfRun(steps, 'make backup-test-live');
  assert.ok(install < live, 'the pinned restic is installed before make backup-test-live');
  assert.match(
    steps[live],
    /^ {8}env:\n(?: {10}\S.*\n)*? {10}REQUIRE_DOCKER: ["']?1["']?$/m,
    'the live round trip runs with REQUIRE_DOCKER=1 so CI fails instead of skipping',
  );
}

function mutate(text, from, to) {
  assert.ok(text.includes(from), `mutation target present: ${from}`);
  return text.replace(from, to);
}

function assertFails(assertion, ...args) {
  assert.throws(() => assertion(...args), undefined, 'the mutated fixture must fail the assertion');
}

describe('CI wiring of the ops/backup suites', () => {
  it('lint.yml installs the pinned shellcheck, then runs make backup-lint', () => {
    assertLintWiring(LINT);
  });

  it('control: lint wiring fails on violating fixtures', () => {
    assertFails(assertLintWiring, mutate(LINT, 'make backup-lint', 'make lint-backup'));
    assertFails(assertLintWiring, mutate(LINT, SHELLCHECK_INSTALL, 'echo skipped'));
    assertFails(
      assertLintWiring,
      mutate(LINT, SHELLCHECK_INSTALL, 'sudo apt-get install shellcheck'),
    );
    const swapped = LINT.replace('make backup-lint', 'TMP_SWAP')
      .replace(SHELLCHECK_INSTALL, 'make backup-lint')
      .replace('TMP_SWAP', SHELLCHECK_INSTALL);
    assertFails(assertLintWiring, swapped);
  });

  it('the BackupTests job in test.yml runs make backup-test and Test no longer does', () => {
    assertBackupTestsJob(TEST);
  });

  it('control: BackupTests job wiring fails on violating fixtures', () => {
    assertFails(assertBackupTestsJob, mutate(TEST, 'make backup-test', 'make backup-tests'));
    assertFails(
      assertBackupTestsJob,
      mutateJobSlice(TEST, 'BackupTests', (slice) =>
        slice.replace(/actions\/checkout@[0-9a-f]{40}/, 'actions/checkout@v6'),
      ),
    );
    assertFails(
      assertBackupTestsJob,
      mutateJobSlice(TEST, 'BackupTests', (slice) =>
        slice.replace('    runs-on:', '    needs: Test\n    runs-on:'),
      ),
    );
    assertFails(
      assertBackupTestsJob,
      mutateJobSlice(TEST, 'Test', (slice) => `${slice}\n      - run: make backup-test`),
    );
    const start = TEST.indexOf('  BackupTests:');
    assert.ok(start !== -1, 'BackupTests present in the fixture');
    assertFails(assertBackupTestsJob, TEST.slice(0, start));
  });

  it('test-integration.yml installs the pinned restic before make backup-test-live with REQUIRE_DOCKER=1', () => {
    assertIntegrationWiring(INTEGRATION);
  });

  it('control: integration wiring fails on violating fixtures', () => {
    assertFails(assertIntegrationWiring, mutate(INTEGRATION, RESTIC_INSTALL, 'echo skipped'));
    assertFails(
      assertIntegrationWiring,
      mutate(INTEGRATION, 'REQUIRE_DOCKER: "1"', 'REQUIRE_DOCKER: "0"'),
    );
    assertFails(
      assertIntegrationWiring,
      mutate(INTEGRATION, 'make backup-test-live', 'NBLIVE_SKIP=1 make backup-test-live'),
    );
    const swapped = INTEGRATION.replace('make backup-test-live', 'TMP_SWAP')
      .replace(RESTIC_INSTALL, 'make backup-test-live')
      .replace('TMP_SWAP', RESTIC_INSTALL);
    assertFails(assertIntegrationWiring, swapped);
  });
});
