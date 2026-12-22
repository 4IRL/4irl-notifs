// Structural contract test for the split of the delivery-api integration run in test-integration.yml: the Integration
// job runs only the stack packages (make delivery-integration-test-stack-run) and IntegrationDB runs every other
// package against a throwaway Postgres (make delivery-integration-test-db), then checks the log for silent skips.
// Same text-parsing style as backup-ci-contract.test.mjs (no YAML parser: comment-stripped text split into steps at the
// indent-6 `- ` markers). Every assertion has a mutation control: a minimal change to a fixture STRING (never the
// real file) must make the same assertion throw.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readRepo = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

const WORKFLOW = readRepo('.github/workflows/test-integration.yml');
const COMPOSE = readRepo('docker-compose.yml');
const MAKEFILE = readRepo('Makefile');

const NODE_SETUP_SHA = /uses: actions\/setup-node@[0-9a-f]{40} # v\S+/;
const TEST_STEP = 'Run delivery-api database integration tests';
const SKIP_STEP = 'Check no silent skips';
const PG_LOGS_STEP = 'Show Postgres logs on failure';
const PG_REMOVE_STEP = 'Remove throwaway Postgres';
const ONBOARD_STEP = 'Run app onboarding integration test';
const HOLD_ON_STEP = 'Recreate delivery-api with the hold flag on';
const RESTORE_STEP = 'Restore delivery-api to the default';
const DB_LOG_PATH = '$RUNNER_TEMP/delivery-db-integration-shard-${{ matrix.shard }}.log';
const DB_LOG_ARG = `--log "${DB_LOG_PATH}"`;
const DB_MAKE_LINE = `make delivery-integration-test-db DELIVERY_DB_SHARD=\${{ matrix.shard }}/2 DELIVERY_DB_TEST_PARALLEL=4 2>&1 | tee "${DB_LOG_PATH}"`;
const HOLD_OFF_STEP = 'Recreate delivery-api with the hold flag off';
const AUDIT_STEP = 'Audit provisioning-api for missing internal credentials';
const CHECK_INTERVAL_VAR = 'DELIVERY_HEARTBEAT_CHECK_INTERVAL_SECONDS';

/**
 * Per-job constants for the job-parameterised assertions. Step 6 adds the `IntegrationHold` row and
 * changes `Integration`'s recreate count to 0.
 */
const JOB_CONTRACT = {
  Integration: {
    recreates: 2,
    flagLines: [
      [HOLD_ON_STEP, 'DELIVERY_HOLD_UNROUTED=1'],
      [HOLD_OFF_STEP, 'DELIVERY_HOLD_UNROUTED=0'],
    ],
    waitSteps: ['Wait for delivery-api to be healthy', HOLD_ON_STEP, HOLD_OFF_STEP],
    checkIntervalSteps: ['Start local stack', HOLD_ON_STEP, HOLD_OFF_STEP],
  },
};

function stripComments(text) {
  return text
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n');
}

/** The comment-stripped lines of one job (`  Name:` at indent 2 up to the next job). */
function jobText(text, jobName) {
  const lines = stripComments(text).split('\n');
  const start = lines.findIndex((line) => line === `  ${jobName}:`);
  assert.ok(start !== -1, `job ${jobName} exists`);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^ {2}\S/.test(line));
  return [lines[start], ...(end === -1 ? rest : rest.slice(0, end))].join('\n');
}

/** Steps of one job in file order: the lines of each `      - ` item up to the next one. */
function stepsOf(text, jobName) {
  const steps = [];
  for (const line of jobText(text, jobName).split('\n')) {
    if (/^ {6}- /.test(line)) steps.push([line]);
    else if (steps.length > 0 && /^ {8}/.test(line)) steps[steps.length - 1].push(line);
  }
  return steps.map((lines) => lines.join('\n'));
}

/**
 * The comment-stripped workflow with only `jobName`'s slice rewritten by `transform`, so a mutation of
 * one job can never be masked (or caused) by another job's text.
 */
function mutateJobSlice(workflow, jobName, transform) {
  const stripped = stripComments(workflow);
  const slice = jobText(stripped, jobName);
  const mutated = transform(slice);
  assert.notEqual(mutated, slice, `mutation changed the ${jobName} slice`);
  return stripped.replace(slice, () => mutated);
}

const nameOf = (step) => /^ {6}- name: (.+)$/m.exec(step)?.[1].trim();

function stepIndex(steps, name) {
  const index = steps.findIndex((step) => nameOf(step) === name);
  assert.ok(index !== -1, `a step is named: ${name}`);
  return index;
}

/** The value of a top-level (indent 8) step key, or undefined. */
const keyOf = (step, key) => new RegExp(`^ {8}${key}: (.+)$`, 'm').exec(step)?.[1].trim();

/** The body of a `run: |` block as trimmed lines, or the single `run:` line. */
function runLines(step) {
  const lines = step.split('\n');
  const start = lines.findIndex((line) => /^ {8}run:/.test(line));
  assert.ok(start !== -1, 'the step has a run key');
  const inline = /^ {8}run: (.+)$/.exec(lines[start])?.[1].trim();
  if (inline && inline !== '|' && inline !== '>-') return [inline];
  const body = [];
  for (const line of lines.slice(start + 1)) {
    if (/^ {10}/.test(line)) body.push(line.trim());
    else break;
  }
  return body;
}

function composePostgresImage(text) {
  const match = /^ {2}delivery-postgres:\n(?:(?: {4}.*)?\n)*? {4}image: (\S+)$/m.exec(text);
  assert.ok(match, 'docker-compose.yml has delivery-postgres with an image');
  return match[1];
}

function stackPackages(makefile) {
  const match = /^DELIVERY_STACK_INTEGRATION_PKGS := (.+)$/m.exec(makefile);
  assert.ok(match, 'the Makefile defines DELIVERY_STACK_INTEGRATION_PKGS');
  return match[1].trim().split(/\s+/);
}

function assertImageMatchesCompose(workflow, compose) {
  const steps = stepsOf(workflow, 'IntegrationDB');
  const start = steps[stepIndex(steps, 'Start throwaway Postgres')];
  const image = /\bpostgres:\S+/.exec(start)?.[0];
  assert.ok(image, 'the docker run line names a postgres image');
  assert.equal(
    image,
    composePostgresImage(compose),
    'the throwaway Postgres image equals the compose one',
  );
}

function assertStackPackagesExist(makefile) {
  const packages = stackPackages(makefile);
  assert.ok(packages.length > 0, 'at least one stack package');
  for (const pkg of packages) {
    const dir = path.join(ROOT, 'delivery-api', pkg);
    assert.ok(existsSync(dir), `${pkg} is a directory under delivery-api/`);
    const tagged = readdirSync(dir).some(
      (file) =>
        file.endsWith('.go') &&
        /^\/\/go:build (?:.*[^!\w])?integration\b/m.test(
          readFileSync(path.join(dir, file), 'utf8'),
        ),
    );
    assert.ok(tagged, `${pkg} has a //go:build integration file`);
  }
}

