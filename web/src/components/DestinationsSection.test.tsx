import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../api/client';
import type { DeliveryApiClient, DestinationSummary } from '../api/deliveryClient';
import { useDestinations } from '../hooks/useDestinations';
import { strings } from '../strings';
import { chooseRowAction, findRowKebab, openRowMenu } from '../test-row-menu';
import { useTimeZone } from '../test-timezone';
import { setCompactViewport } from '../test-viewport';
import { DestinationsSection } from './DestinationsSection';

afterEach(() => {
  cleanup();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function buildDestination(
  overrides: Partial<DestinationSummary> & { name: string },
): DestinationSummary {
  return {
    type: 'ntfy',
    enabled: true,
    disabledReason: null,
    config: { topic: 'family_alerts' },
    secrets: {},
    ownerKind: 'operator',
    ownerAppId: null,
    createdAt: '2026-10-01T00:00:00Z',
    updatedAt: '2026-10-01T00:00:00Z',
    id: 1,
    state: 'active',
    pending: false,
    kind: 'business',
    filledBy: 'operator',
    disabledBy: null,
    lastChangedBy: 'operator',
    waitingCount: 0,
    oldestWaitingAt: null,
    fingerprint: null,
    sharedWith: null,
    sharedApps: [],
    manifestForm: null,
    lastChangedAt: '2026-10-01T00:00:00Z',
    ...overrides,
  };
}

function buildWebhook(
  overrides: Partial<DestinationSummary> = {},
  name = 'chores_hook',
): DestinationSummary {
  return buildDestination({
    name,
    type: 'webhook',
    config: {},
    secrets: { url: 'https://chores.4irl.app/****', signing_secret: '****' },
    ...overrides,
  });
}

function buildClient(overrides: Partial<DeliveryApiClient> = {}): DeliveryApiClient {
  return {
    getReadiness: vi.fn(),
    listDestinations: vi.fn().mockResolvedValue([]),
    getDestination: vi.fn(),
    createDestination: vi.fn(),
    updateDestination: vi.fn().mockResolvedValue(undefined),
    deleteDestination: vi.fn().mockResolvedValue(undefined),
    addDestinationSharedApp: vi.fn(),
    removeDestinationSharedApp: vi.fn(),
    rotateSecret: vi.fn(),
    listUrlSuggestions: vi.fn().mockResolvedValue([]),
    copyDestinationUrl: vi.fn(),
    sendTest: vi.fn(),
    listRoutes: vi.fn().mockResolvedValue([]),
    createRoute: vi.fn(),
    updateRoute: vi.fn(),
    deleteRoute: vi.fn().mockResolvedValue(undefined),
    listDeliveries: vi.fn().mockResolvedValue({ deliveries: [], parkedTtlDays: null }),
    listAttempts: vi.fn().mockResolvedValue([]),
    replayDelivery: vi.fn(),
    listScheduledMessages: vi.fn().mockResolvedValue({ items: [], total: 0 }),
    cancelScheduledMessage: vi.fn(),
    listHeartbeats: vi.fn().mockResolvedValue([]),
    createHeartbeat: vi.fn(),
    updateHeartbeat: vi.fn(),
    deleteHeartbeat: vi.fn(),
    pauseHeartbeat: vi.fn(),
    resumeHeartbeat: vi.fn(),
    listAccessHosts: vi.fn().mockResolvedValue([]),
    registerAccessHost: vi.fn(),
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

/** Owns `useDestinations` the way App does, since the section receives the shared list as props. */
function SectionHost({
  client,
  refreshSignal = 0,
}: {
  client: DeliveryApiClient;
  refreshSignal?: number;
}) {
  const destinations = useDestinations({ client, enabled: true, started: true, refreshSignal });
  return (
    <DestinationsSection
      client={client}
      state={destinations.state}
      errorMessage={destinations.errorMessage}
      reload={destinations.reload}
      latestDestinations={destinations.latestDestinations}
    />
  );
}

function renderSection(client: DeliveryApiClient) {
  return render(<SectionHost client={client} />);
}

function kebabOf(row: string) {
  return screen.getByRole('button', { name: `Actions for ${row}` });
}

function button(name: string) {
  return screen.getByRole('button', { name });
}

describe('DestinationsSection states', () => {
  it('shows loading, then the empty state', async () => {
    renderSection(buildClient());

    expect(screen.getByText(strings.destinationsLoading)).toBeInTheDocument();
    expect(await screen.findByText(strings.destinationsEmpty)).toBeInTheDocument();
  });

  it('labels the main table with an All destinations heading only once destinations exist', async () => {
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([buildDestination({ name: 'ops' })]),
    });
    renderSection(client);

    expect(screen.queryByRole('heading', { name: strings.allDestinationsHeading })).toBeNull();
    const heading = await screen.findByRole('heading', { name: strings.allDestinationsHeading });
    const table = document.querySelector('.destinations__table');
    expect(table).not.toBeNull();
    // The heading sits before the table in document order.
    expect(
      (heading.compareDocumentPosition(table as Element) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
    ).toBe(true);
  });

  it('shows no All destinations heading for an empty list', async () => {
    renderSection(buildClient());

    await screen.findByText(strings.destinationsEmpty);
    expect(screen.queryByRole('heading', { name: strings.allDestinationsHeading })).toBeNull();
  });

  it('shows a load error in the section', async () => {
    const client = buildClient({
      listDestinations: vi.fn().mockRejectedValue(new ApiError({ status: 502, message: 'bad gw' })),
    });
    renderSection(client);

    expect(await screen.findByRole('alert')).toHaveTextContent('bad gw');
  });

  it('renders targets, types, status pills and the disabled reason', async () => {
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([
        buildDestination({
          name: 'ops_discord',
          type: 'discord',
          config: {},
          secrets: { webhook_url: 'https://discord.com/****' },
        }),
        buildDestination({ name: 'family_ntfy' }),
        buildWebhook({
          enabled: false,
          disabledReason: 'gone: receiver returned 410',
        }),
      ]),
    });
    renderSection(client);

    expect(await screen.findByText('Discord', { selector: 'td' })).toBeInTheDocument();
    expect(screen.getByText('ntfy · topic: family_alerts')).toBeInTheDocument();
    expect(screen.getByText('Webhook · chores.4irl.app')).toBeInTheDocument();
    expect(screen.queryByText('https://discord.com/****')).not.toBeInTheDocument();
    expect(screen.queryByText('https://chores.4irl.app/****')).not.toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: strings.columnDestType })).toBeNull();
    expect(screen.getByText('gone: receiver returned 410')).toBeInTheDocument();
    expect(screen.getAllByText(strings.destinationEnabled)).toHaveLength(2);
    expect(screen.getAllByText(strings.destinationDisabled)).toHaveLength(1);
  });
});

const HASH_A = 'a1b2c3d4';
const HASH_B = '0badf00d';

function allDestinationsTable(): HTMLElement {
  const table = document.querySelector<HTMLElement>(
    '[aria-labelledby="destinations-heading"][role="group"] table',
  );
  if (table === null) {
    throw new Error('no all-destinations table');
  }
  return table;
}

function rowOf(name: string): HTMLElement {
  const row = within(allDestinationsTable())
    .getByText(name, { selector: 'td.destinations__name' })
    .closest('tr');
  if (row === null) {
    throw new Error(`no row for ${name}`);
  }
  return row;
}

function sharedRows(): DestinationSummary[] {
  return [
    buildWebhook(
      {
        fingerprint: HASH_A,
        sharedWith: [
          { name: 'beta_hook', source: 'destination', enabled: true },
          { name: 'Ann laptop', source: 'personal', enabled: true },
          { name: 'old_hook', source: 'destination', enabled: false },
        ],
      },
      'alpha_hook',
    ),
    buildWebhook({ fingerprint: HASH_B, sharedWith: [] }, 'solo_hook'),
    buildWebhook({ fingerprint: HASH_B, sharedWith: null }, 'lookup_failed'),
    buildDestination({ name: 'family_ntfy' }),
    buildDestination({
      name: 'pending_discord',
      type: 'discord',
      config: {},
      secrets: {},
      pending: true,
      state: 'pending',
      filledBy: null,
    }),
    buildDestination({
      name: 'broken_hook',
      type: 'webhook',
      config: {},
      secrets: { error: '****' },
    }),
  ];
}

describe('fingerprint and shared with', () => {
  it('wraps a personal sharer name in its own name element', async () => {
    renderSection(buildClient({ listDestinations: vi.fn().mockResolvedValue(sharedRows()) }));
    await screen.findByText('alpha_hook');
    const names = Array.from(
      allDestinationsTable().querySelectorAll('.destinations__shared-name'),
      (element) => element.textContent ?? '',
    );
    expect(names.includes('Ann laptop')).toBe(true);
  });

  it('shows the wide header order and the hint after the head row', async () => {
    renderSection(buildClient({ listDestinations: vi.fn().mockResolvedValue(sharedRows()) }));
    await screen.findByText('alpha_hook');

    const titles = within(allDestinationsTable())
      .getAllByRole('columnheader')
      .map((header) => header.textContent ?? '');
    expect(titles.slice(0, 8)).toEqual([
      strings.columnDestName,
      strings.columnOwner,
      strings.columnDestAlsoUsableBy,
      strings.columnDestKind,
      strings.columnDestTarget,
      strings.columnDestFingerprint,
      strings.columnDestSharedWith,
      strings.columnDestStatus,
    ]);
    const hint = screen.getByText(strings.destinationsFingerprintHint);
    expect(hint.id).toBe('destinations-fingerprint-hint');
    expect(hint.previousElementSibling?.className).toBe('destinations__head');
    const scroll = allDestinationsTable().closest('.destinations__scroll');
    expect(scroll?.getAttribute('aria-describedby')).toBe(hint.id);
  });

  it('gives no header or cell the spare-width fill class, so no column takes the spare width', async () => {
    renderSection(buildClient({ listDestinations: vi.fn().mockResolvedValue(sharedRows()) }));
    await screen.findByText('alpha_hook');

    const table = allDestinationsTable();
    expect(within(table).getAllByRole('columnheader').length).toBeGreaterThan(0);
    expect(table.querySelectorAll('.admin-table__fill').length).toBe(0);
  });

  it('renders each fingerprint and shared-with state', async () => {
    renderSection(buildClient({ listDestinations: vi.fn().mockResolvedValue(sharedRows()) }));
    await screen.findByText('alpha_hook');

    const alpha = within(rowOf('alpha_hook'));
    expect(alpha.getByText(HASH_A)).toBeInTheDocument();
    const items = alpha.getAllByRole('listitem').map((item) => item.textContent ?? '');
    expect(items).toEqual(['beta_hook', 'Ann laptoppersonal', 'old_hookdisabled']);

    const solo = within(rowOf('solo_hook'));
    expect(solo.getByText(HASH_B)).toBeInTheDocument();
    expect(solo.getByText(strings.destinationNotShared)).toBeInTheDocument();

    const failed = within(rowOf('lookup_failed'));
    expect(failed.getByText(HASH_B)).toBeInTheDocument();
    expect(failed.getByText(strings.destinationSharedUnavailable)).toBeInTheDocument();
    expect(failed.queryByText(strings.destinationNotShared)).toBeNull();

    expect(within(rowOf('family_ntfy')).getAllByText(strings.destinationNoUrl)).toHaveLength(2);
    const pending = within(rowOf('pending_discord'));
    expect(pending.getAllByText(strings.destinationNoUrl)).toHaveLength(2);
    expect(pending.getByText(strings.destinationWaitingForUrl)).toHaveAttribute(
      'id',
      'dest-pending-pending_discord',
    );
    const broken = within(rowOf('broken_hook'));
    expect(broken.getAllByText(strings.destinationSharedUnavailable)).toHaveLength(2);
    expect(broken.getByText(strings.destinationSecretsUnreadable)).toBeInTheDocument();
  });

  it('renders two personal sharers with the same label without duplicate-key errors', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    renderSection(
      buildClient({
        listDestinations: vi.fn().mockResolvedValue([
          buildWebhook(
            {
              fingerprint: HASH_A,
              sharedWith: [
                { name: 'Ann laptop', source: 'personal', enabled: true },
                { name: 'Ann laptop', source: 'personal', enabled: true },
              ],
            },
            'dup_hook',
          ),
        ]),
      }),
    );
    await screen.findByText('dup_hook');

    expect(within(rowOf('dup_hook')).getAllByRole('listitem')).toHaveLength(2);
    expect(errorSpy.mock.calls.length).toBe(0);
    errorSpy.mockRestore();
  });

  it('treats a mutation response as no data: the row keeps the reloaded list values', async () => {
    const user = userEvent.setup();
    const rows = sharedRows();
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue(rows),
      updateDestination: vi
        .fn()
        .mockResolvedValue({ ...rows[0], fingerprint: null, sharedWith: null }),
    });
    renderSection(client);
    await screen.findByText('alpha_hook');

    await chooseRowAction({ user, row: 'alpha_hook', name: 'Disable alpha_hook' });
    await user.click(button('Confirm disable alpha_hook'));
    await waitFor(() => expect(client.listDestinations).toHaveBeenCalledTimes(2));

    const alpha = within(rowOf('alpha_hook'));
    expect(alpha.getByText(HASH_A)).toBeInTheDocument();
    expect(alpha.getAllByRole('listitem')).toHaveLength(3);
  });

  it('reads Unavailable on every row after a failed reload until a reload succeeds', async () => {
    const user = userEvent.setup();
    const listDestinations = vi
      .fn()
      .mockResolvedValueOnce(sharedRows())
      .mockRejectedValueOnce(new ApiError({ status: 502, message: 'bad gw' }))
      .mockResolvedValue(sharedRows());
    renderSection(buildClient({ listDestinations }));
    await screen.findByText('alpha_hook');

    await chooseRowAction({ user, row: 'alpha_hook', name: 'Disable alpha_hook' });
    await user.click(button('Confirm disable alpha_hook'));
    await waitFor(() => expect(listDestinations).toHaveBeenCalledTimes(2));
    await screen.findByRole('alert');

    const stale = within(rowOf('alpha_hook'));
    expect(stale.queryByText(HASH_A)).toBeNull();
    expect(stale.queryAllByRole('listitem')).toHaveLength(0);
    expect(stale.getAllByText(strings.destinationSharedUnavailable)).toHaveLength(2);
    expect(
      within(rowOf('solo_hook')).getAllByText(strings.destinationSharedUnavailable),
    ).toHaveLength(2);
    expect(within(rowOf('solo_hook')).queryByText(strings.destinationNotShared)).toBeNull();

    await chooseRowAction({ user, row: 'alpha_hook', name: 'Disable alpha_hook' });
    await user.click(button('Confirm disable alpha_hook'));
    await waitFor(() => expect(within(rowOf('alpha_hook')).getByText(HASH_A)).toBeInTheDocument());
    expect(within(rowOf('alpha_hook')).getAllByRole('listitem')).toHaveLength(3);
  });
});

describe('pending target and change history', () => {
  it('shows Waiting for a URL instead of a blank target and blocks Test', async () => {
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([
        buildDestination({
          name: 'ops_discord',
          type: 'discord',
          config: {},
          secrets: {},
          pending: true,
          state: 'pending',
          filledBy: null,
        }),
      ]),
    });
    renderSection(client);

    // The Waiting section's heading carries the same words: the pill is the span.
    expect(
      await screen.findByText(strings.destinationWaitingForUrl, { selector: 'span' }),
    ).toBeInTheDocument();
    await openRowMenu({ user, row: 'ops_discord' });
    const trigger = screen.getByRole('menuitem', { name: 'Send test to ops_discord' });
    expect(trigger).toHaveAttribute('aria-disabled', 'true');
    expect(trigger).toHaveAccessibleDescription(strings.destinationWaitingForUrl);
    await user.click(trigger);
    expect(client.sendTest).not.toHaveBeenCalled();
  });

  it('shows who last changed the row, with an accessible absolute time', async () => {
    const client = buildClient({
      listDestinations: vi
        .fn()
        .mockResolvedValue([buildDestination({ name: 'ops', lastChangedBy: 'app' })]),
    });
    renderSection(client);

    const time = await screen.findByText(/Last changed by app/);
    expect(time.tagName).toBe('TIME');
    expect(time.getAttribute('datetime')).toBe('2026-10-01T00:00:00Z');
    expect(time.getAttribute('title')).toContain('2026');
    expect(screen.queryByText(new RegExp(strings.destinationUrlSetByApp))).toBeNull();
  });

  it('marks a URL the app set', async () => {
    const client = buildClient({
      listDestinations: vi
        .fn()
        .mockResolvedValue([buildDestination({ name: 'ops', filledBy: 'app' })]),
    });
    renderSection(client);

    expect(
      await screen.findByText(new RegExp(`^${strings.destinationUrlSetByApp}`)),
    ).toBeInTheDocument();
  });

  it.each([
    ['app', 'Disabled by app'],
    ['operator', 'Disabled by operator'],
    ['system', 'Disabled by system'],
    [null, 'Disabled by unknown'],
  ] as const)('says who disabled the row: %s', async (disabledBy, expected) => {
    const client = buildClient({
      listDestinations: vi
        .fn()
        .mockResolvedValue([buildDestination({ name: 'ops', enabled: false, disabledBy })]),
    });
    renderSection(client);

    expect(await screen.findByText(expected)).toBeInTheDocument();
  });

  it('reads unknown for an unrecognised last-changed actor', async () => {
    const client = buildClient({
      listDestinations: vi
        .fn()
        .mockResolvedValue([buildDestination({ name: 'ops', lastChangedBy: null })]),
    });
    renderSection(client);

    expect(await screen.findByText(/Last changed by unknown/)).toBeInTheDocument();
  });

  it('shows Disabled by operator after a disable reload and removes it after enabling', async () => {
    const user = userEvent.setup();
    const listDestinations = vi
      .fn()
      .mockResolvedValueOnce([buildDestination({ name: 'ops' })])
      .mockResolvedValueOnce([
        buildDestination({ name: 'ops', enabled: false, disabledBy: 'operator' }),
      ])
      .mockResolvedValue([buildDestination({ name: 'ops' })]);
    renderSection(buildClient({ listDestinations }));

    await chooseRowAction({ user, row: 'ops', name: 'Disable ops' });
    await user.click(button('Confirm disable ops'));
    expect(await screen.findByText('Disabled by operator')).toBeInTheDocument();

    await chooseRowAction({ user, row: 'ops', name: 'Enable ops' });
    await waitFor(() => expect(screen.queryByText('Disabled by operator')).toBeNull());
  });
});

