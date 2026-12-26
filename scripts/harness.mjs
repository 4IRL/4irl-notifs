// Local acceptance harness driver: `up` brings up a named, hermetic test hub (delivery-api, ntfy,
// the recording fake Discord/webhook sink) with free local ports and a ready app key, then prints
// the Cross-phase contract's JSON block as its LAST stdout line. `down` removes everything `up`
// created. HARNESS-ONLY: it layers docker-compose.harness.yml, which is never deployed.
//
// Usage:
//   node scripts/harness.mjs up --project <name> [--hub-port <p>] [--ntfy-port <p>]
//        [--sink-port <p>] [--recorder-port <p>] [--out <path>]   (port 0 / omitted = docker picks a free one)
//   node scripts/harness.mjs down --project <name>
//
// Every external call goes through an injectable command runner (`{ run(command, args, options) }`
// returning `{ rc, stdout, stderr }`), so the unit tests drive the whole flow with no docker.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { mintAppKey } from './dev-app-key.mjs';

export const PROJECT_PATTERN = /^[a-z0-9][a-z0-9_-]{0,40}$/;
export const APP_ID = 'apps_dates';
export const BUILD_TIMEOUT_MS = 600_000;
export const UP_TIMEOUT_MS = 300_000;
const READYZ_TIMEOUT_S = 120;
const SHORT_TIMEOUT_MS = 60_000;
const TIMEOUT_RC = 124;
const LOG_TAIL_LINES = 50;
const HUB_INTERNAL_URL = 'http://delivery-api:8080';
const SINK_BASE = 'https://test-sink:8443';
const COMPOSE_FILES = ['docker-compose.yml', 'docker-compose.harness.yml'];
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUTPUT_KEYS = [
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
const PORT_FLAGS = {
  '--hub-port': 'hubPort',
  '--ntfy-port': 'ntfyPort',
  '--sink-port': 'sinkPort',
  '--recorder-port': 'recorderPort',
};

/** Thrown for a failed phase; `phase` names it for the stderr report. */
export class PhaseError extends Error {
  constructor(phase, message) {
    super(`phase ${phase} failed: ${message}`);
    this.phase = phase;
  }
}

function parsePort(flag, raw) {
  if (!/^\d+$/.test(raw) || Number(raw) > 65535) {
    throw new Error(`${flag} must be an integer 0-65535 (0 = a free port), got "${raw}"`);
  }
  return Number(raw);
}

/** Parses `<up|down> --flag value ...`. Throws a plain Error on any invalid input. */
export function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (command !== 'up' && command !== 'down') {
    throw new Error(
      'usage: harness.mjs <up|down> --project <name> [--hub-port <p> ...] [--out <path>]',
    );
  }
  const parsed = {
    command,
    project: null,
    hubPort: 0,
    ntfyPort: 0,
    sinkPort: 0,
    recorderPort: 0,
    out: null,
  };
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index];
    const value = rest[index + 1];
    if (value === undefined) {
      throw new Error(`${flag} needs a value`);
    }
    if (flag === '--project') {
      parsed.project = value;
    } else if (flag === '--out') {
      parsed.out = value;
    } else if (PORT_FLAGS[flag]) {
      parsed[PORT_FLAGS[flag]] = parsePort(flag, value);
    } else {
      throw new Error(`unknown flag ${flag}`);
    }
  }
  if (parsed.project === null || !PROJECT_PATTERN.test(parsed.project)) {
    throw new Error(
      `--project is required and must match ${PROJECT_PATTERN} (got "${parsed.project ?? ''}")`,
    );
  }
  return parsed;
}

/** A compose host-port variable: 0 means "free", which compose spells as an empty variable. */
export function hostPortSpec(port) {
  return port === 0 ? '' : String(port);
}

/** `docker` argv for compose: always `-p <project>` plus both overlay files. */
export function composeArgs({ project, args }) {
  const files = COMPOSE_FILES.flatMap((file) => ['-f', file]);
  return ['compose', '-p', project, '--project-directory', '.', ...files, ...args];
}

