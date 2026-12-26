// Structural contract test for the production workflows: prod-deploy.yml, prod-build-and-deploy.yml
// and notifs-ops-key.yml. No YAML parser (no new dependency): indent-aware text matching on the
// comment-stripped workflow text. Every assertion has a positive control: a minimal mutation of a
// fixture STRING (never the real file) that violates exactly that rule must make the same
// assertion throw, so an assertion that can never fail is itself a test failure.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readRepo = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

const DEPLOY = readRepo('.github/workflows/prod-deploy.yml');
const BUILD_AND_DEPLOY = readRepo('.github/workflows/prod-build-and-deploy.yml');
const KEY_WORKFLOW = readRepo('.github/workflows/notifs-ops-key.yml');

const LINT_RUN =
  'node scripts/onboard.mjs lint --manifest ops/notifs-ops/manifest.json --target app';
const APPLY_RUN =
  'node scripts/onboard.mjs apply --manifest ops/notifs-ops/manifest.json --target app';
const APPLY_ENV_KEYS = [
  'ONBOARD_URL',
  'ONBOARD_APP_ACCESS_ID',
  'ONBOARD_APP_ACCESS_SECRET',
  'ONBOARD_APP_KEY',
  'NOTIFS_OPS_DISCORD_WEBHOOK',
];
const OPS_SECRETS = [
  'NOTIFS_OPS_ACCESS_CLIENT_ID',
  'NOTIFS_OPS_ACCESS_CLIENT_SECRET',
  'NOTIFS_OPS_DISCORD_WEBHOOK',
];

// ---------------------------------------------------------------------------------------------
// Text helpers
// ---------------------------------------------------------------------------------------------

function stripComments(text) {
  return text
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n');
}

const indentOf = (line) => line.length - line.trimStart().length;

/** Lines of the top-level block `key:` (excluding the key line), up to the next top-level key. */
function topBlock(text, key) {
  const lines = stripComments(text).split('\n');
  const start = lines.findIndex((line) => line === `${key}:`);
  if (start === -1) return [];
  const out = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i].trim() !== '' && indentOf(lines[i]) === 0) break;
    out.push(lines[i]);
  }
  return out;
}

/** Lines of one job under `jobs:` (indent-2 key), excluding the job key line. */
function jobLines(text, jobName) {
  const lines = topBlock(text, 'jobs');
  const start = lines.findIndex((line) => line === `  ${jobName}:`);
  if (start === -1) return [];
  const out = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i].trim() !== '' && indentOf(lines[i]) <= 2) break;
    out.push(lines[i]);
  }
  return out;
}

function jobNames(text) {
  return topBlock(text, 'jobs')
    .filter((line) => indentOf(line) === 2 && line.trim().endsWith(':'))
    .map((line) => line.trim().slice(0, -1));
}

/** Steps of a job: each is its lines normalised so `- key: v` becomes an indent-8 `key: v`. */
function stepsOf(text, jobName) {
  const lines = jobLines(text, jobName);
  const start = lines.findIndex((line) => line === '    steps:');
  if (start === -1) return [];
  const steps = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() !== '' && indentOf(line) <= 4) break;
    if (/^ {6}- /.test(line)) {
      steps.push([`        ${line.slice(8)}`]);
    } else if (steps.length > 0) {
      steps[steps.length - 1].push(line);
    }
  }
  return steps.map((stepLines) => makeStep(stepLines));
}

function makeStep(lines) {
  const scalar = (key) => {
    const found = lines.find((line) => line.startsWith(`        ${key}: `));
    return found === undefined ? undefined : found.slice(`        ${key}: `.length).trim();
  };
  const block = (key) => {
    const start = lines.findIndex(
      (line) =>
        line === `        ${key}:` ||
        (/^ {8}[a-z-]+: [|>]-?$/.test(line) && line.startsWith(`        ${key}:`)),
    );
    if (start === -1) return [];
    const out = [];
    for (let i = start + 1; i < lines.length; i += 1) {
      if (lines[i].trim() !== '' && indentOf(lines[i]) <= 8) break;
      out.push(lines[i]);
    }
    return out;
  };
  const keysOf = (blockLines) =>
    blockLines.filter((line) => indentOf(line) === 10).map((line) => line.trim().split(':')[0]);
  const runValue = () => {
    const inline = scalar('run');
    if (inline !== undefined && !['|', '>', '|-', '>-'].includes(inline)) return inline;
    return block('run')
      .map((line) => line.trim())
      .filter((line) => line !== '')
      .join('\n');
  };
  return {
    lines,
    text: lines.join('\n'),
    name: scalar('name'),
    id: scalar('id'),
    uses: scalar('uses'),
    ifCondition: scalar('if'),
    continueOnError: scalar('continue-on-error'),
    run: runValue(),
    envBlock: block('env'),
    envKeys: keysOf(block('env')),
    withBlock: block('with'),
    withKeys: keysOf(block('with')),
  };
}

function stepByName(text, jobName, name) {
  const step = stepsOf(text, jobName).find((candidate) => candidate.name === name);
  assert.ok(step, `step "${name}" exists in job ${jobName}`);
  return step;
}

function indexOfStep(steps, predicate, description) {
  const index = steps.findIndex(predicate);
  assert.ok(index !== -1, `step found: ${description}`);
  return index;
}

// ---------------------------------------------------------------------------------------------
// Assertions (each takes workflow text and throws when the rule is violated)
// ---------------------------------------------------------------------------------------------

const JOB = 'NotifsOpsKey';
const DEPLOY_JOB = 'ProdDeploy';
const NAME_VALIDATE = 'Validate NOTIFS_OPS secrets';
const NAME_SSH_KEY = 'Install SSH key';
const NAME_READY = 'Wait for delivery-api readiness';
const NAME_LINT = 'Lint the notifs_ops manifest';
const NAME_APPLY = 'Apply the notifs_ops manifest';
const NAME_WRITE = 'Write the key on the VPS';

function assertKeyWorkflowTriggers(text) {
  const onLines = topBlock(text, 'on');
  const triggers = onLines.filter((line) => indentOf(line) === 2).map((line) => line.trim());
  assert.ok(triggers.includes('push:'), 'triggers on push');
  assert.ok(
    onLines.some((line) => line.trim() === 'branches: [main]'),
    'push is limited to branches: [main]',
  );
  for (const forbidden of [
    'pull_request:',
    'pull_request_target:',
    'workflow_call:',
    'workflow_run:',
  ]) {
    assert.ok(!triggers.includes(forbidden), `no ${forbidden} trigger`);
  }
  if (triggers.includes('workflow_dispatch:')) {
    const jobIf = jobLines(text, JOB).find((line) => line.startsWith('    if: '));
    assert.ok(jobIf && jobIf.includes("github.ref == 'refs/heads/main'"), 'dispatch gated on main');
  }
}

function assertNoJobUsesKeyWorkflow(text) {
  assert.ok(!stripComments(text).includes('notifs-ops-key'), 'no job uses notifs-ops-key.yml');
}

function assertDeployProdPermissions(text) {
  const lines = jobLines(text, 'deploy-prod');
  assert.ok(lines.length > 0, 'deploy-prod exists');
  const joined = lines.join('\n');
  assert.ok(!joined.includes('read-all'), 'deploy-prod has no read-all');
  assert.ok(!joined.includes('id-token'), 'deploy-prod has no id-token');
  assert.ok(
    /permissions:\n {6}contents: read\n {6}packages: read/.test(joined),
    'deploy-prod perms',
  );
}

function assertNoIdTokenInDeployWorkflows(deployText, buildText) {
  for (const text of [deployText, buildText]) {
    assert.ok(!stripComments(text).includes('id-token'), 'no id-token in the stack deploy');
  }
}

function assertKeyWorkflowPermissions(text) {
  const stripped = stripComments(text);
  assert.ok(!stripped.includes('read-all'), 'no read-all anywhere');
  const jobText = jobLines(text, JOB).join('\n');
  assert.ok(/ {6}id-token: write/.test(jobText), 'job has id-token: write');
  const top = topBlock(text, 'permissions').filter((line) => line.trim() !== '');
  assert.deepEqual(
    top.map((line) => line.trim()),
    ['contents: read'],
    'workflow-level permissions are contents: read only',
  );
  assert.ok(!top.join('\n').includes('id-token'), 'no workflow-level id-token');
}

function assertProductionEnvironment(text) {
  assert.ok(
    jobLines(text, JOB).some((line) => line === '    environment: production'),
    'environment: production',
  );
}

function assertMintOnce(text) {
  const steps = stepsOf(text, JOB);
  const users = steps.filter((step) => step.uses === './.github/actions/notifs-app');
  assert.equal(users.length, 1, 'exactly one notifs-app step');
  const [exchange] = users;
  assert.ok(exchange.id, 'exchange step has an id');
  assert.ok(!exchange.withKeys.includes('manifest'), 'no manifest input');
  const reference = `\${{ steps.${exchange.id}.outputs.key }}`;
  const apply = stepByName(text, JOB, NAME_APPLY);
  assert.ok(
    apply.envBlock.some((line) => line.trim() === `ONBOARD_APP_KEY: ${reference}`),
    'apply ONBOARD_APP_KEY uses the exchange output',
  );
  const write = stepByName(text, JOB, NAME_WRITE);
  assert.equal(
    write.ifCondition,
    `always() && steps.${exchange.id}.outputs.key != ''`,
    'key write if is exactly always() && key != empty',
  );
}

