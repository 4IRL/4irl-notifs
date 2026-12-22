import { Fragment, useEffect, useRef } from 'react';
import type { JSX } from 'react';

import type { DestinationSummary } from '../api/deliveryClient';
import { useCompactTable } from '../hooks/useCompactTable';
import { strings } from '../strings';
import { actorLabel } from './actorLabel';
import { hasUnreadableSecrets } from './destinationFields';
import { targetLabelOf } from './destinationTarget';
import { formatDateTimeZone } from './formatLocalTime';
import { formatRelativePast } from './formatRelative';
import { OwnerBadge } from './OwnerBadge';
import { classifyOwner, ownerInlineNoteOf, ownerInlineNoteToneOf, ownerNoteOf } from './ownership';
import { RowActionsMenu } from './RowActionsMenu';
import type { RowMenuItem } from './RowActionsMenu';
import { destinationActionLabels } from './rowActionLabels';
import { revealFocusedControl } from './adminTableFocus';
import { canSetUrlOf, deleteConfirmNotice } from './waitingDestinations';
import './adminTable.css';
import './DestinationsTable.css';
import './DestinationFingerprint.css';
import './visuallyHidden.css';

/** Mutating actions that carry a per-row busy flag. */
export type DestinationAction =
  'test' | 'toggle' | 'delete' | 'save' | 'rotate' | 'fill' | 'kind' | 'share';

/** Outcome of a send-test, shown under the row actions. */
export type TestResult =
  | { kind: 'delivery'; state: string; statusCode: number | null; deadReason: string | null }
  | { kind: 'none' }
  | { kind: 'error'; message: string };

/** A signing secret shown exactly once, keyed by destination name in the owner. */
export interface SecretRevealState {
  secret: string;
  /** RFC3339 expiry of the previous secret after a rotation; null for a fresh add. */
  previousExpiresAt: string | null;
  source: 'add' | 'rotate' | 'fill';
  /** A fill of a disabled row: the reveal also says the row stays disabled. */
  disabled?: boolean;
}

interface DestinationsTableProps {
  destinations: DestinationSummary[];
  /** The destination whose edit dialog is open: its reveal renders in the dialog, not the row. */
  editingName: string | null;
  isBusy: (params: { action: DestinationAction; name: string }) => boolean;
  rowErrors: Record<string, string>;
  testResults: Record<string, TestResult>;
  reveals: Record<string, SecretRevealState>;
  /** Epoch ms the relative "last changed" times are measured against (ticks in the owner). */
  now: number;
  /** Registers a focusable control under a key so the owner can move focus to it. */
  registerControl: (params: { key: string; element: HTMLElement | null }) => void;
  /** Opens the edit dialog for the destination. */
  onEdit: (name: string) => void;
  /** Opens the Set URL / Replace URL dialog; `openerKey` is the focus key of the trigger. */
  onFillUrl: (params: { name: string; openerKey: string }) => void;
  onSendTest: (name: string) => void;
  onSetEnabled: (params: { name: string; enabled: boolean }) => void;
  onDelete: (name: string) => void;
  onDismissReveal: (name: string) => void;
  /** The last reload failed: Fingerprint and Shared with read Unavailable on every row. */
  stale: boolean;
}

// The reveal row spans every column of the layout in use, Actions included: the column list plus
// one for Actions. Roomy: Name, Owner, Kind, Target, Fingerprint, Shared with, Status, Actions;
// the narrow layout drops only Owner (the owner badge sits under the name) and keeps Kind as its
// own column, since a kind line under the name made every row taller. The history line likewise
// becomes its own Last changed column there; roomy keeps it under the Status pill and has no such
// column. Narrow puts Fingerprint right after Status so shared rows are easy to match.
type DestinationColumn =
  | 'name'
  | 'owner'
  | 'alsoUsableBy'
  | 'kind'
  | 'target'
  | 'fingerprint'
  | 'sharedWith'
  | 'status'
  | 'history'
  | 'filledBy';

// Roomy layout: the table's natural order.
const WIDE_COLUMNS: DestinationColumn[] = [
  'name',
  'owner',
  'alsoUsableBy',
  'kind',
  'target',
  'fingerprint',
  'sharedWith',
  'status',
  'filledBy',
];
// Narrow layout: identity and state first, so the first screen shows what the row is. No Owner
// column here: the owner badge sits under the name in the first cell, in view without scrolling.
const COMPACT_COLUMNS: DestinationColumn[] = [
  'name',
  'kind',
  'status',
  'fingerprint',
  'history',
  'target',
  'sharedWith',
  'filledBy',
  'alsoUsableBy',
];

