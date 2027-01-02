// Durable guard for the serial rule of the live-stack integration tests (delivery-api/integration/integration_test.go
// header): a test that asserts global state or a global cap must never call Parallel, because the stack run passes
// -parallel N in CI and a parallel test would overlap it. The must-stay-serial tests are found by name, their whole
// function body (from the `func Name(` line to the closing `}` at column 0) is extracted, comments are stripped, and the
// body must match no `.Parallel()` (the receiver is `testInstance` in places, so the method is matched, not `t.`).
// Every assertion has a mutation control on a fixture string, never on the real files.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DELIVERY_API = path.join(ROOT, 'delivery-api');
const INTEGRATION_DIR = path.join(DELIVERY_API, 'integration');

// Explicit names, searched repo-wide over delivery-api/**/*_test.go. The reasons are in the SERIAL RULE header of
// delivery-api/integration/integration_test.go: global state, a global cap or list, the server's process-wide in-flight
// cap of 2 publisher mints, or delivery-api's per-IP ntfy request limit.
export const SERIAL_NAMES = [
  'TestMigrateIsIdempotent',
  'TestFailedMigrationIsReported',
  'TestWatchdogReportStoresAndServesLatest',
  'TestWatchdogReportPingsOpsHeartbeat',
  'TestWatchdogTargetsListsOnlyUnpausedExternalChecks',
  'TestAccessHostFlipsTargetsFlagAndAdminView',
  'TestExchangeCapsPendingRequestsAt20',
  'TestIdentityRequestListOrdersPendingFirstAndLimitsRejectedToThirtyDays',
  'TestHoldPerAppCapIs429',
  'TestHoldTotalCapIs429',
  'TestHeldMessagesReportsHeldCountsAndUnassignedChecks',
  'TestSameAppMintWhileLockHeldIsRefusedBusy',
  'TestSimultaneousRotatesLeaveAWorkingToken',
  // Global scheduled list and global dead list (no app filter).
  'TestAdminScheduledListAndCancel',
  'TestMessagesBlockedAddressReplayAndRejections',
  // Flag-off hold tests (also matched by the glob; named so a rename is caught).
  'TestUnroutedSubmitIsRefusedWhenHoldOff',
  'TestAnotherAppsDestinationIsRefusedWhenHoldOff',
  // delivery-api's per-IP ntfy request limit.
  'TestRecipientDeliveryOnExtraChannel',
  'TestRecipientBothOnExtraChannel',
  'TestRotatedPublisherStillDeliversToRecipients',
  'TestBroadcastReachesOnlyTheAppsSubscribers',
  'TestBroadcastCapIs10PerHour',
  'TestBroadcastScheduledLifecycle',
  'TestRecipientDeliveryThroughNtfy',
  // Real clock and the global /readyz body (the reminders loop flag tests).
  'TestRemindersLoopWhenEnabled',
  'TestRemindersLoopIdleWhenDisabled',
  'TestRemindersLinksAndChannelWhenEnabled',
  'TestRemindersTwoDevicesWhenEnabled',
];

// The hold tests the glob must keep finding in delivery-api/integration (a mass rename would otherwise pass silently).
export const MUST_FIND_GLOB = [
  'TestHoldPerAppCapIs429',
  'TestHoldTotalCapIs429',
  'TestUnroutedSubmitIsRefusedWhenHoldOff',
  'TestAnotherAppsDestinationIsRefusedWhenHoldOff',
];

// Glob-matched names, only in delivery-api/integration/*_test.go (unrelated unit tests elsewhere share the pattern).
const isGlobSerial = (name) => /^TestHold/.test(name) || /WhenHoldOff$/.test(name);

