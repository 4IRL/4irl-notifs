import { useEffect, useRef, useState } from 'react';
import type { ChangeEvent, JSX } from 'react';

import { ApiError } from '../api/client';
import type { DestinationSummary } from '../api/deliveryClient';
import { knownAppOptionText } from '../knownApps';
import type { KnownApp, KnownApps } from '../knownApps';
import { strings } from '../strings';
import type { ConfirmStep } from './EditModal';
import { classifyOwner } from './ownership';
import './DestinationForm.css';

/** How an Add or Remove settled: `confirmed` is true only when the reloaded live row shows it. */
export interface SharedAppOutcome {
  confirmed: boolean;
}

export type SharedAppMode = 'add' | 'remove';

interface DestinationSharedAppsProps {
  /** The LIVE row from the reloaded list (falls back to the dialog snapshot when it is gone). */
  destination: DestinationSummary;
  knownApps: KnownApps;
  /** An add or remove (or any other action on the row) is in flight. */
  busy: boolean;
  /** Runs the call and the reload; rejects with the server's error (a 409 message is shown as is). */
  onChangeSharedApp: (params: {
    name: string;
    appId: string;
    mode: SharedAppMode;
  }) => Promise<SharedAppOutcome>;
  /** Asks the dialog to show its in-dialog confirm step (Remove). */
  onRequestConfirm: (step: ConfirmStep) => void;
}

interface PendingFocus {
  removed: string;
  neighbour: string | null;
}

/**
 * The "Also usable by" section of the destination edit dialog: which other apps the operator lets
 * use an app-owned destination. Independent of Save and dirty tracking (like the Kind group). It
 * never offers controls for an operator-owned or unknown-owner row, or while the known apps are
 * unavailable (fail closed).
 */
