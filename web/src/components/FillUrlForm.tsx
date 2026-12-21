import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent, JSX, RefObject } from 'react';

import { ApiError } from '../api/client';
import type {
  DestinationSummary,
  HeartbeatCheck,
  RouteSummary,
  UrlSuggestion,
} from '../api/deliveryClient';
import { useLatestRequest } from '../hooks/useLatestRequest';
import { strings } from '../strings';
import { actorLabel } from './actorLabel';
import { targetLabelOfUrl } from './destinationTarget';
import {
  fieldsFor,
  generateSigningSecret,
  URL_INPUT_ATTRIBUTES,
  validateField,
} from './destinationFields';
import { formatDateTimeZone } from './formatLocalTime';
import { formatRelativePast } from './formatRelative';
import { OwnerBadge } from './OwnerBadge';
import { messageOf } from './rowState';
import { groupKeyOf, groupSuggestions } from './suggestionGroups';
import './DestinationFingerprint.css';
import './DestinationForm.css';
import './visuallyHidden.css';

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
  /** Lists the owning app's saved URLs this destination can reuse. */
  fetchSuggestions: () => Promise<UrlSuggestion[]>;
  /** Heartbeat checks, to show which alert through a saved URL (admin endpoint). */
  fetchHeartbeats: () => Promise<HeartbeatCheck[]>;
  /** Routes, to show which send to a saved URL (admin endpoint). */
  fetchRoutes: () => Promise<RouteSummary[]>;
  /** The admin destinations list, to show who else uses a saved URL. */
  destinations: DestinationSummary[];
  /** The list failed to reload, so its sharing data may be out of date. */
  destinationsStale: boolean;
  /** Asks the hub to copy `source`'s saved URL into this destination (server-side). */
  copyFrom: (source: string) => Promise<DestinationSummary>;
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

function isConflict({ rejection, code }: { rejection: unknown; code: string }): boolean {
  return rejection instanceof ApiError && rejection.status === 409 && rejection.code === code;
}

type FocusTarget = 'status' | 'error' | 'url';

