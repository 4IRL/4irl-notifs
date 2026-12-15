// Behaviour test for ops/notifs-ops/wait-hub-current.sh with a stub curl serving scripted answers.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../ops/notifs-ops/wait-hub-current.sh',
);
const URL_LIST = 'https://notifs-delivery.example.test/v1/apps/notifs_ops/destinations';
const KEY = 'dak_test-key-0003';

const STUB_CURL = `#!/bin/bash
dir="$(dirname "$0")"
echo "$*" >> "$dir/argv.log"
out=""
config=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    -K) config="$2"; shift 2 ;;
    *) shift ;;
  esac
done
[ -n "$config" ] && cp "$config" "$dir/config.log"
n=0
[ -f "$dir/count" ] && n="$(cat "$dir/count")"
n=$((n + 1))
echo "$n" > "$dir/count"
total="$(wc -l < "$dir/answers")"
line="$n"
[ "$line" -gt "$total" ] && line="$total"
answer="$(sed -n "\${line}p" "$dir/answers")"
if [ "$answer" = "FAIL" ]; then
  exit 7
fi
code="\${answer%%|*}"
body="\${answer#*|}"
printf '%s' "$body" > "$out"
printf '%s' "$code"
`;

function harness(answers, { args, env } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'whc-'));
  try {
    const curl = path.join(dir, 'curl');
    writeFileSync(curl, STUB_CURL);
    chmodSync(curl, 0o755);
    writeFileSync(path.join(dir, 'answers'), `${answers.join('\n')}\n`);
    const result = spawnSync('bash', [SCRIPT, ...(args ?? [URL_LIST, '2', '0.2'])], {
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        NOTIFS_OPS_ACCESS_CLIENT_ID: 'id-0001',
        NOTIFS_OPS_ACCESS_CLIENT_SECRET: 'secret-0002',
        NOTIFS_OPS_KEY: KEY,
        ...env,
      },
      encoding: 'utf8',
    });
    const read = (name) =>
      existsSync(path.join(dir, name)) ? readFileSync(path.join(dir, name), 'utf8') : '';
    return {
      status: result.status,
      stderr: result.stderr,
      calls: Number(read('count') || 0),
      argv: read('argv.log'),
      config: read('config.log'),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const NEW_HUB =
  '200|{"destinations":[{"name":"a","manifest_declared":false,"manifest_form":null}]}';
const OLD_HUB = '200|{"destinations":[{"name":"a"}]}';
// A hub from before manifest_form: it returns the marker but not the form, so the gate stays closed.
const MARKER_ONLY_HUB = '200|{"destinations":[{"name":"a","manifest_declared":true}]}';
const EMPTY = '200|{"destinations":[]}';

describe('wait-hub-current.sh', () => {
  it('keeps the gate closed against a hub that returns manifest_declared but not manifest_form', () => {
    const result = harness([MARKER_ONLY_HUB]);
    assert.equal(result.status, 1);
    assert.ok(result.calls > 1);
    assert.ok(result.stderr.includes('manifest_form'));
  });

  it('exits 0 at once when a row carries manifest_form (even null)', () => {
    const result = harness([NEW_HUB]);
    assert.equal(result.status, 0);
    assert.equal(result.calls, 1);
  });

  it('retries while the old hub answers, then succeeds on the new one', () => {
    const result = harness([OLD_HUB, OLD_HUB, NEW_HUB]);
    assert.equal(result.status, 0);
    assert.equal(result.calls, 3);
  });

  it('treats an empty destination list as current', () => {
    assert.equal(harness([EMPTY]).status, 0);
  });

  it('exits 1 naming the missing field when the hub never gets current', () => {
    const result = harness([OLD_HUB]);
    assert.equal(result.status, 1);
    assert.ok(result.calls > 1);
    assert.ok(result.stderr.includes('manifest_form'));
  });

  it('exits 2 at once on 302, 401 and 403', () => {
    for (const answer of ['302|', '401|', '403|']) {
      const result = harness([answer]);
      assert.equal(result.status, 2);
      assert.equal(result.calls, 1);
    }
  });

  it('keeps the key off argv and sends it in the -K config', () => {
    const result = harness([NEW_HUB]);
    assert.ok(!result.argv.includes(KEY));
    assert.ok(result.config.includes(`Authorization: Bearer ${KEY}`));
  });

  it('exits 2 with no curl call on bad arguments or a missing variable', () => {
    assert.equal(harness([NEW_HUB], { args: [URL_LIST] }).calls, 0);
    const result = harness([NEW_HUB], { env: { NOTIFS_OPS_KEY: '' } });
    assert.equal(result.status, 2);
    assert.equal(result.calls, 0);
  });
});
