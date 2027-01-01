// Live integration test for scripts/onboard.mjs against a real local delivery-api stack
// (`make local-up`). Skipped unless ONBOARD_INTEGRATION_URL is set, so `node --test
// "scripts/*.test.mjs"` (`make scripts-test`) stays green with no stack running;
// `make onboard-integration-test` sets ONBOARD_INTEGRATION_URL (+ ONBOARD_INTEGRATION_PROVISIONING_URL)
// and runs this file alone.
//
// Drives `main()` exactly like the CLI does: real fetch (no faked deps), a real manifest file on
// disk. ONBOARD_INTEGRATION_URL is expected to be a loopback origin (e.g. http://127.0.0.1:8300),
// so no ONBOARD_ACCESS_ID/SECRET or ONBOARD_APP_ACCESS_ID/SECRET is needed — see
// onboard-client.mjs's resolveTarget fail-closed rules.
//
// ntfy/server.yml runs `auth-default-access: deny-all`, so a real delivery to the owned ntfy
// destination needs a real write grant on its topic, not just a reachable server. The door never
// returns a plaintext publisher token, so this test keeps ONE direct call: POST /v1/provision-app on
// provisioning-api, which grants the app's publisher identity write-only access to "<app_id>-*"
// (provisioning-api/internal/ntfycli `PublisherTopicPattern`). The manifest's owned destination
// topic is "<app_id>-push" and its `secrets.access_token` resolves to that minted token. That call
// carries the internal credential (X-Notifs-Internal-Credential, from NOTIFS_INTERNAL_CREDENTIAL);
// the suite fails before sending any request when the variable is empty. Cleanup goes through the
// door: the operator teardown POST /v1/admin/apps/<app_id>/deprovision removes the publisher
// identity, any sealed publisher and the binding, so no provisioning-api call remains in teardown.
//
// `verify` sends and pings through the app-facing endpoints, which require the app's delivery key
// (ONBOARD_APP_KEY). This test gets one through scripts/dev-app-key.mjs, the way the stack's dev
// mode allows and production never does for an operator-run verify: it signs a GitHub-shaped OIDC
// token with the throwaway key `make local-up` generated in .local/dev-oidc/, exchanges it, approves
// the request through the operator API, and exchanges again for the key.
//
// Two flows are covered: the operator mode (`main(['plan', <manifest>])`, `/v1/admin`) and the app
// repo mode (`--manifest <path> --target app`, `/v1/apps/{app_id}` with that key), plus the
// negative case that one app's key cannot apply another app's manifest.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';

import { deliveryRequest, mintAppKey, unbindApp } from './dev-app-key.mjs';
import { requireInternalCredential } from './internal-credential-guard.mjs';
import { main } from './onboard.mjs';
import {
  MAX_CATALOG_BODY_BYTES,
  canonicalizeCatalog,
  validateCatalog,
} from './onboard-reminders.mjs';

const INTEGRATION_URL = process.env.ONBOARD_INTEGRATION_URL;
const PROVISIONING_URL = process.env.ONBOARD_INTEGRATION_PROVISIONING_URL;
const INTERNAL_CREDENTIAL = process.env.NOTIFS_INTERNAL_CREDENTIAL;
const INTERNAL_CREDENTIAL_HEADER = 'X-Notifs-Internal-Credential';
const PROVISIONING_TIMEOUT_MS = 15000;

const APP_ID = 'onboard_it';
// A second app id, deliberately not prefixed by APP_ID, whose manifest the first app's key must not
// be able to apply.
const OTHER_APP_ID = 'onboardx_it';
// An app repo keeps its manifest anywhere under any name; the --target app test uses this one.
const APP_REPO_MANIFEST_FILE = 'notifs.json';
const DESTINATION_NAME = `${APP_ID}_push`;
const DESTINATION_TOPIC = `${APP_ID}-push`; // must start with "<app_id>-" to match PublisherTopicPattern
const NTFY_TOKEN_ENV_VAR = 'ONBOARD_IT_NTFY_TOKEN';
const RUNTIME_BUSINESS_NAME = `${APP_ID}_rt_business`;
const RUNTIME_HEALTH_NAME = `${APP_ID}_rt_health`;
const DIRECT_NAME = `${APP_ID}_direct`;
const HOOK_NAME = `${APP_ID}_hook`;
const HOOK_URL_ENV_VAR = 'ONBOARD_IT_HOOK_URL';
const HOOK_URL = 'https://discord.com/api/webhooks/1/onboard-it-hook';
const CHANNEL = 'it';
const HEARTBEAT_NAME = 'nightly_backup';
// Throwaway reminders apps: neither id is prefixed by APP_ID or by each other. The parity app takes the
// fixture PUTs so the lifecycle app holds no catalog until its first apply.
const REMINDERS_APP_ID = 'remcat_it';
const PARITY_APP_ID = 'remcatp_it';
const CATALOG_CASES = new URL(
  '../delivery-api/internal/reminders/catalog_cases.json',
  import.meta.url,
);