describe('send test', () => {
  it('shows the delivery state and HTTP status in a live region', async () => {
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([buildDestination({ name: 'ops' })]),
      sendTest: vi.fn().mockResolvedValue({
        messageId: 'm1',
        status: 'delivered',
        deliveries: [
          {
            id: 1,
            destination: 'ops',
            state: 'delivered',
            deadReason: null,
            attemptCount: 1,
            lastStatusCode: 204,
            nextAttemptAt: null,
            deliveredAt: null,
          },
        ],
      }),
    });
    renderSection(client);

    await chooseRowAction({ user, row: 'ops', name: 'Send test to ops' });

    const status = await screen.findByText(strings.testStateDelivered);
    expect(status.closest('[role="status"]')).toHaveTextContent('HTTP 204');
    expect(client.sendTest).toHaveBeenCalledWith({ destination: 'ops', ownerAppId: null });
  });

  it('sends an app-owned destination its test as the owning app', async () => {
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi
        .fn()
        .mockResolvedValue([
          buildDestination({ name: 'urls4irl_ops', ownerKind: 'app', ownerAppId: 'urls4irl' }),
        ]),
      sendTest: vi.fn().mockResolvedValue({ messageId: 'm1', status: 'delivered', deliveries: [] }),
    });
    renderSection(client);

    await chooseRowAction({ user, row: 'urls4irl_ops', name: 'Send test to urls4irl_ops' });

    await waitFor(() =>
      expect(client.sendTest).toHaveBeenCalledWith({
        destination: 'urls4irl_ops',
        ownerAppId: 'urls4irl',
      }),
    );
  });

  it('shows the dead reason when there is no status code', async () => {
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([buildDestination({ name: 'ops' })]),
      sendTest: vi.fn().mockResolvedValue({
        messageId: 'm1',
        status: 'dead',
        deliveries: [
          {
            id: 1,
            destination: 'ops',
            state: 'dead',
            deadReason: 'timeout',
            attemptCount: 3,
            lastStatusCode: null,
            nextAttemptAt: null,
            deliveredAt: null,
          },
        ],
      }),
    });
    renderSection(client);

    await chooseRowAction({ user, row: 'ops', name: 'Send test to ops' });

    const pill = await screen.findByText(strings.testStateDead);
    expect(pill.closest('[role="status"]')).toHaveTextContent('timeout');
  });

  it('sends no second request while a test is in flight', async () => {
    const user = userEvent.setup();
    const pending = deferred<never>();
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([buildDestination({ name: 'ops' })]),
      sendTest: vi.fn().mockReturnValue(pending.promise),
    });
    renderSection(client);

    await chooseRowAction({ user, row: 'ops', name: 'Send test to ops' });
    await openRowMenu({ user, row: 'ops' });
    const busy = screen.getByRole('menuitem', { name: strings.sendTestToSending });
    expect(busy).toHaveAttribute('aria-disabled', 'true');
    await user.click(busy);

    expect(client.sendTest).toHaveBeenCalledTimes(1);
  });

  it('cannot be triggered for a disabled destination and announces the reason', async () => {
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi
        .fn()
        .mockResolvedValue([buildWebhook({ enabled: false, disabledReason: 'gone: 410' })]),
    });
    renderSection(client);

    await openRowMenu({ user, row: 'chores_hook' });
    const trigger = screen.getByRole('menuitem', { name: 'Send test to chores_hook' });
    expect(trigger).toHaveAttribute('aria-disabled', 'true');
    expect(trigger).not.toBeDisabled();
    expect(trigger).toHaveAccessibleDescription('gone: 410');
    await user.click(trigger);

    expect(client.sendTest).not.toHaveBeenCalled();
  });

  it('shows a server error message instead of swallowing it', async () => {
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([buildDestination({ name: 'ops' })]),
      sendTest: vi
        .fn()
        .mockRejectedValue(new ApiError({ status: 409, message: 'destination disabled' })),
    });
    renderSection(client);

    await chooseRowAction({ user, row: 'ops', name: 'Send test to ops' });

    expect(await screen.findByRole('alert')).toHaveTextContent('destination disabled');
  });
});

describe('enable, disable and delete', () => {
  it.each([
    { verb: 'Disable', title: strings.disableDestinationDialogTitle },
    { verb: 'Delete', title: strings.deleteDestinationDialogTitle },
  ])(
    '$verb confirms in a dialog that names the action and the destination',
    async ({ verb, title }) => {
      const user = userEvent.setup();
      const listDestinations = vi
        .fn()
        .mockResolvedValue([
          buildDestination({ name: 'ops' }),
          buildDestination({ name: 'family' }),
        ]);
      const client = buildClient({ listDestinations });
      renderSection(client);

      await chooseRowAction({ user, row: 'ops', name: `${verb} ops` });

      const dialog = screen.getByRole('dialog', { name: title });
      expect(within(dialog).getByText(strings.dialogItemDestination)).toBeInTheDocument();
      expect(within(dialog).getByText('ops')).toBeInTheDocument();
      // Cancel has initial focus and the row keeps its kebab while the dialog is open.
      const cancel = within(dialog).getByRole('button', {
        name: strings.cancelActionNamed({ subject: `${verb} ops` }),
      });
      expect(cancel).toHaveFocus();
      expect(screen.getByRole('button', { name: 'Actions for ops', hidden: true })).toBeVisible();

      await user.click(
        within(dialog).getByRole('button', { name: `Confirm ${verb.toLowerCase()} ops` }),
      );
      expect(screen.queryByRole('dialog')).toBeNull();
      const mutation = verb === 'Delete' ? client.deleteDestination : client.updateDestination;
      expect(mutation).toHaveBeenCalledTimes(1);
    },
  );

  it('Escape closes the dialog without a mutation and returns focus to the trigger', async () => {
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([buildDestination({ name: 'ops' })]),
    });
    renderSection(client);

    await chooseRowAction({ user, row: 'ops', name: 'Delete ops' });
    await user.keyboard('{Escape}');

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(await findRowKebab('ops')).toHaveFocus();
    expect(client.deleteDestination).not.toHaveBeenCalled();
  });

  it('disables with a confirm, shows the progress label and focuses Enable afterwards', async () => {
    const user = userEvent.setup();
    const update = deferred<undefined>();
    const listDestinations = vi
      .fn()
      .mockResolvedValueOnce([buildDestination({ name: 'ops' })])
      .mockResolvedValue([
        buildDestination({ name: 'ops', enabled: false, disabledReason: 'by operator' }),
      ]);
    const client = buildClient({
      listDestinations,
      updateDestination: vi.fn().mockReturnValue(update.promise),
    });
    renderSection(client);

    await chooseRowAction({ user, row: 'ops', name: 'Disable ops' });
    await user.click(button('Confirm disable ops'));

    const kebab = await findRowKebab('ops');
    expect(kebab).toHaveAttribute('aria-busy', 'true');
    expect(kebab).toHaveFocus();
    await openRowMenu({ user, row: 'ops' });
    const busy = screen.getByRole('menuitem', { name: strings.disablingDestination });
    expect(busy).toHaveAttribute('aria-disabled', 'true');
    await user.click(busy);
    expect(client.updateDestination).toHaveBeenCalledTimes(1);
    expect(client.updateDestination).toHaveBeenCalledWith({ name: 'ops', enabled: false });

    update.resolve(undefined);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Actions for ops' })).toHaveFocus(),
    );
    // One initial load plus exactly one reload for the mutation.
    expect(listDestinations).toHaveBeenCalledTimes(2);
  });

  it('enables in one click', async () => {
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi
        .fn()
        .mockResolvedValue([buildDestination({ name: 'ops', enabled: false })]),
    });
    renderSection(client);

    await chooseRowAction({ user, row: 'ops', name: 'Enable ops' });

    expect(client.updateDestination).toHaveBeenCalledWith({ name: 'ops', enabled: true });
  });

  it('deletes and moves focus to the next row, then to the heading when none remain', async () => {
    const user = userEvent.setup();
    const listDestinations = vi
      .fn()
      .mockResolvedValueOnce([
        buildDestination({ name: 'a_one' }),
        buildDestination({ name: 'b_two' }),
      ])
      .mockResolvedValueOnce([buildDestination({ name: 'b_two' })])
      .mockResolvedValue([]);
    const client = buildClient({ listDestinations });
    renderSection(client);

    await chooseRowAction({ user, row: 'a_one', name: 'Delete a_one' });
    await user.click(button('Confirm delete a_one'));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Actions for b_two' })).toHaveFocus(),
    );

    await chooseRowAction({ user, row: 'b_two', name: 'Delete b_two' });
    await user.click(button('Confirm delete b_two'));
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: strings.destinationsHeading })).toHaveFocus(),
    );
    expect(await screen.findByText(strings.destinationsEmpty)).toBeInTheDocument();
  });

  it('keeps the row and shows the server error when a destination is in use', async () => {
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([buildDestination({ name: 'ops' })]),
      deleteDestination: vi
        .fn()
        .mockRejectedValue(new ApiError({ status: 409, message: 'destination is in use' })),
    });
    renderSection(client);

    await chooseRowAction({ user, row: 'ops', name: 'Delete ops' });
    await user.click(button('Confirm delete ops'));

    expect(await screen.findByRole('alert')).toHaveTextContent('destination is in use');
    expect(await findRowKebab('ops')).toHaveAttribute('data-has-error', 'true');
    expect(await findRowKebab('ops')).toHaveFocus();
  });
});

describe('owner column', () => {
  const managedNote = strings.ownerManagedNote({ appId: 'chores4irl' });
  const managedInline = strings.ownerManagedInlineNote;

  async function renderOwned() {
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([
        buildDestination({ name: 'ops' }),
        buildDestination({
          name: 'chores4irl_hook',
          ownerKind: 'app',
          ownerAppId: 'chores4irl',
        }),
        buildDestination({ name: 'mystery', ownerKind: 'unknown', ownerAppId: null }),
      ]),
    });
    renderSection(client);
    await screen.findByText('chores4irl_hook');
    return client;
  }

  function rowOf(name: string): HTMLElement {
    const row = screen.getByText(name).closest('tr');
    if (row === null) {
      throw new Error(`row ${name} not found`);
    }
    return row;
  }

  it('has an Owner column header after Name', async () => {
    await renderOwned();

    const headers = screen.getAllByRole('columnheader').map((header) => header.textContent);
    expect(headers.slice(0, 4)).toEqual([
      strings.columnDestName,
      strings.columnOwner,
      strings.columnDestAlsoUsableBy,
      strings.columnDestKind,
    ]);
  });

  it('shows each row kind as text in a Kind cell', async () => {
    const client = buildClient({
      listDestinations: vi
        .fn()
        .mockResolvedValue([
          buildDestination({ name: 'ops', kind: 'business' }),
          buildDestination({ name: 'pulse', kind: 'health' }),
        ]),
    });
    renderSection(client);
    await screen.findByText('pulse');

    expect(within(rowOf('ops')).getAllByRole('cell')[3].textContent).toBe(
      strings.fillKindLabels.business,
    );
    expect(within(rowOf('pulse')).getAllByRole('cell')[3].textContent).toBe(
      strings.fillKindLabels.health,
    );
  });

  it('shows Operator, App · <id> and Unknown with a hidden Owner prefix, never colour alone', async () => {
    await renderOwned();

    const operatorCell = within(rowOf('ops')).getByText(strings.ownerOperator).parentElement;
    expect(operatorCell).toHaveTextContent(`${strings.ownerPrefix}${strings.ownerOperator}`);

    const appBadge = within(rowOf('chores4irl_hook'))
      .getByText('chores4irl')
      .closest('.owner-badge');
    expect(appBadge).toHaveTextContent(`${strings.ownerPrefix}${strings.ownerAppLead}chores4irl`);

    const unknownBadge = within(rowOf('mystery')).getByText(strings.ownerUnknown);
    expect(unknownBadge.parentElement).toHaveTextContent(
      `${strings.ownerPrefix}${strings.ownerUnknown}`,
    );
    expect(within(rowOf('mystery')).queryByText(strings.ownerOperator)).toBeNull();
  });

  it('notes app-owned and unknown rows only, not operator rows', async () => {
    const user = userEvent.setup();
    await renderOwned();

    // The note is the first line of the row's menu: the short form, never the long text, and
    // with no `title`. It is not repeated in the row itself.
    const managedMenu = await openRowMenu({ user, row: 'chores4irl_hook' });
    const managedLine = within(managedMenu).getByText(managedInline);
    expect(managedLine).not.toHaveAttribute('title');
    expect(within(managedMenu).queryByText(managedNote)).toBeNull();
    expect(within(rowOf('chores4irl_hook')).queryByText(managedInline)).toBeNull();
    await user.keyboard('{Escape}');

    const unknownMenu = await openRowMenu({ user, row: 'mystery' });
    expect(within(unknownMenu).getByText(strings.ownerUnknownInlineNote)).toBeInTheDocument();
    expect(within(unknownMenu).queryByText(strings.ownerUnknownNote)).toBeNull();
    await user.keyboard('{Escape}');

    const operatorMenu = await openRowMenu({ user, row: 'ops' });
    expect(within(operatorMenu).queryByText(managedInline)).toBeNull();
    expect(within(operatorMenu).queryByText(strings.ownerUnknownInlineNote)).toBeNull();
  });

  it('repeats the note as the Delete and Disable confirm notice on an app-owned row only', async () => {
    const user = userEvent.setup();
    await renderOwned();

    const cases = [
      { row: 'chores4irl_hook', trigger: 'Delete chores4irl_hook', note: managedNote },
      { row: 'chores4irl_hook', trigger: 'Disable chores4irl_hook', note: managedNote },
      // An unknown owner is never treated as safe: its confirms warn too.
      { row: 'mystery', trigger: 'Delete mystery', note: strings.ownerUnknownNote },
      { row: 'mystery', trigger: 'Disable mystery', note: strings.ownerUnknownNote },
    ];
    for (const { row, trigger, note } of cases) {
      await chooseRowAction({ user, row, name: trigger });
      expect(within(screen.getByRole('dialog')).getAllByText(note)).toHaveLength(1);
      await user.click(button(strings.cancelActionNamed({ subject: trigger })));
      expect(screen.queryByRole('dialog')).toBeNull();
    }

    // The operator's own row confirms with no notice at all.
    await chooseRowAction({ user, row: 'ops', name: 'Delete ops' });
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('button', { name: 'Confirm delete ops' })).toBeInTheDocument();
    expect(dialog.querySelector('.modal__notice')).toBeNull();
  });

  it('pins the Name column in the header and in every row, never the Actions cell', async () => {
    await renderOwned();

    const headers = screen.getAllByRole('columnheader');
    expect(headers[0]).toHaveClass('admin-table__lead');
    expect(within(rowOf('ops')).getAllByRole('cell')[0]).toHaveClass('admin-table__lead');
    expect(headers[headers.length - 1]).not.toHaveClass('admin-table__lead');
    expect(screen.getByRole('table')).toHaveClass('admin-table');
  });
});

describe('owner notes by manifest form', () => {
  const APP = 'chores4irl';

  async function renderForms() {
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([
        buildDestination({
          name: 'env_hook',
          ownerKind: 'app',
          ownerAppId: APP,
          manifestForm: 'env',
        }),
        buildDestination({
          name: 'runtime_hook',
          ownerKind: 'app',
          ownerAppId: APP,
          manifestForm: 'runtime',
        }),
        buildDestination({
          name: 'plain_hook',
          ownerKind: 'app',
          ownerAppId: APP,
          manifestForm: null,
        }),
      ]),
    });
    renderSection(client);
    await screen.findByText('env_hook');
  }

  it('shows the form note first in the menu, with the neutral tone on runtime only', async () => {
    const user = userEvent.setup();
    await renderForms();

    const cases = [
      { row: 'env_hook', text: strings.ownerManagedEnvInlineNote, neutral: false },
      { row: 'runtime_hook', text: strings.ownerManagedRuntimeInlineNote, neutral: true },
      { row: 'plain_hook', text: strings.ownerManagedInlineNote, neutral: false },
    ];
    for (const { row, text, neutral } of cases) {
      const menu = await openRowMenu({ user, row });
      const first = menu.children[0];
      expect(first.textContent).toBe(text);
      expect(first.classList.contains('row-menu__note--neutral')).toBe(neutral);
      expect(first.classList.contains('row-menu__note')).toBe(true);
      await user.keyboard('{Escape}');
    }
  });

  it('shows the form-specific Disable and Delete notices exactly once', async () => {
    const user = userEvent.setup();
    await renderForms();

    const cases = [
      {
        trigger: 'Disable env_hook',
        row: 'env_hook',
        note: strings.ownerManagedEnvNote({ appId: APP }),
      },
      {
        trigger: 'Disable runtime_hook',
        row: 'runtime_hook',
        note: strings.ownerManagedRuntimeNote({ appId: APP }),
      },
      {
        trigger: 'Delete env_hook',
        row: 'env_hook',
        note: strings.ownerManagedEnvDeleteNote({ appId: APP }),
      },
      {
        trigger: 'Delete runtime_hook',
        row: 'runtime_hook',
        note: strings.ownerManagedRuntimeDeleteNote({ appId: APP }),
      },
      {
        trigger: 'Disable plain_hook',
        row: 'plain_hook',
        note: strings.ownerManagedNote({ appId: APP }),
      },
      {
        trigger: 'Delete plain_hook',
        row: 'plain_hook',
        note: strings.ownerManagedNote({ appId: APP }),
      },
    ];
    for (const { row, trigger, note } of cases) {
      await chooseRowAction({ user, row, name: trigger });
      expect(within(screen.getByRole('dialog')).getAllByText(note)).toHaveLength(1);
      await user.click(button(strings.cancelActionNamed({ subject: trigger })));
    }
    expect(strings.ownerManagedRuntimeNote({ appId: APP })).toContain(
      'A disable made here holds; deploys skip it.',
    );
  });
});

