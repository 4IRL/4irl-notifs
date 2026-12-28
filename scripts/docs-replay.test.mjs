import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  extractExamples,
  matchShape,
  runReplay,
  substitute,
  substituteExpected,
} from './docs-replay.mjs';

const FENCE = '```';
const BASE_URL = 'http://127.0.0.1:8300';
const NOW_MS = Date.UTC(2030, 0, 1, 12, 0, 0);

function pair({ id, info = '', request, status = 200, response = '{}' }) {
  return [
    `${FENCE}http docs-replay:${id}${info ? ` ${info}` : ''}`,
    request,
    FENCE,
    '',
    `${FENCE}json docs-replay:${id} status=${status}`,
    response,
    FENCE,
    '',
  ].join('\n');
}

function guideOf(...pairs) {
  return `# Guide\n\nprose\n\n${pairs.join('\n')}`;
}

function writeGuide(markdown) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docsrp-test-'));
  const file = path.join(dir, 'guide.md');
  fs.writeFileSync(file, markdown);
  return file;
}

/** A fake fetch: `handler({method, pathname, headers, body})` returns `{status, body}`. */
function makeFetch(handler) {
  const calls = [];
  async function fetchImpl(url, options) {
    const pathname = url.slice(BASE_URL.length);
    const call = {
      method: options.method,
      pathname,
      headers: options.headers,
      body: options.body === undefined ? undefined : JSON.parse(options.body),
    };
    calls.push(call);
    const reply = await handler(call);
    const text = typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body ?? {});
    return { status: reply.status, text: async () => text };
  }
  return { fetchImpl, calls };
}

function makeMint() {
  const state = { calls: 0 };
  async function mint() {
    state.calls += 1;
    return 'dak_testkey';
  }
  return { mint, state };
}

function isDeprovision(call) {
  return call.pathname.endsWith('/deprovision');
}

async function replay(markdown, handler, extra = {}) {
  const { fetchImpl, calls } = makeFetch((call) => {
    if (call.pathname === '/readyz') {
      return { status: 200, body: { ok: true } };
    }
    if (isDeprovision(call)) {
      return { status: 200, body: { ok: true } };
    }
    return handler(call);
  });
  const minter = makeMint();
  const lines = [];
  const code = await runReplay({
    deliveryUrl: BASE_URL,
    guidePath: writeGuide(markdown),
    fetchImpl,
    mint: minter.mint,
    now: () => NOW_MS,
    log: (line) => lines.push(line),
    sleep: async () => {},
    ...extra,
  });
  return { code, calls, lines, mintCalls: minter.state };
}

// ---------------------------------------------------------------- extractor

test('extractExamples keeps document order and parses pairs', () => {
  const examples = extractExamples(
    guideOf(
      pair({ id: 'one', request: 'POST /v1/apps/{app_id}/x\n\n{"a": 1}', status: 201 }),
      pair({ id: 'two', request: 'GET /v1/apps/{app_id}/y' }),
    ),
  );
  assert.deepEqual(
    examples.map((example) => example.id),
    ['one', 'two'],
  );
  assert.equal(examples[0].method, 'POST');
  assert.deepEqual(examples[0].body, { a: 1 });
  assert.equal(examples[0].expectedStatus, 201);
  assert.equal(examples[1].body, null);
});

test('extractExamples reads info-string params and defaults auth by path prefix', () => {
  const examples = extractExamples(
    guideOf(
      pair({ id: 'a', info: 'item=7', request: 'GET /v1/apps/{app_id}/i/{item}' }),
      pair({ id: 'b', request: 'GET /v1/admin/reminders/apps/{app_id}' }),
      pair({ id: 'c', info: 'auth=none', request: 'GET /v1/apps/{app_id}/z' }),
    ),
  );
  assert.deepEqual(examples[0].params, { item: '7' });
  assert.equal(examples[0].auth, 'app');
  assert.equal(examples[1].auth, 'none');
  assert.equal(examples[2].auth, 'none');
});

test('extractExamples rejects an orphan request, an orphan response and a mismatched pair', () => {
  const request = `${FENCE}http docs-replay:a\nGET /v1/apps/{app_id}/x\n${FENCE}\n`;
  const response = `${FENCE}json docs-replay:a status=200\n{}\n${FENCE}\n`;
  assert.throws(() => extractExamples(request), /orphan/);
  assert.throws(() => extractExamples(response), /without a request/);
  assert.throws(
    () => extractExamples(request + `${FENCE}json docs-replay:other status=200\n{}\n${FENCE}\n`),
    /orphan/,
  );
});

test('extractExamples rejects a duplicate id', () => {
  assert.throws(
    () =>
      extractExamples(
        guideOf(
          pair({ id: 'dup', request: 'GET /v1/apps/{app_id}/x' }),
          pair({ id: 'dup', request: 'GET /v1/apps/{app_id}/y' }),
        ),
      ),
    /duplicate example id "dup"/,
  );
});

