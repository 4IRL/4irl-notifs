import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ChangeEvent, FormEvent, JSX, KeyboardEvent, RefObject } from 'react';

import { ApiError } from '../api/client';
import type {
  CreateHeartbeatParams,
  DestinationSummary,
  DestinationType,
  HeartbeatCheck,
  ProbeConfigInput,
  UpdateHeartbeatParams,
} from '../api/deliveryClient';
import { ShareUnconfirmedError, isUnknownAppRejection } from '../heartbeatErrors';
import { useFocusRegistry } from '../hooks/useFocusRegistry';
import { useLowercaseInput } from '../hooks/useLowercaseInput';
import { NO_KNOWN_APPS, knownAppOptionText } from '../knownApps';
import type { KnownApps } from '../knownApps';
import { strings } from '../strings';
import {
  HEARTBEAT_GRACE_RANGE_SECONDS,
  HEARTBEAT_LABEL_MAX_CHARS,
  HEARTBEAT_PERIOD_RANGE_SECONDS,
  MAX_HEARTBEAT_DESTINATIONS,
  accessCredentialProblem,
  bodyMatchProblem,
  heartbeatLabelProblem,
  isValidHeartbeatName,
  parseExpectedStatuses,
  probeIntervalProblem,
  probeTimeoutProblem,
  probeUrlProblem,
  trimHeartbeatLabel,
} from '../validation';
import type { ProbeUrlProblem } from '../validation';
import { AccessSetupSteps } from './AccessSetupSteps';
import { DurationField } from './DurationField';
import type { ConfirmStep } from './EditModal';
import { describedBy, fieldErrorId, focusFirstInvalid } from './fieldErrors';
import type { FieldErrors } from './fieldErrors';
import { splitDuration, toSeconds } from './heartbeatDuration';
import type { DurationInput } from './heartbeatDuration';
import { HeartbeatProbeFields } from './HeartbeatProbeFields';
import type { ProbeFieldValues } from './HeartbeatProbeFields';
import { probeAccessHintOf } from './heartbeatRowState';
import { classifyOwner, destinationUsableBy } from './ownership';
import { accessHostOf, withHttpsScheme } from './probeUrl';
import { ProbeCredentialsField } from './ProbeCredentialsField';
import type { CredentialsStaged } from './ProbeCredentialsField';
import './DestinationForm.css';
import './RouteForm.css';
import './visuallyHidden.css';

/** What the add form hands to its owner: every field of a new check. */
export type HeartbeatAddSubmission = CreateHeartbeatParams & { accessHost?: string };

/** What the edit form hands to its owner: only the changed fields (app and name are immutable). */
export type HeartbeatEditSubmission = Partial<Omit<UpdateHeartbeatParams, 'id'>> & {
  accessHost?: string;
};

interface HeartbeatFormBaseProps {
  /** Destinations from the owner's last successful load (empty while loading/failed). */
  destinations: DestinationSummary[];
  /**
   * True once `destinations` is a real loaded list. A selected name the loaded
   * list does not know is only marked "(not found)" then; while the list is
   * loading or failed the check's own embedded destination info is shown instead.
   */
  destinationsReady: boolean;
  /** True while an edit Save for this check is in flight. */
  saving?: boolean;
  /** Cancel (add) or Close (edit, and an untouched Save). */
  onClose: () => void;
  /** Edit only: reports whether any field differs from the baseline (false again on unmount). */
  onDirtyChange?: (dirty: boolean) => void;
  /**
   * Receives the edit's target field (Period for a push check, URL for a probe) so the owner's
   * dialog can focus it. The add form's App ID select is focused through a private ref.
   */
  firstFieldRef?: RefObject<HTMLInputElement | null>;
  /** Add only: the apps a check may be added for (registry plus approved). Defaults to none. */
  knownApps?: KnownApps;
  /** Add only: asks the owner to reload the known apps (after a server "unknown app"). */
  reloadKnownApps?: () => void;
  /**
   * Shares another app's destination with the check's app (the operator endpoint). Resolves once
   * the refreshed list shows the share; rejects with `ShareUnconfirmedError` when it was saved but
   * not confirmed, or with the server's error. Absent: the inline share group is not offered.
   */
  onShareDestination?: (params: { name: string; appId: string }) => Promise<void>;
  /** True while the owner's share request for this form is in flight (the owner's exclusive). */
  shareBusy?: boolean;
  /** Edit: shows the share confirm in the owner's dialog bar. Absent: the confirm renders in-form. */
  onRequestConfirm?: (step: ConfirmStep) => void;
}

interface HeartbeatAddFormProps extends HeartbeatFormBaseProps {
  check?: undefined;
  onSubmit: (submission: HeartbeatAddSubmission) => Promise<void>;
}

interface HeartbeatEditFormProps extends HeartbeatFormBaseProps {
  /** The check being edited. */
  check: HeartbeatCheck;
  onSubmit: (submission: HeartbeatEditSubmission) => Promise<void>;
}

type HeartbeatFormProps = HeartbeatAddFormProps | HeartbeatEditFormProps;

interface DestinationOption {
  name: string;
  type: DestinationType | null;
  disabled: boolean;
  notFound: boolean;
  /** Usable only because another app's share list names the chosen app. */
  shared: boolean;
  /** Exists in the registry but the chosen app cannot use it (a stale tick). */
  unusable: boolean;
}

const DEFAULT_PERIOD: DurationInput = { value: '24', unit: 'hours' };
const DEFAULT_GRACE: DurationInput = { value: '2', unit: 'hours' };
const DEFAULT_PROBE: ProbeFieldValues = {
  url: '',
  statuses: '200',
  bodyMatch: '',
  interval: { value: '5', unit: 'minutes' },
  timeout: '5',
};

type CheckKind = 'push' | 'probe';

type FormField =
  | 'appId'
  | 'name'
  | 'label'
  | 'period'
  | 'grace'
  | 'url'
  | 'statuses'
  | 'bodyMatch'
  | 'interval'
  | 'timeout'
  | 'clientId'
  | 'clientSecret'
  | 'destinations';

const PUSH_FIELDS: readonly FormField[] = ['period', 'grace'];
const PROBE_FIELDS: readonly FormField[] = [
  'url',
  'statuses',
  'bodyMatch',
  'interval',
  'timeout',
  'clientId',
  'clientSecret',
];

const PROBE_URL_ERRORS: Record<ProbeUrlProblem, string> = {
  empty: strings.invalidProbeUrlEmpty,
  scheme: strings.invalidProbeUrlScheme,
  tooLong: strings.invalidProbeUrlTooLong,
  malformed: strings.invalidProbeUrlMalformed,
};

function withoutFields({
  errors,
  fields,
}: {
  errors: FieldErrors<FormField>;
  fields: readonly FormField[];
}): FieldErrors<FormField> {
  const next = { ...errors };
  for (const field of fields) {
    delete next[field];
  }
  return next;
}

function sameSet({ left, right }: { left: string[]; right: string[] }): boolean {
  return left.length === right.length && left.every((name) => right.includes(name));
}

function sameNumberSet({ left, right }: { left: number[]; right: number[] }): boolean {
  return left.length === right.length && left.every((value) => right.includes(value));
}

/**
 * The credentials suggestion for a probe edit, chosen once at mount. A 403 hint wins over the
 * config hint, which wins over none.
 */
