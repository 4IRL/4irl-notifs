import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent, JSX } from 'react';

import { ApiError } from '../api/client';
import { remindersSettingsErrorKind } from '../api/deliveryClient';
import type {
  DeliveryApiClient,
  ReminderCapSource,
  ReminderSettings,
  RemindersSettingsPatch,
} from '../api/deliveryClient';
import { useExclusive } from '../hooks/useExclusive';
import { strings } from '../strings';
import { ConfirmButton } from './ConfirmButton';
import { describedBy, fieldErrorId } from './fieldErrors';

import './DestinationForm.css';
import './Reminders.css';

interface RemindersControlsProps {
  client: DeliveryApiClient;
  appId: string;
  settings: ReminderSettings;
  /** A summary request is in flight: writes are blocked until it settles. */
  summaryPending: boolean;
  /** A write succeeded; `settings` is the server's answer. */
  onSaved: (result: { appId: string; settings: ReminderSettings }) => void;
  /** True while a settings write is in flight, false when it settles or the controls unmount. */
  onBusyChange: (busy: boolean) => void;
  /** A write failed because the app or backend is gone; the parent reloads the summary. */
  onWriteRefused?: (result: { appId: string }) => void;
}

/** Which control started the write in flight. */
type WriteKind = 'pause' | 'save' | 'clear';

/** The sentence under a failed write: why it failed, from the classified rejection. */
function failureReason(rejection: unknown): string {
  const message = rejection instanceof ApiError ? rejection.message : null;
  switch (remindersSettingsErrorKind(rejection)) {
    case 'no-catalog':
      return strings.remindersReasonNoCatalog;
    case 'app-not-found':
      return strings.remindersReasonAppNotFound;
    case 'not-deployed':
      return strings.remindersReasonNotDeployed;
    default:
      if (message !== null) {
        return message;
      }
      // fetch rejects with a TypeError on a network failure; any other plain Error is a 2xx
      // answer the client could not read, where the write may have been applied.
      return rejection instanceof TypeError
        ? strings.remindersReasonNetwork
        : strings.remindersReasonMalformed;
  }
}

/** What a settings write came to: the saved settings, or the rejection. */
type WriteOutcome =
  | { saved: ReminderSettings; rejection: null; refused: false }
  | { saved: null; rejection: unknown; refused: boolean };

/**
 * Sends one settings patch. A failure becomes an outcome (never a throw); `refused` is set only
 * while still mounted and only when the app or backend is gone. Fails closed: it defaults to
 * not refused.
 */
async function runSettingsWrite({
  client,
  appId,
  patch,
  isMounted,
}: {
  client: DeliveryApiClient;
  appId: string;
  patch: RemindersSettingsPatch;
  isMounted: () => boolean;
}): Promise<WriteOutcome> {
  try {
    const saved = await client.updateRemindersSettings({ appId, patch });
    return { saved, rejection: null, refused: false };
  } catch (rejection: unknown) {
    const kind = remindersSettingsErrorKind(rejection);
    return {
      saved: null,
      rejection,
      refused: isMounted() && (kind === 'app-not-found' || kind === 'not-deployed'),
    };
  }
}

function capSourceText(source: ReminderCapSource): string {
  switch (source) {
    case 'override':
      return strings.remindersCapSourceOverride;
    case 'catalog':
      return strings.remindersCapSourceCatalog;
    case 'default':
      return strings.remindersCapSourceDefault;
    default:
      // An unknown source is shown raw rather than mislabelled.
      return String(source);
  }
}

/** The hint under the cap label: the effective cap, where it comes from and the allowed range. */
function capHintText({ appId, settings }: { appId: string; settings: ReminderSettings }): string {
  const cap = settings.effectiveCap;
  if (settings.capBounds !== null) {
    return strings.remindersCapHint({
      cap,
      source: capSourceText(settings.capSource),
      min: settings.capBounds.min,
      max: settings.capBounds.max,
    });
  }
  if (settings.capOverride !== null) {
    return strings.remindersCapHintNoCatalogOverride({
      appId,
      cap,
      source: capSourceText(settings.capSource),
    });
  }
  return strings.remindersCapHintNoCatalog({ appId, cap });
}

/** The draft's number when it is a whole number inside the bounds, else null. */
function parseCapDraft({
  draft,
  bounds,
}: {
  draft: string;
  bounds: { min: number; max: number };
}): number | null {
  const trimmed = draft.trim();
  if (!/^[0-9]+$/.test(trimmed)) {
    return null;
  }
  const value = Number(trimmed);
  return value >= bounds.min && value <= bounds.max ? value : null;
}

/** Where a failed cap write is shown: under the field (with focus) or in the form alert. */
function capFailure({
  rejection,
  appId,
  bounds,
}: {
  rejection: unknown;
  appId: string;
  bounds: { min: number; max: number } | null;
}): { fieldError: string; formError: string } {
  if (remindersSettingsErrorKind(rejection) === 'cap-out-of-range' && bounds !== null) {
    return { fieldError: strings.remindersCapFieldError(bounds), formError: '' };
  }
  return {
    fieldError: '',
    formError: strings.remindersCapFailed({ appId, reason: failureReason(rejection) }),
  };
}