function assertSplitCalls(workflow) {
  const text = stripComments(workflow);
  assert.match(
    text,
    /make delivery-integration-test-stack-run\b/,
    'the stack job runs the stack target',
  );
  assert.match(
    text,
    /make delivery-integration-test-db(?=\s|$)/,
    'the database job runs the db target (not the -list target)',
  );
  // The provisioning-api step legitimately runs every package of its own module; only delivery-api is split.
  const bareAll = /go test\b[^\n]*-tags integration[^\n]*\.\/\.\.\./;
  for (const job of ['IntegrationDB', 'Integration']) {
    for (const step of stepsOf(workflow, job)) {
      if (step.includes('cd provisioning-api')) continue;
      assert.doesNotMatch(
        step,
        bareAll,
        'no step runs go test over every delivery-api package (that would undo the split)',
      );
    }
  }
}

function assertPipefail(workflow) {
  const steps = stepsOf(workflow, 'IntegrationDB');
  const lines = runLines(steps[stepIndex(steps, TEST_STEP)]);
  const pipefail = lines.indexOf('set -o pipefail');
  const make = lines.findIndex((line) =>
    /^make delivery-integration-test-db(?=\s).*\| tee /.test(line),
  );
  assert.ok(pipefail !== -1, 'the test step sets pipefail');
  assert.ok(make !== -1, 'the test step pipes make delivery-integration-test-db into tee');
  assert.ok(pipefail < make, 'pipefail comes before the make | tee line');
}

function assertNodeSetupBeforeCheck(workflow) {
  const steps = stepsOf(workflow, 'IntegrationDB');
  const check = stepIndex(steps, SKIP_STEP);
  const setup = steps.findIndex((step) => /^ {6}- name: Setup node$/m.test(step));
  assert.ok(setup !== -1, 'IntegrationDB has a Setup node step');
  assert.match(steps[setup], NODE_SETUP_SHA, 'actions/setup-node is pinned to a 40-hex SHA');
  assert.match(steps[setup], /node-version: '24'/, 'node 24');
  assert.ok(setup < check, 'Setup node precedes the skip check');
}

function assertSkipCheckGated(workflow) {
  const steps = stepsOf(workflow, 'IntegrationDB');
  const check = steps[stepIndex(steps, SKIP_STEP)];
  assert.equal(
    keyOf(check, 'if'),
    undefined,
    'the skip check has no if: (runs only after a passing test step)',
  );
}

function assertSkipCheckWiring(workflow) {
  const steps = stepsOf(workflow, 'IntegrationDB');
  const testIndex = stepIndex(steps, TEST_STEP);
  const checkIndex = stepIndex(steps, SKIP_STEP);
  assert.ok(testIndex < checkIndex, 'the skip check follows the test step');
  const teeLog = /\| tee "([^"]+)"/.exec(steps[testIndex])?.[1];
  assert.ok(teeLog, 'the test step tees to a quoted log path');
  const [command] = runLines(steps[checkIndex]);
  const match = /^node scripts\/check-no-silent-skips\.mjs --log "([^"]+)" --allowlist (\S+)$/.exec(
    command,
  );
  assert.ok(
    match,
    'the skip check runs scripts/check-no-silent-skips.mjs with --log and --allowlist',
  );
  assert.equal(match[1], teeLog, 'the skip check reads the log the tee writes');
  assert.ok(existsSync(path.join(ROOT, match[2])), `the allowlist exists: ${match[2]}`);
  assert.ok(
    existsSync(path.join(ROOT, 'scripts/check-no-silent-skips.mjs')),
    'the check script exists',
  );
}

function assertCleanupOrder(workflow) {
  const steps = stepsOf(workflow, 'IntegrationDB');
  const logs = stepIndex(steps, PG_LOGS_STEP);
  const remove = stepIndex(steps, PG_REMOVE_STEP);
  assert.equal(keyOf(steps[logs], 'if'), 'failure()', 'Postgres logs print only on failure');
  assert.equal(
    keyOf(steps[remove], 'if'),
    'always()',
    'the container is removed even after a failure',
  );
  assert.ok(logs < remove, 'the logs print before the container is removed');
}

function assertNoWorkingDirectoryInStackJob(workflow) {
  const steps = stepsOf(workflow, 'Integration');
  const run = steps[stepIndex(steps, 'Run delivery-api integration tests')];
  assert.equal(
    keyOf(run, 'working-directory'),
    undefined,
    'the stack step runs from the repo root',
  );
  assert.deepEqual(runLines(run), ['make delivery-integration-test-stack-run']);
}

const STACK_TEST_STEP = 'Run delivery-api integration tests';
const STACK_SKIP_STEP = 'Check no silent skips (stack)';
const envOf = (step, key) => new RegExp(`^ {10}${key}: (.+)$`, 'm').exec(step)?.[1].trim();

function assertStackParallelAndSkipGuard(workflow, makefile) {
  const steps = stepsOf(workflow, 'Integration');
  const testIndex = stepIndex(steps, STACK_TEST_STEP);
  const checkIndex = stepIndex(steps, STACK_SKIP_STEP);
  assert.ok(checkIndex > testIndex, 'the stack skip check follows the stack step');
  const testStep = steps[testIndex];
  const check = steps[checkIndex];
  assert.equal(
    envOf(testStep, 'DELIVERY_STACK_TEST_PARALLEL'),
    '"4"',
    'CI runs the stack tests 4 parallel',
  );
  assert.equal(keyOf(check, 'if'), undefined, 'the stack skip check has no if:');
  assert.deepEqual(runLines(check), [
    'node scripts/check-no-silent-skips.mjs --log "$DELIVERY_STACK_TEST_LOG" --allowlist scripts/integration-stack-skip-allowlist.txt',
  ]);
  const testLog = envOf(testStep, 'DELIVERY_STACK_TEST_LOG');
  assert.ok(testLog, 'the stack step sets the log path');
  assert.equal(
    envOf(check, 'DELIVERY_STACK_TEST_LOG'),
    testLog,
    'both steps use the same log path',
  );
  const makeDefault = /^DELIVERY_STACK_TEST_LOG \?= (.+)$/m.exec(makefile)?.[1].trim();
  assert.equal(testLog, makeDefault, 'the workflow log path equals the Makefile default');
  assert.ok(
    existsSync(path.join(ROOT, 'scripts/integration-stack-skip-allowlist.txt')),
    'the stack allowlist exists',
  );
}

function stackRecipe(makefile) {
  const start = makefile.indexOf('delivery-integration-test-stack-run: SHELL := /bin/bash');
  assert.ok(start !== -1, 'the stack target has its own bash SHELL');
  const recipe = /^\tset -o pipefail; .*$/m.exec(makefile.slice(start))?.[0];
  assert.ok(recipe, 'the stack recipe sets pipefail');
  return recipe;
}

