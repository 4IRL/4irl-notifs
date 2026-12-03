import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent, JSX, RefObject } from 'react';

import { ApiError } from '../api/client';
import type { DestinationSummary } from '../api/deliveryClient';
import { strings } from '../strings';
import { actorLabel } from './actorLabel';
import { fieldsFor, generateSigningSecret, validateField } from './destinationFields';
import { formatDateTimeZone } from './formatLocalTime';
import { formatRelativePast } from './formatRelative';
import { OwnerBadge } from './OwnerBadge';
import { messageOf } from './rowState';
import './DestinationForm.css';

/** What a successful fill hands the owner: the saved row and any signing secret that was sent. */
export interface FillSavedOutcome {
  saved: DestinationSummary;
  secret: string | null;
}

interface FillUrlFormProps {
  /** The row as captured when the dialog opened (the baseline until a Reload/Replace adopts a newer one). */
  destination: DestinationSummary;
  now: number;
  /** True while the owner's `'fill'` action is in flight (the dialog is busy). */
  busy: boolean;
  /** The row vanished (a 404 or a list refresh): no form actions remain. */
  gone: boolean;
  /** Runs `work` under the owner's exclusive `'fill'` guard. */
  run: (work: () => Promise<void>) => Promise<void>;
  fetchLatest: () => Promise<DestinationSummary>;
  save: (secrets: Record<string, string>) => Promise<DestinationSummary>;
  /** The refetch showed a newer `lastChangedAt`: the owner reloads the shared list. */
  onStale: () => void;
  /** A refetch or PATCH answered 404. */
  onRowGone: () => void;
  /** A Reload or Replace anyway adopted a newer row (retitles the dialog). */
  onAdopt: (destination: DestinationSummary) => void;
  onSaved: (outcome: FillSavedOutcome) => Promise<void>;
  onClose: () => void;
  onDirtyChange: (dirty: boolean) => void;
  firstFieldRef: RefObject<HTMLInputElement | null>;
}

function isNotFound(rejection: unknown): boolean {
  return rejection instanceof ApiError && rejection.status === 404;
}

function whoChanged(destination: DestinationSummary): string {
  if (destination.lastChangedBy === 'app') {
    return strings.fillWhoApp({ appId: destination.ownerAppId ?? '' });
  }
  if (destination.lastChangedBy === 'operator') {
    return strings.fillWhoOperator;
  }
  return strings.fillWhoSomeone;
}

function initialSecretOf(destination: DestinationSummary): string {
  return destination.type === 'webhook' && destination.pending ? generateSigningSecret() : '';
}

/**
 * Set URL / Replace URL form inside the fill dialog. On submit it re-reads the destination and
 * refuses to overwrite a row that changed after the dialog opened (Reload or Replace anyway).
 */
