// Structural contract test for .github/workflows/CI.yml: every caller job starts at once (no `needs:`), and the check
// contexts the callers report (`<caller name> / <callee job name>`) still include the nine contexts the `main` ruleset
// requires. The ruleset read itself stays a manual check, so the required set is recorded here. Text parsing only (no
// YAML parser), same style as ci-integration-contract.test.mjs. Every assertion has a mutation control: a minimal
// change to a fixture STRING (never the real file) must make the same assertion throw.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readRepo = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

const CI = readRepo('.github/workflows/CI.yml');

// job id -> expected caller name
const CALLERS = {
  format: 'Code Quality',
  lint: 'Code Quality',
  test: 'Test',
  'integration-test': 'Integration Test',
  'harness-test': 'Harness Test',
  'build-image-test': 'Test Build Docker Container',
};

// Contexts the `main` ruleset (id 18880704) requires today.
const REQUIRED_CONTEXTS = [
  'Code Quality / Format',
  'Code Quality / Lint',
  'Test / Test',
  'Test / End-to-end',
  'Test / Setup page end-to-end',
  'Test / Backup tests',
  'Integration Test / Integration',
  'Integration Test / Integration (database packages)',
  // The two database shard legs report their own checks; `Integration (database packages)` above is reported by the
  // gate job (IntegrationDBGate), not by a leg.
  'Integration Test / Integration (database packages shard 1)',
  'Integration Test / Integration (database packages shard 2)',
  'Integration Test / Backup live round trip',
  // Reported by the IntegrationHold job.
  'Integration Test / Integration (hold unrouted)',
  'Test Build Docker Container / Build image',
  'Test Build Docker Container / Build delivery-api image',
];

// Contexts reported by CI that the ruleset does not require (a new job is listed here until the manual ruleset edit
// adds it to REQUIRED_CONTEXTS). The two stack shard legs stay not-required on purpose: the `Integration` gate
// (IntegrationGate) fails whenever a leg fails, so requiring the legs would double-gate and tie the ruleset to the
// shard count. This differs from the database legs above, which are required; for the stack, the `Integration` gate is
// the only requirement.
const REPORTED_NOT_REQUIRED = [
  'Integration Test / Integration (stack shard 1)',
  'Integration Test / Integration (stack shard 2)',
  // The IntegrationReminders job (reminders loop on/off); not in the ruleset until the manual edit adds it.
  'Integration Test / Integration (reminders)',
  // Reported by test-harness.yml; making it required is an operator action (branch protection).
  'Harness Test / Integration (harness sinks)',
];

function stripComments(text) {
  return text
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n');
}

/** Caller jobs of a workflow text: id, name, uses, needs (raw lines). */
function callerJobs(text) {
  const lines = stripComments(text).split('\n');
  const jobsAt = lines.findIndex((line) => line === 'jobs:');
  assert.ok(jobsAt !== -1, 'jobs: exists');
  const jobs = [];
  for (const line of lines.slice(jobsAt + 1)) {
    const header = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (header) {
      jobs.push({ id: header[1], name: null, uses: null, needs: false });
      continue;
    }
    const job = jobs[jobs.length - 1];
    if (!job) continue;
    const name = /^ {4}name: (.+)$/.exec(line);
    if (name) job.name = name[1].trim();
    const uses = /^ {4}uses: (.+)$/.exec(line);
    if (uses) job.uses = uses[1].trim();
    if (/^ {4}needs:/.test(line)) job.needs = true;
  }
  return jobs;
}

/**
 * Job names defined in a callee workflow (`  Id:` at indent 2 followed by `    name:` at indent 4). A name that
 * uses `${{ matrix.<key> }}` is expanded over that job's `<key>: [a, b]` matrix list (one name per leg).
 */
function calleeJobNames(text) {
  const lines = stripComments(text).split('\n');
  const jobsAt = lines.findIndex((line) => line === 'jobs:');
  assert.ok(jobsAt !== -1, 'callee jobs: exists');
  const jobs = [];
  for (const line of lines.slice(jobsAt + 1)) {
    if (/^ {2}[A-Za-z0-9_-]+:\s*$/.test(line)) {
      jobs.push({ name: null, matrix: {} });
      continue;
    }
    const job = jobs[jobs.length - 1];
    if (!job) continue;
    const name = /^ {4}name: (.+)$/.exec(line);
    if (name && job.name === null) job.name = name[1].trim();
    const list = /^ {8}([A-Za-z0-9_-]+): \[([^\]]*)\]\s*$/.exec(line);
    if (list) {
      job.matrix[list[1]] = list[2]
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean);
    }
  }
  const names = [];
  for (const job of jobs) {
    if (job.name === null) continue;
    const keys = [...job.name.matchAll(/\$\{\{ matrix\.([A-Za-z0-9_-]+) \}\}/g)].map(
      (match) => match[1],
    );
    if (keys.length === 0) {
      names.push(job.name);
      continue;
    }
    assert.equal(new Set(keys).size, 1, `one matrix key in the name ${job.name}`);
    const values = job.matrix[keys[0]];
    assert.ok(values && values.length > 0, `matrix list for ${keys[0]} in ${job.name}`);
    for (const value of values) {
      names.push(job.name.replaceAll(`\${{ matrix.${keys[0]} }}`, value));
    }
  }
  return names;
}

