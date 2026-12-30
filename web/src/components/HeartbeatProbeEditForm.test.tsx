import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../api/client';
import type {
  DeliveryApiClient,
  DestinationSummary,
  HeartbeatCheck,
  HeartbeatProbe,
  HeartbeatProbeResult,
} from '../api/deliveryClient';
import { strings } from '../strings';
import { TEST_KNOWN_APPS } from '../test-known-apps';
import { Heartbeats } from './Heartbeats';
import type { DestinationsLoadState } from './RoutesSection';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

type User = ReturnType<typeof userEvent.setup>;

const NOW_ISO = '2026-10-26T12:00:00Z';
const TICK = 30_000;
const LABEL = 'zqapp/site';

function destination(name: string): DestinationSummary {
  return {
    name,
    type: 'discord',
    enabled: true,
    disabledReason: null,
    config: {},
    secrets: {},
    ownerKind: 'operator',
    ownerAppId: null,
    createdAt: '2026-10-01T00:00:00Z',
    updatedAt: '2026-10-01T00:00:00Z',
  } as DestinationSummary;
}

const DESTINATIONS: DestinationsLoadState = {
  status: 'ready',
  destinations: [destination('ops_discord'), destination('ops_other')],
};

function result(overrides: Partial<HeartbeatProbeResult> = {}): HeartbeatProbeResult {
  return { at: '2026-10-26T11:59:00Z', status: 200, reason: null, ...overrides };
}

function pushCheck(): HeartbeatCheck {
  return {
    id: 7,
    appId: 'zqapp',
    name: 'site',
    periodSeconds: 3600,
    graceSeconds: 600,
    paused: false,
    state: 'up',
    lastPingAt: null,
    lastPingKind: null,
    downSince: null,
    deadlineAt: '2099-01-01T10:00:00Z',
    destinations: [{ name: 'ops_discord', type: 'discord', enabled: true }],
    ownerKind: 'operator',
    ownerAppId: null,
    downReason: null,
    probe: null,
    accessHostAllowlisted: false,
    createdAt: '2026-10-17T10:00:00Z',
    updatedAt: '2026-10-18T08:01:00Z',
  } as HeartbeatCheck;
}

function probeCheck({
  check = {},
  probe = {},
}: { check?: Partial<HeartbeatCheck>; probe?: Partial<HeartbeatProbe> } = {}): HeartbeatCheck {
  return {
    ...pushCheck(),
    periodSeconds: 300,
    graceSeconds: 600,
    probe: {
      url: 'https://host.example/health',
      expectedStatuses: [200, 204],
      bodyMatch: null,
      timeoutSeconds: 5,
      intervalSeconds: 300,
      consecutiveFailures: 0,
      failureThreshold: 3,
      hasAccessToken: false,
      external: false,
      lastResult: result(),
      ...probe,
    },
    ...check,
  };
}

function buildClient(overrides: Partial<DeliveryApiClient> = {}): DeliveryApiClient {
  return {
    getReadiness: vi.fn(),
    listDestinations: vi.fn().mockResolvedValue([]),
    getDestination: vi.fn(),
    createDestination: vi.fn(),
    updateDestination: vi.fn(),
    deleteDestination: vi.fn(),
    addDestinationSharedApp: vi.fn(),
    removeDestinationSharedApp: vi.fn(),
    rotateSecret: vi.fn(),
    listUrlSuggestions: vi.fn().mockResolvedValue([]),
    copyDestinationUrl: vi.fn(),
    sendTest: vi.fn(),
    listRoutes: vi.fn().mockResolvedValue([]),
    createRoute: vi.fn(),
    updateRoute: vi.fn(),
    deleteRoute: vi.fn(),
    listDeliveries: vi.fn().mockResolvedValue({ deliveries: [], parkedTtlDays: null }),
    listAttempts: vi.fn().mockResolvedValue([]),
    replayDelivery: vi.fn(),
    listScheduledMessages: vi.fn().mockResolvedValue({ items: [], total: 0 }),
    cancelScheduledMessage: vi.fn(),
    listHeartbeats: vi.fn().mockResolvedValue([probeCheck()]),
    createHeartbeat: vi.fn(),
    updateHeartbeat: vi.fn().mockResolvedValue(probeCheck()),
    deleteHeartbeat: vi.fn(),
    pauseHeartbeat: vi.fn(),
    resumeHeartbeat: vi.fn(),
    listAccessHosts: vi.fn().mockResolvedValue([]),
    registerAccessHost: vi.fn().mockResolvedValue({ host: 'example.com', externalCheckCount: 0 }),
    removeAccessHost: vi.fn(),
    listIdentityRequests: vi.fn().mockResolvedValue([]),
    approveIdentityRequest: vi.fn(),
    rejectIdentityRequest: vi.fn(),
    listIdentityBindings: vi.fn().mockResolvedValue([]),
    listRegistrars: vi.fn().mockResolvedValue([]),
    revokeIdentityKey: vi.fn(),
    unbindApp: vi.fn(),
    approveRegistrarRequest: vi.fn(),
    deleteRegistrar: vi.fn(),
    acknowledgeBinding: vi.fn(),
    acknowledgeAllBindings: vi.fn(),
    listPersonalDestinations: vi.fn().mockResolvedValue({ personalDestinations: [], total: 0 }),
    setPersonalDestinationEnabled: vi.fn(),
    deletePersonalDestination: vi.fn(),
    getHeldMessages: vi
      .fn()
      .mockResolvedValue({ apps: [], unassignedChecks: [], unassignedTotal: 0 }),
    getRemindersSummary: vi.fn().mockRejectedValue(new Error('unused')),
    updateRemindersSettings: vi.fn().mockRejectedValue(new Error('unused')),
    listReminderGroups: vi.fn().mockResolvedValue({ rows: [], nextCursor: null }),
    listReminderItems: vi.fn().mockResolvedValue({ rows: [], nextCursor: null }),
    listReminderPreferences: vi.fn().mockResolvedValue({ rows: [], nextCursor: null }),
    listReminderFires: vi.fn().mockResolvedValue({ rows: [], nextCursor: null }),
    getWatchdogStatus: vi.fn().mockResolvedValue({
      reportedAt: null,
      runAt: null,
      stale: true,
      staleAfterSeconds: 900,
      targets: [],
    }),
    listHeldFailures: vi.fn().mockResolvedValue({ items: [], total: 0 }),
    ...overrides,
  };
}

async function openEditor({
  check = probeCheck(),
  client = {},
}: { check?: HeartbeatCheck; client?: Partial<DeliveryApiClient> } = {}): Promise<{
  user: User;
  form: HTMLElement;
  api: DeliveryApiClient;
}> {
  const api = buildClient({ listHeartbeats: vi.fn().mockResolvedValue([check]), ...client });
  const user = userEvent.setup();
  render(
    <Heartbeats
      reloadDestinations={async () => true}
      latestDestinations={() => []}
      client={api}
      knownApps={TEST_KNOWN_APPS}
      destinationsState={DESTINATIONS}
    />,
  );
  await user.click(await screen.findByRole('button', { name: `Edit ${LABEL}` }));
  return { user, form: screen.getByRole('dialog', { name: `Edit ${LABEL}` }), api };
}

function field(form: HTMLElement, label: string): HTMLInputElement {
  return within(form).getByLabelText(label) as HTMLInputElement;
}

function control(form: HTMLElement, name: string): HTMLElement {
  return within(form).getByRole('button', { name });
}

async function replaceText({
  user,
  input,
  text,
}: {
  user: User;
  input: HTMLInputElement;
  text: string;
}) {
  await user.clear(input);
  if (text !== '') {
    await user.type(input, text);
  }
}

