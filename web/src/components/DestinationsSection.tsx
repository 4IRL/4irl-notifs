import { useCallback, useEffect, useRef, useState } from 'react';
import type { JSX } from 'react';

import { ApiError } from '../api/client';
import type {
  DeliveryApiClient,
  DestinationKind,
  DestinationSummary,
  RotateSecretResult,
} from '../api/deliveryClient';
import { useExclusive } from '../hooks/useExclusive';
import { useFocusRegistry } from '../hooks/useFocusRegistry';
import type { KnownApps } from '../knownApps';
import { strings } from '../strings';
import { AddDestinationForm } from './AddDestinationForm';
import type { AddDestinationSubmission } from './AddDestinationForm';
import { hasUnreadableSecrets } from './destinationFields';
import { DestinationsTable, RevealBox } from './DestinationsTable';
import type { DestinationAction, SecretRevealState, TestResult } from './DestinationsTable';
import type { SharedAppMode, SharedAppOutcome } from './DestinationSharedApps';
import { EditDestinationForm } from './EditDestinationForm';
import type { ChangeKindOutcome, EditDestinationSubmission } from './EditDestinationForm';
import { EditModal } from './EditModal';
import type { ConfirmStep } from './EditModal';
import { FillUrlForm } from './FillUrlForm';
import type { FillSavedOutcome } from './FillUrlForm';
import { reloadThenFindDestination, reloadUntilApplied } from './refreshAttempts';
import type { DestinationsLoadState } from './RoutesSection';
import { messageOf, withoutKey } from './rowState';
import {
  WAITING_DELETE_PREFIX,
  WAITING_ERROR_PREFIX,
  WAITING_HEADING_KEY,
  WAITING_URL_PREFIX,
  canSetUrlOf,
  waitingDestinationsOf,
} from './waitingDestinations';
import { WaitingDestinations } from './WaitingDestinations';
import './DestinationsTable.css';

interface DestinationsSectionProps {
  client: DeliveryApiClient;
  /** The shared destinations list and its load status (owned by `useDestinations`). */
  state: DestinationsLoadState;
  errorMessage: string | null;
  /** Reloads the shared list; resolves false only when a newer reload superseded it. */
  reload: () => Promise<boolean>;
  /** The newest applied list, readable right after an awaited `reload()` resolves true. */
  latestDestinations: () => DestinationSummary[];
  /** The apps an operator can pick in the edit dialog's "Also usable by"; absent means none. */
  knownApps?: KnownApps;
  /** Called after a destination delete (and the list refresh) settles. */
  onDestinationDeleted?: () => void;
}

const HEADING_KEY = 'heading';
const ADD_KEY = 'add';
const NOW_TICK_MS = 30_000;
// Stamped on the edit dialog so a focused element inside it resolves to its destination row.
const ROW_ID_ATTRIBUTE = 'data-destination-name';

/** A rotated secret waiting for the edit dialog to close before it moves into the row. */
interface PendingReveal {
  name: string;
  reveal: SecretRevealState;
}

/** The status and focus target a fill writes once its dialog has closed. */
interface FillOutcome {
  message: string;
  /** Null when a queued secret reveal owns focus on mount. */
  focusKey: string | null;
}

/**
 * The Destinations section of the Routing tab. It is mounted lazily by the
 * tab shell and reads the shared destinations list (owned by `useDestinations`
 * in App), so it owns (and survives tab switches with) the per-row busy
 * flags, send-test results and the one-time secret reveals — all keyed by
 * destination name so they outlive list refreshes and row/editor remounts. Every failure stays in this section: nothing here touches the
 * shared provisioning error banner.
 */
