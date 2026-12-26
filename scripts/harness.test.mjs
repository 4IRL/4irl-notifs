import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  BUILD_TIMEOUT_MS,
  UP_TIMEOUT_MS,
  buildOutputBlock,
  composeArgs,
  composeEnv,
  createRealRunner,
  down,
  hostPortSpec,
  parseArgs,
  redact,
  up,
} from './harness.mjs';

const DAK = 'dak_secretvalue123';
const CONTRACT_KEYS =
  'project,hub_url,hub_url_internal,hub_network,ntfy_url,sink_discord_base,sink_webhook_base,recorder_url,ca_pem_path,app_id,dak_key';

/** A stub runner recording every call. `fail(call)` returns a result to override the default rc 0. */
function stubRunner({ fail = () => null } = {}) {
  const calls = [];
  return {
    calls,
    run(command, args, options = {}) {
      const call = { command, args, env: options.env, timeoutMs: options.timeoutMs };
      calls.push(call);
      const override = fail(call);
      if (override) return { rc: 1, stdout: '', stderr: '', ...override };
      if (args.includes('port')) {
        const portIndex = args.indexOf('port');
        const container = args[portIndex + 2];
        const published = { 8080: '40001', 80: '40002', 8443: '40003' }[container];
        const service = args[portIndex + 1];
        const value = service === 'test-sink' && container === '8080' ? '40004' : published;
        return { rc: 0, stdout: `127.0.0.1:${value}\n`, stderr: '' };
      }
      return { rc: 0, stdout: '', stderr: '' };
    },
  };
}

function sink() {
  const lines = [];
  return { lines, write: (text) => lines.push(text) };
}

const isCompose = (call, sub) =>
  call.command === 'docker' && call.args[0] === 'compose' && call.args.includes(sub);
const isNetwork = (call, sub) =>
  call.command === 'docker' && call.args[0] === 'network' && call.args[1] === sub;

describe('pure helpers', () => {
  it('parseArgs rejects bad project names and ports', () => {
    for (const project of ['', 'Upper', '-lead', 'a b', 'x'.repeat(42)]) {
      assert.throws(() => parseArgs(['up', '--project', project]), /--project/);
    }
    assert.throws(() => parseArgs(['up']), /--project/);
    assert.throws(() => parseArgs(['up', '--project', 'ok', '--hub-port', '70000']), /0-65535/);
    assert.throws(() => parseArgs(['up', '--project', 'ok', '--hub-port', 'abc']), /0-65535/);
    assert.throws(() => parseArgs(['up', '--project', 'ok', '--ntfy-port', '-1']), /0-65535/);
    assert.throws(() => parseArgs(['sideways', '--project', 'ok']), /usage/);
  });

  it('parseArgs accepts a valid command and defaults ports to 0', () => {
    const parsed = parseArgs(['up', '--project', 'hs-1', '--hub-port', '8300', '--out', 'x.json']);
    assert.equal(parsed.hubPort, 8300);
    assert.equal(parsed.ntfyPort, 0);
    assert.equal(parsed.out, 'x.json');
    assert.equal(parseArgs(['down', '--project', 'hs-1']).command, 'down');
  });

  it('hostPortSpec maps 0 to empty', () => {
    assert.equal(hostPortSpec(0), '');
    assert.equal(hostPortSpec(8300), '8300');
  });

  it('buildOutputBlock emits the 11 contract keys in order', () => {
    const block = buildOutputBlock({
      project: 'p',
      hubPort: 1,
      ntfyPort: 2,
      recorderPort: 3,
      caPemPath: '/x/ca.pem',
      dakKey: DAK,
    });
    assert.equal(Object.keys(block).join(','), CONTRACT_KEYS);
    assert.equal(block.hub_url, 'http://127.0.0.1:1');
    assert.equal(block.hub_network, 'p-hub');
    assert.equal(block.app_id, 'apps_dates');
  });

  it('composeArgs always carries both files and -p', () => {
    const args = composeArgs({ project: 'p', args: ['up', '-d'] });
    assert.deepEqual(args.slice(0, 3), ['compose', '-p', 'p']);
    assert.ok(args.includes('docker-compose.yml'));
    assert.ok(args.includes('docker-compose.harness.yml'));
    assert.deepEqual(args.slice(-2), ['up', '-d']);
  });

  it('composeEnv sets HARNESS_HUB_NETWORK even for down (placeholder ports)', () => {
    const env = composeEnv({ project: 'p', base: {} });
    assert.equal(env.HARNESS_HUB_NETWORK, 'p-hub');
    assert.equal(env.HARNESS_HUB_PORT, '');
    assert.equal(composeEnv({ project: 'p', hubPort: 8300, base: {} }).HARNESS_HUB_PORT, '8300');
  });

  it('redact masks delivery keys', () => {
    assert.equal(redact(`key ${DAK} end`), 'key dak_*** end');
  });
});

