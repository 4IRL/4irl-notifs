// Contract test for the Makefile's database-job sharding (DELIVERY_DB_SHARD=N/M). The shards must cover every
// database-only package exactly once, bad values must fail loudly, and the run target must take its packages
// from `delivery-integration-test-db-list` with its guards. Every mutation control runs a mutated COPY of the
// Makefile (`make -f <copy> -C <root>`, never the real one) and must make the named assertion fail.
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertGoAvailable, detectGo, goCaseOptions } from './go-availability.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAKEFILE = readFileSync(path.join(ROOT, 'Makefile'), 'utf8');
const LIST = 'delivery-integration-test-db-list';
const RUN = 'delivery-integration-test-db';
const DUMMY_DSN = 'postgres://unused@127.0.0.1:1/none?sslmode=disable';
const SHIPPED = ['1/2', '2/2'];
const HEARTBEAT = 'github.com/4IRL/4irl-notifs/delivery-api/internal/heartbeat';
const MESSAGE = 'github.com/4IRL/4irl-notifs/delivery-api/internal/message';

const hasGo = detectGo();
const goOptions = goCaseOptions({ hasGo, ci: process.env.CI });
const scratch = mkdtempSync(path.join(os.tmpdir(), 'db-shards-test-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

let copyCounter = 0;
function mutatedCopy(from, to) {
  assert.ok(MAKEFILE.includes(from), `the mutation target is in the Makefile: ${from}`);
  const copy = path.join(scratch, `Makefile.${(copyCounter += 1)}`);
  writeFileSync(
    copy,
    MAKEFILE.replace(from, () => to),
  ); // a function replacer keeps `$$` literal (a string replacement would collapse it to `$`)
  return copy;
}

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  delete env.DELIVERY_DB_SHARD;
  delete env.NOTIFS_DELIVERY_TEST_DSN;
  // Under `make scripts-test` the outer make's flags must not leak into these inner makes.
  for (const name of ['MAKEFLAGS', 'MAKELEVEL', 'MFLAGS']) delete env[name];
  return { ...env, ...extra };
}

const SPAWN_TIMEOUT_MS = 120000;

function assertSpawned(result, what) {
  assert.equal(result.error, undefined, `${what} did not run to completion: ${result.error}`);
}

function makeFile(makefile, target, vars, env) {
  const fileArgs = makefile ? ['-f', makefile] : [];
  const result = spawnSync(
    'make',
    ['-s', '--no-print-directory', ...fileArgs, '-C', ROOT, target, ...vars],
    { encoding: 'utf8', env: cleanEnv(env), timeout: SPAWN_TIMEOUT_MS },
  );
  assertSpawned(result, `make ${target} ${vars.join(' ')}`);
  return result;
}

function lines(text) {
  return text.split('\n').filter((line) => line !== '');
}

function goList(args) {
  const result = spawnSync('go', ['list', '-tags', 'integration', ...args], {
    cwd: path.join(ROOT, 'delivery-api'),
    encoding: 'utf8',
    timeout: SPAWN_TIMEOUT_MS,
  });
  assertSpawned(result, `go list ${args.join(' ')}`);
  assert.equal(result.status, 0, result.stderr);
  return lines(result.stdout);
}

function expectedDbPackages() {
  const stack = /^DELIVERY_STACK_INTEGRATION_PKGS := (.+)$/m.exec(MAKEFILE)[1].trim().split(/\s+/);
  const stackResolved = goList(stack);
  return goList(['./...']).filter((pkg) => !stackResolved.includes(pkg));
}

function shardOutputs(makefile, vars = []) {
  return SHIPPED.map((shard) => {
    const result = makeFile(makefile, LIST, [`DELIVERY_DB_SHARD=${shard}`, ...vars]);
    assert.equal(result.status, 0, `list ${shard} exits 0: ${result.stderr}`);
    return { shard, packages: lines(result.stdout) };
  });
}

// The named assertions, each taking a Makefile path (undefined = the real one) so a control can re-run them
// against a mutated copy and expect a failure.
function assertCoverage(makefile) {
  const outputs = shardOutputs(makefile);
  const joined = outputs.flatMap((output) => output.packages).sort();
  assert.deepEqual(
    joined,
    [...expectedDbPackages()].sort(),
    'shards cover every package exactly once',
  );
}

function assertValidPaths(makefile) {
  for (const { shard, packages } of shardOutputs(makefile)) {
    for (const pkg of packages)
      assert.match(pkg, /^[A-Za-z0-9._~/-]+$/, `${shard} line is an import path: ${pkg}`);
    assert.ok(packages.length > 0, `${shard} is non-empty`);
  }
}

function assertNoDuplicates(makefile) {
  const outputs = shardOutputs(makefile);
  const all = outputs.flatMap((output) => output.packages);
  assert.equal(new Set(all).size, all.length, 'no package repeats within or across shards');
}

function assertHeartbeatSeparatedFromMessage(makefile) {
  const [first, second] = shardOutputs(makefile);
  const shardOf = (pkg) =>
    [first, second].filter((output) => output.packages.includes(pkg)).map((output) => output.shard);
  assert.deepEqual(shardOf(HEARTBEAT).length, 1, 'heartbeat is in one shard');
  assert.notDeepEqual(shardOf(HEARTBEAT), shardOf(MESSAGE), 'heartbeat and message are split');
}

const INVALID_VALUES = [
  '0/2',
  '3/2',
  '1/0',
  'a/2',
  '1/b',
  '1',
  '1/',
  '/2',
  '',
  '1-2',
  '1/2/3',
  '1/10',
  '10/10',
  '1/99999999999999999999',
  '1/2 ', // make strips leading whitespace from a command-line value, so only trailing whitespace reaches the recipe
  '1/ 2',
  '-1/2',
];

function assertInvalidValuesFail(makefile) {
  for (const value of INVALID_VALUES) {
    const result = makeFile(makefile, LIST, [`DELIVERY_DB_SHARD=${value}`]);
    assert.notEqual(result.status, 0, `'${value}' exits non-zero`);
    assert.match(result.stderr, /invalid DELIVERY_DB_SHARD/, `'${value}' is named loudly`);
    assert.equal(result.stdout, '', `'${value}' prints no packages`);
  }
}

function runRecipe(makefileText) {
  const start = makefileText.indexOf(`\n${RUN}:`);
  assert.notEqual(start, -1, 'the run target exists');
  const end = makefileText.indexOf('\n\n', start + 1);
  return makefileText.slice(start, end);
}

function assertRunRecipeUsesList(makefileText) {
  const recipe = runRecipe(makefileText);
  assert.ok(
    recipe.includes(
      `$(MAKE) -s --no-print-directory -f $(firstword $(MAKEFILE_LIST)) ${LIST})" || exit 1;`,
    ),
    'the run target calls the list target through the Makefile it came from, with `|| exit 1`',
  );
  assert.ok(recipe.includes('[ -n "$$PKGS" ] || {'), 'the run target stops when the list is empty');
  assert.ok(recipe.includes('$$PKGS'), 'go test runs on the captured list');
  assert.ok(
    recipe.indexOf('NOTIFS_DELIVERY_TEST_DSN is required') < recipe.indexOf(`${LIST})`),
    'the DSN guard comes before the list call',
  );
  assert.ok(
    recipe.indexOf(`${LIST})`) < recipe.indexOf('cd delivery-api'),
    'the list call comes before the recipe cd',
  );
}

function assertRunTargetInvalidShardRunsNothing(makefile) {
  const result = makeFile(makefile, RUN, ['DELIVERY_DB_SHARD=3/2'], {
    NOTIFS_DELIVERY_TEST_DSN: DUMMY_DSN,
  });
  const output = `${result.stdout}\n${result.stderr}`;
  assert.notEqual(result.status, 0, 'the run target exits non-zero');
  assert.match(result.stderr, /invalid DELIVERY_DB_SHARD '3\/2'/);
  assert.doesNotMatch(output, /=== RUN|^ok |^FAIL|^--- /m, 'no go test output');
  assert.doesNotMatch(output, /packages, -p/, 'no package-count line');
}

describe('database job sharding', () => {
  it('has Go available when CI is set (a missing toolchain fails instead of skipping)', () => {
    assertGoAvailable({ hasGo, ci: process.env.CI });
  });

  it('shard 1 plus shard 2 cover every database-only package exactly once', goOptions, () => {
    assertCoverage(undefined);
  });

  it('every shard line is a go list import path and shards are non-empty', goOptions, () => {
    assertValidPaths(undefined);
  });

  it('no package repeats within or across shards', goOptions, () => {
    assertNoDuplicates(undefined);
  });

  it('internal/heartbeat and internal/message are in different shards', goOptions, () => {
    assertHeartbeatSeparatedFromMessage(undefined);
  });

  it('with the variable fully unset the list is every database-only package', goOptions, () => {
    const result = makeFile(undefined, LIST, []);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(lines(result.stdout).sort(), [...expectedDbPackages()].sort());
  });

  it(
    'every invalid value fails loudly on the list target and prints no packages',
    goOptions,
    () => {
      assertInvalidValuesFail(undefined);
    },
  );

  it('a named package that does not resolve fails naming it', goOptions, () => {
    const result = makeFile(undefined, LIST, [
      'DELIVERY_DB_SHARD=1/2',
      'DELIVERY_DB_SHARD1_PKGS=./internal/does-not-exist',
    ]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /named package \.\/internal\/does-not-exist .*does not resolve/);
  });

  it('M=3 with an undefined or empty second list fails loudly', goOptions, () => {
    for (const vars of [[], ['DELIVERY_DB_SHARD2_PKGS=']]) {
      const result = makeFile(undefined, LIST, ['DELIVERY_DB_SHARD=3/3', ...vars]);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /DELIVERY_DB_SHARD2_PKGS is undefined or empty/);
    }
  });

  it('M=3 works with a second list and the same package in two lists fails', goOptions, () => {
    const ok = makeFile(undefined, LIST, [
      'DELIVERY_DB_SHARD=2/3',
      'DELIVERY_DB_SHARD2_PKGS=./internal/message',
    ]);
    assert.equal(ok.status, 0, ok.stderr);
    assert.deepEqual(lines(ok.stdout), [MESSAGE]);
    const dup = makeFile(undefined, LIST, [
      'DELIVERY_DB_SHARD=1/3',
      'DELIVERY_DB_SHARD2_PKGS=./internal/heartbeat',
    ]);
    assert.notEqual(dup.status, 0);
    assert.match(dup.stderr, /already in an earlier shard list/);
  });

  it('a named stack package (not database-only) fails naming the guard', goOptions, () => {
    const result = makeFile(undefined, LIST, [
      'DELIVERY_DB_SHARD=1/2',
      'DELIVERY_DB_SHARD1_PKGS=./integration',
    ]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /is not a database-only integration package/);
  });

  it('M=2 with an empty first list fails loudly', goOptions, () => {
    const result = makeFile(undefined, LIST, ['DELIVERY_DB_SHARD=2/2', 'DELIVERY_DB_SHARD1_PKGS=']);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /DELIVERY_DB_SHARD1_PKGS is undefined or empty/);
  });

  it('the M=3 remainder excludes both named lists', goOptions, () => {
    const result = makeFile(undefined, LIST, [
      'DELIVERY_DB_SHARD=3/3',
      'DELIVERY_DB_SHARD2_PKGS=./internal/message',
    ]);
    assert.equal(result.status, 0, result.stderr);
    const first = makeFile(undefined, LIST, [
      'DELIVERY_DB_SHARD=1/3',
      'DELIVERY_DB_SHARD2_PKGS=./internal/message',
    ]);
    assert.equal(first.status, 0, first.stderr);
    const named = [...lines(first.stdout), MESSAGE];
    assert.ok(named.includes(HEARTBEAT), 'the default first list is part of the exclusion');
    const expected = expectedDbPackages().filter((pkg) => !named.includes(pkg));
    assert.deepEqual(lines(result.stdout).sort(), [...expected].sort());
  });

  it('an empty remainder shard fails loudly', goOptions, () => {
    const result = makeFile(undefined, LIST, [
      'DELIVERY_DB_SHARD=2/2',
      `DELIVERY_DB_SHARD1_PKGS=${expectedDbPackages().join(' ')}`,
    ]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /the remainder shard 2\/2 would be empty/);
  });

  it(
    'the run target runs exactly the packages the list target gives for the shard',
    goOptions,
    () => {
      const copy = mutatedCopy(
        'go test -v -count=1 -p $(DELIVERY_DB_TEST_PARALLEL) -tags integration $$PKGS',
        'echo GOTEST_PKGS $$PKGS',
      );
      const run = makeFile(copy, RUN, ['DELIVERY_DB_SHARD=1/2'], {
        NOTIFS_DELIVERY_TEST_DSN: DUMMY_DSN,
      });
      assert.equal(run.status, 0, run.stderr);
      const echoed = lines(run.stdout).find((line) => line.startsWith('GOTEST_PKGS '));
      assert.ok(echoed, 'the go test line ran');
      const list = makeFile(undefined, LIST, ['DELIVERY_DB_SHARD=1/2']);
      assert.deepEqual(echoed.slice('GOTEST_PKGS '.length).split(' '), lines(list.stdout));
    },
  );

  it('the run target calls the list target with both guards', () => {
    assertRunRecipeUsesList(MAKEFILE);
  });

  it('the run target with an invalid shard fails loudly and runs no tests', goOptions, () => {
    assertRunTargetInvalidShardRunsNothing(undefined);
  });

  it('a stack-package error from the list target reaches the run target', goOptions, () => {
    const result = makeFile(
      undefined,
      RUN,
      ['DELIVERY_STACK_INTEGRATION_PKGS=./internal/does-not-exist'],
      {
        NOTIFS_DELIVERY_TEST_DSN: DUMMY_DSN,
      },
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /stack package \.\/internal\/does-not-exist does not resolve/);
  });
});