test('extractExamples rejects an unbound path param', () => {
  assert.throws(
    () => extractExamples(guideOf(pair({ id: 'a', request: 'GET /v1/apps/{app_id}/i/{item}' }))),
    /\{item\}/,
  );
});

test('extractExamples: a param captured by a later example fails, an earlier one is accepted', () => {
  const capturing = pair({
    id: 'make',
    request: 'POST /v1/apps/{app_id}/x',
    response: '{"id": "<capture:item>"}',
  });
  const using = pair({ id: 'use', request: 'GET /v1/apps/{app_id}/i/{item}' });
  assert.throws(() => extractExamples(guideOf(using, capturing)), /\{item\}/);
  assert.equal(extractExamples(guideOf(capturing, using)).length, 2);
});

test('extractExamples: an info-string pair wins over a captured value of the same name', () => {
  const capturing = pair({
    id: 'make',
    request: 'POST /v1/apps/{app_id}/x',
    response: '{"id": "<capture:item>"}',
  });
  const using = pair({ id: 'use', info: 'item=pinned', request: 'GET /v1/apps/{app_id}/i/{item}' });
  const [, example] = extractExamples(guideOf(capturing, using));
  const resolved = substitute(example, {
    appId: 'docsrp_a',
    now: NOW_MS,
    captures: { item: 'cap' },
  });
  assert.equal(resolved.path, '/v1/apps/docsrp_a/i/pinned');
});

test('extractExamples rejects a non-JSON request body and a non-JSON expected body', () => {
  assert.throws(
    () => extractExamples(guideOf(pair({ id: 'a', request: 'POST /v1/apps/{app_id}/x\n\n{nope' }))),
    /request body is not valid JSON/,
  );
  assert.throws(
    () =>
      extractExamples(
        guideOf(pair({ id: 'a', request: 'GET /v1/apps/{app_id}/x', response: '{nope' })),
      ),
    /expected body is not valid JSON/,
  );
});

test('extractExamples sends a query string unchanged and does not scan it for params', () => {
  const [example] = extractExamples(
    guideOf(pair({ id: 'a', request: 'GET /v1/apps/{app_id}/x?limit=1&q={nope}' })),
  );
  assert.equal(example.path, '/v1/apps/{app_id}/x?limit=1&q={nope}');
  const resolved = substitute(example, { appId: 'docsrp_a', now: NOW_MS, captures: {} });
  assert.equal(resolved.path, '/v1/apps/docsrp_a/x?limit=1&q={nope}');
});

// ------------------------------------------------------------------ matcher

test('matchShape accepts and rejects each shape token', () => {
  const cases = [
    ['<string>', 'x', 5],
    ['<int>', 3, 'x'],
    ['<int>', 3, 3.5],
    ['<bool>', false, 'false'],
    ['<timestamp>', '2030-01-01T00:00:00Z', 'yesterday'],
    ['<hex32>', 'a'.repeat(32), 'a'.repeat(31)],
    ['<cursor>', 'abc', ''],
    ['<any>', { z: 1 }, undefined],
    ['<capture:x>', 'abc', ''],
    ['<capture:x>', 4, { a: 1 }],
  ];
  for (const [token, accepted, rejected] of cases) {
    assert.equal(matchShape({ v: token }, { v: accepted }).ok, true, `${token} accepts`);
    if (token !== '<any>') {
      assert.equal(matchShape({ v: token }, { v: rejected }).ok, false, `${token} rejects`);
    }
  }
});

test('matchShape: a token without |null rejects null, |null accepts it', () => {
  for (const token of ['<string>', '<int>', '<bool>', '<timestamp>', '<hex32>', '<cursor>']) {
    assert.equal(matchShape({ v: token }, { v: null }).ok, false, `${token} rejects null`);
    assert.equal(matchShape({ v: `${token}|null` }, { v: null }).ok, true, `${token}|null`);
  }
  assert.equal(matchShape({ v: '<capture:x>' }, { v: null }).ok, false);
  assert.equal(matchShape({ v: '<capture:x>|null' }, { v: null }).ok, true);
  assert.equal(matchShape({ v: '<int>|null' }, { v: 'x' }).ok, false);
});

test('matchShape: <capture:name> stores the typed actual value', () => {
  const captures = {};
  const verdict = matchShape(
    { id: '<capture:item_id>', n: '<capture:name>' },
    { id: 12, n: 'a' },
    captures,
  );
  assert.equal(verdict.ok, true);
  assert.deepEqual(captures, { item_id: 12, name: 'a' });
});