function draftOf(capOverride: number | null): string {
  return capOverride === null ? '' : String(capOverride);
}

/** Operator write controls for one app's reminders: pause, resume and the send cap override. */
export function RemindersControls({
  client,
  appId,
  settings,
  summaryPending,
  onSaved,
  onBusyChange,
  onWriteRefused,
}: RemindersControlsProps): JSX.Element {
  const headingId = useId();
  const blockedNoteId = useId();
  const capInputId = useId();
  const capHintId = `${capInputId}-hint`;
  const [pauseError, setPauseError] = useState('');
  const [capFieldError, setCapFieldError] = useState('');
  const [capFormError, setCapFormError] = useState('');
  const [capStatus, setCapStatus] = useState('');
  const [draft, setDraft] = useState(draftOf(settings.capOverride));
  const [syncedOverride, setSyncedOverride] = useState(settings.capOverride);
  const [touched, setTouched] = useState(false);
  const [activeWrite, setActiveWrite] = useState<WriteKind | null>(null);
  const { isBusy, exclusive } = useExclusive<'settings'>();
  const actionRef = useRef(false);
  const mountedRef = useRef(true);
  const capInputRef = useRef<HTMLInputElement | null>(null);
  const settingsRef = useRef(settings);
  const onBusyChangeRef = useRef(onBusyChange);
  const onSavedRef = useRef(onSaved);
  const onWriteRefusedRef = useRef(onWriteRefused);

  useEffect(() => {
    settingsRef.current = settings;
    onBusyChangeRef.current = onBusyChange;
    onSavedRef.current = onSaved;
    onWriteRefusedRef.current = onWriteRefused;
  });

  // Mount-only: results after unmount are dropped, and the parent's busy flag is released.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      onBusyChangeRef.current(false);
    };
  }, []);

  // The draft follows the saved override until the user edits it.
  if (syncedOverride !== settings.capOverride) {
    setSyncedOverride(settings.capOverride);
    if (!touched) {
      setDraft(draftOf(settings.capOverride));
    }
  }

  const writing = isBusy('settings');
  const blocked = summaryPending || writing;
  const paused = settings.paused;
  const capBounds = settings.capBounds;
  const noCatalog = capBounds === null;

  function showSuccess({ kind, saved }: { kind: WriteKind; saved: ReminderSettings }) {
    if (kind === 'pause') {
      return;
    }
    setTouched(false);
    setDraft(draftOf(saved.capOverride));
    if (kind === 'save') {
      setCapStatus(strings.remindersCapSaved({ appId, cap: saved.effectiveCap }));
    } else if (saved.capSource === 'default') {
      setCapStatus(strings.remindersCapRemoved({ appId, cap: saved.effectiveCap }));
    } else {
      setCapStatus(strings.remindersCapReset({ appId, cap: saved.effectiveCap }));
    }
  }

  function showFailure({
    kind,
    patch,
    rejection,
  }: {
    kind: WriteKind;
    patch: RemindersSettingsPatch;
    rejection: unknown;
  }) {
    if (kind === 'pause') {
      const reason = failureReason(rejection);
      setPauseError(
        'paused' in patch && patch.paused
          ? strings.remindersPauseFailed({ appId, reason })
          : strings.remindersResumeFailed({ appId, reason }),
      );
      return;
    }
    const failure = capFailure({
      rejection,
      appId,
      bounds: settingsRef.current.capBounds,
    });
    setCapFieldError(failure.fieldError);
    setCapFormError(failure.formError);
    if (failure.fieldError !== '') {
      capInputRef.current?.focus();
    }
  }

  function startWrite({ kind, patch }: { kind: WriteKind; patch: RemindersSettingsPatch }) {
    if (blocked || actionRef.current) {
      return;
    }
    actionRef.current = true;
    setPauseError('');
    setCapFieldError('');
    setCapFormError('');
    setCapStatus('');
    setActiveWrite(kind);
    onBusyChangeRef.current(true);
    // useExclusive takes the work as a callback (its conventional shape); the logic is named.
    exclusive({
      key: 'settings',
      work: () =>
        runSettingsWrite({
          client,
          appId,
          patch,
          isMounted: () => mountedRef.current,
        }),
    })
      .then((outcome) => {
        actionRef.current = false;
        if (!mountedRef.current) {
          return;
        }
        setActiveWrite(null);
        if (outcome.saved !== null) {
          onSavedRef.current({ appId, settings: outcome.saved });
          showSuccess({ kind, saved: outcome.saved });
        } else {
          showFailure({ kind, patch, rejection: outcome.rejection });
        }
        onBusyChangeRef.current(false);
        if (outcome.refused) {
          onWriteRefusedRef.current?.({ appId });
        }
      })
      .catch(() => {
        // `work` never ran (a second action while one is in flight): release the locks.
        actionRef.current = false;
        setActiveWrite(null);
        onBusyChangeRef.current(false);
      });
  }

  function handlePauseToggle() {
    startWrite({ kind: 'pause', patch: { paused: !paused } });
  }

  function handleSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (blocked || actionRef.current || capBounds === null) {
      return;
    }
    const value = parseCapDraft({ draft, bounds: capBounds });
    if (value === null) {
      setCapStatus('');
      setCapFormError('');
      setCapFieldError(strings.remindersCapFieldError(capBounds));
      capInputRef.current?.focus();
      return;
    }
    startWrite({ kind: 'save', patch: { capOverride: value } });
  }

  function handleClear() {
    if (settings.capOverride === null) {
      return;
    }
    startWrite({ kind: 'clear', patch: { capOverride: null } });
  }

  function handleDraftChange(value: string) {
    if (writing || noCatalog) {
      return;
    }
    setDraft(value);
    setTouched(true);
    setCapFieldError('');
    setCapStatus('');
  }

  const savePending = activeWrite === 'save';
  const clearPending = activeWrite === 'clear';
  const saveInert = blocked || noCatalog;
  const clearInert = blocked || settings.capOverride === null;
  const capDescribedBy = blocked ? blockedNoteId : capHintId;

  return (
    <section className="destination-form reminders__controls" aria-labelledby={headingId}>
      <h3 id={headingId}>{strings.remindersControlsHeading}</h3>
      <p className="reminders__controls-hint">{strings.remindersControlsHint}</p>
      <div className="reminders__pause">
        {/* Derived from settings on every render, so it can never disagree with the trigger. */}
        <p role="status" aria-live="polite" className="reminders__pause-status">
          {paused
            ? strings.remindersPauseStatusPaused({ appId })
            : strings.remindersPauseStatusActive({ appId })}
        </p>
        <ConfirmButton
          className={`destination-form__button destination-form__button--${paused ? 'primary' : 'danger'}`}
          tone={paused ? 'primary' : 'danger'}
          triggerLabel={paused ? strings.remindersResumeTrigger : strings.remindersPauseTrigger}
          confirmLabel={paused ? strings.remindersResumeTrigger : strings.remindersPauseTrigger}
          busyLabel={paused ? strings.remindersResumeBusy : strings.remindersPauseBusy}
          dialogTitle={
            paused ? strings.remindersResumeDialogTitle : strings.remindersPauseDialogTitle
          }
          dismissLabel={paused ? strings.remindersResumeDismiss : strings.remindersPauseDismiss}
          confirmNotice={
            paused
              ? strings.remindersResumeNotice({ appId })
              : strings.remindersPauseNotice({ appId })
          }
          dialogItem={{ label: strings.remindersDialogItemLabel, value: appId }}
          busy={activeWrite === 'pause'}
          blocked={blocked}
          blockedDescribedBy={blockedNoteId}
          onConfirm={handlePauseToggle}
        />
      </div>
      <p role="alert" className="destination-form__error">
        {pauseError}
      </p>
      <hr className="reminders__controls-divider" />
      <form noValidate onSubmit={handleSave} className="reminders__cap-form">
        <div className="destination-form__field">
          <label htmlFor={capInputId}>{strings.remindersCapLabel}</label>
          <p id={capHintId} className="destination-form__hint">
            {capHintText({ appId, settings })}
          </p>
          <div className="reminders__cap-row">
            <input
              ref={capInputRef}
              id={capInputId}
              type="text"
              inputMode="numeric"
              autoComplete="off"
              value={draft}
              readOnly={noCatalog || writing}
              aria-disabled={noCatalog ? 'true' : undefined}
              aria-invalid={capFieldError !== '' ? 'true' : undefined}
              aria-describedby={describedBy({
                fieldId: capInputId,
                hasHint: true,
                hintId: capHintId,
                error: capFieldError || undefined,
              })}
              onChange={(event) => handleDraftChange(event.target.value)}
            />
            <button
              type="submit"
              className="destination-form__button destination-form__button--primary"
              aria-disabled={saveInert || savePending ? 'true' : undefined}
              aria-busy={savePending ? 'true' : undefined}
              aria-describedby={capDescribedBy}
            >
              {savePending ? strings.remindersCapSaveBusy : strings.remindersCapSave}
            </button>
            <button
              type="button"
              className="destination-form__button"
              aria-disabled={clearInert || clearPending ? 'true' : undefined}
              aria-busy={clearPending ? 'true' : undefined}
              aria-describedby={capDescribedBy}
              onClick={handleClear}
            >
              {clearPending ? strings.remindersCapClearBusy : strings.remindersCapClear}
            </button>
          </div>
          <p id={fieldErrorId({ fieldId: capInputId })} className="destination-form__field-error">
            {capFieldError}
          </p>
        </div>
        <p role="status" className="destination-form__hint destination-form__hint--status">
          {capStatus}
        </p>
        <p role="alert" className="destination-form__error">
          {capFormError}
        </p>
      </form>
      {blocked && (
        <p id={blockedNoteId} className="reminders__controls-blocked">
          {strings.remindersControlsBlocked}
        </p>
      )}
    </section>
  );
}