describe('database job sharding: mutation controls (mutated Makefile copies)', () => {
  it('dropping heartbeat from shard 1 fails the heartbeat/message separation', goOptions, () => {
    const copy = mutatedCopy(
      'DELIVERY_DB_SHARD1_PKGS := ./internal/heartbeat ',
      'DELIVERY_DB_SHARD1_PKGS := ',
    );
    assert.throws(
      () => assertHeartbeatSeparatedFromMessage(copy),
      /heartbeat and message are split/,
    );
  });

  it(
    'duplicating a package within shard 1 fails the no-duplicate-lines assertion',
    goOptions,
    () => {
      const copy = mutatedCopy(
        'DELIVERY_DB_SHARD1_PKGS := ./internal/heartbeat ',
        'DELIVERY_DB_SHARD1_PKGS := ./internal/heartbeat ./internal/heartbeat ',
      );
      assert.throws(() => assertNoDuplicates(copy), /repeats/);
    },
  );

  it(
    'an invalid value falling through to all packages fails the invalid-value assertion',
    goOptions,
    () => {
      const copy = mutatedCopy(
        '@bad() { echo ',
        `@bad() { printf '%s\\n' "$$DB_PKGS"; exit 0; echo `,
      );
      assert.throws(() => assertInvalidValuesFail(copy), /exits non-zero/);
    },
  );

  it('a remainder that drops packages fails the coverage assertion', goOptions, () => {
    const copy = mutatedCopy(
      `printf '%s\\n' "$$REMAINDER"`,
      `printf '%s\\n' "$$REMAINDER" | head -n 1`,
    );
    assert.throws(() => assertCoverage(copy), /cover every package exactly once/);
  });

  it('a remainder that emits a non-path line fails the valid-path assertion', goOptions, () => {
    const copy = mutatedCopy(
      `printf '%s\\n' "$$REMAINDER"`,
      `echo "not a path!"; printf '%s\\n' "$$REMAINDER"`,
    );
    assert.throws(() => assertValidPaths(copy), /is an import path/);
  });

  it('removing only `|| exit 1` after the capture fails the text assertion', () => {
    const copy = mutatedCopy(`${LIST})" || exit 1;`, `${LIST})";`);
    assert.throws(() => assertRunRecipeUsesList(readFileSync(copy, 'utf8')), /\|\| exit 1/);
  });

  it('removing only the non-empty check fails the text assertion', () => {
    const copy = mutatedCopy(
      '[ -n "$$PKGS" ] || { echo "delivery-integration-test-db: no packages selected" >&2; exit 1; }; \\\n\t',
      '',
    );
    assert.throws(() => assertRunRecipeUsesList(readFileSync(copy, 'utf8')), /list is empty/);
  });

  it('replacing the list call with an inline package list fails the text assertion', () => {
    const copy = mutatedCopy(
      `$(MAKE) -s --no-print-directory -f $(firstword $(MAKEFILE_LIST)) ${LIST})" || exit 1;`,
      'echo ./internal/heartbeat)" || exit 1;',
    );
    assert.throws(() => assertRunRecipeUsesList(readFileSync(copy, 'utf8')), /list target/);
  });

  it("the run target on a copy reaches the copy's own list target (not vacuous)", goOptions, () => {
    const copy = mutatedCopy('@bad() { echo ', '@echo SENTINEL_PKG_LINE; exit 0; bad() { echo ');
    const result = makeFile(copy, RUN, [], { NOTIFS_DELIVERY_TEST_DSN: DUMMY_DSN });
    assert.match(result.stdout, /delivery-integration-test-db: 1 packages, -p/);
    assert.match(`${result.stdout}${result.stderr}`, /SENTINEL_PKG_LINE/, 'the sentinel line ran');
  });

  it('the .PHONY list names the db, db-list and hold targets as separate tokens', () => {
    const phony = MAKEFILE.slice(0, MAKEFILE.indexOf('\n\n')).replace(/\\\n/g, ' ').split(/\s+/);
    for (const target of [
      'delivery-integration-test-db',
      'delivery-integration-test-db-list',
      'delivery-integration-test-hold',
      'delivery-integration-test-hold-run',
    ])
      assert.ok(phony.includes(target), `${target} is a .PHONY token`);
  });
});
