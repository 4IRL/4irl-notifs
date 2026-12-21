// Structural contract test for the .github/actions/node-deps composite: the cache-correctness invariants that a
// regression would break silently (a slower CI or a stale node_modules served). Same text-parsing style as
// backup-ci-contract.test.mjs (no YAML parser). Every assertion has a mutation control: a minimal change to a
// fixture STRING (never the real file) must make the same assertion throw.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readRepo = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

const ACTION = readRepo('.github/actions/node-deps/action.yml');
const WARM = readRepo('.github/workflows/playwright-cache-warm.yml');
const NODE_DEPS_USERS = ['format.yml', 'lint.yml', 'test.yml', 'playwright-cache-warm.yml'];
const WORKFLOWS = Object.fromEntries(
  NODE_DEPS_USERS.map((file) => [file, readRepo(`.github/workflows/${file}`)]),
);
// test.yml still installs these two packages itself; they do not use the composite.
const SELF_INSTALLED_DIRS = ['person-service', 'watchdog'];

const CACHE_SHA = /uses: actions\/cache\/(?:restore|save)@[0-9a-f]{40} # v\S+/;

function stripComments(text) {
  return text
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n');
}

/** Steps of the composite in file order: the lines of each `    - ` item up to the next one. */
function stepsOf(text) {
  const steps = [];
  for (const line of stripComments(text).split('\n')) {
    if (/^ {4}- /.test(line)) steps.push([line]);
    else if (steps.length > 0 && /^ {6}/.test(line)) steps[steps.length - 1].push(line);
  }
  return steps.map((lines) => lines.join('\n'));
}

const nameOf = (step) => /^ {4}- name: (.+)$/m.exec(step)?.[1].trim();

function stepNamed(action, name) {
  const step = stepsOf(action).find((candidate) => nameOf(candidate) === name);
  assert.ok(step, `a step is named: ${name}`);
  return step;
}

const keyOf = (step, key) => new RegExp(`^ {6,8}${key}: (.+)$`, 'm').exec(step)?.[1].trim();

function assertExactKeyOnly(action) {
  assert.doesNotMatch(stripComments(action), /restore-keys/, 'no restore-keys (exact key only)');
}

function assertRestoreSavePathAndKeyAligned(action) {
  const restore = stepNamed(action, 'Restore node_modules');
  const save = stepNamed(action, 'Save node_modules');
  assert.ok(keyOf(restore, 'path'), 'the restore step has a path');
  assert.equal(keyOf(save, 'path'), keyOf(restore, 'path'), 'restore and save paths are identical');
  assert.ok(keyOf(restore, 'key'), 'the restore step has a key');
  assert.equal(
    keyOf(save, 'key'),
    '${{ steps.node-modules.outputs.cache-primary-key }}',
    'the save key is the restore step primary key output',
  );
}

function assertGatedOnCacheHit(action) {
  const gate = "steps.node-modules.outputs.cache-hit != 'true'";
  assert.equal(keyOf(stepNamed(action, 'Install dependencies'), 'if'), gate, 'install is gated');
  assert.equal(keyOf(stepNamed(action, 'Save node_modules'), 'if'), gate, 'save is gated');
}