/** One type of each kind with every defaulted key omitted. */
function remindersCatalog() {
  return {
    version: 1,
    slot_minutes: 15,
    types: [
      {
        id: 'chore_due',
        kind: 'ping',
        stages: ['due_soon', 'due'],
        templates: { title: '{label} is due', body: 'Due {due} in {group}' },
      },
      {
        id: 'chore_overdue',
        kind: 'digest',
        stages: ['overdue'],
        digest_window: 'state',
        templates: { title: '{count} overdue in {group}', body: '{list}{more}' },
      },
      {
        id: 'week_ahead',
        kind: 'lookahead',
        stages: ['due'],
        lookahead_days: 7,
        templates: { title: 'Coming up in {group}', body: '{count} due: {list}{more}' },
      },
    ],
  };
}

function manifestPathFor(dir, fileName = `${APP_ID}.json`) {
  return path.join(dir, fileName);
}

// `kind` is optional on the {env:} form; `extraDestinations` adds runtime entries.
function writeFullManifest(dir, fileName, { kind, extraDestinations = [] } = {}) {
  const manifest = {
    app_id: APP_ID,
    destinations: [
      {
        name: DESTINATION_NAME,
        type: 'ntfy',
        ...(kind ? { kind } : {}),
        config: { topic: DESTINATION_TOPIC },
        secrets: { access_token: { env: NTFY_TOKEN_ENV_VAR } },
      },
      ...extraDestinations,
    ],
    routes: [{ channel: CHANNEL, destinations: [DESTINATION_NAME] }],
    heartbeats: [
      { name: HEARTBEAT_NAME, period: '1h', grace: '1h', destinations: [DESTINATION_NAME] },
    ],
  };
  fs.writeFileSync(manifestPathFor(dir, fileName), JSON.stringify(manifest));
}

function writeEmptyManifest(dir, fileName) {
  fs.writeFileSync(manifestPathFor(dir, fileName), JSON.stringify({ app_id: APP_ID }));
}

// A manifest holding only the given destinations (no routes, no heartbeats).
function writeDestinationsManifest(dir, destinations, fileName) {
  fs.writeFileSync(
    manifestPathFor(dir, fileName),
    JSON.stringify({ app_id: APP_ID, destinations }),
  );
}

const runtimeEntry = (name, type, kind) => ({ name, type, kind, registered: 'runtime' });

function envFor(ntfyToken) {
  return { ONBOARD_URL: INTEGRATION_URL, [NTFY_TOKEN_ENV_VAR]: ntfyToken };
}

/** The operator's view of one registry resource (`destinations`, `routes`, `heartbeats`), with the
 * server-side `owner_kind`/`owner_app_id` that only the server can set. */
async function adminList(resource) {
  const result = await deliveryRequest({
    deliveryUrl: INTEGRATION_URL,
    method: 'GET',
    pathname: `/v1/admin/${resource}`,
  });
  assert.equal(result.status, 200, `list ${resource}: ${JSON.stringify(result.payload)}`);
  return result.payload[resource === 'heartbeats' ? 'checks' : resource];
}

/** A direct call to the app-scoped API with the app's own delivery key (what an app does at
 * runtime, outside any manifest). */
async function appRequest({ key, method, pathname, body }) {
  const response = await fetch(`${INTEGRATION_URL}${pathname}`, {
    method,
    headers: {
      Authorization: `Bearer ${key}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(PROVISIONING_TIMEOUT_MS),
  });
  return { status: response.status, payload: await response.json().catch(() => null) };
}

/** Mints (or reuses) the app's ntfy publisher identity via provisioning-api, returning the
 * write-only token the manifest's destination resolves as its `access_token` secret. This is the
 * suite's one direct provisioning-api call, so it carries the internal credential. */
async function provisionPublisherToken() {
  const response = await fetch(`${PROVISIONING_URL}/v1/provision-app`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      [INTERNAL_CREDENTIAL_HEADER]: INTERNAL_CREDENTIAL,
    },
    body: JSON.stringify({ app_id: APP_ID }),
    signal: AbortSignal.timeout(PROVISIONING_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`provision-app failed: ${response.status} ${await response.text()}`);
  }
  const body = await response.json();
  return body.token;
}

/** The door's operator teardown: removes the app's ntfy publisher user, any sealed publisher and
 * its binding. Returns the raw result; callers decide how strictly to read it. */
function operatorDeprovision(appId = APP_ID) {
  return deliveryRequest({
    deliveryUrl: INTEGRATION_URL,
    method: 'POST',
    pathname: `/v1/admin/apps/${appId}/deprovision`,
    body: { app_id: appId },
  });
}

/** Clears leftovers of an interrupted run. Outcomes are logged, never thrown: the real checks
 * follow and fail on their own. */
async function preClean(appId = APP_ID) {
  try {
    const result = await operatorDeprovision(appId);
    console.log(`pre-clean: operator deprovision answered ${result.status}`);
  } catch (error) {
    console.log(`pre-clean: operator deprovision failed: ${error.message}`);
  }
  try {
    const result = await unbindApp({ deliveryUrl: INTEGRATION_URL, appId });
    console.log(`pre-clean: unbind deleted=${result.deleted}`);
  } catch (error) {
    console.log(`pre-clean: unbind failed: ${error.message}`);
  }
}

/** The skip reason for the flag-on case, or false when it must run. Only `0` (the explicit flag-off
 * pass) skips; unset, empty and `1` run (holding is the default); anything else is not skipped, so
 * requireHoldStack fails it loudly. */
function holdSkipReason(flag) {
  if (flag === '0') {
    return 'NOTIFS_DELIVERY_HOLD_UNROUTED=0: the stack does not hold on purpose (make delivery-integration-test-hold-off)';
  }
  return false;
}

/** Behavioural probe that the stack holds unrouted app messages: submits one to a channel with no
 * route and requires 202 (a flag-off stack answers 422). The probe's message is cancelled
 * afterwards. Fails, never skips, on a mismatch. */
async function requireHoldStack(key) {
  const flag = process.env.NOTIFS_DELIVERY_HOLD_UNROUTED;
  assert.ok(
    flag === undefined || flag === '' || flag === '1',
    `NOTIFS_DELIVERY_HOLD_UNROUTED=${flag}: only 0, 1 or unset is valid`,
  );
  const authorization = { Authorization: `Bearer ${key}` };
  const response = await fetch(`${INTEGRATION_URL}/v1/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authorization },
    body: JSON.stringify({
      app_id: APP_ID,
      channel: 'it_hold_probe',
      idempotency_key: `hold-probe-${Date.now()}`,
      payload: { probe: true },
    }),
    signal: AbortSignal.timeout(PROVISIONING_TIMEOUT_MS),
  });
  const text = await response.text();
  assert.equal(
    response.status,
    202,
    `NOTIFS_DELIVERY_HOLD_UNROUTED=${flag ?? '(unset)'} but an unrouted submit answered ${response.status} (${text}): the stack does not hold; recreate it on the default (make local-down, make local-up)`,
  );
  const probeMessage = JSON.parse(text)?.message;
  const messageId = probeMessage?.message_id;
  assert.ok(messageId, `hold probe: no message_id in ${text}`);
  // Cancel first so a failed status assertion below cannot leak the held message.
  const cancelled = await fetch(`${INTEGRATION_URL}/v1/messages/${messageId}?app_id=${APP_ID}`, {
    method: 'DELETE',
    headers: authorization,
    signal: AbortSignal.timeout(PROVISIONING_TIMEOUT_MS),
  });
  assert.equal(cancelled.status, 200, `hold probe cancel answered ${cancelled.status}`);
  assert.equal(probeMessage.status, 'unrouted', `hold probe status: ${text}`);
}

