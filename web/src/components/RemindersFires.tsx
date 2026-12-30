import { useEffect, useId, useRef, useState } from 'react';
import type { ChangeEvent } from 'react';

import { remindersFiresErrorKind } from '../api/deliveryClient';
import type { DeliveryApiClient } from '../api/deliveryClient';
import { useDebouncedValue } from '../hooks/useDebouncedValue';
import { usePagedList } from '../hooks/usePagedList';
import type { PagedListErrorClassifier, PagedListSettle } from '../hooks/usePagedList';
import { strings } from '../strings';
import { revealFocusedControl } from './adminTableFocus';
import { FireRows } from './ReminderRows';
import { REMINDER_REASONS } from './reminderVocabulary';
import { reminderReasonCopy } from './reminderReasonCopy';
import { moveFocusToNote } from './reminderNote';
import { focusPersonField, normalizePerson, shouldWriteResult } from './remindersFiresFilters';

import './adminTable.css';
import './DestinationForm.css';
import './Reminders.css';
import './visuallyHidden.css';

const PAGE_SIZE = 50;
const PERSON_DEBOUNCE_MS = 250;

const FILTER_ERRORS: PagedListErrorClassifier = {
  isFilterError: (rejection) => remindersFiresErrorKind(rejection) !== 'failed',
};

interface ResultInput {
  settle: PagedListSettle;
  shown: number;
  filtered: boolean;
}

/** The live-region text for a settled fetch. */
function resultText({ settle, shown, filtered }: ResultInput): string {
  if (shown === 0) {
    return filtered ? strings.remindersFiresNoMatch : '';
  }
  if (settle.op === 'loadMore' && !settle.retried && settle.added > 0) {
    return strings.remindersFiresLoadedMore({ added: settle.added, shown });
  }
  return filtered
    ? strings.remindersFiresMatched({ count: shown })
    : strings.remindersFiresLoaded({ count: shown });
}

interface RemindersFiresProps {
  client: DeliveryApiClient;
  appId: string;
  /** Bumped by Refresh: a change after mount reloads the list in place. */
  reloadToken: number;
}