function assertStackRecipe(makefile) {
  const recipe = stackRecipe(makefile);
  assert.match(recipe, /go test -v /, 'the stack recipe runs go test -v');
  assert.match(
    recipe,
    /-parallel \$\(DELIVERY_STACK_TEST_PARALLEL\)/,
    'the stack recipe passes -parallel',
  );
  assert.match(recipe, /\| tee "\$\(DELIVERY_STACK_TEST_LOG\)"$/, 'the stack recipe tees the log');
  assert.match(recipe, / 2>&1 \| tee /, 'the stack recipe merges stderr into the teed log');
  assert.ok(
    recipe.indexOf('set -o pipefail') < recipe.indexOf('go test'),
    'pipefail comes before go test',
  );
}

function assertProdComposeKeepsNtfyLimiterDefaults(prodCompose) {
  assert.ok(
    !prodCompose.includes('NTFY_VISITOR_REQUEST_LIMIT'),
    'docker-compose.prod.yml keeps ntfy request limiter defaults',
  );
}

const NTFY_LIMITER_LINES = [
  /^\s*NTFY_VISITOR_REQUEST_LIMIT_BURST: "\d+"$/m,
  /^\s*NTFY_VISITOR_REQUEST_LIMIT_REPLENISH: "[^"]+"$/m,
];

function assertLocalComposeRaisesNtfyLimiter(compose) {
  for (const line of NTFY_LIMITER_LINES) {
    assert.match(
      compose,
      line,
      'docker-compose.yml raises the ntfy request limiter for parallel tests',
    );
  }
}

const SCHEDULED_CAP_TESTS = ['TestScheduledSubmitOverTheCapIs429'];

function allowlistNames(text) {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
}

function integrationFuncNames() {
  const dir = path.join(ROOT, 'delivery-api', 'integration');
  const names = new Set();
  for (const file of readdirSync(dir).filter((entry) => entry.endsWith('_test.go'))) {
    for (const match of readFileSync(path.join(dir, file), 'utf8').matchAll(/^func (\w+)\(/gm)) {
      names.add(match[1]);
    }
  }
  return names;
}

function assertStackAllowlistContents(allowlistText, funcNames) {
  const names = allowlistNames(allowlistText);
  assert.ok(names.length > 0, 'the stack allowlist lists tests');
  for (const name of names) {
    assert.ok(
      !SCHEDULED_CAP_TESTS.includes(name),
      `${name} must not be allowlisted (the env is set)`,
    );
    assert.ok(funcNames.has(name), `${name} is a func in delivery-api/integration`);
  }
}

function assertDbJobOrdering(workflow) {
  const steps = stepsOf(workflow, 'IntegrationDB');
  const start = stepIndex(steps, 'Start throwaway Postgres');
  const wait = stepIndex(steps, 'Wait for Postgres');
  const test = stepIndex(steps, TEST_STEP);
  const setupGo = steps.findIndex((step) => /^ {6}- name: Setup Go$/m.test(step));
  assert.ok(setupGo !== -1, 'IntegrationDB has a Setup Go step');
  assert.ok(start < wait, 'Start Postgres precedes Wait for Postgres');
  assert.ok(wait < test, 'Wait for Postgres precedes the test step');
  assert.ok(setupGo < test, 'Setup Go precedes the test step');
}

function assertDsnPortMatchesMapping(workflow) {
  const steps = stepsOf(workflow, 'IntegrationDB');
  const hostPort = /-p 127\.0\.0\.1:(\d+):5432/.exec(
    steps[stepIndex(steps, 'Start throwaway Postgres')],
  )?.[1];
  assert.ok(hostPort, 'the docker run line maps a host port to 5432');
  const dsnPort = /NOTIFS_DELIVERY_TEST_DSN: \S+@127\.0\.0\.1:(\d+)\//.exec(
    steps[stepIndex(steps, TEST_STEP)],
  )?.[1];
  assert.ok(dsnPort, 'the test step sets a DSN on 127.0.0.1 with a port');
  assert.equal(dsnPort, hostPort, 'the DSN port equals the mapped host port');
}

function assertOnboardingBetweenStackAndAudit(workflow) {
  const steps = stepsOf(workflow, 'Integration');
  const onboard = stepIndex(steps, ONBOARD_STEP);
  assert.ok(
    stepIndex(steps, STACK_TEST_STEP) < onboard && stepIndex(steps, STACK_SKIP_STEP) < onboard,
    'onboarding follows the stack-test step and its silent-skip check',
  );
  assert.ok(
    onboard < stepIndex(steps, AUDIT_STEP),
    'onboarding runs before the internal-credential audit',
  );
}

function assertNoRestoreStep(workflow, jobName) {
  const steps = stepsOf(workflow, jobName);
  const { recreates: expected } = JOB_CONTRACT[jobName];
  assert.ok(!steps.map(nameOf).includes(RESTORE_STEP), `${jobName} has no restore recreate step`);
  const recreates = steps.filter((step) => /up -d --build delivery-api\b/.test(step));
  assert.equal(
    recreates.length,
    expected,
    `${jobName} recreates delivery-api exactly ${expected} times`,
  );
}

function assertFlagLinesAsserted(workflow, jobName) {
  const steps = stepsOf(workflow, jobName);
  const flags = JOB_CONTRACT[jobName].flagLines;
  for (const [name, flag] of flags) {
    const step = steps[stepIndex(steps, name)];
    assert.ok(
      step.indexOf('wait-ready.mjs') < step.indexOf(`grep -qx '${flag}'`) &&
        step.includes(`grep -qx '${flag}'`),
      `${name} asserts ${flag} after wait-ready`,
    );
  }
}

function assertWaitReadyUsed(workflow, jobName) {
  const steps = stepsOf(workflow, jobName);
  for (const name of JOB_CONTRACT[jobName].waitSteps) {
    assert.match(
      steps[stepIndex(steps, name)],
      /^ +(?:run: )?node scripts\/wait-ready\.mjs --url http:\/\/127\.0\.0\.1:8300\/readyz --timeout-s 120$/m,
      `${name} polls /readyz through wait-ready.mjs`,
    );
  }
}

function mutate(text, from, to) {
  assert.ok(text.includes(from), `mutation target present: ${from}`);
  return text.replace(from, to);
}

function assertFails(assertion, ...args) {
  assert.throws(() => assertion(...args), undefined, 'the mutated fixture must fail the assertion');
}

describe('CI wiring of the onboarding step', () => {
  it('onboarding runs between the stack tests and the credential audit', () => {
    assertOnboardingBetweenStackAndAudit(WORKFLOW);
  });

  it('control: onboarding moved after the audit step fails', () => {
    const block =
      /      - name: Run app onboarding integration test\n(?:        .*\n|\n)*?(?=      - name:)/;
    const moved = mutateJobSlice(WORKFLOW, 'Integration', (slice) => {
      const match = block.exec(slice);
      assert.ok(match, 'the Integration slice has the onboarding block');
      const withoutBlock = slice.replace(match[0], '');
      const afterAudit = '      - name: Dump container state on failure';
      assert.ok(withoutBlock.includes(afterAudit), 'the step after the audit is present');
      return withoutBlock.replace(afterAudit, () => `${match[0]}${afterAudit}`);
    });
    assertFails(assertOnboardingBetweenStackAndAudit, moved);
  });
});

