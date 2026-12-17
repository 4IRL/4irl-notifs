import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent, JSX } from 'react';

import { ApiError } from '../api/client';
import type { AccessHost, DeliveryApiClient, RemoveAccessHostResult } from '../api/deliveryClient';
import { useCompactTable } from '../hooks/useCompactTable';
import { useExclusive } from '../hooks/useExclusive';
import { useFocusRegistry } from '../hooks/useFocusRegistry';
import { useLatestRequest } from '../hooks/useLatestRequest';
import { strings } from '../strings';
import { ConfirmButton } from './ConfirmButton';
import { RefreshButton } from './RefreshButton';
import { messageOf } from './rowState';
import './AccessHosts.css';
import './adminTable.css';
import './DestinationForm.css';
import './Heartbeats.css';

interface AccessHostsProps {
  client: DeliveryApiClient;
  /** Called after a change that may alter how checks are probed, so the checks list reloads. */
  onChanged: () => void;
  /** A change after mount reloads the host list quietly (counts follow check changes). */
  refreshSignal: number;
}

const HEADING_KEY = 'heading';
const INPUT_KEY = 'input';
const HEADING_ID = 'access-hosts-heading';
const REGISTER_HEADING_ID = 'access-hosts-register-heading';
const INPUT_ID = 'access-hosts-host';
const FIELD_ERROR_ID = 'access-hosts-host-error';
const FIELD_HINT_ID = 'access-hosts-host-hint';
const STATUS_ID = 'access-hosts-status';

/** The host as the server normalises it, used only to compare against a reloaded list. */
function normalisedHostOf(typed: string): string {
  const lowered = typed.trim().toLowerCase();
  return lowered.endsWith('.') ? lowered.slice(0, -1) : lowered;
}

/** True when a register failure may still have completed server-side (not a definite 4xx). */
type LoadResult = { kind: 'ok'; hosts: AccessHost[] } | { kind: 'stale' } | { kind: 'failed' };

/**
 * The focus key for a removed row: the next row's Remove, else the previous one's, else the
 * heading. `before` is the list as it was when the call returned, `after` the reloaded one.
 */
function neighbourFocusKey({
  before,
  after,
  host,
}: {
  before: AccessHost[];
  after: AccessHost[];
  host: string;
}): string {
  const index = before.findIndex((row) => row.host === host);
  if (index === -1) {
    return HEADING_KEY;
  }
  const listed = new Set(after.map((row) => row.host));
  const candidates = [...before.slice(index + 1), ...before.slice(0, index).reverse()];
  const neighbour = candidates.find((row) => listed.has(row.host));
  return neighbour === undefined ? HEADING_KEY : `remove:${neighbour.host}`;
}

/** A setup step: parts alternate text, bold, text, mono (index 1 is bold, index 3 is code). */
function renderStep(parts: readonly string[]): JSX.Element {
  return (
    <>
      {parts.map((part, index) => {
        const key = `${index}:${part}`;
        if (index === 1) {
          return <strong key={key}>{part}</strong>;
        }
        if (index === 3) {
          return <code key={key}>{part}</code>;
        }
        return <span key={key}>{part}</span>;
      })}
    </>
  );
}

function mayHaveCompleted(rejection: unknown): boolean {
  return !(rejection instanceof ApiError) || rejection.status >= 500;
}

/**
 * The Access hosts section of the Heartbeats tab: the hostnames outside probes may send the
 * watchdog's Access token to. The operator registers a host, sees how many external checks sit
 * on it and removes it after a confirmation. Only one register or remove runs at a time. Reloads
 * after an action are quiet, so dialogs, results and focus survive them.
 */
