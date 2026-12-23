// Contract test for the Makefile's stack-job sharding (DELIVERY_STACK_SHARD=N/M). Shard 1 is the named list
// DELIVERY_STACK_SHARD1_TESTS (`go test -run`), shard 2 is everything else (`go test -skip`). This file proves
// the named list matches real tests (via exactly two `go test -list` calls) and that the stack-run recipe passes
// the exact argv (via a stub `go`). Mutation controls run on fixture strings or on a mutated COPY of the Makefile.
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertGoAvailable, detectGo, goCaseOptions } from './go-availability.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAKEFILE = readFileSync(path.join(ROOT, 'Makefile'), 'utf8');
const ALLOWLIST = readFileSync(
  path.join(ROOT, 'scripts', 'integration-stack-skip-allowlist.txt'),
  'utf8',
);
const LIST = 'delivery-integration-test-stack-list';
const RUN = 'delivery-integration-test-stack-run';
const INTEGRATION = './integration';
const OTHER_PACKAGES = ['./internal/migrate', './internal/readiness'];
const STACK_PACKAGES = [INTEGRATION, ...OTHER_PACKAGES];
const SPAWN_TIMEOUT_MS = 300000;

const hasGo = detectGo();
const ci = process.env.CI;
const goOptions = goCaseOptions({ hasGo, ci });
const scratch = mkdtempSync(path.join(os.tmpdir(), 'stack-shards-test-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

function lines(text) {
  return text.split('\n').filter((line) => line !== '');
}

function shard1Tokens(makefile = MAKEFILE) {
  const declared = /^DELIVERY_STACK_SHARD1_TESTS := (.+)$/m.exec(makefile);
  assert.ok(declared, 'the Makefile defines DELIVERY_STACK_SHARD1_TESTS');
  return declared[1].trim().split(/\s+/);
}

function alternation(names) {
  return `^(${names.join('|')})$`;
}

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  delete env.DELIVERY_STACK_SHARD;
  // Under `make scripts-test` the outer make's flags must not leak into these inner makes.
  for (const name of ['MAKEFLAGS', 'MAKELEVEL', 'MFLAGS']) delete env[name];
  return { ...env, ...extra };
}

// ---- pure selection logic (takes `go test -list` output as input) ----

// `go test -list` prints each package's names then its `ok  <pkg>  <time>` trailer. Returns Map pkg -> names
// (only names starting with `Test`: Example, Benchmark and Fuzz names are dropped).
export function parseListOutput(output) {
  const packages = new Map();
  let pending = [];
  for (const line of output.split('\n')) {
    const trailer = /^ok\s+(\S+)\s/.exec(line);
    if (trailer) {
      packages.set(trailer[1], pending);
      pending = [];
    } else if (/^Test\S*$/.test(line)) {
      pending.push(line);
    }
  }
  return packages;
}

function packageOf(universe, suffix) {
  const found = [...universe.keys()].filter((pkg) => pkg.endsWith(suffix.replace(/^\./, '')));
  assert.equal(found.length, 1, `the list output has exactly one package ending in ${suffix}`);
  return found[0];
}

// Returns the problems found (empty = fine). `shard1Output` is the output of `go test -list <alternation>
// ./integration`; `runRegex` / `skipRegex` are what the list target prints for shards 1 and 2.
export function findProblems({ tokens, universeOutput, shard1Output, runRegex, skipRegex }) {
  const problems = [];
  const universe = parseListOutput(universeOutput);
  const integrationPkg = packageOf(universe, INTEGRATION);
  const integrationNames = universe.get(integrationPkg);
  const otherPackages = OTHER_PACKAGES.map((suffix) => packageOf(universe, suffix));
  const seen = new Set();
  for (const token of tokens) {
    if (seen.has(token)) problems.push(`duplicate shard-1 token ${token}`);
    seen.add(token);
    if (token.includes('/')) {
      problems.push(
        `shard-1 name ${token} is a subtest name (the anchored regex never matches it)`,
      );
      continue;
    }
    const known = [...universe.values()].some((names) => names.includes(token));
    if (!known) {
      problems.push(`unknown test ${token}`);
      continue;
    }
    if (!integrationNames.includes(token)) {
      problems.push(`shard-1 name ${token} is not a top-level test of ${INTEGRATION}`);
    }
    for (const pkg of otherPackages) {
      if (universe.get(pkg).includes(token))
        problems.push(`shard-1 name ${token} also exists in ${pkg}`);
    }
  }
  const selected = [...(parseListOutput(shard1Output).get(integrationPkg) ?? [])];
  for (const token of new Set(tokens)) {
    if (!token.includes('/') && integrationNames.includes(token) && !selected.includes(token)) {
      problems.push(`shard-1 name ${token} is not selected by the shard-1 -list call`);
    }
  }
  const expected = alternation(tokens);
  if (runRegex !== expected)
    problems.push(`the -run regex differs from the shard-1 alternation: ${runRegex}`);
  if (skipRegex !== runRegex)
    problems.push('the -skip regex is not byte-identical to the -run regex');
  return problems;
}

// ---- real go calls, counted through an injected runner ----

function makeGoRunner() {
  const calls = [];
  const run = (args) => {
    calls.push(args);
    const result = spawnSync('go', args, {
      cwd: path.join(ROOT, 'delivery-api'),
      encoding: 'utf8',
      timeout: SPAWN_TIMEOUT_MS,
      maxBuffer: 64 * 1024 * 1024,
    });
    assert.equal(
      result.error,
      undefined,
      `go ${args.join(' ')} did not run to completion: ${result.error}`,
    );
    assert.equal(result.status, 0, `go ${args.join(' ')} failed: ${result.stderr}`);
    return result.stdout;
  };
  return { run, calls };
}

// The only two go calls of this file: the universe and the shard-1 alternation (the runner is injected so the
// count is enforced structurally, and a fixture control pins it).
export function collectLists({ run, tokens }) {
  const universeOutput = run(['test', '-list', '.*', '-tags', 'integration', ...STACK_PACKAGES]);
  const shard1Output = run([
    'test',
    '-list',
    alternation(tokens),
    '-tags',
    'integration',
    INTEGRATION,
  ]);
  return { universeOutput, shard1Output };
}

function makeList(shard, makefile) {
  const fileArgs = makefile ? ['-f', makefile] : [];
  const result = spawnSync(
    'make',
    ['-s', '--no-print-directory', ...fileArgs, '-C', ROOT, LIST, `DELIVERY_STACK_SHARD=${shard}`],
    { encoding: 'utf8', env: cleanEnv(), timeout: SPAWN_TIMEOUT_MS },
  );
  assert.equal(result.error, undefined, `make ${LIST} did not run: ${result.error}`);
  assert.equal(result.status, 0, `make ${LIST} ${shard} exits 0: ${result.stderr}`);
  return lines(result.stdout);
}

const FIXTURE_UNIVERSE = [
  'TestA',
  'TestB',
  'TestC',
  'ExampleSkipped',
  'ok  \tgithub.com/x/delivery-api/integration\t1.0s',
  'TestM',
  'TestSharedName',
  'ok  \tgithub.com/x/delivery-api/internal/migrate\t0.1s',
  'TestR',
  'ok  \tgithub.com/x/delivery-api/internal/readiness\t0.1s',
  '',
].join('\n');

function fixtureInput(tokens, overrides = {}) {
  const regex = alternation(tokens);
  const names = tokens.filter((token) =>
    ['TestA', 'TestB', 'TestC', 'TestSharedName'].includes(token),
  );
  return {
    tokens,
    universeOutput: FIXTURE_UNIVERSE,
    shard1Output:
      [...new Set(names)].join('\n') + '\nok  \tgithub.com/x/delivery-api/integration\t0.0s\n',
    runRegex: regex,
    skipRegex: regex,
    ...overrides,
  };
}

describe('delivery-integration-stack-shards (selection logic, fixtures)', () => {
  it('accepts a consistent fixture', () => {
    assert.deepEqual(findProblems(fixtureInput(['TestA', 'TestB'])), []);
  });

  it('drops non-Test names and attributes names to the package of their ok trailer', () => {
    const universe = parseListOutput(FIXTURE_UNIVERSE);
    assert.deepEqual(universe.get('github.com/x/delivery-api/integration'), [
      'TestA',
      'TestB',
      'TestC',
    ]);
    assert.deepEqual(universe.get('github.com/x/delivery-api/internal/migrate'), [
      'TestM',
      'TestSharedName',
    ]);
  });

  it('control: an unknown name fails', () => {
    const problems = findProblems(fixtureInput(['TestA', 'TestGone']));
    assert.ok(
      problems.some((p) => p.startsWith('unknown test TestGone')),
      problems.join('\n'),
    );
  });

  it('control: a migrate-only name in the shard-1 list fails', () => {
    const problems = findProblems(fixtureInput(['TestA', 'TestM']));
    assert.ok(
      problems.some((p) => p.includes('TestM is not a top-level test of ./integration')),
      problems.join('\n'),
    );
  });

  it('control: a subtest name fails', () => {
    const problems = findProblems(fixtureInput(['TestA', 'TestB/case']));
    assert.ok(
      problems.some((p) => p.includes('TestB/case is a subtest name')),
      problems.join('\n'),
    );
  });

  it('control: a duplicate token fails', () => {
    const problems = findProblems(fixtureInput(['TestA', 'TestB', 'TestA']));
    assert.ok(
      problems.some((p) => p === 'duplicate shard-1 token TestA'),
      problems.join('\n'),
    );
  });

  it('control: a name in both ./integration and ./internal/migrate fails', () => {
    const universe = FIXTURE_UNIVERSE.replace('TestC\n', 'TestC\nTestSharedName\n');
    const problems = findProblems(
      fixtureInput(['TestA', 'TestSharedName'], { universeOutput: universe }),
    );
    assert.ok(
      problems.some((p) =>
        p.includes('TestSharedName also exists in github.com/x/delivery-api/internal/migrate'),
      ),
      problems.join('\n'),
    );
  });

  it('control: collectLists makes exactly two go calls through the injected runner', () => {
    const seen = [];
    collectLists({
      run: (args) => {
        seen.push(args);
        return '';
      },
      tokens: ['TestA'],
    });
    assert.equal(seen.length, 2);
  });

  it('control: a -run regex that differs by one byte from the alternation fails', () => {
    const regex = alternation(['TestA', 'TestB']);
    const problems = findProblems(
      fixtureInput(['TestA', 'TestB'], {
        runRegex: regex.replace('TestB', 'TestC'),
        skipRegex: regex.replace('TestB', 'TestC'),
      }),
    );
    assert.ok(
      problems.some((p) => p.includes('-run regex differs')),
      problems.join('\n'),
    );
  });

  it('control: a -skip regex that differs by one byte from the -run regex fails', () => {
    const regex = alternation(['TestA', 'TestB']);
    const problems = findProblems(
      fixtureInput(['TestA', 'TestB'], { skipRegex: regex.replace('TestB', 'TestC') }),
    );
    assert.ok(
      problems.some((p) => p.includes('-skip regex is not byte-identical')),
      problems.join('\n'),
    );
  });
});

describe('delivery-integration-stack-shards (real Go)', () => {
  it('fails (not skips) in CI when Go is missing', () => {
    assertGoAvailable({ hasGo, ci });
  });

  it('needs Go 1.20 or newer for -skip', goOptions, () => {
    // Run where the real calls run: a go.mod toolchain line can switch the toolchain per directory.
    const version = spawnSync('go', ['version'], {
      cwd: path.join(ROOT, 'delivery-api'),
      encoding: 'utf8',
    }).stdout;
    const match = /go version go(\d+)\.(\d+)/.exec(version);
    assert.ok(match, `go version output is parseable: ${version}`);
    assert.ok(
      Number(match[1]) > 1 || Number(match[2]) >= 20,
      `go test -skip needs Go 1.20 or newer, got ${version.trim()}`,
    );
  });

  it(
    'the shards cover every stack test exactly once, with exactly two go test calls',
    goOptions,
    () => {
      const tokens = shard1Tokens();
      const [runFlag, runRegex, ...extra1] = makeList('1/2');
      const [skipFlag, skipRegex, ...extra2] = makeList('2/2');
      assert.equal(runFlag, '-run');
      assert.equal(skipFlag, '-skip');
      assert.deepEqual(
        [...extra1, ...extra2],
        [],
        'the list target prints nothing but the flag and the regex',
      );
      assert.ok(
        runRegex.startsWith('^(') && runRegex.endsWith(')$'),
        `regex is anchored: ${runRegex}`,
      );

      const { run, calls } = makeGoRunner();
      const { universeOutput, shard1Output } = collectLists({ run, tokens });
      assert.equal(calls.length, 2, 'exactly two go test calls');

      assert.deepEqual(
        findProblems({ tokens, universeOutput, shard1Output, runRegex, skipRegex }),
        [],
      );

      const universe = parseListOutput(universeOutput);
      const integrationPkg = packageOf(universe, INTEGRATION);
      const shard1 = new Set(parseListOutput(shard1Output).get(integrationPkg));
      assert.deepEqual(
        [...shard1].sort(),
        [...new Set(tokens)].sort(),
        'shard 1 selects exactly its named tests',
      );
      // `go test -list` ignores -skip (verified on go1.26.0), so a real -skip list call cannot prove the
      // partition. Shard 2 is therefore computed as the universe minus the shard-1 names (no third go call).
      const universeNames = [...universe.values()].flat();
      const universeSet = new Set(universeNames);
      for (const name of shard1)
        assert.ok(universeSet.has(name), `shard-1 name ${name} is not in the universe`);
      const shard2 = universeNames.filter((name) => !shard1.has(name));
      assert.ok(shard2.length > 0, 'shard 2 is not empty');
      assert.deepEqual(
        [...shard1, ...shard2].sort(),
        [...universeNames].sort(),
        'shard 1 plus the shard-2 complement equals the universe',
      );

      // Reuses the universe output of the same two calls: the file makes no third go call.
      const allowlisted = lines(ALLOWLIST)
        .filter((line) => !line.startsWith('#'))
        .map((line) => line.split(/\s/)[0]);
      assert.ok(allowlisted.length > 0, 'the allowlist names tests');
      const all = new Set([...universe.values()].flat());
      for (const name of allowlisted)
        assert.ok(all.has(name), `allowlisted test ${name} no longer exists`);
    },
  );
});

// ---- list target validation, through a make command-line override of DELIVERY_STACK_SHARD1_TESTS ----

function listWithTests(value, { shard } = { shard: '1/2' }) {
  const args = ['-s', '--no-print-directory', '-C', ROOT, LIST];
  if (shard !== undefined) args.push(`DELIVERY_STACK_SHARD=${shard}`);
  if (value !== undefined) args.push(`DELIVERY_STACK_SHARD1_TESTS=${value}`);
  const result = spawnSync('make', args, {
    encoding: 'utf8',
    env: cleanEnv(),
    timeout: SPAWN_TIMEOUT_MS,
  });
  assert.equal(result.error, undefined, `make ${LIST} did not run: ${result.error}`);
  return result;
}

describe('delivery-integration-test-stack-list validation', () => {
  const cases = [
    ['a glob character', 'TestA Test*', 'contains a glob character'],
    [
      'a token without the Test prefix',
      'TestA Foo',
      "'Foo' in DELIVERY_STACK_SHARD1_TESTS is not a Go test function name",
    ],
    [
      'a token with a dash',
      'Test-A',
      "'Test-A' in DELIVERY_STACK_SHARD1_TESTS is not a Go test function name",
    ],
    [
      'a token with a slash',
      'Test/A',
      "'Test/A' in DELIVERY_STACK_SHARD1_TESTS is not a Go test function name",
    ],
    ['an empty list', '', 'DELIVERY_STACK_SHARD1_TESTS is empty'],
  ];
  for (const [label, value, message] of cases) {
    it(`refuses ${label}`, () => {
      const result = listWithTests(value);
      assert.notEqual(result.status, 0, `exits non-zero: ${result.stdout}`);
      assert.ok(result.stderr.includes(message), `stderr names the cause: ${result.stderr}`);
      assert.equal(result.stdout, '', 'prints no flag or regex');
    });
  }

  it('prints nothing and succeeds when DELIVERY_STACK_SHARD is unset', () => {
    const result = listWithTests('TestA', { shard: undefined });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '');
  });
});

