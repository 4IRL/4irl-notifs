// Tests for the Makefile `delivery-integration-test-db` target's guards. Every case exits before `go test` runs:
// the DSN guard fires before anything else, and the unresolved-package guard fires after a `go list` only. The
// package-set case uses `go list` alone (never a test run) to prove the stack packages are a strict, resolvable
// subset of the integration packages, so the target's remainder excludes exactly them.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertGoAvailable, detectGo, goCaseOptions } from './go-availability.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAKEFILE = readFileSync(path.join(ROOT, 'Makefile'), 'utf8');
const TARGET = 'delivery-integration-test-db';

const hasGo = detectGo();
const goOptions = goCaseOptions({ hasGo, ci: process.env.CI });

function makeTarget({ dsn, vars = [] }) {
  const env = { ...process.env };
  delete env.NOTIFS_DELIVERY_TEST_DSN;
  if (dsn !== undefined) env.NOTIFS_DELIVERY_TEST_DSN = dsn;
  return spawnSync('make', ['-C', ROOT, TARGET, ...vars], { encoding: 'utf8', env });
}

describe('make delivery-integration-test-db guards', () => {
  it('has Go available when CI is set (a missing toolchain fails instead of skipping)', () => {
    assertGoAvailable({ hasGo, ci: process.env.CI });
  });

  it('fails (make exit 2) naming the DSN when NOTIFS_DELIVERY_TEST_DSN is unset', () => {
    const result = makeTarget({});
    assert.equal(result.status, 2, 'make reports a failed recipe as exit 2');
    assert.match(result.stderr, /NOTIFS_DELIVERY_TEST_DSN is required/);
  });

  it('exits non-zero naming the package when a stack package does not resolve', goOptions, () => {
    const result = makeTarget({
      dsn: 'postgres://unused@127.0.0.1:1/none?sslmode=disable',
      vars: ['DELIVERY_STACK_INTEGRATION_PKGS=./internal/does-not-exist'],
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /stack package \.\/internal\/does-not-exist does not resolve/);
  });

  it(
    'the stack packages are a strict, resolvable subset of the integration packages',
    goOptions,
    () => {
      const declared = /^DELIVERY_STACK_INTEGRATION_PKGS := (.+)$/m.exec(MAKEFILE);
      assert.ok(declared, 'the Makefile defines DELIVERY_STACK_INTEGRATION_PKGS');
      const stack = declared[1].trim().split(/\s+/);
      const cwd = path.join(ROOT, 'delivery-api');
      const list = (pkgs) => {
        const result = spawnSync('go', ['list', '-tags', 'integration', ...pkgs], {
          cwd,
          encoding: 'utf8',
        });
        assert.equal(result.status, 0, result.stderr);
        return result.stdout.split('\n').filter((line) => line !== '');
      };
      const all = list(['./...']);
      const resolved = stack.map((pkg) => {
        const lines = list([pkg]);
        assert.equal(lines.length, 1, `${pkg} resolves to exactly one package`);
        return lines[0];
      });
      for (const pkg of resolved) assert.ok(all.includes(pkg), `${pkg} is in go list ./...`);
      const remaining = all.filter((pkg) => !resolved.includes(pkg));
      assert.ok(remaining.length > 0, 'database-only packages remain');
      assert.equal(
        remaining.length,
        all.length - resolved.length,
        'the remainder excludes exactly the stack packages',
      );
      for (const pkg of resolved)
        assert.ok(!remaining.includes(pkg), `${pkg} is excluded from the db set`);
    },
  );
});
