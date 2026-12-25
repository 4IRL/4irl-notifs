import { Fragment, useCallback, useEffect, useId, useRef, useState } from 'react';
import type { JSX } from 'react';

import { ApiError } from '../api/client';
import type {
  AttemptSummary,
  DeliveryApiClient,
  DeliveryState,
  DeliverySummary,
  HeldFailuresList,
} from '../api/deliveryClient';
import { useCompactTable } from '../hooks/useCompactTable';
import { useFocusRegistry } from '../hooks/useFocusRegistry';
import { useLatestRequest } from '../hooks/useLatestRequest';
import { strings } from '../strings';
import { ChoiceMenu } from './ChoiceMenu';
import { ConfirmButton } from './ConfirmButton';
import { revealFocusedControl } from './adminTableFocus';
import { deadReasonCopy } from './deadReasonCopy';
import { formatDateTimeZone, formatTimeOfDay } from './formatLocalTime';
import { LocalTime } from './LocalTime';
import { RefreshButton } from './RefreshButton';
import { ReleaseFailures } from './ReleaseFailures';
import { RowActionsMenu } from './RowActionsMenu';
import type { RowMenuItem } from './RowActionsMenu';
import { messageOf, withoutKey } from './rowState';
import { shortMessageId } from './shortMessageId';
import './adminTable.css';
import './DeliveryLog.css';

interface DeliveryLogProps {
  client: DeliveryApiClient;
  /** A counter: a change after mount asks for the Dead filter (the Overview "Dead deliveries" link). */
  deadFilterRequest?: number;
}

type AttemptsState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; attempts: AttemptSummary[] };

const HEADING_KEY = 'heading';
// The narrow layout folds Attempts and Last status into one column.
const COLUMN_COUNT_ROOMY = 7;
const COLUMN_COUNT_COMPACT = 6;
const DESTINATION_DELETED = 'destination_deleted';
const DESTINATION_PENDING_CODE = 'destination_pending';
const OPTED_OUT = 'opted_out';
const PERSONAL_NAME_PREFIX = '@personal_';

type LogFilter = DeliveryState | 'release_failed';

const RELEASE_FAILED = 'release_failed';

const FILTERS: { value: LogFilter; label: string }[] = [
  { value: 'dead', label: strings.deliveryLogFilterDead },
  { value: 'pending', label: strings.deliveryLogFilterPending },
  { value: 'parked', label: strings.deliveryLogFilterParked },
  { value: 'delivered', label: strings.deliveryLogFilterDelivered },
  { value: RELEASE_FAILED, label: strings.deliveryLogFilterReleaseFailed },
];

const DEAD_FILTER: LogFilter = 'dead';

function FunnelGlyph(): JSX.Element {
  return (
    <svg
      className="row-menu__glyph"
      viewBox="0 0 24 24"
      width="20"
      height="20"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M3 5h18l-7 8.5V20l-4-2v-4.5z"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinejoin="round"
        strokeLinecap="round"
      />
    </svg>
  );
}

const STATE_LABELS: Record<DeliveryState, string> = {
  dead: strings.deliveryStateDead,
  pending: strings.deliveryStatePending,
  parked: strings.deliveryStateParked,
  delivered: strings.deliveryStateDelivered,
};

// The pill's CSS modifier per state; parked uses the neutral pill (no `--parked` modifier).
const STATE_PILL_MODIFIERS: Record<DeliveryState, string> = {
  dead: 'dead',
  pending: 'pending',
  parked: 'neutral',
  delivered: 'delivered',
};

function spaced(text: string): string {
  return text.replaceAll('_', ' ');
}

/** The delivery's type label; an unknown runtime type falls back to its raw string. */
function deliveryTypeLabelOf(type: string): string {
  const labels: Partial<Record<string, string>> = strings.deliveryDestinationTypeLabels;
  return labels[type] ?? type;
}

