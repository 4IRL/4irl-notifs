import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../api/client';
import type {
  CreateHeartbeatParams,
  DeliveryApiClient,
  DestinationSummary,
  HeartbeatCheck,
} from '../api/deliveryClient';
import { strings } from '../strings';
import { TEST_KNOWN_APPS } from '../test-known-apps';
import { Heartbeats } from './Heartbeats';
import type { DestinationsLoadState } from './RoutesSection';

afterEach(cleanup);

type User = ReturnType<typeof userEvent.setup>;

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

const CREATED = {
  id: 1,
  appId: 'zqapp',
  name: 'site',
  periodSeconds: 60,
  graceSeconds: 30,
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
    listHeartbeats: vi.fn().mockResolvedValue([]),
    createHeartbeat: vi.fn().mockResolvedValue(CREATED),
    updateHeartbeat: vi.fn(),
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

async function openAddForm(
  client: DeliveryApiClient,
  state: DestinationsLoadState = DESTINATIONS,
): Promise<{ user: User; form: HTMLElement }> {
  const user = userEvent.setup();
  render(
    <Heartbeats
      reloadDestinations={async () => true}
      latestDestinations={() => []}
      client={client}
      knownApps={TEST_KNOWN_APPS}
      destinationsState={state}
    />,
  );
  await user.click(await screen.findByRole('button', { name: strings.addHeartbeatAction }));
  return { user, form: screen.getByRole('form', { name: strings.addHeartbeatHeading }) };
}

function submit(form: HTMLElement): HTMLElement {
  const button = within(form)
    .getAllByRole('button', { name: strings.addHeartbeatAction })
    .find((element) => element.getAttribute('type') === 'submit');
  if (button === undefined) {
    throw new Error('submit button not found');
  }
  return button;
}

function field(form: HTMLElement, label: string): HTMLInputElement {
  return within(form).getByLabelText(label) as HTMLInputElement;
}

function radio(form: HTMLElement, label: string): HTMLInputElement {
  return within(form).getByRole('radio', { name: label });
}

async function fillCommon({ user, form }: { user: User; form: HTMLElement }) {
  await user.selectOptions(field(form, strings.heartbeatAppIdLabel), 'zqapp');
  await user.type(field(form, strings.heartbeatNameLabel), 'site');
  await user.click(within(form).getByRole('checkbox', { name: /^ops_discord/ }));
}

async function chooseProbe({ user, form }: { user: User; form: HTMLElement }) {
  await user.click(radio(form, strings.heartbeatKindProbe));
}

async function fillProbe({ user, form }: { user: User; form: HTMLElement }) {
  await user.type(field(form, strings.heartbeatProbeUrlLabel), 'https://host.example/health');
}

function lastCreate(client: DeliveryApiClient): CreateHeartbeatParams {
  const mock = vi.mocked(client.createHeartbeat);
  return mock.mock.calls[mock.mock.calls.length - 1][0];
}

describe('add form: check type', () => {
  it('defaults to push and sends the unchanged push body', async () => {
    const client = buildClient();
    const { user, form } = await openAddForm(client);
    expect(radio(form, strings.heartbeatKindPush)).toBeChecked();
    expect(within(form).queryByRole('group', { name: strings.heartbeatCredentialsCaption })).toBe(
      null,
    );
    await fillCommon({ user, form });
    await user.click(submit(form));

    await waitFor(() => expect(client.createHeartbeat).toHaveBeenCalledTimes(1));
    expect(lastCreate(client)).toEqual({
      kind: 'push',
      appId: 'zqapp',
      name: 'site',
      periodSeconds: 86_400,
      graceSeconds: 7_200,
      destinations: ['ops_discord'],
    });
  });

  it('sends a probe create with integer seconds and no push fields or optional keys', async () => {
    const client = buildClient();
    const { user, form } = await openAddForm(client);
    await chooseProbe({ user, form });
    await fillCommon({ user, form });
    await fillProbe({ user, form });
    await user.click(submit(form));

    await waitFor(() => expect(client.createHeartbeat).toHaveBeenCalledTimes(1));
    const sent = lastCreate(client);
    expect(sent).toEqual({
      kind: 'probe',
      appId: 'zqapp',
      name: 'site',
      destinations: ['ops_discord'],
      probe: {
        url: 'https://host.example/health',
        expectedStatuses: [200],
        bodyMatch: null,
        timeoutSeconds: 5,
        intervalSeconds: 300,
      },
    });
    expect('accessToken' in sent).toBe(false);
  });

  it('sends body match and the credential pair when both are filled', async () => {
    const client = buildClient();
    const { user, form } = await openAddForm(client);
    await chooseProbe({ user, form });
    await fillCommon({ user, form });
    await fillProbe({ user, form });
    await user.type(field(form, strings.heartbeatProbeBodyMatchLabel), 'ok');
    await user.type(field(form, strings.heartbeatCredentialsClientIdLabel), 'id1');
    await user.type(field(form, strings.heartbeatCredentialsClientSecretLabel), 'sec1');
    await user.click(submit(form));

    await waitFor(() => expect(client.createHeartbeat).toHaveBeenCalledTimes(1));
    expect(lastCreate(client)).toMatchObject({
      probe: { bodyMatch: 'ok' },
      accessToken: { clientId: 'id1', clientSecret: 'sec1' },
    });
  });

  it('flags a half-filled credential pair on the empty half and sends nothing', async () => {
    const client = buildClient();
    const { user, form } = await openAddForm(client);
    await chooseProbe({ user, form });
    await fillCommon({ user, form });
    await fillProbe({ user, form });
    await user.type(field(form, strings.heartbeatCredentialsClientIdLabel), 'id1');
    await user.click(submit(form));

    const secret = field(form, strings.heartbeatCredentialsClientSecretLabel);
    expect(within(form).getByText(strings.invalidProbeCredentialPair)).toBeInTheDocument();
    expect(secret).toHaveAttribute('aria-invalid', 'true');
    expect(secret).toHaveFocus();
    expect(client.createHeartbeat).not.toHaveBeenCalled();
  });

  it('keeps typed values across a kind switch, keeps focus, and drops the credentials', async () => {
    const client = buildClient();
    const { user, form } = await openAddForm(client);
    await user.clear(field(form, strings.heartbeatPeriodLabel));
    await user.type(field(form, strings.heartbeatPeriodLabel), '12');
    await chooseProbe({ user, form });
    expect(radio(form, strings.heartbeatKindProbe)).toHaveFocus();
    expect(within(form).queryByLabelText(strings.heartbeatPeriodLabel)).toBeNull();
    await fillProbe({ user, form });
    await user.type(field(form, strings.heartbeatCredentialsClientIdLabel), 'id1');
    await user.type(field(form, strings.heartbeatCredentialsClientSecretLabel), 'sec1');

    await user.click(radio(form, strings.heartbeatKindPush));
    expect(radio(form, strings.heartbeatKindPush)).toHaveFocus();
    expect(field(form, strings.heartbeatPeriodLabel).value).toBe('12');

    await chooseProbe({ user, form });
    expect(field(form, strings.heartbeatProbeUrlLabel).value).toBe('https://host.example/health');
    expect(field(form, strings.heartbeatCredentialsClientIdLabel).value).toBe('');
    expect(field(form, strings.heartbeatCredentialsClientSecretLabel).value).toBe('');
  });

  it('clears the hidden kind errors on a switch', async () => {
    const client = buildClient();
    const { user, form } = await openAddForm(client);
    await user.clear(field(form, strings.heartbeatPeriodLabel));
    await user.click(submit(form));
    expect(within(form).getByText(strings.invalidHeartbeatPeriod)).toBeInTheDocument();

    await chooseProbe({ user, form });
    await user.click(radio(form, strings.heartbeatKindPush));
    expect(within(form).queryByText(strings.invalidHeartbeatPeriod)).toBeNull();
  });

  it('shows the credentials hint with the switch note and no status region', async () => {
    const { user, form } = await openAddForm(buildClient());
    await chooseProbe({ user, form });
    const group = within(form).getByRole('group', { name: strings.heartbeatCredentialsCaption });
    expect(group).toHaveTextContent('Cleared if you switch to Push.');
    for (const label of [
      strings.heartbeatCredentialsClientIdLabel,
      strings.heartbeatCredentialsClientSecretLabel,
    ]) {
      expect(field(form, label)).toHaveAttribute(
        'aria-describedby',
        'heartbeat-credentials-hint-new',
      );
    }
    expect(within(group).queryByRole('status')).toBeNull();
  });
});

describe('add form: https scheme', () => {
  it('prepends https:// on blur and sends the prefixed URL', async () => {
    const client = buildClient();
    const { user, form } = await openAddForm(client);
    await chooseProbe({ user, form });
    await fillCommon({ user, form });
    const url = field(form, strings.heartbeatProbeUrlLabel);
    await user.type(url, 'example.com');
    await user.tab();
    expect(url.value).toBe('https://example.com');
    await user.click(submit(form));
    await waitFor(() => expect(client.createHeartbeat).toHaveBeenCalledTimes(1));
    expect(lastCreate(client)).toMatchObject({ probe: { url: 'https://example.com' } });
  });

  it('keeps an explicit http:// on blur and flags it at submit', async () => {
    const client = buildClient();
    const { user, form } = await openAddForm(client);
    await chooseProbe({ user, form });
    await fillCommon({ user, form });
    const url = field(form, strings.heartbeatProbeUrlLabel);
    await user.type(url, 'http://x');
    await user.tab();
    expect(url.value).toBe('http://x');
    await user.click(submit(form));
    expect(client.createHeartbeat).not.toHaveBeenCalled();
    expect(form).toHaveTextContent(strings.invalidProbeUrlScheme);
  });

  it('adds nothing on a blank blur', async () => {
    const client = buildClient();
    const { user, form } = await openAddForm(client);
    await chooseProbe({ user, form });
    const url = field(form, strings.heartbeatProbeUrlLabel);
    await user.click(url);
    await user.tab();
    expect(url.value).toBe('');
  });

  it('Enter in the URL field normalises at submit without a blur', async () => {
    const client = buildClient();
    const { user, form } = await openAddForm(client);
    await chooseProbe({ user, form });
    await fillCommon({ user, form });
    const url = field(form, strings.heartbeatProbeUrlLabel);
    await user.type(url, 'example.com{Enter}');
    await waitFor(() => expect(client.createHeartbeat).toHaveBeenCalledTimes(1));
    expect(form).not.toHaveTextContent(strings.invalidProbeUrlScheme);
    expect(lastCreate(client)).toMatchObject({ probe: { url: 'https://example.com' } });
    expect(url.value).toBe('https://example.com');
  });
});

describe('add form: display label', () => {
  it('has a visible label, maxLength, and hint and count in its description', async () => {
    const { user, form } = await openAddForm(buildClient());
    const input = field(form, strings.heartbeatLabelLabel);
    expect(input.maxLength).toBe(80);
    await user.type(input, 'abcdefghijklmnopqrstuvw');
    const described = (input.getAttribute('aria-describedby') ?? '')
      .split(' ')
      .map((id) => document.getElementById(id)?.textContent ?? '');
    expect(described).toContain(strings.heartbeatLabelHint);
    expect(described).toContain('23 / 80');
  });

  it.each(['push', 'probe'] as const)('%s: a padded label is sent trimmed', async (kind) => {
    const client = buildClient();
    const { user, form } = await openAddForm(client);
    if (kind === 'probe') {
      await chooseProbe({ user, form });
      await fillProbe({ user, form });
    }
    await fillCommon({ user, form });
    await user.type(field(form, strings.heartbeatLabelLabel), '  Nightly backup  ');
    await user.click(submit(form));
    await waitFor(() => expect(client.createHeartbeat).toHaveBeenCalledTimes(1));
    expect(lastCreate(client).label).toBe('Nightly backup');
  });

  it.each(['push', 'probe'] as const)('%s: spaces only sends no label key', async (kind) => {
    const client = buildClient();
    const { user, form } = await openAddForm(client);
    if (kind === 'probe') {
      await chooseProbe({ user, form });
      await fillProbe({ user, form });
    }
    await fillCommon({ user, form });
    await user.type(field(form, strings.heartbeatLabelLabel), '   ');
    await user.click(submit(form));
    await waitFor(() => expect(client.createHeartbeat).toHaveBeenCalledTimes(1));
    expect('label' in lastCreate(client)).toBe(false);
  });

  it('an invalid label shows the field error, focuses it and sends nothing', async () => {
    const client = buildClient();
    const { user, form } = await openAddForm(client);
    await fillCommon({ user, form });
    const input = field(form, strings.heartbeatLabelLabel);
    fireEvent.change(input, { target: { value: 'a\tb' } });
    await user.click(submit(form));
    expect(client.createHeartbeat).not.toHaveBeenCalled();
    expect(within(form).getByText(strings.invalidHeartbeatLabel({ max: 80 }))).toBeInTheDocument();
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(input).toHaveFocus();
  });

  it('sits directly after Check name', async () => {
    const { form } = await openAddForm(buildClient());
    const inputs = within(form)
      .getAllByRole('textbox')
      .map((element) => element.id);
    const name = field(form, strings.heartbeatNameLabel).id;
    expect(inputs[inputs.indexOf(name) + 1]).toBe(field(form, strings.heartbeatLabelLabel).id);
  });
});

describe('add form: validation', () => {
  it('shows each invalid probe field error wired to its input and focuses the first', async () => {
    const client = buildClient();
    const { user, form } = await openAddForm(client);
    await chooseProbe({ user, form });
    await fillCommon({ user, form });
    await user.type(field(form, strings.heartbeatProbeUrlLabel), 'http://nope');
    await user.clear(field(form, strings.heartbeatProbeStatusesLabel));
    await user.type(field(form, strings.heartbeatProbeStatusesLabel), '99');
    await user.click(submit(form));

    const url = field(form, strings.heartbeatProbeUrlLabel);
    expect(url).toHaveFocus();
    expect(url).toHaveAttribute('aria-invalid', 'true');
    expect(url.getAttribute('aria-describedby')).toBe(
      'heartbeat-probe-url-new-hint heartbeat-probe-url-new-error',
    );
    expect(within(form).getByText(strings.invalidProbeUrlScheme)).toBeInTheDocument();
    expect(within(form).getByText(strings.invalidProbeStatuses)).toBeInTheDocument();
    expect(client.createHeartbeat).not.toHaveBeenCalled();
  });

  it('flags a credential with a space and a whitespace-only body match', async () => {
    const client = buildClient();
    const { user, form } = await openAddForm(client);
    await chooseProbe({ user, form });
    await fillCommon({ user, form });
    await fillProbe({ user, form });
    await user.type(field(form, strings.heartbeatProbeBodyMatchLabel), '   ');
    await user.type(field(form, strings.heartbeatCredentialsClientIdLabel), 'bad id');
    await user.type(field(form, strings.heartbeatCredentialsClientSecretLabel), 'sec1');
    await user.click(submit(form));

    const bodyMatch = field(form, strings.heartbeatProbeBodyMatchLabel);
    const clientId = field(form, strings.heartbeatCredentialsClientIdLabel);
    expect(within(form).getByText(strings.invalidProbeBodyMatch)).toBeInTheDocument();
    expect(within(form).getByText(strings.invalidProbeCredential)).toBeInTheDocument();
    expect(bodyMatch).toHaveAttribute('aria-invalid', 'true');
    expect(clientId).toHaveAttribute('aria-invalid', 'true');
    expect(field(form, strings.heartbeatCredentialsClientSecretLabel)).not.toHaveAttribute(
      'aria-invalid',
    );
    expect(bodyMatch).toHaveFocus();
    expect(client.createHeartbeat).not.toHaveBeenCalled();
  });

  it.each([
    ['empty', '', strings.invalidProbeUrlEmpty],
    ['tooLong', `https://${'a'.repeat(2050)}.example/`, strings.invalidProbeUrlTooLong],
    ['malformed', 'https://host.example/#frag', strings.invalidProbeUrlMalformed],
  ])('maps a %s URL to its message', async (_name, value, message) => {
    const client = buildClient();
    const { user, form } = await openAddForm(client);
    await chooseProbe({ user, form });
    await fillCommon({ user, form });
    const url = field(form, strings.heartbeatProbeUrlLabel);
    if (value !== '') {
      fireEvent.change(url, { target: { value } });
    }
    await user.click(submit(form));

    expect(within(form).getByText(message)).toBeInTheDocument();
    expect(url).toHaveAttribute('aria-invalid', 'true');
    expect(url).toHaveFocus();
    expect(client.createHeartbeat).not.toHaveBeenCalled();
  });

  it('errors on an interval under a minute and focuses it', async () => {
    const { user, form } = await openAddForm(buildClient());
    await chooseProbe({ user, form });
    await fillCommon({ user, form });
    await fillProbe({ user, form });
    const interval = field(form, strings.heartbeatProbeIntervalLabel);
    await user.clear(interval);
    await user.type(interval, '30');
    await user.selectOptions(
      within(form).getByLabelText(strings.heartbeatProbeIntervalUnitLabel),
      'seconds',
    );
    await user.click(submit(form));
    expect(within(form).getByText(strings.invalidProbeInterval)).toBeInTheDocument();
    expect(interval).toHaveFocus();
    expect(interval).toHaveAttribute('aria-invalid', 'true');
  });

  it('flags an out-of-range timeout', async () => {
    const { user, form } = await openAddForm(buildClient());
    await chooseProbe({ user, form });
    await fillCommon({ user, form });
    await fillProbe({ user, form });
    const timeout = field(form, strings.heartbeatProbeTimeoutLabel);
    await user.clear(timeout);
    await user.type(timeout, '9');
    await user.click(submit(form));
    expect(within(form).getByText(strings.invalidProbeTimeout)).toBeInTheDocument();
    expect(timeout).toHaveFocus();
  });

  it('puts the max-20 destinations error on the destinations, not the form alert', async () => {
    const many: DestinationsLoadState = {
      status: 'ready',
      destinations: Array.from({ length: 21 }, (_unused, index) =>
        destination(`dest_${String(index + 1).padStart(2, '0')}`),
      ),
    };
    const client = buildClient();
    const { user, form } = await openAddForm(client, many);
    await user.selectOptions(field(form, strings.heartbeatAppIdLabel), 'zqapp');
    await user.type(field(form, strings.heartbeatNameLabel), 'site');
    for (const checkboxElement of within(form).getAllByRole('checkbox')) {
      await user.click(checkboxElement);
    }
    await user.click(submit(form));

    const first = within(form).getAllByRole('checkbox')[0];
    const errorElement = within(form).getByText(strings.heartbeatTooManyDestinations);
    expect(within(form).queryByRole('alert')).toBeNull();
    expect(first).toHaveFocus();
    expect(first).toHaveAttribute('aria-invalid', 'true');
    expect(first).toHaveAttribute('aria-describedby', errorElement.id);
    const fieldset = within(form).getByRole('group', { name: strings.heartbeatDestinationsLegend });
    expect(fieldset).toHaveAttribute(
      'aria-describedby',
      `heartbeat-destinations-new-hint ${errorElement.id}`,
    );
    expect(fieldset).not.toHaveAttribute('aria-invalid');

    await user.click(first);
    expect(within(form).queryByText(strings.heartbeatTooManyDestinations)).toBeNull();
    expect(first).not.toHaveAttribute('aria-invalid');
    expect(first).not.toHaveAttribute('aria-describedby');
    expect(fieldset).toHaveAttribute('aria-describedby', 'heartbeat-destinations-new-hint');
  });

  it('creates a probe check with no destination selected', async () => {
    const client = buildClient();
    const { user, form } = await openAddForm(client);
    await chooseProbe({ user, form });
    await user.selectOptions(field(form, strings.heartbeatAppIdLabel), 'zqapp');
    await user.type(field(form, strings.heartbeatNameLabel), 'site');
    await fillProbe({ user, form });
    await user.click(submit(form));
    await waitFor(() =>
      expect(client.createHeartbeat).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'probe', destinations: [] }),
      ),
    );
    await waitFor(() =>
      expect(screen.queryByRole('form', { name: strings.addHeartbeatHeading })).toBeNull(),
    );
  });

  it('focuses the empty credential half before the destinations in DOM order', async () => {
    const { user, form } = await openAddForm(buildClient());
    await chooseProbe({ user, form });
    await user.selectOptions(field(form, strings.heartbeatAppIdLabel), 'zqapp');
    await user.type(field(form, strings.heartbeatNameLabel), 'site');
    await fillProbe({ user, form });
    await user.type(field(form, strings.heartbeatCredentialsClientSecretLabel), 'sec1');
    await user.click(submit(form));
    expect(field(form, strings.heartbeatCredentialsClientIdLabel)).toHaveFocus();
  });

  it('wires Period error and hint ids on push', async () => {
    const { user, form } = await openAddForm(buildClient());
    const period = field(form, strings.heartbeatPeriodLabel);
    expect(period).toHaveAttribute('aria-describedby', 'heartbeat-period-new-hint');
    await user.clear(period);
    await user.click(submit(form));
    expect(period).toHaveAttribute('aria-invalid', 'true');
    expect(period).toHaveAttribute(
      'aria-describedby',
      'heartbeat-period-new-hint heartbeat-period-new-error',
    );
  });
});