function save(user: User, form: HTMLElement) {
  return user.click(control(form, strings.saveHeartbeat));
}

function lastUpdate(api: DeliveryApiClient): unknown {
  const mock = vi.mocked(api.updateHeartbeat);
  return mock.mock.calls[mock.mock.calls.length - 1][0];
}

function credentialGroup(form: HTMLElement): HTMLElement {
  // Named by its status line when credentials are stored, by the caption otherwise: locate by class.
  const group = form.querySelector<HTMLElement>('.heartbeat-form__creds');
  if (group === null) throw new Error('credentials group not found');
  return group;
}

function credentialStatus(form: HTMLElement): HTMLElement {
  return within(credentialGroup(form)).getByRole('status');
}

describe('probe edit form: layout', () => {
  it('shows the type as text, saved values, no radio and no period or grace', async () => {
    const { form } = await openEditor({
      check: probeCheck({ probe: { bodyMatch: 'ok', timeoutSeconds: 4 } }),
    });
    expect(form).toHaveTextContent('Type: Website probe.');
    expect(within(form).queryByRole('radio')).toBeNull();
    expect(within(form).queryByLabelText(strings.heartbeatPeriodLabel)).toBeNull();
    expect(within(form).queryByLabelText(strings.heartbeatGraceLabel)).toBeNull();
    expect(field(form, strings.heartbeatProbeUrlLabel).value).toBe('https://host.example/health');
    expect(field(form, strings.heartbeatProbeStatusesLabel).value).toBe('200, 204');
    expect(field(form, strings.heartbeatProbeBodyMatchLabel).value).toBe('ok');
    expect(field(form, strings.heartbeatProbeIntervalLabel).value).toBe('5');
    expect(field(form, strings.heartbeatProbeTimeoutLabel).value).toBe('4');
  });

  it('focuses the Display label on both a probe edit and a push edit', async () => {
    const probe = await openEditor();
    expect(field(probe.form, strings.heartbeatLabelLabel)).toHaveFocus();
    cleanup();
    const push = await openEditor({ check: pushCheck() });
    expect(field(push.form, strings.heartbeatLabelLabel)).toHaveFocus();
  });

  it('shows the restart note on a probe edit only once a restarting field changed', async () => {
    const probe = await openEditor();
    expect(probe.form).not.toHaveTextContent(strings.heartbeatProbeEditRestartNote);
    await replaceText({
      user: probe.user,
      input: field(probe.form, strings.heartbeatProbeTimeoutLabel),
      text: '4',
    });
    expect(probe.form).toHaveTextContent(strings.heartbeatProbeEditRestartNote);
    cleanup();
    const push = await openEditor({ check: pushCheck() });
    expect(push.form).not.toHaveTextContent(strings.heartbeatProbeEditRestartNote);
    expect(push.form).not.toHaveTextContent('Type: Website probe.');
  });

  it.each([
    [3, 'Down after 3 failed probes in a row.', true],
    [null, 'Down after', false],
  ])('interval hint for failureThreshold %s', async (threshold, text, present) => {
    const { form } = await openEditor({
      check: probeCheck({ probe: { failureThreshold: threshold } }),
    });
    if (present) {
      expect(form).toHaveTextContent(text);
    } else {
      expect(form).not.toHaveTextContent(text);
    }
  });
});

