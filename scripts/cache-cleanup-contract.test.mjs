// Structural contract test for .github/workflows/cache-cleanup.yml: the safety properties of the
// closed-PR cache delete (scope, permissions, injection-safe PR number, fork skip). Same text-parsing
// style as node-deps-contract.test.mjs (no YAML parser). Every assertion has a mutation control: a
// minimal change to a fixture STRING (never the real file) must make the same assertion throw.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKFLOW = readFileSync(path.join(ROOT, '.github/workflows/cache-cleanup.yml'), 'utf8');

const RUN_LINE =
  'gh cache delete --all --succeed-on-no-caches --ref "refs/pull/${PULL_REQUEST_NUMBER}/merge"';
const FORK_SKIP = 'if: github.event.pull_request.head.repo.full_name == github.repository';

function stripComments(text) {
  return text
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n');
}

/** The text of every `run:` block (the lines indented deeper than the key), comments excluded. */
function runBlocks(text) {
  const lines = stripComments(text).split('\n');
  const blocks = [];
  lines.forEach((line, index) => {
    const match = /^(\s*)run:\s*(.*)$/.exec(line);
    if (!match) return;
    const indent = match[1].length;
    const body = [match[2]];
    for (let next = index + 1; next < lines.length; next += 1) {
      const current = lines[next];
      if (current.trim() !== '' && current.search(/\S/) <= indent) break;
      body.push(current);
    }
    blocks.push(body.join('\n'));
  });
  return blocks;
}

function assertTrigger(text) {
  const body = stripComments(text);
  assert.match(
    body,
    /^on:\n {2}pull_request:\n {4}types: \[closed\]$/m,
    'closed pull_request only',
  );
}

function assertPermissions(text) {
  assert.match(
    stripComments(text),
    /^permissions:\n {2}actions: write\n(?=\S|\n|$)/m,
    'permissions is exactly actions: write',
  );
}

function assertRunScope(text) {
  const blocks = runBlocks(text);
  assert.equal(blocks.length, 1, 'exactly one run block');
  assert.ok(blocks[0].includes(RUN_LINE), 'the run line deletes only refs/pull/<N>/merge');
}

function assertNoExpressionInRun(text) {
  for (const block of runBlocks(text)) {
    assert.doesNotMatch(block, /\$\{\{/, 'no ${{ }} expression inside run:');
  }
}

function assertNoMainRef(text) {
  assert.doesNotMatch(stripComments(text), /refs\/heads\/main/, 'never targets refs/heads/main');
}

function assertForkSkip(text) {
  assert.ok(stripComments(text).includes(FORK_SKIP), 'the job skips fork PRs');
}

function mutate(text, from, to) {
  assert.ok(text.includes(from), `mutation target present: ${from}`);
  return text.replace(from, to);
}

function assertFails(assertion, ...args) {
  assert.throws(() => assertion(...args), undefined, 'the mutated fixture must fail the assertion');
}

describe('cache-cleanup workflow', () => {
  it('triggers on pull_request closed only', () => {
    assertTrigger(WORKFLOW);
  });

  it('control: another trigger type fails', () => {
    assertFails(assertTrigger, mutate(WORKFLOW, 'types: [closed]', 'types: [closed, opened]'));
  });

  it('permissions are exactly actions: write', () => {
    assertPermissions(WORKFLOW);
  });

  it('control: an extra permission fails', () => {
    assertFails(
      assertPermissions,
      mutate(WORKFLOW, '  actions: write\n', '  actions: write\n  contents: write\n'),
    );
  });

  it('the delete is scoped to the closed PR merge ref', () => {
    assertRunScope(WORKFLOW);
  });

  it('control: a different ref fails', () => {
    assertFails(
      assertRunScope,
      mutate(WORKFLOW, '"refs/pull/${PULL_REQUEST_NUMBER}/merge"', '"refs/heads/main"'),
    );
  });

  it('no expression is interpolated into run:', () => {
    assertNoExpressionInRun(WORKFLOW);
  });

  it('control: an inline expression in run fails', () => {
    assertFails(
      assertNoExpressionInRun,
      mutate(WORKFLOW, '${PULL_REQUEST_NUMBER}', '${{ github.event.pull_request.number }}'),
    );
  });

  it('never mentions refs/heads/main', () => {
    assertNoMainRef(WORKFLOW);
  });

  it('control: a main ref fails', () => {
    assertFails(assertNoMainRef, `${WORKFLOW}\n      # x\n    run: echo refs/heads/main\n`);
  });

  it('the job skips fork PRs', () => {
    assertForkSkip(WORKFLOW);
  });

  it('control: dropping the fork skip fails', () => {
    assertFails(
      assertForkSkip,
      mutate(
        WORKFLOW,
        `    name: Delete caches for the closed PR\n    ${FORK_SKIP}\n`,
        '    name: Delete caches for the closed PR\n',
      ),
    );
  });
});
