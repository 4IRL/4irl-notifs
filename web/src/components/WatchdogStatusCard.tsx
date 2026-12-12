import { useEffect, useMemo, useRef } from 'react';
import type { JSX } from 'react';

import type { HeartbeatCheck, WatchdogStatus } from '../api/deliveryClient';
import type { WatchdogResult } from '../hooks/useWatchdogStatus';
import { strings } from '../strings';
import { formatDateTimeZone } from './formatLocalTime';
import { formatRelativePast } from './formatRelative';
import { TICK_MS, isSectionHidden } from './heartbeatRowState';
import { RefreshButton } from './RefreshButton';
import { checksByTargetId, watchdogTargetDisplay } from './watchdogTargetName';
import type { WatchdogTargetDisplay } from './watchdogTargetName';
import './DeliveryStatusCard.css';
import './visuallyHidden.css';
import './WatchdogStatusCard.css';

const SECONDS_PER_MINUTE = 60;

interface WatchdogStatusCardProps {
  /** null before the first settle and while a non-quiet reload is in flight. */
  result: WatchdogResult | null;
  /** When `result` last settled (ms); the relative age is measured against it. */
  loadedAt: number;
  reload: (options: { quiet: boolean }) => Promise<void>;
  /** True while the Overview tab is the selected tab; a false-to-true change reloads quietly. */
  isActive: boolean;
  /** Heartbeat checks used to name probe targets; absent or null leaves every row raw. */
  checks?: readonly HeartbeatCheck[] | null;
}

function renderTargetName(display: WatchdogTargetDisplay): JSX.Element {
  if (display.mapped) {
    return (
      <>
        <span className="watchdog-card__name">{display.primary}</span>
        <span className="visually-hidden">{strings.separatorComma}</span>
        <span className="watchdog-card__id">{display.secondary}</span>
      </>
    );
  }
  return (
    <>
      <span className="watchdog-card__name watchdog-card__name--raw">{display.primary}</span>
      <span className="watchdog-card__id" aria-hidden="true"></span>
    </>
  );
}

type PillModifier = 'ok' | 'fail' | 'neutral' | 'warn';

/** Pill precedence (fail closed): never reported, then stale, then down count, then Reporting. */
function pillFor(result: WatchdogResult | null): { label: string; modifier: PillModifier } {
  if (result === null) {
    return { label: strings.watchdogPillChecking, modifier: 'neutral' };
  }
  if (result.kind === 'unavailable') {
    return { label: strings.watchdogPillUnavailable, modifier: 'neutral' };
  }
  if (result.kind === 'error') {
    return { label: strings.watchdogPillError, modifier: 'fail' };
  }
  const { status } = result;
  if (status.reportedAt === null) {
    return { label: strings.watchdogPillNoReport, modifier: 'warn' };
  }
  if (status.stale) {
    return { label: strings.watchdogPillStale, modifier: 'warn' };
  }
  const down = status.targets.filter((target) => !target.ok).length;
  if (down > 0) {
    return { label: strings.watchdogPillDown({ count: down }), modifier: 'fail' };
  }
  return { label: strings.watchdogPillReporting, modifier: 'ok' };
}

function staleWarning(status: WatchdogStatus): string {
  const minutes = Math.floor(status.staleAfterSeconds / SECONDS_PER_MINUTE);
  // A missing or malformed window arrives as 0; never print "over 0 min".
  return minutes > 0
    ? strings.watchdogStaleWarning({ minutes })
    : strings.watchdogStaleWarningNoAge;
}

function lastReport({
  status,
  loadedAt,
}: {
  status: WatchdogStatus;
  loadedAt: number;
}): JSX.Element | string {
  if (status.reportedAt === null) {
    return strings.watchdogNever;
  }
  return (
    <>
      <time dateTime={status.reportedAt}>
        {formatRelativePast({ at: status.reportedAt, now: loadedAt })}
      </time>
      <span className="watchdog-card__absolute">
        {formatDateTimeZone({ timestamp: status.reportedAt })}
      </span>
    </>
  );
}