describe('probe edit form: diff', () => {
  it('sends only the changed interval', async () => {
    const { user, form, api } = await openEditor();
    await replaceText({
      user,
      input: field(form, strings.heartbeatProbeIntervalLabel),
      text: '10',
    });
    await save(user, form);
    await waitFor(() => expect(api.updateHeartbeat).toHaveBeenCalledTimes(1));
    expect(lastUpdate(api)).toEqual({ id: 7, probe: { intervalSeconds: 600 } });
  });

  it('closes without a request when nothing changed, reordered statuses included', async () => {
    const { user, form, api } = await openEditor();
    await replaceText({
      user,
      input: field(form, strings.heartbeatProbeStatusesLabel),
      text: '204, 200',
    });
    await save(user, form);
    expect(api.updateHeartbeat).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog', { name: `Edit ${LABEL}` })).toBeNull();
  });

  it('reverting URL, statuses and interval to the baseline leaves the dialog clean', async () => {
    const { user, form } = await openEditor();
    const url = field(form, strings.heartbeatProbeUrlLabel);
    const baselineUrl = url.value;
    const statuses = field(form, strings.heartbeatProbeStatusesLabel);
    const baselineStatuses = statuses.value;
    await replaceText({ user, input: url, text: 'https://changed.example.com/x' });
    await replaceText({ user, input: statuses, text: '500' });
    await replaceText({ user, input: url, text: baselineUrl });
    await replaceText({ user, input: statuses, text: baselineStatuses });

    await user.keyboard('{Escape}');

    expect(screen.queryByText(strings.discardChangesMessage)).toBeNull();
    expect(screen.queryByRole('dialog', { name: `Edit ${LABEL}` })).toBeNull();
  });

  it('a dirty probe URL shows the discard guard on Escape', async () => {
    const { user, form } = await openEditor();
    await replaceText({
      user,
      input: field(form, strings.heartbeatProbeUrlLabel),
      text: 'https://changed.example.com/x',
    });

    await user.keyboard('{Escape}');

    expect(screen.getByText(strings.discardChangesMessage)).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: `Edit ${LABEL}` })).toBeInTheDocument();
  });

  it('Clear then Undo on stored credentials is clean again', async () => {
    const { user, form } = await openEditor({
      check: probeCheck({ probe: { hasAccessToken: true } }),
    });
    await user.click(control(form, strings.heartbeatCredentialsClear));
    await user.click(control(form, strings.heartbeatCredentialsUndo));

    await user.keyboard('{Escape}');

    expect(screen.queryByText(strings.discardChangesMessage)).toBeNull();
    expect(screen.queryByRole('dialog', { name: `Edit ${LABEL}` })).toBeNull();
  });

  it('sends a changed URL and statuses and a cleared body match as null', async () => {
    const { user, form, api } = await openEditor({
      check: probeCheck({ probe: { bodyMatch: 'ok' } }),
    });
    await replaceText({
      user,
      input: field(form, strings.heartbeatProbeUrlLabel),
      text: 'https://other.example/x',
    });
    await replaceText({
      user,
      input: field(form, strings.heartbeatProbeStatusesLabel),
      text: '200',
    });
    await replaceText({ user, input: field(form, strings.heartbeatProbeBodyMatchLabel), text: '' });
    await save(user, form);
    await waitFor(() => expect(api.updateHeartbeat).toHaveBeenCalledTimes(1));
    expect(lastUpdate(api)).toEqual({
      id: 7,
      probe: { url: 'https://other.example/x', expectedStatuses: [200], bodyMatch: null },
    });
  });

  it('sends the full destination set when a destination is added', async () => {
    const { user, form, api } = await openEditor();
    await user.click(within(form).getByRole('checkbox', { name: /ops_other/ }));
    await save(user, form);
    await waitFor(() => expect(api.updateHeartbeat).toHaveBeenCalledTimes(1));
    expect(lastUpdate(api)).toEqual({ id: 7, destinations: ['ops_discord', 'ops_other'] });
  });

  it('an unchanged empty body match sends nothing', async () => {
    const { user, form, api } = await openEditor();
    await replaceText({
      user,
      input: field(form, strings.heartbeatProbeTimeoutLabel),
      text: '4',
    });
    await save(user, form);
    await waitFor(() => expect(api.updateHeartbeat).toHaveBeenCalledTimes(1));
    expect(lastUpdate(api)).toEqual({ id: 7, probe: { timeoutSeconds: 4 } });
  });

  it('errors on a changed out-of-range interval and timeout and sends nothing', async () => {
    const { user, form, api } = await openEditor();
    await user.selectOptions(
      within(form).getByLabelText(strings.heartbeatProbeIntervalUnitLabel),
      strings.heartbeatUnitSeconds,
    );
    await replaceText({
      user,
      input: field(form, strings.heartbeatProbeIntervalLabel),
      text: '30',
    });
    await replaceText({
      user,
      input: field(form, strings.heartbeatProbeTimeoutLabel),
      text: '99',
    });
    await save(user, form);
    expect(api.updateHeartbeat).not.toHaveBeenCalled();
    expect(form).toHaveTextContent(strings.invalidProbeInterval);
    expect(form).toHaveTextContent(strings.invalidProbeTimeout);
    expect(field(form, strings.heartbeatProbeIntervalLabel)).toHaveFocus();
  });

  it('validates only changed probe fields: a stored whitespace body match never blocks', async () => {
    const check = probeCheck({ probe: { bodyMatch: '   ' } });
    const first = await openEditor({ check });
    await replaceText({
      user: first.user,
      input: field(first.form, strings.heartbeatProbeIntervalLabel),
      text: '10',
    });
    await save(first.user, first.form);
    await waitFor(() => expect(first.api.updateHeartbeat).toHaveBeenCalledTimes(1));
    expect(lastUpdate(first.api)).toEqual({ id: 7, probe: { intervalSeconds: 600 } });
    cleanup();

    const second = await openEditor({ check });
    await replaceText({
      user: second.user,
      input: field(second.form, strings.heartbeatProbeBodyMatchLabel),
      text: '  ',
    });
    await save(second.user, second.form);
    expect(second.api.updateHeartbeat).not.toHaveBeenCalled();
    expect(second.form).toHaveTextContent(strings.invalidProbeBodyMatch);
  });

  it('prepends https:// on blur and sends the prefixed URL', async () => {
    const { user, form, api } = await openEditor();
    const url = field(form, strings.heartbeatProbeUrlLabel);
    await replaceText({ user, input: url, text: 'other.example/x' });
    await user.tab();
    expect(url.value).toBe('https://other.example/x');
    await save(user, form);
    await waitFor(() => expect(api.updateHeartbeat).toHaveBeenCalledTimes(1));
    expect(lastUpdate(api)).toEqual({ id: 7, probe: { url: 'https://other.example/x' } });
  });

  it('keeps an explicit http:// on blur and flags it at submit', async () => {
    const { user, form, api } = await openEditor();
    const url = field(form, strings.heartbeatProbeUrlLabel);
    await replaceText({ user, input: url, text: 'http://x' });
    await user.tab();
    expect(url.value).toBe('http://x');
    await save(user, form);
    expect(api.updateHeartbeat).not.toHaveBeenCalled();
    expect(form).toHaveTextContent(strings.invalidProbeUrlScheme);
  });

  it('leaves an untouched saved URL byte-for-byte on blur and never blocks an unrelated save', async () => {
    const check = probeCheck({ probe: { url: 'HTTP://legacy.example/health' } });
    const { user, form, api } = await openEditor({ check });
    const url = field(form, strings.heartbeatProbeUrlLabel);
    await user.tab();
    expect(url.value).toBe('HTTP://legacy.example/health');
    await replaceText({ user, input: field(form, strings.heartbeatProbeTimeoutLabel), text: '4' });
    await save(user, form);
    await waitFor(() => expect(api.updateHeartbeat).toHaveBeenCalledTimes(1));
    expect(lastUpdate(api)).toEqual({ id: 7, probe: { timeoutSeconds: 4 } });
  });

  it('adds nothing on a blank blur', async () => {
    const { user, form } = await openEditor();
    const url = field(form, strings.heartbeatProbeUrlLabel);
    await user.clear(url);
    await user.tab();
    expect(url.value).toBe('');
  });

  it('Enter in the URL field normalises at submit without a blur', async () => {
    const { user, form, api } = await openEditor();
    const url = field(form, strings.heartbeatProbeUrlLabel);
    await replaceText({ user, input: url, text: 'other.example{Enter}' });
    await waitFor(() => expect(api.updateHeartbeat).toHaveBeenCalledTimes(1));
    expect(form).not.toHaveTextContent(strings.invalidProbeUrlScheme);
    expect(lastUpdate(api)).toEqual({ id: 7, probe: { url: 'https://other.example' } });
    expect(url.value).toBe('https://other.example');
  });

  it('an unchanged URL the client rules reject never blocks an unrelated change', async () => {
    const check = probeCheck({ probe: { url: 'http://legacy.example/health' } });
    const { user, form, api } = await openEditor({ check });
    await replaceText({
      user,
      input: field(form, strings.heartbeatProbeTimeoutLabel),
      text: '4',
    });
    await save(user, form);
    await waitFor(() => expect(api.updateHeartbeat).toHaveBeenCalledTimes(1));
    expect(lastUpdate(api)).toEqual({ id: 7, probe: { timeoutSeconds: 4 } });
  });

  it('errors on a changed URL that fails the scheme rule and sends nothing', async () => {
    const { user, form, api } = await openEditor();
    await replaceText({
      user,
      input: field(form, strings.heartbeatProbeUrlLabel),
      text: 'http://x',
    });
    await save(user, form);
    expect(api.updateHeartbeat).not.toHaveBeenCalled();
    expect(form).toHaveTextContent(strings.invalidProbeUrlScheme);
    expect(field(form, strings.heartbeatProbeUrlLabel)).toHaveFocus();
  });

  it('an unchanged invalid stored statuses never block; a changed invalid one errors', async () => {
    const check = probeCheck({ probe: { expectedStatuses: [99] } });
    const first = await openEditor({ check });
    await replaceText({
      user: first.user,
      input: field(first.form, strings.heartbeatProbeTimeoutLabel),
      text: '4',
    });
    await save(first.user, first.form);
    await waitFor(() => expect(first.api.updateHeartbeat).toHaveBeenCalledTimes(1));
    expect(lastUpdate(first.api)).toEqual({ id: 7, probe: { timeoutSeconds: 4 } });
    cleanup();

    const second = await openEditor();
    await replaceText({
      user: second.user,
      input: field(second.form, strings.heartbeatProbeStatusesLabel),
      text: '99',
    });
    await save(second.user, second.form);
    expect(second.api.updateHeartbeat).not.toHaveBeenCalled();
    expect(second.form).toHaveTextContent(strings.invalidProbeStatuses);
    expect(field(second.form, strings.heartbeatProbeStatusesLabel)).toHaveFocus();
  });

  it('never sends period or grace on a probe edit, and a push edit never sends probe', async () => {
    const probe = await openEditor();
    await replaceText({
      user: probe.user,
      input: field(probe.form, strings.heartbeatProbeTimeoutLabel),
      text: '3',
    });
    await save(probe.user, probe.form);
    await waitFor(() => expect(probe.api.updateHeartbeat).toHaveBeenCalledTimes(1));
    const sent = lastUpdate(probe.api) as Record<string, unknown>;
    expect(sent.periodSeconds).toBeUndefined();
    expect(sent.graceSeconds).toBeUndefined();
    cleanup();

    const push = await openEditor({ check: pushCheck() });
    await replaceText({
      user: push.user,
      input: field(push.form, strings.heartbeatPeriodLabel),
      text: '2',
    });
    await save(push.user, push.form);
    await waitFor(() => expect(push.api.updateHeartbeat).toHaveBeenCalledTimes(1));
    expect((lastUpdate(push.api) as Record<string, unknown>).probe).toBeUndefined();
  });

  it('shows a server 400 in the alert and keeps the form and values', async () => {
    const updateHeartbeat = vi
      .fn()
      .mockRejectedValue(new ApiError({ status: 400, message: 'invalid probe.url' }));
    const { user, form } = await openEditor({
      check: probeCheck({ probe: { hasAccessToken: true } }),
      client: { updateHeartbeat },
    });
    await user.click(control(form, strings.heartbeatCredentialsReplace));
    await user.type(field(form, strings.heartbeatCredentialsClientIdLabel), 'zq-id');
    await user.type(field(form, strings.heartbeatCredentialsClientSecretLabel), 'zq-secret');
    await save(user, form);
    expect(await within(form).findByRole('alert')).toHaveTextContent('invalid probe.url');
    expect(within(form).getByRole('alert').textContent).not.toContain('zq-secret');
    expect(field(form, strings.heartbeatCredentialsClientIdLabel).value).toBe('zq-id');
    expect(credentialStatus(form)).toHaveTextContent(strings.heartbeatCredentialsReplacing);
  });
});

