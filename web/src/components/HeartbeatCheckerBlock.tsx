import { useEffect, useRef, useState } from 'react';

import type { HeartbeatCheckerStatus, ReadinessResult } from '../api/deliveryClient';
import { strings } from '../strings';
import { formatRelativePast } from './formatRelative';
import { TICK_MS, isSectionHidden } from './heartbeatRowState';
import './DeliveryStatusCard.css';
import './visuallyHidden.css';

interface HeartbeatCheckerBlockProps {
  /** The shared readiness result; null while a card Refresh is in flight. */
  result: ReadinessResult | null;
  /** When `result` was fetched; "last run" is relative to it, not to render time. */
  loadedAt: number;
  /** Reloads the shared readiness result; the block only ever asks for a quiet reload. */
  reload: (opts: { quiet: boolean }) => Promise<void>;
  /** Bumped when an app removal may have changed the checker; a change reloads. */
  refreshSignal: number;
}

interface Settled {
  result: ReadinessResult;
  loadedAt: number;
}

function heartbeatCheckerFact({
  checker,
  now,
}: {
  checker: HeartbeatCheckerStatus;
  now: number;
}): string {
  const lastRun =
    checker.lastTickAt === null
      ? strings.heartbeatCheckerNever
      : formatRelativePast({ at: checker.lastTickAt, now });
  return checker.stale
    ? strings.heartbeatCheckerStalled({ lastRun })
    : strings.heartbeatCheckerRunning({ lastRun });
}

/** The checker fact a result carries; null when the service reported none (unavailable/unreachable). */
function checkerOf(result: ReadinessResult): HeartbeatCheckerStatus | null {
  return result.kind === 'ok' || result.kind === 'schema_mismatch' ? result.heartbeatChecker : null;
}

/** The one-word state the live region announces; '' before the first settle. */
function stateWordOf(settled: Settled | null): string {
  if (settled === null) {
    return '';
  }
  const checker = checkerOf(settled.result);
  if (checker === null) {
    return strings.heartbeatCheckerStateUnavailable;
  }
  return checker.stale
    ? strings.heartbeatCheckerStateStalled
    : strings.heartbeatCheckerStateRunning;
}

/**
 * The heartbeat checker status on the Heartbeats tab. It renders from the last settled readiness
 * result (so a card Refresh that nulls `result` causes no flash) and refreshes itself on a tick
 * while visible. A failed quiet tick arrives as an `unreachable` result and shows the unavailable
 * line immediately.
 */
export function HeartbeatCheckerBlock({
  result,
  loadedAt,
  reload,
  refreshSignal,
}: HeartbeatCheckerBlockProps) {
  const sectionRef = useRef<HTMLElement>(null);
  const [lastSettled, setLastSettled] = useState<Settled | null>(() =>
    result === null ? null : { result, loadedAt },
  );
  // Adjust state during render (the React-sanctioned derive-from-props pattern): remember the
  // newest non-null result so a null in between keeps the last rendering.
  if (
    result !== null &&
    (lastSettled === null || lastSettled.result !== result || lastSettled.loadedAt !== loadedAt)
  ) {
    setLastSettled({ result, loadedAt });
  }
  const settled: Settled | null = result === null ? lastSettled : { result, loadedAt };

  const stateWord = stateWordOf(settled);
  // Empty on the first render and filled after commit, so the text is always a change to an
  // existing live region and gets announced.
  const [announced, setAnnounced] = useState('');
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- deliberate post-commit fill
    setAnnounced(stateWord);
  }, [stateWord]);

  const reloadRef = useRef(reload);
  useEffect(() => {
    reloadRef.current = reload;
  }, [reload]);

  useEffect(() => {
    const timer = setInterval(() => {
      if (isSectionHidden(sectionRef.current)) {
        return;
      }
      void reloadRef.current({ quiet: true });
    }, TICK_MS);
    return () => {
      clearInterval(timer);
    };
  }, []);

  // Not gated on visibility, mirroring Heartbeats' refreshSignal effect; never fires on mount.
  const lastRefreshSignalRef = useRef(refreshSignal);
  useEffect(() => {
    if (lastRefreshSignalRef.current === refreshSignal) {
      return;
    }
    lastRefreshSignalRef.current = refreshSignal;
    void reloadRef.current({ quiet: true });
  }, [refreshSignal]);

  const checker = settled === null ? null : checkerOf(settled.result);

  return (
    <section ref={sectionRef} className="status-card" aria-labelledby="heartbeat-checker-heading">
      <h2 id="heartbeat-checker-heading" className="status-card__heading">
        {strings.heartbeatCheckerLabel}
      </h2>
      {settled === null && <p className="status-card__muted">{strings.deliveryStatusChecking}</p>}
      {settled !== null && checker !== null && (
        <>
          <dl className="status-card__facts">
            <div>
              <dt>{strings.heartbeatCheckerStatusLabel}</dt>
              <dd className={checker.stale ? 'status-card__stalled' : undefined}>
                {heartbeatCheckerFact({ checker, now: settled.loadedAt })}
              </dd>
            </div>
          </dl>
          {checker.stale && (
            <p className="status-card__warn">{strings.heartbeatCheckerStalledWarning}</p>
          )}
        </>
      )}
      {settled !== null && checker === null && (
        <p className="status-card__muted">{strings.heartbeatCheckerUnavailable}</p>
      )}
      <span aria-live="polite" className="visually-hidden">
        {announced}
      </span>
    </section>
  );
}