function assertStepOrder(text) {
  const steps = stepsOf(text, JOB);
  const order = [
    indexOfStep(steps, (s) => s.name === NAME_VALIDATE, 'validate'),
    indexOfStep(steps, (s) => s.name === NAME_READY, 'readyz poll'),
    indexOfStep(steps, (s) => s.uses === './.github/actions/notifs-app', 'exchange'),
    indexOfStep(steps, (s) => s.name === NAME_LINT, 'lint'),
    indexOfStep(steps, (s) => s.name === NAME_APPLY, 'apply'),
    indexOfStep(steps, (s) => s.name === NAME_WRITE, 'key write'),
  ];
  const sorted = [...order].sort((a, b) => a - b);
  assert.deepEqual(order, sorted, 'steps are in the contract order');
  assert.equal(order[5], steps.length - 1, 'the key write is the last step');
  assert.ok(!stripComments(text).includes('chmod 644'), 'no chmod 644');
}

function assertFailureConditions(text) {
  for (const name of [NAME_LINT, NAME_APPLY]) {
    const step = stepByName(text, JOB, name);
    assert.ok(!(step.ifCondition ?? '').includes('always()'), `${name} has no always()`);
  }
  const exchange = stepsOf(text, JOB).find((s) => s.uses === './.github/actions/notifs-app');
  assert.ok(exchange, 'exchange step exists');
  assert.equal(exchange.continueOnError, undefined, 'exchange has no continue-on-error');
}

function assertKeyDelivery(text) {
  const write = stepByName(text, JOB, NAME_WRITE);
  const runLines = write.run.split('\n');
  const scpIndex = runLines.findIndex((line) => /^\s*if ! scp |^\s*scp /.test(line));
  const pipeIndex = runLines.findIndex((line) => line.includes('| ssh '));
  assert.ok(scpIndex !== -1 && pipeIndex !== -1, 'scp and the key-carrying ssh both exist');
  assert.ok(scpIndex < pipeIndex, 'scp comes before the ssh that runs the script');
  const scpLine = runLines[scpIndex];
  assert.ok(scpLine.includes('ops/notifs-ops/write-key.sh'), 'scp ships write-key.sh');
  assert.ok(!scpLine.includes('NOTIFS_OPS_KEY'), 'scp line has no key variable');
  assert.ok(!scpLine.includes('NOTIFS_OPS_DELIVERY_KEY'), 'scp line has no key content');
  const pipeLine = runLines[pipeIndex];
  assert.ok(
    /^printf '%s' "\$\{NOTIFS_OPS_KEY\}" \| ssh /.test(pipeLine),
    'the key is fed to ssh stdin by the local printf builtin',
  );
  assert.ok(
    /"trap 'rm -f \$\{remote_script\}' EXIT; bash \$\{remote_script\} \/home\/4irl-notifs\/secrets-persistent\/NOTIFS_OPS_DELIVERY_KEY"$/.test(
      pipeLine,
    ),
    'remote command is a trap-guarded `bash <path> <dest>`',
  );
  const keyUses = runLines.filter((line) => line.includes('NOTIFS_OPS_KEY'));
  assert.deepEqual(keyUses, [pipeLine], 'the key appears in exactly the printf pipe line');
  for (const line of runLines) {
    if (/\b(ssh|scp)\b/.test(line)) {
      assert.ok(
        !line.includes('NOTIFS_OPS_KEY') || line === pipeLine,
        'key in no other ssh/scp argv',
      );
    }
  }
  assert.deepEqual(write.envKeys.sort(), ['NOTIFS_OPS_KEY', 'SSH_HOST'].sort(), 'key only via env');
  const stripped = stripComments(text);
  assert.ok(!stripped.includes('bash -s'), 'no bash -s');
  assert.ok(!/<<-?\s*'?[A-Z_]+'?\s*\n[^]*write-key/.test(write.text), 'no heredoc framing');
  assert.ok(!write.run.includes('<<'), 'no heredoc in the key write step');
  const remoteScripts = runLines.filter((line) => /\bbash \$\{remote_script\}/.test(line));
  assert.equal(remoteScripts.length, 1, 'write-key.sh is the only script run remotely');
}

/** cloudflared comes from the sha256-pinned fetch-pinned.sh, never a moving latest URL or a bare curl. */
function assertCloudflaredPinned(text, jobName = JOB) {
  const stripped = stripComments(text);
  assert.ok(!stripped.includes('releases/latest'), 'no moving latest release URL');
  assert.ok(!/\bcurl\b[^\n]*cloudflared/.test(stripped), 'no bare curl download of cloudflared');
  const steps = stepsOf(text, jobName);
  const checkoutAt = indexOfStep(steps, (step) => step.name === 'Checkout code', 'Checkout code');
  const installAt = indexOfStep(
    steps,
    (step) => step.name === 'Install Cloudflared',
    'Install Cloudflared',
  );
  assert.ok(checkoutAt < installAt, 'the checkout runs before fetch-pinned.sh is read from it');
  const install = stepByName(text, jobName, 'Install Cloudflared');
  assert.equal(
    install.run,
    'bash ops/backup/fetch-pinned.sh cloudflared --dest "${RUNNER_TEMP}/bin"',
    'cloudflared installs through fetch-pinned.sh',
  );
  const pins = readRepo('ops/backup/pins.env');
  assert.ok(/^CLOUDFLARED_VERSION=\d+\.\d+\.\d+$/m.test(pins), 'pins.env pins an exact version');
  assert.ok(/^CLOUDFLARED_SHA256_AMD64=[0-9a-f]{64}$/m.test(pins), 'pins.env pins a sha256');
  const config = stepByName(text, jobName, 'Prepare SSH Config file');
  assert.ok(
    config.run.includes('ProxyCommand ${RUNNER_TEMP}/bin/cloudflared '),
    'ProxyCommand uses the pinned binary',
  );
  assert.ok(!stripped.includes('/usr/bin/cloudflared'), 'no unpinned system cloudflared');
}

/** The VPS host key is pinned and every ssh/scp is strict and time-bounded; the job has a timeout. */
function assertSshHardening(text) {
  const stripped = stripComments(text);
  assert.ok(!stripped.includes('StrictHostKeyChecking=no'), 'host key checking is never off');
  const config = stepByName(text, JOB, 'Prepare SSH Config file');
  assert.ok(
    config.envBlock.some(
      (line) => line.trim() === 'KNOWN_HOSTS: ${{ secrets.PROD_SSH_KNOWN_HOSTS }}',
    ),
    'the known_hosts entry comes from the PROD_SSH_KNOWN_HOSTS secret',
  );
  assert.ok(config.run.includes('> ~/.ssh/known_hosts'), 'known_hosts is written before any ssh');
  const validate = stepByName(text, JOB, NAME_VALIDATE);
  assert.ok(
    validate.run.includes('[[ -z "${PROD_SSH_KNOWN_HOSTS}" ]]'),
    'a missing host key pin fails before any exchange',
  );
  const write = stepByName(text, JOB, NAME_WRITE);
  const remoteCalls = write.run.split('\n').filter((line) => /\b(ssh|scp) -T/.test(line));
  assert.ok(remoteCalls.length >= 4, 'the key write has its ssh and scp calls');
  for (const line of remoteCalls) {
    assert.ok(line.includes('-o StrictHostKeyChecking=yes'), `strict host key checking: ${line}`);
    assert.ok(line.includes('-o ConnectTimeout=20'), `connect timeout: ${line}`);
    assert.ok(line.includes('-o ServerAliveInterval=15'), `server alive interval: ${line}`);
  }
  assert.ok(
    jobLines(text, JOB).some((line) => /^ {4}timeout-minutes: [1-9]\d*$/.test(line)),
    'the job has timeout-minutes',
  );
}

function assertReadinessAndOnboardingNames(text) {
  const ready = stepByName(text, JOB, NAME_READY);
  assert.ok(
    ready.run.includes('ops/notifs-ops/wait-ready.sh https://notifs-delivery.4irl.app/readyz'),
    'poll runs wait-ready.sh with the readyz URL',
  );
  assert.ok(!ready.run.includes('curl'), 'no inline curl loop');
  const lint = stepByName(text, JOB, NAME_LINT);
  assert.equal(lint.run, LINT_RUN);
  assert.deepEqual(lint.envKeys, [], 'lint has no env');
  assert.ok(lint.envBlock.length === 0, 'lint has no env block');
  const apply = stepByName(text, JOB, NAME_APPLY);
  assert.equal(apply.run, APPLY_RUN);
  assert.deepEqual([...apply.envKeys].sort(), [...APPLY_ENV_KEYS].sort(), 'apply env keys exact');
}

function assertSecretsPlacement(keyText, deployText, buildText) {
  const steps = stepsOf(keyText, JOB);
  const validate = indexOfStep(steps, (s) => s.name === NAME_VALIDATE, 'validate');
  const firstExternal = indexOfStep(
    steps,
    (s) => s.name === NAME_SSH_KEY || s.uses === './.github/actions/notifs-app',
    'first ssh or notifs-app step',
  );
  assert.ok(validate < firstExternal, 'secrets validated before the first ssh/notifs-app step');
  const validation = steps[validate];
  for (const secret of OPS_SECRETS) {
    assert.ok(
      validation.envBlock.some((line) => line.includes(`secrets.${secret}`)),
      secret,
    );
  }
  assert.ok(
    validation.run.includes('https://discord.com/api/webhooks/'),
    'webhook prefix is validated',
  );
  const apply = stepByName(keyText, JOB, NAME_APPLY);
  assert.ok(
    apply.envBlock.some(
      (line) =>
        line.trim() === 'NOTIFS_OPS_DISCORD_WEBHOOK: ${{ secrets.NOTIFS_OPS_DISCORD_WEBHOOK }}',
    ),
    'webhook is set in the apply env',
  );
  for (const text of [deployText, buildText]) {
    assert.ok(
      !stripComments(text).includes('NOTIFS_OPS_'),
      'stack deploy has no NOTIFS_OPS_ secrets',
    );
  }
}