/** Source with `//` and block comments removed; string, rune and raw-string literals are left intact. */
export function stripGoComments(source) {
  let out = '';
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    const next = source[index + 1];
    if (char === '/' && next === '/') {
      while (index < source.length && source[index] !== '\n') index += 1;
    } else if (char === '/' && next === '*') {
      const end = source.indexOf('*/', index + 2);
      index = end === -1 ? source.length : end + 2;
    } else if (char === '"' || char === "'" || char === '`') {
      let end = index + 1;
      while (end < source.length && source[end] !== char) {
        end += char === '`' || source[end] !== '\\' ? 1 : 2;
      }
      out += source.slice(index, end + 1);
      index = end + 1;
    } else {
      out += char;
      index += 1;
    }
  }
  return out;
}

/** Every top-level `func Name(` of a Go source with its whole body, comments stripped. */
export function functionsOf(source) {
  const lines = source.split('\n');
  const found = [];
  for (let start = 0; start < lines.length; start += 1) {
    const match = /^func (\w+)\(/.exec(lines[start]);
    if (!match) continue;
    let end = start;
    // A signature line that already ends in `}` is a complete one-line function.
    if (!/\}\s*$/.test(lines[start])) {
      while (end < lines.length && lines[end] !== '}') end += 1;
    }
    found.push({ name: match[1], body: stripGoComments(lines.slice(start, end + 1).join('\n')) });
  }
  return found;
}

const PARALLEL_CALL = /\.Parallel\(\)/;

/** Names of the guarded functions whose body calls Parallel, and the listed names that were not found. */
export function auditSerial({ files, names, globInDir }) {
  const violations = [];
  const seen = new Set();
  for (const { file, source } of files) {
    for (const { name, body } of functionsOf(source)) {
      const listed = names.includes(name);
      const globbed = globInDir(file) && isGlobSerial(name);
      if (listed) seen.add(name);
      if ((listed || globbed) && PARALLEL_CALL.test(body)) violations.push(`${file}: ${name}`);
    }
  }
  const missing = names.filter((name) => !seen.has(name));
  return { violations, missing };
}

/** The must-find names that no glob-matched function in a glob directory file provides. */
export function missingGlobNames({ files, mustFind, globInDir }) {
  const found = new Set();
  for (const { file, source } of files) {
    if (!globInDir(file)) continue;
    for (const { name } of functionsOf(source)) if (isGlobSerial(name)) found.add(name);
  }
  return mustFind.filter((name) => !found.has(name));
}

function goTestFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...goTestFiles(full));
    else if (entry.name.endsWith('_test.go')) files.push(full);
  }
  return files;
}

function assertGuard(audit) {
  assert.deepEqual(audit.violations, [], 'a must-stay-serial test calls Parallel');
  assert.deepEqual(audit.missing, [], 'a listed must-stay-serial test was not found (renamed?)');
}

const fixtureAudit = (source, names = ['TestListed']) =>
  auditSerial({
    files: [{ file: 'fixture_test.go', source }],
    names,
    globInDir: () => true,
  });

const SETUP = Array.from({ length: 10 }, (_, line) => `\tsetup${line}()`).join('\n');
const funcWith = (name, inner) => `func ${name}(testInstance *testing.T) {\n${inner}\n}\n`;

