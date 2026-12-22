// Fails when a `go test -v` log contains a `--- SKIP:` line whose test name is not on the allowlist.
// Usage: node scripts/check-no-silent-skips.mjs --log <file> --allowlist <file>
// Exit 0: every skip is allowlisted. Exit 1: a non-allowlisted skip, or the log is missing, empty or has no
// `--- PASS` line. Exit 2: bad arguments.
import { existsSync, readFileSync } from 'node:fs';

const pointerFor = (allowlist) =>
  `fix the cause (a missing env or stack setting, or, for the database job, a stack-dependent test that belongs in DELIVERY_STACK_INTEGRATION_PKGS) or add the full test name to ${allowlist} with a reason comment`;

function parseArgs(argv) {
  const parsed = { log: undefined, allowlist: undefined };
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if ((flag !== '--log' && flag !== '--allowlist') || value === undefined) return undefined;
    parsed[flag.slice(2)] = value;
  }
  return parsed.log && parsed.allowlist ? parsed : undefined;
}

function readAllowlist(file) {
  return readFileSync(file, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
}

function skippedNames(logText) {
  const names = [];
  for (const line of logText.split('\n')) {
    const match = /--- SKIP: (\S+)/.exec(line);
    if (match) names.push(match[1]);
  }
  return names;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args) {
    console.error('usage: node scripts/check-no-silent-skips.mjs --log <file> --allowlist <file>');
    return 2;
  }
  if (!existsSync(args.log)) {
    console.error(`log file missing: ${args.log}`);
    return 1;
  }
  const logText = readFileSync(args.log, 'utf8');
  if (logText.trim() === '') {
    console.error(`log file is empty: ${args.log}`);
    return 1;
  }
  if (!/--- PASS/.test(logText)) {
    console.error(`log has no "--- PASS" line, so no test ran: ${args.log}`);
    return 1;
  }
  if (!existsSync(args.allowlist)) {
    console.error(`allowlist file missing: ${args.allowlist}`);
    return 1;
  }
  const allowlist = readAllowlist(args.allowlist);
  const skipped = new Set(skippedNames(logText));
  const unexpected = [...skipped].filter((name) => !allowlist.includes(name));
  for (const name of allowlist.filter((entry) => !skipped.has(entry))) {
    console.log(`stale allowlist entry: ${name}`);
  }
  if (unexpected.length === 0) return 0;
  for (const name of unexpected) console.error(`silent skip not on the allowlist: ${name}`);
  console.error(pointerFor(args.allowlist));
  return 1;
}

process.exitCode = main();