describe('add form: server errors and in-flight lock', () => {
  it('shows a server 400 in the alert, keeps the values and never echoes the secret', async () => {
    const createHeartbeat = vi
      .fn()
      .mockRejectedValue(new ApiError({ status: 400, message: 'invalid probe.url' }));
    const { user, form } = await openAddForm(buildClient({ createHeartbeat }));
    await chooseProbe({ user, form });
    await fillCommon({ user, form });
    await fillProbe({ user, form });
    await user.type(field(form, strings.heartbeatCredentialsClientIdLabel), 'id1');
    await user.type(field(form, strings.heartbeatCredentialsClientSecretLabel), 'topsecret1');
    await user.click(submit(form));

    const alert = await within(form).findByRole('alert');
    expect(alert).toHaveTextContent('invalid probe.url');
    expect(form).not.toHaveTextContent('topsecret1');
    expect(field(form, strings.heartbeatProbeUrlLabel).value).toBe('https://host.example/health');
    expect(field(form, strings.heartbeatCredentialsClientSecretLabel).value).toBe('topsecret1');
  });

  it('locks the kind radios while the save is in flight', async () => {
    let release: (value: HeartbeatCheck) => void = () => undefined;
    const createHeartbeat = vi.fn().mockReturnValue(
      new Promise<HeartbeatCheck>((resolve) => {
        release = resolve;
      }),
    );
    const { user, form } = await openAddForm(buildClient({ createHeartbeat }));
    await chooseProbe({ user, form });
    await fillCommon({ user, form });
    await fillProbe({ user, form });
    await user.click(submit(form));
    await waitFor(() => expect(createHeartbeat).toHaveBeenCalledTimes(1));

    expect(radio(form, strings.heartbeatKindPush)).toHaveAttribute('aria-disabled', 'true');
    await user.click(radio(form, strings.heartbeatKindPush));
    expect(radio(form, strings.heartbeatKindProbe)).toBeChecked();
    expect(radio(form, strings.heartbeatKindPush)).not.toBeChecked();
    expect(within(form).getByLabelText(strings.heartbeatProbeUrlLabel)).toBeInTheDocument();
    release(CREATED);
    await waitFor(() => expect(screen.queryByRole('form')).toBeNull());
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

describe('add form: outside probing toggle', () => {
  async function probeForm(client: DeliveryApiClient) {
    const opened = await openAddForm(client);
    await chooseProbe(opened);
    await fillCommon(opened);
    await fillProbe(opened);
    return opened;
  }

  it('is absent on push and starts unticked on probe', async () => {
    const { user, form } = await openAddForm(buildClient());
    expect(within(form).queryByRole('checkbox', { name: strings.heartbeatExternalToggle })).toBe(
      null,
    );
    await chooseProbe({ user, form });
    expect(externalToggle(form)).not.toBeChecked();
  });

  it('sends external true when ticked and no key when unticked', async () => {
    const client = buildClient();
    const { user, form } = await probeForm(client);
    await user.click(externalToggle(form));
    await user.click(submit(form));
    await waitFor(() => expect(client.createHeartbeat).toHaveBeenCalledTimes(1));
    expect(lastCreate(client)).toMatchObject({ kind: 'probe', probe: { external: true } });

    cleanup();
    const plain = buildClient();
    const second = await probeForm(plain);
    await second.user.click(submit(second.form));
    await waitFor(() => expect(plain.createHeartbeat).toHaveBeenCalledTimes(1));
    const sent = lastCreate(plain);
    expect(sent.kind === 'probe' && 'external' in sent.probe).toBe(false);
  });

  it('resets when switching to push and back', async () => {
    const { user, form } = await openAddForm(buildClient());
    await chooseProbe({ user, form });
    await user.click(externalToggle(form));
    expect(externalToggle(form)).toBeChecked();
    await user.click(radio(form, strings.heartbeatKindPush));
    await chooseProbe({ user, form });
    expect(externalToggle(form)).not.toBeChecked();
  });

  it('becomes unavailable once a credential is typed, with the reason described', async () => {
    const { user, form } = await openAddForm(buildClient());
    await chooseProbe({ user, form });
    await user.type(field(form, strings.heartbeatCredentialsClientIdLabel), 'id1');
    const toggle = externalToggle(form);
    expect(toggle).toHaveAttribute('aria-disabled', 'true');
    expect(describedTexts(toggle)[0]).toBe(strings.heartbeatExternalUnavailable);
    await user.click(toggle);
    expect(toggle).not.toBeChecked();
  });

  it('locks the credentials while ticked', async () => {
    const { user, form } = await openAddForm(buildClient());
    await chooseProbe({ user, form });
    await user.click(externalToggle(form));
    const clientId = field(form, strings.heartbeatCredentialsClientIdLabel);
    expect(clientId).toHaveAttribute('readonly');
    expect(clientId).toHaveAttribute('aria-disabled', 'true');
    expect(describedTexts(clientId)).toContain(strings.probeCredentialsLockedByExternal);
    await user.type(clientId, 'abc');
    expect(clientId.value).toBe('');
    await user.click(externalToggle(form));
    expect(clientId).not.toHaveAttribute('readonly');
  });

  it('is described by the hint and the Access note, reason first when shown', async () => {
    const { user, form } = await openAddForm(buildClient());
    await chooseProbe({ user, form });
    expect(describedTexts(externalToggle(form))).toEqual([
      strings.heartbeatExternalHint,
      strings.heartbeatExternalAccessNote,
    ]);
    await user.type(field(form, strings.heartbeatCredentialsClientSecretLabel), 's');
    expect(describedTexts(externalToggle(form))).toEqual([
      strings.heartbeatExternalUnavailable,
      strings.heartbeatExternalHint,
      strings.heartbeatExternalAccessNote,
    ]);
  });

  it('is reachable by Tab and toggled by Space', async () => {
    const { user, form } = await openAddForm(buildClient());
    await chooseProbe({ user, form });
    externalToggle(form).focus();
    expect(externalToggle(form)).toHaveFocus();
    await user.keyboard(' ');
    expect(externalToggle(form)).toBeChecked();
    await user.keyboard(' ');
    expect(externalToggle(form)).not.toBeChecked();
    field(form, strings.heartbeatProbeTimeoutLabel).focus();
    await user.tab();
    expect(externalToggle(form)).toHaveFocus();
  });

  it('ignores clicks while the save is in flight and sends one request', async () => {
    let release: (value: HeartbeatCheck) => void = () => undefined;
    const createHeartbeat = vi.fn().mockReturnValue(
      new Promise<HeartbeatCheck>((resolve) => {
        release = resolve;
      }),
    );
    const { user, form } = await probeForm(buildClient({ createHeartbeat }));
    await user.click(externalToggle(form));
    await user.click(submit(form));
    await waitFor(() => expect(createHeartbeat).toHaveBeenCalledTimes(1));
    const pending = within(form).getByRole('button', { name: strings.addingHeartbeat });
    await user.click(externalToggle(form));
    expect(externalToggle(form)).toBeChecked();
    await user.click(pending);
    await user.type(field(form, strings.heartbeatProbeUrlLabel), '{Enter}');
    expect(createHeartbeat).toHaveBeenCalledTimes(1);
    release(CREATED);
    await waitFor(() => expect(screen.queryByRole('form')).toBeNull());
  });
});

function accessToggle(form: HTMLElement): HTMLInputElement {
  return within(form).getByRole('checkbox', {
    name: strings.heartbeatAccessToggle,
  }) as HTMLInputElement;
}

function accessStatus(): HTMLElement {
  const element = document.getElementById('heartbeat-new-cf-access-status');
  if (element === null) {
    throw new Error('access status line not found');
  }
  return element;
}

function accessPreview(): HTMLElement | null {
  return document.getElementById('heartbeat-new-cf-access-preview');
}

describe('add form: Cloudflare Access toggle', () => {
  const HOST_PREVIEW = strings.heartbeatAccessHostPreview({ host: 'host.example' });

  async function probeForm(client: DeliveryApiClient) {
    const opened = await openAddForm(client);
    await chooseProbe(opened);
    await fillCommon(opened);
    await fillProbe(opened);
    return opened;
  }

  async function replaceUrl({ user, form, text }: { user: User; form: HTMLElement; text: string }) {
    const input = field(form, strings.heartbeatProbeUrlLabel);
    await user.clear(input);
    if (text !== '') {
      await user.type(input, text);
    }
  }

  it('is absent on push and present on probe, closed steps expand on click', async () => {
    const { user, form } = await openAddForm(buildClient());
    expect(
      within(form).queryAllByRole('checkbox', { name: strings.heartbeatAccessToggle }).length,
    ).toBe(0);
    await chooseProbe({ user, form });
    expect(accessToggle(form)).not.toBeChecked();
    const details = form.querySelector('details');
    expect(form.querySelectorAll('details').length).toBe(1);
    expect(details).not.toHaveAttribute('open');
    await user.click(within(form).getByText(strings.accessHostsStepsSummary));
    expect(details).toHaveAttribute('open');
  });

  it('ticking forces outside probing on and locks the existing toggle with the reason first', async () => {
    const { user, form } = await probeForm(buildClient());
    await user.click(accessToggle(form));
    expect(accessToggle(form)).toBeChecked();
    expect(externalToggle(form)).toBeChecked();
    expect(externalToggle(form)).toHaveAttribute('aria-disabled', 'true');
    expect(describedTexts(externalToggle(form))).toEqual([
      strings.heartbeatExternalForcedByAccess,
      strings.heartbeatExternalHint,
      strings.heartbeatExternalAccessNote,
    ]);
    await user.click(externalToggle(form));
    expect(externalToggle(form)).toBeChecked();
    externalToggle(form).focus();
    await user.keyboard(' ');
    expect(externalToggle(form)).toBeChecked();
  });

  it('shows a visible preview following keystrokes while the hidden status line updates only on tick and blur', async () => {
    const { user, form } = await probeForm(buildClient());
    expect(accessStatus()).toHaveAttribute('role', 'status');
    expect(accessStatus()).toHaveClass('visually-hidden');
    expect(accessStatus()).toBeEmptyDOMElement();
    await user.click(accessToggle(form));
    expect(accessPreview()).toHaveTextContent(HOST_PREVIEW);
    expect(accessPreview()).toHaveAttribute('aria-hidden', 'true');
    expect(describedTexts(accessToggle(form))).toContain(HOST_PREVIEW);
    expect(accessStatus()).toHaveTextContent(
      `${HOST_PREVIEW} ${strings.heartbeatExternalForcedByAccess}`,
    );
    await replaceUrl({ user, form, text: 'https://other.example/x' });
    expect(accessPreview()).toHaveTextContent(
      strings.heartbeatAccessHostPreview({ host: 'other.example' }),
    );
    expect(accessStatus()).toHaveTextContent(
      `${HOST_PREVIEW} ${strings.heartbeatExternalForcedByAccess}`,
    );
    await user.tab();
    expect(accessStatus()).toHaveTextContent(
      strings.heartbeatAccessHostPreview({ host: 'other.example' }),
    );
    expect(accessStatus()).not.toHaveTextContent(strings.heartbeatExternalForcedByAccess);
  });

  it.each([
    ['http scheme', 'http://host.example/x'],
    ['non-default port', 'https://host.example:8443/x'],
    ['an IP', 'https://10.0.0.1/x'],
  ])('is blocked for %s with the reason described', async (_label, url) => {
    const { user, form } = await openAddForm(buildClient());
    await chooseProbe({ user, form });
    await user.type(field(form, strings.heartbeatProbeUrlLabel), url);
    const toggle = accessToggle(form);
    expect(toggle).toHaveAttribute('aria-disabled', 'true');
    expect(describedTexts(toggle)[0]).toBe(strings.heartbeatAccessUnavailableUrl);
    expect(accessPreview() === null).toBe(true);
    await user.click(toggle);
    expect(toggle).not.toBeChecked();
    expect(externalToggle(form)).not.toBeChecked();
  });

  it('is blocked with an empty URL and with typed credentials', async () => {
    const { user, form } = await openAddForm(buildClient());
    await chooseProbe({ user, form });
    expect(accessToggle(form)).toHaveAttribute('aria-disabled', 'true');
    expect(describedTexts(accessToggle(form))[0]).toBe(strings.heartbeatAccessEnterUrl);
    await fillProbe({ user, form });
    expect(accessToggle(form)).not.toHaveAttribute('aria-disabled');
    await user.type(field(form, strings.heartbeatCredentialsClientIdLabel), 'id1');
    expect(accessToggle(form)).toHaveAttribute('aria-disabled', 'true');
    expect(describedTexts(accessToggle(form))[0]).toBe(strings.heartbeatExternalUnavailable);
    await user.click(accessToggle(form));
    expect(accessToggle(form)).not.toBeChecked();
  });

  it('ticked then invalid keeps the box ticked, marks it invalid and refuses submit', async () => {
    const client = buildClient();
    const { user, form } = await probeForm(client);
    await user.click(accessToggle(form));
    const before = accessStatus().textContent;
    await replaceUrl({ user, form, text: 'http://x.example' });
    expect(accessToggle(form)).toBeChecked();
    expect(accessToggle(form)).toHaveAttribute('aria-invalid', 'true');
    expect(describedTexts(accessToggle(form))).toEqual([
      strings.heartbeatAccessUnavailableUrl,
      strings.heartbeatAccessHint,
    ]);
    expect(accessPreview() === null).toBe(true);
    expect(externalToggle(form)).toBeChecked();
    expect(accessStatus().textContent).toBe(before);
    await user.tab();
    expect(accessStatus()).toHaveTextContent(strings.heartbeatAccessUnavailableUrl);
    await user.click(submit(form));
    expect(client.createHeartbeat).not.toHaveBeenCalled();
    expect(client.registerAccessHost).not.toHaveBeenCalled();
    expect(field(form, strings.heartbeatProbeUrlLabel)).toHaveAttribute('aria-invalid', 'true');
  });

  it('submit with the URL cleared sets the enter-URL error', async () => {
    const client = buildClient();
    const { user, form } = await probeForm(client);
    await user.click(accessToggle(form));
    await replaceUrl({ user, form, text: '' });
    await user.click(submit(form));
    expect(client.createHeartbeat).not.toHaveBeenCalled();
    expect(document.getElementById('heartbeat-probe-url-new-error')).toHaveTextContent(
      strings.heartbeatAccessEnterUrl,
    );
    expect(field(form, strings.heartbeatProbeUrlLabel)).toHaveFocus();
  });

  it('registers once with the host and sends external true with no accessHost key', async () => {
    const client = buildClient();
    const { user, form } = await probeForm(client);
    await user.click(accessToggle(form));
    await user.click(submit(form));
    await waitFor(() => expect(client.createHeartbeat).toHaveBeenCalledTimes(1));
    expect(client.registerAccessHost).toHaveBeenCalledTimes(1);
    expect(client.registerAccessHost).toHaveBeenCalledWith({ host: 'host.example' });
    const sent = lastCreate(client);
    expect(sent).toMatchObject({ kind: 'probe', probe: { external: true } });
    expect('accessHost' in sent).toBe(false);
  });

  it('tick then untick restores outside probing and registers nothing', async () => {
    const client = buildClient();
    const { user, form } = await probeForm(client);
    await user.click(accessToggle(form));
    await user.click(accessToggle(form));
    expect(externalToggle(form)).not.toBeChecked();
    expect(externalToggle(form)).not.toHaveAttribute('aria-disabled');
    expect(accessStatus()).toBeEmptyDOMElement();
    await user.click(submit(form));
    await waitFor(() => expect(client.createHeartbeat).toHaveBeenCalledTimes(1));
    expect(client.registerAccessHost).not.toHaveBeenCalled();
    const sent = lastCreate(client);
    expect(sent.kind === 'probe' && 'external' in sent.probe).toBe(false);
  });

  it('keeps outside probing ticked when it was ticked before the Access tick', async () => {
    const { user, form } = await probeForm(buildClient());
    await user.click(externalToggle(form));
    await user.click(accessToggle(form));
    await user.click(accessToggle(form));
    expect(externalToggle(form)).toBeChecked();
  });

  it('resets when switching to push and back', async () => {
    const { user, form } = await probeForm(buildClient());
    await user.click(accessToggle(form));
    await user.click(radio(form, strings.heartbeatKindPush));
    await chooseProbe({ user, form });
    expect(accessToggle(form)).not.toBeChecked();
    expect(externalToggle(form)).not.toBeChecked();
    expect(accessStatus()).toBeEmptyDOMElement();
  });

  it('keeps the existing toggle described-by list and Tab order, new box after it', async () => {
    const { user, form } = await openAddForm(buildClient());
    await chooseProbe({ user, form });
    expect(describedTexts(externalToggle(form))).toEqual([
      strings.heartbeatExternalHint,
      strings.heartbeatExternalAccessNote,
    ]);
    field(form, strings.heartbeatProbeTimeoutLabel).focus();
    await user.tab();
    expect(externalToggle(form)).toHaveFocus();
    await user.tab();
    expect(accessToggle(form)).toHaveFocus();
  });

  it('Space ticks when available, not when blocked, and unticks even when blocked', async () => {
    const { user, form } = await probeForm(buildClient());
    accessToggle(form).focus();
    await user.keyboard(' ');
    expect(accessToggle(form)).toBeChecked();
    await replaceUrl({ user, form, text: 'http://x.example' });
    accessToggle(form).focus();
    await user.keyboard(' ');
    expect(accessToggle(form)).not.toBeChecked();
    await user.keyboard(' ');
    expect(accessToggle(form)).not.toBeChecked();
  });

  it('is aria-disabled while a submit is in flight', async () => {
    let release: (value: HeartbeatCheck) => void = () => undefined;
    const createHeartbeat = vi.fn().mockReturnValue(
      new Promise<HeartbeatCheck>((resolve) => {
        release = resolve;
      }),
    );
    const { user, form } = await probeForm(buildClient({ createHeartbeat }));
    await user.click(accessToggle(form));
    await user.click(submit(form));
    await waitFor(() => expect(createHeartbeat).toHaveBeenCalledTimes(1));
    expect(accessToggle(form)).toHaveAttribute('aria-disabled', 'true');
    await user.click(accessToggle(form));
    expect(accessToggle(form)).toBeChecked();
    release(CREATED);
    await waitFor(() => expect(screen.queryByRole('form')).toBeNull());
  });
});