// ---- runner-level test with a stub `go` ----

let copyCounter = 0;
function fixtureDir(makefileText) {
  const dir = path.join(scratch, `run-${(copyCounter += 1)}`);
  mkdirSync(path.join(dir, 'delivery-api'), { recursive: true });
  mkdirSync(path.join(dir, 'bin'));
  writeFileSync(path.join(dir, 'Makefile'), makefileText);
  const stub = path.join(dir, 'bin', 'go');
  writeFileSync(stub, '#!/bin/sh\n{ pwd; printf \'%s\\n\' "$@"; } > "$GO_STUB_MARKER"\nexit 0\n');
  chmodSync(stub, 0o755);
  return dir;
}

function runTarget(makefileText, shard) {
  const dir = fixtureDir(makefileText);
  const marker = path.join(dir, 'go-argv.txt');
  const extra = {
    PATH: `${path.join(dir, 'bin')}${path.delimiter}${process.env.PATH}`,
    GO_STUB_MARKER: marker,
    DELIVERY_STACK_TEST_LOG: path.join(dir, 'stack.log'),
  };
  if (shard !== undefined) extra.DELIVERY_STACK_SHARD = shard;
  const result = spawnSync('make', ['-s', '--no-print-directory', '-C', dir, RUN], {
    encoding: 'utf8',
    env: cleanEnv(extra),
    timeout: SPAWN_TIMEOUT_MS,
  });
  assert.equal(result.error, undefined, `make ${RUN} did not run: ${result.error}`);
  const recorded = existsSync(marker) ? lines(readFileSync(marker, 'utf8')) : null;
  return {
    result,
    cwd: recorded?.[0],
    argv: recorded?.slice(1) ?? null,
    invoked: recorded !== null,
  };
}