/** Distinct saved URLs among the suggestions (one card each). */
function countUrls(suggestions: UrlSuggestion[]): number {
  return new Set(suggestions.map(groupKeyOf)).size;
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
  fetchSuggestions,
  fetchHeartbeats,
  fetchRoutes,
  destinations,
  destinationsStale,
  copyFrom,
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

  // Saved-URL suggestions. `suggestionsKeyRef` is written only by the suggestions effect below.
  const [suggestions, setSuggestions] = useState<UrlSuggestion[] | null>(null);
  const [suggestionsLoading, setSuggestionsLoading] = useState(false);
  const [suggestionsFailed, setSuggestionsFailed] = useState(false);
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const [countAnnouncement, setCountAnnouncement] = useState('');
  const [staleFromPick, setStaleFromPick] = useState(false);
  const [focusRequest, setFocusRequest] = useState<{ target: FocusTarget; tick: number } | null>(
    null,
  );
  const suggestionsKeyRef = useRef<string | null>(null);
  const announcedKeyRef = useRef<string | null>(null);
  const suggestionsAreaRef = useRef<HTMLDivElement | null>(null);
  const statusRef = useRef<HTMLParagraphElement | null>(null);
  const loadErrorRef = useRef<HTMLParagraphElement | null>(null);
  const [heartbeats, setHeartbeats] = useState<HeartbeatCheck[] | null>(null);
  const [routes, setRoutes] = useState<RouteSummary[] | null>(null);
  const [usagePending, setUsagePending] = useState(false);
  const trackSuggestions = useLatestRequest();
  const trackHeartbeats = useLatestRequest();
  const trackRoutes = useLatestRequest();
  const latestPropsRef = useRef({ fetchSuggestions, fetchHeartbeats, fetchRoutes, onRowGone });
  useEffect(() => {
    latestPropsRef.current = { fetchSuggestions, fetchHeartbeats, fetchRoutes, onRowGone };
  });

  const suggestionsEligible =
    baseline.pending &&
    baseline.ownerKind === 'app' &&
    baseline.ownerAppId !== null &&
    (baseline.type === 'discord' || baseline.type === 'webhook');

  /**
   * The one place suggestions are fetched (effect, Retry and a refused pick's refetch). It drops
   * its answer, error, focus move and announcement when the baseline key changed meanwhile.
   */
  const loadSuggestions = useCallback(
    async ({ moveFocus }: { moveFocus: boolean }) => {
      const key = suggestionsKeyRef.current;
      if (key === null) {
        return;
      }
      setSuggestionsLoading(true);
      setSuggestionsFailed(false);
      // The usage lists never decide loading, error or focus: a rejection only marks that list
      // unknown (null), so the cards still render with an "unavailable" note.
      // They settle on their own: a slow usage endpoint never holds the cards back.
      setUsagePending(true);
      const heartbeatPromise = trackHeartbeats(
        Promise.resolve().then(() => latestPropsRef.current.fetchHeartbeats()),
      );
      const routePromise = trackRoutes(
        Promise.resolve().then(() => latestPropsRef.current.fetchRoutes()),
      );
      Promise.all([heartbeatPromise, routePromise])
        .then(([heartbeatResult, routeResult]) => {
          // A stale answer means a newer load is in flight and owns the state.
          if (suggestionsKeyRef.current !== key || heartbeatResult.stale || routeResult.stale) {
            return;
          }
          setHeartbeats(heartbeatResult.ok ? heartbeatResult.value : null);
          setRoutes(routeResult.ok ? routeResult.value : null);
          setUsagePending(false);
        })
        .catch(() => undefined);
      const result = await trackSuggestions(
        Promise.resolve().then(() => latestPropsRef.current.fetchSuggestions()),
      );
      if (suggestionsKeyRef.current !== key || result.stale) {
        return;
      }
      setSuggestionsLoading(false);
      let target: FocusTarget;
      if (!result.ok) {
        if (isNotFound(result.error)) {
          latestPropsRef.current.onRowGone();
          return;
        }
        setSuggestions(null);
        setSuggestionsFailed(true);
        target = 'error';
      } else {
        setSuggestions(result.value);
        if (result.value.length > 0 && announcedKeyRef.current !== key) {
          announcedKeyRef.current = key;
          setCountAnnouncement(strings.fillSuggestionsCount({ count: countUrls(result.value) }));
        }
        target = result.value.length > 0 ? 'status' : 'url';
      }
      const active = document.activeElement;
      const focusIsFree =
        active === document.body ||
        (suggestionsAreaRef.current !== null &&
          active !== null &&
          suggestionsAreaRef.current.contains(active));
      if (moveFocus && focusIsFree) {
        setFocusRequest((previous) => ({ target, tick: (previous?.tick ?? 0) + 1 }));
      }
    },
    [trackSuggestions, trackHeartbeats, trackRoutes],
  );

  const baselineKeyName = baseline.name;
  const baselineKeyPending = baseline.pending;
  const baselineKeyChangedAt = baseline.lastChangedAt;
  // A baseline change drops the previous baseline's list, messages and announcement (adjusted
  // during render, before the effect below starts the new fetch).
  const baselineKey = `${suggestionsEligible}|${baselineKeyName}|${baselineKeyPending}|${baselineKeyChangedAt}`;
  const [seenBaselineKey, setSeenBaselineKey] = useState(baselineKey);
  if (seenBaselineKey !== baselineKey) {
    setSeenBaselineKey(baselineKey);
    setSuggestions(null);
    setHeartbeats(null);
    setRoutes(null);
    setUsagePending(false);
    setSuggestionsLoading(false);
    setSuggestionsFailed(false);
    setUnavailable(null);
    setCountAnnouncement('');
  }
  // The key is written and nulled in a layout effect so its cleanup runs synchronously in the
  // commit: a late answer for the old baseline can never pass the key check after the new one
  // committed.
  useLayoutEffect(() => {
    if (suggestionsEligible) {
      suggestionsKeyRef.current = `${baselineKeyName}|${baselineKeyPending}|${baselineKeyChangedAt}`;
    }
    return () => {
      suggestionsKeyRef.current = null;
      announcedKeyRef.current = null;
    };
  }, [suggestionsEligible, baselineKeyName, baselineKeyPending, baselineKeyChangedAt]);
  useEffect(() => {
    if (suggestionsEligible) {
      loadSuggestions({ moveFocus: false }).catch(() => undefined);
    }
  }, [
    suggestionsEligible,
    baselineKeyName,
    baselineKeyPending,
    baselineKeyChangedAt,
    loadSuggestions,
  ]);

  useEffect(() => {
    if (focusRequest === null) {
      return;
    }
    if (focusRequest.target === 'status') {
      statusRef.current?.focus();
    } else if (focusRequest.target === 'error') {
      loadErrorRef.current?.focus();
    } else {
      firstFieldRef.current?.focus();
    }
  }, [focusRequest, firstFieldRef]);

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

  /** Shows the stale warning for `latest` and resets the signing-secret field for its mode. */
  function adoptStale(latest: DestinationSummary) {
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
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || stale !== null) {
      return;
    }
    setUnavailable(null);
    if (!validate()) {
      return;
    }
    run(async () => {
      const latest = await fetchLatestOrReport();
      if (latest === null) {
        return;
      }
      if (latest.lastChangedAt !== baseline.lastChangedAt) {
        setStaleFromPick(false);
        adoptStale(latest);
        return;
      }
      await patch({ row: latest, replacing: false });
    }).catch(showUnexpected);
  }

  function handleRetry() {
    if (busy) {
      return;
    }
    setError(null);
    setUnavailable(null);
    loadSuggestions({ moveFocus: true }).catch(() => undefined);
  }

  function handleUse(source: string) {
    if (busy || stale !== null) {
      return;
    }
    setError(null);
    setUnavailable(null);
    run(async () => {
      const latest = await fetchLatestOrReport();
      if (latest === null) {
        return;
      }
      if (latest.lastChangedAt !== baseline.lastChangedAt) {
        setStaleFromPick(true);
        adoptStale(latest);
        return;
      }
      let saved: DestinationSummary;
      try {
        saved = await copyFrom(source);
      } catch (rejection: unknown) {
        if (isNotFound(rejection)) {
          onRowGone();
        } else if (isConflict({ rejection, code: 'copy_source_unavailable' })) {
          setUnavailable(strings.fillSuggestionUnavailable({ name: source }));
          await loadSuggestions({ moveFocus: true });
        } else if (isConflict({ rejection, code: 'destination_already_filled' })) {
          const filled = await fetchLatestOrReport();
          if (filled !== null) {
            setStaleFromPick(true);
            adoptStale(filled);
          }
        } else {
          setError(messageOf({ rejection, fallback: strings.genericError }));
        }
        return;
      }
      try {
        await onSaved({ saved, secret: null });
      } catch (rejection: unknown) {
        setError(messageOf({ rejection, fallback: strings.genericError }));
      }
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
      setStaleFromPick(false);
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
      setStaleFromPick(false);
      setBaseline(row);
      onAdopt(row);
      setError(null);
      await patch({ row, replacing: true });
    }).catch(showUnexpected);
  }

  const suggestionsHeadingId = `${idBase}-suggestions-heading`;
  const groups =
    suggestions === null
      ? []
      : groupSuggestions({ suggestions, destinations, destinationsStale, heartbeats, routes });
  const suggestionsHidden = stale !== null || gone || !suggestionsEligible || !shownPending;
  let statusText = '';
  if (suggestions !== null && suggestions.length > 0) {
    statusText = strings.fillSuggestionsCount({ count: countUrls(suggestions) });
  } else if (suggestionsLoading) {
    statusText = strings.fillSuggestionsLoading;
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
            ? strings.setUrlFor({ name: baseline.name })
            : strings.replaceUrlFor({ name: baseline.name })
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
              {...URL_INPUT_ATTRIBUTES}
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
              {!staleFromPick && (
                <button
                  type="button"
                  className="modal__button modal__button--danger fill-form__button"
                  aria-disabled={busy ? 'true' : undefined}
                  onClick={handleReplaceAnyway}
                >
                  {strings.fillReplaceAnywayAction}
                </button>
              )}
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

      <div
        ref={suggestionsAreaRef}
        className="fill-form__suggestions-area"
        hidden={suggestionsHidden}
      >
        <p
          ref={statusRef}
          tabIndex={-1}
          aria-live="off"
          className="destination-form__hint fill-form__suggestions-status"
        >
          {statusText}
        </p>
        <div role="status" aria-live="polite" className="visually-hidden">
          {countAnnouncement}
        </div>
        {suggestionsFailed && (
          <div>
            <p ref={loadErrorRef} role="alert" tabIndex={-1} className="destination-form__error">
              {strings.fillSuggestionsLoadError}
            </p>
            <button
              type="button"
              className="destination-form__button destination-form__button--ghost"
              aria-disabled={busy ? 'true' : undefined}
              onClick={handleRetry}
            >
              {strings.fillSuggestionsRetry}
            </button>
          </div>
        )}
        {unavailable !== null && (
          <p role="alert" className="destination-form__error">
            {unavailable}
          </p>
        )}
        {suggestions !== null && suggestions.length > 0 && (
          <section className="fill-form__suggestions" aria-labelledby={suggestionsHeadingId}>
            <h3 id={suggestionsHeadingId}>
              {strings.fillSuggestionsHeading({ app: baseline.ownerAppId ?? '' })}
            </h3>
            <p className="destination-form__hint">{strings.fillSuggestionsHint}</p>
            {isWebhook && (
              <p className="destination-form__hint">{strings.fillSuggestionsWebhookHint}</p>
            )}
            <ul>
              {groups.map((group) => {
                const target = targetLabelOfUrl({
                  type: baseline.type,
                  maskedUrl: group.pick.maskedUrl,
                });
                const titleText = strings.fillSuggestionCardTitle({
                  target,
                  fingerprint: group.fingerprint ?? strings.fillSuggestionFingerprintUnavailable,
                });
                return (
                  <li key={group.key} className="fill-form__suggestion">
                    <div className="fill-form__suggestion-text">
                      <span className="fill-form__suggestion-name">
                        {target}
                        {strings.fillSuggestionTitleSeparator}
                        {group.fingerprint === null ? (
                          strings.fillSuggestionFingerprintUnavailable
                        ) : (
                          <span className="destinations__fingerprint" translate="no">
                            <span className="visually-hidden">
                              {strings.fillSuggestionFingerprintLabel}{' '}
                            </span>
                            {group.fingerprint}
                          </span>
                        )}
                      </span>
                      {group.allDisabled && (
                        <span className="destinations__pill destinations__pill--neutral">
                          {strings.fillSuggestionDisabled}
                        </span>
                      )}
                      <span>{strings.fillSuggestionCopiesFrom({ name: group.pick.name })}</span>
                      <div className="fill-form__suggestion-section">
                        <span className="fill-form__suggestion-label">
                          {strings.fillSuggestionUsedBy}
                        </span>
                        <ul className="fill-form__suggestion-uses" role="list">
                          {group.users.map((user) => (
                            <li key={`${user.source}:${user.name}`}>
                              <span>{user.name}</span>
                              {user.source === 'personal' && (
                                <span className="destinations__pill destinations__pill--neutral">
                                  {strings.destinationSharedPersonal}
                                </span>
                              )}
                              {user.count > 1 && (
                                <span className="destinations__pill destinations__pill--neutral">
                                  {strings.fillSuggestionSharerCount({ count: user.count })}
                                </span>
                              )}
                              {!user.enabled && (
                                <span className="destinations__pill destinations__pill--neutral">
                                  {strings.destinationSharedDisabled}
                                </span>
                              )}
                            </li>
                          ))}
                        </ul>
                        {group.sharingUnavailable && (
                          <span className="destination-form__hint">
                            {strings.fillSuggestionSharingUnavailable}
                          </span>
                        )}
                      </div>
                      <div className="fill-form__suggestion-section">
                        <span className="fill-form__suggestion-label">
                          {strings.fillSuggestionHeartbeats}
                        </span>
                        {group.heartbeats === null ? (
                          <span className="destination-form__hint">
                            {usagePending
                              ? strings.fillSuggestionUsageLoading
                              : strings.fillSuggestionHeartbeatsUnavailable}
                          </span>
                        ) : group.heartbeats.length === 0 ? (
                          <span className="destination-form__hint">
                            {strings.fillSuggestionNoHeartbeats}
                          </span>
                        ) : (
                          <ul className="fill-form__suggestion-heartbeats" role="list">
                            {group.heartbeats.map((check) => (
                              <li key={check.id}>
                                {strings.fillSuggestionHeartbeatLabel({
                                  appId: check.appId,
                                  name: check.name,
                                })}
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                      <div className="fill-form__suggestion-section">
                        <span className="fill-form__suggestion-label">
                          {strings.fillSuggestionRoutes}
                        </span>
                        {group.routes === null ? (
                          <span className="destination-form__hint">
                            {usagePending
                              ? strings.fillSuggestionUsageLoading
                              : strings.fillSuggestionRoutesUnavailable}
                          </span>
                        ) : group.routes.length === 0 ? (
                          <span className="destination-form__hint">
                            {strings.fillSuggestionNoRoutes}
                          </span>
                        ) : (
                          <ul className="fill-form__suggestion-routes" role="list">
                            {group.routes.map((route) => (
                              <li key={route.id}>
                                {strings.fillSuggestionRouteLabel({
                                  appPattern: route.appPattern,
                                  channelPattern: route.channelPattern,
                                })}
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="destination-form__button"
                      aria-label={strings.fillSuggestionUseGroupFor({
                        title: titleText,
                        name: group.pick.name,
                      })}
                      aria-disabled={busy ? 'true' : undefined}
                      onClick={() => handleUse(group.pick.name)}
                    >
                      {strings.fillSuggestionUse}
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
        )}
      </div>
    </div>
  );
}