export function AccessHosts({ client, onChanged, refreshSignal }: AccessHostsProps): JSX.Element {
  const [hosts, setHosts] = useState<AccessHost[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [status, setStatus] = useState('');
  const [alertText, setAlertText] = useState('');
  const [hostInput, setHostInput] = useState('');
  const [fieldError, setFieldError] = useState<string | null>(null);

  const compact = useCompactTable();
  const hostsRef = useRef<AccessHost[]>([]);
  const loadingRef = useRef(true);
  const actionRef = useRef(false);
  const { registerControl, requestFocus } = useFocusRegistry();
  const { isBusy, exclusive } = useExclusive<string>();
  const trackList = useLatestRequest();

  const commitLoading = useCallback((next: boolean) => {
    loadingRef.current = next;
    setLoading(next);
  }, []);

  /** Loads the list; resolves to it, or says the load failed or a newer load superseded it. */
  const load = useCallback(
    ({ quiet }: { quiet: boolean }): Promise<LoadResult> =>
      trackList(client.listAccessHosts()).then((outcome): LoadResult => {
        if (outcome.stale) {
          return { kind: 'stale' };
        }
        // A quiet reload that superseded the initial or Retry load must still settle loading.
        const stayQuiet = quiet && !loadingRef.current;
        if (outcome.ok) {
          hostsRef.current = outcome.value;
          setHosts(outcome.value);
          setLoadError(null);
          commitLoading(false);
          return { kind: 'ok', hosts: outcome.value };
        }
        if (!stayQuiet) {
          hostsRef.current = [];
          setHosts([]);
          setLoadError(
            messageOf({
              rejection: outcome.error,
              fallback: strings.accessHostsLoadFailedFallback,
            }),
          );
          commitLoading(false);
        }
        return { kind: 'failed' };
      }),
    [client, trackList, commitLoading],
  );

  /** A quiet reload after a failed call: a superseded one is re-run once so the decision is made on a settled list. */
  const reloadSettled = useCallback(async (): Promise<LoadResult> => {
    const first = await load({ quiet: true });
    return first.kind === 'stale' ? load({ quiet: true }) : first;
  }, [load]);

  useEffect(() => {
    void load({ quiet: false });
  }, [load]);

  const lastRefreshSignalRef = useRef(refreshSignal);
  useEffect(() => {
    if (lastRefreshSignalRef.current === refreshSignal) {
      return;
    }
    lastRefreshSignalRef.current = refreshSignal;
    void load({ quiet: true });
  }, [refreshSignal, load]);

  const registerBusy = isBusy('register');
  const sectionBusy = registerBusy || hosts.some((row) => isBusy(`remove:${row.host}`));

  function startRefresh() {
    if (sectionBusy || actionRef.current) {
      return;
    }
    setStatus('');
    setAlertText('');
    commitLoading(true);
    void load({ quiet: false });
  }

  function retry() {
    commitLoading(true);
    void load({ quiet: false });
    requestFocus(HEADING_KEY);
  }

  function clearResults() {
    setStatus('');
    setAlertText('');
    setFieldError(null);
  }

  function handleRegister(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (sectionBusy || actionRef.current) {
      return;
    }
    actionRef.current = true;
    clearResults();
    const typed = hostInput;
    exclusive({
      key: 'register',
      work: async () => {
        try {
          let created: AccessHost;
          try {
            created = await client.registerAccessHost({ host: typed });
          } catch (rejection: unknown) {
            setFieldError(messageOf({ rejection, fallback: strings.genericError }));
            if (mayHaveCompleted(rejection)) {
              const reloaded = await reloadSettled();
              const wanted = normalisedHostOf(typed);
              if (reloaded.kind === 'ok' && reloaded.hosts.some((row) => row.host === wanted)) {
                onChanged();
              }
            }
            requestFocus(INPUT_KEY);
            return;
          }
          setHostInput('');
          setStatus(strings.accessHostsRegistered({ host: created.host }));
          const reloaded = await load({ quiet: true });
          if (reloaded.kind === 'failed') {
            setAlertText(strings.accessHostsReloadFailed);
          }
          onChanged();
          requestFocus(INPUT_KEY);
        } finally {
          actionRef.current = false;
        }
      },
    }).catch(() => {
      // A second action while one is in flight is dropped.
    });
  }

  function handleRemove(host: string) {
    if (sectionBusy || actionRef.current) {
      return;
    }
    actionRef.current = true;
    clearResults();
    exclusive({
      key: `remove:${host}`,
      work: async () => {
        try {
          let result: RemoveAccessHostResult;
          try {
            result = await client.removeAccessHost({ host });
          } catch (rejection: unknown) {
            setAlertText(
              strings.accessHostsRemoveFailed({
                host,
                message: messageOf({ rejection, fallback: strings.genericError }),
              }),
            );
            // A 500 can follow a completed delete, so reload and converge either way.
            const before = hostsRef.current;
            const reloaded = await reloadSettled();
            if (reloaded.kind === 'ok' && !reloaded.hosts.some((row) => row.host === host)) {
              onChanged();
              requestFocus(neighbourFocusKey({ before, after: reloaded.hosts, host }));
            } else {
              requestFocus(`remove:${host}`);
            }
            return;
          }
          setStatus(strings.accessHostsRemoved({ host, count: result.affectedExternalChecks }));
          const before = hostsRef.current;
          const reloaded = await load({ quiet: true });
          if (reloaded.kind === 'failed') {
            setAlertText(strings.accessHostsReloadFailed);
          }
          onChanged();
          const after = reloaded.kind === 'ok' ? reloaded.hosts : hostsRef.current;
          requestFocus(neighbourFocusKey({ before, after, host }));
        } finally {
          actionRef.current = false;
        }
      },
    }).catch(() => {
      // A second action while one is in flight is dropped.
    });
  }

  function renderRemove(row: AccessHost): JSX.Element {
    const key = `remove:${row.host}`;
    const name = strings.accessHostsRemoveNamed({ host: row.host });
    return (
      <ConfirmButton
        triggerLabel={strings.accessHostsRemove}
        triggerAriaLabel={name}
        confirmLabel={strings.accessHostsRemoveConfirm}
        dismissAriaLabel={strings.cancelActionNamed({ subject: name })}
        className="heartbeats__button heartbeats__button--danger access-hosts__remove"
        confirmNotice={strings.accessHostsRemoveNotice({ count: row.externalCheckCount })}
        busy={isBusy(key)}
        busyLabel={strings.accessHostsRemoving}
        busyAriaLabel={name}
        blocked={sectionBusy && !isBusy(key)}
        blockedDescribedBy={STATUS_ID}
        dialogTitle={strings.accessHostsRemoveDialogTitle}
        dialogItem={{ label: strings.accessHostsRemoveDialogItem, value: row.host }}
        registerTrigger={(element) => registerControl({ key, element })}
        onConfirm={() => handleRemove(row.host)}
      />
    );
  }

  const showContent = !loading && loadError === null;
  const describedBy = fieldError === null ? FIELD_HINT_ID : `${FIELD_HINT_ID} ${FIELD_ERROR_ID}`;

  return (
    <section className="access-hosts" aria-labelledby={HEADING_ID}>
      <div className="access-hosts__head">
        <h2
          id={HEADING_ID}
          tabIndex={-1}
          ref={(element) => registerControl({ key: HEADING_KEY, element })}
        >
          {strings.accessHostsHeading}
        </h2>
        <RefreshButton
          label={strings.accessHostsRefresh}
          className="heartbeats__button heartbeats__button--ghost"
          busy={loading || sectionBusy}
          onClick={startRefresh}
        />
      </div>
      <p className="access-hosts__hint">{strings.accessHostsIntro}</p>
      <details className="access-hosts__steps">
        <summary>{strings.accessHostsStepsSummary}</summary>
        <ol>
          <li>{renderStep(strings.accessHostsStepOpenApp)}</li>
          <li>{renderStep(strings.accessHostsStepPolicy)}</li>
          <li>{strings.accessHostsStepRegister}</li>
          <li>{renderStep(strings.accessHostsStepTick)}</li>
        </ol>
      </details>
      {/* Both result regions are always rendered so they exist before their first write. */}
      <p id={STATUS_ID} role="status" aria-live="polite" className="access-hosts__result">
        {status}
      </p>
      <p
        role="alert"
        className="access-hosts__status access-hosts__status--error access-hosts__alert"
      >
        {alertText}
      </p>
      <section className="destination-form" aria-labelledby={REGISTER_HEADING_ID}>
        <h3 id={REGISTER_HEADING_ID}>{strings.accessHostsRegisterHeading}</h3>
        <form onSubmit={handleRegister} noValidate>
          <div className="destination-form__row">
            <div className="destination-form__field">
              <label htmlFor={INPUT_ID}>{strings.accessHostsFieldLabel}</label>
              <input
                id={INPUT_ID}
                ref={(element) => registerControl({ key: INPUT_KEY, element })}
                type="text"
                value={hostInput}
                placeholder={strings.accessHostsFieldPlaceholder}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                readOnly={sectionBusy}
                aria-disabled={sectionBusy ? 'true' : undefined}
                aria-invalid={fieldError === null ? undefined : 'true'}
                aria-describedby={describedBy}
                onChange={(event) => {
                  if (sectionBusy) {
                    return;
                  }
                  setHostInput(event.target.value);
                  setFieldError(null);
                }}
              />
              <span id={FIELD_HINT_ID} className="destination-form__hint">
                {strings.accessHostsFieldHint}
              </span>
              {fieldError !== null && (
                <span id={FIELD_ERROR_ID} role="alert" className="destination-form__field-error">
                  {fieldError}
                </span>
              )}
            </div>
            <div className="destination-form__actions">
              <button
                type="submit"
                className="destination-form__button destination-form__button--primary"
                aria-disabled={sectionBusy ? 'true' : undefined}
                aria-busy={registerBusy ? 'true' : undefined}
              >
                {registerBusy ? strings.accessHostsRegistering : strings.accessHostsRegisterSubmit}
              </button>
            </div>
          </div>
        </form>
      </section>
      {loading && (
        <p className="access-hosts__status" aria-busy="true">
          {strings.accessHostsLoading}
        </p>
      )}
      {!loading && loadError !== null && (
        <p role="alert" className="access-hosts__status access-hosts__status--error">
          {strings.accessHostsLoadFailed({ message: loadError })}{' '}
          <button
            type="button"
            className="heartbeats__button heartbeats__button--ghost"
            onClick={retry}
          >
            {strings.accessHostsRetry}
          </button>
        </p>
      )}
      {showContent && hosts.length === 0 && (
        <p className="access-hosts__status">{strings.accessHostsEmpty}</p>
      )}
      {showContent && hosts.length > 0 && compact && (
        <ul className="access-hosts__list">
          {hosts.map((row) => (
            <li key={row.host}>
              <span className="access-hosts__host">{row.host}</span>
              <span className="heartbeats__sub">
                {strings.accessHostsCount({ count: row.externalCheckCount })}
              </span>
              {renderRemove(row)}
            </li>
          ))}
        </ul>
      )}
      {showContent && hosts.length > 0 && !compact && (
        <div className="admin-table__scroll">
          <table className="admin-table">
            <thead>
              <tr>
                <th scope="col">{strings.accessHostsColumnHost}</th>
                <th scope="col">{strings.accessHostsColumnChecks}</th>
                <th scope="col" className="admin-table__fill" />
                <th scope="col" className="admin-table__actions">
                  {strings.accessHostsColumnActions}
                </th>
              </tr>
            </thead>
            <tbody>
              {hosts.map((row) => (
                <tr key={row.host}>
                  <td className="access-hosts__host">{row.host}</td>
                  <td>{strings.accessHostsCount({ count: row.externalCheckCount })}</td>
                  <td />
                  <td className="admin-table__actions">{renderRemove(row)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