describe('unreadable secrets', () => {
  it('offers only send-test, disable/enable and delete', async () => {
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([buildWebhook({ secrets: { error: '****' } })]),
    });
    renderSection(client);

    expect(await screen.findByText(strings.destinationSecretsUnreadable)).toBeInTheDocument();
    await openRowMenu({ user, row: 'chores_hook' });
    expect(screen.getAllByRole('menuitem').map((item) => item.getAttribute('aria-label'))).toEqual([
      'Send test to chores_hook',
      'Disable chores_hook',
      'Delete chores_hook',
    ]);
  });
});

describe('add destination', () => {
  it('focuses the name field when the form opens', async () => {
    const user = userEvent.setup();
    renderSection(buildClient());

    await user.click(await screen.findByRole('button', { name: strings.addDestinationAction }));

    expect(screen.getByLabelText(strings.destNameLabel)).toHaveFocus();
  });

  it('creates an ntfy destination with trimmed non-secret inputs', async () => {
    const user = userEvent.setup();
    const created = buildDestination({ name: 'family_ntfy' });
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValueOnce([]).mockResolvedValue([created]),
      createDestination: vi.fn().mockResolvedValue(created),
    });
    renderSection(client);

    await user.click(await screen.findByRole('button', { name: strings.addDestinationAction }));
    await user.type(screen.getByLabelText(strings.destNameLabel), ' family_ntfy ');
    await user.type(screen.getByLabelText(strings.destTopicLabel), ' family_alerts ');
    const form = screen.getByRole('region', { name: strings.addDestinationHeading });
    await user.click(within(form).getByRole('button', { name: strings.addDestinationAction }));

    await waitFor(() =>
      expect(client.createDestination).toHaveBeenCalledWith({
        name: 'family_ntfy',
        type: 'ntfy',
        kind: 'health',
        config: { topic: 'family_alerts' },
        secrets: {},
      }),
    );
    expect(await screen.findByText('ntfy · topic: family_alerts')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: strings.addDestinationHeading })).toBeNull();
  });

  it('shows a Kind select after Type with Health then Business, Health selected, described by a hint', async () => {
    const user = userEvent.setup();
    renderSection(buildClient());

    await user.click(await screen.findByRole('button', { name: strings.addDestinationAction }));

    const select = screen.getByLabelText(strings.destKindLabel);
    expect(select).toHaveValue('health');
    const labels = within(select)
      .getAllByRole('option')
      .map((option) => option.textContent);
    expect(labels).toEqual(['Health', 'Business']);
    expect(select).toHaveAccessibleDescription(strings.destKindHint);
  });

  it('sends kind business when picked, and keeps it after changing Type', async () => {
    const user = userEvent.setup();
    const created = buildDestination({ name: 'biz_hook' });
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValueOnce([]).mockResolvedValue([created]),
      createDestination: vi.fn().mockResolvedValue(created),
    });
    renderSection(client);

    await user.click(await screen.findByRole('button', { name: strings.addDestinationAction }));
    await user.type(screen.getByLabelText(strings.destNameLabel), 'biz_hook');
    await user.selectOptions(screen.getByLabelText(strings.destKindLabel), 'business');
    await user.selectOptions(screen.getByLabelText(strings.destTypeLabel), 'webhook');
    expect(screen.getByLabelText(strings.destKindLabel)).toHaveValue('business');
    await user.type(screen.getByLabelText(strings.destWebhookUrlLabel), 'https://example.com/hook');
    await user.type(screen.getByLabelText('Signing secret'), 's'.repeat(40));
    const form = screen.getByRole('region', { name: strings.addDestinationHeading });
    await user.click(within(form).getByRole('button', { name: strings.addDestinationAction }));

    await waitFor(() =>
      expect(client.createDestination).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'biz_hook', type: 'webhook', kind: 'business' }),
      ),
    );
  });

  it('shows an inline error for a bad name and for a secret with surrounding whitespace', async () => {
    const user = userEvent.setup();
    const client = buildClient();
    renderSection(client);

    await user.click(await screen.findByRole('button', { name: strings.addDestinationAction }));
    const form = screen.getByRole('region', { name: strings.addDestinationHeading });
    await user.selectOptions(screen.getByLabelText(strings.destTypeLabel), 'discord');
    await user.type(screen.getByLabelText(strings.destNameLabel), 'Bad Name');
    await user.click(within(form).getByRole('button', { name: strings.addDestinationAction }));
    expect(within(form).getByRole('alert')).toHaveTextContent(strings.invalidDestinationName);

    await user.clear(screen.getByLabelText(strings.destNameLabel));
    await user.type(screen.getByLabelText(strings.destNameLabel), 'ops_discord');
    await user.type(
      screen.getByLabelText(strings.destDiscordUrlLabel),
      ' https://discord.com/api/webhooks/1/abc',
    );
    await user.click(within(form).getByRole('button', { name: strings.addDestinationAction }));

    expect(within(form).getByRole('alert')).toHaveTextContent('leading or trailing whitespace');
    expect(client.createDestination).not.toHaveBeenCalled();
  });

  it('shows the webhook URL as plain text, keeps the signing secret masked and shows the server error inline', async () => {
    const user = userEvent.setup();
    const client = buildClient({
      createDestination: vi
        .fn()
        .mockRejectedValue(new ApiError({ status: 409, message: 'destination already exists' })),
    });
    renderSection(client);

    await user.click(await screen.findByRole('button', { name: strings.addDestinationAction }));
    const form = screen.getByRole('region', { name: strings.addDestinationHeading });
    await user.selectOptions(screen.getByLabelText(strings.destTypeLabel), 'discord');
    const url = screen.getByLabelText(strings.destDiscordUrlLabel);
    expect(url).toHaveAttribute('type', 'text');
    expect(url).toHaveAttribute('inputmode', 'url');
    expect(url).toHaveAttribute('autocomplete', 'off');
    await user.selectOptions(screen.getByLabelText(strings.destTypeLabel), 'webhook');
    const webhookUrl = screen.getByLabelText(strings.destWebhookUrlLabel);
    expect(webhookUrl).toHaveAttribute('type', 'text');
    expect(webhookUrl).toHaveAttribute('inputmode', 'url');
    expect(webhookUrl).toHaveAttribute('autocapitalize', 'none');
    expect(webhookUrl).toHaveAttribute('autocorrect', 'off');
    expect(webhookUrl).toHaveAttribute('spellcheck', 'false');
    expect(screen.getByLabelText(strings.destSigningSecretLabel)).toHaveAttribute(
      'type',
      'password',
    );
    await user.selectOptions(screen.getByLabelText(strings.destTypeLabel), 'discord');
    await user.type(screen.getByLabelText(strings.destNameLabel), 'ops_discord');
    await user.type(
      screen.getByLabelText(strings.destDiscordUrlLabel),
      'https://discord.com/api/webhooks/1/abc',
    );
    await user.click(within(form).getByRole('button', { name: strings.addDestinationAction }));

    expect(await within(form).findByRole('alert')).toHaveTextContent('destination already exists');
  });

  it('keeps the ntfy access token masked on add', async () => {
    const user = userEvent.setup();
    renderSection(buildClient());

    await user.click(await screen.findByRole('button', { name: strings.addDestinationAction }));
    const token = screen.getByLabelText(strings.destAccessTokenLabel);
    expect(token).toHaveAttribute('type', 'password');
    expect(token).toHaveAttribute('autocomplete', 'new-password');
  });

  it('keeps a generated signing secret visible, reveals it once after create and dismisses it', async () => {
    const user = userEvent.setup();
    const created = buildWebhook();
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValueOnce([]).mockResolvedValue([created]),
      createDestination: vi.fn().mockResolvedValue(created),
    });
    renderSection(client);

    await user.click(await screen.findByRole('button', { name: strings.addDestinationAction }));
    const form = screen.getByRole('region', { name: strings.addDestinationHeading });
    await user.selectOptions(screen.getByLabelText(strings.destTypeLabel), 'webhook');
    await user.type(screen.getByLabelText(strings.destNameLabel), 'chores_hook');
    await user.type(
      screen.getByLabelText(strings.destWebhookUrlLabel),
      'https://chores.4irl.app/hook',
    );
    const signing = screen.getByLabelText(strings.destSigningSecretLabel);
    expect(signing).toHaveAttribute('type', 'password');

    await user.click(screen.getByRole('button', { name: strings.destGenerateAction }));
    expect(signing).toHaveAttribute('type', 'text');
    const generated = (signing as HTMLInputElement).value;
    expect(generated).toHaveLength(43);

    await user.click(within(form).getByRole('button', { name: strings.addDestinationAction }));

    await waitFor(() =>
      expect(client.createDestination).toHaveBeenCalledWith({
        name: 'chores_hook',
        type: 'webhook',
        kind: 'health',
        config: {},
        secrets: { url: 'https://chores.4irl.app/hook', signing_secret: generated },
      }),
    );
    const secret = await screen.findByText(generated);
    expect(secret.closest('[tabindex="-1"]')).toHaveFocus();

    await user.click(button(strings.revealDismiss));
    expect(screen.queryByText(generated)).not.toBeInTheDocument();
  });

  it('rejects a typed signing secret that is too short', async () => {
    const user = userEvent.setup();
    const client = buildClient();
    renderSection(client);

    await user.click(await screen.findByRole('button', { name: strings.addDestinationAction }));
    const form = screen.getByRole('region', { name: strings.addDestinationHeading });
    await user.selectOptions(screen.getByLabelText(strings.destTypeLabel), 'webhook');
    await user.type(screen.getByLabelText(strings.destNameLabel), 'chores_hook');
    await user.type(screen.getByLabelText(strings.destWebhookUrlLabel), 'https://x.example/hook');
    await user.type(screen.getByLabelText(strings.destSigningSecretLabel), 'short');
    await user.click(within(form).getByRole('button', { name: strings.addDestinationAction }));

    expect(within(form).getByRole('alert')).toHaveTextContent(strings.invalidSigningSecret);
    expect(client.createDestination).not.toHaveBeenCalled();
  });

  it('cancel returns focus to the Add trigger', async () => {
    const user = userEvent.setup();
    renderSection(buildClient());

    await user.click(await screen.findByRole('button', { name: strings.addDestinationAction }));
    await user.click(button(strings.cancelAction));

    expect(button(strings.addDestinationAction)).toHaveFocus();
  });
});

describe('edit destination', () => {
  it('opens a dialog with the config prefilled and the first field focused', async () => {
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi
        .fn()
        .mockResolvedValue([
          buildDestination({ name: 'a_one', config: { topic: 'topic_one' } }),
          buildDestination({ name: 'b_two', config: { topic: 'topic_two' } }),
        ]),
    });
    renderSection(client);

    await openRowMenu({ user, row: 'a_one' });
    await user.click(screen.getByRole('menuitem', { name: 'Edit a_one' }));

    const dialog = screen.getByRole('dialog', {
      name: strings.editDestinationNamed({ name: 'a_one' }),
    });
    expect(dialog).toHaveAttribute('data-owner-row-attribute', 'data-destination-name');
    expect(dialog).toHaveAttribute('data-owner-row-id', 'a_one');
    const topic = within(dialog).getByLabelText(strings.destTopicLabel);
    expect(topic).toHaveValue('topic_one');
    expect(topic).toHaveFocus();
    // The row no longer grows an inline editor.
    expect(screen.getAllByLabelText(strings.destTopicLabel)).toHaveLength(1);
    expect(screen.getByRole('dialog').closest('tr')).toBeNull();
  });

  it('Close returns focus to the Edit trigger without a prompt when nothing changed', async () => {
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([buildDestination({ name: 'ops' })]),
    });
    renderSection(client);

    await chooseRowAction({ user, row: 'ops', name: 'Edit ops' });
    // The dialog's X shares the form Close button's name; the form's is the second.
    await user.click(
      within(screen.getByRole('dialog')).getAllByRole('button', {
        name: strings.closeEditAction,
      })[1],
    );

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(kebabOf('ops')).toHaveFocus();
  });

  it('asks before discarding typed edits, and treats a reverted edit as clean', async () => {
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi
        .fn()
        .mockResolvedValue([buildDestination({ name: 'ops', config: { topic: 'old_topic' } })]),
    });
    renderSection(client);

    await chooseRowAction({ user, row: 'ops', name: 'Edit ops' });
    const topic = screen.getByLabelText(strings.destTopicLabel);
    await user.type(topic, 'x');
    await user.keyboard('{Escape}');

    expect(screen.getByText(strings.discardChangesMessage)).toBeInTheDocument();
    await user.click(button(strings.keepEditing));
    expect(topic).toHaveValue('old_topicx');

    // Reverting to the baseline makes the form clean again: Escape closes with no prompt.
    await user.type(topic, '{Backspace}');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(kebabOf('ops')).toHaveFocus();
    expect(client.updateDestination).not.toHaveBeenCalled();
  });

  it('discards typed edits on Discard changes', async () => {
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([buildDestination({ name: 'ops' })]),
    });
    renderSection(client);

    await chooseRowAction({ user, row: 'ops', name: 'Edit ops' });
    await user.type(screen.getByLabelText(strings.destTopicLabel), '_x');
    await user.keyboard('{Escape}');
    await user.click(button(strings.discardChanges));

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(client.updateDestination).not.toHaveBeenCalled();
    expect(kebabOf('ops')).toHaveFocus();
  });

  it('shows a notice and disables the form when a refresh removes the edited row', async () => {
    const user = userEvent.setup();
    const listDestinations = vi
      .fn()
      .mockResolvedValueOnce([buildDestination({ name: 'ops' }), buildDestination({ name: 'zz' })])
      .mockResolvedValue([buildDestination({ name: 'zz', enabled: false })]);
    const client = buildClient({ listDestinations });
    renderSection(client);

    await chooseRowAction({ user, row: 'ops', name: 'Edit ops' });
    await chooseRowAction({ user, row: 'zz', name: 'Disable zz' });
    await user.click(button('Confirm disable zz'));

    expect(await screen.findByText(strings.editRowGone)).toBeInTheDocument();
    expect(
      within(screen.getByRole('dialog')).getByRole('button', { name: strings.closeAction }),
    ).toBeInTheDocument();
  });

  it('closes without a request on an untouched Save and focuses the Edit trigger', async () => {
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([buildDestination({ name: 'ops' })]),
    });
    renderSection(client);

    await chooseRowAction({ user, row: 'ops', name: 'Edit ops' });
    await user.click(button('Save ops'));

    expect(client.updateDestination).not.toHaveBeenCalled();
    expect(screen.queryByLabelText(strings.destTopicLabel)).not.toBeInTheDocument();
    await waitFor(() => expect(kebabOf('ops')).toHaveFocus());
  });

  it('sends only the changed config keys and non-empty secrets', async () => {
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([
        buildDestination({
          name: 'ops',
          config: { topic: 'old_topic' },
          secrets: { access_token: '****' },
        }),
      ]),
    });
    renderSection(client);

    await chooseRowAction({ user, row: 'ops', name: 'Edit ops' });
    const token = screen.getByLabelText(strings.destAccessTokenLabel);
    expect(token).toHaveAttribute('placeholder', `**** ${strings.destLeaveBlank}`);
    await user.clear(screen.getByLabelText(strings.destTopicLabel));
    await user.type(screen.getByLabelText(strings.destTopicLabel), 'new_topic');
    await user.click(button('Save ops'));

    await waitFor(() =>
      expect(client.updateDestination).toHaveBeenCalledWith({
        name: 'ops',
        config: { topic: 'new_topic' },
        secrets: undefined,
      }),
    );
    await waitFor(() => expect(kebabOf('ops')).toHaveFocus());
  });

  it('shows the webhook URL as plain text on edit while the signing secret stays masked', async () => {
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([buildWebhook()]),
    });
    renderSection(client);

    await chooseRowAction({ user, row: 'chores_hook', name: 'Edit chores_hook' });
    const url = screen.getByLabelText(strings.destWebhookUrlLabel);
    expect(url).toHaveAttribute('type', 'text');
    expect(url).toHaveAttribute('inputmode', 'url');
    expect(url).toHaveAttribute('autocomplete', 'off');
    expect(url).toHaveAttribute(
      'placeholder',
      `https://chores.4irl.app/**** ${strings.destLeaveBlank}`,
    );
    expect(screen.getByLabelText(strings.destSigningSecretLabel)).toHaveAttribute(
      'type',
      'password',
    );
  });

  it('keeps the ntfy access token masked on edit', async () => {
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi
        .fn()
        .mockResolvedValue([buildDestination({ name: 'ops', secrets: { access_token: '****' } })]),
    });
    renderSection(client);

    await chooseRowAction({ user, row: 'ops', name: 'Edit ops' });
    const token = screen.getByLabelText(strings.destAccessTokenLabel);
    expect(token).toHaveAttribute('type', 'password');
    expect(token).toHaveAttribute('autocomplete', 'new-password');
  });

  it('shows the Discord URL as plain text on edit, with no signing secret', async () => {
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([
        buildDestination({
          name: 'ops_discord',
          type: 'discord',
          config: {},
          secrets: { webhook_url: 'https://discord.com/****' },
        }),
      ]),
    });
    renderSection(client);

    await chooseRowAction({ user, row: 'ops_discord', name: 'Edit ops_discord' });
    const url = screen.getByLabelText(strings.destDiscordUrlLabel);
    expect(url).toHaveAttribute('type', 'text');
    expect(url).toHaveAttribute('inputmode', 'url');
    expect(url).toHaveAttribute('autocomplete', 'off');
    expect(url).toHaveAttribute(
      'placeholder',
      `https://discord.com/**** ${strings.destLeaveBlank}`,
    );
    expect(screen.queryByLabelText(strings.destSigningSecretLabel)).toBeNull();
  });

  it('runs the same validators on edit, including the whitespace rule', async () => {
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([buildDestination({ name: 'ops' })]),
    });
    renderSection(client);

    await chooseRowAction({ user, row: 'ops', name: 'Edit ops' });
    await user.type(screen.getByLabelText(strings.destAccessTokenLabel), ' tk_abc');
    await user.click(button('Save ops'));

    expect(await screen.findByRole('alert')).toHaveTextContent('leading or trailing whitespace');
    expect(client.updateDestination).not.toHaveBeenCalled();
  });

  it('shows a save failure inline and keeps the editor open', async () => {
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([buildDestination({ name: 'ops' })]),
      updateDestination: vi
        .fn()
        .mockRejectedValue(new ApiError({ status: 400, message: 'invalid config.topic' })),
    });
    renderSection(client);

    await chooseRowAction({ user, row: 'ops', name: 'Edit ops' });
    await user.type(screen.getByLabelText(strings.destTopicLabel), '_x');
    await user.click(button('Save ops'));

    expect(await screen.findByRole('alert')).toHaveTextContent('invalid config.topic');
    expect(screen.getByLabelText(strings.destTopicLabel)).toBeInTheDocument();
  });

  it('does not overwrite typed values when the list refreshes mid-edit', async () => {
    const user = userEvent.setup();
    const listDestinations = vi
      .fn()
      .mockResolvedValueOnce([
        buildDestination({ name: 'a_one', config: { topic: 'topic_one' } }),
        buildDestination({ name: 'b_two' }),
      ])
      .mockResolvedValue([
        buildDestination({ name: 'a_one', config: { topic: 'changed_elsewhere' } }),
        buildDestination({ name: 'b_two', enabled: false }),
      ]);
    const client = buildClient({ listDestinations });
    renderSection(client);

    await chooseRowAction({ user, row: 'a_one', name: 'Edit a_one' });
    await user.type(screen.getByLabelText(strings.destTopicLabel), '_typed');
    await chooseRowAction({ user, row: 'b_two', name: 'Disable b_two' });
    await user.click(button('Confirm disable b_two'));
    await openRowMenu({ user, row: 'b_two' });
    await screen.findByRole('menuitem', { name: 'Enable b_two' });
    await user.keyboard('{Escape}');

    expect(screen.getByLabelText(strings.destTopicLabel)).toHaveValue('topic_one_typed');
  });
});

