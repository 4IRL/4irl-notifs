// Live checks against a running harness stack (make harness-test). Lives outside the
// `scripts/*.test.mjs` glob so `make scripts-test` never runs it (it needs docker and a stack).
// Project A's output block comes from NOTIFS_HARNESS_OUT; a missing variable FAILS, never skips.
// Every `docker compose` call below goes through harness.mjs's composeArgs/composeEnv, so it
// runs with the same HARNESS_* env as the driver. Plain `docker ps|network ls|volume ls` calls
// use no compose file and so are not compose calls.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { before, describe, it } from 'node:test';

import { composeArgs, composeEnv } from '../harness.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CONTRACT_KEYS = [
  'project',
  'hub_url',
  'hub_url_internal',
  'hub_network',
  'ntfy_url',
  'sink_discord_base',
  'sink_webhook_base',
  'recorder_url',
  'ca_pem_path',
  'app_id',
  'dak_key',
];
const DELIVER_DEADLINE_MS = 30_000;
const POLL_INTERVAL_MS = 250;
const SIDE_BY_SIDE_TIMEOUT_MS = 15 * 60_000;
const NTFY_PROBE_SCRIPT = [
  'rm -f /tmp/probe-auth.db /tmp/probe-cache.db /tmp/probe.log',
  'ntfy serve --config /etc/ntfy/server.yml --listen-http :8099 --auth-file /tmp/probe-auth.db ' +
    '--cache-file /tmp/probe-cache.db --auth-default-access read-write --log-level trace ' +
    '>/tmp/probe.log 2>&1 &',
  'PROBE_PID=$!',
  'for TRY in $(seq 1 30); do wget -q -O /dev/null http://127.0.0.1:8099/v1/health && break; sleep 1; done',
  'wget -q -O /dev/null --post-data=hi http://127.0.0.1:8099/probetopic || echo PROBE_PUBLISH_FAILED',
  'sleep 2',
  'kill $PROBE_PID',
  'cat /tmp/probe.log',
].join('\n');

function run(command, args, { cwd = REPO_ROOT, env = process.env, timeout = 120_000 } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: 'utf8',
    timeout,
    maxBuffer: 64 * 1024 * 1024,
  });
  return { rc: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

/** A `docker compose` call for `project`, built only from the shared composeArgs/composeEnv. */
function compose(project, args, { cwd = REPO_ROOT, timeout } = {}) {
  return run('docker', composeArgs({ project, args }), {
    cwd,
    env: composeEnv({ project }),
    timeout,
  });
}

function loadBlock(outPath) {
  return JSON.parse(fs.readFileSync(outPath, 'utf8'));
}

async function request(base, method, route, { key, body } = {}) {
  const headers = {};
  if (key) headers.Authorization = `Bearer ${key}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(`${base}${route}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await response.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: response.status, text, json };
}

async function records(block, recordPath) {
  const result = await request(
    block.recorder_url,
    'GET',
    `/records?path=${encodeURIComponent(recordPath)}`,
  );
  assert.equal(result.status, 200, `GET /records: ${result.text}`);
  return result.json.records;
}

