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
const REPLAY_STEP = 'Run docs example replay';
const START_STEP = 'Start local stack';
const HEALTH_WAIT_STEP = 'Wait for delivery-api to be healthy';
const VERIFY_FLAG_ON_STEP = 'Verify delivery-api is flag-on';
const HOLD_RUN_STEP = 'Run hold integration tests (Go + onboard unrouted path)';
const HOLD_OFF_RUN_STEP = 'Run flag-off integration tests';
const DUMP_STEP = 'Dump container state on failure';
const TEARDOWN_STEP = 'Tear down local stack';
const RESTORE_STEP = 'Restore delivery-api to the default';
const DB_LOG_PATH = '$RUNNER_TEMP/delivery-db-integration-shard-${{ matrix.shard }}.log';
const DB_LOG_ARG = `--log "${DB_LOG_PATH}"`;
const DB_MAKE_LINE = `make delivery-integration-test-db DELIVERY_DB_SHARD=\${{ matrix.shard }}/2 DELIVERY_DB_TEST_PARALLEL=4 2>&1 | tee "${DB_LOG_PATH}"`;
const HOLD_OFF_STEP = 'Recreate delivery-api with the hold flag off';
const AUDIT_STEP = 'Audit provisioning-api for missing internal credentials';
const CHECK_INTERVAL_VAR = 'DELIVERY_HEARTBEAT_CHECK_INTERVAL_SECONDS';
const PROVISIONING_WAIT_STEP = 'Wait for provisioning-api to be healthy';
const HOLD_JOB = 'IntegrationHold';
const HOLD_SEQUENCE = [
  START_STEP,
  PROVISIONING_WAIT_STEP,
  HEALTH_WAIT_STEP,
  'Verify delivery-migrate exited cleanly',
  VERIFY_FLAG_ON_STEP,
  HOLD_RUN_STEP,
  HOLD_OFF_STEP,
  HOLD_OFF_RUN_STEP,
  AUDIT_STEP,
  DUMP_STEP,
  TEARDOWN_STEP,
];

/**
 * Per-job constants for the job-parameterised assertions: the delivery-api recreate count, the last
 * test step, the flag-off flag lines, the steps that wait for health and the steps that set the check
 * interval. Integration never recreates delivery-api; IntegrationHold recreates it once, for the
 * flag-off pass.
 */