for (const jobName of Object.keys(JOB_CONTRACT)) {
  const { flagLines, waitSteps } = JOB_CONTRACT[jobName];
  describe(`CI wiring of the leaner hold-flag choreography (${jobName})`, () => {
    it('there is no restore step', () => {
      assertNoRestoreStep(WORKFLOW, jobName);
    });

    it('control: a restore step, under any name, fails', () => {
      const extra = (name) =>
        mutateJobSlice(WORKFLOW, jobName, (slice) =>
          mutate(
            slice,
            '      - name: Audit provisioning-api',
            `      - name: ${name}\n        run: docker compose up -d --build delivery-api\n\n      - name: Audit provisioning-api`,
          ),
        );
      assertFails(assertNoRestoreStep, extra(RESTORE_STEP), jobName);
      assertFails(assertNoRestoreStep, extra('Reset delivery-api'), jobName);
    });

    it('each recreate asserts its flag line after wait-ready', () => {
      assertFlagLinesAsserted(WORKFLOW, jobName);
    });

    it('control: dropping any flag grep fails', () => {
      for (const [, flag] of flagLines) {
        assertFails(
          assertFlagLinesAsserted,
          mutateJobSlice(WORKFLOW, jobName, (slice) => mutate(slice, `grep -qx '${flag}'`, 'true')),
          jobName,
        );
      }
    });

    it('every delivery-api wait calls wait-ready.mjs', () => {
      assertWaitReadyUsed(WORKFLOW, jobName);
    });

    it('control: any wait reverting to the docker health loop fails', () => {
      for (const name of waitSteps) {
        const steps = stepsOf(WORKFLOW, jobName);
        const step = steps[stepIndex(steps, name)];
        const reverted = step.replace('node scripts/wait-ready.mjs', 'echo wait-ready');
        assertFails(
          assertWaitReadyUsed,
          mutateJobSlice(WORKFLOW, jobName, (slice) => slice.replace(step, () => reverted)),
          jobName,
        );
      }
    });
  });
}

