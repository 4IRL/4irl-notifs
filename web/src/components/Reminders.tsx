import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { ChangeEvent, ReactNode } from 'react';

import { remindersErrorKind } from '../api/deliveryClient';
import type { DeliveryApiClient, ReminderSettings, ReminderSummary } from '../api/deliveryClient';
import { useLatestRequest } from '../hooks/useLatestRequest';
import { NO_KNOWN_APPS, knownAppOptionText } from '../knownApps';
import type { KnownApps } from '../knownApps';
import { strings } from '../strings';
import { RemindersControls } from './RemindersControls';
import { RemindersFires } from './RemindersFires';
import { RemindersLists } from './RemindersLists';
import { ZonedTime } from './ZonedTime';

import './DeliveryStatusCard.css';
import './DestinationForm.css';
import './Reminders.css';
import './visuallyHidden.css';

/** Where the summary load stands. `failed` keeps any summary already shown mounted. */
type SummaryPhase = 'idle' | 'loading' | 'ready' | 'failed' | 'not-deployed' | 'app-not-found';

/**
 * `first`: a new app, nothing shown yet. `refresh`: the Refresh button, content stays mounted.
 * `retry`: the Retry button after a failure; the alert stays mounted until the request settles.
 */
type LoadMode = 'first' | 'refresh' | 'retry';

interface RemindersProps {
  client: DeliveryApiClient;
  /** The apps the App ID select offers. */
  knownApps?: KnownApps;
}

function SummaryBanners({ appId, summary }: { appId: string; summary: ReminderSummary }) {
  const { settings, loop } = summary;
  // Starting is checked before stalled: a loop that never ticked reports stale = true.
  const starting = loop.enabled && loop.lastRunAt === null;
  const stalled = loop.enabled && loop.stale && loop.lastRunAt !== null;
  const showAny = settings.paused || !loop.enabled || starting || stalled;
  return (
    <>
      {showAny && (
        <div className="reminders__banners">
          {settings.paused && (
            <p role="status" className="reminders__banner reminders__banner--warn">
              <strong>{strings.remindersPausedTitle}</strong>{' '}
              {strings.remindersPausedBody({ appId })}
            </p>
          )}
          {!loop.enabled && (
            <p role="status" className="reminders__banner reminders__banner--neutral">
              <strong>{strings.remindersLoopDisabledTitle}</strong>{' '}
              {strings.remindersLoopDisabledBody}
            </p>
          )}
          {starting && (
            <p role="status" className="reminders__banner reminders__banner--neutral">
              <strong>{strings.remindersLoopStartingTitle}</strong>{' '}
              {strings.remindersLoopStartingBody}
            </p>
          )}
          {stalled && loop.lastRunAt !== null && (
            <p role="status" className="reminders__banner reminders__banner--warn">
              <strong>{strings.remindersLoopStalledTitle}</strong>{' '}
              {strings.remindersLoopStalledPrefix}
              <ZonedTime timestamp={loop.lastRunAt} zone={null} utcOnly />
              {strings.remindersLoopStalledSuffix}
            </p>
          )}
        </div>
      )}
      {!summary.catalogExists && (
        <p role="status" className="reminders__banner reminders__banner--neutral">
          <strong>{strings.remindersNoCatalogTitle}</strong>{' '}
          {strings.remindersNoCatalogBody({ appId })}
        </p>
      )}
    </>
  );
}

function SummaryFacts({ summary }: { summary: ReminderSummary }) {
  const { settings, counts } = summary;
  return (
    <div className="status-card">
      <dl className="status-card__facts">
        <div>
          <dt>{strings.remindersFactCatalog}</dt>
          <dd>
            {summary.catalogExists ? strings.remindersCatalogYes : strings.remindersCatalogNone}
          </dd>
        </div>
        <div>
          <dt>{strings.remindersFactGroups}</dt>
          <dd>{counts.groups}</dd>
        </div>
        <div>
          <dt>{strings.remindersFactItems}</dt>
          <dd>{counts.items}</dd>
        </div>
        <div>
          <dt>{strings.remindersFactPreferences}</dt>
          <dd>{counts.preferences}</dd>
        </div>
        <div>
          <dt>{strings.remindersFactCap}</dt>
          <dd>
            {strings.remindersCapSource({ cap: settings.effectiveCap, source: settings.capSource })}
          </dd>
        </div>
        <div>
          <dt>{strings.remindersFactStatus}</dt>
          <dd>{settings.paused ? strings.remindersStatusPaused : strings.remindersStatusActive}</dd>
        </div>
      </dl>
    </div>
  );
}