/** The recent-fires table of one app with its reason and person filters. Mount it per app. */
export function RemindersFires({ client, appId, reloadToken }: RemindersFiresProps) {
  const headingId = useId();
  const reasonId = useId();
  const reasonErrorId = useId();
  const personLabelId = useId();
  const personId = useId();
  const personHintId = useId();
  const personErrorId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const sectionRef = useRef<HTMLDivElement>(null);
  const noteRef = useRef<HTMLParagraphElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const handledSettleRef = useRef<PagedListSettle | null>(null);
  const lastTokenRef = useRef(reloadToken);
  const [reason, setReason] = useState('');
  const [personInput, setPersonInput] = useState('');
  const [appliedPerson, setAppliedPerson] = useState('');
  const [focusRequest, setFocusRequest] = useState(0);
  const [result, setResult] = useState('');
  const [noteText, setNoteText] = useState('');
  const { debounced, flush } = useDebouncedValue({
    value: personInput,
    delayMs: PERSON_DEBOUNCE_MS,
  });

  // The applied filter follows the debounced input when it is empty or valid; an invalid
  // value leaves the last applied filter (and its rows) in place.
  const debouncedPerson = normalizePerson(debounced);
  if (debouncedPerson.kind !== 'invalid' && debouncedPerson.value !== appliedPerson) {
    setAppliedPerson(debouncedPerson.value);
  }

  const {
    rows,
    nextCursor,
    status,
    error,
    failedOp,
    lastSettle,
    canLoadMore,
    loadMore,
    reload,
    retry,
  } = usePagedList({
    load: (cursor) =>
      client.listReminderFires({
        appId,
        cursor,
        limit: PAGE_SIZE,
        reason: reason === '' ? undefined : reason,
        person: appliedPerson === '' ? undefined : appliedPerson,
      }),
    resetKey: `${appId}|${reason}|${appliedPerson}`,
    scopeKey: appId,
    errorClassifier: FILTER_ERRORS,
  });

  const shown = rows.length;
  const filtered = reason !== '' || appliedPerson !== '';
  const inFlight = status === 'loading' || status === 'loadingMore' || status === 'retrying';
  const filterErrorKind = status === 'filterError' ? remindersFiresErrorKind(error) : 'failed';
  const personInvalid = debouncedPerson.kind === 'invalid';
  const personErrorShown = personInvalid || filterErrorKind === 'invalid-person';
  const reasonErrorShown = filterErrorKind === 'unknown-reason';

  useEffect(() => {
    if (lastTokenRef.current === reloadToken) {
      return;
    }
    lastTokenRef.current = reloadToken;
    reload();
  }, [reloadToken, reload]);

  // Writes the live region and the note once per settle of this list's own request.
  useEffect(() => {
    if (lastSettle === null || lastSettle === handledSettleRef.current) {
      return;
    }
    handledSettleRef.current = lastSettle;
    const hasCursor = nextCursor !== null;
    const movesFocusToNote =
      shown > 0
        ? lastSettle.retried || (lastSettle.op === 'loadMore' && !hasCursor)
        : lastSettle.retried;
    if (shouldWriteResult({ movesFocusToNote })) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- the live region is written once per settle
      setResult(resultText({ settle: lastSettle, shown, filtered }));
    }
    let nextNote = '';
    if (shown > 0) {
      nextNote = hasCursor
        ? strings.remindersShowingLatest({ count: shown })
        : strings.remindersShowingAll({ count: shown });
    }
    setNoteText(nextNote);
    if (movesFocusToNote) {
      moveFocusToNote({
        section: sectionRef.current,
        target: shown > 0 ? noteRef.current : headingRef.current,
      });
    }
  }, [lastSettle, nextCursor, shown, filtered]);

  // Focus follows the state update from the row button or Clear.
  useEffect(() => {
    if (focusRequest > 0) {
      focusPersonField({ inputRef, wrapperRef });
    }
  }, [focusRequest]);

  function applyPerson(next: string) {
    setPersonInput(next);
    flush(next);
    setFocusRequest((count) => count + 1);
  }

  function handleClear() {
    if (personInput === '' && appliedPerson === '') {
      return;
    }
    applyPerson('');
  }

  const failed = status === 'error' || status === 'retrying';
  const retrying = status === 'retrying';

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

  let alertText = strings.remindersListFailed({ noun: strings.remindersNounFires });
  if (failedOp === 'loadMore') {
    alertText = strings.remindersListLoadMoreFailed({ noun: strings.remindersNounFires });
  } else if (failedOp === 'reload') {
    alertText = strings.remindersListRefreshFailedStale({ noun: strings.remindersNounFires });
  }
  const clearInert = personInput === '' && appliedPerson === '';
  const personDescribedBy = personErrorShown ? `${personHintId} ${personErrorId}` : personHintId;

  return (
    <div className="reminders__list" ref={sectionRef}>
      <h3 id={headingId} ref={headingRef} tabIndex={-1}>
        {strings.remindersFiresHeading}
      </h3>
      <div className="destination-form">
        <div className="destination-form__grid">
          <div className="destination-form__field">
            <label htmlFor={reasonId}>{strings.remindersReasonFilterLabel}</label>
            <select
              id={reasonId}
              value={reason}
              aria-invalid={reasonErrorShown ? 'true' : undefined}
              aria-describedby={reasonErrorShown ? reasonErrorId : undefined}
              onChange={(event: ChangeEvent<HTMLSelectElement>) => setReason(event.target.value)}
            >
              <option value="">{strings.remindersReasonAny}</option>
              {REMINDER_REASONS.map((value) => (
                <option key={value} value={value}>
                  {reminderReasonCopy({ reason: value })}
                </option>
              ))}
            </select>
            {reasonErrorShown && (
              <span id={reasonErrorId} role="alert" className="destination-form__field-error">
                {strings.remindersReasonNotApplied}
              </span>
            )}
          </div>
          <div
            className="destination-form__field reminders__person-field"
            role="group"
            aria-labelledby={personLabelId}
            tabIndex={-1}
            ref={wrapperRef}
          >
            <label id={personLabelId} htmlFor={personId}>
              {strings.remindersPersonFilterLabel}
            </label>
            <input
              id={personId}
              ref={inputRef}
              className="reminders__person"
              type="text"
              value={personInput}
              placeholder={strings.remindersPersonPlaceholder}
              autoCapitalize="none"
              spellCheck={false}
              aria-invalid={personErrorShown ? 'true' : undefined}
              aria-describedby={personDescribedBy}
              onChange={(event: ChangeEvent<HTMLInputElement>) =>
                setPersonInput(event.target.value)
              }
            />
            <p id={personHintId} className="destination-form__hint">
              {strings.remindersPersonHint}
            </p>
            {personErrorShown && (
              <span id={personErrorId} role="alert" className="destination-form__field-error">
                {strings.remindersPersonNotApplied}
              </span>
            )}
          </div>
          <div className="destination-form__field">
            <button
              type="button"
              className="reminders__button reminders__button--ghost"
              aria-disabled={clearInert ? 'true' : undefined}
              onClick={handleClear}
            >
              {strings.remindersClearPerson}
            </button>
          </div>
        </div>
      </div>
      <p role="status" aria-live="polite" className="reminders__result">
        {result}
      </p>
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
      {shown === 0 && (status === 'idle' || status === 'loading') && (
        <p className="reminders__status" aria-busy="true">
          {strings.remindersListLoading({ noun: strings.remindersNounFires })}
        </p>
      )}
      {shown === 0 && status === 'ready' && nextCursor === null && (
        <p className="reminders__status">
          {filtered ? strings.remindersFiresNoMatchWithHint : strings.remindersNoFires}
        </p>
      )}
      {shown > 0 && (
        <div
          className="admin-table__scroll"
          role="group"
          aria-labelledby={headingId}
          tabIndex={0}
          onFocus={revealFocusedControl}
        >
          <table className="admin-table">
            <caption className="visually-hidden">{strings.remindersFiresCaption}</caption>
            <thead>
              <tr>
                <th scope="col" className="admin-table__lead">
                  {strings.columnReminderSlot}
                </th>
                <th scope="col">{strings.columnReminderStatus}</th>
                <th scope="col">{strings.columnReminderReason}</th>
                <th scope="col">{strings.columnReminderTypeItem}</th>
                <th scope="col" className="admin-table__fill">
                  {strings.columnReminderPerson}
                </th>
              </tr>
            </thead>
            <tbody>
              <FireRows rows={rows} onShowPerson={applyPerson} />
            </tbody>
          </table>
        </div>
      )}
      <div className="reminders__more">
        <p ref={noteRef} className="reminders__note" tabIndex={-1}>
          {shown > 0 ? noteText : ''}
        </p>
        {nextCursor !== null && (
          <button
            type="button"
            className="reminders__button"
            aria-disabled={canLoadMore ? undefined : 'true'}
            aria-busy={inFlight ? 'true' : undefined}
            onClick={handleLoadMore}
          >
            {strings.remindersLoadMore({ noun: strings.remindersNounFires })}
          </button>
        )}
      </div>
    </div>
  );
}
