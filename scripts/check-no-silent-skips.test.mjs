// Tests for scripts/check-no-silent-skips.mjs. The script is spawned as a child process on temp files (never imported),
// so every case also exercises the real exit code and stdout/stderr.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'check-no-silent-skips.mjs',
);

let dir;
let counter = 0;

before(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'check-no-silent-skips-'));
});

after(() => {
  rmSync(dir, { recursive: true, force: true });
});

function tempFile(content) {
  counter += 1;
  const file = path.join(dir, `file-${counter}.txt`);
  writeFileSync(file, content);
  return file;
}

function run(args) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
  // A missing script makes node exit 1, which must not satisfy the exit-1 cases.
  assert.doesNotMatch(result.stderr, /Cannot find module/, 'the script exists');
  return result;
}

const PASSING_LOG = '=== RUN   TestA\n--- PASS: TestA (0.01s)\nPASS\nok  \tpkg\t0.02s\n';
const EMPTY_ALLOWLIST = '# nothing allowed\n';

describe('check-no-silent-skips', () => {
  it('exits 0 on a clean log', () => {
    const result = run(['--log', tempFile(PASSING_LOG), '--allowlist', tempFile(EMPTY_ALLOWLIST)]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  });

  it('exits 1 and names a skip that is not allowlisted', () => {
    const log = `${PASSING_LOG}--- SKIP: TestStackOnly (0.00s)\n`;
    const allowlistPath = tempFile(EMPTY_ALLOWLIST);
    const result = run(['--log', tempFile(log), '--allowlist', allowlistPath]);
    assert.equal(result.status, 1);
    assert.match(result.stdout + result.stderr, /TestStackOnly/);
    assert.match(result.stdout + result.stderr, /DELIVERY_STACK_INTEGRATION_PKGS/);
    assert.ok(
      (result.stdout + result.stderr).includes(allowlistPath),
      'the pointer names the allowlist that was passed',
    );
  });

  it('names the allowlist it was given, not the database job one (mutation control: a hard-coded path fails this)', () => {
    const log = `${PASSING_LOG}--- SKIP: TestStackOnly (0.00s)\n`;
    const allowlistPath = path.join(dir, 'other-stack-allowlist.txt');
    writeFileSync(allowlistPath, EMPTY_ALLOWLIST);
    const result = run(['--log', tempFile(log), '--allowlist', allowlistPath]);
    assert.equal(result.status, 1);
    const output = result.stdout + result.stderr;
    assert.ok(output.includes(allowlistPath), 'names the passed allowlist path');
    assert.doesNotMatch(output, /integration-db-skip-allowlist\.txt/);
  });

  it('exits 0 when the skip is allowlisted', () => {
    const log = `${PASSING_LOG}--- SKIP: TestKnown (0.00s)\n`;
    const allowlist = '# reason: IPv6\nTestKnown\n\n';
    const result = run(['--log', tempFile(log), '--allowlist', tempFile(allowlist)]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  });

  it('prints no stale notice for an allowlisted name that did skip', () => {
    const log = `${PASSING_LOG}--- SKIP: TestKnown (0.00s)\n`;
    const result = run(['--log', tempFile(log), '--allowlist', tempFile('TestKnown\n')]);
    assert.equal(result.status, 0);
    assert.doesNotMatch(result.stdout + result.stderr, /stale allowlist entry/);
  });

  it('does not treat a commented-out allowlist entry as allowing the skip', () => {
    const log = `${PASSING_LOG}--- SKIP: TestKnown (0.00s)\n`;
    const result = run(['--log', tempFile(log), '--allowlist', tempFile('# TestKnown\n')]);
    assert.equal(result.status, 1);
  });

  it('catches an indented subtest skip', () => {
    const log = `${PASSING_LOG}    --- SKIP: TestX/sub_case (0.00s)\n`;
    const result = run(['--log', tempFile(log), '--allowlist', tempFile(EMPTY_ALLOWLIST)]);
    assert.equal(result.status, 1);
    assert.match(result.stdout + result.stderr, /TestX\/sub_case/);
  });

  it('matches an allowlisted bare name against a skip line with a duration suffix', () => {
    const log = `${PASSING_LOG}--- SKIP: TestX (0.00s)\n`;
    const result = run(['--log', tempFile(log), '--allowlist', tempFile('TestX\n')]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  });

  it('exits 1 when the log file is missing', () => {
    const result = run([
      '--log',
      path.join(dir, 'does-not-exist.txt'),
      '--allowlist',
      tempFile(EMPTY_ALLOWLIST),
    ]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /log file missing/);
  });

  it('exits 1 when the allowlist file is missing', () => {
    const result = run([
      '--log',
      tempFile(PASSING_LOG),
      '--allowlist',
      path.join(dir, 'no-allowlist.txt'),
    ]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /allowlist file missing/);
  });

  it('reports a skip repeated in the log once', () => {
    const log = `${PASSING_LOG}--- SKIP: TestTwice (0.00s)\n--- SKIP: TestTwice (0.00s)\n`;
    const result = run(['--log', tempFile(log), '--allowlist', tempFile(EMPTY_ALLOWLIST)]);
    assert.equal(result.status, 1);
    const reports = result.stderr.split('\n').filter((line) => line.includes('TestTwice'));
    assert.equal(reports.length, 1, result.stderr);
  });

  it('exits 1 when the log is empty', () => {
    const result = run(['--log', tempFile(''), '--allowlist', tempFile(EMPTY_ALLOWLIST)]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /log file is empty/);
  });

  it('exits 1 when the log has no PASS line', () => {
    const log = '=== RUN   TestA\nFAIL\n';
    const result = run(['--log', tempFile(log), '--allowlist', tempFile(EMPTY_ALLOWLIST)]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /no "--- PASS" line/);
  });

  it('exits 2 on bad arguments', () => {
    assert.equal(run([]).status, 2);
    assert.equal(run(['--log', tempFile(PASSING_LOG)]).status, 2);
    assert.equal(run(['--bogus', 'x']).status, 2);
  });

  it('prints a stale notice for an allowlisted name that did not skip and still exits 0', () => {
    const result = run(['--log', tempFile(PASSING_LOG), '--allowlist', tempFile('TestGone\n')]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, /stale allowlist entry: TestGone/);
  });
});