describe('rotate signing secret in a non-UTC zone', () => {
  useTimeZone('Asia/Kolkata');

  it('words the previous-secret expiry in the viewer zone with its abbreviation', async () => {
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([buildWebhook()]),
      rotateSecret: vi.fn().mockResolvedValue({
        destination: buildWebhook({
          config: { previous_secret_expires_at: '2099-01-02T03:04:05Z' },
        }),
        signingSecret: 'NEW_SECRET_VALUE',
      }),
    });
    renderSection(client);

    await chooseRowAction({ user, row: 'chores_hook', name: 'Edit chores_hook' });
    await user.click(button('Rotate chores_hook'));
    await user.click(button('Confirm rotate chores_hook'));

    await screen.findByText('NEW_SECRET_VALUE');
    expect(
      screen.getByText('Previous secret valid until 2099-01-02 08:34 GMT+5:30.'),
    ).toBeInTheDocument();
  });
});

describe('rotate signing secret', () => {
  function rotated(overrides: Partial<DestinationSummary> = {}): DestinationSummary {
    return buildWebhook({
      config: { previous_secret_expires_at: '2099-01-02T03:04:05Z' },
      ...overrides,
    });
  }

  it('rotates with the default overlap and reveals the secret once with the previous expiry', async () => {
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([buildWebhook()]),
      rotateSecret: vi
        .fn()
        .mockResolvedValue({ destination: rotated(), signingSecret: 'NEW_SECRET_VALUE' }),
    });
    renderSection(client);

    await chooseRowAction({ user, row: 'chores_hook', name: 'Edit chores_hook' });
    await user.click(button('Rotate chores_hook'));
    expect(screen.queryByText(strings.rotateInvalidatesPrevious)).not.toBeInTheDocument();
    await user.click(button('Confirm rotate chores_hook'));

    expect(client.rotateSecret).toHaveBeenCalledTimes(1);
    expect(client.rotateSecret).toHaveBeenCalledWith({ name: 'chores_hook', overlapHours: 24 });
    const secret = await screen.findByText('NEW_SECRET_VALUE');
    // RevealBox focuses itself in a passive effect, which can land just after the text appears.
    await waitFor(() => expect(secret.closest('[tabindex="-1"]')).toHaveFocus());
    expect(
      screen.getByText('Previous secret valid until 2099-01-02 03:04 UTC.'),
    ).toBeInTheDocument();
  });

  it('rotate confirms inside the edit dialog (no second dialog); Escape cancels only the confirm step', async () => {
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([buildWebhook()]),
    });
    renderSection(client);

    await chooseRowAction({ user, row: 'chores_hook', name: 'Edit chores_hook' });
    const urlField = screen.getByLabelText(strings.destWebhookUrlLabel);
    await user.type(urlField, 'https://new.example/hook');
    const trigger = button('Rotate chores_hook');
    await user.click(trigger);

    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.getByRole('alert')).toHaveTextContent('Confirm rotate chores_hook');
    expect(button('Confirm rotate chores_hook')).toBeInTheDocument();

    await user.keyboard('{Escape}');
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.queryByText(strings.discardChangesMessage)).not.toBeInTheDocument();
    expect(screen.getByLabelText(strings.destWebhookUrlLabel)).toHaveValue(
      'https://new.example/hook',
    );
    expect(trigger).toHaveFocus();
    expect(client.rotateSecret).not.toHaveBeenCalled();
    expect(client.updateDestination).not.toHaveBeenCalled();
  });

  it('Cancel closes only the confirm step, keeps the editor values and returns focus to the trigger', async () => {
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([buildWebhook()]),
    });
    renderSection(client);

    await chooseRowAction({ user, row: 'chores_hook', name: 'Edit chores_hook' });
    await user.type(screen.getByLabelText(strings.destWebhookUrlLabel), 'https://new.example/hook');
    const trigger = button('Rotate chores_hook');
    await user.click(trigger);
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: strings.cancelAction }),
    );

    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.getByLabelText(strings.destWebhookUrlLabel)).toHaveValue(
      'https://new.example/hook',
    );
    expect(trigger).toHaveFocus();
    expect(client.rotateSecret).not.toHaveBeenCalled();
    expect(client.updateDestination).not.toHaveBeenCalled();
  });

  it('returns focus to the Rotate button after Confirm and after a failed rotate', async () => {
    const user = userEvent.setup();
    const pending = deferred<never>();
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([buildWebhook()]),
      rotateSecret: vi.fn().mockReturnValue(pending.promise),
    });
    renderSection(client);

    await chooseRowAction({ user, row: 'chores_hook', name: 'Edit chores_hook' });
    await user.click(button('Rotate chores_hook'));
    await user.click(button('Confirm rotate chores_hook'));
    // In flight: the busy control keeps focus, and the dialog cannot be dismissed.
    expect(button(strings.rotatingDestination)).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    pending.reject(new ApiError({ status: 500, message: 'boom' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('boom');
    expect(button('Rotate chores_hook')).toHaveFocus();
  });

  it('sends the chosen overlap', async () => {
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([buildWebhook()]),
      rotateSecret: vi
        .fn()
        .mockResolvedValue({ destination: rotated(), signingSecret: 'NEW_SECRET_VALUE' }),
    });
    renderSection(client);

    await chooseRowAction({ user, row: 'chores_hook', name: 'Edit chores_hook' });
    await user.selectOptions(screen.getByLabelText(strings.rotateOverlapLabel), '168');
    await user.click(button('Rotate chores_hook'));
    await user.click(button('Confirm rotate chores_hook'));

    expect(client.rotateSecret).toHaveBeenCalledWith({ name: 'chores_hook', overlapHours: 168 });
  });

  it('warns inside the confirm only while a previous secret is still valid', async () => {
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([rotated()]),
    });
    renderSection(client);

    await chooseRowAction({ user, row: 'chores_hook', name: 'Edit chores_hook' });
    expect(screen.queryByText(strings.rotateInvalidatesPrevious)).not.toBeInTheDocument();
    await user.click(button('Rotate chores_hook'));

    expect(
      within(screen.getByRole('dialog')).getByText(strings.rotateInvalidatesPrevious, {
        exact: false,
      }),
    ).toBeInTheDocument();
  });

  it('shows no warning when the previous secret has expired', async () => {
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi
        .fn()
        .mockResolvedValue([
          buildWebhook({ config: { previous_secret_expires_at: '2020-01-01T00:00:00Z' } }),
        ]),
    });
    renderSection(client);

    await chooseRowAction({ user, row: 'chores_hook', name: 'Edit chores_hook' });
    await user.click(button('Rotate chores_hook'));

    expect(screen.queryByText(strings.rotateInvalidatesPrevious)).not.toBeInTheDocument();
  });

  it('keeps other typed values, clears the typed signing secret, and Save never resends it', async () => {
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([buildWebhook()]),
      rotateSecret: vi
        .fn()
        .mockResolvedValue({ destination: rotated(), signingSecret: 'NEW_SECRET_VALUE' }),
    });
    renderSection(client);

    await chooseRowAction({ user, row: 'chores_hook', name: 'Edit chores_hook' });
    await user.type(screen.getByLabelText(strings.destWebhookUrlLabel), 'https://new.example/hook');
    await user.type(screen.getByLabelText(strings.destSigningSecretLabel), 'x'.repeat(40));
    await user.click(button('Rotate chores_hook'));
    await user.click(button('Confirm rotate chores_hook'));
    await screen.findByText('NEW_SECRET_VALUE');

    expect(screen.getByLabelText(strings.destWebhookUrlLabel)).toHaveValue(
      'https://new.example/hook',
    );
    expect(screen.getByLabelText(strings.destSigningSecretLabel)).toHaveValue('');

    await user.click(button('Save chores_hook'));
    await waitFor(() =>
      expect(client.updateDestination).toHaveBeenCalledWith({
        name: 'chores_hook',
        config: undefined,
        secrets: { url: 'https://new.example/hook' },
      }),
    );
  });

  it('persists the reveal across a list refresh until dismissed, and never for a re-created name', async () => {
    const user = userEvent.setup();
    const listDestinations = vi
      .fn()
      .mockResolvedValueOnce([buildWebhook(), buildDestination({ name: 'zz_other' })])
      .mockResolvedValueOnce([rotated(), buildDestination({ name: 'zz_other' })])
      .mockResolvedValue([rotated(), buildDestination({ name: 'zz_other', enabled: false })]);
    const client = buildClient({
      listDestinations,
      rotateSecret: vi
        .fn()
        .mockResolvedValue({ destination: rotated(), signingSecret: 'NEW_SECRET_VALUE' }),
    });
    renderSection(client);

    await chooseRowAction({ user, row: 'chores_hook', name: 'Edit chores_hook' });
    await user.click(button('Rotate chores_hook'));
    await user.click(button('Confirm rotate chores_hook'));
    await screen.findByText('NEW_SECRET_VALUE');

    // A refresh (triggered by disabling another row) leaves the reveal in place.
    await chooseRowAction({ user, row: 'zz_other', name: 'Disable zz_other' });
    await user.click(button('Confirm disable zz_other'));
    await openRowMenu({ user, row: 'zz_other' });
    await screen.findByRole('menuitem', { name: 'Enable zz_other' });
    await user.keyboard('{Escape}');
    expect(screen.getByText('NEW_SECRET_VALUE')).toBeInTheDocument();

    // Only dismissing clears it; it does not come back from list data afterwards.
    await user.click(button(strings.revealDismiss));
    expect(screen.queryByText('NEW_SECRET_VALUE')).not.toBeInTheDocument();
  });

  it('clears a reveal when its destination is deleted', async () => {
    const user = userEvent.setup();
    const listDestinations = vi
      .fn()
      .mockResolvedValueOnce([buildWebhook()])
      .mockResolvedValueOnce([rotated()])
      .mockResolvedValue([]);
    const client = buildClient({
      listDestinations,
      rotateSecret: vi
        .fn()
        .mockResolvedValue({ destination: rotated(), signingSecret: 'NEW_SECRET_VALUE' }),
    });
    renderSection(client);

    await chooseRowAction({ user, row: 'chores_hook', name: 'Edit chores_hook' });
    await user.click(button('Rotate chores_hook'));
    await user.click(button('Confirm rotate chores_hook'));
    await screen.findByText('NEW_SECRET_VALUE');
    await chooseRowAction({ user, row: 'chores_hook', name: 'Delete chores_hook' });
    await user.click(button('Confirm delete chores_hook'));

    await screen.findByText(strings.destinationsEmpty);
    expect(screen.queryByText('NEW_SECRET_VALUE')).not.toBeInTheDocument();
  });

  it('shows the progress label and sends no second request while rotating', async () => {
    const user = userEvent.setup();
    const pending = deferred<never>();
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([buildWebhook()]),
      rotateSecret: vi.fn().mockReturnValue(pending.promise),
    });
    renderSection(client);

    await chooseRowAction({ user, row: 'chores_hook', name: 'Edit chores_hook' });
    await user.click(button('Rotate chores_hook'));
    await user.click(button('Confirm rotate chores_hook'));

    const busy = screen.getByRole('button', { name: strings.rotatingDestination });
    expect(busy).toHaveAttribute('aria-disabled', 'true');
    expect(busy).toHaveFocus();
    await user.click(busy);

    expect(client.rotateSecret).toHaveBeenCalledTimes(1);
  });

  it('is not reverted by a stale in-flight list response that resolves after the rotate', async () => {
    const user = userEvent.setup();
    const staleList = deferred<DestinationSummary[]>();
    const listDestinations = vi
      .fn()
      .mockResolvedValueOnce([buildWebhook()])
      .mockReturnValueOnce(staleList.promise)
      .mockResolvedValue([rotated()]);
    const client = buildClient({
      listDestinations,
      rotateSecret: vi
        .fn()
        .mockResolvedValue({ destination: rotated(), signingSecret: 'NEW_SECRET_VALUE' }),
    });
    renderSection(client);

    await chooseRowAction({ user, row: 'chores_hook', name: 'Edit chores_hook' });
    // Starts a list refresh that stays in flight.
    await chooseRowAction({ user, row: 'chores_hook', name: 'Disable chores_hook' });
    await user.click(button('Confirm disable chores_hook'));
    await waitFor(() => expect(listDestinations).toHaveBeenCalledTimes(2));

    await user.click(button('Rotate chores_hook'));
    await user.click(button('Confirm rotate chores_hook'));
    await screen.findByText('NEW_SECRET_VALUE');
    await waitFor(() => expect(listDestinations).toHaveBeenCalledTimes(3));

    staleList.resolve([buildWebhook()]);
    await staleList.promise;

    // The clean rotate closed the dialog; reopening and rotating again sees the refreshed config.
    await chooseRowAction({ user, row: 'chores_hook', name: 'Edit chores_hook' });
    await user.click(button('Rotate chores_hook'));
    expect(
      screen.getByText(strings.rotateInvalidatesPrevious, { exact: false }),
    ).toBeInTheDocument();
  });

  it('a clean rotate closes the dialog and shows the reveal in its row, focused, until dismissed', async () => {
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([buildWebhook()]),
      rotateSecret: vi
        .fn()
        .mockResolvedValue({ destination: rotated(), signingSecret: 'NEW_SECRET_VALUE' }),
    });
    renderSection(client);

    await chooseRowAction({ user, row: 'chores_hook', name: 'Edit chores_hook' });
    await user.click(button('Rotate chores_hook'));
    await user.click(button('Confirm rotate chores_hook'));

    const secret = await screen.findByText('NEW_SECRET_VALUE');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    // The reveal's own mount-time focus is the last focus write (restoreFocus was skipped).
    const container = secret.closest('[tabindex="-1"]');
    await waitFor(() => expect(container).toHaveFocus());
    const cell = secret.closest('td');
    expect(cell).toHaveClass('destinations__reveal-cell');
    expect(secret.closest('.destinations__reveal-row')).not.toBeNull();
    const headerCount = within(screen.getByRole('table')).getAllByRole('columnheader').length;
    expect(cell).toHaveAttribute('colspan', String(headerCount));
    expect(cell?.getAttribute('colspan')).toBe('10');

    // Dismissing with the dialog closed returns focus to the row's Edit button.
    await user.click(button(strings.revealDismiss));
    expect(screen.queryByText('NEW_SECRET_VALUE')).not.toBeInTheDocument();
    await waitFor(() => expect(kebabOf('chores_hook')).toHaveFocus());
  });

  it('in the compact layout the reveal row spans all 10 columns', async () => {
    const user = userEvent.setup();
    setCompactViewport(true);
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([buildWebhook()]),
      rotateSecret: vi
        .fn()
        .mockResolvedValue({ destination: rotated(), signingSecret: 'NEW_SECRET_VALUE' }),
    });
    renderSection(client);

    await chooseRowAction({ user, row: 'chores_hook', name: 'Edit chores_hook' });
    await user.click(button('Rotate chores_hook'));
    await user.click(button('Confirm rotate chores_hook'));

    const secret = await screen.findByText('NEW_SECRET_VALUE');
    const cell = secret.closest('td');
    expect(cell).toHaveClass('destinations__reveal-cell');
    const headerCount = within(screen.getByRole('table')).getAllByRole('columnheader').length;
    expect(headerCount).toBe(10);
    expect(cell?.getAttribute('colspan')).toBe(String(headerCount));
  });

  it('a dirty rotate keeps the dialog open with the typed values and the reveal inside it', async () => {
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([buildWebhook()]),
      rotateSecret: vi
        .fn()
        .mockResolvedValue({ destination: rotated(), signingSecret: 'NEW_SECRET_VALUE' }),
    });
    renderSection(client);

    await chooseRowAction({ user, row: 'chores_hook', name: 'Edit chores_hook' });
    await user.type(screen.getByLabelText(strings.destWebhookUrlLabel), 'https://new.example/hook');
    await user.click(button('Rotate chores_hook'));
    await user.click(button('Confirm rotate chores_hook'));

    const dialog = screen.getByRole('dialog');
    const secret = await within(dialog).findByText('NEW_SECRET_VALUE');
    expect(screen.getByLabelText(strings.destWebhookUrlLabel)).toHaveValue(
      'https://new.example/hook',
    );
    // One render site: the table has no reveal row while the dialog shows the destination.
    expect(screen.getAllByText('NEW_SECRET_VALUE')).toHaveLength(1);
    expect(document.querySelector('.destinations__reveal-cell')).toBeNull();
    await waitFor(() => expect(secret.closest('[tabindex="-1"]')).toHaveFocus());

    // Dismissing inside the dialog moves focus to the first field; a later close restores the Edit button.
    await user.click(within(dialog).getByRole('button', { name: strings.revealDismiss }));
    expect(screen.getByLabelText(strings.destWebhookUrlLabel)).toHaveFocus();
    await user.keyboard('{Escape}');
    await user.click(button(strings.discardChanges));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(kebabOf('chores_hook')).toHaveFocus();
  });

  it('a dirty rotate then Discard moves the undismissed reveal into the row, focused, and it survives', async () => {
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([buildWebhook()]),
      rotateSecret: vi
        .fn()
        .mockResolvedValue({ destination: rotated(), signingSecret: 'NEW_SECRET_VALUE' }),
    });
    renderSection(client);

    await chooseRowAction({ user, row: 'chores_hook', name: 'Edit chores_hook' });
    await user.type(screen.getByLabelText(strings.destWebhookUrlLabel), 'https://new.example/hook');
    await user.click(button('Rotate chores_hook'));
    await user.click(button('Confirm rotate chores_hook'));
    await within(screen.getByRole('dialog')).findByText('NEW_SECRET_VALUE');

    await user.keyboard('{Escape}');
    await user.click(button(strings.discardChanges));

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    const secret = screen.getByText('NEW_SECRET_VALUE');
    expect(secret.closest('td')).toHaveClass('destinations__reveal-cell');
    expect(secret.closest('[tabindex="-1"]')).toHaveFocus();
  });

  it('a dirty rotate then Save moves the undismissed reveal into the row', async () => {
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([buildWebhook()]),
      rotateSecret: vi
        .fn()
        .mockResolvedValue({ destination: rotated(), signingSecret: 'NEW_SECRET_VALUE' }),
    });
    renderSection(client);

    await chooseRowAction({ user, row: 'chores_hook', name: 'Edit chores_hook' });
    await user.type(screen.getByLabelText(strings.destWebhookUrlLabel), 'https://new.example/hook');
    await user.click(button('Rotate chores_hook'));
    await user.click(button('Confirm rotate chores_hook'));
    await within(screen.getByRole('dialog')).findByText('NEW_SECRET_VALUE');

    await user.click(button('Save chores_hook'));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.getByText('NEW_SECRET_VALUE').closest('td')).toHaveClass(
      'destinations__reveal-cell',
    );
  });

  it('stays open when a secret is typed while the rotate is still pending', async () => {
    const user = userEvent.setup();
    const pending = deferred<{ destination: DestinationSummary; signingSecret: string }>();
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([buildWebhook()]),
      rotateSecret: vi.fn().mockReturnValue(pending.promise),
    });
    renderSection(client);

    await chooseRowAction({ user, row: 'chores_hook', name: 'Edit chores_hook' });
    await user.click(button('Rotate chores_hook'));
    await user.click(button('Confirm rotate chores_hook'));
    await user.type(screen.getByLabelText(strings.destWebhookUrlLabel), 'https://new.example/hook');

    pending.resolve({ destination: rotated(), signingSecret: 'NEW_SECRET_VALUE' });

    const dialog = screen.getByRole('dialog');
    expect(await within(dialog).findByText('NEW_SECRET_VALUE')).toBeInTheDocument();
    expect(screen.getByLabelText(strings.destWebhookUrlLabel)).toHaveValue(
      'https://new.example/hook',
    );
  });

  it('ignores Save while a rotate is in flight', async () => {
    const user = userEvent.setup();
    const pending = deferred<never>();
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([buildWebhook()]),
      rotateSecret: vi.fn().mockReturnValue(pending.promise),
    });
    renderSection(client);

    await chooseRowAction({ user, row: 'chores_hook', name: 'Edit chores_hook' });
    await user.type(screen.getByLabelText(strings.destWebhookUrlLabel), 'https://new.example/hook');
    await user.click(button('Rotate chores_hook'));
    await user.click(button('Confirm rotate chores_hook'));
    await user.click(button('Save chores_hook'));

    expect(client.updateDestination).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('ignores Rotate while a save is in flight', async () => {
    const user = userEvent.setup();
    const pending = deferred<never>();
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([buildWebhook()]),
      updateDestination: vi.fn().mockReturnValue(pending.promise),
    });
    renderSection(client);

    await chooseRowAction({ user, row: 'chores_hook', name: 'Edit chores_hook' });
    await user.type(screen.getByLabelText(strings.destWebhookUrlLabel), 'https://new.example/hook');
    await user.click(button('Save chores_hook'));
    await user.click(button('Rotate chores_hook'));

    expect(client.updateDestination).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'Confirm rotate chores_hook' })).toBeNull();
    expect(client.rotateSecret).not.toHaveBeenCalled();
  });

  it('shows a rotate failure inline', async () => {
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([buildWebhook()]),
      rotateSecret: vi
        .fn()
        .mockRejectedValue(
          new ApiError({ status: 422, message: 'destination type does not support rotation' }),
        ),
    });
    renderSection(client);

    await chooseRowAction({ user, row: 'chores_hook', name: 'Edit chores_hook' });
    await user.click(button('Rotate chores_hook'));
    await user.click(button('Confirm rotate chores_hook'));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'destination type does not support rotation',
    );
  });
});

