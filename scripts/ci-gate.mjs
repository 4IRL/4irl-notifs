// Gate predicate for the sharded database and stack jobs (IntegrationDBGate, IntegrationGate).
// Reads the GitHub `needs` context JSON from NEEDS_JSON
// (`${{ toJSON(needs) }}`, shape `{<job>: {result, outputs}}`) and passes only when at least one needed
// job is present and every `<job>.result` is exactly the string `success`. Everything else fails closed.
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function evaluateNeeds(rawNeeds) {
  if (rawNeeds === undefined || rawNeeds === null || rawNeeds === '') {
    return { ok: false, message: 'NEEDS_JSON is missing or empty' };
  }
  let needs;
  try {
    needs = JSON.parse(rawNeeds);
  } catch (error) {
    return { ok: false, message: `NEEDS_JSON is not valid JSON: ${error.message}` };
  }
  if (needs === null || typeof needs !== 'object' || Array.isArray(needs)) {
    return { ok: false, message: 'NEEDS_JSON is not an object of needed jobs' };
  }
  const jobs = Object.keys(needs);
  if (jobs.length === 0) {
    return { ok: false, message: 'NEEDS_JSON lists no needed jobs' };
  }
  const offenders = [];
  for (const job of jobs) {
    const entry = needs[job];
    const result =
      entry !== null && typeof entry === 'object' && !Array.isArray(entry)
        ? entry.result
        : undefined;
    if (result !== 'success') {
      offenders.push(
        `${job} (result: ${typeof result === 'string' ? result : (JSON.stringify(result) ?? 'missing')})`,
      );
    }
  }
  if (offenders.length > 0) {
    return { ok: false, message: `needed job(s) not successful: ${offenders.join(', ')}` };
  }
  return { ok: true, message: `all ${jobs.length} needed job(s) succeeded` };
}

export function main(env = process.env) {
  const verdict = evaluateNeeds(env.NEEDS_JSON);
  if (verdict.ok) {
    console.log(`ci-gate: ${verdict.message}`);
    return 0;
  }
  console.error(`ci-gate: FAIL: ${verdict.message}`);
  return 1;
}

// Node resolves symlinks in import.meta.url, so resolve argv[1] too: an unresolved compare would skip main()
// when invoked through a symlink and exit 0, a silent pass.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exit(main());
}