/** Deploy workflows never write the Actions cache: no `actions: write`, no setup-node `cache:`. */
function assertNoActionsCacheWrites(workflows) {
  for (const [file, text] of Object.entries(workflows)) {
    const stripped = stripComments(text);
    assert.ok(!/^\s*actions:\s*write\b/m.test(stripped), `${file} has no actions: write`);
    assert.ok(!/^\s*(-\s+)?cache:\s/m.test(stripped), `${file} has no setup-node cache: key`);
  }
}

/** prod-build.yml sets up QEMU without its image cache. */
function assertQemuCacheImageOff(text) {
  const step = stepsOf(text, 'ProdBuild').find((candidate) =>
    (candidate.uses ?? '').startsWith('docker/setup-qemu-action@'),
  );
  assert.ok(step, 'prod-build.yml has a setup-qemu step');
  assert.ok(
    step.withBlock.some((line) => line.trim() === 'cache-image: false'),
    'setup-qemu sets cache-image: false',
  );
}

// ---------------------------------------------------------------------------------------------
// Grounding: names the workflow depends on are still read by the CLI
// ---------------------------------------------------------------------------------------------

function assertGrounding() {
  const client = readRepo('scripts/onboard-client.mjs');
  const cli = readRepo('scripts/onboard.mjs');
  assert.ok(client.includes('ONBOARD_URL'), 'ONBOARD_URL is read by onboard-client.mjs');
  for (const name of ['ONBOARD_APP_ACCESS_ID', 'ONBOARD_APP_ACCESS_SECRET', 'ONBOARD_APP_KEY']) {
    assert.ok(cli.includes(name), `${name} is read by onboard.mjs`);
  }
  for (const fragment of ["arg === '--manifest'", "arg === '--target'", "TARGET_APP = 'app'"]) {
    assert.ok(cli.includes(fragment), `parseArgs still accepts ${fragment}`);
  }
  assert.ok(cli.includes("'lint'") && cli.includes("'apply'"), 'lint and apply commands exist');
}

// ---------------------------------------------------------------------------------------------
// Mutation helper
// ---------------------------------------------------------------------------------------------

function mutate(text, from, to) {
  assert.ok(text.includes(from), `mutation target present: ${from}`);
  return text.replace(from, to);
}

function assertFails(assertion, ...args) {
  assert.throws(() => assertion(...args), undefined, 'the mutated fixture must fail the assertion');
}

// ---------------------------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------------------------