describe('change destination kind', () => {
  const businessLabel = strings.fillKindLabels.business;
  const healthLabel = strings.fillKindLabels.health;
  const maskedUrl = 'Webhook · chores.4irl.app';

  function kindSelect() {
    return screen.getByLabelText(strings.changeKindLabel);
  }

  function changeKindButton() {
    return button(strings.changeKindAction);
  }

  function kindStatus() {
    return within(screen.getByRole('dialog')).getByRole('status');
  }

  function kindChangedText(kind: string) {
    return strings.kindChanged({ name: 'chores_hook', kind });
  }

  async function openEditor({
    user,
    client,
  }: {
    user: ReturnType<typeof userEvent.setup>;
    client: DeliveryApiClient;
  }) {
    renderSection(client);
    await chooseRowAction({ user, row: 'chores_hook', name: 'Edit chores_hook' });
  }

  async function pickAndConfirm({
    user,
    kind,
  }: {
    user: ReturnType<typeof userEvent.setup>;
    kind: 'business' | 'health';
  }) {
    await user.selectOptions(kindSelect(), kind);
    await user.click(changeKindButton());
    await user.click(button(strings.confirmChangeKind({ kind: strings.fillKindLabels[kind] })));
  }

  function clientWith(overrides: Partial<DeliveryApiClient> = {}) {
    return buildClient({
      listDestinations: vi.fn().mockResolvedValue([buildWebhook()]),
      ...overrides,
    });
  }

  function expectOnlyRowGoneAlerts() {
    for (const alert of screen.queryAllByRole('alert')) {
      expect(alert.textContent).toContain(strings.editRowGone);
    }
  }

  it('shows the current kind with the accessibility wiring', async () => {
    const user = userEvent.setup();
    await openEditor({ user, client: clientWith() });

    expect(kindSelect()).toHaveValue('business');
    expect(screen.getByRole('group', { name: strings.fillMetaKind })).toBeInTheDocument();
    expect(kindSelect()).toHaveAccessibleDescription(
      strings.currentKindHint({ kind: businessLabel }),
    );
  });

  it('does nothing while the picked kind equals the current kind', async () => {
    const user = userEvent.setup();
    const client = clientWith();
    await openEditor({ user, client });

    expect(changeKindButton()).toHaveAttribute('aria-disabled', 'true');
    await user.click(changeKindButton());

    expect(screen.queryByRole('alert')).toBeNull();
    expect(client.updateDestination).not.toHaveBeenCalled();
  });

  it('opens the confirm bar naming both kinds without sending a request', async () => {
    const user = userEvent.setup();
    const client = clientWith();
    await openEditor({ user, client });

    await user.selectOptions(kindSelect(), 'health');
    await user.click(changeKindButton());

    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.getByRole('alert')).toHaveTextContent(
      strings.confirmChangeKindMessage({
        name: 'chores_hook',
        from: businessLabel,
        to: healthLabel,
        consequence: strings.changeKindConsequence.health,
      }),
    );
    expect(client.updateDestination).not.toHaveBeenCalled();
  });

  it('Cancel and Escape send nothing and return focus to Change kind', async () => {
    const user = userEvent.setup();
    const client = clientWith();
    await openEditor({ user, client });

    await user.selectOptions(kindSelect(), 'health');
    await user.click(changeKindButton());
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: strings.cancelAction }),
    );
    expect(changeKindButton()).toHaveFocus();

    await user.click(changeKindButton());
    await user.keyboard('{Escape}');
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(changeKindButton()).toHaveFocus();
    expect(client.updateDestination).not.toHaveBeenCalled();
  });

  it('confirms with exactly {name, kind}, reloads and announces the change', async () => {
    const user = userEvent.setup();
    const client = clientWith({
      updateDestination: vi.fn().mockResolvedValue(buildWebhook({ kind: 'health' })),
    });
    await openEditor({ user, client });
    const listCallsBefore = vi.mocked(client.listDestinations).mock.calls.length;
    const maskedBefore = screen.queryAllByText(maskedUrl).length;
    expect(maskedBefore).toBeGreaterThan(0);

    await pickAndConfirm({ user, kind: 'health' });

    await waitFor(() => expect(kindStatus()).toHaveTextContent(kindChangedText(healthLabel)));
    expect(client.updateDestination).toHaveBeenCalledTimes(1);
    expect(client.updateDestination).toHaveBeenCalledWith({ name: 'chores_hook', kind: 'health' });
    expect(vi.mocked(client.listDestinations).mock.calls.length).toBeGreaterThan(listCallsBefore);
    expect(kindSelect()).toHaveValue('health');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.queryAllByText(maskedUrl).length).toBe(maskedBefore);
  });

  it('keeps the new kind and the next confirm "from" when the reload still lists the old kind', async () => {
    const user = userEvent.setup();
    const client = clientWith({
      updateDestination: vi.fn().mockResolvedValue(buildWebhook({ kind: 'health' })),
    });
    await openEditor({ user, client });

    await pickAndConfirm({ user, kind: 'health' });
    await waitFor(() => expect(kindStatus()).toHaveTextContent(healthLabel));
    expect(kindSelect()).toHaveValue('health');
    await user.selectOptions(kindSelect(), 'business');
    await user.click(changeKindButton());

    expect(screen.getByRole('alert')).toHaveTextContent(
      strings.confirmChangeKindMessage({
        name: 'chores_hook',
        from: healthLabel,
        to: businessLabel,
        consequence: strings.changeKindConsequence.business,
      }),
    );
  });

  it('shows a rejected reload as a failed change and stays usable', async () => {
    const user = userEvent.setup();
    const client = clientWith({
      updateDestination: vi.fn().mockResolvedValue(buildWebhook({ kind: 'health' })),
    });
    function RejectingHost() {
      const destinations = useDestinations({
        client,
        enabled: true,
        started: true,
        refreshSignal: 0,
      });
      return (
        <DestinationsSection
          client={client}
          state={destinations.state}
          errorMessage={destinations.errorMessage}
          reload={() => Promise.reject(new Error('reload exploded'))}
          latestDestinations={destinations.latestDestinations}
        />
      );
    }
    render(<RejectingHost />);
    await chooseRowAction({ user, row: 'chores_hook', name: 'Edit chores_hook' });

    await pickAndConfirm({ user, kind: 'health' });

    expect(await screen.findByRole('alert')).toHaveTextContent(strings.genericError);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(button('Save chores_hook')).not.toHaveAttribute('aria-disabled');
  });

  it('shows a rejected change inline, keeps the dialog open and re-enables every control', async () => {
    const user = userEvent.setup();
    const client = clientWith({
      updateDestination: vi
        .fn()
        .mockRejectedValue(new ApiError({ status: 400, message: 'invalid kind' })),
    });
    await openEditor({ user, client });

    await pickAndConfirm({ user, kind: 'health' });

    const dialog = screen.getByRole('dialog');
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('invalid kind');
    expect(kindStatus()).toHaveTextContent('');
    expect(changeKindButton()).toHaveFocus();
    expect(button('Save chores_hook')).not.toHaveAttribute('aria-disabled');
    expect(button('Rotate chores_hook')).not.toHaveAttribute('aria-disabled');
    expect(changeKindButton()).not.toHaveAttribute('aria-disabled');
    expect(kindSelect()).not.toHaveAttribute('aria-disabled');
  });

  it('is inert while the kind PATCH is in flight and ignores select changes', async () => {
    const user = userEvent.setup();
    const pending = deferred<DestinationSummary>();
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([buildWebhook()]),
      updateDestination: vi.fn().mockReturnValue(pending.promise),
    });
    renderSection(client);
    await chooseRowAction({ user, row: 'chores_hook', name: 'Edit chores_hook' });

    await pickAndConfirm({ user, kind: 'health' });

    expect(button(strings.changingKind)).toHaveAttribute('aria-disabled', 'true');
    expect(button('Save chores_hook')).toHaveAttribute('aria-disabled', 'true');
    expect(button('Rotate chores_hook')).toHaveAttribute('aria-disabled', 'true');
    const closeButton = within(screen.getByRole('dialog'))
      .getAllByRole('button', { name: strings.closeEditAction })
      .at(-1);
    expect(closeButton).toBeDefined();
    expect(closeButton).toHaveAttribute('aria-disabled', 'true');
    await user.click(button('Save chores_hook'));
    await user.click(button('Rotate chores_hook'));
    await user.click(closeButton as HTMLElement);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Confirm rotate chores_hook' })).toBeNull();
    expect(client.updateDestination).toHaveBeenCalledTimes(1);

    await user.selectOptions(kindSelect(), 'business');
    expect(kindSelect()).toHaveValue('health');

    await openRowMenu({ user, row: 'chores_hook' });
    for (const name of ['Delete chores_hook', 'Disable chores_hook', 'Send test to chores_hook']) {
      expect(screen.getByRole('menuitem', { name })).toHaveAttribute('aria-disabled', 'true');
    }

    pending.resolve(buildWebhook({ kind: 'health' }));
    await waitFor(() => expect(kindStatus()).toHaveTextContent(healthLabel));
  });

  it('disables the Enable menu item while the kind PATCH is in flight', async () => {
    const user = userEvent.setup();
    const pending = deferred<DestinationSummary>();
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([buildWebhook({ enabled: false })]),
      updateDestination: vi.fn().mockReturnValue(pending.promise),
    });
    renderSection(client);
    await chooseRowAction({ user, row: 'chores_hook', name: 'Edit chores_hook' });

    await pickAndConfirm({ user, kind: 'health' });

    await openRowMenu({ user, row: 'chores_hook' });
    expect(screen.getByRole('menuitem', { name: 'Enable chores_hook' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );

    pending.resolve(buildWebhook({ kind: 'health', enabled: false }));
    await waitFor(() => expect(kindStatus()).toHaveTextContent(healthLabel));
  });

  it('Change kind is inert while a Save is in flight', async () => {
    const user = userEvent.setup();
    const pending = deferred<never>();
    const client = clientWith({ updateDestination: vi.fn().mockReturnValue(pending.promise) });
    await openEditor({ user, client });

    await user.selectOptions(kindSelect(), 'health');
    await user.type(screen.getByLabelText(strings.destWebhookUrlLabel), 'https://new.example/hook');
    await user.click(button('Save chores_hook'));
    expect(changeKindButton()).toHaveAttribute('aria-disabled', 'true');
    await user.click(changeKindButton());

    expect(screen.queryByRole('alert')).toBeNull();
    expect(client.updateDestination).toHaveBeenCalledTimes(1);
  });

  it('Change kind is inert while a Rotate is in flight', async () => {
    const user = userEvent.setup();
    const pending = deferred<never>();
    const client = clientWith({ rotateSecret: vi.fn().mockReturnValue(pending.promise) });
    await openEditor({ user, client });

    await user.selectOptions(kindSelect(), 'health');
    await user.click(button('Rotate chores_hook'));
    await user.click(button('Confirm rotate chores_hook'));
    expect(changeKindButton()).toHaveAttribute('aria-disabled', 'true');
    await user.click(changeKindButton());

    expect(screen.queryByRole('alert')).toBeNull();
    expect(client.updateDestination).not.toHaveBeenCalled();
  });

  it('keeps typed config edits and the discard guard across a kind change', async () => {
    const user = userEvent.setup();
    const client = clientWith({
      updateDestination: vi.fn().mockResolvedValue(buildWebhook({ kind: 'health' })),
    });
    await openEditor({ user, client });
    await user.type(screen.getByLabelText(strings.destWebhookUrlLabel), 'https://new.example/hook');

    await pickAndConfirm({ user, kind: 'health' });
    await waitFor(() => expect(kindStatus()).toHaveTextContent(healthLabel));

    expect(screen.getByLabelText(strings.destWebhookUrlLabel)).toHaveValue(
      'https://new.example/hook',
    );
    await user.keyboard('{Escape}');
    expect(screen.getByText(strings.discardChangesMessage)).toBeInTheDocument();
  });

  it('clears the status and the error on select change, confirm, and Save start', async () => {
    const user = userEvent.setup();
    const pendingSave = deferred<never>();
    const updateDestination = vi
      .fn()
      .mockResolvedValueOnce(buildWebhook({ kind: 'health' }))
      .mockRejectedValueOnce(new ApiError({ status: 400, message: 'invalid kind' }))
      .mockResolvedValueOnce(buildWebhook({ kind: 'business' }))
      .mockReturnValueOnce(pendingSave.promise);
    const client = clientWith({ updateDestination });
    await openEditor({ user, client });
    const dialog = () => screen.getByRole('dialog');

    // Status cleared by a select change.
    await pickAndConfirm({ user, kind: 'health' });
    await waitFor(() => expect(kindStatus()).toHaveTextContent(healthLabel));
    await user.selectOptions(kindSelect(), 'business');
    expect(kindStatus()).toHaveTextContent('');

    // A failed change shows only the error; a select change then clears it.
    await user.click(changeKindButton());
    await user.click(button(strings.confirmChangeKind({ kind: businessLabel })));
    expect(await within(dialog()).findByRole('alert')).toHaveTextContent('invalid kind');
    expect(kindStatus()).toHaveTextContent('');
    await user.selectOptions(kindSelect(), 'health');
    expect(within(dialog()).queryByRole('alert')).toBeNull();

    // A new success sets the status again; Save start clears it.
    await user.selectOptions(kindSelect(), 'business');
    await user.click(changeKindButton());
    await user.click(button(strings.confirmChangeKind({ kind: businessLabel })));
    await waitFor(() => expect(kindStatus()).toHaveTextContent(businessLabel));
    await user.type(screen.getByLabelText(strings.destWebhookUrlLabel), 'https://new.example/hook');
    await user.click(button('Save chores_hook'));
    expect(kindStatus()).toHaveTextContent('');
  });

  it('clears the status when Rotate starts', async () => {
    const user = userEvent.setup();
    const pending = deferred<never>();
    const client = clientWith({
      updateDestination: vi.fn().mockResolvedValue(buildWebhook({ kind: 'health' })),
      rotateSecret: vi.fn().mockReturnValue(pending.promise),
    });
    await openEditor({ user, client });

    await pickAndConfirm({ user, kind: 'health' });
    await waitFor(() => expect(kindStatus()).toHaveTextContent(healthLabel));
    await user.click(button('Rotate chores_hook'));
    await user.click(button('Confirm rotate chores_hook'));

    expect(kindStatus()).toHaveTextContent('');
  });

  it('a 404 reloads once and shows only the row-gone notice', async () => {
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi
        .fn()
        .mockResolvedValueOnce([buildWebhook(), buildDestination({ name: 'zz' })])
        .mockResolvedValue([buildDestination({ name: 'zz' })]),
      updateDestination: vi
        .fn()
        .mockRejectedValue(new ApiError({ status: 404, message: 'destination does not exist' })),
    });
    renderSection(client);
    await chooseRowAction({ user, row: 'chores_hook', name: 'Edit chores_hook' });

    await pickAndConfirm({ user, kind: 'health' });

    expect(await screen.findByText(strings.editRowGone)).toBeInTheDocument();
    expect(client.listDestinations).toHaveBeenCalledTimes(2);
    expect(screen.queryByText('destination does not exist')).toBeNull();
    expect(screen.queryByText(kindChangedText(healthLabel))).toBeNull();
    expectOnlyRowGoneAlerts();
  });

  it('announces no success when the PATCH succeeds but the reload no longer lists the row', async () => {
    const user = userEvent.setup();
    const pending = deferred<DestinationSummary>();
    const client = buildClient({
      listDestinations: vi
        .fn()
        .mockResolvedValueOnce([buildWebhook(), buildDestination({ name: 'zz' })])
        .mockResolvedValue([buildDestination({ name: 'zz' })]),
      updateDestination: vi.fn().mockReturnValue(pending.promise),
    });
    renderSection(client);
    await chooseRowAction({ user, row: 'chores_hook', name: 'Edit chores_hook' });
    await pickAndConfirm({ user, kind: 'health' });

    pending.resolve(buildWebhook({ kind: 'health' }));

    expect(await screen.findByText(strings.editRowGone)).toBeInTheDocument();
    expect(screen.queryByText(kindChangedText(healthLabel))).toBeNull();
    expectOnlyRowGoneAlerts();
  });

  it('announces no success when the row vanished by refresh before the PATCH settles', async () => {
    const user = userEvent.setup();
    const pending = deferred<DestinationSummary>();
    const client = buildClient({
      listDestinations: vi
        .fn()
        .mockResolvedValueOnce([buildWebhook(), buildDestination({ name: 'zz' })])
        .mockResolvedValue([buildDestination({ name: 'zz' })]),
      updateDestination: vi.fn().mockReturnValue(pending.promise),
    });
    const { rerender } = renderSection(client);
    await chooseRowAction({ user, row: 'chores_hook', name: 'Edit chores_hook' });
    await pickAndConfirm({ user, kind: 'health' });
    rerender(<SectionHost client={client} refreshSignal={1} />);
    expect(await screen.findByText(strings.editRowGone)).toBeInTheDocument();

    pending.resolve(buildWebhook({ kind: 'health' }));

    await waitFor(() => expect(client.listDestinations).toHaveBeenCalledTimes(3));
    expect(screen.queryByText(kindChangedText(healthLabel))).toBeNull();
    expectOnlyRowGoneAlerts();
  });

  it('backstop: announces no success when the rowGone prop was already true at settle time', async () => {
    const user = userEvent.setup();
    const pending = deferred<DestinationSummary>();
    const reload = deferred<DestinationSummary[]>();
    const both = [buildWebhook(), buildDestination({ name: 'zz' })];
    const client = buildClient({
      listDestinations: vi
        .fn()
        .mockResolvedValueOnce(both)
        .mockResolvedValueOnce([buildDestination({ name: 'zz' })])
        .mockReturnValueOnce(reload.promise)
        .mockResolvedValue(both),
      updateDestination: vi.fn().mockReturnValue(pending.promise),
    });
    const { rerender } = renderSection(client);
    await chooseRowAction({ user, row: 'chores_hook', name: 'Edit chores_hook' });
    await pickAndConfirm({ user, kind: 'health' });
    rerender(<SectionHost client={client} refreshSignal={1} />);
    expect(await screen.findByText(strings.editRowGone)).toBeInTheDocument();

    // The settle-time reload is held, so the test (not React's scheduler) decides when the list lands.
    pending.resolve(buildWebhook({ kind: 'health' }));
    await waitFor(() => expect(client.listDestinations).toHaveBeenCalledTimes(3));

    // The reload lists the row again, so the outcome says present while the prop still says gone. Inside
    // one act scope React commits only on exit, so the continuation always runs against the gone prop;
    // outside it, a commit could land first and flip the prop, which would make the form announce.
    await act(async () => {
      reload.resolve(both);
      await reload.promise;
      for (let tick = 0; tick < 20; tick += 1) {
        await Promise.resolve();
      }
    });
    await waitFor(() => expect(screen.queryByText(strings.editRowGone)).toBeNull());
    expect(screen.queryByText(kindChangedText(healthLabel))).toBeNull();
  });

  it('returns focus to Change kind after a successful Confirm', async () => {
    const user = userEvent.setup();
    const client = clientWith({
      updateDestination: vi.fn().mockResolvedValue(buildWebhook({ kind: 'health' })),
    });
    await openEditor({ user, client });

    await pickAndConfirm({ user, kind: 'health' });
    await waitFor(() => expect(kindStatus()).toHaveTextContent(healthLabel));

    expect(changeKindButton()).toHaveFocus();
  });
});