describe('probe edit form: stored credentials', () => {
  const stored = () => probeCheck({ probe: { hasAccessToken: true } });

  it('sends no access token while untouched', async () => {
    const { user, form, api } = await openEditor({ check: stored() });
    expect(credentialStatus(form)).toHaveTextContent(strings.heartbeatCredentialsStored);
    await replaceText({
      user,
      input: field(form, strings.heartbeatProbeTimeoutLabel),
      text: '4',
    });
    await save(user, form);
    await waitFor(() => expect(api.updateHeartbeat).toHaveBeenCalledTimes(1));
    expect(lastUpdate(api)).toEqual({ id: 7, probe: { timeoutSeconds: 4 } });
  });

  it('Clear sends access_token null, with focus on Undo and an Undo back to untouched', async () => {
    const { user, form, api } = await openEditor({ check: stored() });
    await user.click(control(form, strings.heartbeatCredentialsClear));
    expect(control(form, strings.heartbeatCredentialsUndo)).toHaveFocus();
    expect(credentialStatus(form)).toHaveTextContent(strings.heartbeatCredentialsClearing);
    await user.click(control(form, strings.heartbeatCredentialsUndo));
    expect(control(form, strings.heartbeatCredentialsClear)).toHaveFocus();
    await save(user, form);
    expect(api.updateHeartbeat).not.toHaveBeenCalled();
  });

  it('Clear then Save sends a null access token', async () => {
    const { user, form, api } = await openEditor({ check: stored() });
    await user.click(control(form, strings.heartbeatCredentialsClear));
    await save(user, form);
    await waitFor(() => expect(api.updateHeartbeat).toHaveBeenCalledTimes(1));
    expect(lastUpdate(api)).toEqual({ id: 7, accessToken: null });
  });

  it('Replace sends the pair, moves focus, and never echoes the typed values', async () => {
    const { user, form, api } = await openEditor({ check: stored() });
    await user.click(control(form, strings.heartbeatCredentialsReplace));
    const clientId = field(form, strings.heartbeatCredentialsClientIdLabel);
    expect(clientId).toHaveFocus();
    expect(field(form, strings.heartbeatCredentialsClientSecretLabel)).toHaveAttribute(
      'type',
      'password',
    );
    await user.type(clientId, 'zq-id');
    await user.type(field(form, strings.heartbeatCredentialsClientSecretLabel), 'zq-secret');
    expect(credentialStatus(form).textContent).toBe(strings.heartbeatCredentialsReplacing);
    await save(user, form);
    await waitFor(() => expect(api.updateHeartbeat).toHaveBeenCalledTimes(1));
    expect(lastUpdate(api)).toEqual({
      id: 7,
      accessToken: { clientId: 'zq-id', clientSecret: 'zq-secret' },
    });
  });

  it('Cancel replace discards typed values, returns focus to Replace and sends nothing', async () => {
    const { user, form, api } = await openEditor({ check: stored() });
    await user.click(control(form, strings.heartbeatCredentialsReplace));
    await user.type(field(form, strings.heartbeatCredentialsClientIdLabel), 'zq-id');
    await user.click(control(form, strings.heartbeatCredentialsCancelReplace));
    expect(control(form, strings.heartbeatCredentialsReplace)).toHaveFocus();
    await user.click(control(form, strings.heartbeatCredentialsReplace));
    expect(field(form, strings.heartbeatCredentialsClientIdLabel).value).toBe('');
    await user.click(control(form, strings.heartbeatCredentialsCancelReplace));
    await save(user, form);
    expect(api.updateHeartbeat).not.toHaveBeenCalled();
  });

  it('a blank pair while replacing errors on both halves and stays in replacing', async () => {
    const { user, form, api } = await openEditor({ check: stored() });
    await user.click(control(form, strings.heartbeatCredentialsReplace));
    await save(user, form);
    expect(api.updateHeartbeat).not.toHaveBeenCalled();
    expect(within(form).getAllByText(strings.invalidProbeCredentialPair)).toHaveLength(2);
    expect(field(form, strings.heartbeatCredentialsClientIdLabel)).toHaveFocus();
    expect(credentialStatus(form)).toHaveTextContent(strings.heartbeatCredentialsReplacing);

    await user.click(control(form, strings.heartbeatCredentialsCancelReplace));
    expect(within(form).queryByText(strings.invalidProbeCredentialPair)).toBeNull();
    expect(form.querySelector('[aria-invalid="true"]')).toBeNull();
    await save(user, form);
    expect(api.updateHeartbeat).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole('dialog', { name: `Edit ${LABEL}` })).toBeNull());
  });

  it('a half pair errors on the empty half', async () => {
    const { user, form, api } = await openEditor({ check: stored() });
    await user.click(control(form, strings.heartbeatCredentialsReplace));
    await user.type(field(form, strings.heartbeatCredentialsClientIdLabel), 'zq-id');
    await save(user, form);
    expect(api.updateHeartbeat).not.toHaveBeenCalled();
    expect(within(form).getAllByText(strings.invalidProbeCredentialPair)).toHaveLength(1);
    expect(field(form, strings.heartbeatCredentialsClientSecretLabel)).toHaveFocus();
  });

  it('focuses an earlier invalid field before a blank pair', async () => {
    const { user, form } = await openEditor({ check: stored() });
    await user.click(control(form, strings.heartbeatCredentialsReplace));
    await replaceText({
      user,
      input: field(form, strings.heartbeatProbeTimeoutLabel),
      text: '99',
    });
    await save(user, form);
    expect(field(form, strings.heartbeatProbeTimeoutLabel)).toHaveFocus();
  });

  it('focuses the client id before the destinations when both are invalid', async () => {
    const { user, form } = await openEditor({ check: stored() });
    await user.click(control(form, strings.heartbeatCredentialsReplace));
    await user.click(within(form).getByRole('checkbox', { name: /^ops_discord/ }));
    await save(user, form);
    expect(field(form, strings.heartbeatCredentialsClientIdLabel)).toHaveFocus();
  });

  it('shows the optional pair with no Replace or Clear when nothing is stored', async () => {
    const { user, form, api } = await openEditor();
    expect(within(form).queryByRole('button', { name: strings.heartbeatCredentialsReplace })).toBe(
      null,
    );
    expect(within(form).queryByRole('button', { name: strings.heartbeatCredentialsClear })).toBe(
      null,
    );
    expect(within(credentialGroup(form)).queryByRole('status')).toBeNull();
    expect(form).not.toHaveTextContent('Cleared if you switch to Push.');
    await user.type(field(form, strings.heartbeatCredentialsClientIdLabel), 'zq-id');
    await user.type(field(form, strings.heartbeatCredentialsClientSecretLabel), 'zq-secret');
    await save(user, form);
    await waitFor(() => expect(api.updateHeartbeat).toHaveBeenCalledTimes(1));
    expect(lastUpdate(api)).toEqual({
      id: 7,
      accessToken: { clientId: 'zq-id', clientSecret: 'zq-secret' },
    });
  });

  it('blank optional pair with nothing stored sends nothing', async () => {
    const { user, form, api } = await openEditor();
    await save(user, form);
    expect(api.updateHeartbeat).not.toHaveBeenCalled();
  });

  it('makes the controls inert while a save is in flight', async () => {
    const updateHeartbeat = vi.fn().mockReturnValue(new Promise(() => undefined));
    const { user, form } = await openEditor({ check: stored(), client: { updateHeartbeat } });
    await replaceText({
      user,
      input: field(form, strings.heartbeatProbeTimeoutLabel),
      text: '4',
    });
    await save(user, form);
    await waitFor(() => expect(updateHeartbeat).toHaveBeenCalledTimes(1));
    const replace = control(form, strings.heartbeatCredentialsReplace);
    const clear = control(form, strings.heartbeatCredentialsClear);
    expect(replace).toHaveAttribute('aria-disabled', 'true');
    expect(clear).toHaveAttribute('aria-disabled', 'true');
    await user.click(replace);
    await user.click(clear);
    expect(credentialStatus(form)).toHaveTextContent(strings.heartbeatCredentialsStored);
  });

  it('adds exactly one status region only with stored credentials', async () => {
    const withStored = await openEditor({ check: stored() });
    const withStoredCount = screen.getAllByRole('status').length;
    expect(within(credentialGroup(withStored.form)).getAllByRole('status')).toHaveLength(1);
    expect(screen.getAllByRole('status')).toContain(credentialStatus(withStored.form));
    cleanup();
    const nothingStored = await openEditor();
    expect(within(credentialGroup(nothingStored.form)).queryByRole('status')).toBeNull();
    expect(screen.getAllByRole('status')).toHaveLength(withStoredCount - 1);
  });
});