test('matchShape: an error value ending in an ellipsis matches by prefix', () => {
  assert.equal(matchShape({ error: 'name: bad…' }, { error: 'name: bad value, got 3' }).ok, true);
  assert.equal(matchShape({ error: 'name: bad…' }, { error: 'other: bad' }).ok, false);
  assert.equal(matchShape({ error: 'name: bad' }, { error: 'name: bad value' }).ok, false);
});

test('matchShape fails on an extra key, a missing key, a changed scalar and an array length change', () => {
  assert.equal(matchShape({ a: 1 }, { a: 1, b: 2 }).ok, false);
  assert.equal(matchShape({ a: 1, b: 2 }, { a: 1 }).ok, false);
  assert.equal(matchShape({ a: 1 }, { a: 2 }).ok, false);
  assert.equal(matchShape({ a: [1, 2] }, { a: [1] }).ok, false);
  assert.equal(matchShape({ a: [1, 2] }, { a: [1, 3] }).ok, false);
  assert.equal(matchShape({ a: 1 }, [1]).ok, false);
});

test('matchShape reports the nested JSON path with expected and actual', () => {
  const verdict = matchShape(
    { a: { list: [{ k: 'x' }, { k: 'y' }] } },
    { a: { list: [{ k: 'x' }, { k: 'z' }] } },
  );
  assert.deepEqual(verdict, { ok: false, path: '$.a.list[1].k', expected: 'y', actual: 'z' });
  const extra = matchShape({ a: 1 }, { a: 1, b: 2 });
  assert.equal(extra.path, '$.b');
});

// ------------------------------------------------------------- substitution

test('substitute: {{in:Nh}} becomes RFC3339 UTC N hours ahead; embedded or non-integer fails', () => {
  const request = (value) => ({ path: '/x', params: {}, body: { at: value } });
  const resolved = substitute(request('{{in:3h}}'), { appId: 'a', now: NOW_MS, captures: {} });
  assert.equal(resolved.body.at, '2030-01-01T15:00:00Z');
  assert.throws(
    () => substitute(request('at {{in:3h}}'), { appId: 'a', now: NOW_MS, captures: {} }),
    /must be the whole string value/,
  );
  assert.throws(
    () => substitute(request('{{in:1.5h}}'), { appId: 'a', now: NOW_MS, captures: {} }),
    /must be the whole string value/,
  );
  assert.throws(
    () => substitute(request('{{in:0h}}'), { appId: 'a', now: NOW_MS, captures: {} }),
    /N must be a positive integer/,
  );
});

test('substitute: typed captures keep their type; embedded or uncaptured tokens fail', () => {
  const request = (value) => ({ path: '/v1/x/{id}', params: {}, body: { v: value } });
  const captures = { n: 7, s: 'seven', id: 'abc' };
  assert.equal(substitute(request('{{capture:n}}'), { appId: 'a', now: 0, captures }).body.v, 7);
  assert.equal(
    substitute(request('{{capture:s}}'), { appId: 'a', now: 0, captures }).body.v,
    'seven',
  );
  assert.equal(substitute(request('x'), { appId: 'a', now: 0, captures }).path, '/v1/x/abc');
  assert.throws(
    () => substitute(request('id-{{capture:n}}'), { appId: 'a', now: 0, captures }),
    /must be the whole string value/,
  );
  assert.throws(
    () => substitute(request('{{capture:nope}}'), { appId: 'a', now: 0, captures }),
    /capture "nope" is not captured/,
  );
});

test('substitute: a path {constructor} is reported unbound, not read off the prototype', () => {
  const request = { path: '/v1/x/{constructor}', params: {}, body: null };
  assert.throws(
    () => substitute(request, { appId: 'a', now: 0, captures: {} }),
    /capture "constructor" is not captured/,
  );
  assert.throws(
    () =>
      extractExamples(guideOf(pair({ id: 'a', request: 'GET /v1/apps/{app_id}/{constructor}' }))),
    /\{constructor\} is bound by neither/,
  );
});

test('substituteExpected replaces {app_id} and typed captures, and rejects bad tokens', () => {
  const expected = { name: '{app_id}_hook', id: '{{capture:n}}' };
  assert.deepEqual(substituteExpected(expected, { appId: 'docsrp_a', captures: { n: 7 } }), {
    name: 'docsrp_a_hook',
    id: 7,
  });
  assert.throws(
    () => substituteExpected({ id: 'x{{capture:n}}' }, { appId: 'a', captures: { n: 1 } }),
    /must be the whole string value/,
  );
  assert.throws(
    () => substituteExpected({ id: '{{capture:n}}' }, { appId: 'a', captures: {} }),
    /capture "n" is not captured/,
  );
});

// ---------------------------------------------------------------- runReplay

const SIMPLE = guideOf(
  pair({ id: 'one', request: 'GET /v1/apps/{app_id}/x', response: '{"ok": true}' }),
);