describe('CI wiring of the delivery-api integration split', () => {
  it('IntegrationDB runs the same Postgres image as docker-compose.yml', () => {
    assertImageMatchesCompose(WORKFLOW, COMPOSE);
  });

  it('control: a different image fails', () => {
    assertFails(
      assertImageMatchesCompose,
      mutate(WORKFLOW, 'postgres:17.11-alpine3.23', 'postgres:16.0-alpine'),
      COMPOSE,
    );
    assertFails(
      assertImageMatchesCompose,
      WORKFLOW,
      mutate(COMPOSE, 'postgres:17.11-alpine3.23', 'postgres:16.0-alpine'),
    );
  });

  it('every stack package is a directory with a //go:build integration file', () => {
    assertStackPackagesExist(MAKEFILE);
  });

  it('control: a renamed stack package fails', () => {
    assertFails(
      assertStackPackagesExist,
      mutate(
        MAKEFILE,
        'PKGS := ./integration ./internal/migrate ',
        'PKGS := ./integration ./internal/migratex ',
      ),
    );
    assertFails(
      assertStackPackagesExist,
      mutate(MAKEFILE, ' ./internal/readiness\n', ' ./internal/nope\n'),
    );
  });

  it('the workflow calls both new targets and never go-tests every package', () => {
    assertSplitCalls(WORKFLOW);
  });

  it('control: dropping a target or adding a bare all-packages run fails', () => {
    assertFails(
      assertSplitCalls,
      mutate(WORKFLOW, 'make delivery-integration-test-stack-run', 'echo skipped'),
    );
    assertFails(
      assertSplitCalls,
      mutate(WORKFLOW, 'make delivery-integration-test-db', 'echo skipped'),
    );
    assertFails(
      assertSplitCalls,
      mutate(
        WORKFLOW,
        'run: make delivery-integration-test-stack-run',
        'run: go test -p 1 -tags integration ./...',
      ),
    );
  });

  it('control: a -list occurrence does not satisfy the db-target patterns', () => {
    assertFails(
      assertSplitCalls,
      mutate(
        WORKFLOW,
        'make delivery-integration-test-db',
        'make delivery-integration-test-db-list',
      ),
    );
    assertFails(
      assertPipefail,
      mutate(
        WORKFLOW,
        'make delivery-integration-test-db DELIVERY_DB_SHARD=',
        'make delivery-integration-test-db-list DELIVERY_DB_SHARD=',
      ),
    );
  });

  it('the stack step runs from the repo root with the stack target', () => {
    assertNoWorkingDirectoryInStackJob(WORKFLOW);
  });

  it('control: a working-directory on the stack step fails', () => {
    assertFails(
      assertNoWorkingDirectoryInStackJob,
      mutate(
        WORKFLOW,
        '      - name: Run delivery-api integration tests\n',
        '      - name: Run delivery-api integration tests\n        working-directory: delivery-api\n',
      ),
    );
  });

  it('the stack step runs 4 parallel and is followed by an ungated skip check on one log', () => {
    assertStackParallelAndSkipGuard(WORKFLOW, MAKEFILE);
  });

  it('control: parallel value, step order, if:, log name, log default or allowlist change fails', () => {
    const stepHead = `      - name: ${STACK_SKIP_STEP}\n`;
    const mutants = [
      mutate(WORKFLOW, 'DELIVERY_STACK_TEST_PARALLEL: "4"', 'DELIVERY_STACK_TEST_PARALLEL: "1"'),
      mutate(WORKFLOW, 'DELIVERY_STACK_TEST_PARALLEL: "4"\n', ''),
      mutate(WORKFLOW, stepHead, `${stepHead}        if: always()\n`),
      mutate(WORKFLOW, '--log "$DELIVERY_STACK_TEST_LOG"', '--log "$OTHER_LOG"'),
      mutate(
        WORKFLOW,
        '          DELIVERY_STACK_TEST_LOG: /tmp/delivery-stack-integration.log\n        run: node',
        '          DELIVERY_STACK_TEST_LOG: /tmp/other.log\n        run: node',
      ),
      mutate(
        WORKFLOW,
        '--allowlist scripts/integration-stack-skip-allowlist.txt',
        '--allowlist scripts/no-such-allowlist.txt',
      ),
    ];
    for (const mutant of mutants) assertFails(assertStackParallelAndSkipGuard, mutant, MAKEFILE);
    assertFails(
      assertStackParallelAndSkipGuard,
      WORKFLOW,
      mutate(
        MAKEFILE,
        'DELIVERY_STACK_TEST_LOG ?= /tmp/delivery-stack-integration.log',
        'DELIVERY_STACK_TEST_LOG ?= /tmp/x.log',
      ),
    );
  });

  it('the stack recipe keeps bash pipefail, -v, -parallel and the tee', () => {
    assertStackRecipe(MAKEFILE);
  });

  it('control: dropping the bash shell, pipefail, -v, -parallel or the tee fails', () => {
    const recipe = stackRecipe(MAKEFILE);
    assertFails(
      assertStackRecipe,
      mutate(MAKEFILE, 'delivery-integration-test-stack-run: SHELL := /bin/bash\n', ''),
    );
    assertFails(
      assertStackRecipe,
      mutate(MAKEFILE, recipe, recipe.replace('set -o pipefail; ', '')),
    );
    assertFails(
      assertStackRecipe,
      mutate(MAKEFILE, recipe, recipe.replace('go test -v ', 'go test ')),
    );
    assertFails(
      assertStackRecipe,
      mutate(MAKEFILE, recipe, recipe.replace('-parallel $(DELIVERY_STACK_TEST_PARALLEL) ', '')),
    );
    assertFails(assertStackRecipe, mutate(MAKEFILE, recipe, recipe.replace('| tee', '>')));
    assertFails(assertStackRecipe, mutate(MAKEFILE, recipe, recipe.replace(' 2>&1 |', ' |')));
  });

  it('the stack skip check comes after the stack run step', () => {
    assertStackParallelAndSkipGuard(WORKFLOW, MAKEFILE);
  });

  it('control: moving the stack skip check before the stack run step fails', () => {
    const skipBlock =
      '      - name: Check no silent skips (stack)\n        env:\n          DELIVERY_STACK_TEST_LOG: /tmp/delivery-stack-integration.log\n        run: node scripts/check-no-silent-skips.mjs --log "$DELIVERY_STACK_TEST_LOG" --allowlist scripts/integration-stack-skip-allowlist.txt\n\n';
    const stackHead = '      - name: Run delivery-api integration tests\n';
    const moved = mutate(WORKFLOW, skipBlock, '').replace(stackHead, `${skipBlock}${stackHead}`);
    assertFails(assertStackParallelAndSkipGuard, moved, MAKEFILE);
  });

  it('the local docker-compose.yml raises the ntfy request limiter', () => {
    assertLocalComposeRaisesNtfyLimiter(COMPOSE);
  });

  it('control: removing either local ntfy limiter variable fails', () => {
    assertFails(
      assertLocalComposeRaisesNtfyLimiter,
      mutate(COMPOSE, 'NTFY_VISITOR_REQUEST_LIMIT_BURST', 'NTFY_VISITOR_REQUEST_LIMIT_BURSTX'),
    );
    assertFails(
      assertLocalComposeRaisesNtfyLimiter,
      mutate(
        COMPOSE,
        'NTFY_VISITOR_REQUEST_LIMIT_REPLENISH',
        'NTFY_VISITOR_REQUEST_LIMIT_REPLENISHX',
      ),
    );
  });

  it('the stack skip allowlist has no scheduled-cap test and only real test funcs', () => {
    assertStackAllowlistContents(
      readRepo('scripts/integration-stack-skip-allowlist.txt'),
      integrationFuncNames(),
    );
  });

  it('control: a scheduled-cap name or a nonexistent name in the allowlist fails', () => {
    const allowlist = readRepo('scripts/integration-stack-skip-allowlist.txt');
    const funcNames = integrationFuncNames();
    assertFails(
      assertStackAllowlistContents,
      `${allowlist}\nTestScheduledSubmitOverTheCapIs429\n`,
      funcNames,
    );
    assertFails(assertStackAllowlistContents, `${allowlist}\nTestNoSuchTestAnywhere\n`, funcNames);
  });

  it('docker-compose.prod.yml keeps ntfy limiter defaults', () => {
    const prodCompose = readRepo('docker-compose.prod.yml');
    assertProdComposeKeepsNtfyLimiterDefaults(prodCompose);
    assertFails(
      assertProdComposeKeepsNtfyLimiterDefaults,
      `${prodCompose}\n      NTFY_VISITOR_REQUEST_LIMIT_BURST: "1000"\n`,
    );
  });

  it('the database test step sets pipefail before make | tee', () => {
    assertPipefail(WORKFLOW);
  });

  it('control: removing or moving pipefail fails', () => {
    assertFails(
      assertPipefail,
      mutate(
        WORKFLOW,
        '          set -o pipefail\n          make delivery-integration-test-db',
        '          make delivery-integration-test-db',
      ),
    );
    assertFails(
      assertPipefail,
      mutate(
        WORKFLOW,
        `          set -o pipefail\n          ${DB_MAKE_LINE}`,
        `          ${DB_MAKE_LINE}\n          set -o pipefail`,
      ),
    );
  });

  it('IntegrationDB sets up a pinned node 24 before the skip check', () => {
    assertNodeSetupBeforeCheck(WORKFLOW);
  });

  it('control: no node setup, an unpinned one, or one after the check fails', () => {
    const setupBlock =
      "      - name: Setup node\n        uses: actions/setup-node@6044e13b5dc448c55e2357c09f80417699197238 # v6.2.0\n        with:\n          node-version: '24'\n\n";
    const dbJob = WORKFLOW.slice(
      WORKFLOW.indexOf('  IntegrationDB:'),
      WORKFLOW.indexOf('  Integration:\n'),
    );
    assert.ok(dbJob.includes(setupBlock), 'fixture contains the setup block');
    const withoutSetup = WORKFLOW.replace(dbJob, dbJob.replace(setupBlock, ''));
    assertFails(assertNodeSetupBeforeCheck, withoutSetup);
    const removeTail = '        run: docker rm -f delivery-pgtest || true\n';
    const moved = WORKFLOW.replace(dbJob, dbJob.replace(setupBlock, '')).replace(
      removeTail,
      `${removeTail}\n${setupBlock.trimEnd()}\n`,
    );
    assertFails(assertNodeSetupBeforeCheck, moved);
    assertFails(
      assertNodeSetupBeforeCheck,
      mutate(
        WORKFLOW,
        'actions/setup-node@6044e13b5dc448c55e2357c09f80417699197238',
        'actions/setup-node@v6',
      ),
    );
    assertFails(
      assertNodeSetupBeforeCheck,
      WORKFLOW.replace(dbJob, dbJob.replace("node-version: '24'", "node-version: '20'")),
    );
  });

  it('the skip check has no if:', () => {
    assertSkipCheckGated(WORKFLOW);
  });

  it('control: if: always() on the skip check fails', () => {
    assertFails(
      assertSkipCheckGated,
      mutate(
        WORKFLOW,
        `      - name: ${SKIP_STEP}\n`,
        `      - name: ${SKIP_STEP}\n        if: always()\n`,
      ),
    );
  });

  it('the skip check follows the test step and reads the tee log and an existing allowlist', () => {
    assertSkipCheckWiring(WORKFLOW);
  });

  it('control: a wrong log path or a missing allowlist fails', () => {
    assertFails(
      assertSkipCheckWiring,
      mutate(WORKFLOW, DB_LOG_ARG, '--log "$RUNNER_TEMP/other.log"'),
    );
    assertFails(
      assertSkipCheckWiring,
      mutate(
        WORKFLOW,
        'scripts/integration-db-skip-allowlist.txt',
        'scripts/no-such-allowlist.txt',
      ),
    );
  });

  it('IntegrationDB orders Setup Go and Postgres start/wait before the test step', () => {
    assertDbJobOrdering(WORKFLOW);
  });

  it('control: swapped start/wait or Setup Go after the test step fails', () => {
    const startBlock =
      /      - name: Start throwaway Postgres\n(?:        .*\n|\n)*?(?=      # TCP|      - name:)/.exec(
        WORKFLOW,
      );
    assert.ok(startBlock, 'fixture has the start block');
    const startAfterWait = WORKFLOW.replace(startBlock[0], '').replace(
      '      # pipefail keeps',
      `${startBlock[0]}      # pipefail keeps`,
    );
    assertFails(assertDbJobOrdering, startAfterWait);
    const goBlock = /      - name: Setup Go\n(?:        .*\n|\n)*?(?=      # The image tag)/.exec(
      WORKFLOW,
    );
    assert.ok(goBlock, 'fixture has the Setup Go block');
    const goAfterTest = WORKFLOW.replace(goBlock[0], '').replace(
      '      - name: Setup node\n',
      `${goBlock[0]}      - name: Setup node\n`,
    );
    assertFails(assertDbJobOrdering, goAfterTest);
  });

  it('the DSN port equals the host port in the -p mapping', () => {
    assertDsnPortMatchesMapping(WORKFLOW);
  });

  it('control: a DSN or mapping port that differs fails', () => {
    assertFails(
      assertDsnPortMatchesMapping,
      mutate(WORKFLOW, '@127.0.0.1:55432/', '@127.0.0.1:55433/'),
    );
    assertFails(
      assertDsnPortMatchesMapping,
      mutate(WORKFLOW, '-p 127.0.0.1:55432:5432', '-p 127.0.0.1:55433:5432'),
    );
  });

  it('Postgres logs print on failure before the always() removal', () => {
    assertCleanupOrder(WORKFLOW);
  });

  it('control: swapped order or changed conditions fail', () => {
    const logsBlock = `      - name: ${PG_LOGS_STEP}\n        if: failure()\n        run: docker logs --tail 200 delivery-pgtest || true\n\n`;
    const removeBlock = `      - name: ${PG_REMOVE_STEP}\n        if: always()\n        run: docker rm -f delivery-pgtest || true\n`;
    assert.ok(
      WORKFLOW.includes(logsBlock + removeBlock),
      'fixture has the two cleanup steps adjacent',
    );
    assertFails(
      assertCleanupOrder,
      WORKFLOW.replace(logsBlock + removeBlock, `${removeBlock}\n${logsBlock.trimEnd()}\n`),
    );
    assertFails(
      assertCleanupOrder,
      mutate(
        WORKFLOW,
        'if: failure()\n        run: docker logs',
        'if: always()\n        run: docker logs',
      ),
    );
    assertFails(
      assertCleanupOrder,
      mutate(
        WORKFLOW,
        'if: always()\n        run: docker rm -f delivery-pgtest',
        'if: failure()\n        run: docker rm -f delivery-pgtest',
      ),
    );
  });
});

