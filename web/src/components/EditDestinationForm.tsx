import { useEffect, useRef, useState } from 'react';
import type { ChangeEvent, FormEvent, JSX, RefObject } from 'react';

import { ApiError } from '../api/client';
import type {
  DestinationKind,
  DestinationSummary,
  RotateSecretResult,
} from '../api/deliveryClient';
import { NO_KNOWN_APPS } from '../knownApps';
import type { KnownApps } from '../knownApps';
import { strings } from '../strings';
import { fieldsFor, inputAttributesFor, validateField } from './destinationFields';
import { DestinationSharedApps } from './DestinationSharedApps';
import type { SharedAppMode, SharedAppOutcome } from './DestinationSharedApps';
import type { ConfirmStep } from './EditModal';
import './DestinationForm.css';

const OVERLAP_HOURS = [1, 24, 168] as const;
const DEFAULT_OVERLAP_HOURS = 24;
const PREVIOUS_EXPIRES_KEY = 'previous_secret_expires_at';
const SIGNING_SECRET_KEY = 'signing_secret';
const KIND_OPTIONS: readonly DestinationKind[] = ['business', 'health'];

/**
 * How a kind change settled. `rowGone` means the row no longer exists (a 404, or the refreshed
 * list does not list it), so the form must stay silent: the dialog shows its row-gone notice.
 */
export type ChangeKindOutcome =
  { rowGone: false; destination: DestinationSummary } | { rowGone: true };

/** The changed fields an edit sends; empty/omitted sections are not sent. */
export interface EditDestinationSubmission {
  config?: Record<string, string>;
  secrets?: Record<string, string>;
}

interface EditDestinationFormProps {
  destination: DestinationSummary;
  saving: boolean;
  rotating: boolean;
  /** A kind PATCH is in flight for this destination. */
  changingKind: boolean;
  /** The edited row no longer exists (backstop for the `rowGone` outcome of a kind change). */
  rowGone: boolean;
  onSave: (submission: EditDestinationSubmission) => Promise<void>;
  onRotate: (overlapHours: number) => Promise<RotateSecretResult>;
  /** Changes only the kind; rejects on a real failure, resolves `{rowGone: true}` when the row is gone. */
  onChangeKind: (params: { name: string; kind: DestinationKind }) => Promise<ChangeKindOutcome>;
  /** Close the editor (Close button or an untouched Save); the dialog's guarded close. */
  onClose: () => void;
  /** Asks the dialog to show its in-dialog confirm step (Rotate). */
  onRequestConfirm: (step: ConfirmStep) => void;
  /** Reports whether the form holds unsaved edits (false again on unmount). */
  onDirtyChange?: (dirty: boolean) => void;
  /**
   * Called after a successful rotate once the form has re-synced; `dirty` is judged against the
   * re-synced baseline using the values at resolution time.
   */
  onRotated?: (outcome: { dirty: boolean }) => void;
  /** The dialog's initial-focus target: the first field. */
  firstFieldRef?: RefObject<HTMLInputElement | null>;
  /** The live row of the reloaded list; the "Also usable by" section renders from it. */
  liveDestination?: DestinationSummary;
  /** The apps an operator can pick for a share; absent means none known (no controls). */
  knownApps?: KnownApps;
  /** A share add or remove is in flight for this destination. */
  sharing?: boolean;
  /** Adds or removes a share; absent means the section shows no controls. */
  onChangeSharedApp?: (params: {
    name: string;
    appId: string;
    mode: SharedAppMode;
  }) => Promise<SharedAppOutcome>;
}

type Values = Record<string, string>;

function previousSecretStillValid(expiresAt: string | undefined): boolean {
  if (expiresAt === undefined) {
    return false;
  }
  const parsed = Date.parse(expiresAt);
  return !Number.isNaN(parsed) && parsed > Date.now();
}

/** True when a config field differs from the baseline or a typed secret (other than `ignore`) exists. */
function hasUnsavedEdits({
  fields,
  baseline,
  configValues,
  secretValues,
  ignoreSecret,
}: {
  fields: ReturnType<typeof fieldsFor>;
  baseline: Values;
  configValues: Values;
  secretValues: Values;
  ignoreSecret?: string;
}): boolean {
  return fields.some((field) =>
    field.section === 'config'
      ? (configValues[field.key] ?? '').trim() !== (baseline[field.key] ?? '')
      : field.key !== ignoreSecret && (secretValues[field.key] ?? '') !== '',
  );
}