describe('overlapping refreshes', () => {
  it('never renders a superseded destinations response', async () => {
    const user = userEvent.setup();
    const initial = deferred<DestinationSummary[]>();
    const second = deferred<DestinationSummary[]>();
    const created = buildDestination({ name: 'fresh_one' });
    const listDestinations = vi
      .fn()
      .mockReturnValueOnce(initial.promise)
      .mockReturnValueOnce(second.promise);
    const client = buildClient({
      listDestinations,
      createDestination: vi.fn().mockResolvedValue(created),
    });
    renderSection(client);

    await user.click(button(strings.addDestinationAction));
    await user.type(screen.getByLabelText(strings.destNameLabel), 'fresh_one');
    await user.type(screen.getByLabelText(strings.destTopicLabel), 'fresh_topic');
    const form = screen.getByRole('region', { name: strings.addDestinationHeading });
    await user.click(within(form).getByRole('button', { name: strings.addDestinationAction }));
    await waitFor(() => expect(listDestinations).toHaveBeenCalledTimes(2));

    second.resolve([created]);
    expect(await screen.findByText('ntfy · topic: family_alerts')).toBeInTheDocument();
    initial.resolve([buildDestination({ name: 'stale_one' })]);
    await initial.promise;

    await waitFor(() => expect(screen.queryByText('stale_one')).not.toBeInTheDocument());
    expect(screen.getByText('fresh_one')).toBeInTheDocument();
  });
});

const FILL_URL = 'https://discord.com/api/webhooks/1/abc';

function buildPendingDiscord(overrides: Partial<DestinationSummary> = {}): DestinationSummary {
  return buildDestination({
    name: 'ops_discord',
    type: 'discord',
    config: {},
    secrets: {},
    pending: true,
    state: 'pending',
    filledBy: null,
    ...overrides,
  });
}

function buildPendingWebhook(overrides: Partial<DestinationSummary> = {}): DestinationSummary {
  return buildWebhook(
    { secrets: {}, pending: true, state: 'pending', filledBy: null, ...overrides },
    'hook_one',
  );
}

/** A client whose list is the mutable `rows`, with a PATCH that resolves to `saved`. */
function buildFillClient({
  rows,
  saved,
  overrides = {},
}: {
  rows: DestinationSummary[];
  saved?: DestinationSummary;
  overrides?: Partial<DeliveryApiClient>;
}): DeliveryApiClient {
  return buildClient({
    listDestinations: vi.fn().mockImplementation(async () => rows),
    getDestination: vi.fn().mockResolvedValue(rows[0]),
    updateDestination: vi.fn().mockResolvedValue(saved ?? { ...rows[0], pending: false }),
    ...overrides,
  });
}

/** The role=status reveal box that carries the given destination's secret lead. */
function revealOf(name: string): HTMLElement {
  const lead = [
    strings.revealLeadFilled({ name }),
    strings.revealLeadAdded({ name }),
    strings.revealLeadNew({ name }),
  ];
  const match = screen
    .getAllByRole('status')
    .find((region) => lead.some((text) => region.textContent?.includes(text)));
  if (match === undefined) {
    throw new Error(`no secret reveal for ${name}`);
  }
  return match;
}

function patchedSecrets(client: DeliveryApiClient): Record<string, string> {
  const calls = vi.mocked(client.updateDestination).mock.calls;
  const secrets = calls[0]?.[0].secrets;
  return secrets ?? {};
}