function capitalised(text: string): string {
  const spacedText = spaced(text);
  return spacedText.charAt(0).toUpperCase() + spacedText.slice(1);
}

/** `@personal_12` renders as `#12`; an unparseable name falls back to itself. */
function personalEndpointLabel(name: string): string {
  const id = name.startsWith(PERSONAL_NAME_PREFIX) ? name.slice(PERSONAL_NAME_PREFIX.length) : '';
  return /^[1-9][0-9]*$/.test(id) ? strings.deliveryPersonalEndpoint({ id }) : name;
}

function formatClock(timestamp: string): string {
  return formatTimeOfDay({ timestamp, withSeconds: true });
}

interface DeliveryRowMenuProps {
  delivery: DeliverySummary;
  expanded: boolean;
  replayable: boolean;
  replayBlocked: boolean;
  replayBusy: boolean;
  /** Why Replay is unavailable, shown as the menu's first line. */
  note: string | null;
  error: string | undefined;
  registerControl: (params: { key: string; element: HTMLElement | null }) => void;
  onToggleAttempts: () => void;
  onReplay: () => void;
}

/**
 * The narrow layout's per-row menu: Show/Hide attempts and (for a replayable dead delivery)
 * Replay behind its confirm dialog. A blocked Replay stays in the menu, disabled, with the
 * reason as the menu's note. Kept apart from the table so the item list is built from props.
 */
function DeliveryRowMenu({
  delivery,
  expanded,
  replayable,
  replayBlocked,
  replayBusy,
  note,
  error,
  registerControl,
  onToggleAttempts,
  onReplay,
}: DeliveryRowMenuProps): JSX.Element {
  const { id } = delivery;
  const items: RowMenuItem[] = [
    {
      id: 'attempts',
      label: expanded ? strings.hideAttempts({ id }) : strings.showAttempts({ id }),
      onSelect: onToggleAttempts,
    },
  ];
  if (replayable) {
    items.push({
      id: 'replay',
      label: replayBusy ? strings.replayingDelivery : strings.replayDelivery({ id }),
      ariaLabel: replayBusy ? undefined : strings.replayDelivery({ id }),
      tone: 'primary',
      disabled: replayBusy || replayBlocked,
      confirm: {
        confirmLabel: strings.confirmReplayDelivery({ id }),
        cancelLabel: strings.cancelAction,
        cancelAriaLabel: strings.cancelActionNamed({ subject: strings.replayDelivery({ id }) }),
        notice:
          delivery.targetKind === 'broadcast'
            ? strings.replayBroadcastNotice
            : strings.replayDeliveryNotice,
        dialogTitle: strings.replayDeliveryDialogTitle,
        dialogItem: { label: strings.dialogItemDelivery, value: `${id}` },
        tone: 'primary',
        onConfirm: onReplay,
      },
    });
  }
  return (
    <RowActionsMenu
      rowLabel={strings.deliveryRowLabel({ id })}
      items={items}
      note={note}
      errors={error === undefined ? undefined : [error]}
      focusKeys={[`attempts:${id}`, `replay:${id}`]}
      registerControl={registerControl}
      busy={replayBusy}
    />
  );
}

/**
 * The Delivery Log section of the Activity tab. Mounted lazily by the tab
 * shell, it owns the state filter, the expanded attempts row and the per-row
 * replay flags; every load goes through the shared latest-request helper.
 */