const BASE_ARGV = ['test', '-v', '-count=1', '-p', '1', '-parallel', '1', '-tags', 'integration'];

function failingListCopy() {
  assert.ok(MAKEFILE.includes(`${LIST}: `), 'the list target exists');
  return MAKEFILE.replace(/^(\t@refuse\(\) \{)/m, '\t@exit 1; refuse() {');
}

describe('delivery-integration-stack-shards (stack-run recipe, stub go)', () => {
  it('unset shard runs go with exactly the unsharded argv', () => {
    const { result, cwd, argv } = runTarget(MAKEFILE, undefined);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(cwd.endsWith('delivery-api'), `go ran inside delivery-api: ${cwd}`);
    assert.deepEqual(argv, [...BASE_ARGV, ...STACK_PACKAGES]);
  });

  for (const [shard, flag] of [
    ['1/2', '-run'],
    ['2/2', '-skip'],
  ]) {
    it(`shard ${shard} passes the flag and one regex element, unquoted`, () => {
      const { result, cwd, argv } = runTarget(MAKEFILE, shard);
      assert.equal(result.status, 0, result.stderr);
      assert.ok(cwd.endsWith('delivery-api'), `go ran inside delivery-api: ${cwd}`);
      assert.deepEqual(argv, [...BASE_ARGV, flag, alternation(shard1Tokens()), ...STACK_PACKAGES]);
      for (const element of argv)
        assert.ok(!element.includes("'"), `no quote characters in ${element}`);
      const regex = argv[BASE_ARGV.length + 1];
      assert.ok(regex.startsWith('^(') && regex.endsWith(')$'), `regex is anchored: ${regex}`);
    });
  }

  // A set-but-empty value is refused (fail closed); CI must never export it empty.
  for (const spec of ['0/2', '3/2', '1/3', 'abc', '']) {
    it(`bad spec ${spec} exits non-zero with a message and never invokes go`, () => {
      const { result, invoked } = runTarget(MAKEFILE, spec);
      assert.notEqual(result.status, 0, 'non-zero exit');
      assert.match(result.stderr, /invalid DELIVERY_STACK_SHARD/);
      assert.equal(invoked, false, 'go was invoked');
    });
  }

  it('a failing list target exits non-zero and never invokes go', () => {
    const { result, invoked } = runTarget(failingListCopy(), '1/2');
    assert.notEqual(result.status, 0, 'non-zero exit');
    assert.equal(invoked, false, 'go was invoked');
  });

  it('control: a recipe without the list-failure guard invokes go despite a failing list target', () => {
    const text = failingListCopy();
    const marker = '-stack-list)" || exit 1; cd delivery-api';
    assert.ok(text.includes(marker), `the guard is in the recipe (${marker})`);
    const { invoked } = runTarget(text.replace(marker, '-stack-list)"; cd delivery-api'), '1/2');
    assert.equal(
      invoked,
      true,
      'without the guard go is invoked (the control proves the guard matters)',
    );
  });
});