describe('fill dialog (Set URL / Replace URL)', () => {
  it('fills a pending Discord row with the trimmed URL and announces it active', async () => {
    const user = userEvent.setup();
    const row = buildPendingDiscord();
    const saved = {
      ...row,
      pending: false,
      state: 'active' as const,
      filledBy: 'operator' as const,
    };
    const client = buildFillClient({ rows: [row], saved });
    renderSection(client);

    await chooseRowAction({ user, row: 'ops_discord', name: 'Set URL for ops_discord' });
    expect(screen.getByText(strings.fillNoticeWaiting)).toBeVisible();
    expect(screen.queryByText(strings.fillNoticeDisabled)).toBeNull();
    const input = screen.getByLabelText(strings.destDiscordUrlLabel);
    expect(input).toHaveAttribute('type', 'text');
    expect(input).toHaveAttribute('inputmode', 'url');
    expect(input).toHaveFocus();
    await user.type(input, `  ${FILL_URL}  `);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));

    await waitFor(() => expect(client.updateDestination).toHaveBeenCalledTimes(1));
    expect(vi.mocked(client.updateDestination).mock.calls[0]?.[0]).toEqual({
      name: 'ops_discord',
      secrets: { webhook_url: FILL_URL },
    });
    expect(
      await screen.findByText(strings.fillStatusActive({ name: 'ops_discord' })),
    ).toBeVisible();
    await waitFor(() => expect(kebabOf('ops_discord')).toHaveFocus());
  });

  it('blocks an empty or invalid URL before any request and focuses the input', async () => {
    const user = userEvent.setup();
    const client = buildFillClient({ rows: [buildPendingDiscord()] });
    renderSection(client);

    await chooseRowAction({ user, row: 'ops_discord', name: 'Set URL for ops_discord' });
    const input = screen.getByLabelText(strings.destDiscordUrlLabel);
    await user.type(input, '   ');
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));

    const alert = screen.getByText(strings.fillUrlRequired);
    expect(alert).toHaveAttribute('role', 'alert');
    expect(input).toHaveFocus();
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(input.getAttribute('aria-describedby')).toBe(alert.id);

    await user.clear(input);
    await user.type(input, 'http://insecure.example');
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    expect(
      screen.getByText(strings.invalidHttpsUrl({ label: strings.destDiscordUrlLabel })),
    ).toBeVisible();
    expect(client.getDestination).not.toHaveBeenCalled();
    expect(client.updateDestination).not.toHaveBeenCalled();
  });

  it('sends a generated signing secret for a pending webhook and reveals it holding focus', async () => {
    const user = userEvent.setup();
    const row = buildPendingWebhook();
    const client = buildFillClient({ rows: [row] });
    renderSection(client);

    await chooseRowAction({ user, row: 'hook_one', name: 'Set URL for hook_one' });
    await user.type(screen.getByLabelText(strings.destWebhookUrlLabel), 'https://hook.example/x');
    expect(screen.queryByText(strings.revealLeadFilled({ name: 'hook_one' }))).toBeNull();
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));

    await screen.findByText(strings.revealLeadFilled({ name: 'hook_one' }));
    await waitFor(() => expect(revealOf('hook_one')).toHaveFocus());
    const secrets = patchedSecrets(client);
    expect(Object.keys(secrets).sort()).toEqual(['signing_secret', 'url']);
    expect(screen.queryByText(strings.fillStatusActive({ name: 'hook_one' }))).toBeNull();
    expect(screen.queryByText(strings.revealLeadAdded({ name: 'hook_one' }))).toBeNull();
  });

  it('replaces a filled webhook URL without a signing secret and shows the no-overlap hint', async () => {
    const user = userEvent.setup();
    const client = buildFillClient({ rows: [buildWebhook()] });
    renderSection(client);

    await chooseRowAction({ user, row: 'chores_hook', name: 'Replace URL for chores_hook' });
    expect(screen.getByText(strings.fillSigningSecretHint)).toBeVisible();
    await user.type(screen.getByLabelText(strings.destWebhookUrlLabel), 'https://new.example/y');
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));

    await waitFor(() => expect(client.updateDestination).toHaveBeenCalledTimes(1));
    expect(Object.keys(patchedSecrets(client))).toEqual(['url']);
  });

  it('rejects a blank or short required signing secret on a pending webhook', async () => {
    const user = userEvent.setup();
    const client = buildFillClient({ rows: [buildPendingWebhook()] });
    renderSection(client);

    await chooseRowAction({ user, row: 'hook_one', name: 'Set URL for hook_one' });
    await user.type(screen.getByLabelText(strings.destWebhookUrlLabel), 'https://hook.example/x');
    const secret = screen.getByLabelText(strings.destSigningSecretLabel);
    await user.clear(secret);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    expect(secret).toHaveFocus();
    expect(secret).toHaveAttribute('aria-invalid', 'true');

    await user.type(secret, 'short');
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    expect(screen.getByText(strings.invalidSigningSecret)).toHaveAttribute('role', 'alert');
    expect(client.getDestination).not.toHaveBeenCalled();
  });

  it('warns instead of overwriting a row that changed, then reloads or replaces', async () => {
    const user = userEvent.setup();
    const row = buildPendingDiscord();
    const changed = {
      ...row,
      lastChangedAt: '2026-10-02T00:00:00Z',
      lastChangedBy: 'operator' as const,
    };
    const client = buildFillClient({ rows: [row] });
    vi.mocked(client.getDestination).mockResolvedValue(changed);
    renderSection(client);

    await chooseRowAction({ user, row: 'ops_discord', name: 'Set URL for ops_discord' });
    await user.type(screen.getByLabelText(strings.destDiscordUrlLabel), FILL_URL);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));

    const warning = await screen.findByRole('alert');
    expect(warning).toHaveTextContent(/This destination changed while the dialog was open/);
    await waitFor(() => expect(warning).toHaveFocus());
    expect(warning).toHaveTextContent('An operator changed it at');
    expect(client.updateDestination).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: strings.fillSaveAction })).toBeNull();
    expect(screen.getByLabelText(strings.destDiscordUrlLabel)).toHaveAttribute('readonly');
    await waitFor(() => expect(client.listDestinations).toHaveBeenCalledTimes(2));

    await user.click(screen.getByRole('button', { name: strings.fillReloadAction }));
    const input = screen.getByLabelText(strings.destDiscordUrlLabel);
    await waitFor(() => expect(input).toHaveFocus());
    expect(input).toHaveValue('');
    expect(screen.queryByText(/This destination changed/)).toBeNull();

    // The adopted baseline: an unchanged row now saves without a warning.
    await user.type(input, FILL_URL);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    await waitFor(() => expect(client.updateDestination).toHaveBeenCalledTimes(1));
  });

  it('Replace anyway sends the typed values once; a failure re-enables plain Save', async () => {
    const user = userEvent.setup();
    const row = buildPendingDiscord();
    const changed = { ...row, lastChangedAt: '2026-10-02T00:00:00Z' };
    const client = buildFillClient({ rows: [row] });
    vi.mocked(client.getDestination).mockResolvedValue(changed);
    vi.mocked(client.updateDestination)
      .mockRejectedValueOnce(new ApiError({ status: 500, message: 'boom' }))
      .mockResolvedValue({ ...changed, pending: false });
    renderSection(client);

    await chooseRowAction({ user, row: 'ops_discord', name: 'Set URL for ops_discord' });
    await user.type(screen.getByLabelText(strings.destDiscordUrlLabel), FILL_URL);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    await user.click(await screen.findByRole('button', { name: strings.fillReplaceAnywayAction }));

    expect(await screen.findByText('boom')).toHaveAttribute('role', 'alert');
    expect(screen.queryByText(/This destination changed/)).toBeNull();
    expect(screen.getByLabelText(strings.destDiscordUrlLabel)).toHaveValue(FILL_URL);
    expect(client.updateDestination).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    await waitFor(() => expect(client.updateDestination).toHaveBeenCalledTimes(2));
    expect(screen.queryByText(/This destination changed/)).toBeNull();
  });

  it('shows the row-gone notice when the refetch answers 404', async () => {
    const user = userEvent.setup();
    const client = buildFillClient({ rows: [buildPendingDiscord()] });
    vi.mocked(client.getDestination).mockRejectedValue(
      new ApiError({ status: 404, message: 'missing' }),
    );
    renderSection(client);

    await chooseRowAction({ user, row: 'ops_discord', name: 'Set URL for ops_discord' });
    await user.type(screen.getByLabelText(strings.destDiscordUrlLabel), FILL_URL);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));

    const notice = await screen.findByText(strings.editRowGone);
    await waitFor(() => expect(notice).toHaveFocus());
    expect(screen.getByRole('button', { name: strings.closeAction })).toBeVisible();
    expect(client.updateDestination).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: strings.fillSaveAction })).toBeNull();
    expect(screen.queryByRole('button', { name: strings.fillReloadAction })).toBeNull();
  });

  it('Reload that answers 404 enters row-gone; a non-404 Reload failure keeps the warning', async () => {
    const user = userEvent.setup();
    const row = buildPendingDiscord();
    const changed = { ...row, lastChangedAt: '2026-10-02T00:00:00Z' };
    const client = buildFillClient({ rows: [row] });
    vi.mocked(client.getDestination)
      .mockResolvedValueOnce(changed)
      .mockRejectedValueOnce(new ApiError({ status: 500, message: 'reload down' }))
      .mockRejectedValueOnce(new ApiError({ status: 404, message: 'missing' }));
    renderSection(client);

    await chooseRowAction({ user, row: 'ops_discord', name: 'Set URL for ops_discord' });
    await user.type(screen.getByLabelText(strings.destDiscordUrlLabel), FILL_URL);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    await user.click(await screen.findByRole('button', { name: strings.fillReloadAction }));

    expect(await screen.findByText('reload down')).toHaveAttribute('role', 'alert');
    expect(screen.getByText(/This destination changed/)).toBeVisible();
    expect(screen.getByRole('button', { name: strings.fillReloadAction })).toHaveFocus();

    await user.click(screen.getByRole('button', { name: strings.fillReloadAction }));
    const notice = await screen.findByText(strings.editRowGone);
    await waitFor(() => expect(notice).toHaveFocus());
    expect(screen.getByRole('button', { name: strings.closeAction })).toBeVisible();
    expect(screen.queryByRole('button', { name: strings.fillReloadAction })).toBeNull();
    expect(screen.queryByRole('button', { name: strings.fillReplaceAnywayAction })).toBeNull();
  });

  it('shows the error status when the saved row is missing from the reloaded list', async () => {
    const user = userEvent.setup();
    const row = buildPendingDiscord();
    const client = buildFillClient({ rows: [row] });
    const { rerender } = renderSection(client);

    await chooseRowAction({ user, row: 'ops_discord', name: 'Set URL for ops_discord' });
    await user.type(screen.getByLabelText(strings.destDiscordUrlLabel), FILL_URL);
    vi.mocked(client.listDestinations).mockResolvedValue([buildDestination({ name: 'other' })]);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));

    expect(
      await screen.findByText(strings.fillStatusRefreshFailed({ name: 'ops_discord' })),
    ).toBeVisible();
    expect(screen.queryByText(strings.fillStatusActive({ name: 'ops_discord' }))).toBeNull();
    const heading = screen.getByRole('heading', { name: strings.destinationsHeading });
    await waitFor(() => expect(heading).toHaveFocus());

    // The row coming back on a later reload mounts without stealing focus from the heading.
    vi.mocked(client.listDestinations).mockResolvedValue([row]);
    rerender(<SectionHost client={client} refreshSignal={1} />);
    await screen.findByRole('button', { name: 'Actions for ops_discord' });
    expect(kebabOf('ops_discord')).not.toHaveFocus();
    expect(heading).toHaveFocus();
  });

  it('reveals the secret of a disabled webhook with the stays-disabled note and no status', async () => {
    const user = userEvent.setup();
    const row = buildPendingWebhook({ enabled: false, state: 'disabled' });
    const saved = { ...row, pending: false, state: 'disabled' as const };
    const client = buildFillClient({ rows: [row], saved });
    renderSection(client);

    await chooseRowAction({ user, row: 'hook_one', name: 'Set URL for hook_one' });
    await user.type(screen.getByLabelText(strings.destWebhookUrlLabel), 'https://hook.example/x');
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));

    expect(
      await screen.findByText(strings.revealFilledDisabledNote({ name: 'hook_one' })),
    ).toBeVisible();
    expect(screen.queryByText(strings.fillStatusDisabled({ name: 'hook_one' }))).toBeNull();
    expect(screen.queryByText(strings.fillStatusActive({ name: 'hook_one' }))).toBeNull();
  });

  it('keeps the generated secret when a stale webhook is still pending', async () => {
    const user = userEvent.setup();
    const row = buildPendingWebhook();
    const changed = { ...row, lastChangedAt: '2026-10-02T00:00:00Z' };
    const client = buildFillClient({ rows: [row] });
    vi.mocked(client.getDestination).mockResolvedValue(changed);
    renderSection(client);

    await chooseRowAction({ user, row: 'hook_one', name: 'Set URL for hook_one' });
    await user.type(screen.getByLabelText(strings.destWebhookUrlLabel), 'https://hook.example/x');
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    await user.click(await screen.findByRole('button', { name: strings.fillReplaceAnywayAction }));

    await waitFor(() => expect(client.updateDestination).toHaveBeenCalledTimes(1));
    expect(Object.keys(patchedSecrets(client)).sort()).toEqual(['signing_secret', 'url']);
  });

  it('treats a PATCH 404 like a refetch 404', async () => {
    const user = userEvent.setup();
    const client = buildFillClient({ rows: [buildPendingDiscord()] });
    vi.mocked(client.updateDestination).mockRejectedValue(
      new ApiError({ status: 404, message: 'missing' }),
    );
    renderSection(client);

    await chooseRowAction({ user, row: 'ops_discord', name: 'Set URL for ops_discord' });
    await user.type(screen.getByLabelText(strings.destDiscordUrlLabel), FILL_URL);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));

    const notice = await screen.findByText(strings.editRowGone);
    expect(notice).toHaveAttribute('role', 'alert');
    await waitFor(() => expect(notice).toHaveFocus());
    expect(client.updateDestination).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: strings.closeAction })).toBeVisible();
    expect(screen.queryByRole('button', { name: strings.fillSaveAction })).toBeNull();
    expect(screen.queryByRole('button', { name: strings.fillReloadAction })).toBeNull();
    expect(screen.queryByRole('button', { name: strings.fillReplaceAnywayAction })).toBeNull();
    await waitFor(() => expect(client.listDestinations).toHaveBeenCalledTimes(2));
  });

  it('keeps the typed URL after a server error and focus on the submit button', async () => {
    const user = userEvent.setup();
    const client = buildFillClient({ rows: [buildPendingDiscord()] });
    vi.mocked(client.updateDestination).mockRejectedValue(
      new ApiError({ status: 400, message: 'bad url' }),
    );
    renderSection(client);

    await chooseRowAction({ user, row: 'ops_discord', name: 'Set URL for ops_discord' });
    await user.type(screen.getByLabelText(strings.destDiscordUrlLabel), FILL_URL);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));

    expect(await screen.findByText('bad url')).toHaveAttribute('role', 'alert');
    expect(await screen.findAllByRole('alert')).toHaveLength(1);
    expect(screen.getByLabelText(strings.destDiscordUrlLabel)).toHaveValue(FILL_URL);
    expect(screen.getByRole('button', { name: strings.fillSaveAction })).toHaveFocus();
  });

  it('shows the generic error and sends no PATCH when the refetch fails', async () => {
    const user = userEvent.setup();
    const client = buildFillClient({ rows: [buildPendingDiscord()] });
    vi.mocked(client.getDestination).mockRejectedValue(
      new ApiError({ status: 500, message: 'down' }),
    );
    renderSection(client);

    await chooseRowAction({ user, row: 'ops_discord', name: 'Set URL for ops_discord' });
    await user.type(screen.getByLabelText(strings.destDiscordUrlLabel), FILL_URL);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));

    expect(await screen.findByText('down')).toHaveAttribute('role', 'alert');
    expect(client.updateDestination).not.toHaveBeenCalled();
  });

  it('is busy while in flight: submit aria-disabled and Escape does not close', async () => {
    const user = userEvent.setup();
    const pendingFetch = deferred<DestinationSummary>();
    const row = buildPendingDiscord();
    const client = buildFillClient({ rows: [row] });
    vi.mocked(client.getDestination).mockReturnValue(pendingFetch.promise);
    renderSection(client);

    await chooseRowAction({ user, row: 'ops_discord', name: 'Set URL for ops_discord' });
    await user.type(screen.getByLabelText(strings.destDiscordUrlLabel), FILL_URL);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));

    const submit = await screen.findByRole('button', { name: strings.savingDestination });
    expect(submit).toHaveAttribute('aria-disabled', 'true');
    const backdrop = screen.getByRole('dialog').closest('.modal__backdrop');
    expect(backdrop).not.toBeNull();
    await user.keyboard('{Escape}');
    await user.click(backdrop as HTMLElement);
    await user.click(screen.getByRole('button', { name: strings.cancelAction }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.queryByText(strings.discardChangesMessage)).toBeNull();
    await user.click(submit);
    expect(client.getDestination).toHaveBeenCalledTimes(1);

    pendingFetch.resolve(row);
    await waitFor(() => expect(client.updateDestination).toHaveBeenCalledTimes(1));
  });

  it('says a disabled row stays disabled, read from the PATCH response', async () => {
    const user = userEvent.setup();
    const row = buildPendingDiscord({ enabled: false, state: 'disabled' });
    const saved = { ...row, pending: false, state: 'disabled' as const };
    const client = buildFillClient({ rows: [row], saved });
    renderSection(client);

    await chooseRowAction({ user, row: 'ops_discord', name: 'Set URL for ops_discord' });
    expect(screen.getByText(strings.fillNoticeDisabled)).toBeVisible();
    expect(strings.fillNoticeDisabled).not.toMatch(/delivers them/);
    expect(screen.queryByText(strings.fillNoticeWaiting)).toBeNull();
    await user.type(screen.getByLabelText(strings.destDiscordUrlLabel), FILL_URL);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));

    const status = await screen.findByText(strings.fillStatusDisabled({ name: 'ops_discord' }));
    expect(status).toBeVisible();
    expect(screen.queryByText(strings.fillStatusActive({ name: 'ops_discord' }))).toBeNull();
    expect(status.textContent).not.toMatch(/delivers them/);
  });

  it('shows an error status and focuses the heading when the post-save list read fails', async () => {
    const user = userEvent.setup();
    const row = buildPendingDiscord();
    const client = buildFillClient({ rows: [row] });
    renderSection(client);

    await chooseRowAction({ user, row: 'ops_discord', name: 'Set URL for ops_discord' });
    await user.type(screen.getByLabelText(strings.destDiscordUrlLabel), FILL_URL);
    vi.mocked(client.listDestinations).mockRejectedValue(
      new ApiError({ status: 502, message: 'bad gw' }),
    );
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));

    expect(
      await screen.findByText(strings.fillStatusRefreshFailed({ name: 'ops_discord' })),
    ).toBeVisible();
    expect(screen.queryByText(strings.fillStatusActive({ name: 'ops_discord' }))).toBeNull();
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: strings.destinationsHeading })).toHaveFocus(),
    );
    // The row stays mounted (the last list is kept) and never takes focus afterwards.
    expect(kebabOf('ops_discord')).not.toHaveFocus();
  });

  it('returns focus to the opener on Cancel, Escape and after an error', async () => {
    const user = userEvent.setup();
    const client = buildFillClient({ rows: [buildPendingDiscord()] });
    vi.mocked(client.updateDestination).mockRejectedValue(
      new ApiError({ status: 400, message: 'bad url' }),
    );
    renderSection(client);

    const open = () =>
      chooseRowAction({ user, row: 'ops_discord', name: 'Set URL for ops_discord' });
    await open();
    await user.click(screen.getByRole('button', { name: strings.cancelAction }));
    await waitFor(() => expect(kebabOf('ops_discord')).toHaveFocus());

    await open();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(kebabOf('ops_discord')).toHaveFocus());

    await open();
    await user.type(screen.getByLabelText(strings.destDiscordUrlLabel), FILL_URL);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    await screen.findByText('bad url');
    await user.click(screen.getByRole('button', { name: strings.cancelAction }));
    await user.click(screen.getByRole('button', { name: strings.discardChanges }));
    await waitFor(() => expect(kebabOf('ops_discord')).toHaveFocus());
  });

  it('guards a typed URL but not an untouched pre-filled signing secret', async () => {
    const user = userEvent.setup();
    const client = buildFillClient({ rows: [buildPendingWebhook()] });
    renderSection(client);

    await chooseRowAction({ user, row: 'hook_one', name: 'Set URL for hook_one' });
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();

    await chooseRowAction({ user, row: 'hook_one', name: 'Set URL for hook_one' });
    await user.type(screen.getByLabelText(strings.destWebhookUrlLabel), 'h');
    await user.keyboard('{Escape}');
    expect(screen.getByText(strings.discardChangesMessage)).toBeVisible();
  });

  it('re-derives a webhook that became filled: optional blank secret, announced, sent only if typed', async () => {
    const user = userEvent.setup();
    const row = buildPendingWebhook();
    const filled = buildWebhook(
      { lastChangedAt: '2026-10-02T00:00:00Z', lastChangedBy: 'app', ownerAppId: 'chores' },
      'hook_one',
    );
    const client = buildFillClient({ rows: [row] });
    vi.mocked(client.getDestination).mockResolvedValue(filled);
    renderSection(client);

    await chooseRowAction({ user, row: 'hook_one', name: 'Set URL for hook_one' });
    await user.type(screen.getByLabelText(strings.destWebhookUrlLabel), 'https://hook.example/x');
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    const warning = await screen.findByText(/This destination changed/);
    expect(warning).toHaveTextContent('The app (chores)');
    const optionalSecret = screen.getByLabelText(
      strings.fillOptionalLabel({ label: strings.destSigningSecretLabel }),
    );
    expect(optionalSecret).toHaveValue('');
    expect(optionalSecret).toHaveAttribute('readonly');

    await user.click(screen.getByRole('button', { name: strings.fillReplaceAnywayAction }));
    await waitFor(() => expect(client.updateDestination).toHaveBeenCalledTimes(1));
    expect(Object.keys(patchedSecrets(client))).toEqual(['url']);
  });

  it('retitles and announces on Reload when the app has since set a URL', async () => {
    const user = userEvent.setup();
    const row = buildPendingWebhook();
    const filled = buildWebhook({ lastChangedAt: '2026-10-02T00:00:00Z' }, 'hook_one');
    const client = buildFillClient({ rows: [row] });
    vi.mocked(client.getDestination).mockResolvedValue(filled);
    renderSection(client);

    await chooseRowAction({ user, row: 'hook_one', name: 'Set URL for hook_one' });
    await user.type(screen.getByLabelText(strings.destWebhookUrlLabel), 'https://hook.example/x');
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    await user.click(await screen.findByRole('button', { name: strings.fillReloadAction }));

    expect(await screen.findByText(strings.fillModeNowFilled)).toBeVisible();
    expect(
      screen.getByRole('dialog', { name: strings.replaceUrlFor({ name: 'hook_one' }) }),
    ).toBeVisible();
  });

  it('offers Set/Replace URL for Discord and webhook rows only, in the compact layout too', async () => {
    const user = userEvent.setup();
    const client = buildFillClient({
      rows: [buildPendingDiscord(), buildWebhook(), buildDestination({ name: 'family_ntfy' })],
    });
    renderSection(client);

    await openRowMenu({ user, row: 'ops_discord' });
    expect(screen.getByRole('menuitem', { name: 'Set URL for ops_discord' })).toBeVisible();
    await user.keyboard('{Escape}');
    await openRowMenu({ user, row: 'chores_hook' });
    expect(screen.getByRole('menuitem', { name: 'Replace URL for chores_hook' })).toBeVisible();
    await user.keyboard('{Escape}');
    await openRowMenu({ user, row: 'family_ntfy' });
    expect(screen.queryByRole('menuitem', { name: /URL for/ })).toBeNull();
    expect(screen.getAllByRole('menuitem').length).toBeGreaterThan(0);
    await user.keyboard('{Escape}');

    cleanup();
    setCompactViewport(true);
    renderSection(client);
    const kebab = await screen.findByRole('button', { name: 'Actions for ops_discord' });
    await user.click(kebab);
    await user.click(screen.getByRole('menuitem', { name: 'Set URL for ops_discord' }));
    await user.click(screen.getByRole('button', { name: strings.cancelAction }));
    await waitFor(() => expect(kebab).toHaveFocus());
    await user.click(screen.getByRole('button', { name: 'Actions for family_ntfy' }));
    expect(screen.queryByRole('menuitem', { name: /URL for/ })).toBeNull();
  });
});

