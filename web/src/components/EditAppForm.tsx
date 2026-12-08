import { useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';

import type { ProvisionAppResult } from '../api/client';
import { ApiError } from '../api/client';
import type { AppSummary, UpdateAppParams } from '../api/personClient';
import { strings } from '../strings';
import type { ConfirmStep } from './EditModal';
import './EditAppForm.css';

/** Props for EditAppForm. */
interface EditAppFormProps {
  app: AppSummary;
  onUpdateApp: (params: UpdateAppParams) => Promise<void>;
  onRemintToken: (params: { appId: string; rotate: boolean }) => Promise<ProvisionAppResult>;
  /** The dialog's guarded close (Close button, or an untouched Save). */
  onClose: () => void;
  /** Asks the dialog to show its in-dialog confirm step (Revoke & re-mint). */
  onRequestConfirm: (step: ConfirmStep) => void;
  /** Reports whether the form holds unsaved edits (false again on unmount). */
  onDirtyChange?: (dirty: boolean) => void;
  /** True while a Save or a (re-)mint is in flight; false again on unmount. */
  onBusyChange?: (busy: boolean) => void;
  /** The dialog's initial-focus target: the display-name input. */
  firstFieldRef?: RefObject<HTMLInputElement | null>;
}

interface Baseline {
  displayName: string;
}

function normalised({ displayName }: { displayName: string }): Baseline {
  return { displayName: displayName.trim() };
}

/**
 * Edit form for a single app, rendered inside the shared edit dialog: edit
 * display_name, plus the two publisher-token controls.
 * "Re-mint" is additive (zero-downtime — the old token stays valid); "Revoke &
 * re-mint" is a hard rotation gated behind the dialog's confirm step, because it
 * revokes the live token and breaks the app's publishing until it is redeployed.
 * Both announce success in an in-form status region; the token is never shown.
 */
export function EditAppForm({
  app,
  onUpdateApp,
  onRemintToken,
  onClose,
  onRequestConfirm,
  onDirtyChange,
  onBusyChange,
  firstFieldRef,
}: EditAppFormProps) {
  const [baseline, setBaseline] = useState<Baseline>(() =>
    normalised({ displayName: app.displayName }),
  );
  const [displayName, setDisplayName] = useState(app.displayName);
  const [error, setError] = useState<string | null>(null);
  const [mintStatus, setMintStatus] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [isMinting, setIsMinting] = useState(false);

  const current = normalised({ displayName });
  const dirty = current.displayName !== baseline.displayName;
  const busy = isSaving || isMinting;

  const callbacks = useRef({ onDirtyChange, onBusyChange });
  useEffect(() => {
    callbacks.current = { onDirtyChange, onBusyChange };
  });
  useEffect(() => {
    callbacks.current.onDirtyChange?.(dirty);
  }, [dirty]);
  useEffect(() => {
    callbacks.current.onBusyChange?.(busy);
  }, [busy]);
  useEffect(
    () => () => {
      callbacks.current.onDirtyChange?.(false);
      callbacks.current.onBusyChange?.(false);
    },
    [],
  );

  function handleSave(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // A save and a mint never overlap: either would close or replace the other's result.
    if (busy) {
      return;
    }

    if (displayName.trim() === '') {
      setError(strings.invalidDisplayName);
      return;
    }

    setError(null);
    setMintStatus(null);
    // Nothing changed: close like the other forms, with no request and no result.
    if (!dirty) {
      onClose();
      return;
    }
    setIsSaving(true);
    const saved = normalised({ displayName });
    onUpdateApp({ appId: app.appId, displayName: saved.displayName })
      .then(() => {
        // The saved values are the new baseline, so a dialog that stays open is clean again.
        setBaseline(saved);
      })
      .catch((rejection: unknown) => {
        setError(rejection instanceof ApiError ? rejection.message : strings.genericError);
      })
      .finally(() => {
        setIsSaving(false);
      });
  }

  function mintToken(rotate: boolean) {
    if (busy) {
      return;
    }
    setError(null);
    setMintStatus(null);
    setIsMinting(true);
    onRemintToken({ appId: app.appId, rotate })
      .then(() => {
        setMintStatus(
          rotate
            ? strings.publisherRotatedResult({ appId: app.appId })
            : strings.publisherRemintedResult({ appId: app.appId }),
        );
      })
      .catch((rejection: unknown) => {
        setError(rejection instanceof ApiError ? rejection.message : strings.genericError);
      })
      .finally(() => {
        setIsMinting(false);
      });
  }

  function requestRotate() {
    if (busy) {
      return;
    }
    onRequestConfirm({
      message: strings.rotateTokenWarning,
      confirmLabel: strings.confirmRotateTokenAction,
      cancelLabel: strings.cancelAction,
      onConfirm: () => mintToken(true),
      onCancel: () => undefined,
    });
  }

  return (
    <div className="edit-app-form">
      <form onSubmit={handleSave}>
        <label htmlFor={`edit-app-display-name-${app.appId}`}>{strings.appDisplayNameLabel}</label>
        <input
          ref={firstFieldRef}
          id={`edit-app-display-name-${app.appId}`}
          type="text"
          value={displayName}
          onChange={(event) => setDisplayName(event.target.value)}
        />

        <div className="edit-app-form__actions">
          <button
            type="submit"
            className="edit-app-form__button"
            aria-disabled={busy ? 'true' : undefined}
          >
            {isSaving ? strings.savingApp : strings.saveAction}
          </button>
          <button
            type="button"
            className="edit-app-form__button"
            aria-disabled={busy ? 'true' : undefined}
            onClick={() => mintToken(false)}
          >
            {isMinting ? strings.minting : strings.remintTokenAction}
          </button>
          <button
            type="button"
            className="edit-app-form__button edit-app-form__button--danger"
            aria-disabled={busy ? 'true' : undefined}
            onClick={requestRotate}
          >
            {strings.rotateTokenAction}
          </button>
          <button
            type="button"
            className="edit-app-form__button edit-app-form__button--ghost"
            aria-disabled={busy ? 'true' : undefined}
            onClick={onClose}
          >
            {strings.closeEditAction}
          </button>
        </div>

        <p className="edit-app-form__hint">{strings.rotateTokenWarning}</p>

        {error !== null && (
          <p role="alert" className="edit-app-form__error">
            {error}
          </p>
        )}

        {/* Always mounted so screen readers announce the text when it is filled. */}
        <div role="status" aria-atomic="false" className="edit-app-form__status">
          {mintStatus !== null && <p>{mintStatus}</p>}
        </div>
      </form>
    </div>
  );
}