/** The child env for EVERY compose call (up, port, cp, diagnostics and down). */
export function composeEnv({
  project,
  hubPort = 0,
  ntfyPort = 0,
  sinkPort = 0,
  recorderPort = 0,
  base = process.env,
}) {
  return {
    ...base,
    HARNESS_HUB_NETWORK: `${project}-hub`,
    HARNESS_HUB_PORT: hostPortSpec(hubPort),
    HARNESS_NTFY_PORT: hostPortSpec(ntfyPort),
    HARNESS_SINK_PORT: hostPortSpec(sinkPort),
    HARNESS_RECORDER_PORT: hostPortSpec(recorderPort),
  };
}

/** The contract's JSON block: exactly these 11 keys in this order. */
export function buildOutputBlock({ project, hubPort, ntfyPort, recorderPort, caPemPath, dakKey }) {
  const block = {
    project,
    hub_url: `http://127.0.0.1:${hubPort}`,
    hub_url_internal: HUB_INTERNAL_URL,
    hub_network: `${project}-hub`,
    ntfy_url: `http://127.0.0.1:${ntfyPort}`,
    sink_discord_base: SINK_BASE,
    sink_webhook_base: SINK_BASE,
    recorder_url: `http://127.0.0.1:${recorderPort}`,
    ca_pem_path: caPemPath,
    app_id: APP_ID,
    dak_key: dakKey,
  };
  return Object.fromEntries(OUTPUT_KEYS.map((key) => [key, block[key]]));
}

/** Masks anything shaped like a delivery key, so no log line can leak one. */
export function redact(text) {
  return String(text).replace(/dak_[A-Za-z0-9_-]+/g, 'dak_***');
}