export function DestinationsSection({
  client,
  state,
  errorMessage: error,
  reload,
  latestDestinations,
  knownApps,
  onDestinationDeleted,
}: DestinationsSectionProps): JSX.Element {
  const { destinations } = state;
  const loading = state.status === 'loading';
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const [testResults, setTestResults] = useState<Record<string, TestResult>>({});
  const [reveals, setReveals] = useState<Record<string, SecretRevealState>>({});
  const [editingName, setEditingName] = useState<string | null>(null);
  // The edited destination as it was when the dialog opened: titles the dialog and renders the
  // form after a refresh drops the row.
  const [editSnapshot, setEditSnapshot] = useState<DestinationSummary | null>(null);
  const [formDirty, setFormDirty] = useState(false);
  const [confirmStep, setConfirmStep] = useState<ConfirmStep | null>(null);
  const [pendingReveal, setPendingReveal] = useState<PendingReveal | null>(null);
  // True when the dialog that is closing must not restore focus (a live reveal takes it).
  const [skipReturnFocus, setSkipReturnFocus] = useState(false);
  const [adding, setAdding] = useState(false);
  // The Set URL / Replace URL dialog: a second EditModal with its own state, never shared with edit.
  const [fillingName, setFillingName] = useState<string | null>(null);
  // The row as captured at open (adopted forward only by Reload / Replace anyway).
  const [fillSnapshot, setFillSnapshot] = useState<DestinationSummary | null>(null);
  const [fillRowGone, setFillRowGone] = useState(false);
  const [fillDirty, setFillDirty] = useState(false);
  const [fillRestoreFocus, setFillRestoreFocus] = useState(true);
  const [fillOutcome, setFillOutcome] = useState<FillOutcome | null>(null);
  // The polite status; always rendered, written only after the fill dialog has unmounted.
  const [status, setStatus] = useState('');
  // Drives the relative "last changed" times; ticks every 30 s and stops on unmount.
  const [now, setNow] = useState(() => Date.now());
  // Mirrors of state for async callbacks that outlive the render they started in.
  const editingNameRef = useRef<string | null>(null);
  const revealsRef = useRef<Record<string, SecretRevealState>>({});
  const pendingRevealRef = useRef<PendingReveal | null>(null);
  const rotatedInDialogRef = useRef(false);
  // The edit dialog's focus targets: the Edit button or kebab to return to, the field to focus
  // first, and the heading to fall back to.
  const editReturnRef = useRef<HTMLElement | null>(null);
  const firstEditFieldRef = useRef<HTMLInputElement | null>(null);
  const headingRef = useRef<HTMLElement | null>(null);
  // The fill dialog's focus targets: the opener control to return to and the URL input.
  const fillReturnRef = useRef<HTMLElement | null>(null);
  const fillOpenerKeyRef = useRef<string | null>(null);
  const firstFillFieldRef = useRef<HTMLInputElement | null>(null);

  const { registerControl, requestFocus, getControl } = useFocusRegistry();
  const { isBusy: isKeyBusy, exclusive: exclusiveByKey } = useExclusive<string>();

  /** Updates the reveals through the ref so async callers always start from the latest. */
  const updateReveals = useCallback(
    (update: (current: Record<string, SecretRevealState>) => Record<string, SecretRevealState>) => {
      revealsRef.current = update(revealsRef.current);
      setReveals(revealsRef.current);
    },
    [],
  );

  const queueReveal = useCallback((next: PendingReveal | null) => {
    pendingRevealRef.current = next;
    setPendingReveal(next);
  }, []);

  /** Moves a queued rotate reveal into the reveals (copy and clear are one step). */
  const flushPendingReveal = useCallback(() => {
    const queued = pendingRevealRef.current;
    if (queued === null) {
      return;
    }
    updateReveals((current) => ({ ...current, [queued.name]: queued.reveal }));
    queueReveal(null);
  }, [queueReveal, updateReveals]);

  // Moves a rotated secret into its row once the dialog has closed. This must be a post-commit
  // effect: the row's reveal mounts (and takes focus) only after Modal's cleanup has lifted
  // `inert` from `#root`.
  useEffect(() => {
    if (editingName === null && fillingName === null && pendingReveal !== null) {
      flushPendingReveal();
    }
  }, [editingName, fillingName, pendingReveal, flushPendingReveal]);

  // The fill's status and focus are written after the dialog has unmounted (Modal lifted `inert`).
  useEffect(() => {
    if (fillingName === null && editingName === null && fillOutcome !== null) {
      setStatus(fillOutcome.message);
      if (fillOutcome.focusKey !== null) {
        requestFocus(fillOutcome.focusKey);
      }
      setFillOutcome(null);
    }
  }, [fillingName, editingName, fillOutcome, requestFocus]);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), NOW_TICK_MS);
    return () => clearInterval(timer);
  }, []);

  function isBusy({ action, name }: { action: DestinationAction; name: string }): boolean {
    return isKeyBusy(`${action}:${name}`);
  }

  /** Runs `work` unless the same action is already in flight on that row. */
  function exclusive<T>({
    action,
    name,
    work,
  }: {
    action: DestinationAction;
    name: string;
    work: () => Promise<T>;
  }): Promise<T> {
    return exclusiveByKey({ key: `${action}:${name}`, work });
  }

  /** Clears both the table's error and the Waiting list's (`waiting:<name>`) for the row. */
  function clearRowError(name: string) {
    setRowErrors((current) =>
      withoutKey({
        record: withoutKey({ record: current, key: name }),
        key: `${WAITING_ERROR_PREFIX}${name}`,
      }),
    );
  }

  function forgetDestination(name: string) {
    updateReveals((current) => withoutKey({ record: current, key: name }));
    setTestResults((current) => withoutKey({ record: current, key: name }));
    clearRowError(name);
    if (editingNameRef.current === name) {
      setEditor(null);
    }
  }

  function handleSendTest(name: string) {
    setStatus('');
    exclusive({
      action: 'test',
      name,
      work: async () => {
        try {
          const ownerAppId =
            latestDestinations().find((destination) => destination.name === name)?.ownerAppId ??
            null;
          const message = await client.sendTest({ destination: name, ownerAppId });
          const first = message.deliveries[0];
          const result: TestResult =
            first === undefined
              ? { kind: 'none' }
              : {
                  kind: 'delivery',
                  state: first.state,
                  statusCode: first.lastStatusCode,
                  deadReason: first.deadReason,
                };
          setTestResults((current) => ({ ...current, [name]: result }));
        } catch (rejection: unknown) {
          setTestResults((current) => ({
            ...current,
            [name]: {
              kind: 'error',
              message: messageOf({ rejection, fallback: strings.genericError }),
            },
          }));
        }
      },
    }).catch(() => undefined);
  }

  function handleSetEnabled({ name, enabled }: { name: string; enabled: boolean }) {
    setStatus('');
    clearRowError(name);
    exclusive({
      action: 'toggle',
      name,
      work: async () => {
        try {
          await client.updateDestination({ name, enabled });
          await reload();
          // Disable keeps the row, so land on its Enable button; Enable swaps
          // that button away, so land on the row's first control.
          requestFocus(enabled ? `first:${name}` : `enable:${name}`);
        } catch (rejection: unknown) {
          setRowErrors((current) => ({
            ...current,
            [name]: messageOf({ rejection, fallback: strings.genericError }),
          }));
        }
      },
    }).catch(() => undefined);
  }

  /**
   * Deletes a destination. `origin` says which surface's control was used: it keys the failure
   * (`waiting:<name>` for the Waiting list, the bare name for the table) so a refusal shows once,
   * and picks the focus target afterwards.
   */
  function handleDelete({ name, origin }: { name: string; origin: 'table' | 'waiting' }) {
    setStatus('');
    clearRowError(name);
    const deleted = destinations.find((destination) => destination.name === name);
    const waitingCount = deleted?.waitingCount ?? 0;
    let focusKey: string;
    if (origin === 'waiting') {
      // The neighbour comes from the Waiting order captured before the delete.
      const waiting = waitingDestinationsOf(destinations);
      const index = waiting.findIndex((destination) => destination.name === name);
      const neighbour = waiting[index + 1] ?? waiting[index - 1];
      if (neighbour !== undefined) {
        // A row without a Set URL control never registers its url key; its delete key always exists.
        focusKey = canSetUrlOf(neighbour)
          ? `${WAITING_URL_PREFIX}${neighbour.name}`
          : `${WAITING_DELETE_PREFIX}${neighbour.name}`;
      } else {
        focusKey = destinations.length > 1 ? WAITING_HEADING_KEY : HEADING_KEY;
      }
    } else {
      const index = destinations.findIndex((destination) => destination.name === name);
      const neighbour = destinations[index + 1] ?? destinations[index - 1];
      focusKey = neighbour === undefined ? HEADING_KEY : `first:${neighbour.name}`;
    }
    const errorKey = origin === 'waiting' ? `${WAITING_ERROR_PREFIX}${name}` : name;
    exclusive({
      action: 'delete',
      name,
      work: async () => {
        try {
          await client.deleteDestination({ name });
          forgetDestination(name);
          await reload();
          onDestinationDeleted?.();
          setStatus(
            waitingCount > 0
              ? strings.destinationDeletedDiscarded({ name, count: waitingCount })
              : strings.destinationDeleted({ name }),
          );
          requestFocus(focusKey);
        } catch (rejection: unknown) {
          setRowErrors((current) => ({
            ...current,
            [errorKey]: messageOf({ rejection, fallback: strings.genericError }),
          }));
        }
      },
    }).catch(() => undefined);
  }

  async function handleAdd({ params, generatedSecret }: AddDestinationSubmission): Promise<void> {
    setStatus('');
    await client.createDestination(params);
    if (generatedSecret !== null) {
      updateReveals((current) => ({
        ...current,
        [params.name]: { secret: generatedSecret, previousExpiresAt: null, source: 'add' },
      }));
    }
    setAdding(false);
    await reload();
    // A generated-secret reveal takes focus itself when it appears.
    if (generatedSecret === null) {
      requestFocus(ADD_KEY);
    }
  }

  async function handleSave({
    name,
    config,
    secrets,
  }: { name: string } & EditDestinationSubmission): Promise<void> {
    await exclusive({
      action: 'save',
      name,
      work: async () => {
        await client.updateDestination({ name, config, secrets });
        // A superseded refresh never updates the latest list; re-read (a few times at most) so
        // the close gate below judges the newest list, not a stale one.
        await reloadUntilApplied({ reload });
      },
    });
    // Close only the dialog this save came from, and only while its destination still exists.
    // Focus return belongs to the dialog's returnFocusRef; a rotate reveal is not cleared.
    if (
      editingNameRef.current === name &&
      latestDestinations().some((destination) => destination.name === name)
    ) {
      setEditor(null);
    }
  }

  function handleChangeKind({
    name,
    kind,
  }: {
    name: string;
    kind: DestinationKind;
  }): Promise<ChangeKindOutcome> {
    return exclusive({
      action: 'kind',
      name,
      work: async (): Promise<ChangeKindOutcome> => {
        let destination: DestinationSummary;
        try {
          destination = await client.updateDestination({ name, kind });
        } catch (rejection) {
          if (rejection instanceof ApiError && rejection.status === 404) {
            // The row is gone: refresh once so the dialog's row-gone notice shows; the form stays silent.
            await reload();
            return { rowGone: true };
          }
          throw rejection;
        }
        // A superseded refresh never updates the latest list; re-read (a few times at most) so
        // the presence check below judges the newest list, not a stale one.
        await reloadUntilApplied({ reload });
        return latestDestinations().some((candidate) => candidate.name === name)
          ? { rowGone: false, destination }
          : { rowGone: true };
      },
    });
  }

  /**
   * Adds or removes one app on a destination's "Also usable by" list, then reloads the shared list
   * so the Heartbeats tab sees it. Confirmed only when the reloaded live row shows the change: a
   * reload that resolved true after a failed read keeps the old list, which is not a confirmation.
   */
  function handleChangeSharedApp({
    name,
    appId,
    mode,
  }: {
    name: string;
    appId: string;
    mode: SharedAppMode;
  }): Promise<SharedAppOutcome> {
    setStatus('');
    return exclusive({
      action: 'share',
      name,
      work: async (): Promise<SharedAppOutcome> => {
        if (mode === 'add') {
          await client.addDestinationSharedApp({ name, appId });
        } else {
          await client.removeDestinationSharedApp({ name, appId });
        }
        const { applied, row } = await reloadThenFindDestination({
          reload,
          latestDestinations,
          name,
        });
        return {
          confirmed:
            applied && row !== undefined && row.sharedApps.includes(appId) === (mode === 'add'),
        };
      },
    });
  }

  function handleRotate({
    name,
    overlapHours,
  }: {
    name: string;
    overlapHours: number;
  }): Promise<RotateSecretResult> {
    return exclusive({
      action: 'rotate',
      name,
      work: async () => {
        const result = await client.rotateSecret({ name, overlapHours });
        // Reload through the tracked refresh so the newest response wins: a
        // stale in-flight list response can no longer revert the rotation.
        await reload();
        // Queued, not shown: the form's `onRotated` decides whether the dialog closes first.
        queueReveal({
          name,
          reveal: {
            secret: result.signingSecret,
            previousExpiresAt: result.destination.config.previous_secret_expires_at ?? null,
            source: 'rotate',
          },
        });
        return result;
      },
    });
  }

  /**
   * Opens the editor for `name` (or closes it with null) and resets every per-dialog flag. On a
   * close it decides, from the state at that moment, whether the dialog may restore focus: not
   * when a rotate reveal is live (or queued) for the destination, which takes focus itself.
   */
  function setEditor(name: string | null) {
    if (name === null) {
      const closing = editingNameRef.current;
      const liveReveal =
        closing !== null &&
        (revealsRef.current[closing] !== undefined || pendingRevealRef.current?.name === closing);
      setSkipReturnFocus(rotatedInDialogRef.current && liveReveal);
    } else {
      setSkipReturnFocus(false);
    }
    editingNameRef.current = name;
    rotatedInDialogRef.current = false;
    setEditingName(name);
    setFormDirty(false);
    setConfirmStep(null);
    if (name === null) {
      setEditSnapshot(null);
    }
  }

  function openEditor(name: string) {
    const destination = destinations.find((candidate) => candidate.name === name);
    if (destination === undefined || hasUnreadableSecrets(destination.secrets)) {
      return;
    }
    // One editor at a time across add, edit and fill.
    setStatus('');
    setAdding(false);
    closeFill();
    editReturnRef.current = getControl(`edit:${name}`);
    setEditor(name);
    setEditSnapshot(destination);
  }

  /** Clears every per-dialog fill flag; the close of the fill dialog. */
  function closeFill() {
    fillOpenerKeyRef.current = null;
    setFillingName(null);
    setFillSnapshot(null);
    setFillRowGone(false);
    setFillDirty(false);
  }

  function openFill({ name, openerKey }: { name: string; openerKey: string }) {
    const destination = destinations.find((candidate) => candidate.name === name);
    if (destination === undefined || !canSetUrlOf(destination)) {
      return;
    }
    // One dialog at a time: opening the fill dialog closes Add and Edit.
    setAdding(false);
    if (editingNameRef.current !== null) {
      setEditor(null);
    }
    fillOpenerKeyRef.current = openerKey;
    fillReturnRef.current = getControl(openerKey);
    setStatus('');
    setFillOutcome(null);
    setFillRestoreFocus(true);
    setFillRowGone(false);
    setFillDirty(false);
    setFillSnapshot(destination);
    setFillingName(name);
  }

  /**
   * Awaits one list read to learn whether the saved row is visible, then reloads the shared list
   * so the table converges. `reload()` resolves true even when its read failed, so the outcome
   * comes from this separate read.
   */
  async function refreshAfterFill({
    name,
  }: {
    name: string;
  }): Promise<{ refreshed: boolean; rowPresent: boolean }> {
    let refreshed = true;
    let rowPresent = false;
    try {
      const list = await client.listDestinations();
      rowPresent = list.some((destination) => destination.name === name);
    } catch {
      refreshed = false;
    }
    try {
      await reloadUntilApplied({ reload });
    } catch {
      refreshed = false;
    }
    return { refreshed, rowPresent };
  }

  async function handleFillSaved({
    name,
    outcome,
  }: {
    name: string;
    outcome: FillSavedOutcome;
  }): Promise<void> {
    const { saved, secret } = outcome;
    const { refreshed, rowPresent } = await refreshAfterFill({ name });
    // Active or disabled comes from the PATCH response, never from the reloaded list.
    const disabled = saved.state === 'disabled';
    if (secret !== null) {
      queueReveal({
        name,
        reveal: { secret, previousExpiresAt: null, source: 'fill', disabled },
      });
    }
    const opener = fillOpenerKeyRef.current ?? '';
    let next: FillOutcome | null = null;
    if (!refreshed || !rowPresent) {
      const fromWaiting =
        opener.startsWith(WAITING_URL_PREFIX) && getControl(WAITING_HEADING_KEY) !== null;
      next = {
        message: strings.fillStatusRefreshFailed({ name }),
        // A queued secret reveal takes focus itself when it mounts; do not fight it.
        focusKey: secret !== null ? null : fromWaiting ? WAITING_HEADING_KEY : HEADING_KEY,
      };
    } else if (secret === null) {
      next = {
        message: disabled
          ? strings.fillStatusDisabled({ name })
          : strings.fillStatusActive({ name }),
        focusKey: `first:${name}`,
      };
    }
    setFillRestoreFocus(false);
    closeFill();
    setFillOutcome(next);
  }

  function handleRotated({ name, dirty }: { name: string; dirty: boolean }) {
    if (editingNameRef.current !== name) {
      flushPendingReveal();
      return;
    }
    rotatedInDialogRef.current = true;
    if (dirty) {
      // Typed edits stay under the guard; the secret shows inside the dialog meanwhile.
      flushPendingReveal();
    } else {
      // The post-close effect moves the queued reveal into the row.
      setEditor(null);
    }
  }

  function handleRequestConfirm(step: ConfirmStep) {
    setConfirmStep({
      ...step,
      onConfirm: () => {
        setConfirmStep(null);
        step.onConfirm();
      },
      onCancel: () => {
        setConfirmStep(null);
        step.onCancel();
      },
    });
  }

  function dismissReveal(name: string) {
    updateReveals((current) => withoutKey({ record: current, key: name }));
    if (editingNameRef.current === name) {
      // The in-dialog reveal is gone; registry targets sit under the inert `#root`.
      firstEditFieldRef.current?.focus();
      return;
    }
    requestFocus(getControl(`edit:${name}`) === null ? `first:${name}` : `edit:${name}`);
  }

  // The edited destination: live while it exists, else the snapshot taken at open (row is gone).
  const liveEditing = destinations.find((candidate) => candidate.name === editingName);
  const editingDestination = editingName === null ? null : (liveEditing ?? editSnapshot);
  // Only a successful list can say the row is gone: a failed reload empties `destinations` too.
  const rowGone =
    !loading &&
    error === null &&
    editingName !== null &&
    liveEditing === undefined &&
    editSnapshot !== null;
  const liveFilling = destinations.find((candidate) => candidate.name === fillingName);
  const fillBusy = fillingName !== null && isBusy({ action: 'fill', name: fillingName });
  const fillGone =
    fillRowGone ||
    // Not while the save's own reload runs: the row is only briefly absent from the list then.
    (!fillBusy &&
      !loading &&
      error === null &&
      fillingName !== null &&
      liveFilling === undefined &&
      fillSnapshot !== null);
  const editingReveal = editingName === null ? undefined : reveals[editingName];
  const editBusy =
    editingName !== null &&
    (isBusy({ action: 'save', name: editingName }) ||
      isBusy({ action: 'rotate', name: editingName }) ||
      isBusy({ action: 'kind', name: editingName }) ||
      isBusy({ action: 'share', name: editingName }));

  return (
    <section className="destinations" aria-labelledby="destinations-heading">
      <div className="destinations__head">
        <h2
          id="destinations-heading"
          tabIndex={-1}
          ref={(element) => {
            headingRef.current = element;
            registerControl({ key: HEADING_KEY, element });
          }}
        >
          {strings.destinationsHeading}
        </h2>
        <button
          ref={(element) => registerControl({ key: ADD_KEY, element })}
          type="button"
          className="destinations__button"
          aria-expanded={adding}
          onClick={() => {
            if (adding) {
              setAdding(false);
              requestFocus(ADD_KEY);
            } else {
              closeFill();
              setStatus('');
              setAdding(true);
            }
          }}
        >
          {strings.addDestinationAction}
        </button>
      </div>
      <p id="destinations-fingerprint-hint" className="destinations__fingerprint-hint">
        {strings.destinationsFingerprintHint}
      </p>
      {adding && (
        <AddDestinationForm
          onAdd={handleAdd}
          onCancel={() => {
            setAdding(false);
            requestFocus(ADD_KEY);
          }}
        />
      )}
      <p role="status" aria-live="polite" className="destinations__status">
        {status}
      </p>
      {loading && <p className="destinations__status">{strings.destinationsLoading}</p>}
      {!loading && error !== null && (
        <p role="alert" className="destinations__status">
          {error}
        </p>
      )}
      {!loading && error === null && destinations.length === 0 && (
        <p className="destinations__status">{strings.destinationsEmpty}</p>
      )}
      {!loading && destinations.length > 0 && (
        <WaitingDestinations
          destinations={destinations}
          isBusy={isBusy}
          rowErrors={rowErrors}
          now={now}
          registerControl={registerControl}
          onFillUrl={openFill}
          onDelete={(name) => handleDelete({ name, origin: 'waiting' })}
        />
      )}
      {!loading && destinations.length > 0 && (
        <>
          <h2>{strings.allDestinationsHeading}</h2>
          <DestinationsTable
            destinations={destinations}
            editingName={editingName}
            isBusy={isBusy}
            rowErrors={rowErrors}
            testResults={testResults}
            reveals={reveals}
            now={now}
            registerControl={registerControl}
            onEdit={openEditor}
            onFillUrl={openFill}
            onSendTest={handleSendTest}
            onSetEnabled={handleSetEnabled}
            onDelete={(name) => handleDelete({ name, origin: 'table' })}
            onDismissReveal={dismissReveal}
            stale={error !== null}
          />
        </>
      )}
      <EditModal
        open={editingName !== null}
        title={
          editingDestination === null
            ? ''
            : strings.editDestinationNamed({ name: editingDestination.name })
        }
        onClose={() => setEditor(null)}
        dirty={formDirty}
        busy={editBusy}
        returnFocusRef={editReturnRef}
        fallbackFocusRef={headingRef}
        initialFocusRef={firstEditFieldRef}
        confirmStep={confirmStep}
        rowGone={rowGone}
        restoreFocus={!skipReturnFocus}
        ownerRow={
          editingName === null ? undefined : { attribute: ROW_ID_ATTRIBUTE, id: editingName }
        }
      >
        {({ requestClose }) =>
          editingDestination === null ? null : (
            <>
              {editingReveal !== undefined && (
                <RevealBox
                  name={editingDestination.name}
                  reveal={editingReveal}
                  onDismiss={() => dismissReveal(editingDestination.name)}
                />
              )}
              <EditDestinationForm
                key={editingDestination.name}
                destination={editingDestination}
                saving={isBusy({ action: 'save', name: editingDestination.name })}
                rotating={isBusy({ action: 'rotate', name: editingDestination.name })}
                changingKind={isBusy({ action: 'kind', name: editingDestination.name })}
                rowGone={rowGone}
                onChangeKind={handleChangeKind}
                onSave={(submission) =>
                  handleSave({ name: editingDestination.name, ...submission })
                }
                onRotate={(overlapHours) =>
                  handleRotate({ name: editingDestination.name, overlapHours })
                }
                onClose={requestClose}
                onRequestConfirm={handleRequestConfirm}
                onDirtyChange={setFormDirty}
                onRotated={({ dirty }) => handleRotated({ name: editingDestination.name, dirty })}
                firstFieldRef={firstEditFieldRef}
                liveDestination={liveEditing}
                knownApps={knownApps}
                sharing={isBusy({ action: 'share', name: editingDestination.name })}
                onChangeSharedApp={handleChangeSharedApp}
              />
            </>
          )
        }
      </EditModal>
      <EditModal
        open={fillingName !== null}
        title={
          fillSnapshot === null
            ? ''
            : fillSnapshot.pending
              ? strings.setUrlFor({ name: fillSnapshot.name })
              : strings.replaceUrlFor({ name: fillSnapshot.name })
        }
        onClose={closeFill}
        dirty={fillDirty && !fillGone}
        busy={fillBusy}
        returnFocusRef={fillReturnRef}
        fallbackFocusRef={headingRef}
        initialFocusRef={firstFillFieldRef}
        rowGone={fillGone}
        restoreFocus={fillRestoreFocus}
        ownerRow={
          fillingName === null ? undefined : { attribute: ROW_ID_ATTRIBUTE, id: fillingName }
        }
      >
        {({ requestClose }) =>
          fillSnapshot === null ? null : (
            <FillUrlForm
              key={fillSnapshot.name}
              destination={fillSnapshot}
              now={now}
              busy={fillBusy}
              gone={fillGone}
              run={(work) => exclusive({ action: 'fill', name: fillSnapshot.name, work })}
              fetchLatest={() => client.getDestination({ name: fillSnapshot.name })}
              save={(secrets) => client.updateDestination({ name: fillSnapshot.name, secrets })}
              fetchSuggestions={() => client.listUrlSuggestions({ name: fillSnapshot.name })}
              fetchHeartbeats={() => client.listHeartbeats()}
              fetchRoutes={() => client.listRoutes()}
              destinations={destinations}
              destinationsStale={error !== null}
              copyFrom={(source) => client.copyDestinationUrl({ name: fillSnapshot.name, source })}
              onStale={() => {
                reload().catch(() => undefined);
              }}
              onRowGone={() => {
                setFillRowGone(true);
                reload().catch(() => undefined);
              }}
              onAdopt={setFillSnapshot}
              onSaved={(outcome) => handleFillSaved({ name: fillSnapshot.name, outcome })}
              onClose={requestClose}
              onDirtyChange={setFillDirty}
              firstFieldRef={firstFillFieldRef}
            />
          )
        }
      </EditModal>
    </section>
  );
}