const COMPOSE_CHECK_INTERVAL_LINE = `- ${CHECK_INTERVAL_VAR}=\${${CHECK_INTERVAL_VAR}:-}`;

function assertCheckIntervalSetInSteps(workflow, jobName) {
  const steps = stepsOf(workflow, jobName);
  for (const name of JOB_CONTRACT[jobName].checkIntervalSteps) {
    assert.match(
      steps[stepIndex(steps, name)],
      new RegExp(`^ {10}${CHECK_INTERVAL_VAR}: "2"$`, 'm'),
      `${name} sets ${CHECK_INTERVAL_VAR} to 2`,
    );
  }
}

function assertComposePassesCheckInterval(compose) {
  assert.ok(
    compose.split('\n').some((line) => line.trim() === COMPOSE_CHECK_INTERVAL_LINE),
    'docker-compose.yml delivery-api env passes the checker interval through with an empty default',
  );
}

function assertProdComposeLacksCheckInterval(prodCompose) {
  assert.ok(
    !prodCompose.includes(CHECK_INTERVAL_VAR),
    'docker-compose.prod.yml never sets the checker interval',
  );
}

describe('CI wiring of the shortened heartbeat checker interval', () => {
  const prodCompose = readRepo('docker-compose.prod.yml');

  for (const jobName of Object.keys(JOB_CONTRACT)) {
    it(`${jobName}: every delivery-api start sets the interval to 2`, () => {
      assertCheckIntervalSetInSteps(WORKFLOW, jobName);
    });

    it(`control: ${jobName}: removing it from any one step fails`, () => {
      for (const name of JOB_CONTRACT[jobName].checkIntervalSteps) {
        const steps = stepsOf(WORKFLOW, jobName);
        const step = steps[stepIndex(steps, name)];
        const stripped = step.replace(new RegExp(`^ {10}${CHECK_INTERVAL_VAR}: "2"\\n`, 'm'), '');
        assert.notEqual(stripped, step, `mutation removed the variable from ${name}`);
        assertFails(
          assertCheckIntervalSetInSteps,
          mutateJobSlice(WORKFLOW, jobName, (slice) => slice.replace(step, () => stripped)),
          jobName,
        );
      }
    });
  }

  it('docker-compose.yml passes the interval through with an empty default', () => {
    assertComposePassesCheckInterval(COMPOSE);
  });

  it('control: a misspelled compose line fails', () => {
    assertFails(
      assertComposePassesCheckInterval,
      mutate(
        COMPOSE,
        COMPOSE_CHECK_INTERVAL_LINE,
        `- ${CHECK_INTERVAL_VAR}=\${${CHECK_INTERVAL_VAR}:-}X`,
      ),
    );
  });

  it('docker-compose.prod.yml does not set the interval', () => {
    assertProdComposeLacksCheckInterval(prodCompose);
  });

  it('control: adding it to the prod compose fails', () => {
    assertFails(
      assertProdComposeLacksCheckInterval,
      `${prodCompose}\n      - ${CHECK_INTERVAL_VAR}=2\n`,
    );
  });
});

const RESTIC_STEP = 'Install pinned restic';
const BACKUP_STEP = 'Backup live round trip';

function assertBackupLiveJob(workflow) {
  const steps = stepsOf(workflow, 'BackupLive');
  const restic = stepIndex(steps, RESTIC_STEP);
  const live = stepIndex(steps, BACKUP_STEP);
  assert.ok(restic < live, 'BackupLive installs restic before the live round trip');
  assert.equal(
    keyOf(steps[restic], 'run'),
    'bash ops/backup/fetch-pinned.sh restic --dest .local/bin',
    'the restic install run text',
  );
  assert.equal(keyOf(steps[live], 'run'), 'make backup-test-live', 'the live step run text');
  assert.equal(envOf(steps[live], 'REQUIRE_DOCKER'), '"1"', 'the live step fails without docker');
  assert.ok(!/^ {4}needs:/m.test(jobText(workflow, 'BackupLive')), 'BackupLive has no needs');
}

function assertDbJobHasNoBackup(workflow) {
  const text = jobText(workflow, 'IntegrationDB');
  assert.ok(
    !text.includes('make backup-test-live'),
    'IntegrationDB does not run the backup round trip',
  );
  assert.ok(!text.includes('fetch-pinned.sh restic'), 'IntegrationDB does not install restic');
}