/** Captures console.log/console.error output around `fn`, restoring both afterward even if `fn`
 * throws, same pattern as onboard.test.mjs's captureOutput. */
async function captureOutput(fn) {
  const stdout = [];
  const stderr = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...args) => stdout.push(args.join(' '));
  console.error = (...args) => stderr.push(args.join(' '));
  try {
    await fn();
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
  return { stdout: stdout.join('\n'), stderr: stderr.join('\n') };
}

/** Runs `apply --prune` against an empty onboard_it manifest in `dir`, leaving no onboard_it*
 * destination/route/check on the server. Safe to call repeatedly: an already-clean server reports
 * `No changes.`. Swallows a thrown error so the `after` hook below still runs its own cleanup
 * even if the server is unreachable. */
async function pruneToEmpty(dir, ntfyToken) {
  writeEmptyManifest(dir);
  process.exitCode = undefined;
  try {
    await captureOutput(() =>
      main(['apply', manifestPathFor(dir), '--prune'], { env: envFor(ntfyToken) }),
    );
  } catch {
    // Best-effort cleanup; the test itself already reported the real failure.
  }
  process.exitCode = undefined;
}

describe(
  'onboard.mjs live integration (local delivery-api stack)',
  { skip: INTEGRATION_URL ? false : 'ONBOARD_INTEGRATION_URL is not set' },
  () => {
    let dir;
    let appDir;
    let ntfyToken;
    let appKey;
    // False until the credential check passed: a suite that failed it sends no request at all,
    // cleanup included.
    let credentialChecked = false;
    // Per reminders app: its minted key, and whether a catalog was accepted (set after the first
    // accepted write), so teardown only expects reminder rows where one was stored.
    const remindersKeys = {};
    const catalogStored = { [REMINDERS_APP_ID]: false, [PARITY_APP_ID]: false };

    before(async () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notifs-onboard-it-'));
      // The --target app tests keep their manifests apart from `dir`: the operator cleanup in
      // `after` runs `apply --prune` there, whose directory lint refuses any stray sibling file.
      appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'notifs-onboard-it-app-'));
      requireInternalCredential(INTERNAL_CREDENTIAL);
      credentialChecked = true;
      await preClean();
      ntfyToken = await provisionPublisherToken();
      appKey = await mintAppKey({ deliveryUrl: INTEGRATION_URL, appId: APP_ID });
      for (const appId of [REMINDERS_APP_ID, PARITY_APP_ID]) {
        await preClean(appId);
        remindersKeys[appId] = await mintAppKey({ deliveryUrl: INTEGRATION_URL, appId });
      }
      // A previous failed or killed run may have left onboard_it* objects behind (the cleanup in
      // `after` never ran); start from a clean server so they cannot turn a create into a 409.
      await pruneToEmpty(dir, ntfyToken);
    });

    after(async () => {
      // Cleans up after itself so repeated runs start clean, even when the test below failed
      // partway through, before reaching its own apply --prune step.
      // Cleanup is not best-effort: every step runs even when an earlier one failed, the temp dirs
      // are always removed, and the first failure is re-thrown at the end.
      const failures = [];
      const runStep = async (step) => {
        try {
          await step();
        } catch (error) {
          failures.push(error);
        }
      };
      try {
        if (credentialChecked) {
          if (ntfyToken) {
            await runStep(() => pruneToEmpty(dir, ntfyToken));
          }
          await runStep(async () => {
            const teardown = await operatorDeprovision();
            const shown = JSON.stringify(teardown.payload);
            assert.equal(teardown.status, 200, `teardown: ${shown}`);
            assert.equal(teardown.payload?.app_id, APP_ID, `teardown app_id: ${shown}`);
            assert.equal(teardown.payload?.removed, true, `teardown removed: ${shown}`);
            assert.equal(teardown.payload?.unbound, true, `teardown unbound: ${shown}`);
          });
          await runStep(async () => {
            const unbound = await unbindApp({ deliveryUrl: INTEGRATION_URL, appId: APP_ID });
            assert.equal(
              unbound.deleted,
              false,
              'the teardown should already have unbound the app',
            );
          });
          for (const appId of [REMINDERS_APP_ID, PARITY_APP_ID]) {
            await runStep(async () => {
              const teardown = await operatorDeprovision(appId);
              const shown = JSON.stringify(teardown.payload);
              // An app before() never minted a key for has nothing to assert on; the deprovision
              // still ran above so any leftovers are cleared.
              if (!remindersKeys[appId]) {
                return;
              }
              assert.equal(teardown.status, 200, `teardown ${appId}: ${shown}`);
              assert.equal(teardown.payload?.unbound, true, `teardown ${appId} unbound: ${shown}`);
              if (catalogStored[appId]) {
                assert.ok(
                  teardown.payload?.deleted?.reminder_rows >= 1,
                  `teardown ${appId} reminder_rows: ${shown}`,
                );
              }
            });
            await runStep(async () => {
              const unbound = await unbindApp({ deliveryUrl: INTEGRATION_URL, appId });
              assert.equal(
                unbound.deleted,
                false,
                `${appId}: teardown should already have unbound`,
              );
            });
          }
        }
      } finally {
        if (dir) {
          fs.rmSync(dir, { recursive: true, force: true });
        }
        if (appDir) {
          fs.rmSync(appDir, { recursive: true, force: true });
        }
      }
      if (failures.length > 0) {
        throw failures[0];
      }
    });

    afterEach(() => {
      process.exitCode = undefined;
    });

    it('plans, applies, re-applies with no changes, verifies and prunes', async () => {
      writeFullManifest(dir);
      const manifestPath = manifestPathFor(dir);
      const deps = { env: envFor(ntfyToken) };

      const planResult = await captureOutput(() => main(['plan', manifestPath], deps));
      assert.equal(process.exitCode, undefined, planResult.stderr);
      assert.match(planResult.stdout, /create/);

      const applyResult = await captureOutput(() => main(['apply', manifestPath], deps));
      assert.equal(process.exitCode, undefined, applyResult.stderr);

      process.exitCode = undefined;
      const reapplyResult = await captureOutput(() => main(['apply', manifestPath], deps));
      assert.equal(process.exitCode, undefined, reapplyResult.stderr);
      assert.match(reapplyResult.stdout, /No changes\./);

      process.exitCode = undefined;
      // Only verify calls the app-facing endpoints, so only it needs the app's delivery key.
      const verifyDeps = { env: { ...deps.env, ONBOARD_APP_KEY: appKey } };
      const verifyResult = await captureOutput(() => main(['verify', manifestPath], verifyDeps));
      assert.equal(process.exitCode, undefined, `${verifyResult.stdout}\n${verifyResult.stderr}`);
      assert.match(verifyResult.stdout, new RegExp(`^${CHANNEL}: pass$`, 'm'));
      assert.match(verifyResult.stdout, new RegExp(`^${HEARTBEAT_NAME}: pass$`, 'm'));

      process.exitCode = undefined;
      writeEmptyManifest(dir);
      const pruneResult = await captureOutput(() => main(['apply', manifestPath, '--prune'], deps));
      assert.equal(process.exitCode, undefined, pruneResult.stderr);

      // Confirm the server really holds no onboard_it* objects now: a plan against the same
      // empty manifest with --prune reports nothing left to delete or unmanaged.
      process.exitCode = undefined;
      const confirmResult = await captureOutput(() =>
        main(['plan', manifestPath, '--prune'], deps),
      );
      assert.equal(process.exitCode, undefined, confirmResult.stderr);
      assert.match(confirmResult.stdout, /No changes\./);
    });

    it('runs from an app repo with --target app: plan, apply, no-op re-apply, verify and prune against /v1/apps only', async () => {
      // Start from a clean slate: a leftover operator-owned onboard_it_push from an earlier failed
      // or killed run would turn the app-owned create into a spurious 409.
      await pruneToEmpty(dir, ntfyToken);
      writeFullManifest(appDir, APP_REPO_MANIFEST_FILE, {
        kind: 'business',
        extraDestinations: [
          runtimeEntry(RUNTIME_BUSINESS_NAME, 'webhook', 'business'),
          runtimeEntry(RUNTIME_HEALTH_NAME, 'discord', 'health'),
        ],
      });
      const manifestPath = manifestPathFor(appDir, APP_REPO_MANIFEST_FILE);
      const appArgs = (command, ...extra) => [
        command,
        '--manifest',
        manifestPath,
        '--target',
        'app',
        ...extra,
      ];
      const deps = { env: { ...envFor(ntfyToken), ONBOARD_APP_KEY: appKey } };

      const lintResult = await captureOutput(() =>
        main(['lint', '--manifest', manifestPath, '--target', 'app'], deps),
      );
      assert.equal(process.exitCode, undefined, lintResult.stdout);

      const planResult = await captureOutput(() => main(appArgs('plan'), deps));
      assert.equal(process.exitCode, undefined, planResult.stderr);
      assert.match(planResult.stdout, /create/);

      const applyResult = await captureOutput(() => main(appArgs('apply'), deps));
      assert.equal(process.exitCode, undefined, applyResult.stderr);

      // Everything the app's key created is app-owned, by the key's identity, not by the manifest.
      const destinations = await adminList('destinations');
      const created = destinations.find((entry) => entry.name === DESTINATION_NAME);
      assert.equal(created?.owner_kind, 'app');
      assert.equal(created?.owner_app_id, APP_ID);
      const createdRoute = (await adminList('routes')).find(
        (entry) => entry.channel_pattern === CHANNEL && entry.app_pattern === APP_ID,
      );
      assert.equal(createdRoute?.owner_kind, 'app');
      assert.equal(createdRoute?.owner_app_id, APP_ID);
      const createdCheck = (await adminList('heartbeats')).find(
        (entry) => entry.name === HEARTBEAT_NAME && entry.app_id === APP_ID,
      );
      assert.equal(createdCheck?.owner_kind, 'app');
      assert.equal(createdCheck?.owner_app_id, APP_ID);
      assert.equal(created?.kind, 'business');
      assert.equal(created?.manifest_declared, true);
      assert.equal(created?.manifest_form, 'env');

      // The runtime entries are pending rows the manifest declared, with no URL secret sent.
      for (const [name, kind] of [
        [RUNTIME_BUSINESS_NAME, 'business'],
        [RUNTIME_HEALTH_NAME, 'health'],
      ]) {
        const runtimeRow = destinations.find((entry) => entry.name === name);
        assert.equal(runtimeRow?.pending, true, name);
        assert.equal(runtimeRow?.state, 'pending', name);
        assert.equal(runtimeRow?.kind, kind, name);
        assert.equal(runtimeRow?.manifest_declared, true, name);
        assert.equal(runtimeRow?.manifest_form, 'runtime', name);
        assert.equal(runtimeRow?.owner_kind, 'app', name);
        assert.deepEqual(Object.keys(runtimeRow?.secrets ?? {}), [], name);
      }

      process.exitCode = undefined;
      const reapplyResult = await captureOutput(() => main(appArgs('apply'), deps));
      assert.equal(process.exitCode, undefined, reapplyResult.stderr);
      assert.match(reapplyResult.stdout, /No changes\./);

      process.exitCode = undefined;
      const verifyResult = await captureOutput(() => main(appArgs('verify'), deps));
      assert.equal(process.exitCode, undefined, `${verifyResult.stdout}\n${verifyResult.stderr}`);
      assert.match(verifyResult.stdout, new RegExp(`^${CHANNEL}: pass$`, 'm'));
      assert.match(verifyResult.stdout, new RegExp(`^${HEARTBEAT_NAME}: pass$`, 'm'));

      process.exitCode = undefined;
      writeEmptyManifest(appDir, APP_REPO_MANIFEST_FILE);
      const pruneResult = await captureOutput(() => main(appArgs('apply', '--prune'), deps));
      assert.equal(process.exitCode, undefined, pruneResult.stderr);

      process.exitCode = undefined;
      const confirmResult = await captureOutput(() => main(appArgs('plan', '--prune'), deps));
      assert.equal(process.exitCode, undefined, confirmResult.stderr);
      assert.match(confirmResult.stdout, /No changes\./);
      const remaining = await adminList('destinations');
      for (const name of [DESTINATION_NAME, RUNTIME_BUSINESS_NAME, RUNTIME_HEALTH_NAME]) {
        assert.equal(
          remaining.some((entry) => entry.name === name),
          false,
          name,
        );
      }
    });

    it('prunes only the rows the manifest declared, never one the app created directly', async () => {
      await pruneToEmpty(dir, ntfyToken);
      const manifestPath = manifestPathFor(appDir, APP_REPO_MANIFEST_FILE);
      const appArgs = (command, ...extra) => [
        command,
        '--manifest',
        manifestPath,
        '--target',
        'app',
        ...extra,
      ];
      const deps = { env: { ...envFor(ntfyToken), ONBOARD_APP_KEY: appKey } };
      const rowNamed = async (name) =>
        (await adminList('destinations')).find((e) => e.name === name);
      const deleteDirectRow = () =>
        appRequest({
          key: appKey,
          method: 'DELETE',
          pathname: `/v1/apps/${APP_ID}/destinations/${DIRECT_NAME}`,
        });
      try {
        writeDestinationsManifest(
          appDir,
          [runtimeEntry(RUNTIME_BUSINESS_NAME, 'webhook', 'business')],
          APP_REPO_MANIFEST_FILE,
        );
        const applyResult = await captureOutput(() => main(appArgs('apply'), deps));
        assert.equal(process.exitCode, undefined, applyResult.stderr);

        // The app registers a row itself with its own key, with no manifest marker. A row leaked by
        // an earlier killed run is removed first (a 404 is fine).
        await deleteDirectRow();
        const direct = await appRequest({
          key: appKey,
          method: 'POST',
          pathname: `/v1/apps/${APP_ID}/destinations`,
          body: { name: DIRECT_NAME, type: 'webhook', kind: 'business' },
        });
        assert.equal(direct.status, 201, JSON.stringify(direct.payload));
        assert.equal((await rowNamed(DIRECT_NAME))?.manifest_declared, false);
        assert.equal((await rowNamed(DIRECT_NAME))?.manifest_form, null);
        assert.equal((await rowNamed(RUNTIME_BUSINESS_NAME))?.manifest_declared, true);
        assert.equal((await rowNamed(RUNTIME_BUSINESS_NAME))?.manifest_form, 'runtime');

        // Dropping the declared row from the manifest prunes it; the direct row is left alone.
        process.exitCode = undefined;
        writeEmptyManifest(appDir, APP_REPO_MANIFEST_FILE);
        const pruneResult = await captureOutput(() => main(appArgs('apply', '--prune'), deps));
        assert.equal(process.exitCode, undefined, pruneResult.stderr);
        assert.equal(await rowNamed(RUNTIME_BUSINESS_NAME), undefined);
        assert.equal((await rowNamed(DIRECT_NAME))?.manifest_declared, false);

        process.exitCode = undefined;
        const planResult = await captureOutput(() => main(appArgs('plan', '--prune'), deps));
        assert.match(planResult.stdout, new RegExp(`unmanaged.*${DIRECT_NAME}`));
        assert.doesNotMatch(planResult.stdout, new RegExp(`delete destination.*${DIRECT_NAME}`));
      } finally {
        process.exitCode = undefined;
        try {
          await deleteDirectRow();
          writeEmptyManifest(appDir, APP_REPO_MANIFEST_FILE);
          await captureOutput(() => main(appArgs('apply', '--prune'), deps));
        } catch (error) {
          console.log(`cleanup failed: ${error.message}`);
        }
        process.exitCode = undefined;
      }
    });

    it('applies a runtime entry as the operator, keeps a switched row, and blocks a kind mismatch', async () => {
      await pruneToEmpty(dir, ntfyToken);
      const manifestPath = manifestPathFor(dir);
      const deps = { env: { ...envFor(ntfyToken), [HOOK_URL_ENV_VAR]: HOOK_URL } };
      const hookRow = async () =>
        (await adminList('destinations')).find((entry) => entry.name === HOOK_NAME);
      try {
        // An {env:} row created without a kind gets the hub default (health) and holds its URL.
        writeDestinationsManifest(dir, [
          {
            name: HOOK_NAME,
            type: 'discord',
            secrets: { webhook_url: { env: HOOK_URL_ENV_VAR } },
          },
        ]);
        const createResult = await captureOutput(() => main(['apply', manifestPath], deps));
        assert.equal(process.exitCode, undefined, `${createResult.stdout}\n${createResult.stderr}`);
        const before = await hookRow();
        assert.equal(before?.kind, 'health');
        assert.equal(before?.pending, false);
        assert.equal(before?.manifest_declared, false);
        assert.ok(Object.keys(before?.secrets ?? {}).includes('webhook_url'));

        // Switch it to a runtime entry declaring health, plus a brand new runtime row. The operator
        // target must not send manifest_declared (the hub's admin path would 400 it).
        const newRuntimeName = `${APP_ID}_rt_operator`;
        writeDestinationsManifest(dir, [
          runtimeEntry(HOOK_NAME, 'discord', 'health'),
          runtimeEntry(newRuntimeName, 'webhook', 'business'),
        ]);
        process.exitCode = undefined;
        const switchResult = await captureOutput(() => main(['apply', manifestPath], deps));
        assert.equal(process.exitCode, undefined, `${switchResult.stdout}\n${switchResult.stderr}`);
        const switched = await hookRow();
        assert.equal(switched?.id, before.id);
        assert.equal(switched?.pending, false);
        assert.equal(switched?.manifest_declared, false);
        assert.equal(switched?.manifest_form, null);
        assert.deepEqual(switched?.secrets, before.secrets);
        const created = (await adminList('destinations')).find(
          (entry) => entry.name === newRuntimeName,
        );
        assert.equal(created?.pending, true);
        assert.equal(created?.manifest_declared, false);
        assert.equal(created?.manifest_form, null);

        process.exitCode = undefined;
        const reapply = await captureOutput(() => main(['apply', manifestPath], deps));
        assert.equal(process.exitCode, undefined, `${reapply.stdout}\n${reapply.stderr}`);
        assert.match(reapply.stdout, /No changes\./);

        // Declaring business over the stored health row is a blocking kind-mismatch.
        writeDestinationsManifest(dir, [
          runtimeEntry(HOOK_NAME, 'discord', 'business'),
          runtimeEntry(newRuntimeName, 'webhook', 'business'),
        ]);
        process.exitCode = undefined;
        const mismatch = await captureOutput(() => main(['apply', manifestPath], deps));
        assert.equal(process.exitCode, 1, `${mismatch.stdout}\n${mismatch.stderr}`);
        assert.match(`${mismatch.stdout}\n${mismatch.stderr}`, /! blocking/);
        const after = await hookRow();
        assert.equal(after?.kind, 'health');
        assert.equal(after?.id, before.id);
        assert.deepEqual(after?.secrets, before.secrets);
      } finally {
        process.exitCode = undefined;
        try {
          await pruneToEmpty(dir, ntfyToken);
        } catch (error) {
          console.log(`cleanup failed: ${error.message}`);
        }
      }
    });

    // Needs a holding stack, which is the default (a stack with DELIVERY_HOLD_UNROUTED=0 answers 422 and
    // verify prints a `failed:` line instead). NOTIFS_DELIVERY_HOLD_UNROUTED=`0` skips with a reason;
    // unset, empty or `1` first probes that the stack really holds (an unrouted app-key submit answers
    // 202, not 422) and fails on a mismatch, never skipping; any other value fails.
    it(
      'reports an unrouted channel and cancels the held test message',
      { skip: holdSkipReason(process.env.NOTIFS_DELIVERY_HOLD_UNROUTED) },
      async () => {
        await requireHoldStack(appKey);
        writeFullManifest(dir);
        const manifestPath = manifestPathFor(dir);
        const deps = { env: envFor(ntfyToken) };
        const applyResult = await captureOutput(() => main(['apply', manifestPath], deps));
        assert.equal(process.exitCode, undefined, applyResult.stderr);

        // Add a route to the manifest that is never applied, so the server has no match for it.
        const unroutedChannel = 'it_unrouted';
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        manifest.routes.push({ channel: unroutedChannel, destinations: [DESTINATION_NAME] });
        fs.writeFileSync(manifestPath, JSON.stringify(manifest));

        process.exitCode = undefined;
        const verifyDeps = { env: { ...deps.env, ONBOARD_APP_KEY: appKey } };
        const verifyResult = await captureOutput(() => main(['verify', manifestPath], verifyDeps));
        assert.equal(process.exitCode, 1, `${verifyResult.stdout}\n${verifyResult.stderr}`);
        assert.match(verifyResult.stdout, new RegExp(`^${unroutedChannel}: fail: unrouted `, 'm'));
        assert.match(verifyResult.stdout, new RegExp(`^${CHANNEL}: pass$`, 'm'));
        assert.doesNotMatch(verifyResult.stdout, /could not cancel the held test message/);
      },
    );

    it("refuses another app's manifest with the app key's 403 and creates nothing", async () => {
      const otherManifestPath = manifestPathFor(appDir, `${OTHER_APP_ID}.json`);
      fs.writeFileSync(
        otherManifestPath,
        JSON.stringify({
          app_id: OTHER_APP_ID,
          destinations: [
            {
              name: `${OTHER_APP_ID}_push`,
              type: 'ntfy',
              kind: 'business',
              config: { topic: `${OTHER_APP_ID}-push` },
              secrets: { access_token: { env: NTFY_TOKEN_ENV_VAR } },
            },
          ],
          routes: [{ channel: CHANNEL, destinations: [`${OTHER_APP_ID}_push`] }],
        }),
      );
      const deps = { env: { ...envFor(ntfyToken), ONBOARD_APP_KEY: appKey } };

      await assert.rejects(
        captureOutput(() =>
          main(['apply', '--manifest', otherManifestPath, '--target', 'app'], deps),
        ),
        /403 .*app_id does not match app key/,
      );

      const destinations = await adminList('destinations');
      assert.equal(
        destinations.some((entry) => entry.name.startsWith(`${OTHER_APP_ID}_`)),
        false,
      );
    });

    it('gives the lint and the hub the same verdict on every shared catalog row', async () => {
      const key = remindersKeys[PARITY_APP_ID];
      const pathname = `/v1/apps/${PARITY_APP_ID}/reminders/catalog`;
      const rows = JSON.parse(fs.readFileSync(CATALOG_CASES, 'utf8')).filter(
        (row) => 'catalog' in row,
      );
      assert.ok(rows.length >= 150, `only ${rows.length} catalog rows`);
      for (const row of rows) {
        const result = await appRequest({ key, method: 'PUT', pathname, body: row.catalog });
        const serverValid = result.status === 200;
        if (serverValid) {
          catalogStored[PARITY_APP_ID] = true;
        } else {
          assert.equal(result.status, 400, `row "${row.name}": status ${result.status}`);
          assert.equal(result.payload?.code, 'invalid_catalog', `row "${row.name}": code`);
        }
        const lintValid = validateCatalog(row.catalog).length === 0;
        assert.equal(
          serverValid,
          lintValid,
          `row "${row.name}": server ${serverValid}, lint ${lintValid}: ${JSON.stringify(result.payload)}`,
        );
        assert.equal(
          serverValid,
          row.valid,
          `row "${row.name}": server ${serverValid}, fixture ${row.valid}`,
        );
        if (!row.valid) {
          assert.ok(
            String(result.payload?.error).startsWith(`${row.field}: `),
            `row "${row.name}": error ${JSON.stringify(result.payload)}`,
          );
        }
      }
    });

    it('refuses a catalog one byte over 512 KiB on the hub and in the lint', async () => {
      const value = { ...remindersCatalog(), pad: '' };
      const base = Buffer.byteLength(JSON.stringify(value), 'utf8');
      value.pad = 'x'.repeat(MAX_CATALOG_BODY_BYTES + 1 - base);
      assert.equal(Buffer.byteLength(JSON.stringify(value), 'utf8'), MAX_CATALOG_BODY_BYTES + 1);
      const result = await appRequest({
        key: remindersKeys[PARITY_APP_ID],
        method: 'PUT',
        pathname: `/v1/apps/${PARITY_APP_ID}/reminders/catalog`,
        body: value,
      });
      assert.equal(result.status, 413, JSON.stringify(result.payload));
      assert.ok(
        validateCatalog(value).some(
          (e) => e.field === '$' && e.problem === 'too large (max 512 KiB)',
        ),
      );
    });

    it('runs the reminders plan, apply, verify lifecycle and keeps the catalog when the section is dropped', async () => {
      const key = remindersKeys[REMINDERS_APP_ID];
      const manifestPath = path.join(appDir, `${REMINDERS_APP_ID}.json`);
      const getPath = `/v1/apps/${REMINDERS_APP_ID}/reminders/catalog`;
      const deps = { env: { ONBOARD_URL: INTEGRATION_URL, ONBOARD_APP_KEY: key } };
      const run = async (command, ...extra) => {
        process.exitCode = undefined;
        const out = await captureOutput(() =>
          main([command, '--manifest', manifestPath, '--target', 'app', ...extra], deps),
        );
        const exitCode = process.exitCode;
        process.exitCode = undefined;
        return { ...out, exitCode };
      };
      const manifest = { app_id: REMINDERS_APP_ID, reminders: remindersCatalog() };
      fs.writeFileSync(manifestPath, JSON.stringify(manifest));

      const first = await run('plan');
      assert.equal(first.exitCode, undefined, first.stderr);
      assert.match(first.stdout, new RegExp(`\\+ create reminders ${REMINDERS_APP_ID}`));

      const applied = await run('apply');
      catalogStored[REMINDERS_APP_ID] = applied.exitCode === undefined;
      assert.equal(applied.exitCode, undefined, `${applied.stdout}\n${applied.stderr}`);

      const second = await run('plan');
      assert.equal(second.exitCode, undefined, second.stderr);
      assert.match(second.stdout, /No changes\./);

      const verified = await run('verify');
      assert.equal(verified.exitCode, undefined, `${verified.stdout}\n${verified.stderr}`);
      assert.match(verified.stdout, /reminders: pass/);

      const stored = await appRequest({ key, method: 'GET', pathname: getPath });
      assert.equal(stored.status, 200);
      assert.deepEqual(stored.payload.catalog, canonicalizeCatalog(manifest.reminders));

      manifest.reminders.types[0].templates.title = '{label} is overdue now';
      fs.writeFileSync(manifestPath, JSON.stringify(manifest));
      const changed = await run('plan');
      assert.equal(changed.exitCode, undefined, changed.stderr);
      assert.match(changed.stdout, /types\.changed/);
      const reapplied = await run('apply');
      assert.equal(reapplied.exitCode, undefined, `${reapplied.stdout}\n${reapplied.stderr}`);
      const settled = await run('plan');
      assert.match(settled.stdout, /No changes\./);

      // A channel-only edit plans an update naming channel, applies, and settles; removing it
      // moves the catalog back to the default channel the same way.
      manifest.reminders.channel = 'all';
      fs.writeFileSync(manifestPath, JSON.stringify(manifest));
      const channelPlan = await run('plan');
      assert.equal(channelPlan.exitCode, undefined, channelPlan.stderr);
      assert.match(channelPlan.stdout, /channel: reminders → all/);
      const channelApplied = await run('apply');
      assert.equal(
        channelApplied.exitCode,
        undefined,
        `${channelApplied.stdout}\n${channelApplied.stderr}`,
      );
      const channelSettled = await run('plan');
      assert.match(channelSettled.stdout, /No changes\./);
      const channelVerified = await run('verify');
      assert.match(channelVerified.stdout, /reminders: pass/);
      const channelStored = await appRequest({ key, method: 'GET', pathname: getPath });
      assert.equal(channelStored.payload.catalog.channel, 'all');

      delete manifest.reminders.channel;
      fs.writeFileSync(manifestPath, JSON.stringify(manifest));
      const channelRemoved = await run('plan');
      assert.match(channelRemoved.stdout, /channel: all → reminders/);
      const channelReapplied = await run('apply');
      assert.equal(
        channelReapplied.exitCode,
        undefined,
        `${channelReapplied.stdout}\n${channelReapplied.stderr}`,
      );
      const channelBack = await run('plan');
      assert.match(channelBack.stdout, /No changes\./);

      const beforePrune = await appRequest({ key, method: 'GET', pathname: getPath });
      assert.ok(beforePrune.payload?.catalog, JSON.stringify(beforePrune.payload));
      fs.writeFileSync(manifestPath, JSON.stringify({ app_id: REMINDERS_APP_ID }));
      const pruned = await run('apply', '--prune');
      assert.equal(pruned.exitCode, undefined, `${pruned.stdout}\n${pruned.stderr}`);
      const afterPrune = await appRequest({ key, method: 'GET', pathname: getPath });
      assert.equal(afterPrune.status, 200);
      assert.deepEqual(afterPrune.payload, beforePrune.payload);
    });
  },
);