/** The admin Reminders tab: one app's reminders, with controls to pause them and cap their sends. */
export function Reminders({ client, knownApps = NO_KNOWN_APPS }: RemindersProps) {
  const headingId = useId();
  const appSelectId = useId();
  const appHintId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const trackSummary = useLatestRequest();
  const [appId, setAppId] = useState('');
  const [phase, setPhase] = useState<SummaryPhase>('idle');
  const [summary, setSummary] = useState<ReminderSummary | null>(null);
  // A summary request is in flight (a first load shows its own loading text instead).
  const [pending, setPending] = useState(false);
  // The last failure came from a Refresh, so the content below may be out of date.
  const [failureStale, setFailureStale] = useState(false);
  const [loadedMessage, setLoadedMessage] = useState('');
  // Bumped by Refresh only (never by Retry or an app change). Each list reloads in place when
  // it changes; it is also exposed as a data attribute for tests.
  const [reloadToken, setReloadToken] = useState(0);
  // A settings write is in flight in the controls: the app select, Refresh and Retry are locked.
  const [settingsBusy, setSettingsBusy] = useState(false);
  // The current app, for write results that may arrive after the app changed.
  const appIdRef = useRef(appId);
  useEffect(() => {
    appIdRef.current = appId;
  }, [appId]);

  const loadSummary = useCallback(
    ({
      targetApp,
      mode,
      focusBanner = false,
    }: {
      targetApp: string;
      mode: LoadMode;
      /** Move focus to the heading when the load lands in a banner (the controls unmount). */
      focusBanner?: boolean;
    }) => {
      if (mode === 'first') {
        setSummary(null);
        setPhase('loading');
        setFailureStale(false);
        setLoadedMessage('');
      }
      if (mode === 'retry') {
        // Cleared so a Retry success rewrites (and so re-announces) the message.
        setLoadedMessage('');
      }
      setPending(true);
      void trackSummary(client.getRemindersSummary({ appId: targetApp })).then((outcome) => {
        if (outcome.stale) {
          return;
        }
        setPending(false);
        if (outcome.ok) {
          setSummary(outcome.value);
          setPhase('ready');
          setFailureStale(false);
          if (mode !== 'refresh') {
            setLoadedMessage(strings.remindersLoaded({ appId: targetApp }));
          }
          if (mode === 'retry') {
            headingRef.current?.focus();
          }
          return;
        }
        const kind = remindersErrorKind(outcome.error);
        if (kind === 'not-deployed' || kind === 'app-not-found') {
          setSummary(null);
          setPhase(kind);
          setFailureStale(false);
          setLoadedMessage('');
          if (mode === 'retry' || focusBanner) {
            headingRef.current?.focus();
          }
          return;
        }
        setPhase('failed');
        if (mode === 'refresh') {
          setFailureStale(true);
        }
      });
    },
    [client, trackSummary],
  );

  function handleAppChange(event: ChangeEvent<HTMLSelectElement>) {
    if (settingsBusy) {
      // No state changes, so React would not re-render: put the select back on the current app.
      event.target.value = appId;
      return;
    }
    const next = event.target.value;
    setAppId(next);
    if (next === '') {
      // Supersede any in-flight request so a late response for the old app is dropped.
      void trackSummary(Promise.resolve());
      setSummary(null);
      setPhase('idle');
      setPending(false);
      setFailureStale(false);
      setLoadedMessage('');
      return;
    }
    loadSummary({ targetApp: next, mode: 'first' });
  }

  function handleRefresh() {
    if (settingsBusy || appId === '' || pending || phase === 'loading') {
      return;
    }
    setReloadToken((token) => token + 1);
    // With nothing shown (a failed or banner state) Refresh is a fresh load: it never moves focus.
    loadSummary({ targetApp: appId, mode: summary === null ? 'first' : 'refresh' });
  }

  function handleRetry() {
    if (settingsBusy || pending) {
      return;
    }
    loadSummary({ targetApp: appId, mode: 'retry' });
  }

  function handleSaved({
    appId: savedAppId,
    settings,
  }: {
    appId: string;
    settings: ReminderSettings;
  }) {
    if (savedAppId !== appIdRef.current) {
      return;
    }
    setSummary((previous) =>
      previous !== null && previous.appId === savedAppId ? { ...previous, settings } : previous,
    );
  }

  function handleWriteRefused({ appId: refusedAppId }: { appId: string }) {
    if (refusedAppId !== appIdRef.current) {
      return;
    }
    loadSummary({ targetApp: refusedAppId, mode: 'refresh', focusBanner: true });
  }

  const appBlocked = knownApps.options.length === 0;
  let appHint = '';
  if (settingsBusy) {
    appHint = strings.remindersAppLockedWrite({ appId });
  } else if (knownApps.status === 'none') {
    appHint = strings.remindersAppsNone;
  } else if (knownApps.status === 'incomplete') {
    appHint = strings.remindersAppsIncomplete;
  }
  const refreshBusy = pending || phase === 'loading';
  const refreshInert = refreshBusy || appId === '' || settingsBusy;
  const lockedDescribedBy = settingsBusy ? appHintId : undefined;

  let body: ReactNode;
  if (phase === 'idle') {
    body = <p className="reminders__status">{strings.remindersPickApp}</p>;
  } else if (phase === 'loading') {
    body = (
      <p className="reminders__status" aria-busy="true">
        {strings.remindersLoading({ appId })}
      </p>
    );
  } else if (phase === 'not-deployed') {
    body = (
      <p role="alert" className="reminders__banner reminders__banner--neutral">
        <strong>{strings.remindersNotDeployedTitle}</strong> {strings.remindersNotDeployedBody}
      </p>
    );
  } else if (phase === 'app-not-found') {
    body = (
      <p role="alert" className="reminders__banner reminders__banner--error">
        <strong>{strings.remindersNotFoundTitle}</strong> {strings.remindersNotFoundBody({ appId })}
      </p>
    );
  } else {
    body = (
      <>
        {phase === 'failed' && (
          <p role="alert" className="reminders__status reminders__status--error">
            {failureStale
              ? strings.remindersSummaryFailedStale({ appId })
              : strings.remindersSummaryFailed({ appId })}{' '}
            <button
              type="button"
              className="reminders__button reminders__button--ghost"
              aria-disabled={pending || settingsBusy ? 'true' : undefined}
              aria-busy={pending ? 'true' : undefined}
              aria-describedby={lockedDescribedBy}
              onClick={handleRetry}
            >
              {strings.remindersRetry}
            </button>
          </p>
        )}
        {summary !== null && (
          <>
            <SummaryBanners appId={appId} summary={summary} />
            <SummaryFacts summary={summary} />
            <RemindersControls
              key={appId}
              client={client}
              appId={appId}
              settings={summary.settings}
              summaryPending={pending}
              onSaved={handleSaved}
              onBusyChange={setSettingsBusy}
              onWriteRefused={handleWriteRefused}
            />
            <RemindersLists
              key={appId}
              client={client}
              appId={appId}
              summary={summary}
              summaryPending={pending}
              reloadToken={reloadToken}
            />
            <RemindersFires key={appId} client={client} appId={appId} reloadToken={reloadToken} />
          </>
        )}
      </>
    );
  }

  return (
    <section className="reminders" aria-labelledby={headingId} data-reload-token={reloadToken}>
      <div className="reminders__head">
        <h2 id={headingId} ref={headingRef} tabIndex={-1}>
          {strings.remindersHeading}
        </h2>
        <button
          type="button"
          className="reminders__button reminders__button--ghost"
          aria-disabled={refreshInert ? 'true' : undefined}
          aria-busy={refreshBusy ? 'true' : undefined}
          aria-describedby={lockedDescribedBy}
          onClick={handleRefresh}
        >
          {strings.remindersRefresh}
        </button>
        {/* Always mounted so screen readers announce the text when it is filled. */}
        <p role="status" className="visually-hidden reminders__loaded">
          {loadedMessage}
        </p>
      </div>
      <p className="reminders__hint">{strings.remindersHint}</p>
      <div className="destination-form">
        <div className="destination-form__field reminders__app-field">
          <label htmlFor={appSelectId}>{strings.remindersAppLabel}</label>
          <select
            id={appSelectId}
            value={appId}
            disabled={appBlocked}
            aria-disabled={settingsBusy ? 'true' : undefined}
            aria-describedby={appHintId}
            onChange={handleAppChange}
          >
            <option value="">
              {knownApps.status === 'loading'
                ? strings.appsLoading
                : strings.remindersAppPlaceholder}
            </option>
            {knownApps.options.map((option) => (
              <option key={option.appId} value={option.appId}>
                {knownAppOptionText(option)}
              </option>
            ))}
          </select>
          <p id={appHintId} role="status" className="destination-form__hint">
            {appHint}
          </p>
        </div>
      </div>
      {body}
    </section>
  );
}