function assertJobOrder(workflow) {
  const dbStart = workflow.indexOf('  IntegrationDB:\n');
  const stackStart = workflow.indexOf('  Integration:\n');
  const backupStart = workflow.indexOf('  BackupLive:\n');
  const gateStart = workflow.indexOf('  IntegrationDBGate:\n');
  assert.ok(dbStart !== -1 && stackStart > dbStart, 'IntegrationDB comes before Integration');
  assert.ok(backupStart > stackStart, 'BackupLive is after Integration');
  assert.ok(gateStart > backupStart, 'IntegrationDBGate is after BackupLive');
  const afterGate = stripComments(workflow.slice(gateStart)).split('\n').slice(1);
  assert.ok(!afterGate.some((line) => /^ {2}\S/.test(line)), 'IntegrationDBGate is the last job');
  const between = stripComments(workflow.slice(dbStart, stackStart)).split('\n').slice(1);
  assert.ok(
    !between.some((line) => /^ {2}\S/.test(line)),
    'no other job key sits between IntegrationDB and Integration',
  );
}

describe('CI wiring of the backup live round trip job', () => {
  it('BackupLive installs restic then runs the live round trip with REQUIRE_DOCKER', () => {
    assertBackupLiveJob(WORKFLOW);
  });

  it('control: swapping the steps, a different run text or a missing REQUIRE_DOCKER fails', () => {
    assertFails(
      assertBackupLiveJob,
      mutate(WORKFLOW, 'run: make backup-test-live', 'run: make backup-test'),
    );
    assertFails(
      assertBackupLiveJob,
      mutate(WORKFLOW, 'run: bash ops/backup/fetch-pinned.sh restic', 'run: echo restic'),
    );
    const live = WORKFLOW.indexOf('      - name: Backup live round trip');
    assertFails(
      assertBackupLiveJob,
      `${WORKFLOW.slice(0, live)}${WORKFLOW.slice(live).replace('REQUIRE_DOCKER: "1"', 'REQUIRE_DOCKER: "0"')}`,
    );
    assertFails(
      assertBackupLiveJob,
      mutate(
        WORKFLOW,
        '    timeout-minutes: 15\n',
        '    timeout-minutes: 15\n    needs: Integration\n',
      ),
    );
  });

  it('IntegrationDB no longer runs the backup round trip', () => {
    assertDbJobHasNoBackup(WORKFLOW);
  });

  it('control: putting the live step back into IntegrationDB fails', () => {
    assertFails(
      assertDbJobHasNoBackup,
      mutate(
        WORKFLOW,
        '      - name: Setup Go\n',
        '      - name: Backup live round trip\n        run: make backup-test-live\n\n      - name: Setup Go\n',
      ),
    );
  });

  it('jobs are ordered IntegrationDB, Integration, BackupLive, IntegrationDBGate with nothing between the first two', () => {
    assertJobOrder(WORKFLOW);
  });

  it('control: moving BackupLive between IntegrationDB and Integration fails', () => {
    const start = WORKFLOW.indexOf('  BackupLive:\n');
    const block = WORKFLOW.slice(start);
    const without = WORKFLOW.slice(0, start);
    const moved = mutate(without, '  Integration:\n', `${block}\n  Integration:\n`);
    assertFails(assertJobOrder, moved);
  });

  it('control: moving the gate before BackupLive or between the db and stack jobs fails', () => {
    const gateAt = WORKFLOW.indexOf('  # Reports the required `Integration (database packages)`');
    assert.ok(gateAt !== -1, 'fixture has the gate block');
    const gateBlock = WORKFLOW.slice(gateAt);
    const without = WORKFLOW.slice(0, gateAt);
    assertFails(
      assertJobOrder,
      mutate(without, '  BackupLive:\n', `${gateBlock}\n  BackupLive:\n`),
    );
    assertFails(
      assertJobOrder,
      mutate(without, '  Integration:\n', `${gateBlock}\n  Integration:\n`),
    );
    assertFails(assertJobOrder, `${WORKFLOW}\n  Extra:\n    runs-on: ubuntu-latest\n`);
  });
});

const GATE_JOB = 'IntegrationDBGate';
const GATE_NAME = 'Integration (database packages)';
const SHARD_LEG_NAME = 'Integration (database packages shard ${{ matrix.shard }})';

/** The matrix `shard: [..]` list of IntegrationDB as an array of strings. */
function matrixShards(workflow) {
  const match = /^ {8}shard: \[([^\]]*)\]$/m.exec(jobText(workflow, 'IntegrationDB'));
  assert.ok(match, 'IntegrationDB has a matrix shard list');
  return match[1]
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
}

function assertDbMatrix(workflow) {
  const text = jobText(workflow, 'IntegrationDB');
  assert.match(
    text,
    /^ {4}strategy:\n {6}fail-fast: false\n {6}matrix:\n/m,
    'matrix, fail-fast off',
  );
  assert.equal(matrixShards(workflow).length, 2, 'two shards');
  assert.equal(/^ {4}name: (.+)$/m.exec(text)?.[1].trim(), SHARD_LEG_NAME, 'the leg name template');
}

function assertShardArgMatchesMatrix(workflow) {
  const steps = stepsOf(workflow, 'IntegrationDB');
  const [make] = runLines(steps[stepIndex(steps, TEST_STEP)]).filter((line) =>
    line.startsWith('make delivery-integration-test-db'),
  );
  assert.ok(make, 'the db make line exists');
  const match = /\bDELIVERY_DB_SHARD=\$\{\{ matrix\.shard \}\}\/(\d+)(?=\s)/.exec(make);
  assert.ok(match, 'DELIVERY_DB_SHARD has the form ${{ matrix.shard }}/M');
  const shards = matrixShards(workflow);
  assert.equal(Number(match[1]), shards.length, 'M equals the matrix shard list length');
  assert.deepEqual(
    shards,
    shards.map((_, index) => String(index + 1)),
    'the matrix shards are exactly 1..M',
  );
  assert.doesNotMatch(
    jobText(workflow, 'IntegrationDB'),
    /^ {8}(include|exclude):/m,
    'the matrix has no include or exclude',
  );
}

function assertLogPathsPerShard(workflow) {
  const steps = stepsOf(workflow, 'IntegrationDB');
  const teeLog = /\| tee "([^"]+)"/.exec(steps[stepIndex(steps, TEST_STEP)])?.[1];
  const checkLog = /--log "([^"]+)"/.exec(steps[stepIndex(steps, SKIP_STEP)])?.[1];
  assert.ok(teeLog?.includes('matrix.shard'), 'the tee path contains matrix.shard');
  assert.ok(checkLog?.includes('matrix.shard'), 'the skip-check --log path contains matrix.shard');
}