test('runReplay passes, sends the app key, and deprovisions the run app', async () => {
  const { code, calls, lines } = await replay(SIMPLE, () => ({ status: 200, body: { ok: true } }));
  assert.equal(code, 0);
  const first = calls.find((call) => call.pathname.startsWith('/v1/apps/'));
  assert.equal(first.headers.Authorization, 'Bearer dak_testkey');
  const appId = first.pathname.split('/')[3];
  assert.match(appId, /^docsrp_[a-z0-9]{8}$/);
  const deprovision = calls.find(isDeprovision);
  assert.equal(deprovision.method, 'POST');
  assert.equal(deprovision.pathname, `/v1/admin/apps/${appId}/deprovision`);
  assert.deepEqual(deprovision.body, { app_id: appId });
  assert.ok(lines.includes(`docs-replay: app ${appId}`));
  assert.equal(lines.at(-1), 'docs-replay: 1 examples passed');
  assert.ok(!lines.some((line) => line.includes('FAILED')));
});

test('runReplay sends no Authorization for auth=none and admin paths', async () => {
  const markdown = guideOf(
    pair({
      id: 'a',
      info: 'auth=none',
      request: 'GET /v1/apps/{app_id}/x',
      status: 401,
      response: '{"error": "<string>"}',
    }),
    pair({ id: 'b', request: 'GET /v1/admin/y', response: '{}' }),
  );
  const { code, calls } = await replay(markdown, (call) =>
    call.pathname.startsWith('/v1/apps/')
      ? { status: 401, body: { error: 'nope' } }
      : { status: 200 },
  );
  assert.equal(code, 0);
  for (const call of calls.filter(
    (entry) => entry.pathname.startsWith('/v1/') && !isDeprovision(entry),
  )) {
    assert.equal(call.headers.Authorization, undefined);
  }
});

test('runReplay: capture flows into a later path and a typed body', async () => {
  const markdown = guideOf(
    pair({
      id: 'make',
      request: 'POST /v1/apps/{app_id}/x',
      status: 201,
      response: '{"id": "<capture:item_id>", "slug": "<capture:slug>"}',
    }),
    pair({
      id: 'use',
      request: 'POST /v1/apps/{app_id}/y/{slug}\n\n{"item": "{{capture:item_id}}"}',
      response: '{"item": "{{capture:item_id}}"}',
    }),
  );
  const { code, calls } = await replay(markdown, (call) =>
    call.pathname.endsWith('/x')
      ? { status: 201, body: { id: 42, slug: 'abc' } }
      : { status: 200, body: { item: call.body.item } },
  );
  assert.equal(code, 0);
  const second = calls.find((call) => call.pathname.endsWith('/y/abc'));
  assert.ok(second, 'path bound from the captured string');
  assert.strictEqual(second.body.item, 42);
});

test('runReplay: {app_id} and typed captures are substituted in the expected body', async () => {
  const markdown = guideOf(
    pair({ id: 'make', request: 'POST /v1/apps/{app_id}/x', response: '{"id": "<capture:n>"}' }),
    pair({
      id: 'echo',
      request: 'GET /v1/apps/{app_id}/y',
      response: '{"owner": "{app_id}", "id": "{{capture:n}}"}',
    }),
  );
  const good = await replay(markdown, (call) => {
    if (call.pathname.endsWith('/x')) {
      return { status: 200, body: { id: 5 } };
    }
    return { status: 200, body: { owner: call.pathname.split('/')[3], id: 5 } };
  });
  assert.equal(good.code, 0);
  const wrongApp = await replay(markdown, (call) =>
    call.pathname.endsWith('/x')
      ? { status: 200, body: { id: 5 } }
      : { status: 200, body: { owner: 'other', id: 5 } },
  );
  assert.equal(wrongApp.code, 1);
  const wrongId = await replay(markdown, (call) =>
    call.pathname.endsWith('/x')
      ? { status: 200, body: { id: 5 } }
      : { status: 200, body: { owner: call.pathname.split('/')[3], id: 6 } },
  );
  assert.equal(wrongId.code, 1);
  const embedded = guideOf(
    pair({ id: 'make', request: 'POST /v1/apps/{app_id}/x', response: '{"id": "<capture:n>"}' }),
    pair({
      id: 'echo',
      request: 'GET /v1/apps/{app_id}/y',
      response: '{"owner": "a-{{capture:n}}"}',
    }),
  );
  const bad = await replay(embedded, (call) =>
    call.pathname.endsWith('/x')
      ? { status: 200, body: { id: 5 } }
      : { status: 200, body: { owner: 'a-5' } },
  );
  assert.equal(bad.code, 1);
  assert.ok(bad.lines.some((line) => line.includes('must be the whole string value')));
  const uncaptured = guideOf(
    pair({
      id: 'echo',
      request: 'GET /v1/apps/{app_id}/y',
      response: '{"owner": "{{capture:nope}}"}',
    }),
  );
  const missing = await replay(uncaptured, () => ({ status: 200, body: { owner: 'x' } }));
  assert.equal(missing.code, 1);
  assert.ok(missing.lines.some((line) => line.includes('capture "nope" is not captured')));
});

