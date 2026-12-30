import { useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import type {
  DeliveryApiClient,
  ReminderGroup,
  ReminderItem,
  ReminderPage,
  ReminderPreference,
  ReminderSummary,
} from '../api/deliveryClient';
import { usePagedList } from '../hooks/usePagedList';
import type { PagedListSettle } from '../hooks/usePagedList';
import { strings } from '../strings';
import { revealFocusedControl } from './adminTableFocus';
import { moveFocusToNote, noteAnnouncement } from './reminderNote';
import { GroupRows, ItemRows, PreferenceRows } from './ReminderRows';

import './adminTable.css';
import './Reminders.css';
import './visuallyHidden.css';

const PAGE_SIZE = 25;

interface NoteState {
  text: string;
  live: 'polite' | 'off';
  shown: number;
  total: number;
}

interface ReminderListSectionProps<T> {
  title: string;
  noun: string;
  emptyText: string;
  head: ReactNode;
  renderRows: (rows: T[]) => ReactNode;
  load: (cursor?: string) => Promise<ReminderPage<T>>;
  resetKey: string;
  /** The summary's count for this list; the note's total is never below the rows shown. */
  summaryTotal: number;
  /** A summary request is in flight (a Refresh settles the note only after both halves). */
  summaryPending: boolean;
  /** Bumped by Refresh: a change after mount reloads this list in place. */
  reloadToken: number;
}

function ReminderListSection<T>({
  title,
  noun,
  emptyText,
  head,
  renderRows,
  load,
  resetKey,
  summaryTotal,
  summaryPending,
  reloadToken,
}: ReminderListSectionProps<T>) {
  const headingId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const noteRef = useRef<HTMLParagraphElement>(null);
  const sectionRef = useRef<HTMLDivElement>(null);
  const handledSettleRef = useRef<PagedListSettle | null>(null);
  const lastTokenRef = useRef(reloadToken);
  const [note, setNote] = useState<NoteState | null>(null);
  const { rows, nextCursor, status, failedOp, lastSettle, canLoadMore, loadMore, reload, retry } =
    usePagedList<T>({ load, resetKey });

  const shown = rows.length;
  const total = Math.max(summaryTotal, shown);
  const inFlight = status === 'loading' || status === 'loadingMore' || status === 'retrying';

  useEffect(() => {
    if (lastTokenRef.current === reloadToken) {
      return;
    }
    lastTokenRef.current = reloadToken;
    reload();
  }, [reloadToken, reload]);

  // Writes the note once per settle of this list's own request.
  useEffect(() => {
    if (lastSettle !== null && lastSettle !== handledSettleRef.current) {
      // A Refresh reload waits for the summary re-request, so the note is written once.
      if (lastSettle.op === 'reload' && summaryPending) {
        return;
      }
      handledSettleRef.current = lastSettle;
      const announcement = noteAnnouncement({
        ...lastSettle,
        hasCursor: nextCursor !== null,
        shown,
        total,
        noun,
      });
      // eslint-disable-next-line react-hooks/set-state-in-effect -- the note is written once per settle, after both halves of a Refresh
      setNote({ text: announcement.text, live: announcement.live, shown, total });
      if (announcement.focusNote) {
        moveFocusToNote({
          section: sectionRef.current,
          target: shown > 0 ? noteRef.current : headingRef.current,
        });
      }
      return;
    }
    // The summary counts moved while the list was idle: keep the text current, silently.
    if (!inFlight && note !== null && (note.shown !== shown || note.total !== total)) {
      setNote({
        text: shown === 0 ? '' : strings.remindersShowingOf({ shown, total, noun }),
        live: 'off',
        shown,
        total,
      });
    }
  }, [lastSettle, inFlight, shown, total, nextCursor, summaryPending, noun, note]);

  const hasRows = shown > 0;
  const failed = status === 'error' || status === 'retrying';
  const retrying = status === 'retrying';
  let alertText = strings.remindersListFailed({ noun });
  if (failedOp === 'loadMore') {
    alertText = strings.remindersListLoadMoreFailed({ noun });
  } else if (failedOp === 'reload') {
    alertText = strings.remindersListRefreshFailedStale({ noun });
  }

  function handleRetry() {
    if (!retrying) {
      retry();
    }
  }

  function handleLoadMore() {
    if (canLoadMore) {
      loadMore();
    }
  }

  return (
    <div className="reminders__list" ref={sectionRef}>
      <h3 id={headingId} ref={headingRef} tabIndex={-1}>
        {title}
      </h3>
      {failed && (
        <p role="alert" className="reminders__status reminders__status--error">
          {alertText}{' '}
          <button
            type="button"
            className="reminders__button reminders__button--ghost"
            aria-disabled={retrying ? 'true' : undefined}
            aria-busy={retrying ? 'true' : undefined}
            onClick={handleRetry}
          >
            {strings.remindersRetry}
          </button>
        </p>
      )}
      {!hasRows && (status === 'idle' || status === 'loading') && (
        <p className="reminders__status" aria-busy="true">
          {strings.remindersListLoading({ noun })}
        </p>
      )}
      {!hasRows && status === 'ready' && nextCursor === null && (
        <p className="reminders__status">{emptyText}</p>
      )}
      {hasRows && (
        <div
          className="admin-table__scroll"
          role="group"
          aria-labelledby={headingId}
          tabIndex={0}
          onFocus={revealFocusedControl}
        >
          <table className="admin-table">
            <caption className="visually-hidden">{title}</caption>
            <thead>{head}</thead>
            <tbody>{renderRows(rows)}</tbody>
          </table>
        </div>
      )}
      <div className="reminders__more">
        <p
          ref={noteRef}
          className="reminders__note"
          tabIndex={-1}
          role="status"
          aria-live={note?.live ?? 'off'}
        >
          {note?.text ?? ''}
        </p>
        {nextCursor !== null && (
          <button
            type="button"
            className="reminders__button"
            aria-disabled={canLoadMore ? undefined : 'true'}
            aria-busy={inFlight ? 'true' : undefined}
            onClick={handleLoadMore}
          >
            {strings.remindersLoadMore({ noun })}
          </button>
        )}
      </div>
    </div>
  );
}

interface RemindersListsProps {
  client: DeliveryApiClient;
  appId: string;
  summary: ReminderSummary;
  summaryPending: boolean;
  reloadToken: number;
}

/** The groups, items and preferences tables of one app, each its own cursor-paged list. */
export function RemindersLists({
  client,
  appId,
  summary,
  summaryPending,
  reloadToken,
}: RemindersListsProps) {
  return (
    <>
      <ReminderListSection<ReminderGroup>
        title={strings.remindersGroupsHeading}
        noun={strings.remindersNounGroups}
        emptyText={strings.remindersNoGroups}
        head={
          <tr>
            <th scope="col" className="admin-table__lead">
              {strings.columnReminderGroup}
            </th>
            <th scope="col">{strings.columnReminderZone}</th>
            <th scope="col">{strings.columnReminderMembers}</th>
            <th scope="col" className="admin-table__fill">
              {strings.columnReminderDestinations}
            </th>
          </tr>
        }
        renderRows={(rows) => <GroupRows rows={rows} />}
        load={(cursor) => client.listReminderGroups({ appId, cursor, limit: PAGE_SIZE })}
        resetKey={appId}
        summaryTotal={summary.counts.groups}
        summaryPending={summaryPending}
        reloadToken={reloadToken}
      />
      <ReminderListSection<ReminderItem>
        title={strings.remindersItemsHeading}
        noun={strings.remindersNounItems}
        emptyText={strings.remindersNoItems}
        head={
          <tr>
            <th scope="col" className="admin-table__lead">
              {strings.columnReminderItem}
            </th>
            <th scope="col">{strings.columnReminderItemGroup}</th>
            <th scope="col">{strings.columnReminderAudience}</th>
            <th scope="col">{strings.columnReminderExpires}</th>
            <th scope="col" className="admin-table__fill">
              <span className="visually-hidden">{strings.columnReminderStageDetail}</span>
            </th>
          </tr>
        }
        renderRows={(rows) => <ItemRows rows={rows} />}
        load={(cursor) => client.listReminderItems({ appId, cursor, limit: PAGE_SIZE })}
        resetKey={appId}
        summaryTotal={summary.counts.items}
        summaryPending={summaryPending}
        reloadToken={reloadToken}
      />
      <ReminderListSection<ReminderPreference>
        title={strings.remindersPreferencesHeading}
        noun={strings.remindersNounPeople}
        emptyText={strings.remindersNoPreferences}
        head={
          <tr>
            <th scope="col" className="admin-table__lead">
              {strings.columnReminderPerson}
            </th>
            <th scope="col">{strings.columnReminderZone}</th>
            <th scope="col">{strings.columnReminderEnabled}</th>
            <th scope="col">{strings.columnReminderTypes}</th>
            <th scope="col">
              {strings.columnReminderFallbacks({ days: summary.fallbacks.windowDays })}
            </th>
            <th scope="col" className="admin-table__fill">
              {strings.columnReminderMuted}
            </th>
          </tr>
        }
        renderRows={(rows) => (
          <PreferenceRows rows={rows} fallbacksByPerson={summary.fallbacks.byPerson} />
        )}
        load={(cursor) => client.listReminderPreferences({ appId, cursor, limit: PAGE_SIZE })}
        resetKey={appId}
        summaryTotal={summary.counts.preferences}
        summaryPending={summaryPending}
        reloadToken={reloadToken}
      />
    </>
  );
}