const MAX_ALSO_USABLE_CHIPS = 2;

/** One line: up to two chips of the apps the operator also lets use the row, then "+N". */
function AlsoUsableByCell({ destination }: { destination: DestinationSummary }): JSX.Element {
  const apps = destination.sharedApps;
  if (apps.length === 0) {
    return (
      <DashWithReason
        reason={
          classifyOwner(destination).kind === 'operator'
            ? strings.alsoUsableByEveryApp
            : strings.alsoUsableByNotShared
        }
      />
    );
  }
  const shown = apps.slice(0, MAX_ALSO_USABLE_CHIPS);
  const hidden = apps.slice(MAX_ALSO_USABLE_CHIPS);
  return (
    <ul
      className="also-usable__list"
      role="list"
      aria-label={strings.alsoUsableByListLabel({ apps })}
    >
      {shown.map((app) => (
        <li key={app}>
          <span className="owner-badge owner-badge--shared" title={app}>
            {app}
          </span>
        </li>
      ))}
      {hidden.length > 0 && (
        <li>
          <span
            className="destinations__pill destinations__pill--neutral"
            title={hidden.join(', ')}
          >
            {strings.alsoUsableByMore({ count: hidden.length })}
          </span>
        </li>
      )}
    </ul>
  );
}

/** A dash for "no value", with the reason as screen-reader-only text. */
function DashWithReason({ reason }: { reason: string }): JSX.Element {
  return (
    <span className="destinations__dash">
      <span aria-hidden="true">—</span>
      <span className="visually-hidden">{reason}</span>
    </span>
  );
}

/** Why a row has no fingerprint: no URL to fingerprint, or one that could not be read. */
function noFingerprintReason(destination: DestinationSummary): string {
  if (hasUnreadableSecrets(destination.secrets)) {
    return strings.destinationSharedUnavailable;
  }
  return destination.pending || destination.type === 'ntfy'
    ? strings.destinationNoUrl
    : strings.destinationSharedUnavailable;
}

function FingerprintCell({
  destination,
  stale,
}: {
  destination: DestinationSummary;
  stale: boolean;
}): JSX.Element {
  if (stale) {
    return <DashWithReason reason={strings.destinationSharedUnavailable} />;
  }
  if (destination.fingerprint === null) {
    return <DashWithReason reason={noFingerprintReason(destination)} />;
  }
  return (
    <span className="destinations__fingerprint" translate="no">
      {destination.fingerprint}
    </span>
  );
}