describe('driver with a stubbed runner', () => {
  let root;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-test-'));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const options = {
    command: 'up',
    project: 'hs-test',
    hubPort: 0,
    ntfyPort: 0,
    sinkPort: 0,
    recorderPort: 0,
    out: null,
  };

  it('success path: phase order, no --wait, timeouts, 11-key block, 0600 out.json, no key in logs', async () => {
    const runner = stubRunner();
    const stderr = sink();
    const result = await up(options, { runner, root, stderr, mintKey: async () => DAK });
    assert.equal(result.code, 0);
    assert.equal(Object.keys(result.block).join(','), CONTRACT_KEYS);
    assert.equal(result.block.hub_url, 'http://127.0.0.1:40001');
    assert.equal(result.block.ntfy_url, 'http://127.0.0.1:40002');
    assert.equal(result.block.recorder_url, 'http://127.0.0.1:40004');
    assert.ok(runner.calls.every((call) => !call.args.includes('--wait')));
    const order = runner.calls.map((call) => {
      if (call.command === 'node')
        return call.args[0].includes('dev-oidc') ? 'dev-oidc-keys' : 'readyz';
      if (isNetwork(call, 'create')) return 'network create';
      if (isCompose(call, 'build')) return 'build';
      if (isCompose(call, 'up')) return 'up -d';
      if (isCompose(call, 'port')) return 'port';
      if (isCompose(call, 'cp')) return 'cp';
      return 'other';
    });
    assert.deepEqual(order, [
      'dev-oidc-keys',
      'network create',
      'build',
      'up -d',
      'port',
      'port',
      'port',
      'port',
      'readyz',
      'cp',
    ]);
    assert.equal(runner.calls.find((call) => isCompose(call, 'build')).timeoutMs, BUILD_TIMEOUT_MS);
    assert.equal(runner.calls.find((call) => isCompose(call, 'up')).timeoutMs, UP_TIMEOUT_MS);
    assert.equal(BUILD_TIMEOUT_MS, 600_000);
    assert.equal(UP_TIMEOUT_MS, 300_000);
    for (const call of runner.calls.filter((c) => c.args[0] === 'compose')) {
      assert.equal(call.env.HARNESS_HUB_NETWORK, 'hs-test-hub');
    }
    const outPath = path.join(root, '.local', 'harness', 'hs-test', 'out.json');
    assert.equal(fs.statSync(outPath).mode & 0o777, 0o600);
    assert.equal(JSON.parse(fs.readFileSync(outPath, 'utf8')).dak_key, DAK);
    assert.ok(!stderr.lines.join('').includes(DAK));
  });

  it('writes to --out when given', async () => {
    const outPath = path.join(root, 'custom', 'out.json');
    const result = await up(
      { ...options, out: outPath },
      { runner: stubRunner(), root, stderr: sink(), mintKey: async () => DAK },
    );
    assert.equal(result.code, 0);
    assert.ok(fs.existsSync(outPath));
  });

  it('failing compose up: nonzero, no block, no out.json, names the phase, diagnostics then teardown', async () => {
    const runner = stubRunner({
      fail: (call) => (isCompose(call, 'up') ? { rc: 1, stderr: `boom ${DAK}` } : null),
    });
    const stderr = sink();
    const result = await up(options, { runner, root, stderr, mintKey: async () => DAK });
    assert.equal(result.code, 1);
    assert.equal(result.block, null);
    assert.equal(result.phase, 'up');
    assert.ok(stderr.lines.join('').includes('FAILED in phase up'));
    assert.ok(!stderr.lines.join('').includes(DAK));
    assert.ok(!fs.existsSync(path.join(root, '.local', 'harness', 'hs-test', 'out.json')));
    const names = runner.calls.map((call) => {
      if (isCompose(call, 'ps')) return 'ps';
      if (isCompose(call, 'logs')) return 'logs';
      if (isCompose(call, 'down')) return 'down';
      if (isNetwork(call, 'rm')) return 'network rm';
      return null;
    });
    assert.deepEqual(names.filter(Boolean), ['ps', 'logs', 'down', 'network rm']);
    const downCall = runner.calls.find((call) => isCompose(call, 'down'));
    assert.ok(
      ['-v', '--remove-orphans', '--rmi', 'local'].every((arg) => downCall.args.includes(arg)),
    );
    assert.deepEqual(runner.calls.find((call) => isNetwork(call, 'rm')).args, [
      'network',
      'rm',
      'hs-test-hub',
    ]);
    assert.ok(fs.existsSync(path.join(root, '.local', 'harness', 'hs-test', 'failure.log')));
    assert.ok(!fs.existsSync(path.join(root, '.local', 'harness', 'hs-test', 'ca.pem')));
  });

  it('a build timeout names the build phase, writes failure.log, and a failing teardown does not mask it', async () => {
    const runner = stubRunner({
      fail: (call) => {
        if (isCompose(call, 'build')) return { rc: 124, stderr: 'timed out' };
        if (isCompose(call, 'ps')) return { rc: 0, stdout: 'SERVICE-LISTING' };
        if (isCompose(call, 'down') || isNetwork(call, 'rm'))
          return { rc: 1, stderr: 'teardown broke' };
        return null;
      },
    });
    const result = await up(options, { runner, root, stderr: sink(), mintKey: async () => DAK });
    assert.equal(result.code, 1);
    assert.equal(result.phase, 'build');
    const failureLog = fs.readFileSync(
      path.join(root, '.local', 'harness', 'hs-test', 'failure.log'),
      'utf8',
    );
    assert.ok(failureLog.includes('SERVICE-LISTING'));
    for (const call of runner.calls.filter((c) => c.args[0] === 'compose')) {
      assert.equal(call.env.HARNESS_HUB_NETWORK, 'hs-test-hub');
    }
  });

  it('a key-mint failure is a mint-key phase failure and tears down', async () => {
    const runner = stubRunner();
    const result = await up(options, {
      runner,
      root,
      stderr: sink(),
      mintKey: async () => {
        throw new Error('exchange: 500');
      },
    });
    assert.equal(result.code, 1);
    assert.equal(result.phase, 'mint-key');
    assert.ok(runner.calls.some((call) => isNetwork(call, 'rm')));
  });

  it('existing network: nonzero, message, no build/up, no down, no network rm', async () => {
    const runner = stubRunner({
      fail: (call) =>
        isNetwork(call, 'create')
          ? { rc: 1, stderr: 'network with name hs-test-hub already exists' }
          : null,
    });
    const stderr = sink();
    const result = await up(options, { runner, root, stderr, mintKey: async () => DAK });
    assert.equal(result.code, 1);
    assert.ok(
      stderr.lines
        .join('')
        .includes('network hs-test-hub exists; run make harness-down PROJECT=hs-test'),
    );
    assert.ok(runner.calls.every((call) => !isCompose(call, 'build') && !isCompose(call, 'up')));
    assert.ok(runner.calls.every((call) => !isCompose(call, 'down') && !isNetwork(call, 'rm')));
  });

  it('a pre-network failure (key generation) runs no teardown', async () => {
    const runner = stubRunner({ fail: (call) => (call.command === 'node' ? { rc: 1 } : null) });
    const result = await up(options, { runner, root, stderr: sink(), mintKey: async () => DAK });
    assert.equal(result.code, 1);
    assert.equal(result.phase, 'dev-oidc-keys');
    assert.ok(runner.calls.every((call) => !isCompose(call, 'down') && !isNetwork(call, 'rm')));
  });

  it('down is idempotent, tolerates an absent network and works with only a project', () => {
    const absent = stubRunner({
      fail: (call) =>
        isNetwork(call, 'rm')
          ? { rc: 1, stderr: 'Error response from daemon: network hs-test-hub not found' }
          : null,
    });
    for (let run = 0; run < 2; run += 1) {
      assert.equal(down({ project: 'hs-test' }, { runner: absent, root, stderr: sink() }).code, 0);
    }
    const downCall = absent.calls.find((call) => isCompose(call, 'down'));
    assert.equal(downCall.env.HARNESS_HUB_NETWORK, 'hs-test-hub');
    assert.ok(
      ['-v', '--remove-orphans', '--rmi', 'local'].every((arg) => downCall.args.includes(arg)),
    );
  });

  it('down removes the scratch dir', () => {
    const scratch = path.join(root, '.local', 'harness', 'hs-test');
    fs.mkdirSync(scratch, { recursive: true });
    fs.writeFileSync(path.join(scratch, 'out.json'), '{}');
    assert.equal(
      down({ project: 'hs-test' }, { runner: stubRunner(), root, stderr: sink() }).code,
      0,
    );
    assert.ok(!fs.existsSync(scratch));
  });

  it('down reports a real network-rm failure', () => {
    const runner = stubRunner({
      fail: (call) => (isNetwork(call, 'rm') ? { rc: 1, stderr: 'permission denied' } : null),
    });
    assert.equal(down({ project: 'hs-test' }, { runner, root, stderr: sink() }).code, 1);
  });

  const failureBranches = [
    {
      name: 'unparseable docker compose port output',
      phase: 'port',
      fail: (call) => (isCompose(call, 'port') ? { rc: 0, stdout: 'not-a-port\n' } : null),
    },
    {
      name: 'a failing docker compose port',
      phase: 'port',
      fail: (call) => (isCompose(call, 'port') ? { rc: 1, stderr: 'no such service' } : null),
    },
    {
      name: 'a readyz failure',
      phase: 'readyz',
      fail: (call) =>
        call.command === 'node' && call.args[0].includes('wait-ready')
          ? { rc: 1, stderr: 'not ready' }
          : null,
    },
    {
      name: 'a cp failure',
      phase: 'cp',
      fail: (call) => (isCompose(call, 'cp') ? { rc: 1, stderr: 'no ca' } : null),
    },
  ];
  for (const { name, phase, fail } of failureBranches) {
    it(`${name}: names the ${phase} phase, writes no out.json, tears down`, async () => {
      const runner = stubRunner({ fail });
      const result = await up(options, { runner, root, stderr: sink(), mintKey: async () => DAK });
      assert.equal(result.code, 1);
      assert.equal(result.block, null);
      assert.equal(result.phase, phase);
      assert.ok(!fs.existsSync(path.join(root, '.local', 'harness', 'hs-test', 'out.json')));
      assert.ok(runner.calls.some((call) => isCompose(call, 'down')));
      assert.ok(runner.calls.some((call) => isNetwork(call, 'rm')));
    });
  }

  it('a failed up keeps only failure.log in the scratch dir and down removes it all', async () => {
    const scratch = path.join(root, '.local', 'harness', 'hs-test');
    const runner = stubRunner({
      fail: (call) => {
        if (isCompose(call, 'cp')) {
          fs.writeFileSync(path.join(scratch, 'ca.pem'), 'half-copied');
          return { rc: 1, stderr: 'cp broke' };
        }
        return null;
      },
    });
    const result = await up(options, { runner, root, stderr: sink(), mintKey: async () => DAK });
    assert.equal(result.code, 1);
    assert.deepEqual(fs.readdirSync(scratch), ['failure.log']);
    assert.equal(
      down({ project: 'hs-test' }, { runner: stubRunner(), root, stderr: sink() }).code,
      0,
    );
    assert.ok(!fs.existsSync(scratch));
  });
});