/**
 * External watchdog card: the latest report the Worker pushed to delivery-api. It loads
 * through its own hook, independent of readiness, and reloads quietly every `TICK_MS`
 * while visible and whenever the Overview tab or the browser tab becomes visible again.
 */
export function WatchdogStatusCard({
  result,
  loadedAt,
  reload,
  isActive,
  checks,
}: WatchdogStatusCardProps) {
  const checksByTarget = useMemo(() => checksByTargetId(checks), [checks]);
  const sectionRef = useRef<HTMLElement | null>(null);
  const reloadRef = useRef(reload);
  const wasActiveRef = useRef(isActive);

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

  // In-app tab switch back to Overview: one quiet reload on false-to-true only.
  useEffect(() => {
    const wasActive = wasActiveRef.current;
    wasActiveRef.current = isActive;
    if (isActive && !wasActive) {
      void reloadRef.current({ quiet: true });
    }
  }, [isActive]);

  // Browser tab returning to visible.
  useEffect(() => {
    function handleVisibility() {
      if (isSectionHidden(sectionRef.current)) {
        return;
      }
      void reloadRef.current({ quiet: true });
    }
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, []);

  const pill = pillFor(result);
  const status = result !== null && result.kind === 'ok' ? result.status : null;
  const neverReported = status !== null && status.reportedAt === null;
  const staleReport = status !== null && !neverReported && status.stale;
  const showTargets = status !== null && !neverReported && status.targets.length > 0;

  return (
    <section
      ref={sectionRef}
      className="status-card watchdog-card"
      aria-labelledby="watchdog-status-heading"
    >
      <div className="status-card__row">
        <h2 id="watchdog-status-heading" className="status-card__heading">
          {strings.watchdogHeading}
        </h2>
        <div role="status" className="status-card__summary">
          <span className={`status-card__pill status-card__pill--${pill.modifier}`}>
            {pill.label}
          </span>
        </div>
        <RefreshButton
          label={strings.watchdogRefresh}
          className="status-card__refresh"
          busy={result === null}
          onClick={() => {
            void reload({ quiet: false });
          }}
        />
      </div>
      {status !== null && (
        <div className="status-card__details">
          <dl className="status-card__facts">
            <div>
              <dt>{strings.watchdogLastReportLabel}</dt>
              <dd className={neverReported || staleReport ? 'status-card__stalled' : undefined}>
                {lastReport({ status, loadedAt })}
              </dd>
            </div>
          </dl>
        </div>
      )}
      {neverReported && <p className="status-card__warn">{strings.watchdogNeverWarning}</p>}
      {status !== null && (
        <>
          {staleReport && <p className="status-card__warn">{staleWarning(status)}</p>}
          {showTargets && (
            <dl
              className={`watchdog-card__targets${staleReport ? ' watchdog-card__targets--dated' : ''}`}
            >
              {status.targets.map((target) => {
                const facts = strings.watchdogTargetFacts({
                  httpStatus: target.httpStatus,
                  durationMs: target.durationMs,
                });
                const detailText = [facts, target.detail ?? '']
                  .filter((part) => part !== '')
                  .join(strings.separator);
                return (
                  <div key={target.id} className="watchdog-card__target">
                    <dt>
                      {renderTargetName(
                        watchdogTargetDisplay({ targetId: target.id, checksByTarget }),
                      )}
                    </dt>
                    <dd>
                      <span
                        className={`status-card__pill status-card__pill--${target.ok ? 'ok' : 'fail'}`}
                      >
                        {target.ok ? strings.watchdogTargetUp : strings.watchdogTargetDown}
                      </span>
                      {detailText !== '' && (
                        <span className="watchdog-card__detail">{detailText}</span>
                      )}
                    </dd>
                  </div>
                );
              })}
            </dl>
          )}
        </>
      )}
      {result !== null && result.kind === 'unavailable' && (
        <p className="status-card__muted">{strings.watchdogUnavailable}</p>
      )}
      {result !== null && result.kind === 'error' && (
        <p role="alert" className="status-card__error">
          {strings.watchdogError({ message: result.message })}
        </p>
      )}
    </section>
  );
}