/** Registers a personal Discord destination on `block`'s hub, sends, and waits for delivered. */
async function deliverDiscord(block) {
  const suffix = crypto.randomBytes(6).toString('hex');
  const email = `live-${suffix}@example.com`;
  const digits = Array.from(crypto.randomBytes(18), (byte) => byte % 10).join('');
  const recordPath = `/api/webhooks/${digits}/${crypto.randomBytes(12).toString('hex')}`;
  const register = await request(
    block.hub_url,
    'POST',
    `/v1/apps/${block.app_id}/personal-destinations`,
    {
      key: block.dak_key,
      body: {
        email,
        label: 'live discord',
        opt_in: true,
        type: 'discord',
        config: {},
        secrets: { webhook_url: `${block.sink_discord_base}${recordPath}` },
      },
    },
  );
  assert.equal(register.status, 201, register.text);
  const id = register.json.personal_destination.id;
  const idempotencyKey = `live-${suffix}`;
  const submit = await request(block.hub_url, 'POST', '/v1/messages?wait=10', {
    key: block.dak_key,
    body: {
      app_id: block.app_id,
      to: { recipient: email, via: 'personal', personal_destination_ids: [id] },
      channel: 'all',
      idempotency_key: idempotencyKey,
      payload: { n: 1 },
      display: { title: `live ${suffix}`, body: 'live body' },
    },
  });
  assert.equal(submit.status, 202, submit.text);
  const lookup = `/v1/messages?app_id=${block.app_id}&idempotency_key=${idempotencyKey}`;
  const deadline = Date.now() + DELIVER_DEADLINE_MS;
  let last = '';
  while (Date.now() < deadline) {
    const polled = await request(block.hub_url, 'GET', lookup, { key: block.dak_key });
    assert.equal(polled.status, 200, polled.text);
    const deliveries = polled.json.message.deliveries;
    if (deliveries.length === 1 && deliveries[0].state === 'delivered') return recordPath;
    last = polled.text;
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
  assert.fail(`delivery not delivered within ${DELIVER_DEADLINE_MS} ms: ${last}`);
  return recordPath;
}

describe('harness live', () => {
  let blockA;

  before(() => {
    const outPath = process.env.NOTIFS_HARNESS_OUT;
    assert.ok(outPath, 'NOTIFS_HARNESS_OUT is unset: run via make harness-test (never skips)');
    blockA = loadBlock(outPath);
  });

  it('prints the contract block: exact keys, URLs on 127.0.0.1', () => {
    assert.deepEqual(Object.keys(blockA), CONTRACT_KEYS);
    for (const key of ['hub_url', 'ntfy_url', 'recorder_url']) {
      assert.match(blockA[key], /^http:\/\/127\.0\.0\.1:\d+$/, key);
    }
  });

  it('runs a hermetic ntfy: the effective upstream-base-url is empty', () => {
    const environment = compose(blockA.project, [
      'exec',
      '-T',
      'ntfy',
      'sh',
      '-c',
      'echo "[${NTFY_UPSTREAM_BASE_URL-unset}]"',
    ]);
    assert.equal(environment.rc, 0, environment.stderr);
    assert.equal(environment.stdout.trim(), '[]', 'NTFY_UPSTREAM_BASE_URL must be set and empty');

    // The env var alone does not prove ntfy honours it over server.yml's upstream-base-url, so run
    // a second ntfy with the container's own env and config, publish to it, and look at its trace
    // log: an effective upstream would log "Publishing poll request to <upstream>".
    const probe = compose(blockA.project, ['exec', '-T', 'ntfy', 'sh', '-c', NTFY_PROBE_SCRIPT], {
      timeout: 60_000,
    });
    assert.equal(probe.rc, 0, probe.stderr);
    assert.match(probe.stdout, /Listening on/, 'the probe ntfy must have started');
    assert.doesNotMatch(probe.stdout, /PROBE_PUBLISH_FAILED/, 'the probe publish must succeed');
    assert.match(probe.stdout, /Received message/, 'ntfy must have received the probe publish');
    assert.doesNotMatch(
      probe.stdout,
      /Publishing poll request/,
      'ntfy forwarded a poll request upstream: NTFY_UPSTREAM_BASE_URL="" did not clear it',
    );
  });

  it('answers both settle reads without a key', async () => {
    const pending = await request(blockA.hub_url, 'GET', '/v1/admin/deliveries?state=pending&limit=200');
    assert.equal(pending.status, 200, pending.text);
    assert.ok(Array.isArray(pending.json.deliveries), 'deliveries must be an array');

    const scheduled = await request(blockA.hub_url, 'GET', '/v1/admin/scheduled-messages');
    assert.equal(scheduled.status, 200, scheduled.text);
    assert.equal(typeof scheduled.json.total, 'number', 'scheduled-messages must carry a numeric total');

    const invalid = await request(blockA.hub_url, 'GET', '/v1/admin/deliveries?state=scheduled');
    assert.equal(invalid.status, 400, invalid.text);
  });

  // Exercises committed HEAD: `git worktree add --detach` checks out HEAD only, so uncommitted
  // changes in the working tree are deliberately absent. That is the fresh-checkout proof.
  it(
    'runs a second hub from a fresh checkout beside the first and cleans up completely',
    { timeout: SIDE_BY_SIDE_TIMEOUT_MS },
    async () => {
      const projectB = `${blockA.project}-b`;
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-live-'));
      const checkout = path.join(tmpRoot, 'checkout');
      const outPathB = path.join(tmpRoot, 'out-b.json');
      try {
        const add = run('git', ['worktree', 'add', '--detach', checkout, 'HEAD']);
        assert.equal(add.rc, 0, add.stderr);
        const up = run(
          'node',
          [
            'scripts/harness.mjs',
            'up',
            '--project',
            projectB,
            '--hub-port',
            '0',
            '--ntfy-port',
            '0',
            '--sink-port',
            '0',
            '--recorder-port',
            '0',
            '--out',
            outPathB,
          ],
          { cwd: checkout, timeout: 14 * 60_000 },
        );
        assert.equal(up.rc, 0, `harness up B failed: ${up.stderr.split('\n').slice(-15).join('\n')}`);
        const blockB = loadBlock(outPathB);

        for (const key of ['hub_url', 'ntfy_url', 'recorder_url', 'hub_network']) {
          assert.notEqual(blockB[key], blockA[key], `${key} must differ between A and B`);
        }

        const pathB = await deliverDiscord(blockB);
        assert.equal((await records(blockB, pathB)).length, 1, 'B recorder holds its own delivery');
        assert.equal((await records(blockA, pathB)).length, 0, "A recorder must not see B's delivery");

        const down = run('node', ['scripts/harness.mjs', 'down', '--project', projectB], {
          cwd: checkout,
          timeout: 300_000,
        });
        assert.equal(down.rc, 0, `harness down B failed: ${down.stderr.split('\n').slice(-15).join('\n')}`);

        const label = `label=com.docker.compose.project=${projectB}`;
        const containers = run('docker', ['ps', '-a', '--filter', label, '-q']);
        assert.equal(containers.stdout.trim(), '', 'B containers must be gone');
        const networks = run('docker', ['network', 'ls', '--filter', `name=${projectB}`, '-q']);
        assert.equal(networks.stdout.trim(), '', 'B networks must be gone');
        const volumes = run('docker', ['volume', 'ls', '--filter', label, '-q']);
        assert.equal(volumes.stdout.trim(), '', 'B volumes must be gone');

        const ready = await request(blockA.hub_url, 'GET', '/readyz');
        assert.equal(ready.status, 200, 'A must stay healthy: ' + ready.text);
      } finally {
        run('node', ['scripts/harness.mjs', 'down', '--project', projectB], {
          cwd: checkout,
          timeout: 300_000,
        });
        run('git', ['worktree', 'remove', '--force', checkout]);
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    },
  );
});