function credentialsHintOf(check: HeartbeatCheck): string | null {
  const { probe } = check;
  if (probe === null) {
    return null;
  }
  const access = probeAccessHintOf(check);
  if (access === 'externalBlocked' || access === 'externalNotHttps') {
    return null;
  }
  if (access === 'tokenRejected') {
    return strings.heartbeatCredentialsHintTokenRejected;
  }
  if (access === 'tokenMissing' || access === 'allowlistedOptIn') {
    return strings.heartbeatCredentialsHintTokenMissing;
  }
  if (check.downReason === 'config' || probe.lastResult?.reason === 'config') {
    return probe.hasAccessToken
      ? strings.heartbeatCredentialsHintConfigStored
      : strings.heartbeatCredentialsHintConfigMissing;
  }
  return null;
}

/** The small text after a destination's name: its type, then "(disabled)" and "(not found)". */
function marksOf(option: DestinationOption): string {
  return [
    option.type,
    option.shared ? strings.heartbeatDestinationSharedMark : null,
    option.disabled ? strings.routeDestinationDisabledMark : null,
    option.notFound ? strings.heartbeatDestinationNotFoundMark : null,
  ]
    .filter((part) => part !== null)
    .join(' ');
}

/**
 * Add / inline-edit form for one heartbeat check. The edit baseline is the check
 * as it was when the editor opened (snapshotted in state), so a list refresh
 * never overwrites typed values; an edit submits only the fields that changed,
 * with `destinations` as the full set when it changed. Validation runs at submit
 * time only, and nothing is sent when it fails. Period and grace are typed as a
 * number plus a unit and converted to seconds.
 */