describe('probe edit form: credentials hint', () => {
  const HINT_REJECTED = strings.heartbeatCredentialsHintTokenRejected;
  const HINT_MISSING = strings.heartbeatCredentialsHintTokenMissing;
  const HINT_CONFIG_STORED = strings.heartbeatCredentialsHintConfigStored;
  const HINT_CONFIG_MISSING = strings.heartbeatCredentialsHintConfigMissing;
  const ALL = [HINT_REJECTED, HINT_MISSING, HINT_CONFIG_STORED, HINT_CONFIG_MISSING];

  async function hintsShown({
    hasAccessToken,
    lastResult,
    downReason = null,
  }: {
    hasAccessToken: boolean;
    lastResult: HeartbeatProbeResult | null;
    downReason?: string | null;
  }): Promise<string[]> {
    const { form } = await openEditor({
      check: probeCheck({
        check: downReason === null ? {} : { state: 'down', downReason },
        probe: { hasAccessToken, lastResult },
      }),
    });
    const text = form.textContent ?? '';
    cleanup();
    return ALL.filter((hint) => text.includes(hint));
  }

  it('shows the rejected hint for a 403 with a stored token', async () => {
    expect(
      await hintsShown({
        hasAccessToken: true,
        lastResult: result({ status: 403, reason: 'http_status' }),
      }),
    ).toEqual([HINT_REJECTED]);
  });

  it('shows the missing hint for a 403 without credentials, with no Replace', async () => {
    expect(
      await hintsShown({
        hasAccessToken: false,
        lastResult: result({ status: 403, reason: 'http_status' }),
      }),
    ).toEqual([HINT_MISSING]);
    expect(HINT_MISSING).not.toContain('Replace');
  });

  it('shows the config hint by stored credentials', async () => {
    expect(
      await hintsShown({
        hasAccessToken: true,
        lastResult: result({ status: null, reason: 'config' }),
      }),
    ).toEqual([HINT_CONFIG_STORED]);
    expect(
      await hintsShown({ hasAccessToken: false, lastResult: null, downReason: 'config' }),
    ).toEqual([HINT_CONFIG_MISSING]);
    expect(HINT_CONFIG_MISSING).not.toContain('Replace');
  });

  it('a 403 hint wins over a config down reason', async () => {
    const lastResult = result({ status: 403, reason: 'http_status' });
    expect(await hintsShown({ hasAccessToken: true, lastResult, downReason: 'config' })).toEqual([
      HINT_REJECTED,
    ]);
    expect(await hintsShown({ hasAccessToken: false, lastResult, downReason: 'config' })).toEqual([
      HINT_MISSING,
    ]);
  });

  it.each([
    ['401', result({ status: 401, reason: 'http_status' })],
    ['500', result({ status: 500, reason: 'http_status' })],
    ['a success', result()],
    ['no result', null],
  ])('shows no hint for %s', async (_name, lastResult) => {
    expect(await hintsShown({ hasAccessToken: true, lastResult })).toEqual([]);
  });

  it('shows no credentials suggestion for an external check whose last result is 403', async () => {
    const { form } = await openEditor({
      check: probeCheck({
        probe: {
          hasAccessToken: false,
          external: true,
          lastResult: result({ status: 403, reason: 'http_status' }),
        },
      }),
    });
    const text = form.textContent ?? '';
    cleanup();
    expect(ALL.filter((hint) => text.includes(hint))).toEqual([]);
  });

  async function hintsForRegisteredHost(probe: Partial<HeartbeatProbe>): Promise<string[]> {
    const { form } = await openEditor({
      check: probeCheck({
        check: { accessHostAllowlisted: true },
        probe: {
          hasAccessToken: false,
          lastResult: result({ status: 403, reason: 'http_status' }),
          ...probe,
        },
      }),
    });
    const text = form.textContent ?? '';
    cleanup();
    return ALL.filter((hint) => text.includes(hint));
  }

  it('shows the missing hint for an allowlisted non-external check on a 403', async () => {
    expect(await hintsForRegisteredHost({ external: false })).toEqual([HINT_MISSING]);
  });

  it('shows no credentials hint for an outside-only check', async () => {
    expect(await hintsForRegisteredHost({ external: true })).toEqual([]);
  });

  it('shows no credentials hint for a registered external check with an http:// URL', async () => {
    expect(
      await hintsForRegisteredHost({ external: true, url: 'http://host.example/health' }),
    ).toEqual([]);
  });
});

describe('probe edit form: quiet reload', () => {
  it('keeps the staged state, typed values and hint when a reload flips hasAccessToken', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW_ISO));
    const initial = probeCheck({
      check: { state: 'down', downReason: 'config' },
      probe: { hasAccessToken: true },
    });
    const flipped = probeCheck({
      check: { state: 'down', downReason: 'config' },
      probe: { hasAccessToken: false },
    });
    const listHeartbeats = vi.fn().mockResolvedValueOnce([initial]).mockResolvedValue([flipped]);
    render(
      <Heartbeats
        reloadDestinations={async () => true}
        latestDestinations={() => []}
        client={buildClient({ listHeartbeats })}
        destinationsState={DESTINATIONS}
      />,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    fireEvent.click(screen.getByRole('button', { name: `Edit ${LABEL}` }));
    const form = screen.getByRole('dialog', { name: `Edit ${LABEL}` });
    fireEvent.click(control(form, strings.heartbeatCredentialsReplace));
    fireEvent.change(field(form, strings.heartbeatCredentialsClientIdLabel), {
      target: { value: 'zq-id' },
    });
    fireEvent.change(field(form, strings.heartbeatCredentialsClientSecretLabel), {
      target: { value: 'zq-secret' },
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(TICK);
    });
    expect(listHeartbeats.mock.calls.length).toBeGreaterThan(1);

    const same = screen.getByRole('dialog', { name: `Edit ${LABEL}` });
    expect(field(same, strings.heartbeatCredentialsClientIdLabel).value).toBe('zq-id');
    expect(field(same, strings.heartbeatCredentialsClientSecretLabel).value).toBe('zq-secret');
    expect(credentialStatus(same)).toHaveTextContent(strings.heartbeatCredentialsReplacing);
    expect(same).toHaveTextContent(strings.heartbeatCredentialsHintConfigStored);
    expect(same).not.toHaveTextContent(strings.heartbeatCredentialsHintConfigMissing);
  });
});