describe('integration serial guard', () => {
  it('no must-stay-serial test in the repo calls Parallel', () => {
    const files = goTestFiles(DELIVERY_API).map((file) => ({
      file: path.relative(ROOT, file),
      source: readFileSync(file, 'utf8'),
    }));
    const audit = auditSerial({
      files,
      names: SERIAL_NAMES,
      globInDir: (file) => path.dirname(path.join(ROOT, file)) === INTEGRATION_DIR,
    });
    assertGuard(audit);
  });

  it('the TestHold* / *WhenHoldOff glob still finds the known hold tests', () => {
    const files = goTestFiles(DELIVERY_API).map((file) => ({
      file: path.relative(ROOT, file),
      source: readFileSync(file, 'utf8'),
    }));
    const missing = missingGlobNames({
      files,
      mustFind: MUST_FIND_GLOB,
      globInDir: (file) => path.dirname(path.join(ROOT, file)) === INTEGRATION_DIR,
    });
    assert.deepEqual(missing, [], 'a known hold test was not matched by the glob (renamed?)');
  });

  it('control: a fixture with none of the hold tests, or only outside the directory, reports them missing', () => {
    const none = missingGlobNames({
      files: [{ file: 'fixture_test.go', source: funcWith('TestOther', '\tdoThing()') }],
      mustFind: MUST_FIND_GLOB,
      globInDir: () => true,
    });
    assert.deepEqual(none, MUST_FIND_GLOB);
    const allSource = MUST_FIND_GLOB.map((name) => funcWith(name, '\tdoThing()')).join('\n');
    const outside = missingGlobNames({
      files: [{ file: 'elsewhere_test.go', source: allSource }],
      mustFind: MUST_FIND_GLOB,
      globInDir: () => false,
    });
    assert.deepEqual(outside, MUST_FIND_GLOB);
    const present = missingGlobNames({
      files: [{ file: 'fixture_test.go', source: allSource }],
      mustFind: MUST_FIND_GLOB,
      globInDir: () => true,
    });
    assert.deepEqual(present, []);
  });

  it('control: a one-line function is a complete body and does not swallow the next function', () => {
    const source = `func TestListed(testInstance *testing.T) { doThing() }\n${funcWith('TestParallelOk', '\tt.Parallel()')}`;
    assertGuard(fixtureAudit(source));
    const oneLineParallel = `func TestListed(testInstance *testing.T) { testInstance.Parallel() }\n`;
    assert.throws(() => assertGuard(fixtureAudit(oneLineParallel)));
  });

  it('the header of integration_test.go names the serial rule', () => {
    const header = readFileSync(path.join(INTEGRATION_DIR, 'integration_test.go'), 'utf8');
    assert.match(header, /SERIAL RULE/);
  });

  it('control: t.Parallel() after ten setup lines fails, and so does testInstance.Parallel()', () => {
    assert.throws(() =>
      assertGuard(fixtureAudit(funcWith('TestListed', `${SETUP}\n\tt.Parallel()`))),
    );
    assert.throws(() =>
      assertGuard(fixtureAudit(funcWith('TestListed', `${SETUP}\n\ttestInstance.Parallel()`))),
    );
  });

  it('control: a Parallel() that is only inside a // or block comment passes', () => {
    assertGuard(fixtureAudit(funcWith('TestListed', '\t// t.Parallel() is forbidden here')));
    assertGuard(
      fixtureAudit(funcWith('TestListed', '\t/* testInstance.Parallel()\n\t   again */')),
    );
  });

  it('control: a listed name that is absent fails (name-not-found)', () => {
    const audit = fixtureAudit(funcWith('TestOther', '\tdoThing()'), ['TestListed']);
    assert.throws(() => assertGuard(audit));
  });

  it('control: a new TestHoldNew calling Parallel fails (glob discovery)', () => {
    const source = `${funcWith('TestListed', '\tdoThing()')}\n${funcWith('TestHoldNew', '\tt.Parallel()')}`;
    assert.throws(() => assertGuard(fixtureAudit(source)));
    const whenOff = `${funcWith('TestListed', '\tdoThing()')}\n${funcWith('TestXWhenHoldOff', '\tt.Parallel()')}`;
    assert.throws(() => assertGuard(fixtureAudit(whenOff)));
  });

  it('control: the glob applies only inside delivery-api/integration', () => {
    const source = `${funcWith('TestListed', '\tdoThing()')}\n${funcWith('TestHoldNew', '\tt.Parallel()')}`;
    const audit = auditSerial({
      files: [{ file: 'elsewhere_test.go', source }],
      names: ['TestListed'],
      globInDir: () => false,
    });
    assertGuard(audit);
  });

  it('control: Parallel() in a later, non-listed function passes (body boundary)', () => {
    const source = `${funcWith('TestListed', '\tdoThing()')}\n${funcWith('TestParallelOk', '\tt.Parallel()')}`;
    assertGuard(fixtureAudit(source));
  });
});