/** The real runner: synchronous spawn with a hard timeout (rc 124 on timeout). */
export function createRealRunner({ cwd }) {
  return {
    run(command, args, { env, timeoutMs } = {}) {
      const result = spawnSync(command, args, {
        cwd,
        env,
        timeout: timeoutMs,
        encoding: 'utf8',
        maxBuffer: 256 * 1024 * 1024,
      });
      if (result.error?.code === 'ETIMEDOUT') {
        return {
          rc: TIMEOUT_RC,
          stdout: result.stdout ?? '',
          stderr: `timed out after ${timeoutMs} ms`,
        };
      }
      if (result.error) {
        return { rc: 127, stdout: '', stderr: String(result.error.message) };
      }
      return { rc: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
    },
  };
}

function paths({ root, project, out }) {
  const scratchDir = path.join(root, '.local', 'harness', project);
  return {
    scratchDir,
    caPath: path.join(scratchDir, 'ca.pem'),
    failureLog: path.join(scratchDir, 'failure.log'),
    outPath: out ? path.resolve(out) : path.join(scratchDir, 'out.json'),
  };
}

function createLogger({ stderr }) {
  return (line) => stderr.write(`[harness ${new Date().toISOString()}] ${redact(line)}\n`);
}

/** Runs one logged phase (start, end with rc and duration). Returns the runner's result. */
function runPhase({ runner, log, phase, command, args, env, timeoutMs }) {
  const startedAt = Date.now();
  log(`phase=${phase} start`);
  const result = runner.run(command, args, { env, timeoutMs });
  log(
    `phase=${phase} end rc=${result.rc} duration=${((Date.now() - startedAt) / 1000).toFixed(1)}s`,
  );
  return result;
}

function failIfNonzero(phase, result) {
  if (result.rc !== 0) {
    const detail = redact(
      (result.stderr || result.stdout || '').trim().split('\n').slice(-5).join(' | '),
    );
    throw new PhaseError(phase, `rc=${result.rc}${detail ? `: ${detail}` : ''}`);
  }
}

/** Removes the stack (volumes, local images), the hub network and the scratch dir. Returns the
 * list of problems (empty when clean); never throws. `keepFailureLog` preserves failure.log. */
function teardown({ project, runner, log, env, root, keepFailureLog }) {
  const problems = [];
  const down = runPhase({
    runner,
    log,
    phase: 'down',
    command: 'docker',
    args: composeArgs({ project, args: ['down', '-v', '--remove-orphans', '--rmi', 'local'] }),
    env,
    timeoutMs: UP_TIMEOUT_MS,
  });
  if (down.rc !== 0) {
    problems.push(`compose down rc=${down.rc}: ${redact(down.stderr.trim())}`);
  }
  const network = runPhase({
    runner,
    log,
    phase: 'network-rm',
    command: 'docker',
    args: ['network', 'rm', `${project}-hub`],
    env,
    timeoutMs: SHORT_TIMEOUT_MS,
  });
  if (network.rc !== 0 && !/no such network|not found/i.test(network.stderr)) {
    problems.push(`network rm rc=${network.rc}: ${redact(network.stderr.trim())}`);
  }
  try {
    const { scratchDir, failureLog } = paths({ root, project });
    if (keepFailureLog && fs.existsSync(failureLog)) {
      for (const entry of fs.readdirSync(scratchDir)) {
        if (entry !== 'failure.log') {
          fs.rmSync(path.join(scratchDir, entry), { recursive: true, force: true });
        }
      }
    } else {
      fs.rmSync(scratchDir, { recursive: true, force: true });
    }
  } catch (error) {
    problems.push(`scratch cleanup: ${error.message}`);
  }
  for (const problem of problems) {
    log(`teardown problem: ${problem}`);
  }
  return problems;
}

function captureDiagnostics({ project, runner, log, env, root }) {
  const sections = [];
  for (const args of [
    ['ps', '-a'],
    ['logs', '--no-color', '--tail', String(LOG_TAIL_LINES)],
  ]) {
    const result = runner.run('docker', composeArgs({ project, args }), {
      env,
      timeoutMs: SHORT_TIMEOUT_MS,
    });
    sections.push(
      `$ docker compose ${args.join(' ')} (rc=${result.rc})\n${result.stdout}${result.stderr}`,
    );
  }
  const report = redact(sections.join('\n'));
  log(`diagnostics:\n${report}`);
  try {
    const { scratchDir, failureLog } = paths({ root, project });
    if (fs.existsSync(scratchDir)) {
      fs.writeFileSync(failureLog, `${report}\n`, { mode: 0o600 });
    }
  } catch (error) {
    log(`could not write failure.log: ${error.message}`);
  }
}

function readPort({ project, runner, log, env, service, containerPort }) {
  const result = runPhase({
    runner,
    log,
    phase: `port ${service}:${containerPort}`,
    command: 'docker',
    args: composeArgs({ project, args: ['port', service, String(containerPort)] }),
    env,
    timeoutMs: SHORT_TIMEOUT_MS,
  });
  failIfNonzero('port', result);
  const match = /:(\d+)\s*$/m.exec(result.stdout.trim().split('\n')[0] ?? '');
  if (!match) {
    throw new PhaseError(
      'port',
      `cannot parse "${redact(result.stdout.trim())}" for ${service}:${containerPort}`,
    );
  }
  return Number(match[1]);
}

/**
 * Brings the project up. Resolves to `{ code, block }`; the caller prints the block. `deps` is
 * injectable: `runner`, `stderr`, `root`, `mintKey`.
 */
export async function up(options, deps = {}) {
  const root = deps.root ?? REPO_ROOT;
  const runner = deps.runner ?? createRealRunner({ cwd: root });
  const mintKey = deps.mintKey ?? mintAppKey;
  const log = createLogger({ stderr: deps.stderr ?? process.stderr });
  const { project } = options;
  const env = composeEnv({ ...options });
  const { scratchDir, caPath, outPath } = paths({ root, project, out: options.out });
  let networkCreated = false;
  let phase = 'start';
  try {
    phase = 'dev-oidc-keys';
    failIfNonzero(
      phase,
      runPhase({
        runner,
        log,
        phase,
        command: 'node',
        args: ['scripts/dev-oidc-keys.mjs'],
        env,
        timeoutMs: SHORT_TIMEOUT_MS,
      }),
    );

    phase = 'network-create';
    const network = runPhase({
      runner,
      log,
      phase,
      command: 'docker',
      args: ['network', 'create', `${project}-hub`],
      env,
      timeoutMs: SHORT_TIMEOUT_MS,
    });
    if (network.rc !== 0) {
      if (/already exists/i.test(network.stderr)) {
        log(`network ${project}-hub exists; run make harness-down PROJECT=${project}`);
      }
      // No teardown: the existing project may be live and is not this run's.
      throw new PhaseError(
        phase,
        /already exists/i.test(network.stderr)
          ? `network ${project}-hub exists; run make harness-down PROJECT=${project}`
          : `rc=${network.rc}: ${redact(network.stderr.trim())}`,
      );
    }
    networkCreated = true;
    fs.mkdirSync(scratchDir, { recursive: true });

    phase = 'build';
    failIfNonzero(
      phase,
      runPhase({
        runner,
        log,
        phase,
        command: 'docker',
        args: composeArgs({ project, args: ['build'] }),
        env,
        timeoutMs: BUILD_TIMEOUT_MS,
      }),
    );

    phase = 'up';
    failIfNonzero(
      phase,
      runPhase({
        runner,
        log,
        phase,
        command: 'docker',
        args: composeArgs({ project, args: ['up', '-d'] }),
        env,
        timeoutMs: UP_TIMEOUT_MS,
      }),
    );

    phase = 'port';
    const hubPort = readPort({
      project,
      runner,
      log,
      env,
      service: 'delivery-api',
      containerPort: 8080,
    });
    const ntfyPort = readPort({ project, runner, log, env, service: 'ntfy', containerPort: 80 });
    readPort({ project, runner, log, env, service: 'test-sink', containerPort: 8443 });
    const recorderPort = readPort({
      project,
      runner,
      log,
      env,
      service: 'test-sink',
      containerPort: 8080,
    });

    phase = 'readyz';
    const hubUrl = `http://127.0.0.1:${hubPort}`;
    failIfNonzero(
      phase,
      runPhase({
        runner,
        log,
        phase,
        command: 'node',
        args: [
          'scripts/wait-ready.mjs',
          '--url',
          `${hubUrl}/readyz`,
          '--timeout-s',
          String(READYZ_TIMEOUT_S),
        ],
        env,
        timeoutMs: (READYZ_TIMEOUT_S + 30) * 1000,
      }),
    );

    phase = 'cp';
    failIfNonzero(
      phase,
      runPhase({
        runner,
        log,
        phase,
        command: 'docker',
        args: composeArgs({ project, args: ['cp', 'test-sink:/run/harness-ca/ca.pem', caPath] }),
        env,
        timeoutMs: SHORT_TIMEOUT_MS,
      }),
    );

    phase = 'mint-key';
    const startedAt = Date.now();
    log(`phase=${phase} start`);
    let dakKey;
    try {
      dakKey = await mintKey({ deliveryUrl: hubUrl, appId: APP_ID });
    } catch (error) {
      log(`phase=${phase} end rc=1 duration=${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
      throw new PhaseError(phase, redact(error.message));
    }
    log(`phase=${phase} end rc=0 duration=${((Date.now() - startedAt) / 1000).toFixed(1)}s`);

    phase = 'write-out';
    const block = buildOutputBlock({
      project,
      hubPort,
      ntfyPort,
      recorderPort,
      caPemPath: caPath,
      dakKey,
    });
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${JSON.stringify(block)}\n`, { mode: 0o600 });
    return { code: 0, block };
  } catch (error) {
    const failedPhase = error instanceof PhaseError ? error.phase : phase;
    log(`FAILED in phase ${failedPhase}: ${redact(error.message)}`);
    if (networkCreated) {
      captureDiagnostics({ project, runner, log, env, root });
      teardown({ project, runner, log, env, root, keepFailureLog: true });
    }
    return { code: 1, block: null, phase: failedPhase };
  }
}

/** Removes the project's containers, volumes, local images, hub network and scratch dir. Idempotent. */
export function down(options, deps = {}) {
  const root = deps.root ?? REPO_ROOT;
  const runner = deps.runner ?? createRealRunner({ cwd: root });
  const log = createLogger({ stderr: deps.stderr ?? process.stderr });
  const env = composeEnv({ project: options.project });
  const problems = teardown({
    project: options.project,
    runner,
    log,
    env,
    root,
    keepFailureLog: false,
  });
  return { code: problems.length === 0 ? 0 : 1 };
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(2);
  }
  if (options.command === 'down') {
    process.exit(down(options).code);
  }
  const result = await up(options);
  if (result.code === 0) {
    process.stdout.write(`${JSON.stringify(result.block)}\n`);
  }
  process.exit(result.code);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