describe('fill dialog: guards, isolation and cleanup', () => {
  it('shows the Replace URL item for a filled row in the compact layout', async () => {
    const user = userEvent.setup();
    setCompactViewport(true);
    const client = buildFillClient({ rows: [buildWebhook()] });
    renderSection(client);

    await openRowMenu({ user, row: 'chores_hook' });
    expect(screen.getByRole('menuitem', { name: 'Replace URL for chores_hook' })).toBeVisible();
    expect(screen.queryByRole('menuitem', { name: 'Set URL for chores_hook' })).toBeNull();
  });

  it('prompts on Escape after only the signing secret is edited', async () => {
    const user = userEvent.setup();
    const client = buildFillClient({ rows: [buildPendingWebhook()] });
    renderSection(client);

    await chooseRowAction({ user, row: 'hook_one', name: 'Set URL for hook_one' });
    await user.type(screen.getByLabelText(strings.destSigningSecretLabel), 'x');
    await user.keyboard('{Escape}');
    expect(screen.getByText(strings.discardChangesMessage)).toBeVisible();
  });

  it('stays open on Escape, backdrop and Cancel while the PATCH is in flight', async () => {
    const user = userEvent.setup();
    const pendingPatch = deferred<DestinationSummary>();
    const row = buildPendingDiscord();
    const client = buildFillClient({ rows: [row] });
    vi.mocked(client.updateDestination).mockReturnValue(pendingPatch.promise);
    renderSection(client);

    await chooseRowAction({ user, row: 'ops_discord', name: 'Set URL for ops_discord' });
    await user.type(screen.getByLabelText(strings.destDiscordUrlLabel), FILL_URL);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    await waitFor(() => expect(client.updateDestination).toHaveBeenCalledTimes(1));

    const backdrop = screen.getByRole('dialog').closest('.modal__backdrop');
    expect(backdrop).not.toBeNull();
    await user.keyboard('{Escape}');
    await user.click(backdrop as HTMLElement);
    await user.click(screen.getByRole('button', { name: strings.cancelAction }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.queryByText(strings.discardChangesMessage)).toBeNull();

    pendingPatch.resolve({ ...row, pending: false });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('keeps the edit and fill dialogs from leaking dirty, row-gone and focus state', async () => {
    const user = userEvent.setup();
    const pending = buildPendingDiscord();
    const other = buildDestination({ name: 'family_ntfy' });
    const client = buildFillClient({ rows: [pending, other] });
    vi.mocked(client.getDestination).mockRejectedValue(
      new ApiError({ status: 404, message: 'missing' }),
    );
    renderSection(client);

    // A dirty fill dialog, discarded, leaves the edit dialog clean.
    await chooseRowAction({ user, row: 'ops_discord', name: 'Set URL for ops_discord' });
    await user.type(screen.getByLabelText(strings.destDiscordUrlLabel), 'h');
    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('button', { name: strings.discardChanges }));
    await waitFor(() => expect(kebabOf('ops_discord')).toHaveFocus());

    await chooseRowAction({ user, row: 'family_ntfy', name: 'Edit family_ntfy' });
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByText(strings.discardChangesMessage)).toBeNull();
    await waitFor(() => expect(kebabOf('family_ntfy')).toHaveFocus());

    // A fill that hits row-gone does not mark the edit dialog of another row as gone.
    await chooseRowAction({ user, row: 'ops_discord', name: 'Set URL for ops_discord' });
    await user.type(screen.getByLabelText(strings.destDiscordUrlLabel), FILL_URL);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    await screen.findByText(strings.editRowGone);
    // The row is gone, so Close is the only action and closes directly with no discard prompt.
    await user.click(screen.getByRole('button', { name: strings.closeAction }));
    expect(screen.queryByText(strings.discardChangesMessage)).toBeNull();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    await chooseRowAction({ user, row: 'family_ntfy', name: 'Edit family_ntfy' });
    expect(screen.queryByText(strings.editRowGone)).toBeNull();
    expect(screen.getByRole('button', { name: /^Save/ })).not.toHaveAttribute(
      'aria-disabled',
      'true',
    );
    await user.keyboard('{Escape}');
    await waitFor(() => expect(kebabOf('family_ntfy')).toHaveFocus());
  });

  it('does not re-warn after a stale warning, Cancel and a reopen', async () => {
    const user = userEvent.setup();
    const row = buildPendingDiscord();
    const changed = { ...row, lastChangedAt: '2026-10-02T00:00:00Z' };
    const rows = [row];
    const client = buildFillClient({ rows });
    vi.mocked(client.getDestination).mockResolvedValue(changed);
    renderSection(client);

    await chooseRowAction({ user, row: 'ops_discord', name: 'Set URL for ops_discord' });
    await user.type(screen.getByLabelText(strings.destDiscordUrlLabel), FILL_URL);
    rows[0] = changed;
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    await screen.findByRole('alert');
    await waitFor(() => expect(client.listDestinations).toHaveBeenCalledTimes(2));
    // The table behind the open dialog shows the refetched row.
    const refetchedTime = 'tr time[datetime="2026-10-02T00:00:00Z"]';
    await waitFor(() => expect(document.querySelector(refetchedTime) !== null).toBe(true));

    await user.click(screen.getByRole('button', { name: strings.cancelAction }));
    await user.click(screen.getByRole('button', { name: strings.discardChanges }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    await chooseRowAction({ user, row: 'ops_discord', name: 'Set URL for ops_discord' });
    await user.type(screen.getByLabelText(strings.destDiscordUrlLabel), FILL_URL);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    await waitFor(() => expect(client.updateDestination).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('button', { name: strings.fillReloadAction })).toBeNull();
  });

  it('shows the secret reveal and an error status together when the post-save refresh fails', async () => {
    const user = userEvent.setup();
    const client = buildFillClient({ rows: [buildPendingWebhook()] });
    renderSection(client);

    await chooseRowAction({ user, row: 'hook_one', name: 'Set URL for hook_one' });
    await user.type(screen.getByLabelText(strings.destWebhookUrlLabel), 'https://hook.example/x');
    vi.mocked(client.listDestinations).mockRejectedValue(
      new ApiError({ status: 502, message: 'bad gw' }),
    );
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));

    expect(
      await screen.findByText(strings.fillStatusRefreshFailed({ name: 'hook_one' })),
    ).toBeVisible();
    expect(revealOf('hook_one')).toBeVisible();
    expect(screen.queryByText(strings.fillStatusActive({ name: 'hook_one' }))).toBeNull();
    // The reveal owns focus; the heading request from the failed refresh does not take it.
    await waitFor(() => expect(revealOf('hook_one')).toHaveFocus());
    expect(screen.getByRole('heading', { name: strings.destinationsHeading })).not.toHaveFocus();
  });

  it('keeps the section status empty beside an active webhook reveal', async () => {
    const user = userEvent.setup();
    const client = buildFillClient({ rows: [buildPendingWebhook()] });
    renderSection(client);

    await chooseRowAction({ user, row: 'hook_one', name: 'Set URL for hook_one' });
    await user.type(screen.getByLabelText(strings.destWebhookUrlLabel), 'https://hook.example/x');
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    await screen.findByText(strings.revealLeadFilled({ name: 'hook_one' }));

    const reveal = revealOf('hook_one');
    const sectionStatus = document.querySelector('p.destinations__status[role="status"]');
    expect(sectionStatus).not.toBeNull();
    expect(sectionStatus).not.toBe(reveal);
    expect(sectionStatus?.textContent).toBe('');
    expect(reveal).not.toHaveTextContent(strings.revealFilledDisabledNote({ name: 'hook_one' }));
  });

  it('clears a fill reveal when its destination is deleted', async () => {
    const user = userEvent.setup();
    const client = buildFillClient({ rows: [buildPendingWebhook()] });
    renderSection(client);

    await chooseRowAction({ user, row: 'hook_one', name: 'Set URL for hook_one' });
    await user.type(screen.getByLabelText(strings.destWebhookUrlLabel), 'https://hook.example/x');
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    await screen.findByText(strings.revealLeadFilled({ name: 'hook_one' }));

    vi.mocked(client.listDestinations).mockResolvedValue([]);
    await chooseRowAction({ user, row: 'hook_one', name: 'Delete hook_one' });
    await user.click(button('Confirm delete hook_one'));

    await screen.findByText(strings.destinationsEmpty);
    expect(screen.queryByText(strings.revealLeadFilled({ name: 'hook_one' }))).toBeNull();
  });

  it('drops the URL set by app marker after an operator re-save', async () => {
    const user = userEvent.setup();
    const appFilled = buildWebhook({ filledBy: 'app' });
    const rows = [appFilled];
    const client = buildFillClient({ rows });
    vi.mocked(client.updateDestination).mockImplementation(async () => {
      const saved = { ...appFilled, filledBy: 'operator' as const };
      rows[0] = saved;
      return saved;
    });
    renderSection(client);

    expect(
      await screen.findByText(new RegExp(`^${strings.destinationUrlSetByApp}`)),
    ).toBeInTheDocument();
    await chooseRowAction({ user, row: 'chores_hook', name: 'Replace URL for chores_hook' });
    await user.type(screen.getByLabelText(strings.destWebhookUrlLabel), 'https://new.example/y');
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));

    await waitFor(() =>
      expect(screen.queryByText(new RegExp(`^${strings.destinationUrlSetByApp}`))).toBeNull(),
    );
  });
});

describe('fill dialog saved-URL suggestions', () => {
  it('lists the suggestions for the row and a pick copies through the client, reported like a paste', async () => {
    const user = userEvent.setup();
    const row = buildPendingDiscord({ ownerKind: 'app', ownerAppId: 'chores4irl' });
    const saved = {
      ...row,
      pending: false,
      state: 'active' as const,
      filledBy: 'operator' as const,
    };
    const client = buildFillClient({
      rows: [row],
      saved,
      overrides: {
        listUrlSuggestions: vi.fn().mockResolvedValue([
          {
            name: 'app_filled',
            kind: 'business',
            maskedUrl: 'https://hooks.example.com/****',
            enabled: true,
          },
        ]),
        copyDestinationUrl: vi.fn().mockResolvedValue(saved),
      },
    });
    renderSection(client);

    await chooseRowAction({ user, row: 'ops_discord', name: 'Set URL for ops_discord' });
    const dialog = screen.getByRole('dialog');
    await user.click(
      await within(dialog).findByRole('button', {
        name: /copied from app_filled$/,
      }),
    );
    expect(dialog.textContent?.includes('/****')).toBe(false);
    expect(client.listHeartbeats).toHaveBeenCalledTimes(1);
    expect(client.listRoutes).toHaveBeenCalledTimes(1);

    await waitFor(() => expect(client.copyDestinationUrl).toHaveBeenCalledTimes(1));
    expect(vi.mocked(client.listUrlSuggestions).mock.calls[0]?.[0]).toEqual({
      name: 'ops_discord',
    });
    expect(vi.mocked(client.copyDestinationUrl).mock.calls[0]?.[0]).toEqual({
      name: 'ops_discord',
      source: 'app_filled',
    });
    expect(client.updateDestination).not.toHaveBeenCalled();
    expect(
      await screen.findByText(strings.fillStatusActive({ name: 'ops_discord' })),
    ).toBeVisible();
  });
});

describe('fill status line and the post-save refresh', () => {
  it.each([
    ['Disable family_ntfy', 'family_ntfy', 'Confirm disable family_ntfy'],
    ['Send test to family_ntfy', 'family_ntfy', null],
  ])('clears the "now active" status when "%s" starts', async (menuName, row, confirmName) => {
    const user = userEvent.setup();
    const pending = buildPendingDiscord();
    const other = buildDestination({ name: 'family_ntfy' });
    const client = buildFillClient({ rows: [pending, other] });
    renderSection(client);

    await chooseRowAction({ user, row: 'ops_discord', name: 'Set URL for ops_discord' });
    await user.type(screen.getByLabelText(strings.destDiscordUrlLabel), FILL_URL);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    await screen.findByText(strings.fillStatusActive({ name: 'ops_discord' }));

    await openRowMenu({ user, row });
    await user.click(screen.getByRole('menuitem', { name: new RegExp(`^${menuName}`) }));
    if (confirmName !== null) {
      await user.click(button(confirmName));
    }

    await waitFor(() =>
      expect(screen.queryByText(strings.fillStatusActive({ name: 'ops_discord' }))).toBeNull(),
    );
  });

  it('clears the "now active" status when a delete is confirmed', async () => {
    const user = userEvent.setup();
    const client = buildFillClient({
      rows: [buildPendingDiscord(), buildDestination({ name: 'family_ntfy' })],
    });
    renderSection(client);

    await chooseRowAction({ user, row: 'ops_discord', name: 'Set URL for ops_discord' });
    await user.type(screen.getByLabelText(strings.destDiscordUrlLabel), FILL_URL);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    await screen.findByText(strings.fillStatusActive({ name: 'ops_discord' }));

    await chooseRowAction({ user, row: 'family_ntfy', name: 'Delete family_ntfy' });
    await user.click(button('Confirm delete family_ntfy'));

    await waitFor(() =>
      expect(screen.queryByText(strings.fillStatusActive({ name: 'ops_discord' }))).toBeNull(),
    );
  });

  it('clears the status when Add opens', async () => {
    const user = userEvent.setup();
    const client = buildFillClient({
      rows: [buildPendingDiscord(), buildDestination({ name: 'family_ntfy' })],
    });
    renderSection(client);

    await chooseRowAction({ user, row: 'ops_discord', name: 'Set URL for ops_discord' });
    await user.type(screen.getByLabelText(strings.destDiscordUrlLabel), FILL_URL);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    await screen.findByText(strings.fillStatusActive({ name: 'ops_discord' }));

    await user.click(screen.getByRole('button', { name: strings.addDestinationAction }));
    expect(screen.queryByText(strings.fillStatusActive({ name: 'ops_discord' }))).toBeNull();
  });

  it('shows no row-gone notice while the post-save refresh is in flight', async () => {
    const user = userEvent.setup();
    const row = buildPendingDiscord();
    const refresh = deferred<DestinationSummary[]>();
    const client = buildFillClient({ rows: [row] });
    vi.mocked(client.listDestinations)
      .mockReset()
      .mockResolvedValueOnce([row])
      .mockReturnValueOnce(refresh.promise);
    renderSection(client);

    await chooseRowAction({ user, row: 'ops_discord', name: 'Set URL for ops_discord' });
    await user.type(screen.getByLabelText(strings.destDiscordUrlLabel), FILL_URL);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    await waitFor(() => expect(client.updateDestination).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(client.listDestinations).toHaveBeenCalledTimes(2));

    // The refresh is held: the dialog is still open and must not claim the row is gone.
    expect(screen.queryByText(strings.editRowGone)).toBeNull();
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    refresh.resolve([{ ...row, pending: false }]);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.queryByText(strings.editRowGone)).toBeNull();
  });
});

describe('refresh signal', () => {
  it('fetches once on mount and exactly once more when the signal changes', async () => {
    const client = buildClient();
    const { rerender } = render(<SectionHost client={client} refreshSignal={0} />);
    await waitFor(() => expect(client.listDestinations).toHaveBeenCalledTimes(1));

    rerender(<SectionHost client={client} refreshSignal={1} />);

    await waitFor(() => expect(client.listDestinations).toHaveBeenCalledTimes(2));
  });
});