describe('notifs-ops-key.yml and the stack deploy workflows', () => {
  it('triggers on push to main only', () => {
    assertKeyWorkflowTriggers(KEY_WORKFLOW);
    assertNoJobUsesKeyWorkflow(BUILD_AND_DEPLOY);
    assertNoJobUsesKeyWorkflow(DEPLOY);
  });

  it('control: trigger rules fail on violating fixtures', () => {
    assertFails(
      assertKeyWorkflowTriggers,
      mutate(
        KEY_WORKFLOW,
        '  push:\n    branches: [main]',
        '  pull_request:\n    branches: [main]',
      ),
    );
    assertFails(
      assertKeyWorkflowTriggers,
      mutate(KEY_WORKFLOW, 'branches: [main]', 'branches: [dev]'),
    );
    assertFails(
      assertKeyWorkflowTriggers,
      mutate(KEY_WORKFLOW, '  workflow_dispatch:', '  workflow_run:\n  workflow_dispatch:'),
    );
    assertFails(
      assertKeyWorkflowTriggers,
      mutate(KEY_WORKFLOW, " || github.ref == 'refs/heads/main'", ''),
    );
    assertFails(
      assertNoJobUsesKeyWorkflow,
      `${BUILD_AND_DEPLOY}\n  extra:\n    uses: ./.github/workflows/notifs-ops-key.yml\n`,
    );
  });

  it('keeps id-token out of the stack deploy and read-all out of everything', () => {
    assertDeployProdPermissions(BUILD_AND_DEPLOY);
    assertNoIdTokenInDeployWorkflows(DEPLOY, BUILD_AND_DEPLOY);
    assertKeyWorkflowPermissions(KEY_WORKFLOW);
  });

  it('control: permission rules fail on violating fixtures', () => {
    assertFails(
      assertDeployProdPermissions,
      mutate(
        BUILD_AND_DEPLOY,
        '    permissions:\n      contents: read\n      packages: read\n    secrets:',
        '    permissions: read-all\n    secrets:',
      ),
    );
    assertFails(
      assertDeployProdPermissions,
      mutate(
        BUILD_AND_DEPLOY,
        '      packages: read\n    secrets:',
        '      packages: read\n      id-token: write\n    secrets:',
      ),
    );
    assertFails(
      assertNoIdTokenInDeployWorkflows,
      mutate(
        DEPLOY,
        'permissions:\n  contents: read',
        'permissions:\n  id-token: write\n  contents: read',
      ),
      BUILD_AND_DEPLOY,
    );
    assertFails(assertKeyWorkflowPermissions, mutate(KEY_WORKFLOW, '      id-token: write\n', ''));
    assertFails(
      assertKeyWorkflowPermissions,
      mutate(
        KEY_WORKFLOW,
        '    permissions:\n      contents: read',
        '    permissions: read-all\n      contents: read',
      ),
    );
  });

  it('sets environment: production', () => {
    assertProductionEnvironment(KEY_WORKFLOW);
    assertFails(
      assertProductionEnvironment,
      mutate(KEY_WORKFLOW, '    environment: production\n', ''),
    );
  });

  it('mints once and keys the write on the same exchange id', () => {
    assertMintOnce(KEY_WORKFLOW);
  });

  it('control: mint-once rules fail on violating fixtures', () => {
    const doubled = mutate(
      KEY_WORKFLOW,
      '      - name: Set up Node',
      '      - uses: ./.github/actions/notifs-app\n        id: second\n        with:\n          app_id: notifs_ops\n\n      - name: Set up Node',
    );
    assertFails(assertMintOnce, doubled);
    assertFails(
      assertMintOnce,
      mutate(
        KEY_WORKFLOW,
        '          access_client_id: ${{ secrets.NOTIFS_OPS_ACCESS_CLIENT_ID }}',
        '          manifest: ops/notifs-ops/manifest.json\n          access_client_id: ${{ secrets.NOTIFS_OPS_ACCESS_CLIENT_ID }}',
      ),
    );
    assertFails(
      assertMintOnce,
      mutate(
        KEY_WORKFLOW,
        "if: always() && steps.notifs-ops-exchange.outputs.key != ''",
        "if: steps.notifs-ops-exchange.outputs.key != ''",
      ),
    );
    assertFails(
      assertMintOnce,
      mutate(
        KEY_WORKFLOW,
        'ONBOARD_APP_KEY: ${{ steps.notifs-ops-exchange.outputs.key }}',
        'ONBOARD_APP_KEY: ${{ steps.other.outputs.key }}',
      ),
    );
  });

  it('orders validate, readyz, exchange, lint, apply, key write (last)', () => {
    assertStepOrder(KEY_WORKFLOW);
  });

  it('control: order rules fail on violating fixtures', () => {
    assertFails(assertStepOrder, `${KEY_WORKFLOW}\n      - name: After\n        run: echo after\n`);
    assertFails(
      assertStepOrder,
      mutate(KEY_WORKFLOW, 'chmod 600 ~/.ssh/config', 'chmod 644 ~/.ssh/config'),
    );
    const swapped = KEY_WORKFLOW.replace('Lint the notifs_ops manifest', 'TMP_SWAP')
      .replace('Apply the notifs_ops manifest', 'Lint the notifs_ops manifest')
      .replace('TMP_SWAP', 'Apply the notifs_ops manifest');
    assertFails(assertStepOrder, swapped);
  });

  it('keeps always() off lint and apply and continue-on-error off the exchange', () => {
    assertFailureConditions(KEY_WORKFLOW);
    assertFails(
      assertFailureConditions,
      mutate(
        KEY_WORKFLOW,
        '      - name: Apply the notifs_ops manifest\n',
        '      - name: Apply the notifs_ops manifest\n        if: always()\n',
      ),
    );
    assertFails(
      assertFailureConditions,
      mutate(
        KEY_WORKFLOW,
        '        id: notifs-ops-exchange\n',
        '        id: notifs-ops-exchange\n        continue-on-error: true\n',
      ),
    );
  });

  it('delivers the key over a separate channel from the script', () => {
    assertKeyDelivery(KEY_WORKFLOW);
  });

  it('control: delivery rules fail on violating fixtures', () => {
    assertFails(
      assertKeyDelivery,
      mutate(
        KEY_WORKFLOW,
        '"${SSH_HOST}:${remote_script}"',
        '"${SSH_HOST}:${remote_script}" "${NOTIFS_OPS_KEY}"',
      ),
    );
    assertFails(
      assertKeyDelivery,
      mutate(
        KEY_WORKFLOW,
        'ssh -T -q -o StrictHostKeyChecking=yes -o ConnectTimeout=20 -o ServerAliveInterval=15 "${SSH_HOST}" "trap',
        'ssh -T -q -o StrictHostKeyChecking=yes -o ConnectTimeout=20 -o ServerAliveInterval=15 "${SSH_HOST}" bash -s "trap',
      ),
    );
    assertFails(
      assertKeyDelivery,
      mutate(
        KEY_WORKFLOW,
        'printf \'%s\' "${NOTIFS_OPS_KEY}" | ssh',
        'echo "${NOTIFS_OPS_KEY}" | ssh',
      ),
    );
    assertFails(
      assertKeyDelivery,
      mutate(KEY_WORKFLOW, "trap 'rm -f ${remote_script}' EXIT; ", ''),
    );
    assertFails(
      assertKeyDelivery,
      mutate(
        KEY_WORKFLOW,
        '          SSH_HOST: ${{ secrets.PROD_SSH_HOST }}\n          NOTIFS_OPS_KEY',
        '          SSH_HOST: ${{ secrets.PROD_SSH_HOST }}\n          EXTRA: x\n          NOTIFS_OPS_KEY',
      ),
    );
  });

  it('installs a sha256-pinned cloudflared', () => {
    assertCloudflaredPinned(KEY_WORKFLOW);
    assertCloudflaredPinned(DEPLOY, DEPLOY_JOB);
  });

  it('control: prod-deploy cloudflared pin rules fail on violating fixtures', () => {
    const check = (text) => assertCloudflaredPinned(text, DEPLOY_JOB);
    assertFails(
      check,
      mutate(
        DEPLOY,
        'bash ops/backup/fetch-pinned.sh cloudflared --dest "${RUNNER_TEMP}/bin"',
        'sudo curl -L https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 -o /usr/bin/cloudflared',
      ),
    );
    assertFails(
      check,
      mutate(DEPLOY, '${RUNNER_TEMP}/bin/cloudflared access', '/usr/bin/cloudflared access'),
    );
    assertFails(
      check,
      mutate(
        mutate(DEPLOY, '      - name: Checkout code\n', '      - name: Checkout later\n'),
        '      - name: Create stack directory on VPS\n',
        '      - name: Checkout code\n        run: "true"\n\n      - name: Create stack directory on VPS\n',
      ),
    );
  });

  it('control: cloudflared pin rules fail on violating fixtures', () => {
    assertFails(
      assertCloudflaredPinned,
      mutate(
        KEY_WORKFLOW,
        'bash ops/backup/fetch-pinned.sh cloudflared --dest "${RUNNER_TEMP}/bin"',
        'sudo curl -L https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 -o /usr/bin/cloudflared',
      ),
    );
    assertFails(
      assertCloudflaredPinned,
      mutate(KEY_WORKFLOW, '${RUNNER_TEMP}/bin/cloudflared access', '/usr/bin/cloudflared access'),
    );
  });

  it('pins the VPS host key and bounds every ssh call and the job', () => {
    assertSshHardening(KEY_WORKFLOW);
  });

  it('control: ssh hardening rules fail on violating fixtures', () => {
    assertFails(
      assertSshHardening,
      mutate(
        KEY_WORKFLOW,
        'scp -T -q -o StrictHostKeyChecking=yes',
        'scp -T -q -o StrictHostKeyChecking=no',
      ),
    );
    assertFails(
      assertSshHardening,
      mutate(
        KEY_WORKFLOW,
        'scp -T -q -o StrictHostKeyChecking=yes -o ConnectTimeout=20',
        'scp -T -q -o StrictHostKeyChecking=yes',
      ),
    );
    assertFails(
      assertSshHardening,
      mutate(
        KEY_WORKFLOW,
        '-o ServerAliveInterval=15 "${SSH_HOST}" mktemp',
        '"${SSH_HOST}" mktemp',
      ),
    );
    assertFails(assertSshHardening, mutate(KEY_WORKFLOW, '    timeout-minutes: 25\n', ''));
    assertFails(
      assertSshHardening,
      mutate(KEY_WORKFLOW, '          KNOWN_HOSTS: ${{ secrets.PROD_SSH_KNOWN_HOSTS }}\n', ''),
    );
    assertFails(
      assertSshHardening,
      mutate(KEY_WORKFLOW, '[[ -z "${PROD_SSH_KNOWN_HOSTS}" ]]', '[[ -z "${OTHER}" ]]'),
    );
  });

  it('uses the checked-in wait-ready and the exact onboard command lines', () => {
    assertReadinessAndOnboardingNames(KEY_WORKFLOW);
    assertGrounding();
  });

  it('control: onboarding-name rules fail on violating fixtures', () => {
    assertFails(
      assertReadinessAndOnboardingNames,
      mutate(KEY_WORKFLOW, 'ONBOARD_APP_KEY:', 'ONBOARD_KEY:'),
    );
    assertFails(
      assertReadinessAndOnboardingNames,
      mutate(KEY_WORKFLOW, `${APPLY_RUN}`, APPLY_RUN.replace(' --target app', '')),
    );
    assertFails(
      assertReadinessAndOnboardingNames,
      mutate(
        KEY_WORKFLOW,
        `        run: ${LINT_RUN}`,
        `        env:\n          X: y\n        run: ${LINT_RUN}`,
      ),
    );
    assertFails(
      assertReadinessAndOnboardingNames,
      mutate(
        KEY_WORKFLOW,
        '          ONBOARD_URL: https://notifs-delivery.4irl.app\n',
        '          ONBOARD_URL: https://notifs-delivery.4irl.app\n          ONBOARD_EXTRA: x\n',
      ),
    );
    assertFails(
      assertReadinessAndOnboardingNames,
      mutate(
        KEY_WORKFLOW,
        `${APPLY_RUN}`,
        APPLY_RUN.replace('ops/notifs-ops/manifest.json', 'ops/other/manifest.json'),
      ),
    );
    assertFails(
      assertReadinessAndOnboardingNames,
      mutate(
        KEY_WORKFLOW,
        'run: bash ops/notifs-ops/wait-ready.sh',
        'run: curl -fsS https://notifs-delivery.4irl.app/readyz #',
      ),
    );
  });

  it('validates the NOTIFS_OPS secrets first and keeps them out of the stack deploy', () => {
    assertSecretsPlacement(KEY_WORKFLOW, DEPLOY, BUILD_AND_DEPLOY);
  });

  it('control: secrets rules fail on violating fixtures', () => {
    assertFails(
      assertSecretsPlacement,
      mutate(
        KEY_WORKFLOW,
        '      - name: Validate NOTIFS_OPS secrets',
        '      - name: Install SSH key\n        run: echo early\n\n      - name: Validate NOTIFS_OPS secrets',
      ),
      DEPLOY,
      BUILD_AND_DEPLOY,
    );
    assertFails(
      assertSecretsPlacement,
      mutate(
        KEY_WORKFLOW,
        '          NOTIFS_OPS_DISCORD_WEBHOOK: ${{ secrets.NOTIFS_OPS_DISCORD_WEBHOOK }}\n        run: node scripts/onboard.mjs apply',
        '        run: node scripts/onboard.mjs apply',
      ),
      DEPLOY,
      BUILD_AND_DEPLOY,
    );
    assertFails(
      assertSecretsPlacement,
      KEY_WORKFLOW,
      `${DEPLOY}\n# x\n  NOTIFS_OPS_DISCORD_WEBHOOK:\n`,
      BUILD_AND_DEPLOY,
    );
    assertFails(
      assertSecretsPlacement,
      KEY_WORKFLOW.replaceAll('https://discord.com/api/webhooks/', 'https://example.test/'),
      DEPLOY,
      BUILD_AND_DEPLOY,
    );
  });
});

const PROD_BUILD = readRepo('.github/workflows/prod-build.yml');
const DEPLOY_WORKFLOWS = Object.fromEntries(
  [
    'prod-build-and-deploy',
    'prod-build',
    'prod-deploy',
    'pages-deploy',
    'setup-pages-deploy',
    'worker-deploy',
    'watchdog-deploy',
  ].map((name) => [name, readRepo(`.github/workflows/${name}.yml`)]),
);

describe('deploy workflows keep the Actions cache read-only', () => {
  it('has no actions: write, no setup-node cache:, and qemu cache-image: false', () => {
    assertNoActionsCacheWrites(DEPLOY_WORKFLOWS);
    assertQemuCacheImageOff(PROD_BUILD);
  });

  it('control: cache rules fail on violating fixtures', () => {
    const withExtra = (name, from, to) => ({
      ...DEPLOY_WORKFLOWS,
      [name]: mutate(DEPLOY_WORKFLOWS[name], from, to),
    });
    assertFails(
      assertNoActionsCacheWrites,
      withExtra(
        'prod-build-and-deploy',
        'packages: write',
        'packages: write\n      actions: write',
      ),
    );
    assertFails(assertNoActionsCacheWrites, {
      ...DEPLOY_WORKFLOWS,
      'pages-deploy': `${DEPLOY_WORKFLOWS['pages-deploy']}\n        with:\n          cache: npm\n`,
    });
    assertFails(
      assertQemuCacheImageOff,
      mutate(PROD_BUILD, 'cache-image: false', 'cache-image: true'),
    );
    assertFails(assertQemuCacheImageOff, mutate(PROD_BUILD, '          cache-image: false\n', ''));
  });
});