test('runReplay: a {{in:2h}} request body value is sent as RFC3339 two hours after now', async () => {
  const markdown = guideOf(
    pair({
      id: 'stage',
      request: 'POST /v1/apps/{app_id}/x\n\n{"at": "{{in:2h}}"}',
      response: '{"ok": true}',
    }),
  );
  const { code, calls } = await replay(markdown, () => ({ status: 200, body: { ok: true } }));
  assert.equal(code, 0);
  const sent = calls.find((call) => call.pathname.endsWith('/x'));
  assert.equal(sent.body.at, '2030-01-01T14:00:00Z');
});

test('runReplay: trailing slashes on deliveryUrl are stripped', async () => {
  const { code, calls } = await replay(SIMPLE, () => ({ status: 200, body: { ok: true } }), {
    deliveryUrl: `${BASE_URL}//`,
  });
  assert.equal(code, 0);
  assert.ok(calls.every((call) => call.pathname.startsWith('/')));
  assert.ok(calls.some((call) => call.pathname === '/readyz'));
});

test('runReplay: a leaked dak_ key is not printed in a status or mismatch failure', async () => {
  const leak = 'dak_SECRETvalue123';
  const status = await replay(SIMPLE, () => ({
    status: 500,
    body: { error: `bad key ${leak}`, api_key: 'plainsecret' },
  }));
  assert.equal(status.code, 1);
  const statusOut = status.lines.join('\n');
  assert.ok(statusOut.includes('expected HTTP 200, got HTTP 500'));
  assert.ok(!statusOut.includes('SECRETvalue123'));
  assert.ok(!statusOut.includes('plainsecret'));
  const mismatch = await replay(SIMPLE, () => ({
    status: 200,
    body: { ok: leak },
  }));
  assert.equal(mismatch.code, 1);
  const mismatchOut = mismatch.lines.join('\n');
  assert.ok(mismatchOut.includes('one: mismatch at $.ok'));
  assert.ok(!mismatchOut.includes('SECRETvalue123'));
  const nonJson = await replay(SIMPLE, () => ({
    status: 200,
    body: `<html>Authorization: Bearer abc.def-123 ${leak}</html>`,
  }));
  const nonJsonOut = nonJson.lines.join('\n');
  assert.ok(!nonJsonOut.includes('abc.def-123'));
  assert.ok(!nonJsonOut.includes('SECRETvalue123'));
  const keyed = await replay(SIMPLE, () => ({
    status: 200,
    body: { ok: true, token: 'hunter2' },
  }));
  assert.equal(keyed.code, 1);
  assert.ok(!keyed.lines.join('\n').includes('hunter2'));
});

// ------------------------------------------------------ extraction strictness

test('extractExamples rejects an unterminated fence', () => {
  assert.throws(
    () => extractExamples(`${FENCE}http docs-replay:a\nGET /v1/apps/{app_id}/x\n`),
    /unterminated code fence opened at line 1/,
  );
});

test('extractExamples requires a 3-digit status', () => {
  for (const status of ['20', '2000', 'abc', '200x']) {
    assert.throws(
      () => extractExamples(guideOf(pair({ id: 'a', request: 'GET /v1/apps/{app_id}/x', status }))),
      /status=<3-digit code>/,
      status,
    );
  }
});

test('extractExamples gives an explicit error for a marker fence with another language', () => {
  const markdown = `${FENCE}yaml docs-replay:a\nfoo: 1\n${FENCE}\n`;
  assert.throws(() => extractExamples(markdown), /language must be "http" or "json", got "yaml"/);
});

test('extractExamples rejects an info-string key that names no path param', () => {
  assert.throws(
    () =>
      extractExamples(
        guideOf(
          pair({ id: 'a', info: 'item=7 itme=8', request: 'GET /v1/apps/{app_id}/i/{item}' }),
        ),
      ),
    /info-string key "itme" does not name/,
  );
  assert.throws(
    () =>
      extractExamples(
        guideOf(pair({ id: 'a', info: 'item=7', request: 'GET /v1/apps/{app_id}/x?item={item}' })),
      ),
    /info-string key "item" does not name/,
  );
});

test('extractExamples rejects a reserved info-string key and capture name', () => {
  assert.throws(
    () =>
      extractExamples(
        guideOf(pair({ id: 'a', info: '__proto__=7', request: 'GET /v1/apps/{app_id}/x' })),
      ),
    /reserved name/,
  );
  assert.throws(
    () =>
      extractExamples(
        guideOf(
          pair({
            id: 'a',
            request: 'GET /v1/apps/{app_id}/x',
            response: '{"id": "<capture:__proto__>"}',
          }),
        ),
      ),
    /reserved name/,
  );
});

