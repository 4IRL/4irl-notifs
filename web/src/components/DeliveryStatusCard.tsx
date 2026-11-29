import { useId } from 'react';
import type { JSX } from 'react';

import type { HeartbeatCheckerStatus, ReadinessResult } from '../api/deliveryClient';
import { heldTotal } from '../heldCounts';
import type { HeldCounts } from '../heldCounts';
import { strings } from '../strings';
import { formatRelativePast } from './formatRelative';
import { formatDateTimeZone } from './formatLocalTime';
import { RefreshButton } from './RefreshButton';
import './DeliveryStatusCard.css';
import './visuallyHidden.css';

interface DeliveryStatusCardProps {
  /** The shared readiness result; null while a check is in flight. */
  result: ReadinessResult | null;
  /** When `result` was fetched; "last run" is relative to it, not to render time. */
  loadedAt: number;
  /** Clears and reloads the shared readiness result. */
  onReload: () => void;
  /** The App-level held snapshot, shared with the Apps tables. */
  held: HeldCounts;
  /** Re-fetches the held snapshot; called alongside the readiness reload. */
  onRefreshHeld: () => void;
}

/** A held-row value: the count when ready, else the loading or unavailable text. */
function heldValue({ held, count }: { held: HeldCounts; count: number }): JSX.Element | string {
  if (held.status === 'loading') {
    return strings.deliveryStatusChecking;
  }
  if (held.status === 'unavailable') {
    return (
      <>
        {strings.noValue}
        <span className="visually-hidden">{strings.heldUnavailableHidden}</span>
      </>
    );
  }
  return String(count);
}

function pillFor(result: ReadinessResult | null): { label: string; modifier: string } {
  if (result === null) {
    return { label: strings.deliveryStatusChecking, modifier: 'neutral' };
  }
  switch (result.kind) {
    case 'ok':
      return { label: strings.deliveryStatusReady, modifier: 'ok' };
    case 'schema_mismatch':
      return { label: strings.deliveryStatusSchemaMismatch, modifier: 'fail' };
    case 'unavailable':
      return { label: strings.deliveryStatusUnavailable, modifier: 'fail' };
    default:
      return { label: strings.deliveryStatusUnreachable, modifier: 'fail' };
  }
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

/**
 * delivery-api readiness card. The readiness result is loaded once by the
 * App-level `useReadiness`; only the manual Refresh reloads. A delivery-api
 * outage is rendered here only and never touches the shared provisioning
 * error banner.
 */
export function DeliveryStatusCard({
  result,
  loadedAt,
  onReload,
  held,
  onRefreshHeld,
}: DeliveryStatusCardProps) {
  const heldHintId = useId();
  const unassignedHintId = useId();
  const heldCount = heldTotal(held);
  const unassignedCount = held.status === 'ready' ? held.unassignedTotal : 0;
  const showHeldHint = held.status === 'ready' && heldCount > 0;
  const showUnassignedHint = held.status === 'ready' && unassignedCount > 0;
  // null means a check is in flight.
  const checking = result === null;
  const pill = pillFor(result);
  const hasSchema = result !== null && (result.kind === 'ok' || result.kind === 'schema_mismatch');

  return (
    <section className="status-card" aria-labelledby="delivery-status-heading">
      <div className="status-card__row">
        <h2 id="delivery-status-heading" className="status-card__heading">
          {strings.deliveryStatusHeading}
        </h2>
        <div role="status" className="status-card__summary">
          <span className={`status-card__pill status-card__pill--${pill.modifier}`}>
            {pill.label}
          </span>
        </div>
        <RefreshButton
          label={strings.deliveryStatusRefresh}
          className="status-card__refresh"
          busy={checking}
          onClick={() => {
            onReload();
            onRefreshHeld();
          }}
        />
      </div>
      {/* Own row below the pill + Refresh so a narrow screen never wraps those two apart. */}
      <div aria-live="polite" className="status-card__details">
        {hasSchema && (
          <dl className="status-card__facts">
            <div>
              <dt>{strings.deliveryStatusSchemaLabel}</dt>
              <dd>
                {strings.deliveryStatusSchemaValue({
                  current: result.schemaVersion,
                  expected: result.expectedSchemaVersion,
                })}
              </dd>
            </div>
            <div>
              <dt>{strings.deliveryStatusMigrationLabel}</dt>
              <dd>
                {result.lastMigrationFailure === null
                  ? strings.deliveryStatusNone
                  : strings.deliveryStatusFailureValue({
                      version: result.lastMigrationFailure.version,
                      failedAt: formatDateTimeZone({
                        timestamp: result.lastMigrationFailure.failedAt,
                      }),
                    })}
              </dd>
            </div>
            <div>
              <dt>{strings.heartbeatCheckerLabel}</dt>
              <dd className={result.heartbeatChecker.stale ? 'status-card__stalled' : undefined}>
                {heartbeatCheckerFact({ checker: result.heartbeatChecker, now: loadedAt })}
              </dd>
            </div>
          </dl>
        )}
        {result !== null && result.kind === 'unavailable' && (
          <dl className="status-card__facts">
            <div>
              <dt>{strings.deliveryStatusSchemaLabel}</dt>
              <dd>{strings.noValue}</dd>
            </div>
          </dl>
        )}
      </div>
      <dl className="status-card__facts status-card__held">
        <div>
          <dt>{strings.heldMessagesLabel}</dt>
          <dd aria-describedby={showHeldHint ? heldHintId : undefined}>
            {heldValue({ held, count: heldCount })}
          </dd>
        </div>
        <div>
          <dt>{strings.unassignedAlertsLabel}</dt>
          <dd aria-describedby={showUnassignedHint ? unassignedHintId : undefined}>
            {heldValue({ held, count: unassignedCount })}
          </dd>
        </div>
      </dl>
      {showHeldHint && (
        <p id={heldHintId} className="status-card__hint">
          {strings.heldMessagesHint}
        </p>
      )}
      {showUnassignedHint && (
        <p id={unassignedHintId} className="status-card__hint">
          {strings.unassignedAlertsHint}
        </p>
      )}
      {hasSchema && result.heartbeatChecker.stale && (
        <p className="status-card__warn">{strings.heartbeatCheckerStalledWarning}</p>
      )}
      {result !== null && result.kind === 'ok' && result.lastMigrationFailure !== null && (
        <p className="status-card__warn">
          {strings.deliveryStatusFailedNewerLead({ version: result.lastMigrationFailure.version })}
          <span className="status-card__mono">{result.lastMigrationFailure.error}</span>
          {strings.deliveryStatusFailedNewerTail({ schemaVersion: result.schemaVersion })}
        </p>
      )}
      {result !== null && result.kind === 'schema_mismatch' && (
        <p role="alert" className="status-card__error">
          {result.lastMigrationFailure === null ? (
            strings.deliveryStatusMismatchNoFailure
          ) : (
            <>
              {strings.deliveryStatusMismatchLead({ version: result.lastMigrationFailure.version })}
              <span className="status-card__mono">{result.lastMigrationFailure.error}</span>
              {strings.deliveryStatusMismatchTail}
            </>
          )}
        </p>
      )}
      {result !== null && result.kind === 'unavailable' && (
        <p role="alert" className="status-card__error">
          {strings.deliveryStatusUnavailableDetail}
        </p>
      )}
      {result !== null && result.kind === 'unreachable' && (
        <p role="alert" className="status-card__error">
          {strings.deliveryStatusUnreachableDetail({ message: result.message })}
        </p>
      )}
    </section>
  );
}