const BACKUP_SECRETS = [
  'BACKUP_RESTIC_REPOSITORY',
  'BACKUP_RESTIC_PASSWORD',
  'BACKUP_R2_ACCESS_KEY_ID',
  'BACKUP_R2_SECRET_ACCESS_KEY',
  'BACKUP_DISCORD_WEBHOOK',
];

function assertBackupEnvDeploy(deployText, buildText) {
  const deploy = stripComments(deployText);
  for (const secret of BACKUP_SECRETS) {
    assert.ok(
      new RegExp(`^ {6}${secret}:\\n {8}required: false`, 'm').test(deployText),
      `${secret} is an optional workflow_call secret`,
    );
    assert.ok(
      buildText.includes(`${secret}: \${{ secrets.${secret} }}`),
      `${secret} is passed explicitly by prod-build-and-deploy.yml`,
    );
    assert.ok(deploy.includes(`\${{ secrets.${secret} }}`), `${secret} is used by the deploy`);
  }
  assert.ok(
    deploy.includes('- name: Validate BACKUP secrets'),
    'a runner-side validation step exists',
  );
  assert.ok(
    deploy.indexOf('- name: Validate BACKUP secrets') <
      deploy.indexOf('- name: Deploy Docker Compose Stack'),
    'BACKUP secrets are validated before the VPS is touched',
  );
  assert.ok(deploy.includes('"${set}" -ne 5'), 'a partial BACKUP set aborts the deploy');
  assert.ok(
    deploy.includes('( umask 077; printf') &&
      deploy.includes('> ./secrets-persistent/backup.env.new )'),
    'backup.env is written under umask 077',
  );
  assert.ok(
    deploy.includes('chmod 600 ./secrets-persistent/backup.env.new') &&
      deploy.includes('mv -f ./secrets-persistent/backup.env.new ./secrets-persistent/backup.env'),
    'backup.env is 0600 and moved into place atomically',
  );
  assert.ok(deploy.includes('"AWS_DEFAULT_REGION=auto"'), 'the region is fixed, not a secret');
  assert.ok(
    deploy.includes('*[\\"\\\'\\$\\`\\\\[:space:]]*)'),
    'quotes, $, backticks, backslashes and whitespace are rejected on the runner',
  );
  assert.ok(
    deploy.includes('^s3:https://') &&
      deploy.includes('^https://(discord|discordapp)\\.com/api/webhooks/'),
    'the repository and webhook formats are checked on the runner',
  );
  for (const [secret, key] of [
    ['BACKUP_RESTIC_REPOSITORY', 'RESTIC_REPOSITORY'],
    ['BACKUP_RESTIC_PASSWORD', 'RESTIC_PASSWORD'],
    ['BACKUP_R2_ACCESS_KEY_ID', 'AWS_ACCESS_KEY_ID'],
    ['BACKUP_R2_SECRET_ACCESS_KEY', 'AWS_SECRET_ACCESS_KEY'],
    ['BACKUP_DISCORD_WEBHOOK', 'DISCORD_WEBHOOK'],
  ]) {
    assert.ok(
      deploy.includes(`${secret}_VALUE="\${{ secrets.${secret} }}"`),
      `${secret} is interpolated into the ssh script`,
    );
    assert.ok(deploy.includes(`"${key}=\${${secret}_VALUE}"`), `${key} is written from ${secret}`);
  }
  assert.ok(
    deploy.includes('backup.env left as is'),
    'with no BACKUP secrets set the existing backup.env is left as is',
  );
  assert.ok(
    deploy.includes('backup.env write failed; aborting'),
    'a failed backup.env write aborts the deploy',
  );
}

describe('backup.env is written by the stack deploy', () => {
  it('renders secrets-persistent/backup.env from the BACKUP_* secrets, 0600, validated first', () => {
    assertBackupEnvDeploy(DEPLOY, BUILD_AND_DEPLOY);
  });

  it('control: backup.env rules fail on violating fixtures', () => {
    assertFails(
      assertBackupEnvDeploy,
      mutate(DEPLOY, '"${set}" -ne 5', '"${set}" -ne 9'),
      BUILD_AND_DEPLOY,
    );
    assertFails(
      assertBackupEnvDeploy,
      mutate(DEPLOY, 'chmod 600 ./secrets-persistent/backup.env.new', 'true'),
      BUILD_AND_DEPLOY,
    );
    assertFails(
      assertBackupEnvDeploy,
      DEPLOY,
      BUILD_AND_DEPLOY.replace('BACKUP_DISCORD_WEBHOOK: ${{ secrets.BACKUP_DISCORD_WEBHOOK }}', ''),
    );
    for (const [from, to] of [
      ['( umask 077; printf', '( printf'],
      ['mv -f ./secrets-persistent/backup.env.new', 'cp ./secrets-persistent/backup.env.new'],
      ['^s3:https://', '^s3:'],
      [
        '"RESTIC_PASSWORD=${BACKUP_RESTIC_PASSWORD_VALUE}"',
        '"RESTIC_PASSWORD=${BACKUP_RESTIC_REPOSITORY_VALUE}"',
      ],
      ['backup.env write failed; aborting', 'ignored'],
      ['- name: Validate BACKUP secrets', '- name: Check BACKUP secrets'],
    ]) {
      assertFails(assertBackupEnvDeploy, mutate(DEPLOY, from, to), BUILD_AND_DEPLOY);
    }
  });
});

const WATCHDOG_DEV_TOKEN = '0a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f9';

function assertWatchdogTokenDeployRules(deployText, buildText, composeText, devComposeText) {
  const deploy = stripComments(deployText);
  assert.ok(
    /^ {6}WATCHDOG_REPORT_TOKEN:\n {8}required: true/m.test(deployText),
    'WATCHDOG_REPORT_TOKEN is a required workflow_call secret',
  );
  assert.ok(
    buildText.includes('WATCHDOG_REPORT_TOKEN: ${{ secrets.WATCHDOG_REPORT_TOKEN }}'),
    'WATCHDOG_REPORT_TOKEN is passed through by prod-build-and-deploy.yml',
  );
  const validate = deploy.indexOf('- name: Validate WATCHDOG_REPORT_TOKEN secret');
  assert.ok(validate >= 0, 'a runner-side validate step exists');
  const sshPositions = ['- name: Install SSH key', 'ssh -T', 'scp']
    .map((marker) => deploy.indexOf(marker))
    .filter((position) => position >= 0);
  assert.ok(
    validate < Math.min(...sshPositions),
    'the token is validated before the first ssh step',
  );
  assert.ok(
    deploy.includes('=~ ^[0-9a-f]{64}$ ]]') && deploy.includes('"${WATCHDOG_REPORT_TOKEN}" =~'),
    'format is checked',
  );
  assert.ok(
    deploy.includes(`"\${WATCHDOG_REPORT_TOKEN}" == "${WATCHDOG_DEV_TOKEN}"`),
    'the public local-dev value is rejected',
  );
  assert.ok(
    deploy.includes('WATCHDOG_REPORT_TOKEN_VALUE="${{ secrets.WATCHDOG_REPORT_TOKEN }}"'),
    'the token is interpolated into the ssh script',
  );
  assert.ok(
    deploy.includes(
      'printf "%s" "${WATCHDOG_REPORT_TOKEN_VALUE}" > ./secrets-persistent/WATCHDOG_REPORT_TOKEN;',
    ),
    'the token file is written with printf',
  );
  assert.ok(
    deploy.includes('[ -s ./secrets-persistent/WATCHDOG_REPORT_TOKEN ]'),
    'an empty token file aborts the deploy',
  );
  assert.ok(
    composeText.includes(
      'DELIVERY_WATCHDOG_REPORT_TOKEN_FILE=/run/secrets/WATCHDOG_REPORT_TOKEN',
    ) && !/DELIVERY_WATCHDOG_REPORT_TOKEN\s*[=:]/.test(composeText),
    'prod compose reads the token only as a file secret',
  );
  assert.ok(
    /^ {6}- WATCHDOG_REPORT_TOKEN$/m.test(composeText),
    'delivery-api lists WATCHDOG_REPORT_TOKEN in its secrets',
  );
  assert.ok(
    /^ {2}WATCHDOG_REPORT_TOKEN:\n {4}file: \.\/secrets-persistent\/WATCHDOG_REPORT_TOKEN$/m.test(
      composeText,
    ),
    'the top-level secret reads ./secrets-persistent/WATCHDOG_REPORT_TOKEN',
  );
  assert.ok(
    devComposeText.includes(WATCHDOG_DEV_TOKEN),
    'the local compose uses the public dev token the deploy rejects',
  );
}