test('extractExamples rejects an empty expected body', () => {
  assert.throws(
    () =>
      extractExamples(guideOf(pair({ id: 'a', request: 'GET /v1/apps/{app_id}/x', response: '' }))),
    /expected body is empty \(write \{\} for an empty object\)/,
  );
});

test('runReplay: a mismatch stops the run, names id and path, still deprovisions, verdict last', async () => {
  const markdown = guideOf(
    pair({ id: 'good', request: 'GET /v1/apps/{app_id}/a', response: '{"ok": true}' }),
    pair({ id: 'bad', request: 'GET /v1/apps/{app_id}/b', response: '{"ok": true}' }),
    pair({ id: 'never', request: 'GET /v1/apps/{app_id}/c', response: '{"ok": true}' }),
  );
  const { code, calls, lines } = await replay(markdown, (call) =>
    call.pathname.endsWith('/b')
      ? { status: 200, body: { ok: false } }
      : { status: 200, body: { ok: true } },
  );
  assert.equal(code, 1);
  assert.ok(
    lines.some((line) => line.includes('bad: mismatch at $.ok') && line.includes('HTTP 200')),
  );
  assert.ok(!calls.some((call) => call.pathname.endsWith('/c')));
  assert.ok(calls.some(isDeprovision));
  assert.equal(lines.at(-1), 'docs-replay: FAILED (1 example(s), deprovision ok)');
});

test('runReplay: a wrong status names the id and status', async () => {
  const { code, lines } = await replay(SIMPLE, () => ({ status: 404, body: { error: 'gone' } }));
  assert.equal(code, 1);
  assert.ok(lines.some((line) => line.includes('one: expected HTTP 200, got HTTP 404')));
  assert.equal(lines.at(-1), 'docs-replay: FAILED (0 example(s), deprovision ok)');
});

test('runReplay: a non-JSON body gives a readable mismatch with id, status and excerpt', async () => {
  const { code, lines } = await replay(SIMPLE, () => ({
    status: 200,
    body: '<html>bad gateway</html>',
  }));
  assert.equal(code, 1);
  assert.ok(
    lines.some(
      (line) =>
        line.includes('one:') && line.includes('HTTP 200') && line.includes('<html>bad gateway'),
    ),
  );
  assert.equal(lines.at(-1), 'docs-replay: FAILED (0 example(s), deprovision ok)');
});

test('runReplay: deprovision runs when a request throws', async () => {
  const { code, calls, lines } = await replay(SIMPLE, () => {
    throw new Error('socket hang up');
  });
  assert.equal(code, 1);
  assert.ok(lines.some((line) => line.includes('socket hang up')));
  assert.ok(calls.some(isDeprovision));
  assert.equal(lines.at(-1), 'docs-replay: FAILED (0 example(s), deprovision ok)');
});

test('runReplay: zero examples, an orphan, a duplicate id and an unbound param fail before any request', async () => {
  const orphan = `${FENCE}http docs-replay:a\nGET /v1/apps/{app_id}/x\n${FENCE}\n`;
  const guides = [
    '# no examples here\n',
    orphan,
    guideOf(
      pair({ id: 'd', request: 'GET /v1/apps/{app_id}/x' }),
      pair({ id: 'd', request: 'GET /v1/apps/{app_id}/y' }),
    ),
    guideOf(pair({ id: 'u', request: 'GET /v1/apps/{app_id}/{item}' })),
  ];
  for (const markdown of guides) {
    const { code, calls, mintCalls, lines } = await replay(markdown, () => ({ status: 200 }));
    assert.equal(code, 1);
    assert.equal(calls.length, 0);
    assert.equal(mintCalls.calls, 0);
    assert.equal(lines.at(-1), 'docs-replay: FAILED (0 example(s), deprovision ok)');
  }
});

test('runReplay: a mint failure names the step and sends no request', async () => {
  const { fetchImpl, calls } = makeFetch(() => ({ status: 200 }));
  const lines = [];
  const code = await runReplay({
    deliveryUrl: BASE_URL,
    guidePath: writeGuide(SIMPLE),
    fetchImpl,
    mint: async () => {
      throw new Error('exchange: 403 denied');
    },
    log: (line) => lines.push(line),
  });
  assert.equal(code, 1);
  assert.equal(calls.length, 0);
  assert.ok(
    lines.some(
      (line) => line.includes('mint app key failed') && line.includes('exchange: 403 denied'),
    ),
  );
  assert.equal(lines.at(-1), 'docs-replay: FAILED (0 example(s), deprovision ok)');
});

