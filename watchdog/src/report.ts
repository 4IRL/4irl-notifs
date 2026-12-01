import { discardBody, setAccessHeaders } from './probe';
import { REPORT_URL } from './targets';
import type { Env, ProbeResult, ReportOutcome, WatchdogReport } from './types';

export const REPORT_TIMEOUT_MS = 5_000;
/** delivery-api accepts at most 500 runes; `slice` counts UTF-16 units, so it never sends more. NUL is stripped first because delivery-api's `Validate` rejects it (400). */
const MAX_DETAIL_LENGTH = 500;

/** Maps one run's probe results to the wire format. The `held` snapshot is never sent. */
export function buildReport({ results, now }: { results: readonly ProbeResult[]; now: number }): WatchdogReport {
  return {
    run_at: new Date(now).toISOString(),
    targets: results.map(({ id, verdict, httpStatus, durationMs }) => ({
      id,
      ok: verdict.ok,
      detail: verdict.detail === null ? null : verdict.detail.replaceAll('\u0000', '').slice(0, MAX_DETAIL_LENGTH),
      http_status: httpStatus,
      duration_ms: durationMs,
    })),
  };
}

/**
 * Best-effort push of the run summary to delivery-api. Never throws; a failure or timeout is logged
 * (without the URL or the token) and dropped. Returns `skipped` without a token, so the report URL is
 * never called unauthenticated.
 */
export async function pushReport({ env, report }: { env: Env; report: WatchdogReport }): Promise<ReportOutcome> {
  const token = env.WATCHDOG_REPORT_TOKEN;
  if (!token) {
    console.warn('watchdog: report push skipped reason=no_token');
    return 'skipped';
  }
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), REPORT_TIMEOUT_MS);
  try {
    const headers = new Headers({ 'Content-Type': 'application/json', Authorization: `Bearer ${token}` });
    setAccessHeaders({ headers, env });
    const response = await fetch(REPORT_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify(report),
      redirect: 'manual',
      signal: abort.signal,
    });
    await discardBody(response);
    if (!response.ok) {
      console.error(`watchdog: report push failed http=${response.status}`);
      return 'failed';
    }
    return 'pushed';
  } catch (error) {
    console.error(`watchdog: report push threw ${error instanceof Error ? error.name : 'Error'}`);
    return 'failed';
  } finally {
    clearTimeout(timer);
  }
}