describe('parseArgs flag rejection', () => {
  it('rejects an unknown flag and a flag with no value', () => {
    assert.throws(
      () => parseArgs(['up', '--project', 'ok', '--bogus', '1']),
      /unknown flag --bogus/,
    );
    assert.throws(() => parseArgs(['up', '--project']), /--project needs a value/);
    assert.throws(() => parseArgs(['up', '--project', 'ok', '--out']), /--out needs a value/);
  });
});

describe('createRealRunner', () => {
  it('returns rc 124 on timeout', () => {
    const result = createRealRunner({ cwd: os.tmpdir() }).run(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 10000)'],
      { env: process.env, timeoutMs: 200 },
    );
    assert.equal(result.rc, 124);
    assert.match(result.stderr, /timed out after 200 ms/);
  });

  it('returns rc 127 when the binary is missing', () => {
    const result = createRealRunner({ cwd: os.tmpdir() }).run('harness-no-such-binary-xyz', [], {
      env: process.env,
      timeoutMs: 1000,
    });
    assert.equal(result.rc, 127);
    assert.ok(result.stderr.length > 0);
  });

  it('passes through a normal exit', () => {
    const result = createRealRunner({ cwd: os.tmpdir() }).run(
      process.execPath,
      ['-e', 'process.stdout.write("hi"); process.exit(3)'],
      { env: process.env, timeoutMs: 5000 },
    );
    assert.equal(result.rc, 3);
    assert.equal(result.stdout, 'hi');
  });
});