export function DestinationSharedApps({
  destination,
  knownApps,
  busy,
  onChangeSharedApp,
  onRequestConfirm,
}: DestinationSharedAppsProps): JSX.Element {
  const owner = classifyOwner(destination);
  const { name, sharedApps } = destination;
  const [picked, setPicked] = useState('');
  const [status, setStatus] = useState('');
  const [error, setError] = useState<string | null>(null);
  // Recorded when a Remove is requested (not after it resolves), so the effect below cannot miss
  // the commit of the reloaded row.
  const pendingFocusRef = useRef<PendingFocus | null>(null);
  // The app an Add is about to show; its focus lands once the reloaded row has committed.
  const pendingAddRef = useRef<string | null>(null);
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const addButtonRef = useRef<HTMLButtonElement | null>(null);
  const removeButtonRefs = useRef(new Map<string, HTMLButtonElement>());

  const headingId = `edit-dest-shared-heading-${name}`;
  const selectId = `edit-dest-shared-add-${name}`;
  const hintId = `edit-dest-shared-hint-${name}`;

  // After a Remove, EditModal first restores focus to the (now gone) Remove button; this passive
  // effect runs after the reloaded row commits and so wins: neighbour's Remove, else the heading.
  useEffect(() => {
    const pending = pendingFocusRef.current;
    if (pending === null || sharedApps.includes(pending.removed)) {
      return;
    }
    pendingFocusRef.current = null;
    const target =
      pending.neighbour === null ? null : (removeButtonRefs.current.get(pending.neighbour) ?? null);
    (target ?? headingRef.current)?.focus();
  }, [sharedApps]);

  // After an Add: the Add button, or the heading when the Add row went away (every app has access).
  useEffect(() => {
    const added = pendingAddRef.current;
    if (added === null || !sharedApps.includes(added)) {
      return;
    }
    pendingAddRef.current = null;
    (addButtonRef.current ?? headingRef.current)?.focus();
  }, [sharedApps]);

  const knownById = new Map<string, KnownApp>(
    knownApps.options.map((option) => [option.appId, option]),
  );
  function labelOf(appId: string): string {
    const known = knownById.get(appId);
    return known === undefined ? appId : knownAppOptionText(known);
  }

  const heading = (
    <h3 id={headingId} tabIndex={-1} ref={headingRef}>
      {strings.sharedAppsHeading}
    </h3>
  );

  if (owner.kind === 'operator') {
    return (
      <div role="group" aria-labelledby={headingId} className="destination-form__field">
        {heading}
        <p className="destination-form__hint">{strings.sharedAppsOperatorNote}</p>
      </div>
    );
  }
  if (owner.kind !== 'app') {
    return (
      <div role="group" aria-labelledby={headingId} className="destination-form__field">
        {heading}
        <p className="destination-form__hint">{strings.sharedAppsUnknownOwnerHint}</p>
      </div>
    );
  }
  // Fail closed: only a fully loaded app list may drive the picker (not loading, none or incomplete).
  if (knownApps.status !== 'ready') {
    return (
      <div role="group" aria-labelledby={headingId} className="destination-form__field">
        {heading}
        <p className="destination-form__hint">{strings.sharedAppsAppsUnavailableHint}</p>
      </div>
    );
  }

  const ownerAppId = owner.appId;
  const addable = knownApps.options.filter(
    (option) => option.appId !== ownerAppId && !sharedApps.includes(option.appId),
  );

  function focusOrigin({ appId, mode }: { appId: string; mode: SharedAppMode }) {
    const target = mode === 'add' ? addButtonRef.current : removeButtonRefs.current.get(appId);
    // The Add row unmounts once every known app has access, so fall back to the heading.
    (target ?? headingRef.current)?.focus();
  }

  async function runChange({ appId, mode }: { appId: string; mode: SharedAppMode }) {
    setError(null);
    setStatus('');
    const index = sharedApps.indexOf(appId);
    const neighbour = sharedApps[index + 1] ?? sharedApps[index - 1] ?? null;
    if (mode === 'remove') {
      pendingFocusRef.current = { removed: appId, neighbour };
    } else {
      pendingAddRef.current = appId;
    }
    try {
      const outcome = await onChangeSharedApp({ name, appId, mode });
      if (!outcome.confirmed) {
        pendingFocusRef.current = null;
        pendingAddRef.current = null;
        setError(
          mode === 'add'
            ? strings.sharedAppsAddRefreshFailed({ name, app: appId })
            : strings.sharedAppsRemoveRefreshFailed({ name, app: appId }),
        );
        focusOrigin({ appId, mode });
        return;
      }
      if (mode === 'add') {
        setPicked('');
        setStatus(strings.sharedAppsAdded({ name, app: appId }));
      } else {
        setStatus(strings.sharedAppsRemoved({ name, app: appId }));
      }
    } catch (rejection: unknown) {
      pendingFocusRef.current = null;
      pendingAddRef.current = null;
      setError(rejection instanceof ApiError ? rejection.message : strings.genericError);
      focusOrigin({ appId, mode });
    }
  }

  function handlePick(event: ChangeEvent<HTMLSelectElement>) {
    // aria-disabled does not stop a native select changing; a pick during a flight is dropped.
    if (busy) {
      return;
    }
    const choice = addable.find((option) => option.appId === event.target.value);
    setPicked(choice === undefined ? '' : choice.appId);
    setError(null);
    setStatus('');
  }

  function handleAdd() {
    const choice = addable.find((option) => option.appId === picked);
    if (busy || choice === undefined) {
      return;
    }
    runChange({ appId: choice.appId, mode: 'add' }).catch(() => undefined);
  }

  function requestRemove(appId: string) {
    if (busy) {
      return;
    }
    const app = labelOf(appId);
    onRequestConfirm({
      message: strings.sharedAppsConfirmRemoveMessage({ name, app }),
      confirmLabel: strings.sharedAppsConfirmRemove({ name, app }),
      cancelLabel: strings.cancelAction,
      onConfirm: () => {
        runChange({ appId, mode: 'remove' }).catch(() => undefined);
      },
      onCancel: () => undefined,
    });
  }

  return (
    <div role="group" aria-labelledby={headingId} className="destination-form__field">
      {heading}
      <p id={hintId} className="destination-form__hint">
        {strings.sharedAppsOwnerHint({ owner: ownerAppId })}
      </p>
      {sharedApps.length === 0 ? (
        <p className="destination-form__hint">{strings.sharedAppsNone}</p>
      ) : (
        <ul className="destination-form__shared-list" role="list">
          {sharedApps.map((appId) => (
            <li key={appId} className="destination-form__shared-row">
              <span className="owner-badge owner-badge--shared destination-form__shared-chip">
                {labelOf(appId)}
              </span>
              <button
                type="button"
                ref={(element) => {
                  if (element === null) {
                    removeButtonRefs.current.delete(appId);
                  } else {
                    removeButtonRefs.current.set(appId, element);
                  }
                }}
                className="destination-form__button destination-form__button--danger"
                aria-label={strings.sharedAppsRemoveLabel({ name, app: labelOf(appId) })}
                aria-disabled={busy ? 'true' : undefined}
                onClick={() => requestRemove(appId)}
              >
                {strings.sharedAppsRemoveAction}
              </button>
            </li>
          ))}
        </ul>
      )}
      {addable.length === 0 ? (
        <p className="destination-form__hint">{strings.sharedAppsNoMoreApps}</p>
      ) : (
        <div className="destination-form__actions destination-form__shared-add">
          <label htmlFor={selectId} className="destination-form__inline-label">
            {strings.sharedAppsAddLabel}
          </label>
          <select
            id={selectId}
            className="destination-form__select"
            value={picked}
            aria-describedby={hintId}
            aria-disabled={busy ? 'true' : undefined}
            onChange={handlePick}
          >
            <option value="">{strings.sharedAppsAddPlaceholder}</option>
            {addable.map((option) => (
              <option key={option.appId} value={option.appId}>
                {knownAppOptionText(option)}
              </option>
            ))}
          </select>
          <button
            type="button"
            ref={addButtonRef}
            className="destination-form__button"
            aria-disabled={busy || picked === '' ? 'true' : undefined}
            onClick={handleAdd}
          >
            {strings.sharedAppsAddAction}
          </button>
        </div>
      )}
      <p
        role="status"
        aria-live="polite"
        className="destination-form__hint destination-form__hint--status"
      >
        {status}
      </p>
      <p role="alert" className="destination-form__error" hidden={error === null}>
        {error}
      </p>
    </div>
  );
}
