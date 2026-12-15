import type { JSX } from 'react';

import type { DestinationSummary } from '../api/deliveryClient';
import { useCompactTable } from '../hooks/useCompactTable';
import { strings } from '../strings';
import { actorLabel } from './actorLabel';
import { revealFocusedControl } from './adminTableFocus';
import { ConfirmButton } from './ConfirmButton';
import type { DestinationAction } from './DestinationsTable';
import { formatDateTimeZone } from './formatLocalTime';
import { formatRelativePast } from './formatRelative';
import { OwnerBadge } from './OwnerBadge';
import { ownerInlineNoteOf, ownerInlineNoteToneOf } from './ownership';
import { RowActionsMenu } from './RowActionsMenu';
import type { RowMenuItem } from './RowActionsMenu';
import { destinationActionLabels } from './rowActionLabels';
import {
  WAITING_DELETE_PREFIX,
  WAITING_ERROR_PREFIX,
  WAITING_HEADING_KEY,
  WAITING_URL_PREFIX,
  canSetUrlOf,
  deleteConfirmNotice,
  waitingDestinationsOf,
} from './waitingDestinations';
import './adminTable.css';
import './DestinationsTable.css';
import './WaitingDestinations.css';

const WAITING_HEADING_ID = 'waiting-heading';

interface WaitingDestinationsProps {
  destinations: DestinationSummary[];
  isBusy: (params: { action: DestinationAction; name: string }) => boolean;
  /** The section's `rowErrors`; only the `waiting:<name>` keys are read here. */
  rowErrors: Record<string, string>;
  /** Epoch ms the relative "waiting since" times are measured against. */
  now: number;
  registerControl: (params: { key: string; element: HTMLElement | null }) => void;
  onFillUrl: (params: { name: string; openerKey: string }) => void;
  onDelete: (name: string) => void;
}

function WaitingMessages({
  destination,
  now,
}: {
  destination: DestinationSummary;
  now: number;
}): JSX.Element {
  const { waitingCount, oldestWaitingAt } = destination;
  if (waitingCount === 0) {
    return <>{strings.waitingNothing}</>;
  }
  return (
    <>
      {strings.fillWaitingCount({ count: waitingCount })}
      {oldestWaitingAt !== null && (
        <span className="destinations__sub">
          <time
            dateTime={oldestWaitingAt}
            title={formatDateTimeZone({ timestamp: oldestWaitingAt })}
          >
            {strings.waitingSince({ when: formatRelativePast({ at: oldestWaitingAt, now }) })}
          </time>
        </span>
      )}
    </>
  );
}

function StatusCell({ destination }: { destination: DestinationSummary }): JSX.Element {
  if (destination.enabled) {
    return (
      <span className="destinations__pill destinations__pill--warn">{strings.fillMetaWaiting}</span>
    );
  }
  return (
    <>
      <span className="destinations__pill destinations__pill--fail">
        {strings.destinationDisabled}
      </span>
      <span className="destinations__sub">
        {strings.destinationDisabledBy({ by: actorLabel(destination.disabledBy) })}
      </span>
    </>
  );
}

/**
 * The app destinations that have no URL yet, above the destinations table. It owns no state: the
 * section hands it the shared list, busy flags, errors and the focus registry, so a pending row
 * stays in both surfaces under separate focus keys (`waiting-url:` and `waiting-delete:`).
 */