function assertKeyEmbeds(action) {
  const key = keyOf(stepNamed(action, 'Restore node_modules'), 'key');
  assert.ok(key, 'the restore step has a key');
  assert.match(key, /steps\.node-version\.outputs\.version/, 'the key embeds the node version');
  assert.match(
    key,
    /-\$\{\{ inputs\.working-directory \}\}-/,
    'the key embeds the working directory as its own segment',
  );
  assert.match(key, /hashFiles\(.*package-lock\.json/, 'the key embeds the lockfile hash');
}

function assertLockfileCheckFirst(action) {
  const [first] = stepsOf(action);
  assert.equal(nameOf(first), 'Check lockfile', 'the lockfile check is the first step');
}

function assertCacheShasPinned(action) {
  const uses = stripComments(action)
    .split('\n')
    .filter((line) => /uses: actions\/cache\//.test(line));
  assert.equal(uses.length, 2, 'restore and save both use actions/cache');
  for (const line of uses) assert.match(line, CACHE_SHA, `pinned to a 40-hex SHA: ${line.trim()}`);
}

/** Every `run: npm ci` step in a workflow, with the working-directory of its step (undefined when none). */
function npmCiDirs(workflow) {
  const lines = stripComments(workflow).split('\n');
  const dirs = [];
  lines.forEach((line, index) => {
    if (!/^\s+run: npm ci\s*$/.test(line)) return;
    let start = index;
    while (start > 0 && !/^ {6}- /.test(lines[start])) start -= 1;
    let end = index + 1;
    while (end < lines.length && !/^ {6}- /.test(lines[end]) && !/^ {2}\S/.test(lines[end]))
      end += 1;
    const block = lines.slice(start, end).join('\n');
    dirs.push(/^ {8}working-directory: (\S+)$/m.exec(block)?.[1] ?? '<none>');
  });
  return dirs;
}

function assertNoBareNpmCi(workflows) {
  for (const [file, text] of Object.entries(workflows)) {
    for (const dir of npmCiDirs(text)) {
      assert.ok(
        file === 'test.yml' && SELF_INSTALLED_DIRS.includes(dir),
        `${file} runs npm ci in ${dir}; use the node-deps composite instead`,
      );
    }
  }
}

function assertWarmPathsFilter(workflow) {
  const text = stripComments(workflow);
  for (const entry of [
    'web/package-lock.json',
    'setup-web/package-lock.json',
    '.github/actions/node-deps/**',
  ]) {
    assert.ok(
      new RegExp(`^ {6}- ${entry.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}$`, 'm').test(text),
      `the paths filter includes ${entry}`,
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

describe('node-deps composite action', () => {
  it('restores on an exact key only', () => {
    assertExactKeyOnly(ACTION);
  });

  it('control: adding restore-keys fails', () => {
    assertFails(
      assertExactKeyOnly,
      mutate(
        ACTION,
        '      with:\n        path: ${{ inputs.working-directory }}/node_modules\n        key: ${{ runner.os }}',
        '      with:\n        restore-keys: x-\n        path: ${{ inputs.working-directory }}/node_modules\n        key: ${{ runner.os }}',
      ),
    );
  });

  it('restore and save use identical path text and the primary-key output', () => {
    assertRestoreSavePathAndKeyAligned(ACTION);
  });

  it('control: a different save path or key fails', () => {
    assertFails(
      assertRestoreSavePathAndKeyAligned,
      mutate(
        ACTION,
        '        path: ${{ inputs.working-directory }}/node_modules\n        key: ${{ steps.node-modules',
        '        path: ${{ inputs.working-directory }}/node_modules/\n        key: ${{ steps.node-modules',
      ),
    );
    assertFails(
      assertRestoreSavePathAndKeyAligned,
      mutate(ACTION, 'key: ${{ steps.node-modules.outputs.cache-primary-key }}', 'key: other'),
    );
  });

  it('install and save are gated on cache-hit != true', () => {
    assertGatedOnCacheHit(ACTION);
  });

  it('control: dropping either gate fails', () => {
    const gate = "      if: steps.node-modules.outputs.cache-hit != 'true'\n";
    const first = ACTION.indexOf(gate);
    assert.ok(first !== -1, 'fixture has the gate');
    assertFails(assertGatedOnCacheHit, ACTION.replace(gate, ''));
    const second = ACTION.indexOf(gate, first + 1);
    assert.ok(second !== -1, 'fixture has the second gate');
    assertFails(
      assertGatedOnCacheHit,
      ACTION.slice(0, second) + ACTION.slice(second + gate.length),
    );
  });

  it('the key embeds node version, working directory and lockfile hash', () => {
    assertKeyEmbeds(ACTION);
  });

  it('control: dropping any key component fails', () => {
    assertFails(assertKeyEmbeds, mutate(ACTION, '${{ steps.node-version.outputs.version }}-', ''));
    assertFails(
      assertKeyEmbeds,
      mutate(ACTION, '-${{ inputs.working-directory }}-${{ hashFiles', '-${{ hashFiles'),
    );
    assertFails(
      assertKeyEmbeds,
      mutate(
        ACTION,
        "-${{ hashFiles(format('{0}/package-lock.json', inputs.working-directory)) }}",
        '',
      ),
    );
  });

  it('the lockfile check runs first', () => {
    assertLockfileCheckFirst(ACTION);
  });

  it('control: the check moved after the node version read fails', () => {
    const check = /    - name: Check lockfile\n(?:      .*\n|\n)*?(?=    - name:)/.exec(ACTION);
    assert.ok(check, 'fixture has the check block');
    assertFails(
      assertLockfileCheckFirst,
      ACTION.replace(check[0], '').replace(
        '    - name: Restore node_modules',
        `${check[0]}    - name: Restore node_modules`,
      ),
    );
  });

  it('actions/cache restore and save are pinned to 40-hex SHAs', () => {
    assertCacheShasPinned(ACTION);
  });

  it('control: an unpinned or short SHA fails', () => {
    assertFails(
      assertCacheShasPinned,
      mutate(
        ACTION,
        'actions/cache/restore@8b402f58fbc84540c8b491a91e594a4576fec3d7',
        'actions/cache/restore@v5',
      ),
    );
    assertFails(
      assertCacheShasPinned,
      mutate(
        ACTION,
        'actions/cache/save@8b402f58fbc84540c8b491a91e594a4576fec3d7',
        'actions/cache/save@8b402f5',
      ),
    );
  });
});

// The pages, worker and watchdog deploy workflows intentionally keep their own bare `npm ci`; only
// the format, lint, test and cache-warm workflows are guarded here.
describe('node-deps consumers', () => {
  it('no format, lint, test or warm job runs a bare npm ci for a composite-managed package', () => {
    assertNoBareNpmCi(WORKFLOWS);
  });

  it('control: a bare npm ci in a composite-managed job fails', () => {
    assertFails(assertNoBareNpmCi, {
      ...WORKFLOWS,
      'lint.yml': mutate(WORKFLOWS['lint.yml'], 'uses: ./.github/actions/node-deps', 'run: npm ci'),
    });
    assertFails(assertNoBareNpmCi, {
      ...WORKFLOWS,
      'test.yml': mutate(
        WORKFLOWS['test.yml'],
        'working-directory: person-service\n        run: npm ci',
        'working-directory: web\n        run: npm ci',
      ),
    });
  });

  it('playwright-cache-warm refills on both lockfiles and the composite', () => {
    assertWarmPathsFilter(WARM);
  });

  it('control: dropping a paths entry fails', () => {
    for (const entry of [
      'web/package-lock.json',
      'setup-web/package-lock.json',
      '.github/actions/node-deps/**',
    ]) {
      assertFails(assertWarmPathsFilter, mutate(WARM, `      - ${entry}\n`, ''));
    }
  });
});