function SharedWithCell({
  destination,
  stale,
}: {
  destination: DestinationSummary;
  stale: boolean;
}): JSX.Element {
  const { sharedWith, fingerprint } = destination;
  if (stale) {
    return <DashWithReason reason={strings.destinationSharedUnavailable} />;
  }
  if (sharedWith === null) {
    if (fingerprint !== null) {
      return (
        <span className="destinations__pill destinations__pill--warn">
          {strings.destinationSharedUnavailable}
        </span>
      );
    }
    return <DashWithReason reason={noFingerprintReason(destination)} />;
  }
  if (sharedWith.length === 0) {
    return <span className="destinations__sub">{strings.destinationNotShared}</span>;
  }
  return (
    <ul className="destinations__shared-list" role="list">
      {sharedWith.map((entry, index) => (
        <li key={`${entry.source}:${entry.name}:${index}`} className="destinations__shared-item">
          <span className="destinations__shared-name">{entry.name}</span>
          {entry.source === 'personal' && (
            <span className="destinations__pill destinations__pill--neutral">
              {strings.destinationSharedPersonal}
            </span>
          )}
          {!entry.enabled && (
            <span className="destinations__pill destinations__pill--neutral">
              {strings.destinationSharedDisabled}
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

function stateLabel(state: string): { label: string; modifier: string } {
  switch (state) {
    case 'delivered':
      return { label: strings.testStateDelivered, modifier: 'ok' };
    case 'pending':
      return { label: strings.testStatePending, modifier: 'neutral' };
    case 'dead':
      return { label: strings.testStateDead, modifier: 'fail' };
    default:
      return { label: state, modifier: 'neutral' };
  }
}

/**
 * Who changed the row and when, who disabled it, and whether the app set its URL. Always renders
 * the last-changed line (an unknown actor reads "unknown"), so history never silently vanishes.
 */
function HistoryLines({
  destination,
  now,
  className,
}: {
  destination: DestinationSummary;
  now: number;
  className: string;
}): JSX.Element {
  const changed = strings.destinationLastChanged({
    by: actorLabel(destination.lastChangedBy),
    when: formatRelativePast({ at: destination.lastChangedAt, now }),
  });
  return (
    <>
      {!destination.enabled && (
        <span className={className}>
          {strings.destinationDisabledBy({ by: actorLabel(destination.disabledBy) })}
        </span>
      )}
      <span className={className}>
        {destination.filledBy === 'app' && `${strings.destinationUrlSetByApp} `}
        <time
          dateTime={destination.lastChangedAt}
          title={formatDateTimeZone({ timestamp: destination.lastChangedAt })}
        >
          {changed}
        </time>
      </span>
    </>
  );
}

function TestResultLine({ result }: { result: TestResult | undefined }): JSX.Element {
  let content: JSX.Element | null = null;
  if (result?.kind === 'delivery') {
    const pill = stateLabel(result.state);
    let detail: string | null = null;
    if (result.statusCode !== null) {
      detail = strings.testHttpStatus({ code: result.statusCode });
    } else if (result.state === 'dead') {
      detail = result.deadReason;
    }
    content = (
      <>
        <span className={`destinations__pill destinations__pill--${pill.modifier}`}>
          {pill.label}
        </span>
        {detail !== null && <span>{detail}</span>}
      </>
    );
  } else if (result?.kind === 'none') {
    content = <span>{strings.testNoDelivery}</span>;
  }
  return (
    <>
      {/* Always rendered, text-only changes, so assistive tech announces the result. */}
      <div role="status" aria-live="polite" className="destinations__result">
        {content}
      </div>
      {result?.kind === 'error' && (
        <p role="alert" className="destinations__row-error">
          {result.message}
        </p>
      )}
    </>
  );
}

export function RevealBox({
  name,
  reveal,
  onDismiss,
}: {
  name: string;
  reveal: SecretRevealState;
  onDismiss: () => void;
}): JSX.Element {
  const containerRef = useRef<HTMLDivElement | null>(null);

  // The container takes focus whenever a (new) secret appears.
  useEffect(() => {
    containerRef.current?.focus();
  }, [reveal.secret]);

  return (
    <div ref={containerRef} tabIndex={-1} className="destinations__reveal" role="status">
      <p>
        {reveal.source === 'rotate'
          ? strings.revealLeadNew({ name })
          : reveal.source === 'fill'
            ? strings.revealLeadFilled({ name })
            : strings.revealLeadAdded({ name })}
      </p>
      <p className="destinations__secret">{reveal.secret}</p>
      {reveal.source === 'fill' && reveal.disabled === true && (
        <p className="destinations__hint">{strings.revealFilledDisabledNote({ name })}</p>
      )}
      {reveal.previousExpiresAt !== null && (
        <p className="destinations__hint">
          {strings.revealPreviousValidUntil({
            when: formatDateTimeZone({ timestamp: reveal.previousExpiresAt }),
          })}
        </p>
      )}
      <button type="button" className="destinations__button" onClick={onDismiss}>
        {strings.revealDismiss}
      </button>
    </div>
  );
}

export function DestinationsTable({
  destinations,
  editingName,
  isBusy,
  rowErrors,
  testResults,
  reveals,
  now,
  registerControl,
  onEdit,
  onFillUrl,
  onSendTest,
  onSetEnabled,
  onDelete,
  onDismissReveal,
  stale,
}: DestinationsTableProps): JSX.Element {
  const compact = useCompactTable();
  const columns = compact ? COMPACT_COLUMNS : WIDE_COLUMNS;
  const columnCount = columns.length + 1;
  const headers: Record<DestinationColumn, JSX.Element> = {
    name: (
      <th key="name" scope="col" className="admin-table__lead">
        {strings.columnDestName}
      </th>
    ),
    owner: (
      <th key="owner" scope="col">
        {strings.columnOwner}
      </th>
    ),
    alsoUsableBy: (
      <th key="alsoUsableBy" scope="col">
        {strings.columnDestAlsoUsableBy}
      </th>
    ),
    kind: (
      <th key="kind" scope="col">
        {strings.columnDestKind}
      </th>
    ),
    fingerprint: (
      <th key="fingerprint" scope="col">
        {strings.columnDestFingerprint}
      </th>
    ),
    sharedWith: (
      <th key="sharedWith" scope="col">
        {strings.columnDestSharedWith}
      </th>
    ),
    target: (
      <th key="target" scope="col">
        {strings.columnDestTarget}
      </th>
    ),
    status: (
      <th key="status" scope="col">
        {strings.columnDestStatus}
      </th>
    ),
    filledBy: (
      <th key="filledBy" scope="col">
        {strings.columnDestFilledBy}
      </th>
    ),
    history: (
      <th key="history" scope="col">
        {strings.columnDestLastChanged}
      </th>
    ),
  };

  return (
    <div
      className="admin-table__scroll destinations__scroll"
      onFocus={revealFocusedControl}
      role="group"
      aria-labelledby="destinations-heading"
      aria-describedby="destinations-fingerprint-hint"
      tabIndex={0}
    >
      <table className="admin-table destinations__table">
        <thead>
          <tr>
            {columns.map((column) => headers[column])}
            <th
              scope="col"
              className="admin-table__actions admin-table__kebab"
              aria-label={strings.columnDestActions}
            />
          </tr>
        </thead>
        <tbody>
          {destinations.map((destination) => {
            const { name } = destination;
            const unreadable = hasUnreadableSecrets(destination.secrets);
            const isEditing = editingName === name;
            const reveal = reveals[name];
            const reasonId = `dest-reason-${name}`;
            const testBusy = isBusy({ action: 'test', name });
            const pendingId = `dest-pending-${name}`;
            // A kind PATCH on this row (from its edit dialog) blocks the other row actions.
            const kindBusy = isBusy({ action: 'kind', name });
            const testBlocked = !destination.enabled || destination.pending || testBusy || kindBusy;
            const toggleBusy = isBusy({ action: 'toggle', name });
            const deleteBusy = isBusy({ action: 'delete', name });
            const rowError = rowErrors[name];
            const ownerNote = ownerNoteOf(destination);
            const ownerInlineNote = ownerInlineNoteOf(destination);

            // The visible text is the bare verb (the row names the destination); the accessible
            // name keeps the destination. A busy action shows its progress text for both.
            const labels = destinationActionLabels({ name });

            const menuItems: RowMenuItem[] = [
              {
                id: 'test',
                label: testBusy ? strings.sendTestToSending : labels.test.visible,
                ariaLabel: testBusy ? undefined : labels.test.accessible,
                disabled: testBlocked,
                describedBy:
                  [
                    !destination.enabled ? reasonId : null,
                    destination.pending && !unreadable ? pendingId : null,
                  ]
                    .filter((id) => id !== null)
                    .join(' ') || undefined,
                onSelect: () => onSendTest(name),
              },
            ];
            if (!unreadable) {
              menuItems.push({
                id: 'edit',
                label: labels.edit.visible,
                ariaLabel: labels.edit.accessible,
                onSelect: () => onEdit(name),
              });
            }
            const urlLabel = destination.pending ? labels.setUrl : labels.replaceUrl;
            if (canSetUrlOf(destination)) {
              menuItems.push({
                id: 'url',
                label: urlLabel.visible,
                ariaLabel: urlLabel.accessible,
                onSelect: () => onFillUrl({ name, openerKey: `url:${name}` }),
              });
            }
            if (destination.enabled) {
              menuItems.push({
                id: 'disable',
                label: toggleBusy ? strings.disablingDestination : labels.disable.visible,
                ariaLabel: toggleBusy ? undefined : labels.disable.accessible,
                tone: 'danger',
                disabled: toggleBusy || kindBusy,
                confirm: {
                  confirmLabel: labels.confirmDisable.visible,
                  confirmAriaLabel: labels.confirmDisable.accessible,
                  cancelLabel: labels.cancelDisable.visible,
                  cancelAriaLabel: labels.cancelDisable.accessible,
                  notice: ownerNote ?? undefined,
                  dialogTitle: strings.disableDestinationDialogTitle,
                  dialogItem: { label: strings.dialogItemDestination, value: name },
                  onConfirm: () => onSetEnabled({ name, enabled: false }),
                },
              });
            } else {
              menuItems.push({
                id: 'enable',
                label: toggleBusy ? strings.enablingDestination : labels.enable.visible,
                ariaLabel: toggleBusy ? undefined : labels.enable.accessible,
                disabled: toggleBusy || kindBusy,
                onSelect: () => onSetEnabled({ name, enabled: true }),
              });
            }
            menuItems.push({
              id: 'delete',
              label: deleteBusy ? strings.deletingDestination : labels.delete.visible,
              ariaLabel: deleteBusy ? undefined : labels.delete.accessible,
              tone: 'danger',
              disabled: deleteBusy || kindBusy,
              confirm: {
                confirmLabel: labels.confirmDelete.visible,
                confirmAriaLabel: labels.confirmDelete.accessible,
                cancelLabel: labels.cancelDelete.visible,
                cancelAriaLabel: labels.cancelDelete.accessible,
                notice: deleteConfirmNotice(destination),
                dialogTitle: strings.deleteDestinationDialogTitle,
                dialogItem: { label: strings.dialogItemDestination, value: name },
                onConfirm: () => onDelete(name),
              },
            });

            const cells: Record<DestinationColumn, JSX.Element> = {
              name: (
                <td key="name" className="admin-table__lead destinations__name" title={name}>
                  {name}
                  {compact && (
                    <span className="admin-table__owner-line">
                      <OwnerBadge
                        ownerKind={destination.ownerKind}
                        ownerAppId={destination.ownerAppId}
                      />
                      {destination.sharedApps.length > 0 && (
                        <span
                          className="destinations__pill destinations__pill--neutral also-usable__pill"
                          aria-label={strings.alsoUsableByPillLabel({
                            apps: destination.sharedApps,
                          })}
                        >
                          {strings.alsoUsableByPill({ count: destination.sharedApps.length })}
                        </span>
                      )}
                    </span>
                  )}
                </td>
              ),
              alsoUsableBy: (
                <td key="alsoUsableBy" className="also-usable">
                  <AlsoUsableByCell destination={destination} />
                </td>
              ),
              filledBy: (
                <td key="filledBy">
                  {destination.filledBy === null ? (
                    <DashWithReason reason={strings.destinationNotFilled} />
                  ) : (
                    <span className="destinations__sub">{actorLabel(destination.filledBy)}</span>
                  )}
                </td>
              ),
              history: (
                <td key="history">
                  <HistoryLines destination={destination} now={now} className="destinations__sub" />
                </td>
              ),
              owner: (
                <td key="owner">
                  <OwnerBadge
                    ownerKind={destination.ownerKind}
                    ownerAppId={destination.ownerAppId}
                  />
                </td>
              ),
              kind: (
                <td key="kind">
                  <span className="destinations__pill destinations__pill--neutral">
                    {strings.fillKindLabels[destination.kind]}
                  </span>
                </td>
              ),
              fingerprint: (
                <td key="fingerprint">
                  <FingerprintCell destination={destination} stale={stale} />
                </td>
              ),
              sharedWith: (
                <td key="sharedWith" className="destinations__shared">
                  <SharedWithCell destination={destination} stale={stale} />
                </td>
              ),
              target: (
                <td key="target" className="destinations__target">
                  {unreadable ? (
                    <>
                      <span className="destinations__pill destinations__pill--fail">
                        {strings.destinationSecretsUnreadable}
                      </span>
                      <span className="destinations__sub">
                        {strings.destinationSecretsUnreadableHint}
                      </span>
                    </>
                  ) : destination.pending ? (
                    <span id={pendingId} className="destinations__pill destinations__pill--warn">
                      {strings.destinationWaitingForUrl}
                    </span>
                  ) : (
                    targetLabelOf(destination)
                  )}
                </td>
              ),
              status: (
                <td key="status" className="destinations__state">
                  <span
                    className={`destinations__pill destinations__pill--${destination.enabled ? 'ok' : 'fail'}`}
                  >
                    {destination.enabled ? strings.destinationEnabled : strings.destinationDisabled}
                  </span>
                  {!destination.enabled && (
                    <span id={reasonId} className="destinations__sub">
                      {destination.disabledReason ?? strings.destinationDisabledNoReason}
                    </span>
                  )}
                  {!compact && (
                    <HistoryLines
                      destination={destination}
                      now={now}
                      className="destinations__sub"
                    />
                  )}
                  {/* The row actions live in a kebab menu, so the result reads under the
                      row's state. */}
                  <TestResultLine result={testResults[name]} />
                </td>
              ),
            };

            return (
              <Fragment key={name}>
                <tr>
                  {columns.map((column) => cells[column])}
                  <td className="admin-table__actions admin-table__kebab">
                    <RowActionsMenu
                      rowLabel={name}
                      items={menuItems}
                      note={ownerInlineNote}
                      noteTone={ownerInlineNoteToneOf(destination)}
                      busy={testBusy || toggleBusy || deleteBusy}
                      errors={rowError === undefined ? undefined : [rowError]}
                      focusKeys={[`first:${name}`, `edit:${name}`, `url:${name}`, `enable:${name}`]}
                      registerControl={registerControl}
                    />
                  </td>
                </tr>
                {reveal !== undefined && !isEditing && (
                  <tr>
                    <td colSpan={columnCount} className="destinations__reveal-cell">
                      <div className="destinations__reveal-row">
                        <RevealBox
                          name={name}
                          reveal={reveal}
                          onDismiss={() => onDismissReveal(name)}
                        />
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
  );
}