const JOB_CONTRACT = {
  Integration: {
    recreates: 0,
    lastTestStep: REPLAY_STEP,
    flagLines: [],
    waitSteps: [HEALTH_WAIT_STEP],
    checkIntervalSteps: [START_STEP],
  },
  [HOLD_JOB]: {
    recreates: 1,
    lastTestStep: HOLD_OFF_RUN_STEP,
    // Only the flag-off recreate (Integration has no flag lines at all); the flag-on lines (=1, caps 3 / 20) are asserted by assertHoldVerifyStep.
    flagLines: [[HOLD_OFF_STEP, 'DELIVERY_HOLD_UNROUTED=0']],
    waitSteps: [HEALTH_WAIT_STEP, HOLD_OFF_STEP],
    checkIntervalSteps: [START_STEP, HOLD_OFF_STEP],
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
  for (const job of ['IntegrationDB', 'Integration', HOLD_JOB]) {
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
  // Every recreate carries exactly one flag line, so an emptied table cannot pass vacuously.
  assert.equal(
    flags.length,
    JOB_CONTRACT[jobName].recreates,
    `${jobName}: one flag line per recreate`,
  );
  for (const [name, flag] of flags) {
    const step = steps[stepIndex(steps, name)];
    assert.ok(
      step.indexOf('wait-ready.mjs') < step.indexOf(`grep -qx '${flag}'`) &&
        step.includes(`grep -qx '${flag}'`),
      `${name} asserts ${flag} after wait-ready`,
    );
  }
}

/** Integration keeps no hold-flag assertions; they live in IntegrationHold only. */
function assertNoHoldFlagGrepInIntegration(workflow) {
  assert.doesNotMatch(
    jobText(workflow, 'Integration'),
    /grep -qx '?DELIVERY_HOLD_UNROUTED/,
    'Integration has no DELIVERY_HOLD_UNROUTED flag grep',
  );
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

/** Like assertFails, but the thrown message must contain `expected`, so a control fails for its own reason. */
function assertFailsWith(expected, assertion, ...args) {
  assert.throws(
    () => assertion(...args),
    (error) => error instanceof Error && error.message.includes(expected),
    `the mutated fixture must fail the assertion with: ${expected}`,
  );
}

describe('CI wiring of the onboarding step', () => {
  it('control: a renamed onboarding step fails', () => {
    assertFailsWith(
      `a step is named: ${ONBOARD_STEP}`,
      assertOnboardingBetweenStackAndAudit,
      mutateJobSlice(WORKFLOW, 'Integration', (slice) =>
        mutate(slice, `- name: ${ONBOARD_STEP}`, `- name: ${ONBOARD_STEP} renamed`),
      ),
    );
  });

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

/** The replay step exists (found by name first), runs `make docs-replay`, is shard-1 gated and sits between the stack steps and the audit. */
function assertDocsReplayStep(workflow) {
  const steps = stepsOf(workflow, 'Integration');
  const index = steps.findIndex((step) => nameOf(step) === REPLAY_STEP);
  assert.ok(index !== -1, `the Integration job has the step "${REPLAY_STEP}" (step exists)`);
  assert.equal(keyOf(steps[index], 'if'), STACK_RUN_ONCE_IF, 'the replay step is gated to shard 1');
  assert.deepEqual(
    runLines(steps[index]),
    ['make docs-replay'],
    'the replay step runs exactly make docs-replay',
  );
  assert.ok(
    stepIndex(steps, HEALTH_WAIT_STEP) < index && stepIndex(steps, ONBOARD_STEP) < index,
    'the replay step runs after the stack-up steps and the onboarding test',
  );
  assert.ok(
    index < stepIndex(steps, AUDIT_STEP),
    'the replay step runs before the credential audit',
  );
}

/** The Makefile `docs-replay` recipe exports NOTIFS_DELIVERY_URL from DELIVERY_URL and runs the replay script. */
function assertDocsReplayRecipe(makefile) {
  const start = makefile.indexOf('\ndocs-replay:');
  assert.ok(start !== -1, 'the Makefile has a docs-replay target');
  const recipe = /^\t.*$/m.exec(makefile.slice(start + 1))?.[0];
  assert.ok(recipe, 'the docs-replay target has a recipe line');
  assert.match(
    recipe,
    /NOTIFS_DELIVERY_URL=\$\(DELIVERY_URL\)/,
    'the docs-replay recipe sets NOTIFS_DELIVERY_URL from DELIVERY_URL',
  );
  assert.match(
    recipe,
    /node scripts\/docs-replay\.mjs/,
    'the docs-replay recipe invokes node scripts/docs-replay.mjs',
  );
}

describe('Makefile docs-replay recipe', () => {
  it('sets NOTIFS_DELIVERY_URL and runs the replay script', () => {
    assertDocsReplayRecipe(MAKEFILE);
  });

  it('control: a recipe without the env var or without the script fails', () => {
    assertFailsWith(
      'sets NOTIFS_DELIVERY_URL',
      assertDocsReplayRecipe,
      mutate(
        MAKEFILE,
        'NOTIFS_DELIVERY_URL=$(DELIVERY_URL) node scripts/docs-replay.mjs',
        'node scripts/docs-replay.mjs',
      ),
    );
    assertFailsWith(
      'invokes node scripts/docs-replay.mjs',
      assertDocsReplayRecipe,
      mutate(MAKEFILE, 'node scripts/docs-replay.mjs', 'echo replay'),
    );
  });
});

describe('CI wiring of the docs example replay step', () => {
  const onStack = (transform) => mutateJobSlice(WORKFLOW, 'Integration', transform);
  const block = /      - name: Run docs example replay\n(?:        .*\n|\n)*?(?=      - name:)/;

  it('the replay step is present, gated, runs make docs-replay and precedes the audit', () => {
    assertDocsReplayStep(WORKFLOW);
  });

  it('control: removing the step fails the step-exists assertion', () => {
    assertFailsWith(
      'step exists',
      assertDocsReplayStep,
      onStack((slice) => {
        const match = block.exec(slice);
        assert.ok(match, 'the Integration slice has the replay block');
        return slice.replace(match[0], '');
      }),
    );
  });

  it('control: moving the step after the audit fails', () => {
    assertFailsWith(
      'before the credential audit',
      assertDocsReplayStep,
      onStack((slice) => {
        const match = block.exec(slice);
        assert.ok(match, 'the Integration slice has the replay block');
        const withoutBlock = slice.replace(match[0], '');
        const afterAudit = '      - name: Dump container state on failure';
        assert.ok(withoutBlock.includes(afterAudit), 'the step after the audit is present');
        return withoutBlock.replace(afterAudit, () => `${match[0]}${afterAudit}`);
      }),
    );
  });

  it('control: dropping the shard-1 gate fails', () => {
    assertFailsWith(
      'gated to shard 1',
      assertDocsReplayStep,
      onStack((slice) =>
        mutate(
          slice,
          `      - name: ${REPLAY_STEP}\n        if: ${STACK_RUN_ONCE_IF}\n`,
          `      - name: ${REPLAY_STEP}\n`,
        ),
      ),
    );
  });

  it('control: replacing make docs-replay with an echo fails', () => {
    assertFailsWith(
      'runs exactly make docs-replay',
      assertDocsReplayStep,
      onStack((slice) => mutate(slice, 'run: make docs-replay', 'run: echo docs-replay')),
    );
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
      // An empty table (Integration) has nothing to drop; assertNoHoldFlagGrepInIntegration pins it.
      if (flagLines.length === 0) return;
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
  const holdStart = workflow.indexOf(`  ${HOLD_JOB}:\n`);
  const gateStart = workflow.indexOf('  IntegrationDBGate:\n');
  assert.ok(dbStart !== -1 && stackStart > dbStart, 'IntegrationDB comes before Integration');
  assert.ok(backupStart > stackStart, 'BackupLive is after Integration');
  assert.ok(holdStart > backupStart, 'IntegrationHold is after BackupLive');
  assert.ok(gateStart > holdStart, 'IntegrationDBGate is after IntegrationHold');
  const afterGate = stripComments(workflow.slice(gateStart)).split('\n').slice(1);
  assert.ok(!afterGate.some((line) => /^ {2}\S/.test(line)), 'IntegrationDBGate is the last job');
  const between = stripComments(workflow.slice(dbStart, stackStart)).split('\n').slice(1);
  assert.ok(
    !between.some((line) => /^ {2}\S/.test(line)),
    'no other job key sits between IntegrationDB and Integration',
  );
}

/** The Makefile defaults the hold job's caps must equal (HOLD_TEST_MAX_HELD, HOLD_TEST_MAX_HELD_TOTAL). */
function holdCaps(makefile) {
  const perApp = /^HOLD_TEST_MAX_HELD \?= (\d+)$/m.exec(makefile)?.[1];
  const total = /^HOLD_TEST_MAX_HELD_TOTAL \?= (\d+)$/m.exec(makefile)?.[1];
  assert.ok(perApp && total, 'the Makefile defines both HOLD_TEST_MAX_HELD defaults');
  return { perApp, total };
}

const unquote = (value) => value?.replace(/^"(.*)"$/, '$1');

/** Swap two steps of one job's slice text (a mutation helper). */
function swapSteps(slice, jobName, nameA, nameB) {
  const steps = stepsOf(slice, jobName);
  const stepA = steps[stepIndex(steps, nameA)];
  const stepB = steps[stepIndex(steps, nameB)];
  return slice
    .replace(stepA, () => '\u0000')
    .replace(stepB, () => stepA)
    .replace('\u0000', () => stepB);
}

/** Cut one step out of a job's slice text; returns [sliceWithoutStep, stepText]. */
function cutStep(slice, jobName, name) {
  const steps = stepsOf(slice, jobName);
  const step = steps[stepIndex(steps, name)];
  return [slice.replace(step, () => ''), step];
}

function assertHoldJobHeader(workflow) {
  const text = jobText(workflow, HOLD_JOB);
  assert.equal(
    /^ {4}name: (.+)$/m.exec(text)?.[1].trim(),
    'Integration (hold unrouted)',
    'the hold job reports the new check name',
  );
  assert.match(text, /^ {4}timeout-minutes: 20$/m, 'the hold job has a 20 minute timeout');
}

function assertHoldSequenceOrder(workflow) {
  const names = stepsOf(workflow, HOLD_JOB).map(nameOf);
  let previous = -1;
  for (const name of HOLD_SEQUENCE) {
    const index = names.indexOf(name);
    assert.ok(index !== -1, `${HOLD_JOB} has the step: ${name}`);
    assert.ok(index > previous, `${HOLD_JOB}: ${name} is in sequence order`);
    previous = index;
  }
  const holdSteps = stepsOf(workflow, HOLD_JOB);
  for (const [stepName, target, flag] of [
    [HOLD_RUN_STEP, 'make delivery-integration-test-hold-run', '1'],
    [HOLD_OFF_RUN_STEP, 'make delivery-integration-test-hold-off-run', '0'],
  ]) {
    const step = holdSteps[stepIndex(holdSteps, stepName)];
    assert.ok(runLines(step).includes(target), `${stepName} runs ${target}`);
    assert.equal(
      unquote(envOf(step, 'NOTIFS_DELIVERY_HOLD_UNROUTED')),
      flag,
      `${stepName} sets NOTIFS_DELIVERY_HOLD_UNROUTED to ${flag}`,
    );
  }
  const stackText = jobText(workflow, 'Integration');
  const stackNames = stepsOf(workflow, 'Integration').map(nameOf);
  for (const name of [HOLD_RUN_STEP, HOLD_OFF_STEP, HOLD_OFF_RUN_STEP, VERIFY_FLAG_ON_STEP]) {
    assert.ok(!stackNames.includes(name), `Integration no longer has the step: ${name}`);
  }
  assert.doesNotMatch(
    stackText,
    /delivery-integration-test-hold/,
    'Integration runs neither hold-run nor hold-off-run',
  );
}

function assertHoldVerifyStep(workflow, makefile) {
  const { perApp, total } = holdCaps(makefile);
  const steps = stepsOf(workflow, HOLD_JOB);
  const verify = steps[stepIndex(steps, VERIFY_FLAG_ON_STEP)];
  for (const line of [
    'DELIVERY_HOLD_UNROUTED=1',
    `DELIVERY_MAX_HELD_PER_APP=${perApp}`,
    `DELIVERY_MAX_HELD_TOTAL=${total}`,
  ]) {
    assert.ok(verify.includes(`grep -qx '${line}'`), `the verify step greps -qx ${line}`);
  }
  assert.ok(verify.includes('docker inspect'), 'the verify step inspects the container');
  assert.ok(!verify.includes('|| true'), 'the verify step never swallows a failed grep');
  assert.ok(
    stepIndex(steps, VERIFY_FLAG_ON_STEP) > stepIndex(steps, HEALTH_WAIT_STEP) &&
      stepIndex(steps, VERIFY_FLAG_ON_STEP) > stepIndex(steps, START_STEP) &&
      stepIndex(steps, VERIFY_FLAG_ON_STEP) < stepIndex(steps, HOLD_RUN_STEP),
    'the verify step is after start and waits and before the hold run',
  );
  const start = steps[stepIndex(steps, START_STEP)];
  const holdRun = steps[stepIndex(steps, HOLD_RUN_STEP)];
  assert.equal(unquote(envOf(start, 'DELIVERY_HOLD_UNROUTED')), '1', 'the start env turns hold on');
  assert.equal(unquote(envOf(start, 'DELIVERY_MAX_HELD_PER_APP')), perApp, 'start per-app cap');
  assert.equal(unquote(envOf(start, 'DELIVERY_MAX_HELD_TOTAL')), total, 'start total cap');
  assert.equal(
    unquote(envOf(holdRun, 'NOTIFS_DELIVERY_MAX_HELD')),
    perApp,
    'test-side per-app cap',
  );
  assert.equal(
    unquote(envOf(holdRun, 'NOTIFS_DELIVERY_MAX_HELD_TOTAL')),
    total,
    'test-side total cap',
  );
  const stackNames = stepsOf(workflow, 'Integration').map(nameOf);
  assert.ok(
    !stackNames.includes(VERIFY_FLAG_ON_STEP),
    'the verify step is in IntegrationHold only',
  );
}

function assertAuditAfterTests(workflow, jobName) {
  const steps = stepsOf(workflow, jobName);
  const audit = stepIndex(steps, AUDIT_STEP);
  assert.ok(
    stepIndex(steps, JOB_CONTRACT[jobName].lastTestStep) < audit,
    `${jobName}: the audit comes after the last test step`,
  );
  assert.ok(audit < stepIndex(steps, TEARDOWN_STEP), `${jobName}: the audit comes before teardown`);
  assert.ok(
    runLines(steps[audit]).some((line) => /\| node scripts\/credential-audit\.mjs$/.test(line)),
    `${jobName}: the audit pipes provisioning-api logs into credential-audit.mjs`,
  );
  assert.ok(
    runLines(steps[audit]).includes('set -o pipefail'),
    `${jobName}: the audit step sets pipefail`,
  );
}

function assertJobCleanupAndIndependence(workflow, jobName) {
  assert.ok(!/^ {4}needs:/m.test(jobText(workflow, jobName)), `${jobName} has no needs`);
  const steps = stepsOf(workflow, jobName);
  const dump = stepIndex(steps, DUMP_STEP);
  const teardown = stepIndex(steps, TEARDOWN_STEP);
  assert.equal(keyOf(steps[dump], 'if'), 'failure()', `${jobName}: the dump runs on failure`);
  assert.equal(dump, steps.length - 2, `${jobName}: the dump is second to last`);
  assert.equal(teardown, steps.length - 1, `${jobName}: teardown is last`);
  assert.equal(keyOf(steps[teardown], 'if'), 'always()', `${jobName}: teardown runs always`);
  assert.match(steps[teardown], /\bdown -v\b/, `${jobName}: teardown removes volumes`);
}

describe('CI wiring of the hold job', () => {
  it('Integration has no hold-flag grep', () => {
    assertNoHoldFlagGrepInIntegration(WORKFLOW);
  });

  it('control: a hold-flag grep injected into Integration fails', () => {
    assertFailsWith(
      'Integration has no DELIVERY_HOLD_UNROUTED flag grep',
      assertNoHoldFlagGrepInIntegration,
      mutateJobSlice(WORKFLOW, 'Integration', (slice) =>
        mutate(
          slice,
          '      - name: Audit provisioning-api',
          "      - name: Verify flag\n        run: docker inspect x | grep -qx 'DELIVERY_HOLD_UNROUTED=0'\n\n      - name: Audit provisioning-api",
        ),
      ),
    );
  });

  it('IntegrationHold reports the hold check name with a timeout', () => {
    assertHoldJobHeader(WORKFLOW);
  });

  it('control: a renamed hold job or a missing timeout fails', () => {
    assertFails(
      assertHoldJobHeader,
      mutateJobSlice(WORKFLOW, HOLD_JOB, (slice) =>
        mutate(slice, 'name: Integration (hold unrouted)', 'name: Integration (hold)'),
      ),
    );
    assertFails(
      assertHoldJobHeader,
      mutateJobSlice(WORKFLOW, HOLD_JOB, (slice) => mutate(slice, '    timeout-minutes: 20\n', '')),
    );
  });

  it('runs start, waits, verify, hold-run, flag-off recreate, hold-off-run, audit, dump, teardown in order and Integration has none of the hold runs', () => {
    assertHoldSequenceOrder(WORKFLOW);
  });

  it('control: swapping the flag-off recreate and the hold run fails', () => {
    assertFails(
      assertHoldSequenceOrder,
      mutateJobSlice(WORKFLOW, HOLD_JOB, (slice) =>
        swapSteps(slice, HOLD_JOB, HOLD_OFF_STEP, HOLD_RUN_STEP),
      ),
    );
  });

  it('control: a changed hold-step flag value or make target fails', () => {
    const mutants = [
      ['NOTIFS_DELIVERY_HOLD_UNROUTED: "1"', 'NOTIFS_DELIVERY_HOLD_UNROUTED: "0"', HOLD_RUN_STEP],
      [
        'NOTIFS_DELIVERY_HOLD_UNROUTED: "0"',
        'NOTIFS_DELIVERY_HOLD_UNROUTED: "1"',
        HOLD_OFF_RUN_STEP,
      ],
      ['make delivery-integration-test-hold-run', 'true', HOLD_RUN_STEP],
      ['make delivery-integration-test-hold-off-run', 'true', HOLD_OFF_RUN_STEP],
    ];
    for (const [from, to, stepName] of mutants) {
      assertFailsWith(
        stepName,
        assertHoldSequenceOrder,
        mutateJobSlice(WORKFLOW, HOLD_JOB, (slice) => mutate(slice, from, to)),
      );
    }
  });

  it('control: a hold run left in Integration fails', () => {
    assertFails(
      assertHoldSequenceOrder,
      mutateJobSlice(WORKFLOW, 'Integration', (slice) =>
        mutate(
          slice,
          '      - name: Audit provisioning-api',
          '      - name: Run flag-off integration tests\n        run: make delivery-integration-test-hold-off-run\n\n      - name: Audit provisioning-api',
        ),
      ),
    );
  });

  it('the flag-on verify step greps the flag and both caps, in order, and the caps equal the Makefile defaults', () => {
    assertHoldVerifyStep(WORKFLOW, MAKEFILE);
  });

  it('control: dropping a grep, moving the verify step, or a one-sided cap change fails', () => {
    for (const line of [
      'DELIVERY_HOLD_UNROUTED=1',
      'DELIVERY_MAX_HELD_PER_APP=3',
      'DELIVERY_MAX_HELD_TOTAL=20',
    ]) {
      assertFails(
        assertHoldVerifyStep,
        mutateJobSlice(WORKFLOW, HOLD_JOB, (slice) => mutate(slice, `grep -qx '${line}'`, 'true')),
        MAKEFILE,
      );
    }
    assertFails(
      assertHoldVerifyStep,
      mutateJobSlice(WORKFLOW, HOLD_JOB, (slice) =>
        swapSteps(slice, HOLD_JOB, VERIFY_FLAG_ON_STEP, HOLD_RUN_STEP),
      ),
      MAKEFILE,
    );
    const oneSided = [
      ['DELIVERY_MAX_HELD_PER_APP: "3"', 'DELIVERY_MAX_HELD_PER_APP: "4"'],
      ["grep -qx 'DELIVERY_MAX_HELD_TOTAL=20'", "grep -qx 'DELIVERY_MAX_HELD_TOTAL=21'"],
      ["grep -qx 'DELIVERY_MAX_HELD_PER_APP=3'", "grep -qx 'DELIVERY_MAX_HELD_PER_APP=4'"],
      ['DELIVERY_MAX_HELD_TOTAL: "20"', 'DELIVERY_MAX_HELD_TOTAL: "21"'],
      ['NOTIFS_DELIVERY_MAX_HELD: "3"', 'NOTIFS_DELIVERY_MAX_HELD: "4"'],
      ['NOTIFS_DELIVERY_MAX_HELD_TOTAL: "20"', 'NOTIFS_DELIVERY_MAX_HELD_TOTAL: "21"'],
    ];
    for (const [from, to] of oneSided) {
      assertFails(
        assertHoldVerifyStep,
        mutateJobSlice(WORKFLOW, HOLD_JOB, (slice) => mutate(slice, from, to)),
        MAKEFILE,
      );
    }
    assertFails(
      assertHoldVerifyStep,
      WORKFLOW,
      mutate(MAKEFILE, 'HOLD_TEST_MAX_HELD ?= 3', 'HOLD_TEST_MAX_HELD ?= 4'),
    );
    assertFails(
      assertHoldVerifyStep,
      WORKFLOW,
      mutate(MAKEFILE, 'HOLD_TEST_MAX_HELD_TOTAL ?= 20', 'HOLD_TEST_MAX_HELD_TOTAL ?= 21'),
    );
  });

  it('control: a verify step in Integration fails', () => {
    assertFails(
      assertHoldVerifyStep,
      mutateJobSlice(WORKFLOW, 'Integration', (slice) =>
        mutate(
          slice,
          '      - name: Audit provisioning-api',
          `      - name: ${VERIFY_FLAG_ON_STEP}\n        run: "true"\n\n      - name: Audit provisioning-api`,
        ),
      ),
      MAKEFILE,
    );
  });

  for (const jobName of Object.keys(JOB_CONTRACT)) {
    it(`${jobName}: the credential audit runs after the last test step and before teardown`, () => {
      assertAuditAfterTests(WORKFLOW, jobName);
    });

    it(`control: ${jobName}: a missing audit or one before the last test step fails`, () => {
      assertFails(
        assertAuditAfterTests,
        mutateJobSlice(WORKFLOW, jobName, (slice) => cutStep(slice, jobName, AUDIT_STEP)[0]),
        jobName,
      );
      assertFails(
        assertAuditAfterTests,
        mutateJobSlice(WORKFLOW, jobName, (slice) =>
          mutate(
            slice,
            '          set -o pipefail\n          docker compose',
            '          docker compose',
          ),
        ),
        jobName,
      );
      const { lastTestStep } = JOB_CONTRACT[jobName];
      assertFails(
        assertAuditAfterTests,
        mutateJobSlice(WORKFLOW, jobName, (slice) =>
          swapSteps(slice, jobName, AUDIT_STEP, lastTestStep),
        ),
        jobName,
      );
    });

    it(`${jobName}: has no needs, dumps on failure second to last and tears down last with always() and down -v`, () => {
      assertJobCleanupAndIndependence(WORKFLOW, jobName);
    });

    it(`control: ${jobName}: needs, a changed dump or teardown condition, a missing -v or a trailing step fails`, () => {
      const mutants = [
        (slice) =>
          mutate(
            slice,
            '    runs-on: ubuntu-latest\n',
            '    runs-on: ubuntu-latest\n    needs: [IntegrationDB]\n',
          ),
        (slice) => mutate(slice, 'if: failure()', 'if: always()'),
        (slice) => mutate(slice, 'if: always()', 'if: success()'),
        (slice) => mutate(slice, 'down -v', 'down'),
        (slice) => {
          const [without, audit] = cutStep(slice, jobName, AUDIT_STEP);
          return `${without.trimEnd()}\n\n${audit}\n`;
        },
      ];
      for (const transform of mutants) {
        assertFails(
          assertJobCleanupAndIndependence,
          mutateJobSlice(WORKFLOW, jobName, transform),
          jobName,
        );
      }
    });
  }
});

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

  it('jobs are ordered IntegrationDB, Integration, BackupLive, IntegrationHold, IntegrationDBGate with nothing between the first two', () => {
    assertJobOrder(WORKFLOW);
  });

  it('control: moving IntegrationHold before BackupLive or after the gate fails', () => {
    const holdAt = WORKFLOW.indexOf('  # The hold and hold-off sequence');
    const gateAt = WORKFLOW.indexOf('  # Reports the required `Integration` check once');
    assert.ok(holdAt !== -1 && gateAt > holdAt, 'fixture has the hold block before the gate block');
    const holdBlock = WORKFLOW.slice(holdAt, gateAt);
    const without = WORKFLOW.slice(0, holdAt) + WORKFLOW.slice(gateAt);
    assertFails(assertJobOrder, mutate(without, '  BackupLive:\n', `${holdBlock}  BackupLive:\n`));
    assertFails(assertJobOrder, `${without}\n${holdBlock}`);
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

const STACK_JOB = 'Integration';
const STACK_GATE_JOB = 'IntegrationGate';
const STACK_GATE_NAME = 'Integration';
const STACK_LEG_NAME = 'Integration (stack shard ${{ matrix.shard }})';
const STACK_GO_STEP = 'Run Go integration tests';
const STACK_RUN_ONCE_STEPS = [STACK_GO_STEP, ONBOARD_STEP, REPLAY_STEP];
const STACK_RUN_ONCE_IF = 'matrix.shard == 1';
const STACK_GATE_ANCHOR =
  '  # Reports the required `Integration` check once every stack shard passed';
const DB_GATE_ANCHOR = '  # Reports the required `Integration (database packages)`';

/** The matrix `shard: [..]` list of the stack job as an array of strings. */
function stackMatrixShards(workflow) {
  const match = /^ {8}shard: \[([^\]]*)\]$/m.exec(jobText(workflow, STACK_JOB));
  assert.ok(match, 'the Integration stack job has a matrix shard list');
  return match[1]
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
}

function assertStackMatrix(workflow) {
  const text = jobText(workflow, STACK_JOB);
  assert.match(
    text,
    /^ {4}strategy:\n {6}fail-fast: false\n {6}matrix:\n/m,
    'the Integration stack job is a matrix with fail-fast off',
  );
  assert.equal(stackMatrixShards(workflow).length, 2, 'the Integration stack job has two shards');
  assert.equal(
    /^ {4}name: (.+)$/m.exec(text)?.[1].trim(),
    STACK_LEG_NAME,
    'the Integration stack job leg name template',
  );
}

function assertStackShardEnvMatchesMatrix(workflow) {
  const steps = stepsOf(workflow, STACK_JOB);
  const shardEnv = envOf(steps[stepIndex(steps, STACK_TEST_STEP)], 'DELIVERY_STACK_SHARD');
  const match = /^\$\{\{ matrix\.shard \}\}\/(\d+)$/.exec(shardEnv ?? '');
  assert.ok(
    match,
    'the Integration stack job DELIVERY_STACK_SHARD has the form ${{ matrix.shard }}/M',
  );
  const shards = stackMatrixShards(workflow);
  assert.equal(
    Number(match[1]),
    shards.length,
    'the Integration stack job DELIVERY_STACK_SHARD M equals the matrix shard list length',
  );
  assert.deepEqual(
    shards,
    shards.map((_, index) => String(index + 1)),
    'the Integration stack job matrix shards are exactly 1..M',
  );
  assert.doesNotMatch(
    jobText(workflow, STACK_JOB),
    /^ {8}(include|exclude):/m,
    'the Integration stack job matrix has no include or exclude',
  );
}

/** Only the run-once steps carry `if: matrix.shard == 1`; dump and teardown keep failure() / always(); nothing else has an `if`. */
function assertStackStepIfs(workflow) {
  const expected = new Map([
    ...STACK_RUN_ONCE_STEPS.map((name) => [name, STACK_RUN_ONCE_IF]),
    [DUMP_STEP, 'failure()'],
    [TEARDOWN_STEP, 'always()'],
  ]);
  for (const step of stepsOf(workflow, STACK_JOB)) {
    const name = nameOf(step);
    assert.equal(
      keyOf(step, 'if'),
      expected.get(name),
      `the Integration stack job step "${name}" has the expected if`,
    );
  }
  const names = stepsOf(workflow, STACK_JOB).map(nameOf);
  for (const name of expected.keys()) {
    assert.ok(names.includes(name), `the Integration stack job has the step: ${name}`);
  }
  assert.ok(
    names.includes(AUDIT_STEP),
    'the Integration stack job keeps the credential audit in every leg',
  );
}

function assertStackGateJob(workflow) {
  const text = jobText(workflow, STACK_GATE_JOB);
  assert.equal(
    /^ {4}name: (.+)$/m.exec(text)?.[1].trim(),
    STACK_GATE_NAME,
    'the IntegrationGate name is the required Integration context',
  );
  assert.match(text, /^ {4}needs: \[Integration\]$/m, 'IntegrationGate needs exactly Integration');
  assert.match(
    text,
    /^ {4}if: always\(\)$/m,
    'IntegrationGate runs even when a stack shard failed',
  );
  assert.match(text, /^ {4}timeout-minutes: 5$/m, 'IntegrationGate has a timeout');
  const steps = stepsOf(workflow, STACK_GATE_JOB);
  assert.ok(steps.length >= 3, 'IntegrationGate has checkout, node setup and gate steps');
  assert.match(
    steps[0],
    /uses: actions\/checkout@[0-9a-f]{40}/,
    'IntegrationGate checks out first',
  );
  const setup = steps.findIndex((step) => /^ {6}- name: Setup node$/m.test(step));
  assert.ok(setup !== -1, 'IntegrationGate has a Setup node step');
  assert.match(steps[setup], NODE_SETUP_SHA, 'IntegrationGate setup-node is pinned');
  assert.match(steps[setup], /node-version: '24'/, 'IntegrationGate uses node 24');
  const gate = steps.findIndex(
    (step) => /^ {8}run:/m.test(step) && runLines(step).includes('node scripts/ci-gate.mjs'),
  );
  assert.ok(gate !== -1, 'IntegrationGate has a step that runs node scripts/ci-gate.mjs');
  assert.ok(setup < gate, 'IntegrationGate Setup node precedes the gate step');
  assert.equal(
    envOf(steps[gate], 'NEEDS_JSON'),
    '${{ toJSON(needs) }}',
    'IntegrationGate NEEDS_JSON comes from toJSON(needs)',
  );
  assert.equal(runLines(steps[gate]).length, 1, 'IntegrationGate only runs ci-gate.mjs');
  assert.ok(existsSync(path.join(ROOT, 'scripts/ci-gate.mjs')), 'the gate script exists');
}

function assertStackGateNameUnique(workflow) {
  const names = [...stripComments(workflow).matchAll(/^ {4}name: (.+)$/gm)].map((match) =>
    match[1].trim(),
  );
  assert.notEqual(
    /^ {4}name: (.+)$/m.exec(jobText(workflow, STACK_JOB))?.[1].trim(),
    STACK_GATE_NAME,
    'no Integration stack leg is named like the required Integration context',
  );
  assert.equal(
    names.filter((name) => name === STACK_GATE_NAME).length,
    1,
    'exactly one job is named Integration (the IntegrationGate)',
  );
}

/** Only the two gates have `needs:`, each on exactly its own matrix job. */
function assertOnlyGatesHaveNeeds(workflow) {
  const expected = new Map([
    [STACK_GATE_JOB, '[Integration]'],
    [GATE_JOB, '[IntegrationDB]'],
  ]);
  const text = stripComments(workflow);
  const jobsAt = text.indexOf('\njobs:\n');
  assert.ok(jobsAt !== -1, 'the workflow has a jobs block');
  const jobIds = [...text.slice(jobsAt).matchAll(/^ {2}([\w-]+):$/gm)].map((match) => match[1]);
  for (const id of [
    'IntegrationDB',
    STACK_JOB,
    'BackupLive',
    HOLD_JOB,
    STACK_GATE_JOB,
    'IntegrationDBGate',
  ]) {
    assert.ok(jobIds.includes(id), `the workflow has job ${id}`);
  }
  for (const id of jobIds) {
    assert.doesNotMatch(
      jobText(workflow, id),
      /^ {4}needs:\s*$/m,
      `job ${id} uses inline needs (block-form needs is not allowed here)`,
    );
    assert.equal(
      /^ {4}needs: (.+)$/m.exec(jobText(workflow, id))?.[1].trim(),
      expected.get(id),
      `job ${id} has the expected needs (only IntegrationGate and IntegrationDBGate have any)`,
    );
  }
}

function assertStackGateOrder(workflow) {
  const holdStart = workflow.indexOf(`  ${HOLD_JOB}:\n`);
  const stackGateStart = workflow.indexOf(`  ${STACK_GATE_JOB}:\n`);
  const dbGateStart = workflow.indexOf('  IntegrationDBGate:\n');
  assert.ok(
    holdStart !== -1 && stackGateStart > holdStart,
    'IntegrationGate is after IntegrationHold',
  );
  assert.ok(dbGateStart > stackGateStart, 'IntegrationDBGate is after IntegrationGate');
}

describe('CI wiring of the sharded stack job and its gate', () => {
  it('Integration is a two-leg matrix with a per-shard leg name', () => {
    assertStackMatrix(WORKFLOW);
  });

  it('control: no matrix, fail-fast on, a renamed leg or a third shard fails', () => {
    const onStack = (transform) => mutateJobSlice(WORKFLOW, STACK_JOB, transform);
    assertFailsWith(
      'is a matrix with fail-fast off',
      assertStackMatrix,
      onStack((slice) =>
        mutate(
          slice,
          '    strategy:\n      fail-fast: false\n      matrix:\n        shard: [1, 2]\n',
          '',
        ),
      ),
    );
    assertFailsWith(
      'fail-fast off',
      assertStackMatrix,
      onStack((slice) => mutate(slice, 'fail-fast: false', 'fail-fast: true')),
    );
    assertFailsWith(
      'leg name template',
      assertStackMatrix,
      onStack((slice) => mutate(slice, 'name: Integration (stack shard ', 'name: Stack shard ')),
    );
    assertFailsWith(
      'two shards',
      assertStackMatrix,
      onStack((slice) => mutate(slice, 'shard: [1, 2]', 'shard: [1, 2, 3]')),
    );
  });

  it('DELIVERY_STACK_SHARD is ${{ matrix.shard }}/M with M equal to the matrix length', () => {
    assertStackShardEnvMatchesMatrix(WORKFLOW);
  });

  it('control: changing M only, the env form or the matrix list fails', () => {
    const onStack = (transform) => mutateJobSlice(WORKFLOW, STACK_JOB, transform);
    const env = 'DELIVERY_STACK_SHARD: ${{ matrix.shard }}/2';
    assertFailsWith(
      'equals the matrix shard list length',
      assertStackShardEnvMatchesMatrix,
      onStack((slice) => mutate(slice, env, 'DELIVERY_STACK_SHARD: ${{ matrix.shard }}/3')),
    );
    assertFailsWith(
      'equals the matrix shard list length',
      assertStackShardEnvMatchesMatrix,
      onStack((slice) => mutate(slice, 'shard: [1, 2]', 'shard: [1, 2, 3]')),
    );
    assertFailsWith(
      'exactly 1..M',
      assertStackShardEnvMatchesMatrix,
      onStack((slice) => mutate(slice, 'shard: [1, 2]', 'shard: [1, 1]')),
    );
    assertFailsWith(
      'no include or exclude',
      assertStackShardEnvMatchesMatrix,
      onStack((slice) =>
        mutate(slice, 'shard: [1, 2]\n', 'shard: [1, 2]\n        include:\n          - shard: 3\n'),
      ),
    );
    assertFailsWith(
      'the form',
      assertStackShardEnvMatchesMatrix,
      onStack((slice) => mutate(slice, env, 'DELIVERY_STACK_SHARD: 1/2')),
    );
    assertFailsWith(
      'the form',
      assertStackShardEnvMatchesMatrix,
      onStack((slice) => mutate(slice, `          ${env}\n`, '')),
    );
  });

  it('only the run-once steps and dump/teardown have a step-level if', () => {
    assertStackStepIfs(WORKFLOW);
  });

  it('control: a run-once step without its if, or an extra if, fails', () => {
    const onStack = (transform) => mutateJobSlice(WORKFLOW, STACK_JOB, transform);
    const ifLine = `        if: ${STACK_RUN_ONCE_IF}\n`;
    for (const name of STACK_RUN_ONCE_STEPS) {
      assertFailsWith(
        `step "${name}" has the expected if`,
        assertStackStepIfs,
        onStack((slice) =>
          mutate(slice, `      - name: ${name}\n${ifLine}`, `      - name: ${name}\n`),
        ),
      );
    }
    assertFailsWith(
      'step "Verify delivery-migrate exited cleanly" has the expected if',
      assertStackStepIfs,
      onStack((slice) =>
        mutate(
          slice,
          '      - name: Verify delivery-migrate exited cleanly\n',
          '      - name: Verify delivery-migrate exited cleanly\n        if: success()\n',
        ),
      ),
    );
    assertFailsWith(
      `step "${DUMP_STEP}" has the expected if`,
      assertStackStepIfs,
      onStack((slice) => mutate(slice, 'if: failure()', 'if: always()')),
    );
    assertFailsWith(
      'keeps the credential audit',
      assertStackStepIfs,
      onStack((slice) => mutate(slice, `name: ${AUDIT_STEP}`, 'name: Audit')),
    );
  });

  it('IntegrationGate keeps the required name, needs, always() and runs ci-gate.mjs', () => {
    assertStackGateJob(WORKFLOW);
  });

  it('control: each IntegrationGate property is pinned', () => {
    const onGate = (transform) => mutateJobSlice(WORKFLOW, STACK_GATE_JOB, transform);
    assertFailsWith(
      'runs even when a stack shard failed',
      assertStackGateJob,
      onGate((slice) => mutate(slice, '    if: always()\n', '')),
    );
    assertFailsWith(
      'needs exactly Integration',
      assertStackGateJob,
      onGate((slice) => mutate(slice, '    needs: [Integration]\n', '')),
    );
    assertFailsWith(
      'needs exactly Integration',
      assertStackGateJob,
      onGate((slice) => mutate(slice, 'needs: [Integration]', 'needs: [IntegrationDB]')),
    );
    assertFailsWith(
      'required Integration context',
      assertStackGateJob,
      onGate((slice) => mutate(slice, '    name: Integration\n', '    name: Gate\n')),
    );
    assertFailsWith(
      'runs node scripts/ci-gate.mjs',
      assertStackGateJob,
      onGate((slice) => mutate(slice, 'node scripts/ci-gate.mjs', 'echo ok')),
    );
    assertFailsWith(
      'NEEDS_JSON',
      assertStackGateJob,
      onGate((slice) => mutate(slice, '          NEEDS_JSON: ${{ toJSON(needs) }}\n', '')),
    );
    assertFailsWith(
      'has a timeout',
      assertStackGateJob,
      onGate((slice) => mutate(slice, '    timeout-minutes: 5\n', '')),
    );
    assertFailsWith(
      'has a Setup node step',
      assertStackGateJob,
      onGate((slice) => mutate(slice, 'name: Setup node', 'name: Setup runtime')),
    );
    assertFailsWith(
      'uses node 24',
      assertStackGateJob,
      onGate((slice) => mutate(slice, "node-version: '24'", "node-version: '20'")),
    );
    assertFailsWith(
      'only runs ci-gate.mjs',
      assertStackGateJob,
      onGate((slice) =>
        mutate(
          slice,
          '        run: node scripts/ci-gate.mjs\n',
          '        run: |\n          node scripts/ci-gate.mjs\n          echo x\n',
        ),
      ),
    );
    assertFailsWith(
      'checks out first',
      assertStackGateJob,
      onGate((slice) =>
        mutate(slice, /actions\/checkout@[0-9a-f]{40}/.exec(slice)[0], 'actions/checkout@v6'),
      ),
    );
    assertFailsWith(
      'setup-node is pinned',
      assertStackGateJob,
      onGate((slice) =>
        mutate(slice, /actions\/setup-node@[0-9a-f]{40}/.exec(slice)[0], 'actions/setup-node@v6'),
      ),
    );
    assertFailsWith(
      'precedes the gate step',
      assertStackGateJob,
      onGate((slice) => {
        const setupAt = slice.indexOf('      - name: Setup node\n');
        const gateAt = slice.indexOf('      - name: Check every stack shard passed\n');
        assert.ok(setupAt !== -1 && gateAt > setupAt, 'fixture has setup before the gate step');
        return `${slice.slice(0, setupAt)}${slice.slice(gateAt).trimEnd()}\n\n${slice.slice(setupAt, gateAt).trimEnd()}\n`;
      }),
    );
  });

  it('the IntegrationGate name is unique and no stack leg is named like it', () => {
    assertStackGateNameUnique(WORKFLOW);
  });

  it('control: a leg or a second job named Integration, or a renamed gate, fails', () => {
    assertFailsWith(
      'no Integration stack leg is named',
      assertStackGateNameUnique,
      mutateJobSlice(WORKFLOW, STACK_JOB, (slice) =>
        mutate(slice, 'name: Integration (stack shard ${{ matrix.shard }})', 'name: Integration'),
      ),
    );
    assertFailsWith(
      'exactly one job is named Integration',
      assertStackGateNameUnique,
      `${stripComments(WORKFLOW)}\n  Extra:\n    name: Integration\n    runs-on: ubuntu-latest\n`,
    );
    assertFailsWith(
      'exactly one job is named Integration',
      assertStackGateNameUnique,
      mutateJobSlice(WORKFLOW, STACK_GATE_JOB, (slice) =>
        mutate(slice, '    name: Integration\n', '    name: Gate\n'),
      ),
    );
  });

  it('only IntegrationGate needs Integration, IntegrationDBGate keeps needs IntegrationDB, no other job has needs', () => {
    assertOnlyGatesHaveNeeds(WORKFLOW);
  });

  it('control: a changed or extra needs fails', () => {
    assertFailsWith(
      'job IntegrationDBGate has the expected needs',
      assertOnlyGatesHaveNeeds,
      mutateJobSlice(WORKFLOW, 'IntegrationDBGate', (slice) =>
        mutate(slice, 'needs: [IntegrationDB]', 'needs: [IntegrationDB, Integration]'),
      ),
    );
    assertFailsWith(
      'job IntegrationGate has the expected needs',
      assertOnlyGatesHaveNeeds,
      mutateJobSlice(WORKFLOW, STACK_GATE_JOB, (slice) =>
        mutate(slice, '    needs: [Integration]\n', ''),
      ),
    );
    for (const id of ['IntegrationDB', STACK_JOB, 'BackupLive', HOLD_JOB]) {
      assertFailsWith(
        `job ${id} has the expected needs`,
        assertOnlyGatesHaveNeeds,
        mutateJobSlice(WORKFLOW, id, (slice) =>
          mutate(
            slice,
            '    runs-on: ubuntu-latest\n',
            '    runs-on: ubuntu-latest\n    needs: [Integration]\n',
          ),
        ),
      );
    }
  });

  it('jobs end IntegrationHold, IntegrationGate, IntegrationDBGate', () => {
    assertStackGateOrder(WORKFLOW);
  });

  it('control: moving IntegrationGate before IntegrationHold or after IntegrationDBGate fails', () => {
    const gateAt = WORKFLOW.indexOf(STACK_GATE_ANCHOR);
    const dbGateAt = WORKFLOW.indexOf(DB_GATE_ANCHOR);
    assert.ok(
      gateAt !== -1 && dbGateAt > gateAt,
      'fixture has the stack gate block before the database gate block',
    );
    const gateBlock = WORKFLOW.slice(gateAt, dbGateAt);
    const without = WORKFLOW.slice(0, gateAt) + WORKFLOW.slice(dbGateAt);
    assertFailsWith(
      'IntegrationGate is after IntegrationHold',
      assertStackGateOrder,
      mutate(
        without,
        '  # The hold and hold-off sequence',
        `${gateBlock}  # The hold and hold-off sequence`,
      ),
    );
    assertFailsWith(
      'IntegrationDBGate is after IntegrationGate',
      assertStackGateOrder,
      `${without}\n${gateBlock}`,
    );
  });
});

const BUILD_STEP = 'Build stack images';
const BUILD_RUN =
  'docker compose --project-directory . -f docker-compose.yml build --progress=plain';
const UP_RUN = 'docker compose --project-directory . -f docker-compose.yml up -d';
const RECREATE_RUN =
  'docker compose --project-directory . -f docker-compose.yml up -d --build delivery-api';

/**
 * The stack start is split (faster-ci-round-3 Step 7): a parallel `build --progress=plain` step, then
 * `up -d` with no `--build` (it reuses the images just built, same project and tags), which keeps the
 * check-interval env. The IntegrationHold flag-off recreate keeps `--build` with the base file only.
 */
function assertBuildThenStart(workflow, jobName) {
  const steps = stepsOf(workflow, jobName);
  const build = stepIndex(steps, BUILD_STEP);
  const start = stepIndex(steps, START_STEP);
  assert.equal(build + 1, start, `${jobName}: ${BUILD_STEP} directly precedes ${START_STEP}`);
  assert.deepEqual(runLines(steps[build]), [BUILD_RUN], `${jobName}: build command shape`);
  assert.deepEqual(runLines(steps[start]), [UP_RUN], `${jobName}: up -d has no --build`);
  assert.doesNotMatch(
    steps[build],
    new RegExp(CHECK_INTERVAL_VAR),
    `${jobName}: the build step does not carry the check-interval env`,
  );
  assert.match(
    steps[start],
    new RegExp(`^ {10}${CHECK_INTERVAL_VAR}: "2"$`, 'm'),
    `${jobName}: the up step keeps the check-interval env`,
  );
}

function assertHoldRecreateShape(workflow) {
  const steps = stepsOf(workflow, HOLD_JOB);
  assert.deepEqual(
    runLines(steps[stepIndex(steps, HOLD_OFF_STEP)]).filter((line) =>
      line.startsWith('docker compose'),
    ),
    [RECREATE_RUN],
    `${HOLD_JOB}: the flag-off recreate keeps --build with the base file only`,
  );
}

const REMINDERS_JOB = 'IntegrationReminders';
const REMINDERS_ON_STEP = 'Run reminders loop flag-on test';
const REMINDERS_OFF_RECREATE_STEP = 'Recreate delivery-api with the reminders loop off';
const REMINDERS_OFF_STEP = 'Run reminders loop flag-off test';
const REMINDERS_VERIFY_STEP = 'Verify delivery-api has the reminders loop on';
const REMINDERS_DUMP_STEP = 'Dump container state on failure';
const REMINDERS_TEARDOWN_STEP = 'Tear down local stack';
const REMINDERS_SEQUENCE = [
  START_STEP,
  PROVISIONING_WAIT_STEP,
  HEALTH_WAIT_STEP,
  'Verify delivery-migrate exited cleanly',
  REMINDERS_VERIFY_STEP,
  REMINDERS_ON_STEP,
  REMINDERS_OFF_RECREATE_STEP,
  REMINDERS_OFF_STEP,
  DUMP_STEP,
  TEARDOWN_STEP,
];

function assertRemindersJob(workflow, makefile) {
  const text = jobText(workflow, REMINDERS_JOB);
  assert.equal(
    /^ {4}name: (.+)$/m.exec(text)?.[1].trim(),
    'Integration (reminders)',
    'the reminders job reports its own check name',
  );
  assert.match(text, /^ {4}timeout-minutes: 20$/m, 'the reminders job has a 20 minute timeout');
  assertJobCleanupAndIndependence(workflow, REMINDERS_JOB);
  const steps = stepsOf(workflow, REMINDERS_JOB);
  const names = steps.map(nameOf);
  let previous = -1;
  for (const name of REMINDERS_SEQUENCE) {
    const index = names.indexOf(name);
    assert.ok(index !== -1, `${REMINDERS_JOB} has the step: ${name}`);
    assert.ok(index > previous, `${REMINDERS_JOB}: ${name} is in sequence order`);
    previous = index;
  }
  const tick = /^REMINDERS_TEST_TICK_SECONDS \?= (\d+)$/m.exec(makefile)?.[1];
  assert.ok(tick, 'the Makefile defines REMINDERS_TEST_TICK_SECONDS');
  const start = steps[stepIndex(steps, START_STEP)];
  assert.equal(
    unquote(envOf(start, 'DELIVERY_REMINDERS_ENABLED')),
    '1',
    'the start turns the loop on',
  );
  assert.equal(unquote(envOf(start, 'DELIVERY_REMINDERS_TICK_SECONDS')), tick, 'start tick');
  // The flag-on run needs the test-sink receiver: every compose call that builds, starts, dumps or tears down the
  // stack layers the overlay.
  for (const stepName of [BUILD_STEP, START_STEP, REMINDERS_DUMP_STEP, REMINDERS_TEARDOWN_STEP]) {
    const step = steps[stepIndex(steps, stepName)];
    assert.ok(
      step.includes('-f docker-compose.yml -f docker-compose.testsinks.yml'),
      `${stepName} layers docker-compose.testsinks.yml over docker-compose.yml`,
    );
    assert.ok(
      !/-f docker-compose\.yml(?! -f docker-compose\.testsinks\.yml)/.test(step),
      `${stepName}: every compose call layers docker-compose.testsinks.yml`,
    );
  }
  const verify = steps[stepIndex(steps, REMINDERS_VERIFY_STEP)];
  assert.ok(
    verify.includes("grep -qx 'DELIVERY_REMINDERS_ENABLED=1'") && !verify.includes('|| true'),
    'the verify step greps the flag line and never swallows a failed grep',
  );
  const recreate = steps[stepIndex(steps, REMINDERS_OFF_RECREATE_STEP)];
  assert.equal(unquote(envOf(recreate, 'DELIVERY_REMINDERS_ENABLED')), '0', 'recreate flag off');
  assert.ok(
    recreate.includes('up -d --build delivery-api') &&
      recreate.includes("grep -qx 'DELIVERY_REMINDERS_ENABLED=0'") &&
      recreate.includes('node scripts/wait-ready.mjs'),
    'the recreate rebuilds, waits and greps the flag line',
  );
  for (const [stepName, target] of [
    [REMINDERS_ON_STEP, 'make delivery-integration-test-reminders-run'],
    [REMINDERS_OFF_STEP, 'make delivery-integration-test-reminders-off-run'],
  ]) {
    const step = steps[stepIndex(steps, stepName)];
    assert.ok(runLines(step).includes(target), `${stepName} runs ${target}`);
    assert.equal(
      unquote(envOf(step, 'NOTIFS_DELIVERY_REMINDERS_TICK_SECONDS')),
      tick,
      `${stepName} tick`,
    );
  }
  assert.ok(
    !stepsOf(workflow, 'Integration').map(nameOf).includes(REMINDERS_ON_STEP),
    'Integration does not run the reminders on step',
  );
}

describe('CI wiring of the reminders job', () => {
  it('IntegrationReminders runs start, verify, flag-on, flag-off recreate and flag-off in order', () => {
    assertRemindersJob(WORKFLOW, MAKEFILE);
  });

  it('control: a removed or swapped reminders step fails', () => {
    assertFails(
      assertRemindersJob,
      mutateJobSlice(
        WORKFLOW,
        REMINDERS_JOB,
        (slice) => cutStep(slice, REMINDERS_JOB, REMINDERS_OFF_STEP)[0],
      ),
      MAKEFILE,
    );
    assertFails(
      assertRemindersJob,
      mutateJobSlice(WORKFLOW, REMINDERS_JOB, (slice) =>
        swapSteps(slice, REMINDERS_JOB, REMINDERS_ON_STEP, REMINDERS_OFF_STEP),
      ),
      MAKEFILE,
    );
  });

  it('control: a changed flag, make target, tick or check name fails', () => {
    const mutants = [
      ['DELIVERY_REMINDERS_ENABLED: "1"', 'DELIVERY_REMINDERS_ENABLED: "0"'],
      ['DELIVERY_REMINDERS_ENABLED: "0"', 'DELIVERY_REMINDERS_ENABLED: "1"'],
      ['make delivery-integration-test-reminders-run', 'true'],
      ['make delivery-integration-test-reminders-off-run', 'true'],
      ['DELIVERY_REMINDERS_TICK_SECONDS: "2"', 'DELIVERY_REMINDERS_TICK_SECONDS: "9"'],
      ['name: Integration (reminders)', 'name: Integration (rem)'],
      [' -f docker-compose.testsinks.yml build', ' build'],
      [' -f docker-compose.testsinks.yml ps', ' ps'],
      [' -f docker-compose.testsinks.yml up -d', ' up -d'],
      [' -f docker-compose.testsinks.yml logs', ' logs'],
      [' -f docker-compose.testsinks.yml down -v', ' down -v'],
      [
        "grep -qx 'DELIVERY_REMINDERS_ENABLED=1'",
        "grep -qx 'DELIVERY_REMINDERS_ENABLED=1' || true #",
      ],
    ];
    for (const [from, to] of mutants) {
      assertFails(
        assertRemindersJob,
        mutateJobSlice(WORKFLOW, REMINDERS_JOB, (slice) => mutate(slice, from, to)),
        MAKEFILE,
      );
    }
  });
});

describe('CI wiring of the split stack start', () => {
  for (const jobName of Object.keys(JOB_CONTRACT)) {
    it(`${jobName}: build step, then up -d without --build`, () => {
      assertBuildThenStart(WORKFLOW, jobName);
    });

    it(`control: ${jobName}: --build on the up line fails`, () => {
      assertFailsWith(
        'up -d has no --build',
        assertBuildThenStart,
        mutateJobSlice(WORKFLOW, jobName, (slice) =>
          mutate(slice, `${UP_RUN}\n`, `${UP_RUN} --build\n`),
        ),
        jobName,
      );
    });

    it(`control: ${jobName}: dropping the build step fails`, () => {
      const block = new RegExp(`      - name: ${BUILD_STEP}\\n {8}run: .*\\n\\n`);
      assertFailsWith(
        `a step is named: ${BUILD_STEP}`,
        assertBuildThenStart,
        mutateJobSlice(WORKFLOW, jobName, (slice) => {
          assert.ok(block.test(slice), `the ${jobName} slice has the build block`);
          return slice.replace(block, '');
        }),
        jobName,
      );
    });

    it(`control: ${jobName}: the check-interval env on the build step fails`, () => {
      assertFailsWith(
        'the build step does not carry the check-interval env',
        assertBuildThenStart,
        mutateJobSlice(WORKFLOW, jobName, (slice) =>
          mutate(
            slice,
            `      - name: ${BUILD_STEP}\n`,
            `      - name: ${BUILD_STEP}\n        env:\n          ${CHECK_INTERVAL_VAR}: "2"\n`,
          ),
        ),
        jobName,
      );
    });

    it(`control: ${jobName}: a serialised or quiet build fails`, () => {
      assertFailsWith(
        'build command shape',
        assertBuildThenStart,
        mutateJobSlice(WORKFLOW, jobName, (slice) =>
          mutate(slice, ' build --progress=plain', ' build --parallel 1'),
        ),
        jobName,
      );
    });

    it(`control: ${jobName}: the build step moved after the start step fails`, () => {
      assertFailsWith(
        'directly precedes',
        assertBuildThenStart,
        mutateJobSlice(WORKFLOW, jobName, (slice) => {
          const buildBlock = new RegExp(`      - name: ${BUILD_STEP}\\n {8}run: .*\\n\\n`).exec(
            slice,
          );
          assert.ok(buildBlock, `the ${jobName} slice has the build block`);
          const startMarker = '      - name: Wait for provisioning-api to be healthy';
          assert.ok(slice.includes(startMarker), 'the step after start is present');
          return slice
            .replace(buildBlock[0], '')
            .replace(startMarker, () => `${buildBlock[0]}${startMarker}`);
        }),
        jobName,
      );
    });
  }

  it('the IntegrationHold flag-off recreate keeps --build with the base file only', () => {
    assertHoldRecreateShape(WORKFLOW);
  });

  it('control: dropping --build from the recreate fails', () => {
    assertFailsWith(
      'flag-off recreate keeps --build',
      assertHoldRecreateShape,
      mutateJobSlice(WORKFLOW, HOLD_JOB, (slice) =>
        mutate(
          slice,
          RECREATE_RUN,
          'docker compose --project-directory . -f docker-compose.yml up -d delivery-api',
        ),
      ),
    );
  });

  it('control: an override -f on the recreate fails', () => {
    assertFailsWith(
      'flag-off recreate keeps --build',
      assertHoldRecreateShape,
      mutateJobSlice(WORKFLOW, HOLD_JOB, (slice) =>
        mutate(
          slice,
          RECREATE_RUN,
          'docker compose --project-directory . -f docker-compose.yml -f docker-compose.ci.yml up -d --build delivery-api',
        ),
      ),
    );
  });

  it('control: an extra delivery-api recreate in Integration fails the recreate count', () => {
    assertFailsWith(
      'recreates delivery-api exactly 0 times',
      assertNoRestoreStep,
      mutateJobSlice(WORKFLOW, 'Integration', (slice) =>
        mutate(
          slice,
          '      - name: Audit provisioning-api',
          `      - name: Recreate again\n        run: ${RECREATE_RUN}\n\n      - name: Audit provisioning-api`,
        ),
      ),
      'Integration',
    );
  });
});