export function HeartbeatForm({
  check,
  destinations,
  destinationsReady,
  saving = false,
  onSubmit,
  onClose,
  onDirtyChange,
  firstFieldRef: firstFieldRefProp,
  knownApps = NO_KNOWN_APPS,
  reloadKnownApps,
  onShareDestination,
  shareBusy = false,
  onRequestConfirm,
}: HeartbeatFormProps): JSX.Element {
  const isEdit = check !== undefined;
  const idSuffix = isEdit ? String(check.id) : 'new';
  const [baseline] = useState(() => ({
    label: check?.label ?? '',
    periodSeconds: check?.periodSeconds,
    graceSeconds: check?.graceSeconds,
    destinations: check?.destinations.map((destination) => destination.name) ?? [],
    probe: check?.probe ?? null,
    hasAccessToken: check?.probe?.hasAccessToken === true,
    external: check?.probe?.external === true,
    // Edit opens ticked only when the stored state is exactly what the toggle produces.
    accessOn:
      check?.probe?.external === true &&
      check.accessHostAllowlisted &&
      !check.probe.hasAccessToken &&
      accessHostOf(check.probe.url) !== null,
    credentialsHint: check === undefined ? null : credentialsHintOf(check),
  }));
  const baselineProbe = baseline.probe;
  const [staged, setStaged] = useState<CredentialsStaged>('untouched');
  const [appId, setAppId] = useState('');
  const [name, setName] = useState('');
  const [label, setLabel] = useState(check?.label ?? '');
  const trimmedLabel = trimHeartbeatLabel(label);
  // Add mode only renders this input, so edit mode never lowercases anything.
  const nameInput = useLowercaseInput({
    setValue: (value) => updateField({ field: 'name', setter: setName, value }),
  });
  const [period, setPeriod] = useState<DurationInput>(
    check === undefined ? DEFAULT_PERIOD : splitDuration(check.periodSeconds),
  );
  const [grace, setGrace] = useState<DurationInput>(
    check === undefined ? DEFAULT_GRACE : splitDuration(check.graceSeconds),
  );
  const [kind, setKind] = useState<CheckKind>(baselineProbe === null ? 'push' : 'probe');
  const [probe, setProbe] = useState<ProbeFieldValues>(() =>
    baselineProbe === null
      ? DEFAULT_PROBE
      : {
          url: baselineProbe.url,
          statuses: baselineProbe.expectedStatuses.join(', '),
          bodyMatch: baselineProbe.bodyMatch ?? '',
          interval: splitDuration(baselineProbe.intervalSeconds),
          timeout: String(baselineProbe.timeoutSeconds),
        },
  );
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [external, setExternal] = useState(baseline.external);
  const [accessOn, setAccessOn] = useState(baseline.accessOn);
  // The outside-probing value to restore when Access is unticked.
  const [preTickExternal, setPreTickExternal] = useState(baseline.external);
  // Announce-only text for the hidden status line; the latest event replaces the earlier one.
  const [announcement, setAnnouncement] = useState('');
  const [selected, setSelected] = useState<string[]>(baseline.destinations);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors<FormField>>({});
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  // Add only: the no-enabled-destination warning stays hidden until the user interacts.
  const [destinationsTouched, setDestinationsTouched] = useState(false);
  // Add only: the server just refused the chosen app as unknown. Keeps the dedicated field
  // error through the refresh that drops the app, until the user changes the select.
  const [unknownAppRefused, setUnknownAppRefused] = useState(false);
  // Add only: the chosen app vanished from a completed refresh; announced through the status hint.
  const [selectionCleared, setSelectionCleared] = useState(false);
  // Announce-only text for the names an app change unticked (always-mounted status line).
  const [pruneStatus, setPruneStatus] = useState('');
  // Inline share: the in-flight flag, the result lines, and (Add) the name whose confirm is open.
  const [sharing, setSharing] = useState(false);
  const [shareStatus, setShareStatus] = useState('');
  const [shareError, setShareError] = useState<string | null>(null);
  const [confirmingShare, setConfirmingShare] = useState<string | null>(null);
  const { registerControl, requestFocus } = useFocusRegistry();
  const shareCancelRef = useRef<HTMLButtonElement | null>(null);
  // The chosen app now, for async work that must ignore a result for an app since replaced.
  const appIdRef = useRef(appId);
  const shareRunningRef = useRef(false);
  useEffect(() => {
    appIdRef.current = appId;
  });
  const effectiveAppId = isEdit ? check.appId : appId;
  const firstFieldRef = useRef<HTMLSelectElement | null>(null);
  const appHintId = useId();
  const periodRef = useRef<HTMLInputElement | null>(null);
  const urlRef = useRef<HTMLInputElement | null>(null);
  // The supplied ref marks the field the owner focuses on an edit: the Display label.
  // The add form's App ID select is focused through the private `firstFieldRef`.
  const localLabelRef = useRef<HTMLInputElement | null>(null);
  const labelRef = (isEdit ? firstFieldRefProp : undefined) ?? localLabelRef;
  const nameRef = useRef<HTMLInputElement | null>(null);
  const graceRef = useRef<HTMLInputElement | null>(null);
  const statusesRef = useRef<HTMLInputElement | null>(null);
  const bodyMatchRef = useRef<HTMLInputElement | null>(null);
  const intervalRef = useRef<HTMLInputElement | null>(null);
  const timeoutRef = useRef<HTMLInputElement | null>(null);
  const clientIdRef = useRef<HTMLInputElement | null>(null);
  const clientSecretRef = useRef<HTMLInputElement | null>(null);
  const destinationsRef = useRef<HTMLInputElement | null>(null);
  const isProbeAdd = !isEdit && kind === 'probe';
  const isProbeEdit = baselineProbe !== null;
  const isProbe = isProbeAdd || isProbeEdit;
  const credentialsTypedOrStaged = staged === 'replacing' || clientId !== '' || clientSecret !== '';
  const externalUnavailable =
    (baseline.hasAccessToken && staged !== 'clearing') || credentialsTypedOrStaged;
  const externalFieldId = `heartbeat-${idSuffix}-external`;
  const externalHintId = `${externalFieldId}-hint`;
  const externalAccessId = `${externalFieldId}-access`;
  const externalReasonId = `${externalFieldId}-unavailable`;
  const externalBlocked = !external && externalUnavailable;
  const accessFieldId = `heartbeat-${idSuffix}-cf-access`;
  const accessHintId = `${accessFieldId}-hint`;
  const accessReasonId = `${accessFieldId}-unavailable`;
  const accessPreviewId = `${accessFieldId}-preview`;
  const accessUntickId = `${accessFieldId}-untick`;
  const accessStatusId = `${accessFieldId}-status`;
  const accessHost = accessHostOf(probe.url);
  const accessUnavailable = externalUnavailable || accessHost === null;
  const accessReasonShown = accessUnavailable && (!accessOn || accessHost === null);
  const accessPreviewShown = accessOn && accessHost !== null;
  const accessUntickShown = isEdit && baseline.accessOn && !accessOn;

  /** Why the toggle cannot work for this URL (credentials first, then an empty or bad URL). */
  function accessReasonOf(url: string): string {
    if (externalUnavailable) {
      return strings.heartbeatExternalUnavailable;
    }
    return url.trim() === ''
      ? strings.heartbeatAccessEnterUrl
      : strings.heartbeatAccessUnavailableUrl;
  }

  /** Whether saving would register this host: always on Add, else only a new or changed host. */
  function registersHost(host: string): boolean {
    return !isEdit || !baseline.accessOn || host !== accessHostOf(baseline.probe?.url ?? '');
  }

  function accessHostLine(host: string): string {
    return registersHost(host)
      ? strings.heartbeatAccessHostPreview({ host })
      : strings.heartbeatAccessHostRegistered({ host });
  }

  // Blocked (aria-disabled, still focusable) while loading or with nothing to choose.
  // A share in flight pins the App ID (the share belongs to the app it started with).
  const appBlocked = knownApps.status === 'loading' || knownApps.options.length === 0 || sharing;
  // A completed refresh that no longer lists the chosen app clears the choice at once (adjusting
  // state during render): the field error shows immediately and the status hint announces it.
  // While the server's unknown-app error is showing, its dedicated text stays.
  if (
    !isEdit &&
    appId !== '' &&
    knownApps.status !== 'loading' &&
    !knownApps.options.some((option) => option.appId === appId)
  ) {
    setAppId('');
    setSelectionCleared(true);
    setFieldErrors((current) => ({
      ...current,
      appId: unknownAppRefused ? strings.heartbeatAppIdUnknown : strings.invalidHeartbeatAppId,
    }));
  }
  let appHint = '';
  if (selectionCleared) {
    appHint = strings.heartbeatAppIdCleared;
  } else if (knownApps.status === 'loading') {
    appHint = strings.appsLoading;
  } else if (knownApps.status === 'none') {
    appHint = strings.heartbeatAppIdNone;
  } else if (knownApps.status === 'incomplete') {
    appHint = strings.heartbeatAppIdIncomplete;
  }

  function handleAppChange(event: ChangeEvent<HTMLSelectElement>) {
    if (appBlocked) {
      return;
    }
    setUnknownAppRefused(false);
    setSelectionCleared(false);
    const nextApp = event.target.value;
    // Untick what the new app cannot use, and say so; a name the list does not know is left alone.
    const pruned = selected.filter((selectedName) => {
      const known = destinations.find((destination) => destination.name === selectedName);
      return known !== undefined && !destinationUsableBy({ destination: known, appId: nextApp });
    });
    if (pruned.length > 0) {
      setSelected((current) => current.filter((existing) => !pruned.includes(existing)));
      const names = pruned.join(', ');
      setPruneStatus(
        nextApp === ''
          ? strings.heartbeatDestinationsPrunedNoApp({ names })
          : strings.heartbeatDestinationsPruned({ names, app: nextApp }),
      );
    } else {
      setPruneStatus('');
    }
    setShareStatus('');
    setShareError(null);
    setConfirmingShare(null);
    updateField({ field: 'appId', setter: setAppId, value: nextApp });
  }

  function handleAppKeyDown(event: KeyboardEvent<HTMLSelectElement>) {
    // Blocked: nothing may open the list. Tab and Escape still move on.
    if (
      appBlocked &&
      ['ArrowDown', 'ArrowUp', 'Enter', ' ', 'Home', 'End', 'PageUp', 'PageDown'].includes(
        event.key,
      )
    ) {
      event.preventDefault();
    }
  }

  useEffect(() => {
    // Add focuses App ID on mount. An edit's dialog focuses its target (Period for a push edit,
    // URL for a probe edit) through `initialFocusRef`.
    if (!isEdit) {
      firstFieldRef.current?.focus();
    }
    // Mount-only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Dirty (edit only): the same comparisons the submit makes, so a field edited and reverted
  // to its baseline is clean again.
  let dirty = false;
  // A VPS-affecting probe field or the credentials changed (restarts failure counting).
  let restartsCounting = false;
  if (isEdit) {
    const parsedStatuses = parseExpectedStatuses(probe.statuses);
    if (baselineProbe !== null) {
      const timeoutText = probe.timeout.trim();
      const timeoutSeconds = timeoutText === '' ? Number.NaN : Number(timeoutText);
      restartsCounting =
        probe.url.trim() !== baselineProbe.url ||
        (parsedStatuses.ok
          ? !sameNumberSet({ left: parsedStatuses.statuses, right: baselineProbe.expectedStatuses })
          : probe.statuses !== baselineProbe.expectedStatuses.join(', ')) ||
        probe.bodyMatch !== (baselineProbe.bodyMatch ?? '') ||
        timeoutSeconds !== baselineProbe.timeoutSeconds ||
        toSeconds(probe.interval) !== baselineProbe.intervalSeconds ||
        staged !== 'untouched' ||
        clientId !== '' ||
        clientSecret !== '';
      // Turning Access on is a change; a pure untick of a baseline-ticked toggle is not.
      dirty =
        restartsCounting || external !== baseline.external || (accessOn && !baseline.accessOn);
    } else {
      dirty =
        toSeconds(period) !== baseline.periodSeconds || toSeconds(grace) !== baseline.graceSeconds;
    }
    dirty =
      dirty ||
      trimmedLabel !== baseline.label ||
      !sameSet({ left: selected, right: baseline.destinations });
  }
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

  // Loaded destinations first, then any name the check started with or has
  // selected that the list does not know (a stale reference), so it stays
  // visible, selected, and can be unticked and re-ticked.
  // Only what the effective app can use is offered: operator-owned ones, its own and shared ones.
  // With no app chosen (Add) that is the operator-owned ones.
  const usableOptions = useMemo<DestinationOption[]>(
    () =>
      destinations
        .filter((destination) => destinationUsableBy({ destination, appId: effectiveAppId }))
        .map((destination) => {
          const owner = classifyOwner(destination);
          return {
            name: destination.name,
            type: destination.type,
            disabled: !destination.enabled,
            notFound: false,
            shared: owner.kind === 'app' && owner.appId !== effectiveAppId,
            unusable: false,
          };
        }),
    [destinations, effectiveAppId],
  );
  const options: DestinationOption[] = [...usableOptions];
  for (const staleName of [...baseline.destinations, ...selected]) {
    if (options.some((option) => option.name === staleName)) {
      continue;
    }
    const embedded = check?.destinations.find((destination) => destination.name === staleName);
    // In the registry but not usable by this app: stays visible and ticked, marked, until unticked.
    const known = destinations.find((destination) => destination.name === staleName);
    options.push({
      name: staleName,
      type: known?.type ?? embedded?.type ?? null,
      disabled: known !== undefined ? !known.enabled : embedded !== undefined && !embedded.enabled,
      notFound: destinationsReady && known === undefined,
      shared: false,
      unusable: known !== undefined,
    });
  }
  const unusableTicked = options.filter(
    (option) => option.unusable && selected.includes(option.name),
  );
  const saveBlockedByUnusable = unusableTicked.length > 0;
  const shareInFlight = sharing || shareBusy;
  // Add with no app chosen has nothing to share with; an unready list is never "other apps'".
  const otherAppsDestinations = useMemo(
    () =>
      onShareDestination === undefined || !destinationsReady || effectiveAppId === ''
        ? []
        : destinations.filter(
            (destination) =>
              classifyOwner(destination).kind === 'app' &&
              !destinationUsableBy({ destination, appId: effectiveAppId }),
          ),
    [onShareDestination, destinationsReady, destinations, effectiveAppId],
  );

  const hasEnabledSelected = options.some(
    (option) =>
      selected.includes(option.name) && !option.disabled && !option.notFound && !option.unusable,
  );
  const warningVisible =
    destinationsReady &&
    options.length > 0 &&
    !hasEnabledSelected &&
    (isEdit || destinationsTouched);
  const destinationsFieldId = `heartbeat-destinations-${idSuffix}`;
  const destinationsWarningId = `${destinationsFieldId}-warning`;
  const unusableHintId = `${destinationsFieldId}-unusable`;
  let destinationsHint: string = strings.heartbeatDestinationsHint;
  if (destinationsReady && destinations.length === 0 && options.length === 0) {
    destinationsHint = strings.heartbeatDestinationsHintEmpty;
  } else if (destinationsReady && effectiveAppId === '') {
    destinationsHint = strings.heartbeatDestinationsChooseApp;
  } else if (destinationsReady && options.length === 0) {
    destinationsHint = strings.heartbeatDestinationsNoneForApp({ app: effectiveAppId });
  }

  function toggleDestination({
    destinationName,
    checked,
  }: {
    destinationName: string;
    checked: boolean;
  }) {
    setDestinationsTouched(true);
    setSelected((current) =>
      checked
        ? [...current, destinationName]
        : current.filter((existing) => existing !== destinationName),
    );
    clearFieldErrors(['destinations']);
  }

  function runShare(destinationName: string) {
    if (onShareDestination === undefined || shareRunningRef.current || shareInFlight) {
      return;
    }
    shareRunningRef.current = true;
    const sharedWith = effectiveAppId;
    setShareStatus('');
    setShareError(null);
    setSharing(true);
    onShareDestination({ name: destinationName, appId: sharedWith })
      .then(() => {
        // In Add, an App ID changed meanwhile means the tick belongs to no one: ignore it (the
        // owner still refreshed the list).
        if (!isEdit && appIdRef.current !== sharedWith) {
          return;
        }
        // Merged into the current selection, never a copy captured when the confirm opened.
        setSelected((current) =>
          current.includes(destinationName) ? current : [...current, destinationName],
        );
        setDestinationsTouched(true);
        setShareStatus(strings.heartbeatShareSucceeded({ name: destinationName, app: sharedWith }));
        requestFocus(`dest:${destinationName}`);
      })
      .catch((rejection: unknown) => {
        // Same guard as the success path: an error for an app no longer chosen is not shown.
        if (!isEdit && appIdRef.current !== sharedWith) {
          return;
        }
        if (rejection instanceof ShareUnconfirmedError) {
          setShareError(
            strings.sharedAppsAddRefreshFailed({ name: destinationName, app: sharedWith }),
          );
        } else {
          setShareError(rejection instanceof ApiError ? rejection.message : strings.genericError);
        }
        requestFocus(`share:${destinationName}`);
      })
      .finally(() => {
        shareRunningRef.current = false;
        setSharing(false);
      });
  }

  function requestShare(destinationName: string) {
    if (inFlight || shareInFlight || onShareDestination === undefined) {
      return;
    }
    if (onRequestConfirm !== undefined) {
      onRequestConfirm({
        message: strings.heartbeatShareConfirmMessage({
          name: destinationName,
          app: effectiveAppId,
        }),
        confirmLabel: strings.heartbeatShareAction({ app: effectiveAppId }),
        cancelLabel: strings.cancelAction,
        tone: 'primary',
        onConfirm: () => runShare(destinationName),
        onCancel: () => requestFocus(`share:${destinationName}`),
      });
      return;
    }
    setConfirmingShare(destinationName);
  }

  function cancelShareConfirm(destinationName: string) {
    setConfirmingShare(null);
    requestFocus(`share:${destinationName}`);
  }

  // Add: the in-form confirm takes focus on its Cancel button when it opens.
  useEffect(() => {
    if (confirmingShare !== null) {
      shareCancelRef.current?.focus();
    }
  }, [confirmingShare]);

  // A confirm for a name that left the other-apps list (reload, shared elsewhere) has no UI: drop
  // it during render so it cannot reappear if the name returns.
  if (
    confirmingShare !== null &&
    !otherAppsDestinations.some((destination) => destination.name === confirmingShare)
  ) {
    setConfirmingShare(null);
  }

  function clearFieldErrors(fields: readonly FormField[]) {
    setFieldErrors((current) => withoutFields({ errors: current, fields }));
  }

  function changeKind(next: CheckKind) {
    if (submitting || saving || next === kind) {
      return;
    }
    setKind(next);
    if (next === 'push') {
      // A hidden secret must not linger: only the credential pair is dropped.
      setClientId('');
      setClientSecret('');
      setExternal(false);
      setAccessOn(false);
      setPreTickExternal(baseline.external);
      setAnnouncement('');
      clearFieldErrors(PROBE_FIELDS);
    } else {
      clearFieldErrors(PUSH_FIELDS);
    }
  }

  function changeExternal(next: boolean) {
    // Fail closed: never turn the opt-in on beside credentials; untick always works.
    // While Access is ticked outside probing is forced on (aria-disabled alone does not stop this).
    if (submitting || saving || (next && externalUnavailable) || (!next && accessOn)) {
      return;
    }
    setExternal(next);
  }

  function changeAccess(next: boolean) {
    // Fail closed: ticking is refused while blocked; unticking always works.
    if (submitting || saving || next === accessOn) {
      return;
    }
    if (next) {
      const host = accessHost;
      if (host === null || accessUnavailable) {
        return;
      }
      setPreTickExternal(external);
      setAccessOn(true);
      setExternal(true);
      setAnnouncement(`${accessHostLine(host)} ${strings.heartbeatExternalForcedByAccess}`);
      return;
    }
    setAccessOn(false);
    setExternal(preTickExternal);
    setAnnouncement(isEdit && baseline.accessOn ? strings.heartbeatAccessUntickHint : '');
  }

  function announceUrlBlur(url: string) {
    if (!accessOn) {
      return;
    }
    const host = accessHostOf(url);
    setAnnouncement(host !== null ? accessHostLine(host) : accessReasonOf(url));
  }

  function changeStaged(next: CredentialsStaged) {
    if (submitting || saving) {
      return;
    }
    setStaged(next);
    // Typed values and their errors belong to one replace attempt: never carry them over.
    setClientId('');
    setClientSecret('');
    clearFieldErrors(['clientId', 'clientSecret']);
  }

  /** An edit whose URL still equals the saved one keeps it byte-for-byte (never rewritten). */
  function normaliseProbeUrl(url: string): string {
    if (baselineProbe !== null && url.trim() === baselineProbe.url) {
      return baselineProbe.url;
    }
    return withHttpsScheme(url);
  }

  function changeProbe(next: Partial<ProbeFieldValues>) {
    setProbe((current) => ({ ...current, ...next }));
    const touched: FormField[] = [];
    if (next.url !== undefined) touched.push('url');
    if (next.statuses !== undefined) touched.push('statuses');
    if (next.bodyMatch !== undefined) touched.push('bodyMatch');
    if (next.interval !== undefined) touched.push('interval', 'timeout');
    if (next.timeout !== undefined) touched.push('timeout');
    clearFieldErrors(touched);
  }

  function updateField<T>({
    field,
    setter,
    value,
  }: {
    field: FormField;
    setter: (value: T) => void;
    value: T;
  }) {
    setter(value);
    clearFieldErrors([field]);
  }

  function validatePush({
    periodSeconds,
    graceSeconds,
  }: {
    periodSeconds: number | null;
    graceSeconds: number | null;
  }): FieldErrors<FormField> {
    const errors: FieldErrors<FormField> = {};
    if (
      periodSeconds === null ||
      periodSeconds < HEARTBEAT_PERIOD_RANGE_SECONDS.min ||
      periodSeconds > HEARTBEAT_PERIOD_RANGE_SECONDS.max
    ) {
      errors.period = strings.invalidHeartbeatPeriod;
    }
    if (
      graceSeconds === null ||
      graceSeconds < HEARTBEAT_GRACE_RANGE_SECONDS.min ||
      graceSeconds > HEARTBEAT_GRACE_RANGE_SECONDS.max
    ) {
      errors.grace = strings.invalidHeartbeatGrace;
    }
    return errors;
  }

  function validateProbe({
    url,
    intervalSeconds,
    timeoutSeconds,
  }: {
    url: string;
    intervalSeconds: number | null;
    timeoutSeconds: number;
  }): FieldErrors<FormField> {
    const errors: FieldErrors<FormField> = {};
    // On an edit a probe field is checked only when it differs from the saved value, so a
    // server-valid value the stricter client rules reject never blocks an unrelated change.
    const base = baselineProbe;
    const parsedStatuses = parseExpectedStatuses(probe.statuses);
    const urlChanged = base === null || url !== base.url;
    let statusesChanged = true;
    if (base !== null) {
      statusesChanged = parsedStatuses.ok
        ? !sameNumberSet({ left: parsedStatuses.statuses, right: base.expectedStatuses })
        : probe.statuses !== base.expectedStatuses.join(', ');
    }
    const bodyMatchChanged = base === null || probe.bodyMatch !== (base.bodyMatch ?? '');
    const intervalChanged = base === null || intervalSeconds !== base.intervalSeconds;
    const timeoutChanged = base === null || timeoutSeconds !== base.timeoutSeconds;

    const urlProblem = probeUrlProblem(url);
    if (urlChanged && urlProblem !== null) {
      errors.url = PROBE_URL_ERRORS[urlProblem];
    }
    if (statusesChanged && !parsedStatuses.ok) {
      errors.statuses = strings.invalidProbeStatuses;
    }
    if (bodyMatchChanged && probe.bodyMatch !== '' && bodyMatchProblem(probe.bodyMatch) !== null) {
      errors.bodyMatch = strings.invalidProbeBodyMatch;
    }
    const intervalValid =
      intervalSeconds !== null && probeIntervalProblem(intervalSeconds) === null;
    if (intervalChanged && !intervalValid) {
      errors.interval = strings.invalidProbeInterval;
    }
    if (timeoutChanged && probeTimeoutProblem(timeoutSeconds) !== null) {
      errors.timeout = strings.invalidProbeTimeout;
    }
    const pairActive = !baseline.hasAccessToken || staged === 'replacing';
    if (!pairActive) {
      return errors;
    }
    if (clientId === '' && clientSecret === '') {
      if (baseline.hasAccessToken) {
        // Replacing with nothing typed: both halves are needed.
        errors.clientId = strings.invalidProbeCredentialPair;
        errors.clientSecret = strings.invalidProbeCredentialPair;
      }
    } else if (clientId === '' && clientSecret !== '') {
      errors.clientId = strings.invalidProbeCredentialPair;
    } else if (clientId !== '' && clientSecret === '') {
      errors.clientSecret = strings.invalidProbeCredentialPair;
    } else {
      if (accessCredentialProblem(clientId) !== null) {
        errors.clientId = strings.invalidProbeCredential;
      }
      if (accessCredentialProblem(clientSecret) !== null) {
        errors.clientSecret = strings.invalidProbeCredential;
      }
    }
    return errors;
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // A ticked name the app cannot use gates Save (the server's 400 is only the backstop); a
    // share in flight owns the selection until it lands.
    if (submitting || saving || shareInFlight) {
      return;
    }
    if (saveBlockedByUnusable) {
      requestFocus(`dest:${unusableTicked[0].name}`);
      return;
    }
    setDestinationsTouched(true);
    // Add mode, Enter/Save mid-composition: submit what the fields will show.
    const submitName = isEdit ? name : name.toLowerCase();
    if (submitName !== name) {
      setName(submitName);
    }
    // Enter, "Go" and Save skip the URL's blur: normalise here so every path behaves alike.
    const submitUrl = normaliseProbeUrl(probe.url);
    if (isProbe && submitUrl !== probe.url) {
      setProbe((current) => ({ ...current, url: submitUrl }));
    }
    const periodSeconds = toSeconds(period);
    const graceSeconds = toSeconds(grace);
    const intervalSeconds = toSeconds(probe.interval);
    const timeoutText = probe.timeout.trim();
    const timeoutSeconds = timeoutText === '' ? Number.NaN : Number(timeoutText);

    const errors: FieldErrors<FormField> = {};
    // Fail closed: only an app in the loaded list may go out; blocked or empty never does.
    if (!isEdit && !knownApps.options.some((option) => option.appId === appId)) {
      errors.appId = strings.invalidHeartbeatAppId;
    }
    if (!isEdit && !isValidHeartbeatName(submitName.trim())) {
      errors.name = strings.invalidHeartbeatName;
    }
    // An edit that leaves the label as stored is not re-validated, so a label the server accepts
    // but the stricter UTF-16 client cap rejects never blocks an unrelated change.
    const labelUnchanged = isEdit && trimmedLabel === baseline.label;
    if (!labelUnchanged && heartbeatLabelProblem(label) !== null) {
      errors.label = strings.invalidHeartbeatLabel({ max: HEARTBEAT_LABEL_MAX_CHARS });
    }
    Object.assign(
      errors,
      isProbe
        ? validateProbe({ url: submitUrl, intervalSeconds, timeoutSeconds })
        : validatePush({ periodSeconds, graceSeconds }),
    );
    // Submit defence (fail closed): a ticked Access toggle never goes out for a URL that cannot
    // carry the token. The url field carries the more specific reason.
    const submitAccessHost = isProbe && accessOn ? accessHostOf(submitUrl) : null;
    if (isProbe && accessOn && submitAccessHost === null) {
      errors.url = accessReasonOf(submitUrl);
    }
    // The host to register: always on Add, else only a newly ticked or changed host.
    const handOffHost =
      submitAccessHost !== null && registersHost(submitAccessHost) ? submitAccessHost : undefined;
    if (selected.length > MAX_HEARTBEAT_DESTINATIONS) {
      errors.destinations = strings.heartbeatTooManyDestinations;
    }
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) {
      setError(null);
      focusFirstInvalid({
        order: [
          'appId',
          'name',
          'label',
          ...(isProbe ? PROBE_FIELDS : PUSH_FIELDS),
          'destinations',
        ],
        errors,
        refs: {
          appId: firstFieldRef,
          name: nameRef,
          label: labelRef,
          period: periodRef,
          grace: graceRef,
          url: urlRef,
          statuses: statusesRef,
          bodyMatch: bodyMatchRef,
          interval: intervalRef,
          timeout: timeoutRef,
          clientId: clientIdRef,
          clientSecret: clientSecretRef,
          destinations: destinationsRef,
        },
      });
      return;
    }

    // Defense in depth (fail closed): the opt-in never goes out beside a typed or staged credential.
    if (isProbe && external && credentialsTypedOrStaged) {
      setError(strings.heartbeatExternalUnavailable);
      return;
    }

    // Edit: undefined = unchanged (no key), null = cleared, string = the new trimmed label.
    const labelChange =
      isEdit && trimmedLabel !== baseline.label ? trimmedLabel || null : undefined;

    // Selected names in the display order, so the sent set is stable.
    const orderedSelected = options
      .map((option) => option.name)
      .filter((optionName) => selected.includes(optionName));

    let pending: Promise<void>;
    if (check === undefined && isProbeAdd) {
      const statuses = parseExpectedStatuses(probe.statuses);
      if (!statuses.ok || intervalSeconds === null) {
        setError(strings.genericError);
        return;
      }
      pending = onSubmit({
        kind: 'probe',
        appId: appId.trim(),
        name: submitName.trim(),
        destinations: orderedSelected,
        probe: {
          url: submitUrl,
          expectedStatuses: statuses.statuses,
          bodyMatch: probe.bodyMatch === '' ? null : probe.bodyMatch,
          timeoutSeconds,
          intervalSeconds,
          ...(external ? { external: true } : {}),
        },
        ...(clientId !== '' ? { accessToken: { clientId, clientSecret } } : {}),
        ...(trimmedLabel !== '' ? { label: trimmedLabel } : {}),
        ...(handOffHost !== undefined ? { accessHost: handOffHost } : {}),
      });
    } else if (check === undefined) {
      if (periodSeconds === null || graceSeconds === null) {
        setError(strings.genericError);
        return;
      }
      pending = onSubmit({
        kind: 'push',
        appId: appId.trim(),
        name: submitName.trim(),
        periodSeconds,
        graceSeconds,
        destinations: orderedSelected,
        ...(trimmedLabel !== '' ? { label: trimmedLabel } : {}),
      });
    } else if (baselineProbe !== null) {
      const changes: HeartbeatEditSubmission = {};
      const probeChanges: Partial<ProbeConfigInput> = {};
      if (labelChange !== undefined) {
        changes.label = labelChange;
      }
      const statuses = parseExpectedStatuses(probe.statuses);
      if (submitUrl !== baselineProbe.url) {
        probeChanges.url = submitUrl;
      }
      if (
        statuses.ok &&
        !sameNumberSet({ left: statuses.statuses, right: baselineProbe.expectedStatuses })
      ) {
        probeChanges.expectedStatuses = statuses.statuses;
      }
      if (probe.bodyMatch !== (baselineProbe.bodyMatch ?? '')) {
        probeChanges.bodyMatch = probe.bodyMatch === '' ? null : probe.bodyMatch;
      }
      if (timeoutSeconds !== baselineProbe.timeoutSeconds) {
        probeChanges.timeoutSeconds = timeoutSeconds;
      }
      if (intervalSeconds !== null && intervalSeconds !== baselineProbe.intervalSeconds) {
        probeChanges.intervalSeconds = intervalSeconds;
      }
      if (external !== baseline.external) {
        probeChanges.external = external;
      }
      if (Object.keys(probeChanges).length > 0) {
        changes.probe = probeChanges;
      }
      if (baseline.hasAccessToken) {
        if (staged === 'clearing') {
          changes.accessToken = null;
        } else if (staged === 'replacing') {
          changes.accessToken = { clientId, clientSecret };
        }
      } else if (clientId !== '') {
        changes.accessToken = { clientId, clientSecret };
      }
      if (!sameSet({ left: orderedSelected, right: baseline.destinations })) {
        changes.destinations = orderedSelected;
      }
      if (handOffHost !== undefined) {
        changes.accessHost = handOffHost;
      }
      if (Object.keys(changes).length === 0) {
        setError(null);
        onClose();
        return;
      }
      pending = onSubmit(changes);
    } else if (periodSeconds === null || graceSeconds === null) {
      setError(strings.genericError);
      return;
    } else {
      const changes: HeartbeatEditSubmission = {};
      if (labelChange !== undefined) {
        changes.label = labelChange;
      }
      if (periodSeconds !== baseline.periodSeconds) {
        changes.periodSeconds = periodSeconds;
      }
      if (graceSeconds !== baseline.graceSeconds) {
        changes.graceSeconds = graceSeconds;
      }
      if (!sameSet({ left: orderedSelected, right: baseline.destinations })) {
        changes.destinations = orderedSelected;
      }
      if (Object.keys(changes).length === 0) {
        setError(null);
        onClose();
        return;
      }
      pending = onSubmit(changes);
    }

    setError(null);
    setSubmitting(true);
    pending
      .catch((rejection: unknown) => {
        setError(rejection instanceof ApiError ? rejection.message : strings.genericError);
        if (!isEdit && isUnknownAppRejection(rejection)) {
          // Only this exact 400 marks the App ID field; other failures stay in the alert.
          setUnknownAppRefused(true);
          setFieldErrors((current) => ({ ...current, appId: strings.heartbeatAppIdUnknown }));
          firstFieldRef.current?.focus();
          reloadKnownApps?.();
        }
      })
      .finally(() => {
        setSubmitting(false);
      });
  }

  const inFlight = submitting || saving;
  let submitLabel: string = strings.addHeartbeatAction;
  if (isEdit) {
    submitLabel = inFlight ? strings.savingHeartbeat : strings.saveHeartbeat;
  } else if (inFlight) {
    submitLabel = strings.addingHeartbeat;
  }
  const checkLabel = isEdit ? `${check.appId}/${check.name}` : '';
  let intervalHint: string = strings.heartbeatProbeIntervalHintAdd;
  if (isEdit) {
    const threshold = baselineProbe?.failureThreshold ?? null;
    intervalHint =
      threshold !== null
        ? `${strings.heartbeatProbeIntervalHintEdit} ${strings.heartbeatProbeIntervalThreshold({ threshold })}`
        : strings.heartbeatProbeIntervalHintEdit;
  }

  const labelFieldId = `heartbeat-label-${idSuffix}`;
  const labelHintId = `${labelFieldId}-hint`;
  const labelCountId = `${labelFieldId}-count`;
  const labelField = (
    <div className="destination-form__field heartbeat-form__full">
      <label htmlFor={labelFieldId}>{strings.heartbeatLabelLabel}</label>
      <input
        ref={labelRef}
        id={labelFieldId}
        type="text"
        autoComplete="off"
        maxLength={HEARTBEAT_LABEL_MAX_CHARS}
        value={label}
        aria-invalid={fieldErrors.label ? 'true' : undefined}
        aria-describedby={describedBy({
          fieldId: labelFieldId,
          hasHint: true,
          hintId: labelHintId,
          extraIds: [labelCountId],
          error: fieldErrors.label,
        })}
        onChange={(event) =>
          updateField({ field: 'label', setter: setLabel, value: event.target.value })
        }
      />
      <div className="heartbeat-form__label-meta">
        <span id={labelHintId} className="destination-form__hint">
          {strings.heartbeatLabelHint}
        </span>
        <span id={labelCountId} className="destination-form__hint heartbeat-form__label-count">
          {strings.heartbeatLabelCount({ count: label.length, max: HEARTBEAT_LABEL_MAX_CHARS })}
        </span>
      </div>
      {fieldErrors.label && (
        <span
          id={fieldErrorId({ fieldId: labelFieldId })}
          className="destination-form__field-error"
        >
          {fieldErrors.label}
        </span>
      )}
    </div>
  );

  const form = (
    <form
      aria-label={isEdit ? undefined : strings.addHeartbeatHeading}
      onSubmit={handleSubmit}
      noValidate
    >
      {isEdit && (
        <p className="destination-form__hint">
          {isProbeEdit
            ? strings.heartbeatEditingNoticeProbe({ check: checkLabel })
            : strings.heartbeatEditingNotice({ check: checkLabel })}
        </p>
      )}
      {!isEdit && (
        <fieldset className="route-form__fieldset">
          <legend>{strings.heartbeatKindLegend}</legend>
          <div className="route-form__checks">
            {(
              [
                { value: 'push', label: strings.heartbeatKindPush },
                { value: 'probe', label: strings.heartbeatKindProbe },
              ] as const
            ).map((option) => (
              <label key={option.value}>
                <input
                  type="radio"
                  name={`heartbeat-kind-${idSuffix}`}
                  value={option.value}
                  checked={kind === option.value}
                  aria-disabled={inFlight ? 'true' : undefined}
                  onChange={() => changeKind(option.value)}
                />
                {option.label}
              </label>
            ))}
          </div>
        </fieldset>
      )}
      <div className="destination-form__grid">
        {isEdit && labelField}
        {!isEdit && (
          <>
            <div className="destination-form__field">
              <label htmlFor={`heartbeat-app-${idSuffix}`}>{strings.heartbeatAppIdLabel}</label>
              <select
                ref={firstFieldRef}
                id={`heartbeat-app-${idSuffix}`}
                value={appId}
                aria-invalid={fieldErrors.appId ? 'true' : undefined}
                aria-disabled={appBlocked ? 'true' : undefined}
                aria-describedby={describedBy({
                  fieldId: `heartbeat-app-${idSuffix}`,
                  hasHint: true,
                  hintId: appHintId,
                  error: fieldErrors.appId,
                })}
                onChange={handleAppChange}
                onKeyDown={handleAppKeyDown}
                onMouseDown={(event) => {
                  if (appBlocked) {
                    event.preventDefault();
                  }
                }}
              >
                <option value="">
                  {knownApps.status === 'loading'
                    ? strings.appsLoading
                    : strings.heartbeatAppIdPlaceholder}
                </option>
                {knownApps.options.map((option) => (
                  <option key={option.appId} value={option.appId}>
                    {knownAppOptionText(option)}
                  </option>
                ))}
              </select>
              {/* Always mounted so screen readers announce the text when it is filled. */}
              <p
                id={appHintId}
                role="status"
                className="destination-form__hint destination-form__hint--status"
              >
                {appHint}
              </p>
              {fieldErrors.appId && (
                <span
                  id={fieldErrorId({ fieldId: `heartbeat-app-${idSuffix}` })}
                  className="destination-form__field-error"
                >
                  {fieldErrors.appId}
                </span>
              )}
            </div>
            <div className="destination-form__field">
              <label htmlFor={`heartbeat-name-${idSuffix}`}>{strings.heartbeatNameLabel}</label>
              <input
                ref={nameRef}
                id={`heartbeat-name-${idSuffix}`}
                type="text"
                autoComplete="off"
                value={name}
                aria-invalid={fieldErrors.name ? 'true' : undefined}
                aria-describedby={describedBy({
                  fieldId: `heartbeat-name-${idSuffix}`,
                  hasHint: false,
                  error: fieldErrors.name,
                })}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                {...nameInput}
              />
              {fieldErrors.name && (
                <span
                  id={fieldErrorId({ fieldId: `heartbeat-name-${idSuffix}` })}
                  className="destination-form__field-error"
                >
                  {fieldErrors.name}
                </span>
              )}
            </div>
          </>
        )}
        {!isEdit && labelField}
        {!isProbe && (
          <>
            <DurationField
              id={`heartbeat-period-${idSuffix}`}
              label={strings.heartbeatPeriodLabel}
              unitLabel={strings.heartbeatPeriodUnitLabel}
              hint={strings.heartbeatPeriodHint}
              duration={period}
              onChange={(value) => updateField({ field: 'period', setter: setPeriod, value })}
              inputRef={periodRef}
              error={fieldErrors.period}
            />
            <DurationField
              id={`heartbeat-grace-${idSuffix}`}
              label={strings.heartbeatGraceLabel}
              unitLabel={strings.heartbeatGraceUnitLabel}
              hint={strings.heartbeatGraceHint}
              duration={grace}
              onChange={(value) => updateField({ field: 'grace', setter: setGrace, value })}
              inputRef={graceRef}
              error={fieldErrors.grace}
            />
          </>
        )}
      </div>
      {isProbe && (
        <>
          <HeartbeatProbeFields
            idSuffix={idSuffix}
            values={probe}
            errors={fieldErrors}
            refs={{
              url: urlRef,
              statuses: statusesRef,
              bodyMatch: bodyMatchRef,
              interval: intervalRef,
              timeout: timeoutRef,
            }}
            onChange={changeProbe}
            normaliseUrl={normaliseProbeUrl}
            onUrlBlur={announceUrlBlur}
            intervalHint={intervalHint}
          />
          <div className="heartbeat-form__external">
            <div className="route-form__checks">
              <label htmlFor={externalFieldId}>
                <input
                  id={externalFieldId}
                  type="checkbox"
                  checked={external}
                  aria-disabled={inFlight || externalBlocked || accessOn ? 'true' : undefined}
                  aria-describedby={[
                    accessOn ? `${accessFieldId}-forced` : null,
                    externalBlocked ? externalReasonId : null,
                    externalHintId,
                    externalAccessId,
                  ]
                    .filter((id) => id !== null)
                    .join(' ')}
                  onChange={(event) => changeExternal(event.target.checked)}
                />
                {strings.heartbeatExternalToggle}
              </label>
            </div>
            {accessOn && (
              <span id={`${accessFieldId}-forced`} className="destination-form__hint">
                {strings.heartbeatExternalForcedByAccess}
              </span>
            )}
            {externalBlocked && (
              <span id={externalReasonId} className="destination-form__hint">
                {strings.heartbeatExternalUnavailable}
              </span>
            )}
            <span id={externalHintId} className="destination-form__hint">
              {strings.heartbeatExternalHint}
            </span>
            <span id={externalAccessId} className="destination-form__hint">
              {strings.heartbeatExternalAccessNote}
            </span>
          </div>
          <div className="heartbeat-form__external heartbeat-form__access">
            <div className="route-form__checks">
              <label htmlFor={accessFieldId}>
                <input
                  id={accessFieldId}
                  type="checkbox"
                  checked={accessOn}
                  aria-disabled={inFlight || accessUnavailable ? 'true' : undefined}
                  aria-invalid={accessOn && accessHost === null ? 'true' : undefined}
                  aria-describedby={[
                    accessReasonShown ? accessReasonId : null,
                    accessHintId,
                    accessPreviewShown ? accessPreviewId : null,
                    accessUntickShown ? accessUntickId : null,
                  ]
                    .filter((id) => id !== null)
                    .join(' ')}
                  onChange={(event) => changeAccess(event.target.checked)}
                />
                {strings.heartbeatAccessToggle}
              </label>
            </div>
            {accessReasonShown && (
              <span id={accessReasonId} className="destination-form__hint">
                {accessReasonOf(probe.url)}
              </span>
            )}
            <span id={accessHintId} className="destination-form__hint">
              {strings.heartbeatAccessHint}
            </span>
            {accessPreviewShown && accessHost !== null && (
              <span id={accessPreviewId} aria-hidden="true" className="destination-form__hint">
                {accessHostLine(accessHost)}
              </span>
            )}
            {accessUntickShown && (
              <span id={accessUntickId} className="destination-form__hint">
                {strings.heartbeatAccessUntickHint}
              </span>
            )}
            <AccessSetupSteps host={accessHost ?? undefined} />
            <p role="status" id={accessStatusId} className="visually-hidden">
              {announcement}
            </p>
          </div>
          <ProbeCredentialsField
            idSuffix={idSuffix}
            clientId={clientId}
            clientSecret={clientSecret}
            onClientIdChange={(value) =>
              updateField({ field: 'clientId', setter: setClientId, value })
            }
            onClientSecretChange={(value) =>
              updateField({ field: 'clientSecret', setter: setClientSecret, value })
            }
            clientIdRef={clientIdRef}
            clientSecretRef={clientSecretRef}
            clientIdError={fieldErrors.clientId}
            clientSecretError={fieldErrors.clientSecret}
            hint={
              isEdit ? strings.heartbeatCredentialsHintEdit : strings.heartbeatCredentialsHintAdd
            }
            inFlight={inFlight}
            hasStoredCredentials={baseline.hasAccessToken}
            staged={staged}
            onStagedChange={changeStaged}
            stateHint={baseline.credentialsHint}
            locked={external}
          />
        </>
      )}
      <fieldset
        className="route-form__fieldset"
        aria-describedby={describedBy({
          fieldId: destinationsFieldId,
          hasHint: true,
          error: fieldErrors.destinations,
          extraIds: [warningVisible ? destinationsWarningId : null],
        })}
      >
        <legend>{strings.heartbeatDestinationsLegend}</legend>
        <p className="destination-form__hint" id={`${destinationsFieldId}-hint`}>
          {destinationsHint}
        </p>
        <div className="route-form__checks">
          {options.map((option, index) => (
            <label key={option.name}>
              <input
                ref={(element) => {
                  if (index === 0) {
                    destinationsRef.current = element;
                  }
                  registerControl({ key: `dest:${option.name}`, element });
                }}
                type="checkbox"
                checked={selected.includes(option.name)}
                aria-invalid={fieldErrors.destinations ? 'true' : undefined}
                aria-describedby={
                  fieldErrors.destinations
                    ? fieldErrorId({ fieldId: `heartbeat-destinations-${idSuffix}` })
                    : undefined
                }
                onChange={(event) =>
                  toggleDestination({ destinationName: option.name, checked: event.target.checked })
                }
              />
              {option.name}
              {marksOf(option) !== '' && (
                <span className="route-form__sub">{` ${marksOf(option)}`}</span>
              )}
              {option.unusable && selected.includes(option.name) && (
                <span className="route-form__sub route-form__sub--warn">
                  {` ${strings.heartbeatDestinationNotUsableMark({ app: effectiveAppId })}`}
                </span>
              )}
            </label>
          ))}
        </div>
      </fieldset>
      {/* Always mounted so the text is announced when it is filled. */}
      <p role="status" className="destination-form__hint destination-form__hint--status">
        {pruneStatus}
      </p>
      <p id={unusableHintId} role="status" className="destination-form__hint">
        {saveBlockedByUnusable
          ? strings.heartbeatDestinationNotUsableHint({
              names: unusableTicked.map((option) => option.name).join(', '),
              app: effectiveAppId,
            })
          : ''}
      </p>
      {otherAppsDestinations.length > 0 && (
        <details className="route-form__other-apps">
          <summary>
            {strings.heartbeatOtherAppsSummary({ count: otherAppsDestinations.length })}
          </summary>
          <ul className="route-form__other-list">
            {otherAppsDestinations.map((destination) => {
              const owner = classifyOwner(destination);
              const ownerName = owner.kind === 'app' ? owner.appId : '';
              if (confirmingShare === destination.name) {
                return (
                  <li
                    key={destination.name}
                    className="route-form__other-confirm"
                    onKeyDown={(event) => {
                      if (event.key === 'Escape') {
                        event.stopPropagation();
                        event.preventDefault();
                        cancelShareConfirm(destination.name);
                      }
                    }}
                  >
                    <p role="alert" className="destination-form__hint">
                      {strings.heartbeatShareConfirmMessage({
                        name: destination.name,
                        app: effectiveAppId,
                      })}
                    </p>
                    <div className="destination-form__actions">
                      <button
                        type="button"
                        className="destination-form__button destination-form__button--primary"
                        onClick={() => {
                          setConfirmingShare(null);
                          runShare(destination.name);
                        }}
                      >
                        {strings.heartbeatShareAction({ app: effectiveAppId })}
                      </button>
                      <button
                        ref={shareCancelRef}
                        type="button"
                        className="destination-form__button destination-form__button--ghost"
                        onClick={() => cancelShareConfirm(destination.name)}
                      >
                        {strings.cancelAction}
                      </button>
                    </div>
                  </li>
                );
              }
              return (
                <li key={destination.name} className="route-form__other-row">
                  <span>
                    {destination.name}
                    <span className="route-form__sub">
                      {` ${strings.destinationTargetWithDetail({
                        type: destination.type,
                        detail: strings.heartbeatOtherAppsOwner({ owner: ownerName }),
                      })}`}
                    </span>
                  </span>
                  <button
                    ref={(element) =>
                      registerControl({ key: `share:${destination.name}`, element })
                    }
                    type="button"
                    className="destination-form__button destination-form__button--ghost"
                    aria-disabled={inFlight || shareInFlight ? 'true' : undefined}
                    aria-label={strings.heartbeatShareActionNamed({
                      name: destination.name,
                      app: effectiveAppId,
                    })}
                    onClick={() => requestShare(destination.name)}
                  >
                    {strings.heartbeatShareAction({ app: effectiveAppId })}
                  </button>
                </li>
              );
            })}
          </ul>
        </details>
      )}
      <p role="status" className="destination-form__hint destination-form__hint--status">
        {shareStatus}
      </p>
      {shareError !== null && (
        <p role="alert" className="destination-form__error">
          {shareError}
        </p>
      )}
      {fieldErrors.destinations && (
        <span
          id={fieldErrorId({ fieldId: `heartbeat-destinations-${idSuffix}` })}
          className="destination-form__field-error"
        >
          {fieldErrors.destinations}
        </span>
      )}
      <p
        role="status"
        id={destinationsWarningId}
        className="destination-form__hint destination-form__hint--status"
      >
        {warningVisible ? strings.heartbeatDestinationsNoEnabledWarning : ''}
      </p>
      {isProbeEdit && restartsCounting && (
        <p className="destination-form__hint">{strings.heartbeatProbeEditRestartNote}</p>
      )}
      <div className="destination-form__actions">
        <button
          type="submit"
          className="destination-form__button destination-form__button--primary"
          aria-disabled={inFlight || shareInFlight || saveBlockedByUnusable ? 'true' : undefined}
          aria-describedby={saveBlockedByUnusable ? unusableHintId : undefined}
        >
          {submitLabel}
        </button>
        <button
          type="button"
          className="destination-form__button destination-form__button--ghost"
          aria-disabled={inFlight || shareInFlight ? 'true' : undefined}
          onClick={() => {
            // Leaving mid-request would drop its error (and a late success).
            if (!inFlight && !shareInFlight) {
              onClose();
            }
          }}
        >
          {isEdit ? strings.closeEditAction : strings.cancelAction}
        </button>
      </div>
      {error !== null && (
        <p role="alert" className="destination-form__error">
          {error}
        </p>
      )}
    </form>
  );

  if (isEdit) {
    return <div className="destination-form">{form}</div>;
  }
  return (
    <section className="destination-form" aria-labelledby="add-heartbeat-heading">
      <h3 id="add-heartbeat-heading">{strings.addHeartbeatHeading}</h3>
      {form}
    </section>
  );
}