function externalToggle(form: HTMLElement): HTMLInputElement {
  return within(form).getByRole('checkbox', {
    name: strings.heartbeatExternalToggle,
  }) as HTMLInputElement;
}

function describedTexts(element: HTMLElement): string[] {
  return (element.getAttribute('aria-describedby') ?? '')
    .split(' ')
    .filter((id) => id !== '')
    .map((id) => document.getElementById(id)?.textContent ?? '');
}

describe('probe edit form: outside probing toggle', () => {
  const stored = () => probeCheck({ probe: { hasAccessToken: true } });

  it('starts from the saved value and is described by the hint and Access note', async () => {
    const { form } = await openEditor({ check: probeCheck({ probe: { external: true } }) });
    expect(externalToggle(form)).toBeChecked();
    expect(describedTexts(externalToggle(form))).toEqual([
      strings.heartbeatExternalHint,
      strings.heartbeatExternalAccessNote,
    ]);
  });

  it('a toggle-only edit sends only probe.external and shows no restart note', async () => {
    const { user, form, api } = await openEditor();
    await user.click(externalToggle(form));
    expect(form).not.toHaveTextContent(strings.heartbeatProbeEditRestartNote);
    await save(user, form);
    await waitFor(() => expect(api.updateHeartbeat).toHaveBeenCalledTimes(1));
    expect(lastUpdate(api)).toEqual({ id: 7, probe: { external: true } });
  });

  it('a toggle-off edit sends external false', async () => {
    const { user, form, api } = await openEditor({
      check: probeCheck({ probe: { external: true } }),
    });
    await user.click(externalToggle(form));
    await save(user, form);
    await waitFor(() => expect(api.updateHeartbeat).toHaveBeenCalledTimes(1));
    expect(lastUpdate(api)).toEqual({ id: 7, probe: { external: false } });
  });

  it('a mixed edit shows the restart note and sends both fields in one PATCH', async () => {
    const { user, form, api } = await openEditor();
    await user.click(externalToggle(form));
    await replaceText({
      user,
      input: field(form, strings.heartbeatProbeUrlLabel),
      text: 'https://changed.example.com/x',
    });
    expect(form).toHaveTextContent(strings.heartbeatProbeEditRestartNote);
    await save(user, form);
    await waitFor(() => expect(api.updateHeartbeat).toHaveBeenCalledTimes(1));
    expect(lastUpdate(api)).toEqual({
      id: 7,
      probe: { url: 'https://changed.example.com/x', external: true },
    });
  });

  it('flipping the toggle and back leaves the dialog clean', async () => {
    const { user, form } = await openEditor();
    await user.click(externalToggle(form));
    await user.click(externalToggle(form));
    await user.keyboard('{Escape}');
    expect(screen.queryByText(strings.discardChangesMessage)).toBeNull();
    expect(screen.queryByRole('dialog', { name: `Edit ${LABEL}` })).toBeNull();
  });

  it('a flipped toggle shows the discard guard on Escape', async () => {
    const { user, form } = await openEditor();
    await user.click(externalToggle(form));
    await user.keyboard('{Escape}');
    expect(screen.getByText(strings.discardChangesMessage)).toBeInTheDocument();
  });

  it('is unavailable with a stored token, with the reason described first', async () => {
    const { user, form } = await openEditor({ check: stored() });
    const toggle = externalToggle(form);
    expect(toggle).toHaveAttribute('aria-disabled', 'true');
    expect(describedTexts(toggle)).toEqual([
      strings.heartbeatExternalUnavailable,
      strings.heartbeatExternalHint,
      strings.heartbeatExternalAccessNote,
    ]);
    await user.click(toggle);
    expect(toggle).not.toBeChecked();
  });

  it('stays unavailable with the reason while a stored token is being replaced', async () => {
    const { user, form } = await openEditor({ check: stored() });
    await user.click(control(form, strings.heartbeatCredentialsReplace));
    const toggle = externalToggle(form);
    expect(toggle).toHaveAttribute('aria-disabled', 'true');
    expect(describedTexts(toggle)[0]).toBe(strings.heartbeatExternalUnavailable);
  });

  it('Clear makes it available and Save sends access_token null with external true', async () => {
    const { user, form, api } = await openEditor({ check: stored() });
    await user.click(control(form, strings.heartbeatCredentialsClear));
    await user.click(externalToggle(form));
    expect(externalToggle(form)).toBeChecked();
    await save(user, form);
    await waitFor(() => expect(api.updateHeartbeat).toHaveBeenCalledTimes(1));
    expect(lastUpdate(api)).toEqual({ id: 7, accessToken: null, probe: { external: true } });
  });

  it('while ticked after Clear, Undo is inert with its hint, and works after unticking', async () => {
    const { user, form, api } = await openEditor({ check: stored() });
    await user.click(control(form, strings.heartbeatCredentialsClear));
    await user.click(externalToggle(form));
    const undo = control(form, strings.heartbeatCredentialsUndo);
    expect(undo).toHaveAttribute('aria-disabled', 'true');
    expect(describedTexts(undo)).toEqual([strings.probeCredentialsUndoBlockedByExternal]);
    await user.click(undo);
    expect(credentialStatus(form)).toHaveTextContent(strings.heartbeatCredentialsClearing);

    await user.click(externalToggle(form));
    const enabled = control(form, strings.heartbeatCredentialsUndo);
    expect(enabled).not.toHaveAttribute('aria-disabled');
    await user.click(enabled);
    expect(credentialStatus(form)).toHaveTextContent(strings.heartbeatCredentialsStored);
    expect(api.updateHeartbeat).not.toHaveBeenCalled();
  });

  it('while ticked after Clear, Replace cannot be reached: the status still reads clearing and no inputs appear', async () => {
    const { user, form } = await openEditor({ check: stored() });
    await user.click(control(form, strings.heartbeatCredentialsClear));
    await user.click(externalToggle(form));
    // Replace is only offered while nothing is staged, so a staged Clear leaves no way to click it.
    expect(
      within(form).queryByRole('button', { name: strings.heartbeatCredentialsReplace }),
    ).toBeNull();
    expect(credentialStatus(form)).toHaveTextContent(strings.heartbeatCredentialsClearing);
    expect(
      within(form).queryAllByLabelText(strings.heartbeatCredentialsClientIdLabel),
    ).toHaveLength(0);
  });

  it('shows a server 400 (cap and Access refusal) in the alert and keeps the dialog and values', async () => {
    const messages = [
      'at most 12 probe checks can be probed from outside',
      'probe.external is unavailable: this URL needs Cloudflare Access sign-in, so it cannot be probed from outside',
    ];
    for (const message of messages) {
      const updateHeartbeat = vi.fn().mockRejectedValue(new ApiError({ status: 400, message }));
      const { user, form } = await openEditor({ client: { updateHeartbeat } });
      await user.click(externalToggle(form));
      await replaceText({
        user,
        input: field(form, strings.heartbeatProbeBodyMatchLabel),
        text: 'kept',
      });
      await save(user, form);
      expect(await within(form).findByRole('alert')).toHaveTextContent(message);
      expect(externalToggle(form)).toBeChecked();
      expect(field(form, strings.heartbeatProbeBodyMatchLabel).value).toBe('kept');
      expect(screen.getByRole('dialog', { name: `Edit ${LABEL}` })).toBeInTheDocument();
      cleanup();
    }
  });

  it('sends one request for a slow opt-in save and shows the pending label', async () => {
    let release: (value: HeartbeatCheck) => void = () => undefined;
    const updateHeartbeat = vi.fn().mockReturnValue(
      new Promise<HeartbeatCheck>((resolve) => {
        release = resolve;
      }),
    );
    const { user, form } = await openEditor({ client: { updateHeartbeat } });
    await user.click(externalToggle(form));
    await save(user, form);
    await waitFor(() => expect(updateHeartbeat).toHaveBeenCalledTimes(1));
    expect(control(form, strings.savingHeartbeat)).toBeInTheDocument();
    await user.click(externalToggle(form));
    expect(externalToggle(form)).toBeChecked();
    await user.click(control(form, strings.savingHeartbeat));
    await user.type(field(form, strings.heartbeatProbeUrlLabel), '{Enter}');
    expect(updateHeartbeat).toHaveBeenCalledTimes(1);
    release(probeCheck({ probe: { external: true } }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: `Edit ${LABEL}` })).toBeNull());
  });
});