test('runReplay: a deprovision failure after success exits non-zero and names app id, status, error', async () => {
  const { fetchImpl } = makeFetch((call) => {
    if (call.pathname === '/readyz') {
      return { status: 200 };
    }
    if (isDeprovision(call)) {
      return { status: 500, body: { error: 'db down' } };
    }
    return { status: 200, body: { ok: true } };
  });
  const lines = [];
  const code = await runReplay({
    deliveryUrl: BASE_URL,
    guidePath: writeGuide(SIMPLE),
    fetchImpl,
    mint: makeMint().mint,
    log: (line) => lines.push(line),
  });
  assert.equal(code, 1);
  const startLine = lines.find((line) => line.startsWith('docs-replay: app '));
  const appId = startLine.slice('docs-replay: app '.length);
  assert.ok(
    lines.some(
      (line) =>
        line.includes(appId) &&
        line.includes('500') &&
        line.includes('db down') &&
        line.includes('deprovision failed'),
    ),
  );
  assert.equal(lines.at(-1), 'docs-replay: FAILED (1 example(s), deprovision failed)');
});

test('runReplay: a thrown deprovision after a mismatch is reported after the mismatch', async () => {
  const { fetchImpl } = makeFetch((call) => {
    if (call.pathname === '/readyz') {
      return { status: 200 };
    }
    if (isDeprovision(call)) {
      throw new Error('deprovision socket closed');
    }
    return { status: 200, body: { ok: false } };
  });
  const lines = [];
  const code = await runReplay({
    deliveryUrl: BASE_URL,
    guidePath: writeGuide(SIMPLE),
    fetchImpl,
    mint: makeMint().mint,
    log: (line) => lines.push(line),
  });
  assert.equal(code, 1);
  const mismatchAt = lines.findIndex((line) => line.includes('one: mismatch'));
  const deprovisionAt = lines.findIndex(
    (line) => line.includes('deprovision failed') && line.includes('deprovision socket closed'),
  );
  assert.ok(mismatchAt >= 0 && deprovisionAt > mismatchAt);
  assert.equal(lines.at(-1), 'docs-replay: FAILED (0 example(s), deprovision failed)');
});

test('runReplay: a readyz that never turns ready names the step, sends no example, still deprovisions', async () => {
  const { fetchImpl, calls } = makeFetch((call) =>
    call.pathname === '/readyz' ? { status: 503 } : { status: 200 },
  );
  const lines = [];
  const code = await runReplay({
    deliveryUrl: BASE_URL,
    guidePath: writeGuide(SIMPLE),
    fetchImpl,
    mint: makeMint().mint,
    log: (line) => lines.push(line),
    readyTimeoutMs: 5,
  });
  assert.equal(code, 1);
  assert.ok(lines.some((line) => line.includes('readyz')));
  assert.ok(!calls.some((call) => call.pathname.startsWith('/v1/apps/')));
  assert.ok(calls.some(isDeprovision));
  assert.equal(lines.at(-1), 'docs-replay: FAILED (0 example(s), deprovision ok)');
});

test('runReplay: the readyz timeout message names the last fetch error, redacted', async () => {
  const lines = [];
  const code = await runReplay({
    deliveryUrl: BASE_URL,
    guidePath: writeGuide(SIMPLE),
    fetchImpl: async (url) => {
      if (url.endsWith('/readyz')) {
        throw new Error('connect ECONNREFUSED 127.0.0.1:8300 Bearer dak_SECRETvalue123');
      }
      return { status: 200, text: async () => '{}' };
    },
    mint: makeMint().mint,
    log: (line) => lines.push(line),
    sleep: async () => {},
    readyTimeoutMs: 5,
  });
  assert.equal(code, 1);
  const out = lines.join('\n');
  assert.ok(out.includes('(last: connect ECONNREFUSED'));
  assert.ok(!out.includes('SECRETvalue123'));
});

test('runReplay: the readyz timeout message names the last non-OK status', async () => {
  const { fetchImpl } = makeFetch(() => ({ status: 503 }));
  const lines = [];
  await runReplay({
    deliveryUrl: BASE_URL,
    guidePath: writeGuide(SIMPLE),
    fetchImpl,
    mint: makeMint().mint,
    log: (line) => lines.push(line),
    sleep: async () => {},
    readyTimeoutMs: 5,
  });
  assert.ok(lines.some((line) => line.includes('(last: HTTP 503)')));
});

test('runReplay: a JSON parse failure surfaces a reason without leaking a key', async () => {
  const parse = await replay(SIMPLE, () => ({ status: 200, body: '<html>oops</html>' }));
  assert.equal(parse.code, 1);
  assert.ok(parse.lines.some((line) => line.includes('JSON parse failed')));
  const leaky = await replay(SIMPLE, () => ({ status: 200, body: 'Bearer dak_SECRET123 oops' }));
  assert.equal(leaky.code, 1);
  assert.ok(leaky.lines.some((line) => line.includes('JSON parse failed')));
  assert.ok(!leaky.lines.join('\n').includes('SECRET123'));
});