describe('the watchdog report token is deployed from a GitHub secret', () => {
  const COMPOSE_PROD = readRepo('docker-compose.prod.yml');
  const COMPOSE_DEV = readRepo('docker-compose.yml');
  const assertWatchdogTokenDeploy = (
    deployText,
    buildText,
    composeText,
    devComposeText = COMPOSE_DEV,
  ) => assertWatchdogTokenDeployRules(deployText, buildText, composeText, devComposeText);

  it('is passed through, validated before ssh, and written to a persistent file', () => {
    assertWatchdogTokenDeploy(DEPLOY, BUILD_AND_DEPLOY, COMPOSE_PROD);
  });

  it('control: the rules fail on violating fixtures', () => {
    assertFails(assertWatchdogTokenDeploy, DEPLOY, BUILD_AND_DEPLOY, COMPOSE_PROD, '');
    assertFails(
      assertWatchdogTokenDeploy,
      DEPLOY,
      BUILD_AND_DEPLOY,
      mutate(COMPOSE_PROD, '      - WATCHDOG_REPORT_TOKEN\n', ''),
    );
    assertFails(
      assertWatchdogTokenDeploy,
      DEPLOY,
      BUILD_AND_DEPLOY,
      mutate(COMPOSE_PROD, 'file: ./secrets-persistent/WATCHDOG_REPORT_TOKEN', 'file: ./x'),
    );
    assertFails(
      assertWatchdogTokenDeploy,
      DEPLOY,
      BUILD_AND_DEPLOY,
      `${COMPOSE_PROD}\n      DELIVERY_WATCHDOG_REPORT_TOKEN: inline\n`,
    );
    assertFails(
      assertWatchdogTokenDeploy,
      DEPLOY,
      mutate(BUILD_AND_DEPLOY, 'WATCHDOG_REPORT_TOKEN: ${{ secrets.WATCHDOG_REPORT_TOKEN }}', ''),
      COMPOSE_PROD,
    );
    assertFails(
      assertWatchdogTokenDeploy,
      mutate(
        DEPLOY,
        '- name: Validate WATCHDOG_REPORT_TOKEN secret',
        '- name: Check WATCHDOG token',
      ),
      BUILD_AND_DEPLOY,
      COMPOSE_PROD,
    );
    const validateStart = DEPLOY.indexOf('      - name: Validate WATCHDOG_REPORT_TOKEN secret');
    const sshStart = DEPLOY.indexOf('      - name: Install SSH key');
    const validateBlock = DEPLOY.slice(validateStart, sshStart);
    const reordered =
      DEPLOY.slice(0, validateStart) +
      DEPLOY.slice(sshStart).replace(
        '      - name: Deploy Docker Compose Stack',
        `${validateBlock}      - name: Deploy Docker Compose Stack`,
      );
    assertFails(assertWatchdogTokenDeploy, reordered, BUILD_AND_DEPLOY, COMPOSE_PROD);
    assertFails(
      assertWatchdogTokenDeploy,
      mutate(DEPLOY, `== "${WATCHDOG_DEV_TOKEN}"`, '== "x"'),
      BUILD_AND_DEPLOY,
      COMPOSE_PROD,
    );
    assertFails(
      assertWatchdogTokenDeploy,
      mutate(
        DEPLOY,
        'printf "%s" "${WATCHDOG_REPORT_TOKEN_VALUE}" > ./secrets-persistent/WATCHDOG_REPORT_TOKEN;',
        'true;',
      ),
      BUILD_AND_DEPLOY,
      COMPOSE_PROD,
    );
    assertFails(
      assertWatchdogTokenDeploy,
      DEPLOY,
      BUILD_AND_DEPLOY,
      `${COMPOSE_PROD}\n      - DELIVERY_WATCHDOG_REPORT_TOKEN=inline\n`,
    );
  });
});

const FINGERPRINT_DEV_KEY = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
const FINGERPRINT_VALIDATE_NAME = 'Validate URL_FINGERPRINT_KEY secret';

function assertUrlFingerprintKeyDeployRules(deployText, buildText, composeText, devComposeText) {
  const deploy = stripComments(deployText);
  assert.ok(
    /^ {6}URL_FINGERPRINT_KEY:\n {8}required: true/m.test(deployText),
    'URL_FINGERPRINT_KEY is a required workflow_call secret',
  );
  assert.ok(
    buildText.includes('URL_FINGERPRINT_KEY: ${{ secrets.URL_FINGERPRINT_KEY }}'),
    'URL_FINGERPRINT_KEY is passed through by prod-build-and-deploy.yml',
  );
  const validate = deploy.indexOf(`- name: ${FINGERPRINT_VALIDATE_NAME}`);
  assert.ok(validate >= 0, 'a runner-side validate step exists');
  const sshPositions = ['- name: Install SSH key', 'ssh -T', 'scp']
    .map((marker) => deploy.indexOf(marker))
    .filter((position) => position >= 0);
  assert.ok(validate < Math.min(...sshPositions), 'the key is validated before the first ssh step');
  const run = stepByName(deployText, DEPLOY_JOB, FINGERPRINT_VALIDATE_NAME).run;
  assert.ok(run.includes('"${URL_FINGERPRINT_KEY}" =~ ^[0-9a-f]{64}$'), 'format is checked');
  assert.ok(
    run.includes(`"\${URL_FINGERPRINT_KEY}" == "${FINGERPRINT_DEV_KEY}"`),
    'the public local-dev value is rejected',
  );
  assert.ok(
    run.includes('"${URL_FINGERPRINT_KEY}" == "${DELIVERY_MASTER_KEY}"'),
    'a value equal to the master key is rejected',
  );
  assert.ok(
    run.includes('"${URL_FINGERPRINT_KEY}" == "${DELIVERY_MASTER_KEY_PREVIOUS}"'),
    'a value equal to the previous master key is rejected',
  );
  assert.ok(
    deploy.includes('URL_FINGERPRINT_KEY_VALUE="${{ secrets.URL_FINGERPRINT_KEY }}"'),
    'the key is interpolated into the ssh script',
  );
  assert.ok(
    deploy.includes(
      'printf "%s" "${URL_FINGERPRINT_KEY_VALUE}" > ./secrets-persistent/URL_FINGERPRINT_KEY;',
    ),
    'the key file is written with printf',
  );
  assert.ok(
    deploy.includes('[ -s ./secrets-persistent/URL_FINGERPRINT_KEY ]'),
    'an empty key file aborts the deploy',
  );
  assert.ok(
    deploy.includes('chmod 644 ./secrets-persistent/URL_FINGERPRINT_KEY;'),
    'the key file gets the same mode as the other secrets',
  );
  assert.ok(
    composeText.includes('DELIVERY_URL_FINGERPRINT_KEY_FILE=/run/secrets/URL_FINGERPRINT_KEY') &&
      !/DELIVERY_URL_FINGERPRINT_KEY\s*[=:]/.test(composeText),
    'prod compose reads the key only as a file secret',
  );
  assert.ok(
    /^ {6}- URL_FINGERPRINT_KEY$/m.test(composeText),
    'delivery-api lists URL_FINGERPRINT_KEY in its secrets',
  );
  assert.ok(
    /^ {2}URL_FINGERPRINT_KEY:\n {4}file: \.\/secrets-persistent\/URL_FINGERPRINT_KEY$/m.test(
      composeText,
    ),
    'the top-level secret reads ./secrets-persistent/URL_FINGERPRINT_KEY',
  );
  assert.ok(
    devComposeText.includes(FINGERPRINT_DEV_KEY),
    'the local compose uses the public dev key the deploy rejects',
  );
}