describe('edit form: display label', () => {
  const kinds = [
    { kind: 'push', make: (label?: string) => ({ ...pushCheck(), label: label ?? null }) },
    { kind: 'probe', make: (label?: string) => ({ ...probeCheck(), label: label ?? null }) },
  ] as const;

  it.each(kinds)('$kind: pre-filled, focused, with hint and count described', async ({ make }) => {
    const { form } = await openEditor({ check: make('Nightly backup') });
    const input = field(form, strings.heartbeatLabelLabel);
    expect(input.value).toBe('Nightly backup');
    expect(input).toHaveFocus();
    expect(input.maxLength).toBe(80);
    const described = (input.getAttribute('aria-describedby') ?? '')
      .split(' ')
      .map((id) => document.getElementById(id)?.textContent ?? '');
    expect(described).toContain(strings.heartbeatLabelHint);
    expect(described).toContain('14 / 80');
  });

  it.each(kinds)('$kind: a label-only change sends only the label', async ({ make }) => {
    const { user, form, api } = await openEditor({ check: make('old') });
    await replaceText({
      user,
      input: field(form, strings.heartbeatLabelLabel),
      text: '  Nightly backup  ',
    });
    await save(user, form);
    await waitFor(() => expect(api.updateHeartbeat).toHaveBeenCalledTimes(1));
    expect(JSON.stringify(lastUpdate(api))).toBe('{"id":7,"label":"Nightly backup"}');
  });

  it.each(kinds)('$kind: clearing sends label null', async ({ make }) => {
    const { user, form, api } = await openEditor({ check: make('old') });
    await replaceText({ user, input: field(form, strings.heartbeatLabelLabel), text: '' });
    await save(user, form);
    await waitFor(() => expect(api.updateHeartbeat).toHaveBeenCalledTimes(1));
    expect(JSON.stringify(lastUpdate(api))).toBe('{"id":7,"label":null}');
  });

  it.each(kinds)('$kind: spaces-only sends label null', async ({ make }) => {
    const { user, form, api } = await openEditor({ check: make('old') });
    await replaceText({ user, input: field(form, strings.heartbeatLabelLabel), text: '   ' });
    await save(user, form);
    await waitFor(() => expect(api.updateHeartbeat).toHaveBeenCalledTimes(1));
    expect(JSON.stringify(lastUpdate(api))).toBe('{"id":7,"label":null}');
  });

  it.each(kinds)('$kind: a trim-equal label sends no request', async ({ make }) => {
    const { user, form, api } = await openEditor({ check: make('x') });
    fireEvent.change(field(form, strings.heartbeatLabelLabel), { target: { value: '\u0085x' } });
    await save(user, form);
    expect(api.updateHeartbeat).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole('dialog', { name: `Edit ${LABEL}` })).toBeNull());
  });

  it.each(kinds)('$kind: spaces typed on an unlabelled check send nothing', async ({ make }) => {
    const { user, form, api } = await openEditor({ check: make() });
    await replaceText({ user, input: field(form, strings.heartbeatLabelLabel), text: '   ' });
    await save(user, form);
    expect(api.updateHeartbeat).not.toHaveBeenCalled();
  });

  it('sends the label beside other changed fields', async () => {
    const { user, form, api } = await openEditor({ check: probeCheck() });
    await replaceText({ user, input: field(form, strings.heartbeatLabelLabel), text: 'Site' });
    await replaceText({ user, input: field(form, strings.heartbeatProbeTimeoutLabel), text: '4' });
    await save(user, form);
    await waitFor(() => expect(api.updateHeartbeat).toHaveBeenCalledTimes(1));
    expect(JSON.stringify(lastUpdate(api))).toBe(
      '{"id":7,"label":"Site","probe":{"timeoutSeconds":4}}',
    );
  });

  it.each([
    ['an interior tab', 'a\tb'],
    ['a zero-width space', 'a\u200Bb'],
  ])('%s shows the field error, focuses it and sends nothing', async (_name, value) => {
    const { user, form, api } = await openEditor({ check: pushCheck() });
    const input = field(form, strings.heartbeatLabelLabel);
    fireEvent.change(input, { target: { value } });
    await save(user, form);
    expect(api.updateHeartbeat).not.toHaveBeenCalled();
    expect(form).toHaveTextContent(strings.invalidHeartbeatLabel({ max: 80 }));
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(input).toHaveFocus();
  });

  it('shows a server invalid label 400 in the form alert', async () => {
    const updateHeartbeat = vi
      .fn()
      .mockRejectedValue(new ApiError({ status: 400, message: 'invalid label' }));
    const { user, form } = await openEditor({ check: pushCheck(), client: { updateHeartbeat } });
    await replaceText({ user, input: field(form, strings.heartbeatLabelLabel), text: 'ok' });
    await save(user, form);
    expect(await within(form).findByRole('alert')).toHaveTextContent('invalid label');
  });

  it('round-trips markup as literal text with no editable app or name', async () => {
    const { form } = await openEditor({ check: { ...pushCheck(), label: '<b>x</b>' } });
    expect(field(form, strings.heartbeatLabelLabel).value).toBe('<b>x</b>');
    expect(within(form).queryByLabelText(strings.heartbeatNameLabel)).toBeNull();
    expect(within(form).queryByLabelText(strings.heartbeatAppIdLabel)).toBeNull();
  });

  it('Period still takes focus on its own validation error', async () => {
    const { user, form } = await openEditor({ check: pushCheck() });
    await replaceText({ user, input: field(form, strings.heartbeatPeriodLabel), text: '0' });
    await save(user, form);
    expect(field(form, strings.heartbeatPeriodLabel)).toHaveFocus();
  });
});

function accessToggle(form: HTMLElement): HTMLInputElement {
  return within(form).getByRole('checkbox', {
    name: strings.heartbeatAccessToggle,
  }) as HTMLInputElement;
}

function accessStatus(): HTMLElement {
  const element = document.getElementById('heartbeat-7-cf-access-status');
  if (element === null) {
    throw new Error('access status line not found');
  }
  return element;
}