test('runReplay: a body read failure surfaces a reason, also on a wrong status', async () => {
  for (const status of [200, 500]) {
    const lines = [];
    const code = await runReplay({
      deliveryUrl: BASE_URL,
      guidePath: writeGuide(SIMPLE),
      fetchImpl: async (url) => {
        if (url.includes('/v1/apps/docsrp_')) {
          return {
            status,
            text: async () => {
              throw new Error('stream reset');
            },
          };
        }
        return { status: 200, text: async () => '{}' };
      },
      mint: makeMint().mint,
      log: (line) => lines.push(line),
      sleep: async () => {},
    });
    assert.equal(code, 1, String(status));
    assert.ok(
      lines.some((line) => line.includes('body read failed: stream reset')),
      String(status),
    );
  }
});

test('runReplay: a missing NOTIFS_DELIVERY_URL exits 2 with no request and names the variable', async () => {
  const { fetchImpl, calls } = makeFetch(() => ({ status: 200 }));
  const minter = makeMint();
  const lines = [];
  const code = await runReplay({
    deliveryUrl: undefined,
    guidePath: writeGuide(SIMPLE),
    fetchImpl,
    mint: minter.mint,
    log: (line) => lines.push(line),
  });
  assert.equal(code, 2);
  assert.equal(calls.length, 0);
  assert.equal(minter.state.calls, 0);
  assert.ok(lines.join('\n').includes('NOTIFS_DELIVERY_URL'));
  assert.ok(lines.join('\n').includes('make docs-replay'));
  assert.ok(!lines.some((line) => line.includes('FAILED')));
});

test('runReplay: a throw outside the per-request try reports unexpected: and still deprovisions', async () => {
  const { fetchImpl, calls } = makeFetch((call) =>
    call.pathname === '/readyz' ? { status: 503 } : { status: 200, body: { ok: true } },
  );
  const lines = [];
  const code = await runReplay({
    deliveryUrl: BASE_URL,
    guidePath: writeGuide(SIMPLE),
    fetchImpl,
    mint: makeMint().mint,
    log: (line) => lines.push(line),
    sleep: async () => {
      throw new Error('sleep exploded');
    },
    readyTimeoutMs: 60000,
  });
  assert.equal(code, 1);
  assert.ok(lines.some((line) => line === 'docs-replay: unexpected: sleep exploded'));
  assert.ok(calls.some(isDeprovision));
  assert.equal(lines.at(-1), 'docs-replay: FAILED (0 example(s), deprovision ok)');
});

test('docs-replay.mjs run directly with no NOTIFS_DELIVERY_URL exits 2 with a short message', () => {
  const env = { ...process.env };
  delete env.NOTIFS_DELIVERY_URL;
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const result = spawnSync(process.execPath, ['scripts/docs-replay.mjs'], {
    cwd: repoRoot,
    env,
    encoding: 'utf8',
    timeout: 20000,
    maxBuffer: 64 * 1024,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 2);
  const output = `${result.stdout}${result.stderr}`;
  assert.ok(output.includes('NOTIFS_DELIVERY_URL is not set'));
  assert.ok(output.length < 500);
});

async function runWithUrl(deliveryUrl) {
  const urls = [];
  const lines = [];
  const minter = makeMint();
  const code = await runReplay({
    deliveryUrl,
    guidePath: writeGuide(SIMPLE),
    fetchImpl: async (url) => {
      urls.push(url);
      return { status: 503, text: async () => '{}' };
    },
    mint: minter.mint,
    log: (line) => lines.push(line),
    sleep: async () => {},
    readyTimeoutMs: 5,
  });
  return { code, urls, lines, mintCalls: minter.state.calls };
}

test('runReplay: a non-loopback or unparseable delivery URL exits 2 with no fetch and no mint', async () => {
  const remote = [
    'https://delivery.example.com',
    'http://10.0.0.5:8300',
    'not a url',
    'http://127.0.0.1.evil.test',
  ];
  for (const url of remote) {
    const { code, urls, lines, mintCalls } = await runWithUrl(url);
    assert.equal(code, 2, url);
    assert.equal(urls.length, 0, url);
    assert.equal(mintCalls, 0, url);
    assert.ok(
      lines.some((line) => line.includes('refusing non-loopback target')),
      url,
    );
    assert.ok(!lines.some((line) => line.includes('FAILED')), url);
  }
});

test('runReplay: 127.0.0.1, localhost and ::1 delivery URLs pass the loopback guard', async () => {
  for (const url of ['http://127.0.0.1:8300', 'http://localhost:8300/', 'http://[::1]:8300']) {
    const { code, urls, lines } = await runWithUrl(url);
    assert.notEqual(code, 2, url);
    assert.ok(urls.length > 0, url);
    assert.ok(!lines.some((line) => line.includes('refusing non-loopback target')), url);
  }
});