describe('the URL fingerprint key is deployed from a GitHub secret', () => {
  const COMPOSE_PROD = readRepo('docker-compose.prod.yml');
  const COMPOSE_DEV = readRepo('docker-compose.yml');
  const assertFingerprintDeploy = (
    deployText,
    buildText,
    composeText,
    devComposeText = COMPOSE_DEV,
  ) => assertUrlFingerprintKeyDeployRules(deployText, buildText, composeText, devComposeText);

  it('is passed through, validated before ssh, and written to a persistent file', () => {
    assertFingerprintDeploy(DEPLOY, BUILD_AND_DEPLOY, COMPOSE_PROD);
  });

  it('control: the rules fail when any link of the chain is removed', () => {
    assertFails(assertFingerprintDeploy, DEPLOY, BUILD_AND_DEPLOY, COMPOSE_PROD, '');
    assertFails(
      assertFingerprintDeploy,
      DEPLOY,
      mutate(BUILD_AND_DEPLOY, 'URL_FINGERPRINT_KEY: ${{ secrets.URL_FINGERPRINT_KEY }}', ''),
      COMPOSE_PROD,
    );
    assertFails(
      assertFingerprintDeploy,
      mutate(
        DEPLOY,
        'URL_FINGERPRINT_KEY:\n        required: true',
        'URL_FINGERPRINT_KEY:\n        required: false',
      ),
      BUILD_AND_DEPLOY,
      COMPOSE_PROD,
    );
    assertFails(
      assertFingerprintDeploy,
      mutate(DEPLOY, `- name: ${FINGERPRINT_VALIDATE_NAME}`, '- name: Check fingerprint key'),
      BUILD_AND_DEPLOY,
      COMPOSE_PROD,
    );
    assertFails(
      assertFingerprintDeploy,
      mutate(
        DEPLOY,
        '"${URL_FINGERPRINT_KEY}" =~ ^[0-9a-f]{64}$',
        '"${URL_FINGERPRINT_KEY}" =~ ^.*$',
      ),
      BUILD_AND_DEPLOY,
      COMPOSE_PROD,
    );
    assertFails(
      assertFingerprintDeploy,
      mutate(DEPLOY, `== "${FINGERPRINT_DEV_KEY}"`, '== "x"'),
      BUILD_AND_DEPLOY,
      COMPOSE_PROD,
    );
    assertFails(
      assertFingerprintDeploy,
      mutate(DEPLOY, '"${URL_FINGERPRINT_KEY}" == "${DELIVERY_MASTER_KEY}"', 'false'),
      BUILD_AND_DEPLOY,
      COMPOSE_PROD,
    );
    assertFails(
      assertFingerprintDeploy,
      mutate(DEPLOY, '"${URL_FINGERPRINT_KEY}" == "${DELIVERY_MASTER_KEY_PREVIOUS}"', 'false'),
      BUILD_AND_DEPLOY,
      COMPOSE_PROD,
    );
    assertFails(
      assertFingerprintDeploy,
      mutate(
        DEPLOY,
        'printf "%s" "${URL_FINGERPRINT_KEY_VALUE}" > ./secrets-persistent/URL_FINGERPRINT_KEY;',
        'true;',
      ),
      BUILD_AND_DEPLOY,
      COMPOSE_PROD,
    );
    assertFails(
      assertFingerprintDeploy,
      mutate(DEPLOY, '[ -s ./secrets-persistent/URL_FINGERPRINT_KEY ]', 'true'),
      BUILD_AND_DEPLOY,
      COMPOSE_PROD,
    );
    assertFails(
      assertFingerprintDeploy,
      mutate(DEPLOY, 'chmod 644 ./secrets-persistent/URL_FINGERPRINT_KEY;', 'true;'),
      BUILD_AND_DEPLOY,
      COMPOSE_PROD,
    );
    assertFails(
      assertFingerprintDeploy,
      mutate(
        DEPLOY,
        'URL_FINGERPRINT_KEY_VALUE="${{ secrets.URL_FINGERPRINT_KEY }}"',
        'URL_FINGERPRINT_KEY_VALUE=""',
      ),
      BUILD_AND_DEPLOY,
      COMPOSE_PROD,
    );
    const fpValidateStart = DEPLOY.indexOf(`      - name: ${FINGERPRINT_VALIDATE_NAME}`);
    const fpSshStart = DEPLOY.indexOf('      - name: Install SSH key');
    const fpBlock = DEPLOY.slice(fpValidateStart, fpSshStart);
    const fpReordered =
      DEPLOY.slice(0, fpValidateStart) +
      DEPLOY.slice(fpSshStart).replace(
        '      - name: Deploy Docker Compose Stack',
        `${fpBlock}      - name: Deploy Docker Compose Stack`,
      );
    assertFails(assertFingerprintDeploy, fpReordered, BUILD_AND_DEPLOY, COMPOSE_PROD);
    assertFails(
      assertFingerprintDeploy,
      DEPLOY,
      BUILD_AND_DEPLOY,
      mutate(
        COMPOSE_PROD,
        '      - DELIVERY_URL_FINGERPRINT_KEY_FILE=/run/secrets/URL_FINGERPRINT_KEY\n',
        '',
      ),
    );
    assertFails(
      assertFingerprintDeploy,
      DEPLOY,
      BUILD_AND_DEPLOY,
      mutate(COMPOSE_PROD, '      - URL_FINGERPRINT_KEY\n', ''),
    );
    assertFails(
      assertFingerprintDeploy,
      DEPLOY,
      BUILD_AND_DEPLOY,
      mutate(COMPOSE_PROD, 'file: ./secrets-persistent/URL_FINGERPRINT_KEY', 'file: ./x'),
    );
    assertFails(
      assertFingerprintDeploy,
      DEPLOY,
      BUILD_AND_DEPLOY,
      `${COMPOSE_PROD}\n      - DELIVERY_URL_FINGERPRINT_KEY=inline\n`,
    );
  });

  describe('the real Validate step script', () => {
    const script = stepByName(DEPLOY, DEPLOY_JOB, FINGERPRINT_VALIDATE_NAME).run;
    const validKey = 'a1'.repeat(32);
    const masterKey = 'b2'.repeat(32);
    const previousKey = 'c3'.repeat(32);

    const runValidate = ({ key, master = masterKey, previous = '' }) => {
      const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], {
        env: {
          PATH: process.env.PATH,
          URL_FINGERPRINT_KEY: key,
          DELIVERY_MASTER_KEY: master,
          DELIVERY_MASTER_KEY_PREVIOUS: previous,
        },
        encoding: 'utf8',
      });
      assert.equal(result.error, undefined, 'bash spawned');
      return { status: result.status, output: `${result.stdout}${result.stderr}` };
    };

    const badCases = {
      empty: { key: '' },
      'too short (63 chars)': { key: validKey.slice(0, 63) },
      uppercase: { key: validKey.toUpperCase() },
      'the public dev value': { key: FINGERPRINT_DEV_KEY },
      'equal to the master key': { key: masterKey },
      'equal to the previous master key': { key: previousKey, previous: previousKey },
    };

    for (const [label, input] of Object.entries(badCases)) {
      it(`rejects ${label} without printing the value`, () => {
        const { status, output } = runValidate(input);
        assert.equal(status, 1, 'exits with the script failure code');
        if (input.key !== '') {
          assert.ok(!output.includes(input.key), 'the value is never printed');
        }
      });
    }

    it('accepts a valid value, with or without a previous key', () => {
      assert.equal(runValidate({ key: validKey }).status, 0);
      assert.equal(runValidate({ key: validKey, previous: previousKey }).status, 0);
    });
  });
});

const VAPID_NAMES = ['DELIVERY_VAPID_PRIVATE_KEY', 'DELIVERY_VAPID_SUBJECT'];
const VAPID_VALIDATE_NAME = 'Validate VAPID secrets';
// Accepted fixtures: keep in step with TestNewVAPIDKeysAcceptsTheDeployValidateFixtures in
// delivery-api/internal/webpush/vapid_test.go (a fixture added here is added there).
const VAPID_KEY = 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA';
const VAPID_SUBJECT_MAILTO = 'mailto:ops@example.com';
const VAPID_SUBJECT_HTTPS = 'https://example.com/contact';

function assertVapidDeployRules(deployText, buildText, composeText, devComposeText) {
  const deploy = stripComments(deployText);
  for (const name of VAPID_NAMES) {
    assert.ok(
      new RegExp(`^ {6}${name}:\\n {8}required: false`, 'm').test(deployText),
      `${name} is an optional workflow_call secret`,
    );
    assert.ok(
      buildText.includes(`${name}: \${{ secrets.${name} }}`),
      `${name} is passed through by prod-build-and-deploy.yml`,
    );
    assert.ok(
      deploy.includes(`${name}_VALUE="\${{ secrets.${name} }}";`),
      `${name} is interpolated into the ssh script`,
    );
    assert.ok(
      deploy.includes(`if [ -n "\${${name}_VALUE}" ]; then`) &&
        deploy.includes(`printf "%s" "\${${name}_VALUE}" > ./secrets-persistent/${name};`),
      `${name} is written when set`,
    );
    assert.ok(
      deploy.includes(`: > ./secrets-persistent/${name};`),
      `${name} file is truncated to empty when unset`,
    );
    assert.ok(
      deploy.includes(`chmod 644 ./secrets-persistent/${name};`),
      `${name} file gets the same mode as the other secrets`,
    );
    assert.ok(
      !deploy.includes(`[ -s ./secrets-persistent/${name} ]`),
      `${name} may be empty, so there is no non-empty abort`,
    );
    assert.ok(
      composeText.includes(`- ${name}_FILE=/run/secrets/${name}`),
      `prod compose reads ${name} as a file secret`,
    );
    assert.ok(
      new RegExp(`^ {6}- ${name}$`, 'm').test(composeText),
      `delivery-api lists ${name} in its secrets`,
    );
    assert.ok(
      new RegExp(`^ {2}${name}:\\n {4}file: \\./secrets-persistent/${name}$`, 'm').test(
        composeText,
      ),
      `the top-level secret reads ./secrets-persistent/${name}`,
    );
    assert.ok(
      devComposeText.includes(`- ${name}=\${${name}:-}`),
      `local compose keeps the plain ${name} passthrough`,
    );
  }
  assert.ok(
    !/^\s*- DELIVERY_VAPID_(PRIVATE_KEY|SUBJECT)=/m.test(composeText),
    'prod compose has no plain VAPID env line',
  );
  const validate = deploy.indexOf(`- name: ${VAPID_VALIDATE_NAME}`);
  assert.ok(validate >= 0, 'a runner-side validate step exists');
  const sshPositions = ['- name: Install SSH key', 'ssh -T', 'scp']
    .map((marker) => deploy.indexOf(marker))
    .filter((position) => position >= 0);
  assert.ok(validate < Math.min(...sshPositions), 'VAPID is validated before the first ssh step');
  const step = stepByName(deployText, DEPLOY_JOB, VAPID_VALIDATE_NAME);
  assert.deepEqual(
    step.envKeys,
    VAPID_NAMES,
    'the validate step env carries exactly the two secrets',
  );
  assert.ok(step.run.includes('both be set or both be unset'), 'a half-set pair is rejected');
  assert.ok(
    step.run.includes('=~ ^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]=?$'),
    'the key shape is checked',
  );
  assert.ok(step.run.includes('-gt 256'), 'the subject length is capped');
  assert.ok(step.run.includes('=~ ^(mailto:'), 'the subject shape is checked');
}