describe('probe edit form: Cloudflare Access toggle', () => {
  const HOST = 'host.example';
  const registeredCheck = () =>
    probeCheck({ check: { accessHostAllowlisted: true }, probe: { external: true } });

  it('opens ticked only for external, allowlisted, no token and a registerable URL', async () => {
    const { form } = await openEditor({ check: registeredCheck() });
    expect(accessToggle(form)).toBeChecked();
    expect(document.getElementById('heartbeat-7-cf-access-preview')).toHaveTextContent(
      strings.heartbeatAccessHostRegistered({ host: HOST }),
    );
  });

  it('opens unticked for an allowlisted external check on a :8443 URL and saves unrelated edits', async () => {
    const check = probeCheck({
      check: { accessHostAllowlisted: true },
      probe: { external: true, url: 'https://host.example:8443/health' },
    });
    const { user, form, api } = await openEditor({ check });
    expect(accessToggle(form)).not.toBeChecked();
    await replaceText({
      user,
      input: field(form, strings.heartbeatProbeStatusesLabel),
      text: '200',
    });
    await save(user, form);
    await waitFor(() => expect(api.updateHeartbeat).toHaveBeenCalledTimes(1));
    expect(api.registerAccessHost).not.toHaveBeenCalled();
  });

  it('opens unticked with a stored token or when not external', async () => {
    const withToken = await openEditor({
      check: probeCheck({
        check: { accessHostAllowlisted: true },
        probe: { external: true, hasAccessToken: true },
      }),
    });
    expect(accessToggle(withToken.form)).not.toBeChecked();
    expect(accessToggle(withToken.form)).toHaveAttribute('aria-disabled', 'true');
    expect(describedTexts(accessToggle(withToken.form))[0]).toBe(
      strings.heartbeatExternalUnavailable,
    );
    await withToken.user.click(accessToggle(withToken.form));
    expect(accessToggle(withToken.form)).not.toBeChecked();
    cleanup();
    const plain = await openEditor({
      check: probeCheck({ check: { accessHostAllowlisted: true }, probe: { external: false } }),
    });
    expect(accessToggle(plain.form)).not.toBeChecked();
  });

  it('a pure untick is not dirty, shows and announces the hint, and sends nothing', async () => {
    const { user, form, api } = await openEditor({ check: registeredCheck() });
    await user.click(accessToggle(form));
    expect(accessToggle(form)).not.toBeChecked();
    expect(externalToggle(form)).toBeChecked();
    expect(document.getElementById('heartbeat-7-cf-access-untick')).toHaveTextContent(
      strings.heartbeatAccessUntickHint,
    );
    expect(accessStatus()).toHaveTextContent(strings.heartbeatAccessUntickHint);
    await save(user, form);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: `Edit ${LABEL}` })).toBeNull());
    expect(api.updateHeartbeat).not.toHaveBeenCalled();
    expect(api.registerAccessHost).not.toHaveBeenCalled();
  });

  it('re-ticking overwrites the untick hint in the status line', async () => {
    const { user, form } = await openEditor({ check: registeredCheck() });
    await user.click(accessToggle(form));
    await user.click(accessToggle(form));
    expect(accessStatus()).not.toHaveTextContent(strings.heartbeatAccessUntickHint);
    expect(accessStatus()).toHaveTextContent(strings.heartbeatExternalForcedByAccess);
  });

  it('ticking on a baseline-off check marks dirty, shows no restart note and registers only', async () => {
    const { user, form, api } = await openEditor({
      check: probeCheck({ check: { accessHostAllowlisted: false }, probe: { external: true } }),
    });
    await user.click(accessToggle(form));
    expect(form).not.toHaveTextContent(strings.heartbeatProbeEditRestartNote);
    await save(user, form);
    await waitFor(() => expect(api.registerAccessHost).toHaveBeenCalledTimes(1));
    expect(api.registerAccessHost).toHaveBeenCalledWith({ host: HOST });
    expect(api.updateHeartbeat).not.toHaveBeenCalled();
  });

  it('tick on a baseline-off check sends external true once, registers once, no accessHost key', async () => {
    const { user, form, api } = await openEditor();
    await user.click(accessToggle(form));
    await save(user, form);
    await waitFor(() => expect(api.updateHeartbeat).toHaveBeenCalledTimes(1));
    expect(api.registerAccessHost).toHaveBeenCalledTimes(1);
    expect(lastUpdate(api)).toEqual({ id: 7, probe: { external: true } });
  });

  it('tick then untick on a baseline-off check is clean again', async () => {
    const { user, form, api } = await openEditor();
    await user.click(accessToggle(form));
    await user.click(accessToggle(form));
    expect(externalToggle(form)).not.toBeChecked();
    await save(user, form);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: `Edit ${LABEL}` })).toBeNull());
    expect(api.updateHeartbeat).not.toHaveBeenCalled();
    expect(api.registerAccessHost).not.toHaveBeenCalled();
  });

  it('an unchanged host on a reopened ticked check does not register, a changed host does', async () => {
    const first = await openEditor({ check: registeredCheck() });
    await replaceText({
      user: first.user,
      input: field(first.form, strings.heartbeatProbeStatusesLabel),
      text: '200',
    });
    await save(first.user, first.form);
    await waitFor(() => expect(first.api.updateHeartbeat).toHaveBeenCalledTimes(1));
    expect(first.api.registerAccessHost).not.toHaveBeenCalled();
    cleanup();

    const second = await openEditor({ check: registeredCheck() });
    await replaceText({
      user: second.user,
      input: field(second.form, strings.heartbeatProbeUrlLabel),
      text: 'https://moved.example/health',
    });
    expect(document.getElementById('heartbeat-7-cf-access-preview')).toHaveTextContent(
      strings.heartbeatAccessHostPreview({ host: 'moved.example' }),
    );
    await save(second.user, second.form);
    await waitFor(() => expect(second.api.updateHeartbeat).toHaveBeenCalledTimes(1));
    expect(second.api.registerAccessHost).toHaveBeenCalledWith({ host: 'moved.example' });
  });

  it('ticked then the URL edited to an unregisterable host stays ticked, invalid, and refuses save', async () => {
    const { user, form, api } = await openEditor({ check: registeredCheck() });
    await replaceText({
      user,
      input: field(form, strings.heartbeatProbeUrlLabel),
      text: 'http://host.example/health',
    });
    expect(accessToggle(form)).toBeChecked();
    expect(accessToggle(form)).toHaveAttribute('aria-invalid', 'true');
    expect(document.getElementById('heartbeat-7-cf-access-preview')).toBeNull();
    await save(user, form);
    expect(api.updateHeartbeat).not.toHaveBeenCalled();
    expect(api.registerAccessHost).not.toHaveBeenCalled();
    expect(field(form, strings.heartbeatProbeUrlLabel)).toHaveAttribute('aria-invalid', 'true');
  });

  it('a stored token staged for clearing does not block ticking and the save clears it', async () => {
    const { user, form, api } = await openEditor({
      check: probeCheck({ probe: { hasAccessToken: true } }),
    });
    expect(accessToggle(form)).toHaveAttribute('aria-disabled', 'true');
    await user.click(
      within(form).getByRole('button', { name: new RegExp(strings.heartbeatCredentialsClear) }),
    );
    expect(accessToggle(form)).not.toHaveAttribute('aria-disabled');
    await user.click(accessToggle(form));
    await save(user, form);
    await waitFor(() => expect(api.updateHeartbeat).toHaveBeenCalledTimes(1));
    expect(lastUpdate(api)).toEqual({ id: 7, accessToken: null, probe: { external: true } });
    expect(api.registerAccessHost).toHaveBeenCalledWith({ host: HOST });
  });
});