function assertGateJob(workflow) {
  const text = jobText(workflow, GATE_JOB);
  assert.equal(/^ {4}name: (.+)$/m.exec(text)?.[1].trim(), GATE_NAME, 'the gate name');
  assert.match(text, /^ {4}needs: \[IntegrationDB\]$/m, 'the gate needs exactly IntegrationDB');
  assert.match(text, /^ {4}if: always\(\)$/m, 'the gate runs even when a shard failed');
  assert.match(text, /^ {4}timeout-minutes: 5$/m, 'the gate has a timeout');
  const steps = stepsOf(workflow, GATE_JOB);
  assert.ok(steps.length >= 3, 'the gate has checkout, node setup and gate steps');
  assert.match(steps[0], /uses: actions\/checkout@[0-9a-f]{40}/, 'checkout is the first step');
  const setup = steps.findIndex((step) => /^ {6}- name: Setup node$/m.test(step));
  assert.ok(setup !== -1, 'the gate has a Setup node step');
  assert.match(steps[setup], NODE_SETUP_SHA, 'setup-node is pinned');
  assert.match(steps[setup], /node-version: '24'/, 'node 24');
  const gate = steps.findIndex(
    (step) => /^ {8}run:/m.test(step) && runLines(step).includes('node scripts/ci-gate.mjs'),
  );
  assert.ok(gate !== -1, 'a step runs node scripts/ci-gate.mjs');
  assert.ok(setup < gate, 'Setup node precedes the gate step');
  assert.equal(
    envOf(steps[gate], 'NEEDS_JSON'),
    '${{ toJSON(needs) }}',
    'NEEDS_JSON comes from toJSON(needs)',
  );
  assert.equal(
    runLines(steps[gate]).length,
    1,
    'the gate step only runs ci-gate.mjs (no inline comparison)',
  );
  assert.ok(existsSync(path.join(ROOT, 'scripts/ci-gate.mjs')), 'the gate script exists');
}

function assertGateNameUnique(workflow) {
  const text = stripComments(workflow);
  const names = [...text.matchAll(/^ {4}name: (.+)$/gm)].map((match) => match[1].trim());
  assert.equal(
    names.filter((name) => name === GATE_NAME).length,
    1,
    'exactly one job is named like the required context',
  );
  assert.notEqual(
    /^ {4}name: (.+)$/m.exec(jobText(workflow, 'IntegrationDB'))?.[1].trim(),
    GATE_NAME,
    'no matrix leg is named like the required context',
  );
}

describe('CI wiring of the sharded database job and its gate', () => {
  it('IntegrationDB is a two-leg matrix with a per-shard leg name', () => {
    assertDbMatrix(WORKFLOW);
  });

  it('control: no matrix, fail-fast on, or a renamed leg fails', () => {
    assertFails(
      assertDbMatrix,
      mutate(
        WORKFLOW,
        '    strategy:\n      fail-fast: false\n      matrix:\n        shard: [1, 2]\n',
        '',
      ),
    );
    assertFails(assertDbMatrix, mutate(WORKFLOW, 'fail-fast: false', 'fail-fast: true'));
    assertFails(
      assertDbMatrix,
      mutate(WORKFLOW, 'name: Integration (database packages shard ', 'name: Database shard '),
    );
  });

  it('DELIVERY_DB_SHARD is ${{ matrix.shard }}/M with M equal to the matrix length', () => {
    assertShardArgMatchesMatrix(WORKFLOW);
  });

  it('control: changing M only, or the arg form, fails', () => {
    assertFails(
      assertShardArgMatchesMatrix,
      mutate(
        WORKFLOW,
        'DELIVERY_DB_SHARD=${{ matrix.shard }}/2',
        'DELIVERY_DB_SHARD=${{ matrix.shard }}/3',
      ),
    );
    assertFails(assertShardArgMatchesMatrix, mutate(WORKFLOW, 'shard: [1, 2]', 'shard: [1, 2, 3]'));
    assertFails(assertShardArgMatchesMatrix, mutate(WORKFLOW, 'shard: [1, 2]', 'shard: [1, 1]'));
    assertFails(
      assertShardArgMatchesMatrix,
      mutate(
        WORKFLOW,
        'shard: [1, 2]\n',
        'shard: [1, 2]\n        include:\n          - shard: 3\n',
      ),
    );
    assertFails(
      assertShardArgMatchesMatrix,
      mutate(WORKFLOW, 'DELIVERY_DB_SHARD=${{ matrix.shard }}/2', 'DELIVERY_DB_SHARD=1/2'),
    );
  });

  it('the tee path and the skip-check --log path both contain matrix.shard', () => {
    assertLogPathsPerShard(WORKFLOW);
  });

  it('control: removing matrix.shard from either occurrence fails', () => {
    const plain = '$RUNNER_TEMP/delivery-db-integration.log';
    assertFails(assertLogPathsPerShard, WORKFLOW.replaceAll(DB_LOG_PATH, plain));
    assertFails(
      assertLogPathsPerShard,
      mutate(WORKFLOW, `| tee "${DB_LOG_PATH}"`, `| tee "${plain}"`),
    );
    assertFails(assertLogPathsPerShard, mutate(WORKFLOW, DB_LOG_ARG, `--log "${plain}"`));
  });

  it('IntegrationDBGate keeps the required name, needs, always() and runs ci-gate.mjs', () => {
    assertGateJob(WORKFLOW);
  });

  it('control: each gate property is pinned', () => {
    const gateAt = WORKFLOW.indexOf('  IntegrationDBGate:\n');
    const head = WORKFLOW.slice(0, gateAt);
    const gate = WORKFLOW.slice(gateAt);
    const withGate = (mutated) => head + mutated;
    assertFails(assertGateJob, withGate(mutate(gate, '    if: always()\n', '')));
    assertFails(
      assertGateJob,
      withGate(mutate(gate, 'needs: [IntegrationDB]', 'needs: [Integration]')),
    );
    assertFails(
      assertGateJob,
      withGate(mutate(gate, 'name: Integration (database packages)', 'name: Gate')),
    );
    assertFails(assertGateJob, withGate(mutate(gate, 'node scripts/ci-gate.mjs', 'echo ok')));
    assertFails(assertGateJob, withGate(mutate(gate, '${{ toJSON(needs) }}', '{}')));
    assertFails(assertGateJob, withGate(mutate(gate, '    timeout-minutes: 5\n', '')));
    const setupBlock =
      "      - name: Setup node\n        uses: actions/setup-node@6044e13b5dc448c55e2357c09f80417699197238 # v6.2.0\n        with:\n          node-version: '24'\n\n";
    assert.ok(gate.includes(setupBlock), 'fixture has the gate setup block');
    assertFails(assertGateJob, withGate(gate.replace(setupBlock, '')));
    const reordered = gate.replace(setupBlock, '').trimEnd() + `\n\n${setupBlock.trimEnd()}\n`;
    assertFails(assertGateJob, withGate(reordered));
    assertFails(assertGateJob, withGate(mutate(gate, "node-version: '24'", "node-version: '20'")));
  });

  it('the gate name equals the required context and no leg is named like it', () => {
    assertGateNameUnique(WORKFLOW);
  });

  it('control: a leg named like the gate, or a missing gate name, fails', () => {
    assertFails(
      assertGateNameUnique,
      mutate(
        WORKFLOW,
        'name: Integration (database packages shard ${{ matrix.shard }}',
        'name: Integration (database packages',
      ),
    );
    assertFails(
      assertGateNameUnique,
      mutate(WORKFLOW, '    name: Integration (database packages)\n', '    name: Gate\n'),
    );
  });
});