/**
 * Edit form for one destination, rendered inside the shared edit dialog. Config fields are prefilled; secrets are
 * write-only (blank = keep, masked value only in the placeholder); the webhook and Discord URL
 * inputs are plain text but still write-only. The baseline
 * the changed-keys diff is computed against is snapshotted when the editor
 * opens and a list refresh never touches typed values. The single exception is
 * a successful Rotate: only untouched config fields and the baseline re-sync
 * from the returned destination, and the typed signing secret is cleared so a
 * later Save can never overwrite the freshly rotated secret.
 */
export function EditDestinationForm({
  destination,
  saving,
  rotating,
  changingKind,
  rowGone,
  onSave,
  onRotate,
  onChangeKind,
  onClose,
  onRequestConfirm,
  onDirtyChange,
  onRotated,
  firstFieldRef: firstFieldRefProp,
  liveDestination,
  knownApps = NO_KNOWN_APPS,
  sharing = false,
  onChangeSharedApp,
}: EditDestinationFormProps): JSX.Element {
  const fields = fieldsFor(destination.type);
  const [baselineConfig, setBaselineConfig] = useState<Record<string, string>>(
    () => destination.config,
  );
  const [configValues, setConfigValues] = useState<Record<string, string>>(() => ({
    ...destination.config,
  }));
  const [secretValues, setSecretValues] = useState<Record<string, string>>({});
  const [overlapHours, setOverlapHours] = useState<number>(DEFAULT_OVERLAP_HOURS);
  const [error, setError] = useState<string | null>(null);
  const [baselineKind, setBaselineKind] = useState<DestinationKind>(destination.kind);
  const [pickedKind, setPickedKind] = useState<DestinationKind>(destination.kind);
  const [kindStatus, setKindStatus] = useState('');
  const busy = saving || rotating || changingKind || sharing;
  const rowGoneRef = useRef(rowGone);
  const touchedConfig = useRef(new Set<string>());
  const localFirstFieldRef = useRef<HTMLInputElement | null>(null);
  const firstFieldRef = firstFieldRefProp ?? localFirstFieldRef;

  // Mirrors of the typed values for the rotate callback, which resolves after the click's render.
  const configValuesRef = useRef(configValues);
  const secretValuesRef = useRef(secretValues);
  useEffect(() => {
    configValuesRef.current = configValues;
    secretValuesRef.current = secretValues;
    rowGoneRef.current = rowGone;
  });

  const dirty = hasUnsavedEdits({ fields, baseline: baselineConfig, configValues, secretValues });
  const onDirtyChangeRef = useRef(onDirtyChange);
  useEffect(() => {
    onDirtyChangeRef.current = onDirtyChange;
  });
  useEffect(() => {
    onDirtyChangeRef.current?.(dirty);
  }, [dirty]);
  useEffect(
    () => () => {
      onDirtyChangeRef.current?.(false);
    },
    [],
  );

  function handleSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // A save and a rotate never overlap: the save would close the dialog under the rotate.
    if (busy) {
      return;
    }
    setKindStatus('');

    const changedConfig: Record<string, string> = {};
    const changedSecrets: Record<string, string> = {};
    for (const field of fields) {
      if (field.section === 'config') {
        const value = configValues[field.key] ?? '';
        if (value.trim() === (baselineConfig[field.key] ?? '')) {
          continue;
        }
        const problem = validateField({ field, value, required: true });
        if (problem !== null) {
          setError(problem);
          return;
        }
        changedConfig[field.key] = value.trim();
      } else {
        const value = secretValues[field.key] ?? '';
        if (value === '') {
          continue;
        }
        const problem = validateField({ field, value, required: false });
        if (problem !== null) {
          setError(problem);
          return;
        }
        changedSecrets[field.key] = value;
      }
    }

    const hasConfig = Object.keys(changedConfig).length > 0;
    const hasSecrets = Object.keys(changedSecrets).length > 0;
    setError(null);
    if (!hasConfig && !hasSecrets) {
      onClose();
      return;
    }
    onSave({
      config: hasConfig ? changedConfig : undefined,
      secrets: hasSecrets ? changedSecrets : undefined,
    }).catch((rejection: unknown) => {
      setError(rejection instanceof ApiError ? rejection.message : strings.genericError);
    });
  }

  function handleRotate() {
    setError(null);
    setKindStatus('');
    onRotate(overlapHours)
      .then((result) => {
        const nextConfig = result.destination.config;
        setBaselineConfig(nextConfig);
        setConfigValues((current) => {
          const resynced = { ...current };
          for (const field of fields) {
            if (field.section === 'config' && !touchedConfig.current.has(field.key)) {
              resynced[field.key] = nextConfig[field.key] ?? '';
            }
          }
          return resynced;
        });
        setSecretValues((current) => ({ ...current, [SIGNING_SECRET_KEY]: '' }));
        // Judged against the new baseline with the values typed while the request was pending:
        // untouched fields now equal `nextConfig`, so only touched fields and non-signing
        // secrets can still be unsaved.
        const latestConfig = { ...configValuesRef.current };
        for (const field of fields) {
          if (field.section === 'config' && !touchedConfig.current.has(field.key)) {
            latestConfig[field.key] = nextConfig[field.key] ?? '';
          }
        }
        onRotated?.({
          dirty: hasUnsavedEdits({
            fields,
            baseline: nextConfig,
            configValues: latestConfig,
            secretValues: secretValuesRef.current,
            ignoreSecret: SIGNING_SECRET_KEY,
          }),
        });
      })
      .catch((rejection: unknown) => {
        setError(rejection instanceof ApiError ? rejection.message : strings.genericError);
      });
  }

  const isWebhook = destination.type === 'webhook';
  const invalidatesPrevious = previousSecretStillValid(baselineConfig[PREVIOUS_EXPIRES_KEY]);

  const kindHeadingId = `edit-dest-kind-heading-${destination.name}`;
  const kindSelectId = `edit-dest-kind-${destination.name}`;
  const kindHintId = `edit-dest-kind-hint-${destination.name}`;

  function handleKindPick(event: ChangeEvent<HTMLSelectElement>) {
    // aria-disabled does not stop a native select changing; a pick during a flight is dropped.
    const picked = KIND_OPTIONS.find((kind) => kind === event.target.value);
    if (busy || picked === undefined) {
      return;
    }
    setPickedKind(picked);
    setError(null);
    setKindStatus('');
  }

  function handleChangeKind(kind: DestinationKind) {
    setError(null);
    setKindStatus('');
    onChangeKind({ name: destination.name, kind })
      .then((outcome) => {
        if (outcome.rowGone || rowGoneRef.current) {
          return;
        }
        const settledKind = outcome.destination.kind;
        setBaselineKind(settledKind);
        setPickedKind(settledKind);
        setKindStatus(
          strings.kindChanged({
            name: destination.name,
            kind: strings.fillKindLabels[settledKind],
          }),
        );
      })
      .catch((rejection: unknown) => {
        setError(rejection instanceof ApiError ? rejection.message : strings.genericError);
      });
  }

  function requestChangeKind() {
    if (busy || pickedKind === baselineKind) {
      return;
    }
    const kind = pickedKind;
    const confirmLabel = strings.confirmChangeKind({ kind: strings.fillKindLabels[kind] });
    onRequestConfirm({
      message: strings.confirmChangeKindMessage({
        name: destination.name,
        from: strings.fillKindLabels[baselineKind],
        to: strings.fillKindLabels[kind],
        consequence: strings.changeKindConsequence[kind],
      }),
      confirmLabel,
      cancelLabel: strings.cancelAction,
      onConfirm: () => handleChangeKind(kind),
      onCancel: () => undefined,
    });
  }

  function requestRotate() {
    if (busy) {
      return;
    }
    const confirmLabel = strings.confirmRotateDestination({ name: destination.name });
    onRequestConfirm({
      message: invalidatesPrevious
        ? `${confirmLabel}. ${strings.rotateInvalidatesPrevious}`
        : confirmLabel,
      confirmLabel,
      cancelLabel: strings.cancelAction,
      onConfirm: handleRotate,
      onCancel: () => undefined,
    });
  }

  return (
    <div className="destination-form">
      <form
        aria-label={strings.editDestination({ name: destination.name })}
        onSubmit={handleSave}
        noValidate
      >
        <div className="destination-form__grid">
          {fields.map((field, index) => {
            const inputId = `edit-dest-${field.key}-${destination.name}`;
            const isSecret = field.section === 'secret';
            const masked = destination.secrets[field.key];
            const inputAttributes = inputAttributesFor({ field, masked: isSecret });
            return (
              <div key={field.key} className="destination-form__field">
                <label htmlFor={inputId}>{field.label}</label>
                <input
                  ref={index === 0 ? firstFieldRef : undefined}
                  id={inputId}
                  {...inputAttributes}
                  placeholder={
                    isSecret && masked !== undefined
                      ? `${masked} ${strings.destLeaveBlank}`
                      : undefined
                  }
                  value={
                    isSecret ? (secretValues[field.key] ?? '') : (configValues[field.key] ?? '')
                  }
                  onChange={(event) => {
                    const { value } = event.target;
                    if (isSecret) {
                      setSecretValues((current) => ({ ...current, [field.key]: value }));
                    } else {
                      touchedConfig.current.add(field.key);
                      setConfigValues((current) => ({ ...current, [field.key]: value }));
                    }
                  }}
                />
              </div>
            );
          })}
        </div>
        <p className="destination-form__hint">{strings.destEditSecretsHint}</p>

        <div className="destination-form__actions">
          <button
            type="submit"
            className="destination-form__button destination-form__button--primary"
            aria-disabled={busy ? 'true' : undefined}
          >
            {saving
              ? strings.savingDestination
              : strings.saveDestination({ name: destination.name })}
          </button>
          {isWebhook && (
            <>
              <label
                htmlFor={`rotate-overlap-${destination.name}`}
                className="destination-form__inline-label"
              >
                {strings.rotateOverlapLabel}
              </label>
              <select
                id={`rotate-overlap-${destination.name}`}
                className="destination-form__select"
                value={overlapHours}
                onChange={(event) => setOverlapHours(Number(event.target.value))}
              >
                {OVERLAP_HOURS.map((hours) => (
                  <option key={hours} value={hours}>
                    {strings.rotateOverlapOptions[hours]}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="destination-form__button destination-form__button--danger"
                aria-disabled={busy ? 'true' : undefined}
                onClick={requestRotate}
              >
                {rotating
                  ? strings.rotatingDestination
                  : strings.rotateDestination({ name: destination.name })}
              </button>
            </>
          )}
          <button
            type="button"
            className="destination-form__button destination-form__button--ghost"
            aria-disabled={busy ? 'true' : undefined}
            onClick={onClose}
          >
            {strings.closeEditAction}
          </button>
        </div>
        {isWebhook && <p className="destination-form__hint">{strings.rotateHint}</p>}

        <div role="group" aria-labelledby={kindHeadingId} className="destination-form__field">
          <h3 id={kindHeadingId}>{strings.fillMetaKind}</h3>
          <div className="destination-form__actions">
            <label htmlFor={kindSelectId} className="destination-form__inline-label">
              {strings.changeKindLabel}
            </label>
            <select
              id={kindSelectId}
              className="destination-form__select"
              value={pickedKind}
              aria-describedby={kindHintId}
              aria-disabled={busy ? 'true' : undefined}
              onChange={handleKindPick}
            >
              {KIND_OPTIONS.map((kind) => (
                <option key={kind} value={kind}>
                  {strings.fillKindLabels[kind]}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="destination-form__button destination-form__button--danger"
              aria-disabled={busy || pickedKind === baselineKind ? 'true' : undefined}
              onClick={requestChangeKind}
            >
              {changingKind ? strings.changingKind : strings.changeKindAction}
            </button>
          </div>
          <p id={kindHintId} className="destination-form__hint">
            {strings.currentKindHint({ kind: strings.fillKindLabels[baselineKind] })}
          </p>
          <p
            role="status"
            aria-live="polite"
            className="destination-form__hint destination-form__hint--status"
          >
            {kindStatus}
          </p>
          {error !== null && (
            <p role="alert" className="destination-form__error">
              {error}
            </p>
          )}
        </div>

        {onChangeSharedApp !== undefined && (
          <DestinationSharedApps
            destination={liveDestination ?? destination}
            knownApps={knownApps}
            busy={busy}
            onChangeSharedApp={onChangeSharedApp}
            onRequestConfirm={onRequestConfirm}
          />
        )}
      </form>
    </div>
  );
}
