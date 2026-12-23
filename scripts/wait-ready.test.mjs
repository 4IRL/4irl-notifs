// Tests for scripts/wait-ready.mjs. Each case spawns the script as a child process against a local http server.
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'wait-ready.mjs');

function run(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    const killTimer = setTimeout(() => child.kill(), 30000);
    child.on('close', (code) => {
      clearTimeout(killTimer);
      resolve({ code, output });
    });
  });
}

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

const servers = [];
after(() => {
  for (const server of servers) {
    server.close();
    server.closeAllConnections();
  }
});

describe('wait-ready.mjs', () => {
  it('exits 0 once the url answers 200 after N attempts', async () => {
    let hits = 0;
    const server = await listen((_req, res) => {
      hits += 1;
      res.statusCode = hits >= 3 ? 200 : 503;
      res.end('x');
    });
    servers.push(server);
    const url = `http://127.0.0.1:${server.address().port}/readyz`;
    const { code, output } = await run(['--url', url, '--timeout-s', '10', '--interval-ms', '50']);
    assert.equal(code, 0, output);
    assert.match(
      output,
      new RegExp(`ready ${url.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')} after .*s \\(3 attempts\\)`),
    );
  });

  it('exits 1 on timeout and names the url and last status', async () => {
    const server = await listen((_req, res) => {
      res.statusCode = 503;
      res.end('not ready body');
    });
    servers.push(server);
    const url = `http://127.0.0.1:${server.address().port}/readyz`;
    const { code, output } = await run(['--url', url, '--timeout-s', '1', '--interval-ms', '100']);
    assert.equal(code, 1, output);
    assert.ok(output.includes(url), output);
    assert.ok(output.includes('503'), output);
    assert.ok(output.includes('timeout after 1s'), output);
  });

  it('keeps the last 503 when a later attempt is aborted by the deadline', async () => {
    // First request answers 503; every later one is never answered, so the attempt in flight at the deadline
    // aborts. The report must still name the 503 the server gave.
    let hits = 0;
    const server = await listen((_req, res) => {
      hits += 1;
      if (hits === 1) {
        res.statusCode = 503;
        res.end('not ready body');
      }
    });
    servers.push(server);
    const url = `http://127.0.0.1:${server.address().port}/readyz`;
    const { code, output } = await run(['--url', url, '--timeout-s', '1', '--interval-ms', '100']);
    assert.equal(code, 1, output);
    assert.ok(output.includes('last: HTTP 503 not ready body'), output);
    assert.ok(output.includes('later attempt: error:'), output);
  });

  it('exits 1 with the error text when nothing is listening', async () => {
    const probe = net.createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address();
    await new Promise((resolve) => probe.close(resolve));
    const url = `http://127.0.0.1:${port}/readyz`;
    const { code, output } = await run(['--url', url, '--timeout-s', '1', '--interval-ms', '100']);
    assert.equal(code, 1, output);
    assert.ok(output.includes(url), output);
    assert.match(output, /ECONNREFUSED/);
  });

  it('exits 2 with usage on bad or missing args', async () => {
    const missing = await run([]);
    assert.equal(missing.code, 2, missing.output);
    assert.match(missing.output, /usage/i);
    const bad = await run(['--url', 'http://127.0.0.1:1/', '--timeout-s', 'abc']);
    assert.equal(bad.code, 2, bad.output);
    for (const args of [
      ['--url', 'http://127.0.0.1:1/'],
      ['--timeout-s', '5'],
      ['--url', 'not a url', '--timeout-s', '5'],
      ['--url', 'file:///etc/hosts', '--timeout-s', '5'],
      ['--url', 'http://127.0.0.1:1/', '--timeout-s', '0'],
      ['--url', 'http://127.0.0.1:1/', '--timeout-s', '5', '--bogus', 'x'],
      ['--url', 'http://127.0.0.1:1/', '--timeout-s', '5', '--interval-ms', '0'],
      ['--url', 'http://127.0.0.1:1/', '--timeout-s', '5', '--interval-ms', 'abc'],
    ]) {
      const result = await run(args);
      assert.equal(result.code, 2, `${args.join(' ')}: ${result.output}`);
    }
  });
});