export function FillUrlForm({
  destination,
  now,
  busy,
  gone,
  run,
  fetchLatest,
  save,
  onStale,
  onRowGone,
  onAdopt,
  onSaved,
  onClose,
  onDirtyChange,
  firstFieldRef,
}: FillUrlFormProps): JSX.Element {
  const [urlField, secretField] = fieldsFor(destination.type);
  const isWebhook = destination.type === 'webhook' && secretField !== undefined;
  const idBase = useId();
  const urlErrorId = `${idBase}-url-error`;
  const secretErrorId = `${idBase}-secret-error`;
  const secretHintId = `${idBase}-secret-hint`;

  const [baseline, setBaseline] = useState(destination);
  const [url, setUrl] = useState('');
  const [generated, setGenerated] = useState(() => initialSecretOf(destination));
  const [secret, setSecret] = useState(generated);
  const [urlError, setUrlError] = useState<string | null>(null);
  const [secretError, setSecretError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [stale, setStale] = useState<DestinationSummary | null>(null);
  const [urlFocusTick, setUrlFocusTick] = useState(0);
  const secretRef = useRef<HTMLInputElement | null>(null);
  const warningRef = useRef<HTMLDivElement | null>(null);

  // The mode shown in the form: the stale warning already knows the row's newer mode.
  const shownPending = (stale ?? baseline).pending;
  const secretRequired = isWebhook && shownPending;
  const readOnly = stale !== null;

  const dirty = url !== '' || (isWebhook && (shownPending ? secret !== generated : secret !== ''));
  const onDirtyChangeRef = useRef(onDirtyChange);
  useEffect(() => {
    onDirtyChangeRef.current = onDirtyChange;
  });
  useEffect(() => {
    onDirtyChangeRef.current(dirty);
  }, [dirty]);
  useEffect(
    () => () => {
      onDirtyChangeRef.current(false);
    },
    [],
  );

  useEffect(() => {
    if (stale !== null) {
      warningRef.current?.focus();
    }
  }, [stale]);
  useEffect(() => {
    if (urlFocusTick > 0) {
      firstFieldRef.current?.focus();
    }
  }, [urlFocusTick, firstFieldRef]);

  /** Sends the typed values once, against `row`'s mode. Resolves true when the owner took over. */
  async function patch({ row, replacing }: { row: DestinationSummary; replacing: boolean }) {
    const trimmed = url.trim();
    // A row that is still pending always gets a signing secret, even if the stale path blanked it.
    const sentSecret = isWebhook && row.pending && secret === '' ? generateSigningSecret() : secret;
    const secrets: Record<string, string> = isWebhook
      ? { url: trimmed, ...(sentSecret === '' ? {} : { signing_secret: sentSecret }) }
      : { webhook_url: trimmed };
    let saved: DestinationSummary;
    try {
      saved = await save(secrets);
    } catch (rejection: unknown) {
      if (isNotFound(rejection)) {
        onRowGone();
        return;
      }
      if (replacing) {
        setStale(null);
      }
      setError(messageOf({ rejection, fallback: strings.genericError }));
      return;
    }
    try {
      await onSaved({ saved, secret: isWebhook && sentSecret !== '' ? sentSecret : null });
    } catch (rejection: unknown) {
      setError(messageOf({ rejection, fallback: strings.genericError }));
    }
  }

  /** An unexpected rejection of `run` surfaces as a generic error instead of vanishing. */
  function showUnexpected(rejection: unknown) {
    setError(messageOf({ rejection, fallback: strings.genericError }));
  }

  function validate(): boolean {
    const trimmed = url.trim();
    setError(null);
    if (trimmed === '') {
      setUrlError(strings.fillUrlRequired);
      firstFieldRef.current?.focus();
      return false;
    }
    const urlProblem = validateField({ field: urlField, value: trimmed, required: true });
    if (urlProblem !== null) {
      setUrlError(urlProblem);
      firstFieldRef.current?.focus();
      return false;
    }
    if (isWebhook && (secretRequired || secret !== '')) {
      const secretProblem = validateField({
        field: secretField,
        value: secret,
        required: secretRequired,
      });
      if (secretProblem !== null) {
        setSecretError(secretProblem);
        secretRef.current?.focus();
        return false;
      }
    }
    return true;
  }

  /** Refetches the row; a failure is reported (404 hands off to the owner) and yields null. */
  async function fetchLatestOrReport(): Promise<DestinationSummary | null> {
    try {
      return await fetchLatest();
    } catch (rejection: unknown) {
      if (isNotFound(rejection)) {
        onRowGone();
      } else {
        setError(messageOf({ rejection, fallback: strings.genericError }));
      }
      return null;
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || stale !== null || !validate()) {
      return;
    }
    run(async () => {
      const latest = await fetchLatestOrReport();
      if (latest === null) {
        return;
      }
      if (latest.lastChangedAt !== baseline.lastChangedAt) {
        onStale();
        if (latest.type === 'webhook' && !latest.pending) {
          // Only the untouched pre-generated secret is dropped; an operator-typed one is kept.
          if (secret === generated) {
            setSecret('');
          }
        } else if (latest.type === 'webhook' && secret === '') {
          setSecret(generated === '' ? generateSigningSecret() : generated);
        }
        setStale(latest);
        return;
      }
      await patch({ row: latest, replacing: false });
    }).catch(showUnexpected);
  }

  function handleReload() {
    if (busy) {
      return;
    }
    run(async () => {
      const latest = await fetchLatestOrReport();
      if (latest === null) {
        return;
      }
      const nextSecret = initialSecretOf(latest);
      let announcement = '';
      if (isWebhook && baseline.pending && !latest.pending) {
        announcement = strings.fillModeNowFilled;
      } else if (isWebhook && !baseline.pending && latest.pending) {
        announcement = strings.fillModeNowPending;
      }
      setBaseline(latest);
      onAdopt(latest);
      setUrl('');
      setGenerated(nextSecret);
      setSecret(nextSecret);
      setUrlError(null);
      setSecretError(null);
      setError(null);
      setNotice(announcement);
      setStale(null);
      setUrlFocusTick((tick) => tick + 1);
    }).catch(showUnexpected);
  }

  function handleReplaceAnyway() {
    const row = stale;
    if (busy || row === null) {
      return;
    }
    run(async () => {
      setBaseline(row);
      onAdopt(row);
      setError(null);
      await patch({ row, replacing: true });
    }).catch(showUnexpected);
  }

  const meta = stale ?? baseline;
  const titleSetting = baseline.pending;
  const showDisabledNotice = !meta.enabled;
  const showWaitingNotice = meta.enabled && (meta.pending || meta.waitingCount > 0);

  return (
    <div className="destination-form fill-form">
      <dl className="fill-form__meta">
        <div>
          <dt>{strings.fillMetaOwner}</dt>
          <dd>
            <OwnerBadge ownerKind={baseline.ownerKind} ownerAppId={baseline.ownerAppId} />
          </dd>
        </div>
        <div>
          <dt>{strings.fillMetaKind}</dt>
          <dd>{strings.fillKindLabels[baseline.kind]}</dd>
        </div>
        {baseline.waitingCount > 0 && (
          <div>
            <dt>{strings.fillMetaWaiting}</dt>
            <dd>
              {baseline.oldestWaitingAt === null
                ? strings.fillWaitingCount({ count: baseline.waitingCount })
                : strings.fillWaitingCountSince({
                    count: baseline.waitingCount,
                    when: formatRelativePast({ at: baseline.oldestWaitingAt, now }),
                  })}
            </dd>
          </div>
        )}
        <div>
          <dt>{strings.fillMetaChanged}</dt>
          <dd>
            {strings.destinationLastChanged({
              by: actorLabel(baseline.lastChangedBy),
              when: formatRelativePast({ at: baseline.lastChangedAt, now }),
            })}
          </dd>
        </div>
        {!baseline.enabled && (
          <div>
            <dt>{strings.fillMetaState}</dt>
            <dd>{strings.fillDisabledKept}</dd>
          </div>
        )}
      </dl>
      {showDisabledNotice && <p className="destination-form__hint">{strings.fillNoticeDisabled}</p>}
      {showWaitingNotice && <p className="destination-form__hint">{strings.fillNoticeWaiting}</p>}

      <form
        aria-label={
          titleSetting
            ? strings.setUrlTitle({ name: baseline.name })
            : strings.replaceUrlTitle({ name: baseline.name })
        }
        onSubmit={handleSubmit}
        noValidate
      >
        <div className="destination-form__grid">
          <div className="destination-form__field">
            <label htmlFor={`${idBase}-url`}>{urlField.label}</label>
            <input
              ref={firstFieldRef}
              id={`${idBase}-url`}
              type="password"
              autoComplete="off"
              value={url}
              readOnly={readOnly}
              aria-invalid={urlError !== null ? true : undefined}
              aria-describedby={urlError !== null ? urlErrorId : undefined}
              onChange={(event) => {
                setUrl(event.target.value);
                setUrlError(null);
              }}
            />
            {urlError !== null && (
              <p id={urlErrorId} role="alert" className="destination-form__field-error">
                {urlError}
              </p>
            )}
          </div>
          {isWebhook && (
            <div className="destination-form__field">
              <label htmlFor={`${idBase}-secret`}>
                {secretRequired
                  ? secretField.label
                  : strings.fillOptionalLabel({ label: secretField.label })}
              </label>
              <input
                ref={secretRef}
                id={`${idBase}-secret`}
                type="password"
                autoComplete="new-password"
                value={secret}
                readOnly={readOnly}
                aria-invalid={secretError !== null ? true : undefined}
                aria-describedby={
                  [
                    !secretRequired ? secretHintId : null,
                    secretError !== null ? secretErrorId : null,
                  ]
                    .filter((id) => id !== null)
                    .join(' ') || undefined
                }
                onChange={(event) => {
                  setSecret(event.target.value);
                  setSecretError(null);
                }}
              />
              {!secretRequired && (
                <p id={secretHintId} className="destination-form__hint">
                  {strings.fillSigningSecretHint}
                </p>
              )}
              {secretError !== null && (
                <p id={secretErrorId} role="alert" className="destination-form__field-error">
                  {secretError}
                </p>
              )}
            </div>
          )}
        </div>
        <p
          role="status"
          aria-live="polite"
          className="destination-form__hint destination-form__hint--status"
        >
          {notice}
        </p>

        {stale !== null && !gone && (
          <div ref={warningRef} role="alert" tabIndex={-1} className="fill-form__stale">
            <p>
              {strings.fillStaleChanged({
                who: whoChanged(stale),
                when: formatDateTimeZone({ timestamp: stale.lastChangedAt }),
                relative: formatRelativePast({ at: stale.lastChangedAt, now }),
              })}
            </p>
            <div className="destination-form__actions">
              <button
                type="button"
                className="modal__button modal__button--primary fill-form__button"
                aria-disabled={busy ? 'true' : undefined}
                onClick={handleReload}
              >
                {strings.fillReloadAction}
              </button>
              <button
                type="button"
                className="modal__button modal__button--danger fill-form__button"
                aria-disabled={busy ? 'true' : undefined}
                onClick={handleReplaceAnyway}
              >
                {strings.fillReplaceAnywayAction}
              </button>
            </div>
          </div>
        )}

        {/* A vanished row leaves Close (the dialog's own) as the only action. */}
        {!gone && (
          <div className="destination-form__actions">
            {stale === null && (
              <button
                type="submit"
                className="destination-form__button destination-form__button--primary"
                aria-disabled={busy ? 'true' : undefined}
              >
                {busy ? strings.savingDestination : strings.fillSaveAction}
              </button>
            )}
            <button
              type="button"
              className="destination-form__button destination-form__button--ghost"
              aria-disabled={busy ? 'true' : undefined}
              onClick={() => {
                if (!busy) {
                  onClose();
                }
              }}
            >
              {strings.cancelAction}
            </button>
          </div>
        )}

        {error !== null && (
          <p role="alert" className="destination-form__error">
            {error}
          </p>
        )}
      </form>
    </div>
  );
}