export function DeliveryLog({ client, deadFilterRequest }: DeliveryLogProps): JSX.Element {
  const compact = useCompactTable();
  const hintId = useId();
  const blockedIdPrefix = useId();
  const [filter, setFilter] = useState<LogFilter>(DEAD_FILTER);
  const [deliveries, setDeliveries] = useState<DeliverySummary[]>([]);
  const [parkedTtlDays, setParkedTtlDays] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [attemptsState, setAttemptsState] = useState<AttemptsState>({ status: 'loading' });
  const [busyIds, setBusyIds] = useState<Record<number, true>>({});
  const [rowErrors, setRowErrors] = useState<Record<number, string>>({});
  // Rows whose replay just returned 409 destination_pending: they render the blocked Replay
  // until the next successful list load (default empty = the server snapshot rules).
  const [blockedIds, setBlockedIds] = useState<Record<number, true>>({});
  const [replayResult, setReplayResult] = useState<string | null>(null);
  // Release failures have their own state so a late response from the other source can never
  // change the loading, error or empty state of the current filter.
  const [failures, setFailures] = useState<HeldFailuresList | null>(null);
  const [failuresLoading, setFailuresLoading] = useState(false);
  const [failuresUnavailable, setFailuresUnavailable] = useState(false);

  // Dead-filter request (DD-8): the mount value is not an edge.
  const [seenDeadRequest, setSeenDeadRequest] = useState(deadFilterRequest);
  const [deadReloadPending, setDeadReloadPending] = useState(false);
  const deadReloadLatchRef = useRef(false);

  const busyRef = useRef(new Set<number>());
  const filterRef = useRef(filter);
  const { registerControl, requestFocus } = useFocusRegistry();
  const trackDeliveries = useLatestRequest();
  const trackAttempts = useLatestRequest();
  const trackFailures = useLatestRequest();

  const loadDeliveries = useCallback(
    (state: DeliveryState): Promise<void> =>
      trackDeliveries(client.listDeliveries({ state })).then((outcome) => {
        if (outcome.stale) {
          return;
        }
        if (outcome.ok) {
          setDeliveries(outcome.value.deliveries);
          setParkedTtlDays(outcome.value.parkedTtlDays);
          setBlockedIds({});
          setRowErrors({});
          setError(null);
        } else {
          setDeliveries([]);
          setError(messageOf({ rejection: outcome.error, fallback: strings.deliveryLogLoadError }));
        }
        setLoading(false);
      }),
    [client, trackDeliveries],
  );

  const loadFailures = useCallback(
    (): Promise<void> =>
      trackFailures(client.listHeldFailures()).then((outcome) => {
        if (outcome.stale) {
          return;
        }
        if (outcome.ok) {
          setFailures(outcome.value);
          setFailuresUnavailable(false);
        } else {
          setFailures(null);
          setFailuresUnavailable(true);
        }
        setFailuresLoading(false);
      }),
    [client, trackFailures],
  );

  // Initial load, and a reload whenever the filter changes.
  useEffect(() => {
    filterRef.current = filter;
    if (filter === RELEASE_FAILED) {
      void loadFailures();
    } else {
      void loadDeliveries(filter);
    }
  }, [filter, loadDeliveries, loadFailures]);

  // Adjust state during render (setStates only). It deliberately does not supersede in-flight
  // attempts/failures loads: on the Dead filter a late result of either is invisible (DD-20).
  if (deadFilterRequest !== seenDeadRequest) {
    setSeenDeadRequest(deadFilterRequest);
    setExpandedId(null);
    setReplayResult(null);
    setLoading(true);
    if (filter !== DEAD_FILTER) {
      setFilter(DEAD_FILTER);
    } else {
      setDeadReloadPending(true);
    }
  }

  // The already-Dead reload (DD-19). The reset is scheduled before the load so a synchronous
  // throw from the load cannot strand the latch or the pending flag (DD-29).
  useEffect(() => {
    if (!deadReloadPending || deadReloadLatchRef.current) {
      return;
    }
    deadReloadLatchRef.current = true;
    void Promise.resolve().then(() => {
      deadReloadLatchRef.current = false;
      setDeadReloadPending(false);
    });
    void loadDeliveries('dead');
  }, [deadReloadPending, loadDeliveries]);

  function beginFailuresLoad() {
    // Supersede any deliveries load, and show only the loading text until the newest settles.
    void trackDeliveries(Promise.resolve());
    setFailures(null);
    setFailuresUnavailable(false);
    setFailuresLoading(true);
  }

  function collapseAttempts() {
    // Supersede any attempts load still in flight for the row being collapsed.
    void trackAttempts(Promise.resolve());
    setExpandedId(null);
  }

  function startReload() {
    collapseAttempts();
    setReplayResult(null);
    if (filter === RELEASE_FAILED) {
      beginFailuresLoad();
      void loadFailures();
      return;
    }
    void trackFailures(Promise.resolve());
    setLoading(true);
    void loadDeliveries(filter);
  }

  function selectFilter(next: LogFilter) {
    if (next === filter) {
      return;
    }
    collapseAttempts();
    setReplayResult(null);
    if (next === RELEASE_FAILED) {
      beginFailuresLoad();
    } else {
      void trackFailures(Promise.resolve());
      setLoading(true);
    }
    setFilter(next);
  }

  function toggleAttempts(id: number) {
    if (expandedId === id) {
      collapseAttempts();
      return;
    }
    setExpandedId(id);
    setAttemptsState({ status: 'loading' });
    void trackAttempts(client.listAttempts({ deliveryId: id })).then((outcome) => {
      if (outcome.stale) {
        return;
      }
      if (outcome.ok) {
        setAttemptsState({ status: 'ready', attempts: outcome.value });
      } else {
        setAttemptsState({
          status: 'error',
          message: messageOf({ rejection: outcome.error, fallback: strings.attemptsLoadError }),
        });
      }
    });
  }

  function handleReplay(id: number) {
    if (busyRef.current.has(id)) {
      return;
    }
    busyRef.current.add(id);
    const startedOn = filterRef.current;
    setBusyIds((current) => ({ ...current, [id]: true }));
    setRowErrors((current) => withoutKey({ record: current, key: id }));
    const index = deliveries.findIndex((delivery) => delivery.id === id);
    const neighbour = deliveries[index + 1] ?? deliveries[index - 1];
    client
      .replayDelivery({ deliveryId: id })
      .then((replayed) => {
        setDeliveries((current) => current.filter((delivery) => delivery.id !== id));
        setExpandedId((current) => (current === id ? null : current));
        // Only the chip the replay started on shows its result and takes focus.
        if (filterRef.current === startedOn) {
          setReplayResult(
            strings.replayQueued({
              next: replayed.nextAttemptAt === null ? null : formatClock(replayed.nextAttemptAt),
            }),
          );
          requestFocus(neighbour === undefined ? HEADING_KEY : `attempts:${neighbour.id}`);
        }
        // Reload through the tracked loader so the newest response wins: an
        // earlier in-flight reload can no longer re-insert the replayed row. The
        // failures view has no replayed rows, so it reloads when re-entered.
        const current = filterRef.current;
        if (current !== RELEASE_FAILED) {
          void loadDeliveries(current);
        }
      })
      .catch((rejection: unknown) => {
        setRowErrors((current) => ({
          ...current,
          [id]: messageOf({ rejection, fallback: strings.genericError }),
        }));
        if (rejection instanceof ApiError && rejection.code === DESTINATION_PENDING_CODE) {
          setBlockedIds((current) => ({ ...current, [id]: true }));
          requestFocus(`replay:${id}`);
        }
      })
      .finally(() => {
        busyRef.current.delete(id);
        setBusyIds((current) => withoutKey({ record: current, key: id }));
      });
  }

  function renderAttempts(delivery: DeliverySummary): JSX.Element {
    if (attemptsState.status === 'loading') {
      return <p className="delivery-log__status">{strings.attemptsLoading}</p>;
    }
    if (attemptsState.status === 'error') {
      return (
        <p role="alert" className="delivery-log__status">
          {attemptsState.message}
        </p>
      );
    }
    if (attemptsState.attempts.length === 0) {
      return <p className="delivery-log__status">{strings.attemptsEmpty}</p>;
    }
    return (
      <table
        className="delivery-log__attempts"
        aria-label={strings.attemptsTableLabel({ id: delivery.id })}
      >
        <thead>
          <tr>
            <th scope="col">{strings.columnAttemptNumber}</th>
            <th scope="col">{strings.columnAttemptOutcome}</th>
            <th scope="col">{strings.columnAttemptStatus}</th>
            <th scope="col">{strings.columnAttemptLatency}</th>
            <th scope="col">{strings.columnAttemptStarted}</th>
            <th scope="col">{strings.columnAttemptDetail}</th>
          </tr>
        </thead>
        <tbody>
          {attemptsState.attempts.map((attempt) => (
            <tr key={attempt.attemptNumber}>
              <td>{attempt.attemptNumber}</td>
              <td>
                <span className="delivery-log__pill delivery-log__pill--neutral">
                  {capitalised(attempt.outcome)}
                </span>
              </td>
              <td className="delivery-log__mono">{attempt.statusCode ?? strings.noValue}</td>
              <td className="delivery-log__mono">
                {strings.attemptLatency({ ms: attempt.latencyMs })}
              </td>
              <td className="delivery-log__mono">
                <LocalTime timestamp={attempt.startedAt} format="timeOfDaySeconds" />
              </td>
              <td className="delivery-log__mono delivery-log__wrap">
                {attempt.error !== null && <div>{attempt.error}</div>}
                {attempt.responseSnippet !== null && (
                  <pre className="delivery-log__snippet">{attempt.responseSnippet}</pre>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    );
  }

  const releaseFailedActive = filter === RELEASE_FAILED;
  const showTable = !releaseFailedActive && !loading && deliveries.length > 0;

  return (
    <section className="delivery-log" aria-labelledby="delivery-log-heading">
      <div className="delivery-log__head">
        <h2
          id="delivery-log-heading"
          tabIndex={-1}
          ref={(element) => registerControl({ key: HEADING_KEY, element })}
        >
          {strings.deliveryLogHeading}
        </h2>
        {!compact && (
          <div
            className="delivery-log__filters"
            role="group"
            aria-label={strings.deliveryLogFilterLabel}
          >
            {FILTERS.map(({ value, label }) => (
              <button
                key={value}
                type="button"
                className="delivery-log__button"
                aria-pressed={filter === value}
                onClick={() => selectFilter(value)}
              >
                {label}
              </button>
            ))}
          </div>
        )}
        <RefreshButton
          label={strings.deliveryLogRefresh}
          className="delivery-log__button"
          busy={releaseFailedActive ? failuresLoading : loading}
          onClick={startReload}
        />
        {compact && (
          <ChoiceMenu
            label={strings.deliveryLogFiltersMenu}
            choices={FILTERS}
            value={filter}
            onSelect={selectFilter}
            active={filter !== DEAD_FILTER}
            describedById={hintId}
            icon={<FunnelGlyph />}
          />
        )}
      </div>
      <p id={hintId} className="delivery-log__hint">
        {filter === RELEASE_FAILED ? (
          strings.releaseFailuresHint
        ) : (
          <>
            {strings.deliveryLogHint({ state: filter })}
            {filter === 'dead' && ` ${strings.deliveryLogReplayHint}`}
            {filter === 'parked' && ` ${strings.deliveryLogParkedHint({ ttlDays: parkedTtlDays })}`}
          </>
        )}
      </p>
      <p role="status" className="delivery-log__result">
        {replayResult}
      </p>
      {releaseFailedActive && (
        <ReleaseFailures
          loading={failuresLoading}
          unavailable={failuresUnavailable}
          failures={failures}
        />
      )}
      {!releaseFailedActive && loading && (
        <p className="delivery-log__status">{strings.deliveryLogLoading}</p>
      )}
      {!releaseFailedActive && !loading && error !== null && (
        <p role="alert" className="delivery-log__status">
          {error}
        </p>
      )}
      {!releaseFailedActive && !loading && error === null && deliveries.length === 0 && (
        <p className="delivery-log__status">{strings.deliveryLogEmpty({ state: filter })}</p>
      )}
      {showTable && (
        <div
          className="admin-table__scroll delivery-log__scroll"
          onFocus={revealFocusedControl}
          role="group"
          aria-labelledby="delivery-log-heading"
          tabIndex={0}
        >
          <table className="admin-table delivery-log__table">
            <thead>
              <tr>
                <th scope="col">{strings.columnLogState}</th>
                <th scope="col">{strings.columnLogAppChannel}</th>
                <th scope="col" className="admin-table__fill">
                  {strings.columnLogDestination}
                </th>
                {compact ? (
                  <th scope="col">{strings.columnLogAttemptsStatus}</th>
                ) : (
                  <>
                    <th scope="col">{strings.columnLogAttempts}</th>
                    <th scope="col">{strings.columnLogLastStatus}</th>
                  </>
                )}
                <th scope="col">{strings.columnLogUpdated}</th>
                <th
                  scope="col"
                  className={`admin-table__actions${compact ? ' admin-table__kebab' : ''}`}
                  aria-label={strings.columnLogActions}
                />
              </tr>
            </thead>
            <tbody>
              {deliveries.map((delivery) => {
                const { id } = delivery;
                const expanded = expandedId === id;
                const rowError = rowErrors[id];
                const replayable =
                  delivery.state === 'dead' &&
                  delivery.deadReason !== DESTINATION_DELETED &&
                  delivery.deadReason !== OPTED_OUT;
                const replayBlocked =
                  replayable && (delivery.destinationPending || blockedIds[id] === true);
                const blockedId = `${blockedIdPrefix}-${id}`;
                const optedOut = delivery.state === 'dead' && delivery.deadReason === OPTED_OUT;
                const replayBusy = busyIds[id] === true;
                // Why Replay is unavailable: under the buttons on a roomy screen, the menu's
                // first line on a narrow one.
                const unavailableNote = replayBlocked
                  ? strings.replayNeedsDestinationUrl
                  : optedOut
                    ? strings.personOptedOut
                    : null;
                return (
                  <Fragment key={id}>
                    <tr>
                      <td>
                        <span
                          className={`delivery-log__pill delivery-log__pill--${STATE_PILL_MODIFIERS[delivery.state]}`}
                        >
                          {STATE_LABELS[delivery.state]}
                        </span>
                        {delivery.state === 'parked' && delivery.parkedUntil !== null && (
                          <span className="delivery-log__sub">
                            {strings.parkedExpires({
                              at: formatDateTimeZone({ timestamp: delivery.parkedUntil }),
                            })}
                          </span>
                        )}
                        {delivery.deadReason !== null && (
                          <span className="delivery-log__sub delivery-log__reason">
                            {deadReasonCopy({ reason: delivery.deadReason })}
                          </span>
                        )}
                      </td>
                      <td>
                        <span className="delivery-log__mono">{delivery.appId}</span>
                        {strings.separator}
                        <span className="delivery-log__mono">{delivery.channel}</span>
                        <span className="delivery-log__sub delivery-log__mono">
                          {strings.deliveryMessageId({ id: shortMessageId(delivery.messageId) })}
                        </span>
                      </td>
                      <td className="admin-table__fill">
                        {delivery.targetKind === 'personal' ? (
                          <>
                            <span className="delivery-log__pill delivery-log__pill--neutral">
                              {strings.deliveryPersonalPill}
                            </span>{' '}
                            <span className="delivery-log__mono">
                              {personalEndpointLabel(delivery.destination)}
                            </span>
                            <span className="delivery-log__sub">
                              {strings.deliveryPersonalSub({
                                type: deliveryTypeLabelOf(delivery.destinationType),
                                hash: delivery.personHash,
                              })}
                            </span>
                          </>
                        ) : delivery.targetKind === 'broadcast' ? (
                          <>
                            <span className="delivery-log__pill delivery-log__pill--neutral">
                              {strings.deliveryBroadcastPill}
                            </span>{' '}
                            <span className="delivery-log__mono">{delivery.destination}</span>
                            <span className="delivery-log__sub">
                              {strings.deliveryBroadcastSub}
                            </span>
                          </>
                        ) : (
                          <>
                            <span className="delivery-log__name">{delivery.destination}</span>
                            <span className="delivery-log__sub">{delivery.destinationType}</span>
                          </>
                        )}
                      </td>
                      {compact ? (
                        <td className="delivery-log__mono">
                          {delivery.attemptCount}
                          {strings.separator}
                          {delivery.lastStatusCode ?? strings.noValue}
                        </td>
                      ) : (
                        <>
                          <td>{delivery.attemptCount}</td>
                          <td className="delivery-log__mono">
                            {delivery.lastStatusCode ?? strings.noValue}
                          </td>
                        </>
                      )}
                      <td className="delivery-log__mono">
                        <LocalTime timestamp={delivery.updatedAt} />
                      </td>
                      {compact ? (
                        <td className="admin-table__actions admin-table__kebab">
                          <DeliveryRowMenu
                            delivery={delivery}
                            expanded={expanded}
                            replayable={replayable}
                            replayBlocked={replayBlocked}
                            replayBusy={replayBusy}
                            note={unavailableNote}
                            error={rowError}
                            registerControl={registerControl}
                            onToggleAttempts={() => toggleAttempts(id)}
                            onReplay={() => handleReplay(id)}
                          />
                        </td>
                      ) : (
                        <td className="admin-table__actions">
                          <div className="delivery-log__actions">
                            <button
                              ref={(element) => registerControl({ key: `attempts:${id}`, element })}
                              type="button"
                              className="delivery-log__button"
                              aria-expanded={expanded}
                              onClick={() => toggleAttempts(id)}
                            >
                              {expanded
                                ? strings.hideAttempts({ id })
                                : strings.showAttempts({ id })}
                            </button>
                            {replayable && (
                              <ConfirmButton
                                triggerLabel={strings.replayDelivery({ id })}
                                confirmLabel={strings.confirmReplayDelivery({ id })}
                                dismissAriaLabel={strings.cancelActionNamed({
                                  subject: strings.replayDelivery({ id }),
                                })}
                                dialogTitle={strings.replayDeliveryDialogTitle}
                                dialogItem={{ label: strings.dialogItemDelivery, value: `${id}` }}
                                tone="primary"
                                confirmNotice={
                                  delivery.targetKind === 'broadcast'
                                    ? strings.replayBroadcastNotice
                                    : strings.replayDeliveryNotice
                                }
                                className="delivery-log__button"
                                busy={busyIds[id] === true}
                                busyLabel={strings.replayingDelivery}
                                blocked={replayBlocked}
                                blockedDescribedBy={blockedId}
                                registerTrigger={(element) =>
                                  registerControl({ key: `replay:${id}`, element })
                                }
                                onConfirm={() => handleReplay(id)}
                              />
                            )}
                            {replayBlocked && (
                              <span id={blockedId} className="delivery-log__sub">
                                {strings.replayNeedsDestinationUrl}
                              </span>
                            )}
                            {optedOut && (
                              <span className="delivery-log__sub">{strings.personOptedOut}</span>
                            )}
                          </div>
                          {rowError !== undefined && (
                            <p role="alert" className="delivery-log__row-error">
                              {rowError}
                            </p>
                          )}
                        </td>
                      )}
                    </tr>
                    {expanded && (
                      <tr>
                        <td
                          colSpan={compact ? COLUMN_COUNT_COMPACT : COLUMN_COUNT_ROOMY}
                          className="destinations__reveal-cell"
                        >
                          <div className="destinations__reveal-row">
                            <div className="delivery-log__inset">{renderAttempts(delivery)}</div>
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