export function WaitingDestinations({
  destinations,
  isBusy,
  rowErrors,
  now,
  registerControl,
  onFillUrl,
  onDelete,
}: WaitingDestinationsProps): JSX.Element {
  const compact = useCompactTable();
  const waiting = waitingDestinationsOf(destinations);
  // The kebab column is a fixed 3rem: only the compact menu fits it. The wide layout's two
  // buttons need a normal actions column so they sit side by side.
  const actionsCellClass = compact
    ? 'admin-table__actions admin-table__kebab'
    : 'admin-table__actions';

  return (
    <section className="waiting" aria-labelledby={WAITING_HEADING_ID}>
      <h2
        id={WAITING_HEADING_ID}
        tabIndex={-1}
        ref={(element) => registerControl({ key: WAITING_HEADING_KEY, element })}
      >
        {strings.waitingHeading}
      </h2>
      <p className="destinations__hint">{strings.waitingHint}</p>
      {waiting.length === 0 ? (
        <p className="waiting__empty">{strings.waitingEmpty}</p>
      ) : (
        <div
          className="admin-table__scroll destinations__scroll"
          onFocus={revealFocusedControl}
          role="group"
          aria-label={strings.waitingTableLabel}
          tabIndex={0}
        >
          <table className="admin-table destinations__table">
            <thead>
              <tr>
                <th scope="col" className="admin-table__lead">
                  {strings.columnDestName}
                </th>
                {!compact && <th scope="col">{strings.columnOwner}</th>}
                {!compact && <th scope="col">{strings.columnWaitingKind}</th>}
                {!compact && <th scope="col">{strings.columnDestType}</th>}
                <th scope="col">{strings.columnWaitingMessages}</th>
                {!compact && <th scope="col">{strings.columnDestStatus}</th>}
                <th
                  scope="col"
                  className={actionsCellClass}
                  aria-label={strings.columnDestActions}
                />
              </tr>
            </thead>
            <tbody>
              {waiting.map((destination) => {
                const { name } = destination;
                const errorKey = `${WAITING_ERROR_PREFIX}${name}`;
                const rowError = rowErrors[errorKey];
                const deleteBusy = isBusy({ action: 'delete', name });
                const canSetUrl = canSetUrlOf(destination);
                const labels = destinationActionLabels({ name });
                const urlKey = `${WAITING_URL_PREFIX}${name}`;
                const deleteKey = `${WAITING_DELETE_PREFIX}${name}`;
                const notice = deleteConfirmNotice(destination);
                const kindLabel = strings.fillKindLabels[destination.kind];
                const typeLabel = strings.destinationTypeLabels[destination.type];

                const menuItems: RowMenuItem[] = [];
                if (canSetUrl) {
                  menuItems.push({
                    id: 'url',
                    label: labels.setUrl.visible,
                    ariaLabel: labels.setUrl.accessible,
                    onSelect: () => onFillUrl({ name, openerKey: urlKey }),
                  });
                }
                menuItems.push({
                  id: 'delete',
                  label: deleteBusy ? strings.deletingDestination : labels.delete.visible,
                  ariaLabel: deleteBusy ? undefined : labels.delete.accessible,
                  tone: 'danger',
                  disabled: deleteBusy,
                  confirm: {
                    confirmLabel: labels.confirmDelete.visible,
                    confirmAriaLabel: labels.confirmDelete.accessible,
                    cancelLabel: labels.cancelDelete.visible,
                    cancelAriaLabel: labels.cancelDelete.accessible,
                    notice,
                    dialogTitle: strings.deleteDestinationDialogTitle,
                    dialogItem: { label: strings.dialogItemDestination, value: name },
                    onConfirm: () => onDelete(name),
                  },
                });

                return (
                  <tr key={destination.id}>
                    <td className="admin-table__lead destinations__name" title={name}>
                      {name}
                      {compact && (
                        <>
                          <span className="admin-table__owner-line">
                            <OwnerBadge
                              ownerKind={destination.ownerKind}
                              ownerAppId={destination.ownerAppId}
                            />
                          </span>
                          <span className="admin-table__sub">{kindLabel}</span>
                          <span className="admin-table__sub">{typeLabel}</span>
                          <span className="admin-table__sub">
                            <StatusCell destination={destination} />
                          </span>
                        </>
                      )}
                    </td>
                    {!compact && (
                      <td>
                        <OwnerBadge
                          ownerKind={destination.ownerKind}
                          ownerAppId={destination.ownerAppId}
                        />
                      </td>
                    )}
                    {!compact && (
                      <td>
                        <span className="destinations__pill destinations__pill--neutral">
                          {kindLabel}
                        </span>
                      </td>
                    )}
                    {!compact && <td>{typeLabel}</td>}
                    <td>
                      <WaitingMessages destination={destination} now={now} />
                    </td>
                    {!compact && (
                      <td>
                        <StatusCell destination={destination} />
                      </td>
                    )}
                    <td className={actionsCellClass}>
                      {compact ? (
                        <RowActionsMenu
                          rowLabel={strings.waitingRowLabel({ name })}
                          items={menuItems}
                          note={ownerInlineNoteOf(destination)}
                          noteTone={ownerInlineNoteToneOf(destination)}
                          busy={deleteBusy}
                          errors={rowError === undefined ? undefined : [rowError]}
                          focusKeys={[urlKey, deleteKey]}
                          registerControl={registerControl}
                        />
                      ) : (
                        <div className="waiting__actions">
                          {canSetUrl && (
                            <button
                              ref={(element) => registerControl({ key: urlKey, element })}
                              type="button"
                              className="destinations__button"
                              aria-label={labels.setUrl.accessible}
                              onClick={() => onFillUrl({ name, openerKey: urlKey })}
                            >
                              {labels.setUrl.visible}
                            </button>
                          )}
                          <ConfirmButton
                            className="destinations__button"
                            triggerLabel={labels.delete.visible}
                            triggerAriaLabel={labels.delete.accessible}
                            busy={deleteBusy}
                            busyLabel={strings.deletingDestination}
                            confirmLabel={labels.confirmDelete.visible}
                            confirmAriaLabel={labels.confirmDelete.accessible}
                            dismissAriaLabel={labels.cancelDelete.accessible}
                            confirmNotice={notice}
                            dialogTitle={strings.deleteDestinationDialogTitle}
                            dialogItem={{ label: strings.dialogItemDestination, value: name }}
                            registerTrigger={(element) =>
                              registerControl({ key: deleteKey, element })
                            }
                            onConfirm={() => onDelete(name)}
                          />
                          {rowError !== undefined && (
                            <p role="alert" className="destinations__row-error">
                              {rowError}
                            </p>
                          )}
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
