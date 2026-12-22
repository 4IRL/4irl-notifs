// Tests for the sharded-database gate predicate: only all-`success` passes; everything else fails closed.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateNeeds } from './ci-gate.mjs';

const SCRIPT = fileURLToPath(new URL('./ci-gate.mjs', import.meta.url));

function needsJson(entries) {
  return JSON.stringify(entries);
}

function ok(result) {
  return { result, outputs: {} };
}

function runScript(env) {
  const cleanEnv = { PATH: process.env.PATH, ...env };
  return spawnSync(process.execPath, [SCRIPT], { env: cleanEnv, encoding: 'utf8' });
}

describe('ci-gate predicate', () => {
  it('passes when every needed job succeeded', () => {
    const verdict = evaluateNeeds(needsJson({ shard_a: ok('success'), shard_b: ok('success') }));
    assert.equal(verdict.ok, true);
  });

  for (const bad of ['failure', 'cancelled', 'skipped', 'weird']) {
    it(`fails and names the job on result ${bad}`, () => {
      const verdict = evaluateNeeds(needsJson({ shard_a: ok('success'), shard_b: ok(bad) }));
      assert.equal(verdict.ok, false);
      assert.match(verdict.message, /shard_b/);
      assert.doesNotMatch(verdict.message, /shard_a/);
    });
  }

  it('checks every position and names all offenders', () => {
    const first = evaluateNeeds(
      needsJson({ a: ok('failure'), b: ok('success'), c: ok('success') }),
    );
    assert.equal(first.ok, false);
    assert.match(first.message, /a /);
    const middle = evaluateNeeds(
      needsJson({ a: ok('success'), b: ok('cancelled'), c: ok('success') }),
    );
    assert.equal(middle.ok, false);
    const both = evaluateNeeds(needsJson({ a: ok('failure'), b: ok('skipped') }));
    assert.match(both.message, /a .*b /);
  });

  for (const near of ['Success', 'SUCCESS', 'successful', ' success', 'success ', '']) {
    it(`fails on near-miss result ${JSON.stringify(near)}`, () => {
      const verdict = evaluateNeeds(needsJson({ shard_a: ok(near) }));
      assert.equal(verdict.ok, false);
      assert.match(verdict.message, /shard_a/);
    });
  }

  for (const entry of [
    [],
    'success',
    5,
    true,
    { result: null },
    { result: {} },
    { result: true },
  ]) {
    it(`fails on entry ${JSON.stringify(entry)}`, () => {
      const verdict = evaluateNeeds(needsJson({ shard_a: entry }));
      assert.equal(verdict.ok, false);
      assert.match(verdict.message, /shard_a/);
    });
  }

  it('fails on null entry, naming the job', () => {
    const verdict = evaluateNeeds(needsJson({ shard_a: null }));
    assert.equal(verdict.ok, false);
    assert.match(verdict.message, /shard_a/);
  });

  it('fails on an entry with no result, naming the job', () => {
    const verdict = evaluateNeeds(needsJson({ shard_a: {} }));
    assert.equal(verdict.ok, false);
    assert.match(verdict.message, /shard_a/);
  });

  it('fails on a non-string result, naming the job', () => {
    const verdict = evaluateNeeds(needsJson({ shard_a: { result: 1 } }));
    assert.equal(verdict.ok, false);
    assert.match(verdict.message, /shard_a/);
  });

  it('fails on empty needs', () => {
    assert.equal(evaluateNeeds('{}').ok, false);
  });

  it('fails on missing input', () => {
    assert.equal(evaluateNeeds(undefined).ok, false);
    assert.equal(evaluateNeeds('').ok, false);
  });

  it('fails on malformed JSON and non-object JSON', () => {
    assert.equal(evaluateNeeds('{not json').ok, false);
    assert.equal(evaluateNeeds('null').ok, false);
    assert.equal(evaluateNeeds('[]').ok, false);
  });
});

describe('ci-gate script exit codes', () => {
  it('exits 0 on all success', () => {
    const run = runScript({ NEEDS_JSON: needsJson({ shard_a: ok('success') }) });
    assert.equal(run.status, 0);
  });

  it('exits non-zero naming the job on failure', () => {
    const run = runScript({ NEEDS_JSON: needsJson({ shard_a: ok('failure') }) });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /^ci-gate: FAIL/);
    assert.match(run.stderr, /shard_a/);
  });

  for (const [label, value] of [
    ['empty string', ''],
    ['whitespace', '  '],
    ['malformed JSON', '{nope'],
    ['empty object', '{}'],
    ['null entry', '{"shard_a":null}'],
  ]) {
    it(`exits 1 on ${label}`, () => {
      assert.equal(runScript({ NEEDS_JSON: value }).status, 1);
    });
  }

  it('exits 1 when the env var is missing', () => {
    assert.equal(runScript({}).status, 1);
  });

  it('still runs and fails when invoked through a symlink', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ci-gate-link-'));
    try {
      const link = join(dir, 'ci-gate-link.mjs');
      symlinkSync(SCRIPT, link);
      const run = spawnSync(process.execPath, [link], {
        env: { PATH: process.env.PATH, NEEDS_JSON: needsJson({ shard_a: ok('failure') }) },
        encoding: 'utf8',
      });
      assert.equal(run.status, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
