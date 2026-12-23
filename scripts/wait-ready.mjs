// Poll a URL until it answers HTTP 200, so CI waits on delivery-api's own /readyz instead of Docker's slower health
// check. Usage: node scripts/wait-ready.mjs --url <url> --timeout-s <n> [--interval-ms 1000]
// Exit 0 on the first 200, 1 on timeout (logs the last status/body or error), 2 on bad args.
const USAGE = 'usage: node scripts/wait-ready.mjs --url <url> --timeout-s <n> [--interval-ms 1000]';
const REQUEST_TIMEOUT_MS = 2000;
const BODY_EXCERPT_CHARS = 200;

function parseArgs(argv) {
  const values = { 'interval-ms': '1000' };
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (!['--url', '--timeout-s', '--interval-ms'].includes(flag) || value === undefined) {
      return null;
    }
    values[flag.slice(2)] = value;
  }
  const timeoutS = Number(values['timeout-s']);
  const intervalMs = Number(values['interval-ms']);
  if (!values.url || !Number.isFinite(timeoutS) || timeoutS <= 0) return null;
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return null;
  try {
    if (!['http:', 'https:'].includes(new URL(values.url).protocol)) return null;
  } catch {
    return null;
  }
  return { url: values.url, timeoutS, intervalMs };
}

const args = parseArgs(process.argv.slice(2));
if (!args) {
  console.error(USAGE);
  process.exit(2);
}

const { url, timeoutS, intervalMs } = args;
const startedAt = Date.now();
const elapsedS = () => ((Date.now() - startedAt) / 1000).toFixed(1);
let attempts = 0;
// The last real HTTP answer and the last transport error are kept apart, so an attempt cut short by the deadline
// abort never hides the status the server actually gave.
let lastHttp = null;
let lastError = null;
// After the first attempt, skip one whose remaining budget is too short for a reply to arrive.
const MIN_ATTEMPT_MS = 100;

const remainingMs = () => timeoutS * 1000 - (Date.now() - startedAt);

while (remainingMs() > 0 && (attempts === 0 || remainingMs() >= MIN_ATTEMPT_MS)) {
  attempts += 1;
  try {
    const signal = AbortSignal.timeout(Math.min(REQUEST_TIMEOUT_MS, remainingMs()));
    const response = await fetch(url, { signal });
    if (response.status === 200) {
      console.log(`ready ${url} after ${elapsedS()}s (${attempts} attempts)`);
      process.exit(0);
    }
    const body = (await response.text()).slice(0, BODY_EXCERPT_CHARS);
    lastHttp = `HTTP ${response.status} ${body}`;
    lastError = null;
  } catch (error) {
    const cause = error.cause?.code ?? error.cause?.message ?? '';
    lastError = `error: ${error.message}${cause ? ` (${cause})` : ''}`;
  }
  if (remainingMs() > 0) {
    await new Promise((resolve) => setTimeout(resolve, Math.min(intervalMs, remainingMs())));
  }
}

let last = lastHttp ?? lastError ?? 'no response yet';
if (lastHttp && lastError) last += ` (later attempt: ${lastError})`;
console.error(
  `timeout after ${timeoutS}s waiting for ${url} (${attempts} attempts, ${elapsedS()}s elapsed); last: ${last}`,
);
process.exit(1);