function assertNoNeeds(text) {
  const jobs = callerJobs(text);
  assert.deepEqual(
    jobs.map((job) => job.id),
    Object.keys(CALLERS),
    'caller job ids',
  );
  for (const job of jobs) {
    assert.equal(job.needs, false, `job ${job.id} has no needs:`);
  }
}

function assertCallerNames(text) {
  for (const job of callerJobs(text)) {
    assert.equal(job.name, CALLERS[job.id], `caller name of ${job.id}`);
  }
}

function reportedContexts(text, readCallee = readRepo) {
  const contexts = [];
  for (const job of callerJobs(text)) {
    assert.ok(job.uses, `job ${job.id} has uses:`);
    const callee = readCallee(job.uses.replace(/^\.\//, ''));
    for (const calleeName of calleeJobNames(callee)) {
      contexts.push(`${job.name} / ${calleeName}`);
    }
  }
  return contexts;
}

function assertRequiredReported(text, readCallee = readRepo) {
  const reported = reportedContexts(text, readCallee);
  for (const required of REQUIRED_CONTEXTS) {
    assert.ok(reported.includes(required), `required context reported: ${required}`);
  }
}

describe('CI.yml starts every heavy job at once', () => {
  it('has no needs: on any caller job', () => {
    assertNoNeeds(CI);
  });

  it('control: re-adding needs: lint is caught', () => {
    const mutated = CI.replace(
      '  test:\n    name: Test\n',
      '  test:\n    name: Test\n    needs: lint\n',
    );
    assert.notEqual(mutated, CI);
    assert.throws(() => assertNoNeeds(mutated));
  });

  it('keeps every caller name', () => {
    assertCallerNames(CI);
  });

  it('control: renaming a caller is caught', () => {
    const mutated = CI.replace('name: Integration Test', 'name: Integration Tests');
    assert.notEqual(mutated, CI);
    assert.throws(() => assertCallerNames(mutated));
  });
});

describe('CI.yml reports every required context', () => {
  it('reported set contains the required set', () => {
    assertRequiredReported(CI);
  });

  it('recorded not-required contexts are actually reported', () => {
    const reported = reportedContexts(CI);
    for (const context of REPORTED_NOT_REQUIRED) {
      assert.ok(reported.includes(context), `reported: ${context}`);
    }
    for (const context of REPORTED_NOT_REQUIRED) {
      assert.ok(!REQUIRED_CONTEXTS.includes(context), `not required: ${context}`);
    }
  });

  it('the reported set is exactly the required plus the recorded not-required contexts', () => {
    assert.deepEqual(
      [...reportedContexts(CI)].sort(),
      [...REQUIRED_CONTEXTS, ...REPORTED_NOT_REQUIRED].sort(),
    );
  });

  it('control: renaming the shard leg name template changes the expanded set', () => {
    const mutatedCallee = (rel) => {
      const text = readRepo(rel);
      return rel.endsWith('test-integration.yml')
        ? text.replace('name: Integration (database packages shard ', 'name: DB shard ')
        : text;
    };
    assert.notEqual(
      mutatedCallee('.github/workflows/test-integration.yml'),
      readRepo('.github/workflows/test-integration.yml'),
    );
    assert.notDeepEqual(
      reportedContexts(CI, mutatedCallee).sort(),
      [...REQUIRED_CONTEXTS, ...REPORTED_NOT_REQUIRED].sort(),
    );
  });

  it('control: renaming the stack leg name template changes the expanded set', () => {
    const mutatedCallee = (rel) => {
      const text = readRepo(rel);
      return rel.endsWith('test-integration.yml')
        ? text.replace('name: Integration (stack shard ', 'name: Stack shard ')
        : text;
    };
    assert.notEqual(
      mutatedCallee('.github/workflows/test-integration.yml'),
      readRepo('.github/workflows/test-integration.yml'),
    );
    assert.notDeepEqual(
      reportedContexts(CI, mutatedCallee).sort(),
      [...REQUIRED_CONTEXTS, ...REPORTED_NOT_REQUIRED].sort(),
    );
  });

  it('control: renaming the Backup tests job changes the reported set', () => {
    const mutatedCallee = (rel) => {
      const text = readRepo(rel);
      return rel.endsWith('test.yml')
        ? text.replace('    name: Backup tests\n', '    name: Backup suite\n')
        : text;
    };
    assert.notEqual(
      mutatedCallee('.github/workflows/test.yml'),
      readRepo('.github/workflows/test.yml'),
    );
    assert.notDeepEqual(
      reportedContexts(CI, mutatedCallee).sort(),
      [...REQUIRED_CONTEXTS, ...REPORTED_NOT_REQUIRED].sort(),
    );
  });

  it('control: a renamed caller drops a required context', () => {
    const mutated = CI.replace('name: Test Build Docker Container', 'name: Image Build');
    assert.notEqual(mutated, CI);
    assert.throws(() => assertRequiredReported(mutated));
  });

  it('control: a renamed callee job drops a required context', () => {
    const mutatedCallee = (rel) => {
      const text = readRepo(rel);
      return rel.endsWith('lint.yml')
        ? text.replace('    name: Lint\n', '    name: Linting\n')
        : text;
    };
    assert.notEqual(
      mutatedCallee('.github/workflows/lint.yml'),
      readRepo('.github/workflows/lint.yml'),
    );
    assert.throws(() => assertRequiredReported(CI, mutatedCallee));
  });
});