describe('the VAPID key and subject are deployed as optional secrets', () => {
  const COMPOSE_PROD = readRepo('docker-compose.prod.yml');
  const COMPOSE_DEV = readRepo('docker-compose.yml');
  const check = (deployText, buildText, composeText, devComposeText = COMPOSE_DEV) =>
    assertVapidDeployRules(deployText, buildText, composeText, devComposeText);

  it('is passed through, validated before ssh, written to persistent files and mounted', () => {
    check(DEPLOY, BUILD_AND_DEPLOY, COMPOSE_PROD);
  });

  it('control: the rules fail when any link of the chain is removed', () => {
    assertFails(check, DEPLOY, BUILD_AND_DEPLOY, COMPOSE_PROD, '');
    for (const name of VAPID_NAMES) {
      assertFails(
        check,
        mutate(DEPLOY, `${name}:\n        required: false`, `${name}:\n        required: true`),
        BUILD_AND_DEPLOY,
        COMPOSE_PROD,
      );
      assertFails(
        check,
        DEPLOY,
        mutate(BUILD_AND_DEPLOY, `${name}: \${{ secrets.${name} }}`, ''),
        COMPOSE_PROD,
      );
      assertFails(
        check,
        mutate(DEPLOY, `${name}_VALUE="\${{ secrets.${name} }}";`, `${name}_VALUE="";`),
        BUILD_AND_DEPLOY,
        COMPOSE_PROD,
      );
      assertFails(
        check,
        mutate(DEPLOY, `printf "%s" "\${${name}_VALUE}" > ./secrets-persistent/${name};`, 'true;'),
        BUILD_AND_DEPLOY,
        COMPOSE_PROD,
      );
      assertFails(
        check,
        mutate(DEPLOY, `: > ./secrets-persistent/${name};`, 'true;'),
        BUILD_AND_DEPLOY,
        COMPOSE_PROD,
      );
      assertFails(
        check,
        mutate(DEPLOY, `chmod 644 ./secrets-persistent/${name};`, 'true;'),
        BUILD_AND_DEPLOY,
        COMPOSE_PROD,
      );
      assertFails(
        check,
        `${DEPLOY}\n[ -s ./secrets-persistent/${name} ] || exit 1;\n`,
        BUILD_AND_DEPLOY,
        COMPOSE_PROD,
      );
      assertFails(
        check,
        DEPLOY,
        BUILD_AND_DEPLOY,
        mutate(COMPOSE_PROD, `      - ${name}_FILE=/run/secrets/${name}\n`, ''),
      );
      assertFails(check, DEPLOY, BUILD_AND_DEPLOY, mutate(COMPOSE_PROD, `      - ${name}\n`, ''));
      assertFails(
        check,
        DEPLOY,
        BUILD_AND_DEPLOY,
        mutate(COMPOSE_PROD, `file: ./secrets-persistent/${name}`, 'file: ./x'),
      );
      // Negative control: restore the old plain passthrough into the prod compose text.
      assertFails(
        check,
        DEPLOY,
        BUILD_AND_DEPLOY,
        `${COMPOSE_PROD}\n      - ${name}=\${${name}:-}\n`,
      );
      assertFails(
        check,
        DEPLOY,
        BUILD_AND_DEPLOY,
        COMPOSE_PROD,
        mutate(COMPOSE_DEV, `- ${name}=\${${name}:-}`, `- ${name}=x`),
      );
    }
    // The validate step env must carry exactly the two secrets: a renamed key fails.
    assertFails(
      check,
      mutate(
        DEPLOY,
        '          DELIVERY_VAPID_SUBJECT: ${{ secrets.DELIVERY_VAPID_SUBJECT }}',
        '          DELIVERY_VAPID_SUBJECT_RENAMED: ${{ secrets.DELIVERY_VAPID_SUBJECT }}',
      ),
      BUILD_AND_DEPLOY,
      COMPOSE_PROD,
    );
    assertFails(
      check,
      mutate(
        DEPLOY,
        '          DELIVERY_VAPID_SUBJECT: ${{ secrets.DELIVERY_VAPID_SUBJECT }}',
        '          DELIVERY_VAPID_SUBJECT: ${{ secrets.DELIVERY_VAPID_SUBJECT }}\n          EXTRA_KEY: x',
      ),
      BUILD_AND_DEPLOY,
      COMPOSE_PROD,
    );
    assertFails(
      check,
      mutate(DEPLOY, `- name: ${VAPID_VALIDATE_NAME}`, '- name: Check VAPID'),
      BUILD_AND_DEPLOY,
      COMPOSE_PROD,
    );
    assertFails(
      check,
      mutate(DEPLOY, 'both be set or both be unset', 'be fine'),
      BUILD_AND_DEPLOY,
      COMPOSE_PROD,
    );
    assertFails(
      check,
      mutate(DEPLOY, '[AEIMQUYcgkosw048]', '[A-Za-z0-9_-]'),
      BUILD_AND_DEPLOY,
      COMPOSE_PROD,
    );
    assertFails(check, mutate(DEPLOY, '-gt 256', '-gt 99999'), BUILD_AND_DEPLOY, COMPOSE_PROD);
    assertFails(check, mutate(DEPLOY, '=~ ^(mailto:', '=~ ^(.*'), BUILD_AND_DEPLOY, COMPOSE_PROD);
    const validateStart = DEPLOY.indexOf(`      - name: ${VAPID_VALIDATE_NAME}`);
    const sshStart = DEPLOY.indexOf('      - name: Install SSH key');
    const block = DEPLOY.slice(validateStart, sshStart);
    const reordered =
      DEPLOY.slice(0, validateStart) +
      DEPLOY.slice(sshStart).replace(
        '      - name: Deploy Docker Compose Stack',
        `${block}      - name: Deploy Docker Compose Stack`,
      );
    assertFails(check, reordered, BUILD_AND_DEPLOY, COMPOSE_PROD);
  });

  describe('the real Validate VAPID step script', () => {
    const script = stepByName(DEPLOY, DEPLOY_JOB, VAPID_VALIDATE_NAME).run;
    const BOTH = 'both be set or both be unset';
    const KEY_MSG = 'unpadded base64url';
    const LEN_MSG = 'at most 256 bytes';
    const SUBJECT_MSG = 'mailto:<address> or an https';

    const runValidate = (env) => {
      const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], {
        env: { PATH: process.env.PATH, ...env },
        encoding: 'utf8',
      });
      assert.equal(result.error, undefined, 'bash spawned');
      return { status: result.status, output: `${result.stdout}${result.stderr}` };
    };
    const vars = (key, subject) => ({
      DELIVERY_VAPID_PRIVATE_KEY: key,
      DELIVERY_VAPID_SUBJECT: subject,
    });

    it('accepts both unset (empty strings and absent)', () => {
      assert.equal(runValidate(vars('', '')).status, 0);
      assert.equal(runValidate({}).status, 0);
    });

    it('accepts valid pairs', () => {
      assert.equal(runValidate(vars(VAPID_KEY, VAPID_SUBJECT_MAILTO)).status, 0);
      assert.equal(runValidate(vars(VAPID_KEY, VAPID_SUBJECT_HTTPS)).status, 0);
      assert.equal(runValidate(vars(`${VAPID_KEY}=`, VAPID_SUBJECT_MAILTO)).status, 0);
    });

    const rejected = {
      'only the key': [vars(VAPID_KEY, ''), BOTH],
      'only the subject': [vars('', VAPID_SUBJECT_MAILTO), BOTH],
      'a 42 char key': [vars(VAPID_KEY.slice(0, 42), VAPID_SUBJECT_MAILTO), KEY_MSG],
      'a 44 char key': [vars(`${VAPID_KEY}A`, VAPID_SUBJECT_MAILTO), KEY_MSG],
      'a key with +': [vars(`+${VAPID_KEY.slice(1)}`, VAPID_SUBJECT_MAILTO), KEY_MSG],
      'a key with /': [vars(`/${VAPID_KEY.slice(1)}`, VAPID_SUBJECT_MAILTO), KEY_MSG],
      'a key with a bad last char': [
        vars(`${VAPID_KEY.slice(0, 42)}B`, VAPID_SUBJECT_MAILTO),
        KEY_MSG,
      ],
      'a key with a trailing newline': [vars(`${VAPID_KEY}\n`, VAPID_SUBJECT_MAILTO), KEY_MSG],
      'an http subject': [vars(VAPID_KEY, 'http://example.com'), SUBJECT_MSG],
      'an https subject with userinfo': [vars(VAPID_KEY, 'https://user@example.com'), SUBJECT_MSG],
      'an empty mailto': [vars(VAPID_KEY, 'mailto:'), SUBJECT_MSG],
      'a subject with a space': [vars(VAPID_KEY, 'mailto:ops @example.com'), SUBJECT_MSG],
      'a subject with a quote': [vars(VAPID_KEY, "mailto:o'ps@example.com"), SUBJECT_MSG],
      'a subject with a dollar': [vars(VAPID_KEY, 'mailto:o$ps@example.com'), SUBJECT_MSG],
      'a 257 byte subject': [vars(VAPID_KEY, `mailto:${'a'.repeat(250)}`), LEN_MSG],
    };

    for (const [label, [env, fragment]] of Object.entries(rejected)) {
      it(`rejects ${label} without printing the value`, () => {
        const { status, output } = runValidate(env);
        assert.equal(status, 1, 'exits with the script failure code');
        assert.ok(output.includes(fragment), `output names the rule: ${fragment}`);
        assert.ok(output.includes('nothing was copied or changed on the VPS'));
        for (const value of Object.values(env)) {
          // The bare scheme "mailto:" is part of the rule message itself, so it cannot be a secret.
          if (value !== '' && value !== 'mailto:')
            assert.ok(!output.includes(value), 'the value is never printed');
        }
      });
    }
  });
});
