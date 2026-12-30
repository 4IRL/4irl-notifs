import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import App from './App';
import { ApiError } from './api/client';
import type { ApiClient } from './api/client';
import { DEFAULT_DELIVERIES_LIMIT } from './api/deliveryClient';
import type { DeliveryApiClient, DestinationSummary, HeldMessages } from './api/deliveryClient';
import type { PersonApiClient } from './api/personClient';
import { TICK_MS } from './components/heartbeatRowState';
import { strings } from './strings';
import { chooseRowAction, openRowMenu } from './test-row-menu';

// buildFakeClient returns an ApiClient test double with vi.fn() methods,
// overridable per test.
function buildFakeClient(overrides: Partial<ApiClient> = {}): ApiClient {
  return {
    provision: vi.fn().mockResolvedValue({
      userId: 'u_abcdefgh23456777',
      appId: 'urls4irl',
      personHash: 'abcdefgh23456777',
      topicPattern: 'urls4irl-abcdefgh23456777-*',
      token: 'tk_generated',
    }),
    resetPassword: vi.fn().mockResolvedValue({
      userId: 'u_abcdefgh23456777',
      appId: 'urls4irl',
      password: 'abcd-efgh-ijkm-npqr',
    }),
    deprovision: vi.fn().mockResolvedValue(undefined),
    listUsers: vi.fn().mockResolvedValue([]),
    deleteUser: vi.fn().mockResolvedValue(undefined),
    provisionApp: vi.fn().mockImplementation(({ appId }: { appId: string }) =>
      Promise.resolve({
        appId,
        publisherUserId: `${appId}-publisher`,
        topicPattern: `${appId}-*`,
        createdAt: '2026-11-03T10:00:00Z',
        updatedAt: '2026-11-03T11:00:00Z',
      }),
    ),
    deprovisionApp: vi.fn().mockResolvedValue(undefined),
    testNotify: vi.fn().mockResolvedValue({ results: [] }),
    ...overrides,
  };
}

// buildFakePersonClient returns a PersonApiClient test double with vi.fn()
// methods, overridable per test.
function buildFakePersonClient(overrides: Partial<PersonApiClient> = {}): PersonApiClient {
  return {
    listPeople: vi.fn().mockResolvedValue([]),
    listApps: vi.fn().mockResolvedValue([]),
    createApp: vi.fn().mockResolvedValue({
      appId: 'urls4irl',
      displayName: 'URLs4IRL',
      description: null,
      createdAt: '2026-07-25T10:00:00Z',
    }),
    updateApp: vi.fn().mockResolvedValue({
      appId: 'urls4irl',
      displayName: 'URLs4IRL',
      description: null,
      createdAt: '2026-07-25T10:00:00Z',
    }),
    deleteApp: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

// buildFakeDeliveryClient returns a full DeliveryApiClient test double with
// vi.fn() methods that default to benign values, overridable per test.
function buildFakeDeliveryClient(overrides: Partial<DeliveryApiClient> = {}): DeliveryApiClient {
  return {
    getReadiness: vi.fn().mockResolvedValue({
      kind: 'ok',
      schemaVersion: 4,
      expectedSchemaVersion: 4,
      heartbeatChecker: { lastTickAt: '2026-10-19T09:00:00Z', stale: false },
      lastMigrationFailure: null,
    }),
    listDestinations: vi.fn().mockResolvedValue([]),
    getDestination: vi.fn(),
    createDestination: vi.fn(),
    updateDestination: vi.fn(),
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

// The Users table and the Send-test-notification table both render subscriber
// identifiers/emails, so a document-wide text query can match either. Scope
// user-row / email lookups to a specific section (found by its heading) so a
// coincidental match in the send-test table never makes these queries ambiguous.
function sectionByHeading(name: string): HTMLElement {
  const section = screen.getByRole('heading', { name }).closest('section');
  if (section === null) {
    throw new Error(`section for heading "${name}" not found`);
  }
  return section;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Lets any stray follow-up fetch land so an "exactly N" count assertion is meaningful. */
async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('App', () => {
  it('renders the app title and both sections', async () => {
    render(<App client={buildFakeClient()} />);

    expect(screen.getByRole('heading', { name: strings.appTitle })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: strings.provisionHeading })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: strings.usersHeading })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText(strings.usersEmpty)).toBeInTheDocument());
  });

  it('loads and lists users on mount', async () => {
    const client = buildFakeClient({
      listUsers: vi.fn().mockResolvedValue([
        {
          userId: 'u_abcdefgh23456777',
          apps: ['urls4irl'],
          topicPatterns: ['urls4irl-abcdefgh23456777-*'],
        },
      ]),
    });
    render(<App client={client} />);

    expect(
      await within(sectionByHeading(strings.usersHeading)).findByText('u_abcdefgh23456777'),
    ).toBeInTheDocument();
    expect(client.listUsers).toHaveBeenCalled();
  });

  it('provisioning a user shows the token and refreshes the user list', async () => {
    const listUsers = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValue([
        {
          userId: 'u_abcdefgh23456777',
          apps: ['urls4irl'],
          topicPatterns: ['urls4irl-abcdefgh23456777-*'],
        },
      ]);
    const client = buildFakeClient({ listUsers });
    render(<App client={client} />);

    await userEvent.type(screen.getByLabelText(strings.appIdLabel), 'urls4irl');
    await userEvent.type(screen.getByLabelText(strings.emailLabel), 'alice@example.com');
    await userEvent.click(screen.getByRole('button', { name: strings.provisionAction }));

    expect(await screen.findByText('tk_generated')).toBeInTheDocument();
    await waitFor(() =>
      expect(client.provision).toHaveBeenCalledWith({
        appId: 'urls4irl',
        email: 'alice@example.com',
      }),
    );
    // list refreshed: mount call + post-provision refresh
    await waitFor(() => expect(listUsers.mock.calls.length).toBeGreaterThanOrEqual(2));
  });

  it('provision for an app with no approved binding shows the try-again copy and refreshes nothing', async () => {
    const listUsers = vi.fn().mockResolvedValue([]);
    const provision = vi
      .fn()
      .mockRejectedValue(new ApiError({ status: 404, message: 'app has no approved binding' }));
    const personClient = buildFakePersonClient();
    const client = buildFakeClient({ listUsers, provision });
    render(<App client={client} personClient={personClient} />);
    await waitFor(() => expect(personClient.listPeople).toHaveBeenCalledTimes(1));

    await userEvent.type(screen.getByLabelText(strings.appIdLabel), 'urls4irl');
    await userEvent.type(screen.getByLabelText(strings.emailLabel), 'alice@example.com');
    await userEvent.click(screen.getByRole('button', { name: strings.provisionAction }));

    expect(
      await screen.findByText(strings.appNotBoundRetryError({ appId: 'urls4irl' })),
    ).toBeInTheDocument();
    expect(screen.queryByText(/add it again/)).not.toBeInTheDocument();
    expect(listUsers).toHaveBeenCalledTimes(1);
    expect(personClient.listPeople).toHaveBeenCalledTimes(1);
  });

  it('provision shows a 404 with any other message unchanged', async () => {
    const provision = vi
      .fn()
      .mockRejectedValue(new ApiError({ status: 404, message: 'publisher not found' }));
    render(<App client={buildFakeClient({ provision })} />);

    await userEvent.type(screen.getByLabelText(strings.appIdLabel), 'urls4irl');
    await userEvent.type(screen.getByLabelText(strings.emailLabel), 'alice@example.com');
    await userEvent.click(screen.getByRole('button', { name: strings.provisionAction }));

    expect(await screen.findByText('publisher not found')).toBeInTheDocument();
  });

  describe('test-notify errors', () => {
    async function sendTest(testNotify: ApiClient['testNotify']) {
      const client = buildFakeClient({
        listUsers: vi
          .fn()
          .mockResolvedValue([
            { userId: 'u_76gzqgp4byjl6dje', apps: ['urls4irl'], topicPatterns: ['urls4irl-*'] },
          ]),
        testNotify,
      });
      render(<App client={client} />);
      await userEvent.click(
        await screen.findByRole('checkbox', {
          name: strings.sendTestSelectAria({ who: 'u_76gzqgp4byjl6dje' }),
        }),
      );
      await userEvent.click(screen.getByRole('button', { name: strings.sendTestAction }));
    }

    it('shows the try-again copy for a not-bound 404', async () => {
      await sendTest(
        vi
          .fn()
          .mockRejectedValue(new ApiError({ status: 404, message: 'app has no approved binding' })),
      );

      expect(
        await screen.findByText(strings.appNotBoundRetryError({ appId: 'urls4irl' })),
      ).toBeInTheDocument();
    });

    it('shows a 404 with any other message unchanged', async () => {
      await sendTest(
        vi.fn().mockRejectedValue(new ApiError({ status: 404, message: 'publisher not found' })),
      );

      expect(await screen.findByText('publisher not found')).toBeInTheDocument();
    });
  });

  it('deleting a user calls the client and refreshes', async () => {
    const listUsers = vi
      .fn()
      .mockResolvedValueOnce([{ userId: 'u_abcdefgh23456777', apps: [], topicPatterns: [] }])
      .mockResolvedValue([]);
    const client = buildFakeClient({ listUsers });
    render(<App client={client} />);

    const row = (await screen.findByText('u_abcdefgh23456777')).closest('tr');
    if (row === null) {
      throw new Error('user row not found');
    }
    await userEvent.click(
      within(row).getByRole('button', { name: `${strings.deleteAction} u_abcdefgh23456777` }),
    );
    await userEvent.click(
      screen.getByRole('button', {
        name: `${strings.confirmDeleteAction} u_abcdefgh23456777`,
      }),
    );

    await waitFor(() =>
      expect(client.deleteUser).toHaveBeenCalledWith({ userId: 'u_abcdefgh23456777' }),
    );
  });

  it('shows the ApiError message when deleting a user fails', async () => {
    const listUsers = vi
      .fn()
      .mockResolvedValue([{ userId: 'u_abcdefgh23456777', apps: [], topicPatterns: [] }]);
    const deleteUser = vi
      .fn()
      .mockRejectedValue(
        new ApiError({ status: 404, message: 'user u_abcdefgh23456777 does not exist' }),
      );
    const client = buildFakeClient({ listUsers, deleteUser });
    render(<App client={client} />);

    const row = (await screen.findByText('u_abcdefgh23456777')).closest('tr');
    if (row === null) {
      throw new Error('user row not found');
    }
    await userEvent.click(
      within(row).getByRole('button', { name: `${strings.deleteAction} u_abcdefgh23456777` }),
    );
    await userEvent.click(
      screen.getByRole('button', {
        name: `${strings.confirmDeleteAction} u_abcdefgh23456777`,
      }),
    );

    expect(
      await screen.findByText(
        strings.deleteUserFailed({ detail: 'user u_abcdefgh23456777 does not exist' }),
      ),
    ).toBeInTheDocument();
  });

  it('shows the generic error message when a deprovision fails with a non-ApiError', async () => {
    const listUsers = vi.fn().mockResolvedValue([
      {
        userId: 'u_abcdefgh23456777',
        apps: ['urls4irl'],
        topicPatterns: ['urls4irl-abcdefgh23456777-*'],
      },
    ]);
    const deprovision = vi.fn().mockRejectedValue(new Error('network down'));
    const client = buildFakeClient({ listUsers, deprovision });
    render(<App client={client} />);

    const row = (
      await within(sectionByHeading(strings.usersHeading)).findByText('u_abcdefgh23456777')
    ).closest('tr');
    if (row === null) {
      throw new Error('user row not found');
    }
    await userEvent.click(
      within(row).getByRole('button', { name: `${strings.deprovisionAction} urls4irl` }),
    );
    await userEvent.click(
      screen.getByRole('button', { name: `${strings.confirmDeprovisionAction} urls4irl` }),
    );

    expect(
      await screen.findByText(
        strings.deprovisionFailed({ appId: 'urls4irl', detail: strings.genericError }),
      ),
    ).toBeInTheDocument();
  });

  it('shows the not-found-or-no-grant wording when a deprovision fails with a 404', async () => {
    const listUsers = vi.fn().mockResolvedValue([
      {
        userId: 'u_abcdefgh23456777',
        apps: ['urls4irl'],
        topicPatterns: ['urls4irl-abcdefgh23456777-*'],
      },
    ]);
    const deprovision = vi
      .fn()
      .mockRejectedValue(new ApiError({ status: 404, message: 'user does not exist' }));
    const client = buildFakeClient({ listUsers, deprovision });
    render(<App client={client} />);

    const row = (
      await within(sectionByHeading(strings.usersHeading)).findByText('u_abcdefgh23456777')
    ).closest('tr');
    if (row === null) {
      throw new Error('user row not found');
    }
    await userEvent.click(
      within(row).getByRole('button', { name: `${strings.deprovisionAction} urls4irl` }),
    );
    await userEvent.click(
      screen.getByRole('button', { name: `${strings.confirmDeprovisionAction} urls4irl` }),
    );

    expect(
      await screen.findByText(
        strings.deprovisionFailed({ appId: 'urls4irl', detail: strings.deprovisionNotFound }),
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/user does not exist/)).not.toBeInTheDocument();
  });

  it('shows the generic error message when the initial user load fails', async () => {
    const listUsers = vi.fn().mockRejectedValue(new Error('network down'));
    const client = buildFakeClient({ listUsers });
    render(<App client={client} />);

    expect(
      await screen.findByText(strings.usersLoadFailed({ detail: strings.genericError })),
    ).toBeInTheDocument();
  });

  it('clears the action error once a later action succeeds', async () => {
    const listUsers = vi.fn().mockResolvedValue([
      {
        userId: 'u_abcdefgh23456777',
        apps: ['urls4irl'],
        topicPatterns: ['urls4irl-abcdefgh23456777-*'],
      },
    ]);
    const deprovision = vi
      .fn()
      .mockRejectedValueOnce(new ApiError({ status: 500, message: 'ntfy CLI failed' }))
      .mockResolvedValue(undefined);
    const client = buildFakeClient({ listUsers, deprovision });
    render(<App client={client} />);

    const row = (
      await within(sectionByHeading(strings.usersHeading)).findByText('u_abcdefgh23456777')
    ).closest('tr');
    if (row === null) {
      throw new Error('user row not found');
    }
    // Each deprovision is now a two-step confirm (trigger → confirm); the
    // ConfirmButton reverts to its trigger after firing.
    async function clickDeprovision() {
      await userEvent.click(
        within(row!).getByRole('button', { name: `${strings.deprovisionAction} urls4irl` }),
      );
      await userEvent.click(
        screen.getByRole('button', { name: `${strings.confirmDeprovisionAction} urls4irl` }),
      );
    }

    await clickDeprovision();
    const failedText = strings.deprovisionFailed({ appId: 'urls4irl', detail: 'ntfy CLI failed' });
    expect(await screen.findByText(failedText)).toBeInTheDocument();

    await clickDeprovision();
    await waitFor(() => expect(screen.queryByText(failedText)).not.toBeInTheDocument());
  });

  it('renders the people table with data when a personClient is supplied', async () => {
    const personClient = buildFakePersonClient({
      listPeople: vi.fn().mockResolvedValue([
        {
          personHash: '76gzqgp4byjl6dje',
          email: 'alice@example.com',
          createdAt: '2026-07-19T18:12:03Z',
        },
      ]),
    });
    render(<App client={buildFakeClient()} personClient={personClient} />);

    expect(screen.getByRole('heading', { name: strings.peopleHeading })).toBeInTheDocument();
    expect(await screen.findByText('alice@example.com')).toBeInTheDocument();
    expect(personClient.listPeople).toHaveBeenCalled();
  });

  it('does not render the people section when no personClient is supplied', async () => {
    render(<App client={buildFakeClient()} />);

    await waitFor(() => expect(screen.getByText(strings.usersEmpty)).toBeInTheDocument());
    expect(screen.queryByRole('heading', { name: strings.peopleHeading })).not.toBeInTheDocument();
  });

  it('shows the people error but keeps the users table working when the person service fails', async () => {
    const personClient = buildFakePersonClient({
      listPeople: vi.fn().mockRejectedValue(new ApiError({ status: 503, message: 'worker down' })),
    });
    const client = buildFakeClient({
      listUsers: vi
        .fn()
        .mockResolvedValue([{ userId: 'u_abcdefgh23456777', apps: [], topicPatterns: [] }]),
    });
    render(<App client={client} personClient={personClient} />);

    expect(await screen.findByText('worker down')).toBeInTheDocument();
    expect(await screen.findByText('u_abcdefgh23456777')).toBeInTheDocument();
    // The people-load failure must never populate the shared error banner.
    expect(screen.queryByText(strings.genericError)).not.toBeInTheDocument();
  });

  it('refreshes the people list after a successful provision', async () => {
    const personClient = buildFakePersonClient();
    const client = buildFakeClient();
    render(<App client={client} personClient={personClient} />);

    await waitFor(() => expect(personClient.listPeople).toHaveBeenCalledTimes(1));

    await userEvent.type(screen.getByLabelText(strings.appIdLabel), 'urls4irl');
    await userEvent.type(screen.getByLabelText(strings.emailLabel), 'alice@example.com');
    await userEvent.click(screen.getByRole('button', { name: strings.provisionAction }));

    await waitFor(() => expect(personClient.listPeople).toHaveBeenCalledTimes(2));
  });

  it('shows the email in the users table when the person client resolves the matching person', async () => {
    const listUsers = vi.fn().mockResolvedValue([
      {
        userId: 'u_76gzqgp4byjl6dje',
        apps: ['urls4irl'],
        topicPatterns: ['urls4irl-76gzqgp4byjl6dje-*'],
      },
    ]);
    const client = buildFakeClient({ listUsers });
    const personClient = buildFakePersonClient({
      listPeople: vi.fn().mockResolvedValue([
        {
          personHash: '76gzqgp4byjl6dje',
          email: 'alice@example.com',
          createdAt: '2026-07-19T18:12:03Z',
        },
      ]),
    });
    render(<App client={client} personClient={personClient} />);

    // The email is expected in both the Users table (via emailByPersonHash)
    // and the People table (its own email column) once people load. Scope each
    // assertion to its section — the send-test table also renders the resolved
    // email, so a document-wide count is no longer the right signal.
    await waitFor(() =>
      expect(
        within(sectionByHeading(strings.usersHeading)).getByText('alice@example.com'),
      ).toBeInTheDocument(),
    );
    expect(
      within(sectionByHeading(strings.peopleHeading)).getByText('alice@example.com'),
    ).toBeInTheDocument();
    expect(screen.queryByText('u_76gzqgp4byjl6dje')).not.toBeInTheDocument();
  });

  it('resets a person password from the Users list with the row app and joined email, leaving the banner and lists alone', async () => {
    const user = userEvent.setup();
    const listUsers = vi.fn().mockResolvedValue([
      {
        userId: 'u_76gzqgp4byjl6dje',
        apps: ['urls4irl'],
        topicPatterns: ['urls4irl-76gzqgp4byjl6dje-*'],
      },
    ]);
    const client = buildFakeClient({ listUsers });
    const personClient = buildFakePersonClient({
      listPeople: vi.fn().mockResolvedValue([
        {
          personHash: '76gzqgp4byjl6dje',
          email: 'alice@example.com',
          createdAt: '2026-07-19T18:12:03Z',
        },
      ]),
    });
    render(<App client={client} personClient={personClient} />);
    const users = sectionByHeading(strings.usersHeading);

    await user.click(
      await within(users).findByRole('button', {
        name: strings.resetPasswordTriggerNamed({ user: 'alice@example.com' }),
      }),
    );
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', {
        name: strings.resetPasswordConfirmNamed({ user: 'alice@example.com' }),
      }),
    );

    expect(
      await within(screen.getByRole('dialog')).findByDisplayValue('abcd-efgh-ijkm-npqr'),
    ).toBeInTheDocument();
    expect(client.resetPassword).toHaveBeenCalledWith({
      appId: 'urls4irl',
      email: 'alice@example.com',
    });
    expect(listUsers).toHaveBeenCalledTimes(1);
    expect(personClient.listPeople).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('backs out of the Users reset-password confirm on Escape without resetting or revealing a password', async () => {
    const user = userEvent.setup();
    const client = buildFakeClient({
      listUsers: vi.fn().mockResolvedValue([
        {
          userId: 'u_76gzqgp4byjl6dje',
          apps: ['urls4irl'],
          topicPatterns: ['urls4irl-76gzqgp4byjl6dje-*'],
        },
      ]),
    });
    const personClient = buildFakePersonClient({
      listPeople: vi.fn().mockResolvedValue([
        {
          personHash: '76gzqgp4byjl6dje',
          email: 'alice@example.com',
          createdAt: '2026-07-19T18:12:03Z',
        },
      ]),
    });
    render(<App client={client} personClient={personClient} />);
    const users = sectionByHeading(strings.usersHeading);
    const triggerName = strings.resetPasswordTriggerNamed({ user: 'alice@example.com' });

    await user.click(await within(users).findByRole('button', { name: triggerName }));
    expect(
      within(screen.getByRole('dialog')).getByText(strings.resetPasswordNotice),
    ).toBeInTheDocument();
    await user.keyboard('{Escape}');

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByText(strings.resetPasswordNotice)).not.toBeInTheDocument();
    expect(within(users).getByRole('button', { name: triggerName })).toHaveFocus();
    expect(client.resetPassword).not.toHaveBeenCalled();
    expect(screen.queryByDisplayValue('abcd-efgh-ijkm-npqr')).not.toBeInTheDocument();
  });

  it('offers no Reset action when the email is not known (no person client)', async () => {
    const client = buildFakeClient({
      listUsers: vi.fn().mockResolvedValue([
        {
          userId: 'u_76gzqgp4byjl6dje',
          apps: ['urls4irl'],
          topicPatterns: ['urls4irl-76gzqgp4byjl6dje-*'],
        },
      ]),
    });
    render(<App client={client} />);

    await waitFor(() =>
      expect(
        within(sectionByHeading(strings.usersHeading)).getByText(strings.resetPasswordUnavailable),
      ).toBeInTheDocument(),
    );
    expect(screen.queryByRole('button', { name: /^Reset password for/ })).not.toBeInTheDocument();
  });

  it('renders raw userIds in the users table when no personClient is supplied', async () => {
    const client = buildFakeClient({
      listUsers: vi
        .fn()
        .mockResolvedValue([{ userId: 'u_abcdefgh23456777', apps: [], topicPatterns: [] }]),
    });
    render(<App client={client} />);

    expect(await screen.findByText('u_abcdefgh23456777')).toBeInTheDocument();
  });

  it('deletes a person via full teardown (deleteUser with the derived ntfy id) after confirming', async () => {
    const client = buildFakeClient();
    const personClient = buildFakePersonClient({
      listPeople: vi.fn().mockResolvedValue([
        {
          personHash: '76gzqgp4byjl6dje',
          email: 'alice@example.com',
          createdAt: '2026-07-19T18:12:03Z',
        },
      ]),
    });
    render(<App client={client} personClient={personClient} />);

    const row = (await screen.findByText('alice@example.com')).closest('tr');
    if (row === null) {
      throw new Error('person row not found');
    }
    await userEvent.click(
      within(row).getByRole('button', { name: `${strings.deleteAction} alice@example.com` }),
    );
    await userEvent.click(
      screen.getByRole('button', {
        name: `${strings.confirmDeleteAction} alice@example.com`,
      }),
    );

    await waitFor(() =>
      expect(client.deleteUser).toHaveBeenCalledWith({ userId: 'u_76gzqgp4byjl6dje' }),
    );
  });

  it('reloads the personal destinations after a person is deleted', async () => {
    const client = buildFakeClient();
    const deliveryClient = buildFakeDeliveryClient();
    const personClient = buildFakePersonClient({
      listPeople: vi.fn().mockResolvedValue([
        {
          personHash: '76gzqgp4byjl6dje',
          email: 'alice@example.com',
          createdAt: '2026-07-19T18:12:03Z',
        },
      ]),
    });
    render(
      <App
        client={client}
        personClient={personClient}
        deliveryClient={deliveryClient}
        personalDestinationsEnabled
      />,
    );
    // The section sits on the People tab, which is the landing tab here, so it loads eagerly.
    await waitFor(() => expect(deliveryClient.listPersonalDestinations).toHaveBeenCalledTimes(1));

    const row = (await screen.findByText('alice@example.com')).closest('tr');
    if (row === null) {
      throw new Error('person row not found');
    }
    await userEvent.click(
      within(row).getByRole('button', { name: `${strings.deleteAction} alice@example.com` }),
    );
    await userEvent.click(
      screen.getByRole('button', {
        name: `${strings.confirmDeleteAction} alice@example.com`,
      }),
    );

    await waitFor(() => expect(client.deleteUser).toHaveBeenCalled());
    await waitFor(() => expect(deliveryClient.listPersonalDestinations).toHaveBeenCalledTimes(2));
  });

  describe('People union with webhook-only hashes', () => {
    const ALICE = {
      personHash: '76gzqgp4byjl6dje',
      email: 'alice@example.com',
      createdAt: '2026-07-19T18:12:03Z',
    };
    const WEBHOOK_HASH = 'kfhnlmh2yvc2gzky';

    function personalRow({ id, personHash }: { id: number; personHash: string }) {
      return {
        id,
        personHash,
        label: `Label ${id}`,
        type: 'discord' as const,
        config: {},
        secrets: { webhook_url: 'https://discord.com/****' },
        enabled: true,
        disabledBy: null,
        disabledReason: null,
        registeredByAppId: 'urls4irl',
        registrarRemoved: false,
        optedInAppIds: ['urls4irl'],
        createdAt: '2026-10-21T18:04:00Z',
        updatedAt: '2026-10-21T18:04:00Z',
      };
    }

    function listOf(rows: ReturnType<typeof personalRow>[]) {
      return { personalDestinations: rows, total: rows.length };
    }

    function peopleSection(): HTMLElement {
      return sectionByHeading(strings.peopleHeading);
    }

    function peopleRowOf(text: string): HTMLElement {
      const row = within(peopleSection()).getByText(text).closest('tr');
      if (row === null) {
        throw new Error(`people row for ${text} not found`);
      }
      return row;
    }

    function renderApp({
      people,
      listPersonalDestinations,
      personalDestinationsEnabled = true,
      listPeople,
    }: {
      people?: (typeof ALICE)[];
      listPersonalDestinations?: DeliveryApiClient['listPersonalDestinations'];
      personalDestinationsEnabled?: boolean;
      listPeople?: PersonApiClient['listPeople'];
    }) {
      const client = buildFakeClient();
      const personClient = buildFakePersonClient({
        listPeople: listPeople ?? vi.fn().mockResolvedValue(people ?? []),
      });
      const deliveryClient = buildFakeDeliveryClient(
        listPersonalDestinations === undefined ? {} : { listPersonalDestinations },
      );
      render(
        <App
          client={client}
          personClient={personClient}
          deliveryClient={deliveryClient}
          personalDestinationsEnabled={personalDestinationsEnabled}
        />,
      );
      return { client, personClient, deliveryClient };
    }

    it('lists a webhook-only hash after the provisioned people as Not yet, with no Delete', async () => {
      renderApp({
        people: [ALICE],
        listPersonalDestinations: vi
          .fn()
          .mockResolvedValue(listOf([personalRow({ id: 1, personHash: WEBHOOK_HASH })])),
      });

      const hashRow = await waitFor(() => peopleRowOf(WEBHOOK_HASH));
      expect(within(hashRow).getByText(strings.ntfyNotYet)).toBeInTheDocument();
      expect(within(hashRow).getByText(strings.peopleNoEmail)).toBeInTheDocument();
      expect(within(hashRow).queryByRole('button')).toBeNull();

      const aliceRow = peopleRowOf('alice@example.com');
      expect(within(aliceRow).getByText(strings.ntfyProvisioned)).toBeInTheDocument();
      expect(
        within(aliceRow).getByRole('button', { name: `${strings.deleteAction} alice@example.com` }),
      ).toBeInTheDocument();
    });

    it('shows a person who is also on a destination once', async () => {
      const { deliveryClient } = renderApp({
        people: [ALICE],
        listPersonalDestinations: vi
          .fn()
          .mockResolvedValue(listOf([personalRow({ id: 1, personHash: ALICE.personHash })])),
      });
      await waitFor(() => expect(deliveryClient.listPersonalDestinations).toHaveBeenCalled());
      await settle();

      expect(
        within(peopleSection()).getAllByText(ALICE.personHash, { selector: '.people-table__hash' }),
      ).toHaveLength(1);
      expect(within(peopleSection()).queryByText(strings.ntfyNotYet)).toBeNull();
    });

    it('lists only provisioned people when personal destinations are off', async () => {
      renderApp({ people: [ALICE], personalDestinationsEnabled: false });

      await screen.findByText('alice@example.com');
      expect(within(peopleSection()).getAllByRole('row')).toHaveLength(2);
      expect(within(peopleSection()).queryByText(strings.ntfyNotYet)).toBeNull();
    });

    it('lists provisioned people on the single-page layout (no delivery client, no tabs)', async () => {
      const personClient = buildFakePersonClient({
        listPeople: vi.fn().mockResolvedValue([ALICE]),
      });
      render(<App client={buildFakeClient()} personClient={personClient} />);

      await screen.findByText('alice@example.com');
      expect(screen.queryByRole('tablist')).toBeNull();
      expect(within(peopleSection()).getAllByRole('row')).toHaveLength(2);
      expect(within(peopleSection()).getByText(strings.ntfyProvisioned)).toBeInTheDocument();
      expect(within(peopleSection()).queryByText(strings.ntfyNotYet)).toBeNull();
    });

    it('still deletes a person through the person client with the hash', async () => {
      const { client } = renderApp({ people: [ALICE] });

      await userEvent.click(
        await screen.findByRole('button', { name: `${strings.deleteAction} alice@example.com` }),
      );
      await userEvent.click(
        screen.getByRole('button', { name: `${strings.confirmDeleteAction} alice@example.com` }),
      );

      await waitFor(() =>
        expect(client.deleteUser).toHaveBeenCalledWith({ userId: `u_${ALICE.personHash}` }),
      );
    });

    it('shows the people error and the hash-only row when the person service fails', async () => {
      renderApp({
        listPeople: vi
          .fn()
          .mockRejectedValue(new ApiError({ status: 503, message: 'worker down' })),
        listPersonalDestinations: vi
          .fn()
          .mockResolvedValue(listOf([personalRow({ id: 1, personHash: WEBHOOK_HASH })])),
      });

      expect(await within(peopleSection()).findByText('worker down')).toBeInTheDocument();
      await waitFor(() => expect(peopleRowOf(WEBHOOK_HASH)).toBeInTheDocument());
      expect(within(peopleSection()).queryByText(strings.peopleEmpty)).toBeNull();
    });

    it('hides the people table while people are loading', async () => {
      const pending = deferred<(typeof ALICE)[]>();
      renderApp({
        listPeople: vi.fn().mockReturnValue(pending.promise),
        listPersonalDestinations: vi
          .fn()
          .mockResolvedValue(listOf([personalRow({ id: 1, personHash: WEBHOOK_HASH })])),
      });

      await screen.findByText(strings.personalHeading);
      await settle();
      expect(within(peopleSection()).queryByRole('table')).toBeNull();
      expect(within(peopleSection()).getByText(strings.peopleLoading)).toBeInTheDocument();

      await act(async () => {
        pending.resolve([ALICE]);
      });
      expect(await within(peopleSection()).findByText(WEBHOOK_HASH)).toBeInTheDocument();
    });

    it('keeps the hash-only row after a later quiet personal load failure', async () => {
      const listPersonalDestinations = vi
        .fn()
        .mockResolvedValueOnce(listOf([personalRow({ id: 1, personHash: WEBHOOK_HASH })]))
        .mockRejectedValue(new ApiError({ status: 500, message: 'boom' }));
      const { client, deliveryClient } = renderApp({
        people: [ALICE],
        listPersonalDestinations,
      });
      await waitFor(() => expect(peopleRowOf(WEBHOOK_HASH)).toBeInTheDocument());

      // Deleting a person bumps the refresh signal, which reloads personal destinations quietly.
      await userEvent.click(
        within(peopleRowOf('alice@example.com')).getByRole('button', {
          name: `${strings.deleteAction} alice@example.com`,
        }),
      );
      await userEvent.click(
        screen.getByRole('button', { name: `${strings.confirmDeleteAction} alice@example.com` }),
      );
      await waitFor(() => expect(client.deleteUser).toHaveBeenCalled());
      await waitFor(() => expect(deliveryClient.listPersonalDestinations).toHaveBeenCalledTimes(2));
      await settle();

      expect(peopleRowOf(WEBHOOK_HASH)).toBeInTheDocument();
    });

    it('drops the hash-only rows after a non-quiet failed personal load (Refresh)', async () => {
      const listPersonalDestinations = vi
        .fn()
        .mockResolvedValueOnce(listOf([personalRow({ id: 1, personHash: WEBHOOK_HASH })]))
        .mockRejectedValue(new ApiError({ status: 500, message: 'boom' }));
      renderApp({ people: [ALICE], listPersonalDestinations });
      await waitFor(() => expect(peopleRowOf(WEBHOOK_HASH)).toBeInTheDocument());

      await userEvent.click(screen.getByRole('button', { name: strings.personalRefresh }));

      await waitFor(() =>
        expect(within(peopleSection()).queryByText(WEBHOOK_HASH)).not.toBeInTheDocument(),
      );
      expect(peopleRowOf('alice@example.com')).toBeInTheDocument();
    });

    it('removes the hash-only row when its only destination is deleted', async () => {
      const listPersonalDestinations = vi
        .fn()
        .mockResolvedValueOnce(listOf([personalRow({ id: 1, personHash: WEBHOOK_HASH })]))
        .mockResolvedValue(listOf([]));
      const { deliveryClient } = renderApp({
        people: [ALICE],
        listPersonalDestinations,
      });
      await waitFor(() => expect(peopleRowOf(WEBHOOK_HASH)).toBeInTheDocument());

      const personal = sectionByHeading(strings.personalHeading);
      const deleteButton = within(personal).getAllByRole('button', {
        name: (accessibleName) => accessibleName.startsWith(strings.deleteAction),
      })[0];
      await userEvent.click(deleteButton);
      const dialog = screen.getByRole('dialog', { name: strings.deletePersonalDialogTitle });
      await userEvent.click(
        within(dialog).getByRole('button', {
          name: (accessibleName) => accessibleName.startsWith(strings.confirmDeleteAction),
        }),
      );

      await waitFor(() => expect(deliveryClient.deletePersonalDestination).toHaveBeenCalled());
      await waitFor(() =>
        expect(within(peopleSection()).queryByText(WEBHOOK_HASH)).not.toBeInTheDocument(),
      );
    });

    it('shows a deleted person as one Not yet row while a destination still lists the hash', async () => {
      const listPeople = vi.fn().mockResolvedValueOnce([ALICE]).mockResolvedValue([]);
      renderApp({
        listPeople,
        listPersonalDestinations: vi
          .fn()
          .mockResolvedValue(listOf([personalRow({ id: 1, personHash: ALICE.personHash })])),
      });
      // The email now also shows under the hash in Personal destinations.
      expect(await screen.findAllByText('alice@example.com')).toHaveLength(2);

      await userEvent.click(
        within(peopleRowOf('alice@example.com')).getByRole('button', {
          name: `${strings.deleteAction} alice@example.com`,
        }),
      );
      await userEvent.click(
        screen.getByRole('button', { name: `${strings.confirmDeleteAction} alice@example.com` }),
      );

      await waitFor(() => expect(peopleRowOf(ALICE.personHash)).toBeInTheDocument());
      await waitFor(() =>
        expect(within(peopleRowOf(ALICE.personHash)).getByText(strings.ntfyNotYet)).toBeVisible(),
      );
      expect(
        within(peopleSection()).getAllByText(ALICE.personHash, { selector: '.people-table__hash' }),
      ).toHaveLength(1);
      expect(within(peopleRowOf(ALICE.personHash)).queryByRole('button')).toBeNull();
    });
  });

  it('does not render the Apps section unless appsEnabled is set', async () => {
    const personClient = buildFakePersonClient();
    render(<App client={buildFakeClient()} personClient={personClient} />);

    await waitFor(() => expect(personClient.listPeople).toHaveBeenCalled());
    expect(screen.queryByRole('heading', { name: strings.appsHeading })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: strings.addAppHeading })).not.toBeInTheDocument();
    expect(personClient.listApps).not.toHaveBeenCalled();
  });

  it('renders and loads the Apps section when appsEnabled', async () => {
    const personClient = buildFakePersonClient({
      listApps: vi.fn().mockResolvedValue([
        {
          appId: 'urls4irl',
          displayName: 'URLs4IRL',
          description: 'Shared URL app',
          createdAt: '2026-07-25T10:00:00Z',
        },
      ]),
    });
    render(<App client={buildFakeClient()} personClient={personClient} appsEnabled />);

    expect(screen.getByRole('heading', { name: strings.appsHeading })).toBeInTheDocument();
    expect(await screen.findByText('URLs4IRL')).toBeInTheDocument();
    expect(personClient.listApps).toHaveBeenCalled();
  });

  it('shows the live subscriber count for a registered app derived from the users list', async () => {
    const client = buildFakeClient({
      listUsers: vi.fn().mockResolvedValue([
        {
          userId: 'u_76gzqgp4byjl6dje',
          apps: ['urls4irl'],
          topicPatterns: ['urls4irl-76gzqgp4byjl6dje-*'],
        },
        {
          userId: 'u_abcdefgh23456777',
          apps: ['urls4irl'],
          topicPatterns: ['urls4irl-abcdefgh23456777-*'],
        },
        // Publisher identity — must NOT be counted as a subscriber.
        { userId: 'urls4irl-publisher', apps: ['urls4irl'], topicPatterns: ['urls4irl-*'] },
      ]),
    });
    const personClient = buildFakePersonClient({
      listApps: vi.fn().mockResolvedValue([
        {
          appId: 'urls4irl',
          displayName: 'URLs4IRL',
          description: null,
          createdAt: '2026-07-25T10:00:00Z',
        },
      ]),
    });
    render(<App client={client} personClient={personClient} appsEnabled />);

    // The name also labels the app in the Users table, so scope to the Apps section.
    const appsSection = (await screen.findByRole('heading', { name: strings.appsHeading })).closest(
      'section',
    );
    if (appsSection === null) {
      throw new Error('apps section not found');
    }
    const appRow = (await within(appsSection).findByText('URLs4IRL')).closest('tr');
    if (appRow === null) {
      throw new Error('app row not found');
    }
    // Two "u_" subscribers, publisher excluded.
    expect(within(appRow).getByText('2')).toBeInTheDocument();
  });

  it('adds an app: mints first, then registers metadata, and shows the minted confirmation', async () => {
    const client = buildFakeClient();
    const personClient = buildFakePersonClient();
    render(<App client={client} personClient={personClient} appsEnabled />);
    await waitFor(() => expect(client.listUsers).toHaveBeenCalled());
    await waitFor(() => expect(personClient.listApps).toHaveBeenCalled());
    const listUsersCallsBefore = vi.mocked(client.listUsers).mock.calls.length;
    const listAppsCallsBefore = vi.mocked(personClient.listApps).mock.calls.length;

    const addSection = screen
      .getByRole('heading', { name: strings.addAppHeading })
      .closest('section');
    if (addSection === null) {
      throw new Error('add-app section not found');
    }
    const form = within(addSection);
    await userEvent.type(form.getByLabelText(strings.appIdLabel), 'tasktracker');
    await userEvent.type(form.getByLabelText(strings.appDisplayNameLabel), 'Task Tracker');
    await userEvent.click(form.getByRole('button', { name: strings.addAppAction }));

    await waitFor(() => expect(personClient.createApp).toHaveBeenCalledTimes(1));
    const createArg = vi.mocked(personClient.createApp).mock.calls[0][0];
    expect(createArg).toEqual({ appId: 'tasktracker', displayName: 'Task Tracker' });
    expect(createArg).not.toHaveProperty('description');
    expect(client.provisionApp).toHaveBeenCalledWith({ appId: 'tasktracker' });
    expect(vi.mocked(client.provisionApp).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(personClient.createApp).mock.invocationCallOrder[0],
    );
    expect(
      await screen.findByText(strings.publisherMintedResult({ appId: 'tasktracker' })),
    ).toBeInTheDocument();
    expect(screen.queryByText(strings.appAlreadyRegisteredNote)).not.toBeInTheDocument();
    await waitFor(() =>
      expect(vi.mocked(client.listUsers).mock.calls.length).toBe(listUsersCallsBefore + 1),
    );
    await waitFor(() =>
      expect(vi.mocked(personClient.listApps).mock.calls.length).toBe(listAppsCallsBefore + 1),
    );
  });

  async function submitAddApp(): Promise<void> {
    const addSection = screen
      .getByRole('heading', { name: strings.addAppHeading })
      .closest('section');
    if (addSection === null) {
      throw new Error('add-app section not found');
    }
    const form = within(addSection);
    await userEvent.type(form.getByLabelText(strings.appIdLabel), 'tasktracker');
    await userEvent.type(form.getByLabelText(strings.appDisplayNameLabel), 'Task Tracker');
    await userEvent.click(form.getByRole('button', { name: strings.addAppAction }));
  }

  it('add app on an already-registered app: updates it, mints, and shows the note', async () => {
    const client = buildFakeClient();
    const personClient = buildFakePersonClient({
      createApp: vi
        .fn()
        .mockRejectedValue(new ApiError({ status: 409, message: 'app already exists' })),
    });
    render(<App client={client} personClient={personClient} appsEnabled />);
    await waitFor(() => expect(client.listUsers).toHaveBeenCalled());
    await waitFor(() => expect(personClient.listApps).toHaveBeenCalled());
    const listUsersCallsBefore = vi.mocked(client.listUsers).mock.calls.length;
    const listAppsCallsBefore = vi.mocked(personClient.listApps).mock.calls.length;

    await submitAddApp();

    expect(
      await screen.findByText(strings.publisherMintedResult({ appId: 'tasktracker' })),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(vi.mocked(client.listUsers).mock.calls.length).toBe(listUsersCallsBefore + 1),
    );
    await waitFor(() =>
      expect(vi.mocked(personClient.listApps).mock.calls.length).toBe(listAppsCallsBefore + 1),
    );
    const updateArg = vi.mocked(personClient.updateApp).mock.calls[0][0];
    expect(updateArg).toEqual({ appId: 'tasktracker', displayName: 'Task Tracker' });
    expect(updateArg).not.toHaveProperty('description');
    expect(client.provisionApp).toHaveBeenCalledWith({ appId: 'tasktracker' });
    const addSection = screen
      .getByRole('heading', { name: strings.addAppHeading })
      .closest('section');
    if (addSection === null) {
      throw new Error('add-app section not found');
    }
    expect(within(addSection).getByRole('status')).toHaveTextContent(
      strings.appAlreadyRegisteredNote,
    );
    expect(within(addSection).queryByRole('alert')).not.toBeInTheDocument();
  });

  it('add app with a non-409 createApp failure after a mint shows the prefixed error', async () => {
    const client = buildFakeClient();
    const personClient = buildFakePersonClient({
      createApp: vi.fn().mockRejectedValue(new ApiError({ status: 500, message: 'registry down' })),
    });
    render(<App client={client} personClient={personClient} appsEnabled />);

    await submitAddApp();

    expect(
      await screen.findByText(`${strings.publisherMintedButRegisterFailed}registry down`),
    ).toBeInTheDocument();
    expect(personClient.updateApp).not.toHaveBeenCalled();
    expect(client.provisionApp).toHaveBeenCalledTimes(1);
  });

  it('add app with a not-bound mint 404 shows the add-it-again copy and touches no registry or user list', async () => {
    const client = buildFakeClient({
      provisionApp: vi
        .fn()
        .mockRejectedValue(new ApiError({ status: 404, message: 'app has no approved binding' })),
    });
    const personClient = buildFakePersonClient();
    render(<App client={client} personClient={personClient} appsEnabled />);
    await waitFor(() => expect(client.listUsers).toHaveBeenCalled());
    const listUsersCallsBefore = vi.mocked(client.listUsers).mock.calls.length;

    await submitAddApp();

    expect(
      await screen.findByText(strings.appNotBoundError({ appId: 'tasktracker' })),
    ).toBeInTheDocument();
    expect(personClient.createApp).not.toHaveBeenCalled();
    expect(personClient.updateApp).not.toHaveBeenCalled();
    expect(vi.mocked(client.listUsers).mock.calls.length).toBe(listUsersCallsBefore);
  });

  it.each([
    { status: 409, message: 'publisher mint in progress' },
    { status: 503, message: 'upstream unavailable' },
    { status: 404, message: 'publisher not found' },
  ])(
    'add app with a mint $status shows the server message and never registers',
    async (failure) => {
      const client = buildFakeClient({
        provisionApp: vi.fn().mockRejectedValue(new ApiError(failure)),
      });
      const personClient = buildFakePersonClient();
      render(<App client={client} personClient={personClient} appsEnabled />);
      await waitFor(() => expect(client.listUsers).toHaveBeenCalled());
      const listUsersCallsBefore = vi.mocked(client.listUsers).mock.calls.length;

      await submitAddApp();

      expect(await screen.findByText(failure.message)).toBeInTheDocument();
      expect(vi.mocked(client.listUsers).mock.calls.length).toBe(listUsersCallsBefore);
      expect(
        screen.queryByText(strings.appNotBoundError({ appId: 'tasktracker' })),
      ).not.toBeInTheDocument();
      expect(personClient.createApp).not.toHaveBeenCalled();
      expect(personClient.updateApp).not.toHaveBeenCalled();
    },
  );

  it('add app 409 then updateApp failure after a mint shows the prefixed error and refreshes apps', async () => {
    const client = buildFakeClient();
    const personClient = buildFakePersonClient({
      createApp: vi
        .fn()
        .mockRejectedValue(new ApiError({ status: 409, message: 'app already exists' })),
      updateApp: vi.fn().mockRejectedValue(new ApiError({ status: 500, message: 'update failed' })),
    });
    render(<App client={client} personClient={personClient} appsEnabled />);
    await waitFor(() => expect(personClient.listApps).toHaveBeenCalled());
    const listAppsCallsBefore = vi.mocked(personClient.listApps).mock.calls.length;

    await submitAddApp();

    expect(
      await screen.findByText(`${strings.publisherMintedButRegisterFailed}update failed`),
    ).toBeInTheDocument();
    expect(client.provisionApp).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(vi.mocked(personClient.listApps).mock.calls.length).toBeGreaterThan(
        listAppsCallsBefore,
      ),
    );
  });

  describe('re-mint token failures', () => {
    async function remintWith(provisionApp: ApiClient['provisionApp']) {
      const client = buildFakeClient({ provisionApp });
      const personClient = buildFakePersonClient({
        listApps: vi.fn().mockResolvedValue([
          {
            appId: 'urls4irl',
            displayName: 'URLs4IRL',
            description: null,
            createdAt: '2026-07-25T10:00:00Z',
          },
        ]),
      });
      render(<App client={client} personClient={personClient} appsEnabled />);
      await userEvent.click(
        await screen.findByRole('button', { name: `${strings.editAction} URLs4IRL` }),
      );
      const dialog = screen.getByRole('dialog');
      await userEvent.click(
        within(dialog).getByRole('button', { name: strings.remintTokenAction }),
      );
      return dialog;
    }

    it('shows the try-again copy for a not-bound 404', async () => {
      const dialog = await remintWith(
        vi
          .fn()
          .mockRejectedValue(new ApiError({ status: 404, message: 'app has no approved binding' })),
      );

      await waitFor(() =>
        expect(within(dialog).getByRole('alert')).toHaveTextContent(
          strings.appNotBoundRetryError({ appId: 'urls4irl' }),
        ),
      );
    });

    it('shows a 404 with any other message unchanged', async () => {
      const dialog = await remintWith(
        vi.fn().mockRejectedValue(new ApiError({ status: 404, message: 'publisher not found' })),
      );

      await waitFor(() =>
        expect(within(dialog).getByRole('alert')).toHaveTextContent('publisher not found'),
      );
    });
  });

  it('removes an app via the cascade after confirming', async () => {
    const client = buildFakeClient();
    const personClient = buildFakePersonClient({
      listApps: vi.fn().mockResolvedValue([
        {
          appId: 'urls4irl',
          displayName: 'URLs4IRL',
          description: null,
          createdAt: '2026-07-25T10:00:00Z',
        },
      ]),
    });
    render(<App client={client} personClient={personClient} appsEnabled />);

    const appRow = (await screen.findByText('URLs4IRL')).closest('tr');
    if (appRow === null) {
      throw new Error('app row not found');
    }
    await userEvent.click(
      within(appRow).getByRole('button', { name: `${strings.removeAction} URLs4IRL` }),
    );
    await userEvent.click(
      screen.getByRole('button', { name: `${strings.confirmRemoveAction} URLs4IRL` }),
    );

    await waitFor(() => expect(client.deprovisionApp).toHaveBeenCalledWith({ appId: 'urls4irl' }));
  });

  describe('remove app failures', () => {
    const urls4irlApp = {
      appId: 'urls4irl',
      displayName: 'URLs4IRL',
      description: null,
      createdAt: '2026-07-25T10:00:00Z',
    };

    async function removeApp({
      rejection,
    }: {
      rejection: unknown;
    }): Promise<{ client: ApiClient; personClient: PersonApiClient }> {
      const client = buildFakeClient({ deprovisionApp: vi.fn().mockRejectedValue(rejection) });
      const personClient = buildFakePersonClient({
        listApps: vi.fn().mockResolvedValue([urls4irlApp]),
      });
      render(<App client={client} personClient={personClient} appsEnabled />);
      await screen.findByText('URLs4IRL');
      vi.mocked(client.listUsers).mockClear();
      vi.mocked(personClient.listApps).mockClear();
      await userEvent.click(
        screen.getByRole('button', { name: `${strings.removeAction} URLs4IRL` }),
      );
      await userEvent.click(
        screen.getByRole('button', { name: `${strings.confirmRemoveAction} URLs4IRL` }),
      );
      return { client, personClient };
    }

    it.each([400, 502])('shows a %i message and refreshes nothing', async (status) => {
      const { client, personClient } = await removeApp({
        rejection: new ApiError({ status, message: `server said ${status}` }),
      });

      expect(
        await screen.findByText(
          strings.removeAppFailed({ appId: 'urls4irl', detail: `server said ${status}` }),
        ),
      ).toBeInTheDocument();
      expect(client.listUsers).not.toHaveBeenCalled();
      expect(personClient.listApps).not.toHaveBeenCalled();
    });

    it('shows the generic error for a non-ApiError rejection and refreshes nothing', async () => {
      const { client, personClient } = await removeApp({ rejection: new Error('network') });

      expect(
        await screen.findByText(
          strings.removeAppFailed({ appId: 'urls4irl', detail: strings.genericError }),
        ),
      ).toBeInTheDocument();
      expect(client.listUsers).not.toHaveBeenCalled();
      expect(personClient.listApps).not.toHaveBeenCalled();
    });

    it.each([409, 503])('shows a %i message and refreshes apps and users', async (status) => {
      const { client, personClient } = await removeApp({
        rejection: new ApiError({ status, message: `server said ${status}` }),
      });

      expect(
        await screen.findByText(
          strings.removeAppFailed({ appId: 'urls4irl', detail: `server said ${status}` }),
        ),
      ).toBeInTheDocument();
      await waitFor(() => expect(client.listUsers).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(personClient.listApps).toHaveBeenCalledTimes(1));
    });

    it('disables Remove while pending, makes one request, then announces Removed', async () => {
      let resolveFirst: () => void = () => undefined;
      const client = buildFakeClient({
        deprovisionApp: vi.fn().mockReturnValue(
          new Promise<void>((resolve) => {
            resolveFirst = resolve;
          }),
        ),
      });
      const personClient = buildFakePersonClient({
        // A fresh array per fetch, as the real client returns.
        listApps: vi.fn().mockImplementation(() => Promise.resolve([{ ...urls4irlApp }])),
      });
      render(<App client={client} personClient={personClient} appsEnabled />);
      await screen.findByText('URLs4IRL');
      await userEvent.click(
        screen.getByRole('button', { name: `${strings.removeAction} URLs4IRL` }),
      );
      await userEvent.click(
        screen.getByRole('button', { name: `${strings.confirmRemoveAction} URLs4IRL` }),
      );

      expect(await screen.findByRole('button', { name: 'Removing URLs4IRL' })).toHaveAttribute(
        'aria-disabled',
        'true',
      );
      expect(client.deprovisionApp).toHaveBeenCalledTimes(1);
      resolveFirst();
      expect(await screen.findByText('Removed urls4irl.')).toBeInTheDocument();
      expect(client.deprovisionApp).toHaveBeenCalledTimes(1);
    });
  });

  it('lists an in-use-but-unregistered app under Unprovisioned apps with its subscriber count', async () => {
    const client = buildFakeClient({
      listUsers: vi.fn().mockResolvedValue([
        {
          userId: 'u_76gzqgp4byjl6dje',
          apps: ['urls4irl'],
          topicPatterns: ['urls4irl-76gzqgp4byjl6dje-*'],
        },
      ]),
    });
    // Registry is empty, so urls4irl is a "ghost" app (in use, unregistered).
    const personClient = buildFakePersonClient({ listApps: vi.fn().mockResolvedValue([]) });
    render(<App client={client} personClient={personClient} appsEnabled />);

    // Registry section is empty…
    expect(await screen.findByText(strings.appsEmpty)).toBeInTheDocument();

    // …but the Unprovisioned-apps section surfaces urls4irl with 1 subscriber.
    const section = screen
      .getByRole('heading', { name: strings.unregisteredAppsHeading })
      .closest('section');
    if (section === null) {
      throw new Error('unprovisioned-apps section not found');
    }
    const row = within(section).getByText('urls4irl').closest('tr');
    if (row === null) {
      throw new Error('ghost app row not found');
    }
    expect(within(row).getByText('1')).toBeInTheDocument();
  });

  it('sends a test notification: picks the app, selects a user, and renders the results panel', async () => {
    const testNotify = vi.fn().mockResolvedValue({
      results: [
        {
          recipient: '76gzqgp4byjl6dje',
          userId: 'u_76gzqgp4byjl6dje',
          topic: 'urls4irl-76gzqgp4byjl6dje-all',
          ok: true,
          messageId: 'VkT2p9wQ',
          error: '',
        },
      ],
    });
    const client = buildFakeClient({
      listUsers: vi.fn().mockResolvedValue([
        {
          userId: 'u_76gzqgp4byjl6dje',
          apps: ['urls4irl'],
          topicPatterns: ['urls4irl-76gzqgp4byjl6dje-*'],
        },
      ]),
      testNotify,
    });
    render(<App client={client} />);

    // Scope every query to the Send-test section so the mirrored userId text in
    // the Users table below can never satisfy a locator by accident.
    const section = (await screen.findByRole('heading', { name: strings.sendTestHeading })).closest(
      'section',
    );
    if (section === null) {
      throw new Error('send-test section not found');
    }
    const sendTest = within(section);

    // targetApp defaults to the only sorted option (urls4irl) once users load.
    await waitFor(() =>
      expect(
        (sendTest.getByLabelText(strings.sendTestTargetAppLabel) as HTMLSelectElement).value,
      ).toBe('urls4irl'),
    );

    await userEvent.click(
      sendTest.getByRole('checkbox', {
        name: strings.sendTestSelectAria({ who: 'u_76gzqgp4byjl6dje' }),
      }),
    );
    await userEvent.click(sendTest.getByRole('button', { name: strings.sendTestAction }));

    await waitFor(() =>
      expect(testNotify).toHaveBeenCalledWith({
        appId: 'urls4irl',
        recipients: ['76gzqgp4byjl6dje'],
        channel: strings.sendTestDefaultChannel,
        message: strings.sendTestDefaultMessage,
        title: 'urls4irl test',
      }),
    );

    const results = await sendTest.findByRole('status');
    expect(within(results).getByText(strings.sendTestDelivered)).toBeInTheDocument();
  });

  it('sends the registry display name as the test notification title', async () => {
    const testNotify = vi.fn().mockResolvedValue({ results: [] });
    const client = buildFakeClient({
      listUsers: vi.fn().mockResolvedValue([
        {
          userId: 'u_76gzqgp4byjl6dje',
          apps: ['urls4irl'],
          topicPatterns: ['urls4irl-76gzqgp4byjl6dje-*'],
        },
      ]),
      testNotify,
    });
    const personClient = buildFakePersonClient({
      listApps: vi.fn().mockResolvedValue([
        {
          appId: 'urls4irl',
          displayName: 'URLs 4 IRL',
          description: null,
          createdAt: '2026-07-25T10:00:00Z',
        },
      ]),
    });
    render(<App client={client} personClient={personClient} appsEnabled />);

    const section = (await screen.findByRole('heading', { name: strings.sendTestHeading })).closest(
      'section',
    );
    if (section === null) {
      throw new Error('send-test section not found');
    }
    const sendTest = within(section);

    // The registry loads asynchronously; wait for the hint to pick up the
    // display name before submitting so the title is the registry-backed one.
    expect(
      await sendTest.findByText(strings.sendTestFieldHint({ title: 'URLs 4 IRL test' })),
    ).toBeInTheDocument();

    await userEvent.click(
      await sendTest.findByRole('checkbox', {
        name: strings.sendTestSelectAria({ who: 'u_76gzqgp4byjl6dje' }),
      }),
    );
    await userEvent.click(sendTest.getByRole('button', { name: strings.sendTestAction }));

    await waitFor(() =>
      expect(testNotify).toHaveBeenCalledWith({
        appId: 'urls4irl',
        recipients: ['76gzqgp4byjl6dje'],
        channel: strings.sendTestDefaultChannel,
        message: strings.sendTestDefaultMessage,
        title: 'URLs 4 IRL test',
      }),
    );
  });
});

describe('App tabs', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/');
  });

  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });

  function tab(name: string) {
    return screen.getByRole('tab', { name });
  }

  it('renders no tab bar with both flags off, even with a client', () => {
    render(<App client={buildFakeClient()} deliveryClient={buildFakeDeliveryClient()} />);

    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
    expect(screen.getByRole('main')).toContainElement(
      screen.getByRole('heading', { name: strings.provisionHeading }),
    );
  });

  it('renders no tab bar with a flag on but no client', () => {
    render(<App client={buildFakeClient()} destinationsEnabled deliveryLogEnabled />);

    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
  });

  it.each([
    ['destinationsEnabled', { destinationsEnabled: true }, strings.tabOverview],
    ['deliveryLogEnabled', { deliveryLogEnabled: true }, strings.tabOverview],
    ['pendingSendsEnabled', { pendingSendsEnabled: true }, strings.tabPeople],
  ])('renders the tab bar when only %s is on', (_name, flags, landing) => {
    render(
      <App client={buildFakeClient()} deliveryClient={buildFakeDeliveryClient()} {...flags} />,
    );

    expect(screen.getByRole('tablist')).toBeInTheDocument();
    expect(tab(landing)).toHaveAttribute('aria-selected', 'true');
  });

  it('loads readiness once on the Overview landing; the Overview attention source lists destinations once and the Routing section adds its own load', async () => {
    const user = userEvent.setup();
    const deliveryClient = buildFakeDeliveryClient();
    render(<App client={buildFakeClient()} deliveryClient={deliveryClient} destinationsEnabled />);

    await waitFor(() => expect(deliveryClient.getReadiness).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(strings.deliveryStatusReady)).toBeInTheDocument();
    // Only the Needs attention waiting-URL source has listed destinations so far.
    await waitFor(() => expect(deliveryClient.listDestinations).toHaveBeenCalledTimes(1));

    await user.click(tab(strings.tabRouting));
    expect(await screen.findByText(strings.destinationsEmpty)).toBeInTheDocument();
    expect(deliveryClient.listDestinations).toHaveBeenCalledTimes(2);
    expect(deliveryClient.getReadiness).toHaveBeenCalledTimes(1);

    // Returning to Overview runs one quiet refresh (the edge); re-opening Routing adds nothing.
    await user.click(tab(strings.tabOverview));
    await waitFor(() => expect(deliveryClient.getReadiness).toHaveBeenCalledTimes(2));
    await user.click(tab(strings.tabRouting));
    await settle();
    expect(deliveryClient.getReadiness).toHaveBeenCalledTimes(2);
  });

  it('flags a waiting health destination in Needs attention and drops it when Overview is reactivated after a fill', async () => {
    const user = userEvent.setup();
    const waiting: DestinationSummary = {
      name: 'ops_health',
      type: 'discord',
      enabled: true,
      disabledReason: null,
      config: {},
      secrets: {},
      ownerKind: 'app',
      ownerAppId: 'app_1',
      createdAt: '2026-10-01T00:00:00Z',
      updatedAt: '2026-10-01T00:00:00Z',
      id: 1,
      state: 'active',
      pending: true,
      kind: 'health',
      filledBy: null,
      disabledBy: null,
      lastChangedBy: 'app',
      waitingCount: 0,
      oldestWaitingAt: null,
      fingerprint: null,
      sharedWith: null,
      sharedApps: [],
      manifestForm: null,
      lastChangedAt: '2026-10-01T00:00:00Z',
    };
    const deliveryClient = buildFakeDeliveryClient({
      listDestinations: vi
        .fn()
        .mockResolvedValueOnce([waiting])
        .mockResolvedValue([{ ...waiting, pending: false, filledBy: 'operator' }]),
    });
    render(<App client={buildFakeClient()} deliveryClient={deliveryClient} destinationsEnabled />);

    expect(
      await screen.findByText('1 health destination is waiting for a URL'),
    ).toBeInTheDocument();

    await user.click(tab(strings.tabRouting));
    await user.click(tab(strings.tabOverview));
    await waitFor(() =>
      expect(screen.queryByText('1 health destination is waiting for a URL')).toBeNull(),
    );
  });

  it('renders the watchdog card on the Overview landing with one status load, and not on Routing', async () => {
    const user = userEvent.setup();
    const deliveryClient = buildFakeDeliveryClient();
    render(<App client={buildFakeClient()} deliveryClient={deliveryClient} destinationsEnabled />);

    expect(await screen.findByRole('heading', { name: strings.watchdogHeading })).toBeVisible();
    await waitFor(() => expect(deliveryClient.getWatchdogStatus).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(strings.watchdogPillNoReport)).toBeInTheDocument();

    await user.click(tab(strings.tabRouting));
    expect(await screen.findByText(strings.destinationsEmpty)).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: strings.watchdogHeading })).toBeNull();
    expect(deliveryClient.getWatchdogStatus).toHaveBeenCalledTimes(1);
  });

  it('an Overview, People, Overview switch makes exactly one extra quiet watchdog load', async () => {
    const user = userEvent.setup();
    const deliveryClient = buildFakeDeliveryClient();
    render(<App client={buildFakeClient()} deliveryClient={deliveryClient} destinationsEnabled />);

    await waitFor(() => expect(deliveryClient.getWatchdogStatus).toHaveBeenCalledTimes(1));

    await user.click(tab(strings.tabPeople));
    expect(deliveryClient.getWatchdogStatus).toHaveBeenCalledTimes(1);

    await user.click(tab(strings.tabOverview));
    await waitFor(() => expect(deliveryClient.getWatchdogStatus).toHaveBeenCalledTimes(2));
  });

  it('without destinationsEnabled the watchdog card is absent and never loads', async () => {
    const deliveryClient = buildFakeDeliveryClient();
    render(<App client={buildFakeClient()} deliveryClient={deliveryClient} />);

    await screen.findByText(strings.usersEmpty);
    expect(screen.queryByRole('heading', { name: strings.watchdogHeading })).toBeNull();
    expect(deliveryClient.getWatchdogStatus).not.toHaveBeenCalled();
  });

  it('a readiness outage leaves the watchdog pill unchanged', async () => {
    const deliveryClient = buildFakeDeliveryClient({
      getReadiness: vi.fn().mockRejectedValue(new Error('unreachable')),
    });
    render(<App client={buildFakeClient()} deliveryClient={deliveryClient} destinationsEnabled />);

    await waitFor(() => expect(deliveryClient.getReadiness).toHaveBeenCalled());
    const watchdog = sectionByHeading(strings.watchdogHeading);
    expect(await within(watchdog).findByText(strings.watchdogPillNoReport)).toBeInTheDocument();
    expect(screen.queryByText(strings.deliveryStatusReady)).toBeNull();
  });

  it('a watchdog failure leaves the delivery card ready', async () => {
    const deliveryClient = buildFakeDeliveryClient({
      getWatchdogStatus: vi.fn().mockRejectedValue(new Error('boom')),
    });
    render(<App client={buildFakeClient()} deliveryClient={deliveryClient} destinationsEnabled />);

    expect(await screen.findByText(strings.deliveryStatusReady)).toBeInTheDocument();
    await waitFor(() => expect(deliveryClient.getWatchdogStatus).toHaveBeenCalled());
    const watchdog = sectionByHeading(strings.watchdogHeading);
    await waitFor(() =>
      expect(within(watchdog).queryByText(strings.watchdogPillChecking)).toBeNull(),
    );
    expect(screen.getByText(strings.deliveryStatusReady)).toBeInTheDocument();
  });

  it('a Heartbeats-only visit does not load the watchdog status', async () => {
    window.history.replaceState(null, '', '/#heartbeats');
    const deliveryClient = buildFakeDeliveryClient();
    render(
      <App
        client={buildFakeClient()}
        deliveryClient={deliveryClient}
        destinationsEnabled
        heartbeatsEnabled
      />,
    );

    expect(tab(strings.tabHeartbeats)).toHaveAttribute('aria-selected', 'true');
    await waitFor(() => expect(deliveryClient.listHeartbeats).toHaveBeenCalled());
    expect(deliveryClient.getWatchdogStatus).not.toHaveBeenCalled();
  });

  describe('watchdog card names', () => {
    const probeStatus = {
      reportedAt: '2026-11-29T18:35:03Z',
      runAt: '2026-11-29T18:35:00Z',
      stale: false,
      staleAfterSeconds: 900,
      targets: [
        { id: 'probe-4', ok: true, detail: null, httpStatus: 200, durationMs: 10 },
        { id: 'ntfy', ok: true, detail: null, httpStatus: 200, durationMs: 10 },
      ],
    };

    function checkNamed(name: string) {
      return [{ id: 4, appId: 'urls4irl', name }];
    }

    function renderNamed({
      overrides,
      heartbeatsEnabled = true,
    }: {
      overrides: Partial<DeliveryApiClient>;
      heartbeatsEnabled?: boolean;
    }) {
      const deliveryClient = buildFakeDeliveryClient({
        getWatchdogStatus: vi.fn().mockResolvedValue(probeStatus),
        ...overrides,
      });
      render(
        <App
          client={buildFakeClient()}
          deliveryClient={deliveryClient}
          destinationsEnabled
          heartbeatsEnabled={heartbeatsEnabled}
        />,
      );
      return deliveryClient;
    }

    function cardRows(): string[] {
      const card = sectionByHeading(strings.watchdogHeading);
      return Array.from(card.querySelectorAll('.watchdog-card__target dt')).map(
        (node) => node.textContent ?? '',
      );
    }

    it('shows app / check name over the raw id once the names load', async () => {
      renderNamed({
        overrides: { listHeartbeats: vi.fn().mockResolvedValue(checkNamed('nightly_backup')) },
      });

      await waitFor(() =>
        expect(cardRows()).toEqual(['urls4irl / nightly_backup, probe-4', 'ntfy']),
      );
    });

    it('with heartbeats gated off the card is raw and no heartbeat list is requested', async () => {
      const deliveryClient = renderNamed({ overrides: {}, heartbeatsEnabled: false });

      await waitFor(() => expect(cardRows()).toEqual(['probe-4', 'ntfy']));
      await settle();
      expect(deliveryClient.listHeartbeats).not.toHaveBeenCalled();
    });

    it.each(['refresh', 'visibility', 'tab'] as const)(
      'the %s edge reloads the names',
      async (edge) => {
        const user = userEvent.setup();
        let current = checkNamed('before');
        renderNamed({
          overrides: {
            listHeartbeats: vi.fn().mockImplementation(() => Promise.resolve(current)),
          },
        });
        await waitFor(() => expect(cardRows()[0]).toBe('urls4irl / before, probe-4'));

        current = checkNamed('after');
        if (edge === 'refresh') {
          await user.click(screen.getByRole('button', { name: strings.watchdogRefresh }));
        } else if (edge === 'visibility') {
          fireEvent(document, new Event('visibilitychange'));
        } else {
          await user.click(tab(strings.tabPeople));
          await user.click(tab(strings.tabOverview));
        }

        await waitFor(() => expect(cardRows()[0]).toBe('urls4irl / after, probe-4'));
      },
    );

    it('the card timer tick reloads the names', async () => {
      const listHeartbeats = vi.fn().mockResolvedValue(checkNamed('nightly_backup'));
      // Fake timers must be installed before the card mounts so its interval is faked.
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
      });
      try {
        const deliveryClient = renderNamed({ overrides: { listHeartbeats } });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(cardRows()[0]).toBe('urls4irl / nightly_backup, probe-4');
        const before = listHeartbeats.mock.calls.length;
        const statusBefore = vi.mocked(deliveryClient.getWatchdogStatus).mock.calls.length;

        await act(async () => {
          await vi.advanceTimersByTimeAsync(TICK_MS);
        });

        // Both loads come from the one card tick.
        expect(vi.mocked(deliveryClient.getWatchdogStatus).mock.calls.length).toBe(
          statusBefore + 1,
        );
        expect(listHeartbeats.mock.calls.length).toBe(before + 1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('a rejected reload after a good one keeps the mapped names', async () => {
      const user = userEvent.setup();
      // A flag (not call order) so the attention source's own call never takes the failure.
      let failing = false;
      const rejected = deferred<void>();
      const listHeartbeats = vi.fn().mockImplementation(() => {
        if (failing) {
          rejected.resolve();
          return Promise.reject(new Error('down'));
        }
        return Promise.resolve(checkNamed('nightly_backup'));
      });
      const deliveryClient = renderNamed({ overrides: { listHeartbeats } });
      await waitFor(() => expect(cardRows()[0]).toBe('urls4irl / nightly_backup, probe-4'));
      const statusCalls = vi.mocked(deliveryClient.getWatchdogStatus).mock.calls.length;

      failing = true;
      await user.click(screen.getByRole('button', { name: strings.watchdogRefresh }));
      await act(async () => {
        await rejected.promise;
      });
      await waitFor(() =>
        expect(vi.mocked(deliveryClient.getWatchdogStatus).mock.calls.length).toBeGreaterThan(
          statusCalls,
        ),
      );
      await settle();

      expect(cardRows()[0]).toBe('urls4irl / nightly_backup, probe-4');
    });

    it('a names load that never settles does not delay the card or stick Refresh busy', async () => {
      const user = userEvent.setup();
      const deliveryClient = renderNamed({
        overrides: { listHeartbeats: vi.fn().mockReturnValue(new Promise(() => undefined)) },
      });

      await waitFor(() => expect(cardRows()).toEqual(['probe-4', 'ntfy']));
      const refresh = () => screen.getByRole('button', { name: strings.watchdogRefresh });
      await waitFor(() => expect(refresh()).not.toHaveAttribute('aria-disabled', 'true'));
      const statusCalls = vi.mocked(deliveryClient.getWatchdogStatus).mock.calls.length;

      await user.click(refresh());
      await waitFor(() =>
        expect(vi.mocked(deliveryClient.getWatchdogStatus).mock.calls.length).toBeGreaterThan(
          statusCalls,
        ),
      );
      await waitFor(() => expect(refresh()).not.toHaveAttribute('aria-disabled', 'true'));
      expect(cardRows()).toEqual(['probe-4', 'ntfy']);
    });
  });

  it('visiting Apps from the Overview landing adds only the Apps identity load, no routing calls until Routing is visited', async () => {
    const user = userEvent.setup();
    const deliveryClient = buildFakeDeliveryClient();
    render(
      <App
        client={buildFakeClient()}
        deliveryClient={deliveryClient}
        destinationsEnabled
        appIdentitiesEnabled
      />,
    );

    expect(tab(strings.tabOverview)).toHaveAttribute('aria-selected', 'true');
    // The Overview attention list makes the first identity load; the Apps section makes the second.
    await waitFor(() => expect(deliveryClient.listIdentityRequests).toHaveBeenCalledTimes(1));
    await user.click(tab(strings.tabApps));
    await waitFor(() => expect(deliveryClient.listIdentityRequests).toHaveBeenCalledTimes(2));
    // Only the Overview attention source (waiting-URL count) has listed destinations.
    await waitFor(() => expect(deliveryClient.listDestinations).toHaveBeenCalledTimes(1));

    await user.click(tab(strings.tabRouting));
    await waitFor(() => expect(deliveryClient.listDestinations).toHaveBeenCalledTimes(2));
    await settle();
    expect(deliveryClient.getReadiness).toHaveBeenCalledTimes(1);
    expect(deliveryClient.listIdentityRequests).toHaveBeenCalledTimes(2);
  });

  it('visiting People makes only the personal destinations load, no routing calls', async () => {
    const user = userEvent.setup();
    const deliveryClient = buildFakeDeliveryClient();
    render(
      <App
        client={buildFakeClient()}
        deliveryClient={deliveryClient}
        destinationsEnabled
        personalDestinationsEnabled
      />,
    );

    await user.click(tab(strings.tabPeople));
    expect(tab(strings.tabPeople)).toHaveAttribute('aria-selected', 'true');
    await waitFor(() => expect(deliveryClient.listPersonalDestinations).toHaveBeenCalledTimes(1));
    expect(deliveryClient.listIdentityRequests).not.toHaveBeenCalled();
    // Only the Overview attention source (waiting-URL count) lists destinations; People adds none.
    expect(deliveryClient.listDestinations).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(deliveryClient.getReadiness).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(deliveryClient.getHeldMessages).toHaveBeenCalledTimes(1));
  });

  it('visiting People with identities off makes no identity call, nor do Activity or Routing visits', async () => {
    const user = userEvent.setup();
    const deliveryClient = buildFakeDeliveryClient();
    render(
      <App
        client={buildFakeClient()}
        deliveryClient={deliveryClient}
        destinationsEnabled
        deliveryLogEnabled
      />,
    );

    await user.click(tab(strings.tabPeople));
    await screen.findByText(strings.usersEmpty);
    await user.click(tab(strings.tabActivity));
    await screen.findByText('No dead deliveries.');
    await user.click(tab(strings.tabRouting));
    await screen.findByText(strings.destinationsEmpty);

    expect(deliveryClient.listIdentityRequests).not.toHaveBeenCalled();
    expect(deliveryClient.listIdentityBindings).not.toHaveBeenCalled();
  });

  it('opens Routing directly when the page loads on #routing', async () => {
    window.history.replaceState(null, '', '/#routing');
    const deliveryClient = buildFakeDeliveryClient();
    render(<App client={buildFakeClient()} deliveryClient={deliveryClient} destinationsEnabled />);

    expect(tab(strings.tabRouting)).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByText(strings.destinationsEmpty)).toBeInTheDocument();
  });

  it('keeps a provision-token reveal and typed input across tab switches', async () => {
    const user = userEvent.setup();
    render(
      <App
        client={buildFakeClient()}
        deliveryClient={buildFakeDeliveryClient()}
        destinationsEnabled
      />,
    );

    await user.click(tab(strings.tabPeople));
    await user.type(screen.getByLabelText(strings.appIdLabel), 'urls4irl');
    await user.type(screen.getByLabelText(strings.emailLabel), 'alice@example.com');
    await user.click(screen.getByRole('button', { name: strings.provisionAction }));
    expect(await screen.findByText('tk_generated')).toBeInTheDocument();
    await user.type(screen.getByLabelText(strings.appIdLabel), 'half');

    await user.click(tab(strings.tabRouting));
    expect(document.getElementById('app-panel-people')).toHaveAttribute('hidden');
    await user.click(tab(strings.tabPeople));

    expect(screen.getByText('tk_generated')).toBeInTheDocument();
    expect(screen.getByLabelText(strings.appIdLabel)).toHaveValue('urls4irlhalf');
  });

  it('keeps a delivery-api outage out of the shared provisioning error banner', async () => {
    const deliveryClient = buildFakeDeliveryClient({
      getReadiness: vi.fn().mockResolvedValue({ kind: 'unreachable', message: 'upstream down' }),
    });
    render(<App client={buildFakeClient()} deliveryClient={deliveryClient} destinationsEnabled />);

    const delivery = screen.getByRole('tabpanel', { name: strings.tabOverview });
    expect(await within(delivery).findByRole('alert')).toHaveTextContent('upstream down');
    const peoplePanel = document.getElementById('app-panel-people');
    expect(peoplePanel).not.toBeNull();
    expect(
      within(peoplePanel as HTMLElement).queryByRole('alert', { hidden: true }),
    ).not.toBeInTheDocument();
  });

  it('shows the status card on Overview only when destinations are enabled', async () => {
    const deliveryClient = buildFakeDeliveryClient();
    render(<App client={buildFakeClient()} deliveryClient={deliveryClient} deliveryLogEnabled />);

    expect(tab(strings.tabOverview)).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('tab', { name: strings.tabRouting })).not.toBeInTheDocument();
    expect(screen.queryByText(strings.deliveryStatusHeading)).not.toBeInTheDocument();
    expect(deliveryClient.getReadiness).not.toHaveBeenCalled();
  });

  it('lists destinations for the Routing section only after the Routing tab is first shown', async () => {
    const user = userEvent.setup();
    const deliveryClient = buildFakeDeliveryClient();
    render(<App client={buildFakeClient()} deliveryClient={deliveryClient} destinationsEnabled />);

    await screen.findByText(strings.deliveryStatusReady);
    // The one call before Routing is the Overview attention source.
    await waitFor(() => expect(deliveryClient.listDestinations).toHaveBeenCalledTimes(1));
    expect(screen.queryByText(strings.destinationsEmpty)).not.toBeInTheDocument();

    await user.click(tab(strings.tabRouting));
    expect(await screen.findByText(strings.destinationsEmpty)).toBeInTheDocument();
    expect(deliveryClient.listDestinations).toHaveBeenCalledTimes(2);
  });

  it('lists destinations exactly once on a direct #routing load, and not again on re-opening', async () => {
    window.history.replaceState(null, '', '/#routing');
    const user = userEvent.setup();
    const deliveryClient = buildFakeDeliveryClient();
    render(<App client={buildFakeClient()} deliveryClient={deliveryClient} destinationsEnabled />);

    expect(await screen.findByText(strings.destinationsEmpty)).toBeInTheDocument();
    expect(deliveryClient.listDestinations).toHaveBeenCalledTimes(1);

    await user.click(tab(strings.tabPeople));
    await user.click(tab(strings.tabRouting));
    expect(screen.getByText(strings.destinationsEmpty)).toBeInTheDocument();
    expect(deliveryClient.listDestinations).toHaveBeenCalledTimes(1);
  });

  it('lists deliveries only after the Activity tab is first shown, gated by deliveryLogEnabled', async () => {
    const user = userEvent.setup();
    const deliveryClient = buildFakeDeliveryClient();
    render(<App client={buildFakeClient()} deliveryClient={deliveryClient} deliveryLogEnabled />);

    expect(tab(strings.tabOverview)).toHaveAttribute('aria-selected', 'true');
    // Only the Overview attention source loads (capped Dead count); the log itself waits for Activity.
    await waitFor(() => expect(deliveryClient.listDeliveries).toHaveBeenCalledTimes(1));
    expect(deliveryClient.listDeliveries).toHaveBeenLastCalledWith({
      state: 'dead',
      limit: DEFAULT_DELIVERIES_LIMIT,
    });

    await user.click(tab(strings.tabActivity));
    expect(await screen.findByText('No dead deliveries.')).toBeInTheDocument();
    expect(deliveryClient.listDeliveries).toHaveBeenCalledTimes(2);
    expect(deliveryClient.listDestinations).not.toHaveBeenCalled();
    expect(deliveryClient.getReadiness).not.toHaveBeenCalled();
    expect(deliveryClient.getHeldMessages).not.toHaveBeenCalled();
  });

  it('does not show the Delivery Log when only destinations are enabled', async () => {
    const user = userEvent.setup();
    const deliveryClient = buildFakeDeliveryClient();
    render(<App client={buildFakeClient()} deliveryClient={deliveryClient} destinationsEnabled />);

    await user.click(tab(strings.tabRouting));
    await screen.findByText(strings.destinationsEmpty);

    expect(deliveryClient.listDeliveries).not.toHaveBeenCalled();
  });

  it('lists pending sends only after the Activity tab is first shown, gated by pendingSendsEnabled', async () => {
    const user = userEvent.setup();
    const deliveryClient = buildFakeDeliveryClient();
    render(<App client={buildFakeClient()} deliveryClient={deliveryClient} pendingSendsEnabled />);

    await screen.findByText(strings.usersEmpty);
    expect(deliveryClient.listScheduledMessages).not.toHaveBeenCalled();

    await user.click(tab(strings.tabActivity));
    expect(await screen.findByText(strings.pendingSendsEmpty)).toBeInTheDocument();
    expect(deliveryClient.listScheduledMessages).toHaveBeenCalledTimes(1);
    // Only this flag is on: the other Delivery sections and their requests stay away.
    expect(deliveryClient.listDeliveries).not.toHaveBeenCalled();
    expect(deliveryClient.listDestinations).not.toHaveBeenCalled();
    expect(deliveryClient.getReadiness).not.toHaveBeenCalled();
    expect(deliveryClient.getHeldMessages).not.toHaveBeenCalled();
    expect(screen.queryByRole('heading', { name: strings.deliveryLogHeading })).toBeNull();
  });

  it('does not show or request Pending sends when its flag is off', async () => {
    const user = userEvent.setup();
    const deliveryClient = buildFakeDeliveryClient();
    render(<App client={buildFakeClient()} deliveryClient={deliveryClient} deliveryLogEnabled />);

    await user.click(tab(strings.tabActivity));
    await screen.findByText('No dead deliveries.');

    expect(screen.queryByRole('heading', { name: strings.pendingSendsHeading })).toBeNull();
    expect(deliveryClient.listScheduledMessages).not.toHaveBeenCalled();
  });

  it('mounts Pending sends directly before the Delivery Log', async () => {
    const user = userEvent.setup();
    render(
      <App
        client={buildFakeClient()}
        deliveryClient={buildFakeDeliveryClient()}
        deliveryLogEnabled
        pendingSendsEnabled
      />,
    );

    await user.click(tab(strings.tabActivity));
    const pending = await screen.findByRole('heading', { name: strings.pendingSendsHeading });
    const log = await screen.findByRole('heading', { name: strings.deliveryLogHeading });

    expect(pending.compareDocumentPosition(log) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('keeps a destinations load failure out of the shared provisioning error banner', async () => {
    const user = userEvent.setup();
    const deliveryClient = buildFakeDeliveryClient({
      listDestinations: vi
        .fn()
        .mockRejectedValue(new ApiError({ message: 'destinations down', status: 502 })),
    });
    render(<App client={buildFakeClient()} deliveryClient={deliveryClient} destinationsEnabled />);

    await user.click(tab(strings.tabRouting));

    const delivery = screen.getByRole('tabpanel', { name: strings.tabRouting });
    expect(await within(delivery).findByText('destinations down')).toBeInTheDocument();
    const peoplePanel = document.getElementById('app-panel-people');
    expect(
      within(peoplePanel as HTMLElement).queryByText('destinations down'),
    ).not.toBeInTheDocument();
  });

  it('lands on Overview whenever it is visible, and on People when it is hidden', () => {
    const { unmount } = render(
      <App
        client={buildFakeClient()}
        personClient={buildFakePersonClient()}
        deliveryClient={buildFakeDeliveryClient()}
        appsEnabled
        destinationsEnabled
      />,
    );
    expect(tab(strings.tabOverview)).toHaveAttribute('aria-selected', 'true');
    expect(window.location.hash).toBe('#overview');
    unmount();
    window.history.replaceState(null, '', '/');

    render(
      <App
        client={buildFakeClient()}
        deliveryClient={buildFakeDeliveryClient()}
        pendingSendsEnabled
      />,
    );
    expect(tab(strings.tabPeople)).toHaveAttribute('aria-selected', 'true');
  });

  describe('tab hashes and keyboard', () => {
    it.each(['#nonsense', '', '#delivery', '#provisioning'])(
      'with Overview first and Routing hidden, %j lands on the first visible tab without a new history entry',
      (hash) => {
        window.history.replaceState(null, '', `/${hash}`);
        const lengthBefore = window.history.length;
        render(
          <App
            client={buildFakeClient()}
            deliveryClient={buildFakeDeliveryClient()}
            appIdentitiesEnabled
          />,
        );

        const expectedTab = hash === '#provisioning' ? strings.tabPeople : strings.tabOverview;
        const expectedHash = hash === '#provisioning' ? '#people' : '#overview';
        expect(tab(expectedTab)).toHaveAttribute('aria-selected', 'true');
        expect(window.location.hash).toBe(expectedHash);
        expect(window.history.length).toBe(lengthBefore);
      },
    );

    it('arrow keys wrap across Overview, Apps, People and Activity with Routing hidden', async () => {
      const user = userEvent.setup();
      render(
        <App
          client={buildFakeClient()}
          deliveryClient={buildFakeDeliveryClient()}
          appIdentitiesEnabled
        />,
      );

      tab(strings.tabOverview).focus();
      await user.keyboard('{ArrowLeft}');
      expect(tab(strings.tabActivity)).toHaveAttribute('aria-selected', 'true');
      await user.keyboard('{ArrowRight}');
      expect(tab(strings.tabOverview)).toHaveAttribute('aria-selected', 'true');
      await user.keyboard('{ArrowRight}');
      expect(tab(strings.tabApps)).toHaveAttribute('aria-selected', 'true');
      await user.keyboard('{ArrowRight}');
      expect(tab(strings.tabPeople)).toHaveAttribute('aria-selected', 'true');
    });

    /** Mount at `hash`, assert the landing tab and canonical hash, and that no history entry was added. */
    function renderAtHash({
      hash,
      flags,
    }: {
      hash: string;
      flags: Partial<ComponentProps<typeof App>>;
    }) {
      window.history.replaceState(null, '', `/${hash}`);
      const lengthBefore = window.history.length;
      render(
        <App client={buildFakeClient()} deliveryClient={buildFakeDeliveryClient()} {...flags} />,
      );
      return lengthBefore;
    }

    function changeHash(hash: string) {
      act(() => {
        window.history.replaceState(null, '', `/${hash}`);
        window.dispatchEvent(new HashChangeEvent('hashchange'));
      });
    }

    it.each([
      ['#provisioning', strings.tabPeople, '#people'],
      ['#delivery', strings.tabOverview, '#overview'],
      ['#nonsense', strings.tabOverview, '#overview'],
      ['', strings.tabOverview, '#overview'],
    ])(
      'resolves %j on load to the right tab and rewrites the hash',
      async (hash, label, canonical) => {
        const lengthBefore = renderAtHash({ hash, flags: { destinationsEnabled: true } });

        expect(tab(label)).toHaveAttribute('aria-selected', 'true');
        expect(window.location.hash).toBe(canonical);
        expect(window.history.length).toBe(lengthBefore);
      },
    );

    it.each([
      ['#provisioning', strings.tabPeople, '#people'],
      ['#delivery', strings.tabOverview, '#overview'],
      ['#nonsense', strings.tabOverview, '#overview'],
      ['', strings.tabOverview, '#overview'],
    ])(
      'resolves %j after a hashchange without moving history or focus',
      async (hash, label, canonical) => {
        const lengthBefore = renderAtHash({
          hash: '#activity',
          flags: { destinationsEnabled: true },
        });
        const focusBefore = document.activeElement;

        changeHash(hash);

        expect(tab(label)).toHaveAttribute('aria-selected', 'true');
        expect(window.location.hash).toBe(canonical);
        expect(window.history.length).toBe(lengthBefore);
        expect(document.activeElement === focusBefore).toBe(true);
      },
    );

    it('sends a #delivery hash to #overview when Overview is visible and Routing is hidden', async () => {
      const lengthBefore = renderAtHash({
        hash: '#delivery',
        flags: { deliveryLogEnabled: true },
      });

      expect(tab(strings.tabOverview)).toHaveAttribute('aria-selected', 'true');
      expect(window.location.hash).toBe('#overview');
      expect(window.history.length).toBe(lengthBefore);

      changeHash('#activity');
      changeHash('#delivery');
      expect(tab(strings.tabOverview)).toHaveAttribute('aria-selected', 'true');
      expect(window.location.hash).toBe('#overview');
    });

    it('lands an empty hash on the first visible tab with replaceState when Overview is hidden', async () => {
      const lengthBefore = renderAtHash({ hash: '', flags: { pendingSendsEnabled: true } });

      expect(screen.queryByRole('tab', { name: strings.tabOverview })).toBeNull();
      expect(tab(strings.tabPeople)).toHaveAttribute('aria-selected', 'true');
      expect(window.location.hash).toBe('#people');
      expect(window.history.length).toBe(lengthBefore);
    });

    it('sends a #delivery hash to the first visible tab when Overview and Routing are hidden', async () => {
      const lengthBefore = renderAtHash({
        hash: '#delivery',
        flags: { pendingSendsEnabled: true },
      });

      expect(tab(strings.tabPeople)).toHaveAttribute('aria-selected', 'true');
      expect(window.location.hash).toBe('#people');
      expect(window.history.length).toBe(lengthBefore);

      changeHash('#delivery');
      expect(tab(strings.tabPeople)).toHaveAttribute('aria-selected', 'true');
      expect(window.location.hash).toBe('#people');
      expect(window.history.length).toBe(lengthBefore);
    });

    it.each([
      ['destinationsEnabled', { destinationsEnabled: true }],
      ['deliveryLogEnabled', { deliveryLogEnabled: true }],
      ['pendingSendsEnabled', { pendingSendsEnabled: true }],
      ['appIdentitiesEnabled', { appIdentitiesEnabled: true }],
      ['personalDestinationsEnabled', { personalDestinationsEnabled: true }],
    ])('shows Send test notification on Activity when only %s is on', async (_name, flags) => {
      const user = userEvent.setup();
      render(
        <App client={buildFakeClient()} deliveryClient={buildFakeDeliveryClient()} {...flags} />,
      );

      await user.click(tab(strings.tabActivity));

      const panel = screen.getByRole('tabpanel', { name: strings.tabActivity });
      expect(
        within(panel).getByRole('heading', { name: strings.sendTestHeading }),
      ).toBeInTheDocument();
    });

    it('arrow, Home and End keys skip a hidden Apps and Routing tab', async () => {
      const user = userEvent.setup();
      render(
        <App
          client={buildFakeClient()}
          deliveryClient={buildFakeDeliveryClient()}
          pendingSendsEnabled
        />,
      );
      expect(screen.queryByRole('tab', { name: strings.tabApps })).toBeNull();
      expect(screen.queryByRole('tab', { name: strings.tabRouting })).toBeNull();

      tab(strings.tabPeople).focus();
      await user.keyboard('{ArrowRight}');
      expect(tab(strings.tabActivity)).toHaveAttribute('aria-selected', 'true');
      expect(tab(strings.tabActivity)).toHaveFocus();

      await user.keyboard('{ArrowRight}');
      expect(tab(strings.tabPeople)).toHaveAttribute('aria-selected', 'true');

      await user.keyboard('{ArrowLeft}');
      expect(tab(strings.tabActivity)).toHaveAttribute('aria-selected', 'true');

      await user.keyboard('{Home}');
      expect(tab(strings.tabPeople)).toHaveAttribute('aria-selected', 'true');
      expect(tab(strings.tabPeople)).toHaveFocus();

      await user.keyboard('{End}');
      expect(tab(strings.tabActivity)).toHaveAttribute('aria-selected', 'true');
      expect(tab(strings.tabActivity)).toHaveFocus();
    });

    it('a Routing reselect makes no second getReadiness', async () => {
      const user = userEvent.setup();
      const deliveryClient = buildFakeDeliveryClient();
      render(
        <App client={buildFakeClient()} deliveryClient={deliveryClient} destinationsEnabled />,
      );

      await user.click(tab(strings.tabRouting));
      await waitFor(() => expect(deliveryClient.getReadiness).toHaveBeenCalledTimes(1));
      await user.click(tab(strings.tabRouting));
      await screen.findByText(strings.deliveryStatusReady);

      expect(deliveryClient.getReadiness).toHaveBeenCalledTimes(1);
    });

    it("the Overview landing's getReadiness is reused by Heartbeats and Routing visits", async () => {
      const user = userEvent.setup();
      const deliveryClient = buildFakeDeliveryClient();
      render(
        <App
          client={buildFakeClient()}
          deliveryClient={deliveryClient}
          destinationsEnabled
          heartbeatsEnabled
        />,
      );

      await waitFor(() => expect(deliveryClient.getReadiness).toHaveBeenCalledTimes(1));
      await user.click(tab(strings.tabHeartbeats));
      await user.click(tab(strings.tabRouting));
      await user.click(tab(strings.tabOverview));
      await screen.findByText(strings.deliveryStatusReady);

      // Heartbeats and Routing visits reuse the landing's load; only the Overview return (the
      // quiet edge) adds one.
      await waitFor(() => expect(deliveryClient.getReadiness).toHaveBeenCalledTimes(2));
      await settle();
      expect(deliveryClient.getReadiness).toHaveBeenCalledTimes(2);
    });

    it('a direct #heartbeats landing loads readiness once and a later Overview visit reuses it', async () => {
      window.history.replaceState(null, '', '/#heartbeats');
      const user = userEvent.setup();
      const deliveryClient = buildFakeDeliveryClient();
      render(
        <App
          client={buildFakeClient()}
          deliveryClient={deliveryClient}
          destinationsEnabled
          heartbeatsEnabled
        />,
      );

      await waitFor(() => expect(deliveryClient.getReadiness).toHaveBeenCalledTimes(1));
      await user.click(tab(strings.tabOverview));
      await screen.findByText(strings.deliveryStatusReady);

      expect(deliveryClient.getReadiness).toHaveBeenCalledTimes(1);
    });
  });

  describe('App identities section', () => {
    it('mounts after Add app on the Apps tab, and loads on the first Apps visit', async () => {
      const user = userEvent.setup();
      const deliveryClient = buildFakeDeliveryClient();
      render(
        <App
          client={buildFakeClient()}
          personClient={buildFakePersonClient()}
          deliveryClient={deliveryClient}
          appsEnabled
          appIdentitiesEnabled
        />,
      );

      await user.click(tab(strings.tabApps));
      expect(tab(strings.tabApps)).toHaveAttribute('aria-selected', 'true');
      const identities = await screen.findByRole('heading', { name: strings.identitiesHeading });
      const addApp = await screen.findByRole('heading', { name: strings.addAppHeading });

      expect(
        addApp.compareDocumentPosition(identities) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(addApp.closest('.app__forms')).toBeNull();
      expect(await screen.findByText(strings.identitiesRequestsEmpty)).toBeInTheDocument();
      // One from the Overview attention list (the landing), one from the Apps section.
      expect(deliveryClient.listIdentityRequests).toHaveBeenCalledTimes(2);
      expect(deliveryClient.listIdentityBindings).toHaveBeenCalledTimes(1);
    });

    it('shows the status card on Overview and not on Routing; Routing makes no identity call', async () => {
      const user = userEvent.setup();
      const deliveryClient = buildFakeDeliveryClient();
      render(
        <App
          client={buildFakeClient()}
          deliveryClient={deliveryClient}
          destinationsEnabled
          appIdentitiesEnabled
        />,
      );

      expect(
        await screen.findByRole('heading', { name: strings.deliveryStatusHeading }),
      ).toBeInTheDocument();
      // The Overview attention list makes the one identity call; Routing adds none.
      await waitFor(() => expect(deliveryClient.listIdentityRequests).toHaveBeenCalledTimes(1));

      await user.click(tab(strings.tabRouting));
      await screen.findByRole('heading', { name: strings.destinationsHeading });
      const routing = screen.getByRole('tabpanel', { name: strings.tabRouting });

      expect(
        within(routing).queryByRole('heading', { name: strings.deliveryStatusHeading }),
      ).toBeNull();
      expect(deliveryClient.listIdentityRequests).toHaveBeenCalledTimes(1);
    });

    it('is absent when the flag is off', async () => {
      const user = userEvent.setup();
      const deliveryClient = buildFakeDeliveryClient();
      render(
        <App client={buildFakeClient()} deliveryClient={deliveryClient} destinationsEnabled />,
      );

      await user.click(tab(strings.tabRouting));
      await screen.findByRole('heading', { name: strings.routesHeading });

      expect(screen.queryByRole('tab', { name: strings.tabApps })).toBeNull();
      expect(screen.queryByRole('heading', { name: strings.identitiesHeading })).toBeNull();
      expect(deliveryClient.listIdentityRequests).not.toHaveBeenCalled();
    });

    it('shows the Apps tab with only its flag on, without needing Destinations', async () => {
      const user = userEvent.setup();
      const deliveryClient = buildFakeDeliveryClient();
      render(
        <App client={buildFakeClient()} deliveryClient={deliveryClient} appIdentitiesEnabled />,
      );

      await user.click(tab(strings.tabApps));
      expect(tab(strings.tabApps)).toHaveAttribute('aria-selected', 'true');
      expect(screen.queryByRole('tab', { name: strings.tabRouting })).toBeNull();
      expect(
        await screen.findByRole('heading', { name: strings.identitiesHeading }),
      ).toBeInTheDocument();
      expect(screen.queryByRole('heading', { name: strings.routesHeading })).toBeNull();
    });
  });

  describe('Personal destinations section', () => {
    it('renders and loads on the People tab when its flag is on, with no other flag', async () => {
      const deliveryClient = buildFakeDeliveryClient();
      render(
        <App
          client={buildFakeClient()}
          deliveryClient={deliveryClient}
          personalDestinationsEnabled
        />,
      );

      expect(tab(strings.tabPeople)).toHaveAttribute('aria-selected', 'true');
      expect(
        await screen.findByRole('heading', { name: strings.personalHeading }),
      ).toBeInTheDocument();
      expect(deliveryClient.listPersonalDestinations).toHaveBeenCalledTimes(1);
    });

    it('renders nothing and never calls the client when the flag is off', async () => {
      const user = userEvent.setup();
      const deliveryClient = buildFakeDeliveryClient();
      render(
        <App client={buildFakeClient()} deliveryClient={deliveryClient} destinationsEnabled />,
      );

      await user.click(tab(strings.tabRouting));
      await screen.findByRole('heading', { name: strings.routesHeading });

      expect(screen.queryByRole('heading', { name: strings.personalHeading })).toBeNull();
      expect(deliveryClient.listPersonalDestinations).not.toHaveBeenCalled();
    });
  });

  describe('Heartbeats section', () => {
    function destination(name: string, enabled = true): DestinationSummary {
      return {
        name,
        type: 'ntfy',
        enabled,
        disabledReason: null,
        config: { topic: 'family_alerts' },
        secrets: {},
        ownerKind: 'operator',
        ownerAppId: null,
        createdAt: '2026-10-01T00:00:00Z',
        updatedAt: '2026-10-01T00:00:00Z',
        id: 1,
        state: enabled ? 'active' : 'disabled',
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
      };
    }

    it('mounts only after the Heartbeats tab is first shown, once, with the checker block above it', async () => {
      const user = userEvent.setup();
      const deliveryClient = buildFakeDeliveryClient();
      render(
        <App
          client={buildFakeClient()}
          deliveryClient={deliveryClient}
          destinationsEnabled
          heartbeatsEnabled
          pendingSendsEnabled
        />,
      );

      await screen.findByText(strings.deliveryStatusReady);
      // The Overview attention list (down checks) and the watchdog card's names make the first two
      // calls; the section the third.
      await waitFor(() => expect(deliveryClient.listHeartbeats).toHaveBeenCalledTimes(2));

      await user.click(tab(strings.tabHeartbeats));
      const checker = await screen.findByRole('heading', { name: strings.heartbeatCheckerLabel });
      const heartbeats = await screen.findByRole('heading', { name: strings.heartbeatsHeading });

      expect(
        checker.compareDocumentPosition(heartbeats) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(await screen.findByText(strings.heartbeatsEmpty)).toBeInTheDocument();
      expect(deliveryClient.listHeartbeats).toHaveBeenCalledTimes(3);
      expect(document.querySelectorAll('#heartbeats-heading')).toHaveLength(1);
      expect(document.querySelector('#app-panel-heartbeats #heartbeats-heading')).not.toBeNull();

      await user.click(tab(strings.tabRouting));
      expect(screen.getByRole('tabpanel', { name: strings.tabRouting })).not.toContainElement(
        screen.getByRole('heading', { name: strings.heartbeatsHeading, hidden: true }),
      );
      expect(deliveryClient.listHeartbeats).toHaveBeenCalledTimes(3);
    });

    it('has no Heartbeats tab when heartbeatsEnabled is false', () => {
      render(
        <App
          client={buildFakeClient()}
          deliveryClient={buildFakeDeliveryClient()}
          destinationsEnabled
        />,
      );

      expect(screen.queryByRole('tab', { name: strings.tabHeartbeats })).toBeNull();
    });

    it('lands a #heartbeats hash in a build without Heartbeats on the first visible tab and rewrites the hash', async () => {
      window.history.replaceState(null, '', '/#heartbeats');
      const lengthBefore = window.history.length;
      render(
        <App
          client={buildFakeClient()}
          deliveryClient={buildFakeDeliveryClient()}
          destinationsEnabled
        />,
      );

      expect(tab(strings.tabOverview)).toHaveAttribute('aria-selected', 'true');
      expect(window.location.hash).toBe('#overview');
      expect(window.history.length).toBe(lengthBefore);
    });

    it('with Apps off and destinations on, getHeldMessages is called once on load and not again on Heartbeats or Routing visits', async () => {
      const user = userEvent.setup();
      const deliveryClient = buildFakeDeliveryClient();
      render(
        <App
          client={buildFakeClient()}
          deliveryClient={deliveryClient}
          destinationsEnabled
          heartbeatsEnabled
        />,
      );

      await waitFor(() => expect(deliveryClient.getHeldMessages).toHaveBeenCalledTimes(1));
      await user.click(tab(strings.tabHeartbeats));
      await screen.findByText(strings.heartbeatsEmpty);
      await user.click(tab(strings.tabRouting));
      await screen.findByText(strings.destinationsEmpty);
      await settle();
      expect(deliveryClient.getHeldMessages).toHaveBeenCalledTimes(1);
    });

    it('a direct Heartbeats-first landing makes one listDestinations and one getReadiness for Heartbeats and Routing, with the card ready on Overview', async () => {
      window.history.replaceState(null, '', '/#heartbeats');
      const user = userEvent.setup();
      const deliveryClient = buildFakeDeliveryClient();
      render(
        <App
          client={buildFakeClient()}
          deliveryClient={deliveryClient}
          destinationsEnabled
          heartbeatsEnabled
        />,
      );

      await user.click(tab(strings.tabHeartbeats));
      await screen.findByText(strings.heartbeatsEmpty);
      await user.click(tab(strings.tabRouting));
      await screen.findByText(strings.destinationsEmpty);
      await user.click(tab(strings.tabOverview));

      expect(await screen.findByText(strings.deliveryStatusReady)).toBeInTheDocument();
      expect(screen.queryByText(strings.deliveryStatusChecking)).toBeNull();
      // One shared load for Heartbeats and Routing, plus the Overview attention source's own.
      expect(deliveryClient.listDestinations).toHaveBeenCalledTimes(2);
      expect(deliveryClient.getReadiness).toHaveBeenCalledTimes(1);
    });

    it('a listDestinations failure reaches both the Destinations section and the Add-check hint', async () => {
      const user = userEvent.setup();
      const deliveryClient = buildFakeDeliveryClient({
        listDestinations: vi.fn().mockRejectedValue(new Error('boom')),
      });
      render(
        <App
          client={buildFakeClient()}
          deliveryClient={deliveryClient}
          destinationsEnabled
          heartbeatsEnabled
        />,
      );

      await user.click(tab(strings.tabHeartbeats));
      await screen.findByText(strings.heartbeatsEmpty);
      const add = await screen.findByRole('button', { name: strings.addHeartbeatAction });
      expect(await screen.findByText(strings.addHeartbeatHintError)).toBeInTheDocument();
      expect(add).toHaveAttribute('aria-disabled', 'true');

      await user.click(tab(strings.tabRouting));
      const destinationsSection = (
        await screen.findByRole('heading', { name: strings.destinationsHeading })
      ).closest('section');
      expect(destinationsSection).not.toBeNull();
      expect(
        await within(destinationsSection as HTMLElement).findByText(strings.destinationsLoadError),
      ).toBeInTheDocument();
      // One shared load for Heartbeats and Routing, plus the Overview attention source's own.
      expect(deliveryClient.listDestinations).toHaveBeenCalledTimes(2);
    });

    it('with only deliveryLogEnabled, an Activity visit makes no listDestinations or getReadiness call', async () => {
      const user = userEvent.setup();
      const deliveryClient = buildFakeDeliveryClient();
      render(<App client={buildFakeClient()} deliveryClient={deliveryClient} deliveryLogEnabled />);

      await user.click(tab(strings.tabActivity));
      await screen.findByRole('heading', { name: strings.deliveryLogHeading });

      expect(deliveryClient.listDestinations).not.toHaveBeenCalled();
      expect(deliveryClient.getReadiness).not.toHaveBeenCalled();
    });

    it('is absent when the flag is off', async () => {
      const user = userEvent.setup();
      const deliveryClient = buildFakeDeliveryClient();
      render(
        <App client={buildFakeClient()} deliveryClient={deliveryClient} destinationsEnabled />,
      );

      await user.click(tab(strings.tabRouting));
      await screen.findByRole('heading', { name: strings.routesHeading });

      expect(screen.queryByRole('heading', { name: strings.heartbeatsHeading })).toBeNull();
      expect(deliveryClient.listHeartbeats).not.toHaveBeenCalled();
    });

    it('never mounts without destinationsEnabled, and does not even show the tab bar for it', async () => {
      const deliveryClient = buildFakeDeliveryClient();
      render(<App client={buildFakeClient()} deliveryClient={deliveryClient} heartbeatsEnabled />);

      await screen.findByText(strings.usersEmpty);

      expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
      expect(screen.queryByRole('heading', { name: strings.heartbeatsHeading })).toBeNull();
      expect(deliveryClient.listHeartbeats).not.toHaveBeenCalled();
    });

    it('never mounts in an Activity tab opened for another section when destinationsEnabled is off', async () => {
      const user = userEvent.setup();
      const deliveryClient = buildFakeDeliveryClient();
      render(
        <App
          client={buildFakeClient()}
          deliveryClient={deliveryClient}
          heartbeatsEnabled
          pendingSendsEnabled
        />,
      );

      await user.click(tab(strings.tabActivity));
      await screen.findByRole('heading', { name: strings.pendingSendsHeading });

      expect(screen.queryByRole('heading', { name: strings.heartbeatsHeading })).toBeNull();
      expect(deliveryClient.listHeartbeats).not.toHaveBeenCalled();
    });

    it('shares the one destinations fetch: a destination mutation adds only the Destinations refresh', async () => {
      const user = userEvent.setup();
      const deliveryClient = buildFakeDeliveryClient({
        listDestinations: vi
          .fn()
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([destination('ops_discord')])
          .mockResolvedValue([destination('ops_discord', false)]),
        updateDestination: vi.fn().mockResolvedValue(destination('ops_discord', false)),
      });
      render(
        <App
          client={buildFakeClient()}
          deliveryClient={deliveryClient}
          destinationsEnabled
          heartbeatsEnabled
        />,
      );

      // The Overview attention source consumes the leading [] before any tab is opened.
      await waitFor(() => expect(deliveryClient.listDestinations).toHaveBeenCalledTimes(1));
      await user.click(tab(strings.tabHeartbeats));
      await screen.findByText(strings.heartbeatsEmpty);
      await user.click(tab(strings.tabRouting));
      await chooseRowAction({ user, row: 'ops_discord', name: 'Disable ops_discord' });
      // Mounting Destinations, Routes and Heartbeats together made exactly one fetch (plus the
      // Overview attention source's own).
      expect(deliveryClient.listDestinations).toHaveBeenCalledTimes(2);
      await user.click(screen.getByRole('button', { name: 'Confirm disable ops_discord' }));

      // The disable swaps in Enable once the refreshed (disabled) list lands.
      await openRowMenu({ user, row: 'ops_discord' });
      expect(
        await screen.findByRole('menuitem', { name: 'Enable ops_discord' }),
      ).toBeInTheDocument();
      expect(deliveryClient.updateDestination).toHaveBeenCalledTimes(1);
      // Overview source + one shared initial load + the Destinations section's own refresh;
      // Heartbeats adds none.
      expect(deliveryClient.listDestinations).toHaveBeenCalledTimes(3);
    });

    it('the open add form tracks a destination mutation: disabling marks its checkbox "(disabled)"', async () => {
      const user = userEvent.setup();
      const deliveryClient = buildFakeDeliveryClient({
        listDestinations: vi
          .fn()
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([destination('ops_discord')])
          .mockResolvedValue([destination('ops_discord', false)]),
        updateDestination: vi.fn().mockResolvedValue(destination('ops_discord', false)),
      });
      render(
        <App
          client={buildFakeClient()}
          deliveryClient={deliveryClient}
          destinationsEnabled
          heartbeatsEnabled
        />,
      );

      await waitFor(() => expect(deliveryClient.listDestinations).toHaveBeenCalledTimes(1));
      await user.click(tab(strings.tabHeartbeats));
      await screen.findByText(strings.heartbeatsEmpty);
      const add = await screen.findByRole('button', { name: strings.addHeartbeatAction });
      await waitFor(() => expect(add).not.toHaveAttribute('aria-disabled'));
      await user.click(add);
      const form = screen.getByRole('form', { name: strings.addHeartbeatHeading });
      const box = within(form).getByRole('checkbox', { name: /^ops_discord/ });
      expect(box.closest('label')).not.toHaveTextContent(strings.routeDestinationDisabledMark);

      // The mutation happens on the Routing tab, which hides the open add form.
      await user.click(tab(strings.tabRouting));
      await chooseRowAction({ user, row: 'ops_discord', name: 'Disable ops_discord' });
      await user.click(screen.getByRole('button', { name: 'Confirm disable ops_discord' }));

      await openRowMenu({ user, row: 'ops_discord' });
      await screen.findByRole('menuitem', { name: 'Enable ops_discord' });
      await waitFor(() =>
        expect(
          within(form)
            .getByRole('checkbox', { name: /^ops_discord/, hidden: true })
            .closest('label'),
        ).toHaveTextContent(strings.routeDestinationDisabledMark),
      );
    });

    it('Add check is gated on the shared destinations state and re-blocks when the last one is deleted', async () => {
      const user = userEvent.setup();
      const deliveryClient = buildFakeDeliveryClient({
        listDestinations: vi
          .fn()
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([destination('ops_discord')])
          .mockResolvedValue([]),
      });
      render(
        <App
          client={buildFakeClient()}
          deliveryClient={deliveryClient}
          destinationsEnabled
          heartbeatsEnabled
        />,
      );

      await waitFor(() => expect(deliveryClient.listDestinations).toHaveBeenCalledTimes(1));
      await user.click(tab(strings.tabHeartbeats));
      await screen.findByText(strings.heartbeatsEmpty);
      const add = await screen.findByRole('button', { name: strings.addHeartbeatAction });
      await waitFor(() => expect(add).not.toHaveAttribute('aria-disabled'));

      await user.click(tab(strings.tabRouting));
      await chooseRowAction({
        user,
        row: 'ops_discord',
        name: strings.deleteDestination({ name: 'ops_discord' }),
      });
      await user.click(
        screen.getByRole('button', {
          name: strings.confirmDeleteDestination({ name: 'ops_discord' }),
        }),
      );

      await waitFor(() =>
        expect(screen.queryByRole('button', { name: 'Actions for ops_discord' })).toBeNull(),
      );
      await user.click(tab(strings.tabHeartbeats));
      const addAfter = screen.getByRole('button', { name: strings.addHeartbeatAction });
      expect(addAfter).not.toHaveAttribute('aria-disabled');
      expect(addAfter).not.toHaveAttribute('aria-describedby');
    });
  });
});

describe('App delivery refresh after Remove App and binding approval', () => {
  const urls4irlApp = {
    appId: 'urls4irl',
    displayName: 'URLs4IRL',
    description: null,
    createdAt: '2026-07-25T10:00:00Z',
  };
  const pendingRequest = {
    id: 1,
    kind: 'app' as const,
    appId: 'app_1',
    githubRepository: '4IRL/app_1',
    githubRepositoryId: 812345601,
    workflowPath: '.github/workflows/prod-deploy.yml',
    gitRef: 'refs/heads/main',
    environment: 'production',
    githubRunId: '14022',
    status: 'pending' as const,
    createdAt: '2026-10-21T18:04:00Z',
    updatedAt: '2026-10-21T18:04:00Z',
  };

  beforeEach(() => {
    window.history.replaceState(null, '', '/');
  });

  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });

  /** Renders every section, visits Routing and Heartbeats, then returns to Apps. */
  async function renderVisited({
    client,
    deliveryClient,
    personClient,
  }: {
    client: ApiClient;
    deliveryClient: DeliveryApiClient;
    personClient: PersonApiClient;
  }) {
    const user = userEvent.setup();
    render(
      <App
        client={client}
        personClient={personClient}
        deliveryClient={deliveryClient}
        appsEnabled
        destinationsEnabled
        heartbeatsEnabled
        appIdentitiesEnabled
      />,
    );
    await user.click(screen.getByRole('tab', { name: strings.tabApps }));
    await screen.findByText('URLs4IRL');
    await screen.findByText(strings.identitiesRequestsEmpty);
    await user.click(screen.getByRole('tab', { name: strings.tabRouting }));
    await waitFor(() => expect(deliveryClient.listRoutes).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole('tab', { name: strings.tabHeartbeats }));
    await screen.findByText(strings.heartbeatsEmpty);
    await user.click(screen.getByRole('tab', { name: strings.tabApps }));
    return user;
  }

  async function removeUrls4irl(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getByRole('button', { name: `${strings.removeAction} URLs4IRL` }));
    await user.click(
      screen.getByRole('button', { name: `${strings.confirmRemoveAction} URLs4IRL` }),
    );
  }

  function deliveryFetchCounts(deliveryClient: DeliveryApiClient) {
    return [
      vi.mocked(deliveryClient.listDestinations).mock.calls.length,
      vi.mocked(deliveryClient.listRoutes).mock.calls.length,
      vi.mocked(deliveryClient.listHeartbeats).mock.calls.length,
      vi.mocked(deliveryClient.listIdentityRequests).mock.calls.length,
      vi.mocked(deliveryClient.listIdentityBindings).mock.calls.length,
    ];
  }

  it('re-requests destinations, routes, heartbeats and identities after a successful removal', async () => {
    const deliveryClient = buildFakeDeliveryClient();
    const user = await renderVisited({
      client: buildFakeClient(),
      deliveryClient,
      personClient: buildFakePersonClient({
        listApps: vi.fn().mockImplementation(() => Promise.resolve([{ ...urls4irlApp }])),
      }),
    });
    expect(deliveryFetchCounts(deliveryClient)).toEqual([2, 1, 3, 2, 1]);

    await removeUrls4irl(user);

    await waitFor(() => expect(deliveryFetchCounts(deliveryClient)).toEqual([3, 2, 4, 3, 3]));
    await settle();
    expect(deliveryFetchCounts(deliveryClient)).toEqual([3, 2, 4, 3, 3]);
  });

  it.each([400, 502])('re-requests none of the lists after a %i failure', async (status) => {
    const client = buildFakeClient({
      deprovisionApp: vi
        .fn()
        .mockRejectedValue(new ApiError({ status, message: `said ${status}` })),
    });
    const deliveryClient = buildFakeDeliveryClient();
    const user = await renderVisited({
      client,
      deliveryClient,
      personClient: buildFakePersonClient({ listApps: vi.fn().mockResolvedValue([urls4irlApp]) }),
    });

    await removeUrls4irl(user);

    expect(
      await screen.findByText(
        strings.removeAppFailed({ appId: 'urls4irl', detail: `said ${status}` }),
      ),
    ).toBeInTheDocument();
    await settle();
    expect(deliveryFetchCounts(deliveryClient)).toEqual([2, 1, 3, 2, 1]);
  });

  it.each([409, 503])('re-requests all four lists after a %i failure', async (status) => {
    const client = buildFakeClient({
      deprovisionApp: vi
        .fn()
        .mockRejectedValue(new ApiError({ status, message: `said ${status}` })),
    });
    const deliveryClient = buildFakeDeliveryClient();
    const personClient = buildFakePersonClient({
      listApps: vi.fn().mockImplementation(() => Promise.resolve([{ ...urls4irlApp }])),
    });
    const user = await renderVisited({ client, deliveryClient, personClient });

    await removeUrls4irl(user);

    await waitFor(() => expect(deliveryFetchCounts(deliveryClient)).toEqual([3, 2, 4, 3, 3]));
    await settle();
    expect(deliveryFetchCounts(deliveryClient)).toEqual([3, 2, 4, 3, 3]);
    expect(personClient.listApps).toHaveBeenCalledTimes(2);
    expect(client.listUsers).toHaveBeenCalledTimes(2);
  });

  it('refreshes the Apps list when a binding is approved', async () => {
    const user = userEvent.setup();
    const deliveryClient = buildFakeDeliveryClient({
      listIdentityRequests: vi.fn().mockResolvedValue([pendingRequest]),
      approveIdentityRequest: vi.fn().mockResolvedValue({
        appId: 'app_1',
        githubRepository: '4IRL/app_1',
        githubRepositoryId: 812345601,
        githubOwnerId: 55,
        workflowPath: '.github/workflows/prod-deploy.yml',
        gitRef: 'refs/heads/main',
        environment: 'production',
        approvedAt: '2026-10-21T18:10:00Z',
        registrar: null,
        acknowledgedAt: '2026-10-21T18:10:00Z',
        keys: [],
      }),
    });
    const personClient = buildFakePersonClient();
    render(
      <App
        client={buildFakeClient()}
        personClient={personClient}
        deliveryClient={deliveryClient}
        appsEnabled
        appIdentitiesEnabled
      />,
    );
    await user.click(screen.getByRole('tab', { name: strings.tabApps }));
    const approve = await screen.findByRole('button', {
      name: 'Approve identity request for app_1',
    });
    const before = vi.mocked(personClient.listApps).mock.calls.length;

    await user.click(approve);

    await waitFor(() =>
      expect(vi.mocked(personClient.listApps).mock.calls.length).toBe(before + 1),
    );
  });
});

describe('App held snapshot', () => {
  const urls4irlApp = {
    appId: 'urls4irl',
    displayName: 'URLs4IRL',
    description: null,
    createdAt: '2026-07-25T10:00:00Z',
  };

  beforeEach(() => {
    window.history.replaceState(null, '', '/');
  });

  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });

  function heldPayload({
    counts,
    unassignedTotal = 0,
  }: {
    counts: Record<string, number>;
    unassignedTotal?: number;
  }): HeldMessages {
    return {
      apps: Object.entries(counts).map(([appId, count]) => ({
        appId,
        count,
        oldestAt: '2026-11-01T00:00:00Z',
      })),
      unassignedChecks: [],
      unassignedTotal,
    };
  }

  // Hidden headings are included: the Apps panel is hidden while the Routing tab is open.
  function unprovisioned(): HTMLElement {
    const section = screen
      .getByRole('heading', { name: strings.unregisteredAppsHeading, hidden: true })
      .closest('section');
    if (section === null) {
      throw new Error('unprovisioned section not found');
    }
    return section;
  }

  function appsPersonClient(apps: unknown[] = [urls4irlApp]) {
    return buildFakePersonClient({
      listApps: vi
        .fn()
        .mockImplementation(() => Promise.resolve(apps.map((app) => ({ ...(app as object) })))),
    } as Partial<PersonApiClient>);
  }

  // With destinations on the tab bar shows and lands on Overview, so open Apps first: the Apps
  // tables and Unprovisioned section only mount once Apps is visited.
  async function renderApps({
    deliveryClient,
    personClient = appsPersonClient(),
    client = buildFakeClient(),
    destinationsEnabled = false,
  }: {
    deliveryClient?: DeliveryApiClient;
    personClient?: PersonApiClient;
    client?: ApiClient;
    destinationsEnabled?: boolean;
  }) {
    render(
      <App
        client={client}
        personClient={personClient}
        deliveryClient={deliveryClient}
        appsEnabled
        destinationsEnabled={destinationsEnabled}
      />,
    );
    if (destinationsEnabled) {
      await userEvent.click(screen.getByRole('tab', { name: strings.tabApps }));
    }
  }

  async function clickCardRefresh(user: ReturnType<typeof userEvent.setup>) {
    const button = screen.getByRole('button', { name: strings.deliveryStatusRefresh });
    await waitFor(() => expect(button).not.toHaveAttribute('aria-disabled', 'true'));
    await user.click(button);
  }

  function cardRow(label: string): HTMLElement {
    const row = screen.getByText(label, { selector: 'dt' }).parentElement;
    if (row === null) {
      throw new Error(`card row ${label} not found`);
    }
    return row;
  }

  it('shows loading, then the count in the Apps column', async () => {
    const held = deferred<HeldMessages>();
    const deliveryClient = buildFakeDeliveryClient({
      getHeldMessages: vi.fn().mockReturnValue(held.promise),
    });
    await renderApps({ deliveryClient });

    await screen.findByText('URLs4IRL');
    expect(
      within(sectionByHeading(strings.appsHeading)).getAllByText(strings.heldLoading).length,
    ).toBeGreaterThan(0);

    await act(async () => {
      held.resolve(heldPayload({ counts: { urls4irl: 3 } }));
    });

    expect((await screen.findAllByText(strings.heldPill({ count: 3 }))).length).toBeGreaterThan(0);
  });

  it.each([
    { name: '404', rejection: new ApiError({ status: 404, message: 'not found' }) },
    { name: '503', rejection: new ApiError({ status: 503, message: 'down' }) },
    { name: 'network failure', rejection: new TypeError('network down') },
  ])('degrades a $name to unavailable with no banner', async ({ rejection }) => {
    const deliveryClient = buildFakeDeliveryClient({
      getHeldMessages: vi.fn().mockRejectedValue(rejection),
    });
    await renderApps({ deliveryClient });

    expect(
      (await screen.findAllByText(strings.heldUnavailableHidden.trim())).length,
    ).toBeGreaterThan(0);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText(strings.heldZeroSub)).not.toBeInTheDocument();
  });

  it('fetches held counts on load when the Apps section is enabled', async () => {
    const deliveryClient = buildFakeDeliveryClient();
    await renderApps({ deliveryClient });

    await waitFor(() => expect(deliveryClient.getHeldMessages).toHaveBeenCalledTimes(1));
  });

  it('with only the Routing tab enabled, fetches exactly once on load with no tab visit', async () => {
    const deliveryClient = buildFakeDeliveryClient();
    render(<App client={buildFakeClient()} deliveryClient={deliveryClient} destinationsEnabled />);

    await waitFor(() => expect(deliveryClient.getHeldMessages).toHaveBeenCalledTimes(1));
    await settle();
    expect(deliveryClient.getHeldMessages).toHaveBeenCalledTimes(1);
  });

  it('makes no held fetch and shows no Held column without a delivery client', async () => {
    await renderApps({});

    await screen.findByText('URLs4IRL');
    expect(screen.queryByText(strings.columnHeld)).not.toBeInTheDocument();
  });

  it('re-fetches once after removing an app', async () => {
    const deliveryClient = buildFakeDeliveryClient();
    await renderApps({ deliveryClient });
    await screen.findByText('URLs4IRL');
    await waitFor(() => expect(deliveryClient.getHeldMessages).toHaveBeenCalledTimes(1));

    await userEvent.click(screen.getByRole('button', { name: `${strings.removeAction} URLs4IRL` }));
    await userEvent.click(
      screen.getByRole('button', { name: `${strings.confirmRemoveAction} URLs4IRL` }),
    );

    await waitFor(() => expect(deliveryClient.getHeldMessages).toHaveBeenCalledTimes(2));
    await settle();
    expect(deliveryClient.getHeldMessages).toHaveBeenCalledTimes(2);
  });

  it('re-fetches once after adding an app', async () => {
    const deliveryClient = buildFakeDeliveryClient();
    await renderApps({ deliveryClient });
    await waitFor(() => expect(deliveryClient.getHeldMessages).toHaveBeenCalledTimes(1));

    const form = within(sectionByHeading(strings.addAppHeading));
    await userEvent.type(form.getByLabelText(strings.appIdLabel), 'tasktracker');
    await userEvent.type(form.getByLabelText(strings.appDisplayNameLabel), 'Task Tracker');
    await userEvent.click(form.getByRole('button', { name: strings.addAppAction }));

    await waitFor(() => expect(deliveryClient.getHeldMessages).toHaveBeenCalledTimes(2));
    await settle();
    expect(deliveryClient.getHeldMessages).toHaveBeenCalledTimes(2);
  });

  it('re-fetches once on the status card Refresh', async () => {
    const user = userEvent.setup();
    const deliveryClient = buildFakeDeliveryClient();
    await renderApps({ deliveryClient, destinationsEnabled: true });
    await waitFor(() => expect(deliveryClient.getHeldMessages).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole('tab', { name: strings.tabOverview }));
    await screen.findByText(strings.deliveryStatusReady);

    await clickCardRefresh(user);

    await waitFor(() => expect(deliveryClient.getHeldMessages).toHaveBeenCalledTimes(2));
    await settle();
    expect(deliveryClient.getHeldMessages).toHaveBeenCalledTimes(2);
  });

  it('never lets a stale slow response overwrite a newer one', async () => {
    const user = userEvent.setup();
    const slow = deferred<HeldMessages>();
    const getHeldMessages = vi
      .fn()
      .mockReturnValueOnce(slow.promise)
      .mockResolvedValue(heldPayload({ counts: { urls4irl: 5 } }));
    await renderApps({
      deliveryClient: buildFakeDeliveryClient({ getHeldMessages }),
      destinationsEnabled: true,
    });
    await user.click(screen.getByRole('tab', { name: strings.tabOverview }));
    await screen.findByText(strings.deliveryStatusReady);

    await clickCardRefresh(user);
    expect((await screen.findAllByText(strings.heldPill({ count: 5 }))).length).toBeGreaterThan(0);

    await act(async () => {
      slow.resolve(heldPayload({ counts: { urls4irl: 1 } }));
    });
    await settle();

    expect(screen.getAllByText(strings.heldPill({ count: 5 })).length).toBeGreaterThan(0);
    expect(screen.queryByText(strings.heldPill({ count: 1 }))).not.toBeInTheDocument();
  });

  it('feeds the Apps column and the status card from the same snapshot', async () => {
    const user = userEvent.setup();
    const deliveryClient = buildFakeDeliveryClient({
      getHeldMessages: vi
        .fn()
        .mockResolvedValue(heldPayload({ counts: { urls4irl: 3 }, unassignedTotal: 4 })),
    });
    await renderApps({ deliveryClient, destinationsEnabled: true });
    expect((await screen.findAllByText(strings.heldPill({ count: 3 }))).length).toBeGreaterThan(0);

    await user.click(screen.getByRole('tab', { name: strings.tabOverview }));

    await waitFor(() => expect(cardRow(strings.heldMessagesLabel)).toHaveTextContent('3'));
    expect(cardRow(strings.unassignedAlertsLabel)).toHaveTextContent('4');
  });

  it('shows held-only apps under Unprovisioned with 0 subscribers, never None while held loads', async () => {
    const held = deferred<HeldMessages>();
    const deliveryClient = buildFakeDeliveryClient({
      getHeldMessages: vi.fn().mockReturnValue(held.promise),
    });
    await renderApps({ deliveryClient, personClient: appsPersonClient([urls4irlApp]) });
    await screen.findByText('URLs4IRL');

    expect(within(unprovisioned()).getByText(strings.unregisteredAppsLoading)).toBeInTheDocument();
    expect(
      within(unprovisioned()).queryByText(strings.unregisteredAppsEmpty),
    ).not.toBeInTheDocument();

    await act(async () => {
      held.resolve(heldPayload({ counts: { ghost: 2, urls4irl: 1 } }));
    });

    const row = (await within(unprovisioned()).findByText('ghost')).closest('tr');
    if (row === null) {
      throw new Error('ghost row not found');
    }
    expect(within(row).getByText('0')).toBeInTheDocument();
    expect(within(row).getByText(strings.heldPill({ count: 2 }))).toBeInTheDocument();
    // A held id that IS registered never appears there.
    expect(within(unprovisioned()).queryByText('urls4irl')).not.toBeInTheDocument();
  });

  it('adds no held-only rows while listApps rejects, and uses the claim-free empty copy', async () => {
    const personClient = buildFakePersonClient({
      listApps: vi.fn().mockRejectedValue(new Error('apps down')),
    });
    const deliveryClient = buildFakeDeliveryClient({
      getHeldMessages: vi.fn().mockResolvedValue(heldPayload({ counts: { ghost: 2 } })),
    });
    await renderApps({ deliveryClient, personClient });

    expect(
      await within(unprovisioned()).findByText(strings.unregisteredAppsEmpty),
    ).toBeInTheDocument();
    await waitFor(() => expect(deliveryClient.getHeldMessages).toHaveBeenCalled());
    await settle();
    expect(within(unprovisioned()).queryByText('ghost')).not.toBeInTheDocument();
    expect(
      within(unprovisioned()).queryByText(strings.unregisteredAppsEmptyHeldReady),
    ).not.toBeInTheDocument();
  });

  it('shows the extended empty copy when held is ready, nothing is held and the apps list loaded', async () => {
    await renderApps({
      deliveryClient: buildFakeDeliveryClient(),
      personClient: appsPersonClient([]),
    });

    expect(
      await within(unprovisioned()).findByText(strings.unregisteredAppsEmptyHeldReady),
    ).toBeInTheDocument();
  });

  it('shows no held-only row until listApps settles', async () => {
    const apps = deferred<unknown[]>();
    const personClient = buildFakePersonClient({
      listApps: vi.fn().mockReturnValue(apps.promise),
    } as Partial<PersonApiClient>);
    const deliveryClient = buildFakeDeliveryClient({
      getHeldMessages: vi.fn().mockResolvedValue(heldPayload({ counts: { ghost: 2 } })),
    });
    await renderApps({ deliveryClient, personClient });
    await waitFor(() => expect(deliveryClient.getHeldMessages).toHaveBeenCalled());
    await settle();
    expect(within(unprovisioned()).queryByText('ghost')).not.toBeInTheDocument();

    await act(async () => {
      apps.resolve([]);
    });

    expect(await within(unprovisioned()).findByText('ghost')).toBeInTheDocument();
  });

  it('hides a just-removed app from Unprovisioned while the held re-fetch is pending', async () => {
    const refetch = deferred<HeldMessages>();
    const getHeldMessages = vi
      .fn()
      .mockResolvedValueOnce(heldPayload({ counts: { urls4irl: 2, other: 3 } }))
      .mockReturnValueOnce(refetch.promise);
    const appsRefetch = deferred<unknown[]>();
    const otherApp = { ...urls4irlApp, appId: 'other', displayName: 'Other' };
    const listApps = vi
      .fn()
      .mockResolvedValueOnce([{ ...urls4irlApp }, { ...otherApp }])
      .mockReturnValueOnce(appsRefetch.promise);
    const personClient = buildFakePersonClient({ listApps });
    await renderApps({
      deliveryClient: buildFakeDeliveryClient({ getHeldMessages }),
      personClient,
    });
    expect((await screen.findAllByText(strings.heldPill({ count: 3 }))).length).toBeGreaterThan(0);

    await userEvent.click(screen.getByRole('button', { name: `${strings.removeAction} URLs4IRL` }));
    await userEvent.click(
      screen.getByRole('button', { name: `${strings.confirmRemoveAction} URLs4IRL` }),
    );
    await waitFor(() => expect(listApps).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(getHeldMessages).toHaveBeenCalledTimes(2));

    // Record every committed state of the Unprovisioned section from here on.
    const sawRemovedApp: boolean[] = [];
    const observer = new MutationObserver(() => {
      const text = screen
        .queryByRole('heading', { name: strings.unregisteredAppsHeading, hidden: true })
        ?.closest('section')?.textContent;
      sawRemovedApp.push(text?.includes('urls4irl') ?? false);
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });

    // listApps settles first (explicitly), while the held re-fetch is still pending.
    await act(async () => {
      appsRefetch.resolve([{ ...otherApp }]);
    });
    await settle();

    expect(within(unprovisioned()).queryByText('urls4irl')).not.toBeInTheDocument();
    expect(within(unprovisioned()).getByText(strings.unregisteredAppsEmpty)).toBeInTheDocument();
    expect(screen.queryByText(strings.unregisteredAppsLoading)).not.toBeInTheDocument();
    // The Apps column keeps the previous snapshot: no "Checking…", the old count stays.
    const appsSection = within(sectionByHeading(strings.appsHeading));
    expect(appsSection.queryByText(strings.heldLoading)).not.toBeInTheDocument();
    expect(appsSection.getAllByText(strings.heldPill({ count: 3 })).length).toBeGreaterThan(0);

    // Every committed state while the re-fetch was pending omitted the removed app.
    observer.disconnect();
    expect(sawRemovedApp.length).toBeGreaterThan(0);
    expect(sawRemovedApp).not.toContain(true);

    await act(async () => {
      refetch.resolve(heldPayload({ counts: { urls4irl: 2, other: 3 } }));
    });

    expect(await within(unprovisioned()).findByText('urls4irl')).toBeInTheDocument();
  });

  it('card Refresh hides held-only rows while pending and keeps the old counts', async () => {
    const user = userEvent.setup();
    const refetch = deferred<HeldMessages>();
    const getHeldMessages = vi
      .fn()
      .mockResolvedValueOnce(heldPayload({ counts: { ghost: 2, urls4irl: 1 } }))
      .mockReturnValueOnce(refetch.promise);
    await renderApps({
      deliveryClient: buildFakeDeliveryClient({ getHeldMessages }),
      destinationsEnabled: true,
    });
    expect(await within(unprovisioned()).findByText('ghost')).toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: strings.tabOverview }));
    await screen.findByText(strings.deliveryStatusReady);
    expect(cardRow(strings.heldMessagesLabel)).toHaveTextContent('3');

    await clickCardRefresh(user);
    await waitFor(() => expect(getHeldMessages).toHaveBeenCalledTimes(2));
    await settle();

    expect(within(unprovisioned()).queryByText('ghost')).not.toBeInTheDocument();
    // The Apps panel is hidden while the Routing tab is open.
    const appsHeading = screen.getByRole('heading', { name: strings.appsHeading, hidden: true });
    const appsSection = within(appsHeading.closest('section') as HTMLElement);
    expect(appsSection.queryByText(strings.heldLoading)).not.toBeInTheDocument();
    expect(appsSection.getAllByText(strings.heldPill({ count: 1 })).length).toBeGreaterThan(0);
    expect(cardRow(strings.heldMessagesLabel)).toHaveTextContent('3');
    expect(cardRow(strings.heldMessagesLabel)).not.toHaveTextContent(
      strings.deliveryStatusChecking,
    );

    await act(async () => {
      refetch.resolve(heldPayload({ counts: { ghost: 2, urls4irl: 1 } }));
    });

    expect(await within(unprovisioned()).findByText('ghost')).toBeInTheDocument();
  });

  it('returns the extended empty copy once a re-fetch settles with nothing held', async () => {
    const user = userEvent.setup();
    const refetch = deferred<HeldMessages>();
    const getHeldMessages = vi
      .fn()
      .mockResolvedValueOnce(heldPayload({ counts: {} }))
      .mockReturnValueOnce(refetch.promise);
    await renderApps({
      deliveryClient: buildFakeDeliveryClient({ getHeldMessages }),
      personClient: appsPersonClient([]),
      destinationsEnabled: true,
    });
    expect(
      await within(unprovisioned()).findByText(strings.unregisteredAppsEmptyHeldReady),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: strings.tabOverview }));
    await screen.findByText(strings.deliveryStatusReady);

    await clickCardRefresh(user);
    await waitFor(() => expect(getHeldMessages).toHaveBeenCalledTimes(2));
    expect(within(unprovisioned()).getByText(strings.unregisteredAppsEmpty)).toBeInTheDocument();
    expect(
      within(unprovisioned()).queryByText(strings.unregisteredAppsEmptyHeldReady),
    ).not.toBeInTheDocument();

    await act(async () => {
      refetch.resolve(heldPayload({ counts: {} }));
    });

    expect(
      await within(unprovisioned()).findByText(strings.unregisteredAppsEmptyHeldReady),
    ).toBeInTheDocument();
  });

  it('keeps held-only rows hidden until the NEWEST of two overlapping re-fetches settles', async () => {
    const user = userEvent.setup();
    const first = deferred<HeldMessages>();
    const second = deferred<HeldMessages>();
    const getHeldMessages = vi
      .fn()
      .mockResolvedValueOnce(heldPayload({ counts: {} }))
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    await renderApps({
      deliveryClient: buildFakeDeliveryClient({ getHeldMessages }),
      personClient: appsPersonClient([]),
      destinationsEnabled: true,
    });
    expect(
      await within(unprovisioned()).findByText(strings.unregisteredAppsEmptyHeldReady),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: strings.tabOverview }));
    await screen.findByText(strings.deliveryStatusReady);

    await clickCardRefresh(user);
    // A pending re-fetch suppresses the "nothing is waiting" claim.
    expect(within(unprovisioned()).getByText(strings.unregisteredAppsEmpty)).toBeInTheDocument();
    await clickCardRefresh(user);
    await waitFor(() => expect(getHeldMessages).toHaveBeenCalledTimes(3));

    await act(async () => {
      first.resolve(heldPayload({ counts: { ghost: 2 } }));
    });
    await settle();
    expect(within(unprovisioned()).queryByText('ghost')).not.toBeInTheDocument();
    // heldRefreshing stays true until the newest settles: still the claim-free copy.
    expect(within(unprovisioned()).getByText(strings.unregisteredAppsEmpty)).toBeInTheDocument();
    expect(
      within(unprovisioned()).queryByText(strings.unregisteredAppsEmptyHeldReady),
    ).not.toBeInTheDocument();

    await act(async () => {
      second.resolve(heldPayload({ counts: { ghost: 2 } }));
    });
    expect(await within(unprovisioned()).findByText('ghost')).toBeInTheDocument();
  });

  it('renders the card held loading text on the Overview landing', async () => {
    const held = deferred<HeldMessages>();
    const deliveryClient = buildFakeDeliveryClient({
      getHeldMessages: vi.fn().mockReturnValue(held.promise),
    });
    render(<App client={buildFakeClient()} deliveryClient={deliveryClient} destinationsEnabled />);

    expect(await screen.findByText(strings.heldMessagesLabel)).toBeInTheDocument();
    expect(cardRow(strings.heldMessagesLabel)).toHaveTextContent(strings.deliveryStatusChecking);
    expect(cardRow(strings.unassignedAlertsLabel)).toHaveTextContent(
      strings.deliveryStatusChecking,
    );
  });

  it('renders the card held loading text, not a crash, on a direct #overview load', async () => {
    window.history.replaceState(null, '', '/#overview');
    const held = deferred<HeldMessages>();
    const deliveryClient = buildFakeDeliveryClient({
      getHeldMessages: vi.fn().mockReturnValue(held.promise),
    });
    render(<App client={buildFakeClient()} deliveryClient={deliveryClient} destinationsEnabled />);

    expect(await screen.findByText(strings.heldMessagesLabel)).toBeInTheDocument();
    expect(cardRow(strings.heldMessagesLabel)).toHaveTextContent(strings.deliveryStatusChecking);
    expect(cardRow(strings.unassignedAlertsLabel)).toHaveTextContent(
      strings.deliveryStatusChecking,
    );
  });
});

describe('App shared error banner', () => {
  const alice = { userId: 'u_abcdefgh23456777', apps: ['urls4irl'], topicPatterns: [] };

  beforeEach(() => {
    window.history.replaceState(null, '', '/');
  });

  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });

  // The shared banner elements only (the status card's own alerts use another class).
  function banners(): Element[] {
    return Array.from(document.querySelectorAll('.app__error'));
  }

  function onlyBanner(): Element {
    const found = banners();
    if (found.length !== 1) {
      throw new Error(`expected exactly one banner, found ${found.length}`);
    }
    return found[0];
  }

  async function deleteUserRow(userId: string) {
    const row = (await within(sectionByHeading(strings.usersHeading)).findByText(userId)).closest(
      'tr',
    );
    if (row === null) {
      throw new Error('user row not found');
    }
    await userEvent.click(
      within(row).getByRole('button', { name: `${strings.deleteAction} ${userId}` }),
    );
    await userEvent.click(
      screen.getByRole('button', { name: `${strings.confirmDeleteAction} ${userId}` }),
    );
  }

  async function submitProvision() {
    await userEvent.clear(screen.getByLabelText(strings.appIdLabel));
    await userEvent.type(screen.getByLabelText(strings.appIdLabel), 'urls4irl');
    await userEvent.clear(screen.getByLabelText(strings.emailLabel));
    await userEvent.type(screen.getByLabelText(strings.emailLabel), 'alice@example.com');
    await userEvent.click(screen.getByRole('button', { name: strings.provisionAction }));
  }

  it('shows one alert in main, outside every panel, that stays on other tabs', async () => {
    const user = userEvent.setup();
    const client = buildFakeClient({
      listUsers: vi.fn().mockRejectedValue(new ApiError({ message: 'users down', status: 500 })),
    });
    render(<App client={client} deliveryClient={buildFakeDeliveryClient()} destinationsEnabled />);

    const text = strings.usersLoadFailed({ detail: 'users down' });
    const banner = await screen.findByText(text);
    expect(banner).toHaveAttribute('role', 'alert');
    expect(banners().length).toBe(1);
    expect(screen.getByRole('main')).toContainElement(banner);
    for (const panel of screen.getAllByRole('tabpanel', { hidden: true })) {
      expect(panel.contains(banner)).toBe(false);
    }

    await user.click(screen.getByRole('tab', { name: strings.tabRouting }));
    expect(screen.getByText(text) === banner).toBe(true);
    expect(banner.isConnected).toBe(true);
  });

  it.each([409, 503])(
    'names the remove-app action on a %i when the refresh also fails',
    async (status) => {
      const listUsers = vi
        .fn()
        .mockResolvedValueOnce([])
        .mockRejectedValue(new ApiError({ status: 500, message: 'users down' }));
      const client = buildFakeClient({
        listUsers,
        deprovisionApp: vi.fn().mockRejectedValue(new ApiError({ status, message: 'busy' })),
      });
      const personClient = buildFakePersonClient({
        listApps: vi.fn().mockResolvedValue([
          {
            appId: 'urls4irl',
            displayName: 'URLs4IRL',
            description: null,
            createdAt: '2026-07-25T10:00:00Z',
          },
        ]),
      });
      render(<App client={client} personClient={personClient} appsEnabled />);
      await screen.findByText('URLs4IRL');
      await userEvent.click(
        screen.getByRole('button', { name: `${strings.removeAction} URLs4IRL` }),
      );
      await userEvent.click(
        screen.getByRole('button', { name: `${strings.confirmRemoveAction} URLs4IRL` }),
      );

      await waitFor(() =>
        expect(onlyBanner()).toHaveTextContent(
          strings.removeAppFailed({ appId: 'urls4irl', detail: 'busy' }),
        ),
      );
      expect(listUsers).toHaveBeenCalledTimes(2);
    },
  );

  it('names the delete-person action when a person delete fails', async () => {
    const client = buildFakeClient({
      deleteUser: vi.fn().mockRejectedValue(new ApiError({ status: 500, message: 'boom' })),
    });
    const personClient = buildFakePersonClient({
      listPeople: vi.fn().mockResolvedValue([
        {
          personHash: '76gzqgp4byjl6dje',
          email: 'alice@example.com',
          createdAt: '2026-07-19T18:12:03Z',
        },
      ]),
    });
    render(<App client={client} personClient={personClient} />);

    const row = (await screen.findByText('alice@example.com')).closest('tr');
    if (row === null) {
      throw new Error('person row not found');
    }
    await userEvent.click(
      within(row).getByRole('button', { name: `${strings.deleteAction} alice@example.com` }),
    );
    await userEvent.click(
      screen.getByRole('button', { name: `${strings.confirmDeleteAction} alice@example.com` }),
    );

    await waitFor(() =>
      expect(onlyBanner()).toHaveTextContent(strings.deletePersonFailed({ detail: 'boom' })),
    );
  });

  it('renders the alert once, as the first child of main, without tabs', async () => {
    const client = buildFakeClient({
      listUsers: vi.fn().mockRejectedValue(new ApiError({ message: 'users down', status: 500 })),
    });
    render(<App client={client} />);

    await screen.findByText(strings.usersLoadFailed({ detail: 'users down' }));
    expect(banners().length).toBe(1);
    expect(screen.getByRole('main').firstElementChild === onlyBanner()).toBe(true);
  });

  it('clears a users-load error on a later successful load', async () => {
    const listUsers = vi
      .fn()
      .mockRejectedValueOnce(new ApiError({ status: 500, message: 'users down' }))
      .mockResolvedValue([alice]);
    render(<App client={buildFakeClient({ listUsers })} />);
    await screen.findByText(strings.usersLoadFailed({ detail: 'users down' }));

    await submitProvision();
    await waitFor(() => expect(banners().length).toBe(0));
  });

  it('does not clear an action error on a later successful load', async () => {
    const deleteUser = vi.fn().mockRejectedValue(new ApiError({ status: 500, message: 'boom' }));
    const actionClient = buildFakeClient({
      listUsers: vi.fn().mockResolvedValue([alice]),
      deleteUser,
    });
    render(<App client={actionClient} />);
    await deleteUserRow(alice.userId);
    const failedText = strings.deleteUserFailed({ detail: 'boom' });
    await screen.findByText(failedText);
    const before = onlyBanner();

    await submitProvision();
    await waitFor(() => expect(actionClient.listUsers).toHaveBeenCalledTimes(2));
    await settle();
    expect(onlyBanner() === before).toBe(true);
    expect(before).toHaveTextContent(failedText);
  });

  it('announces a repeated identical failure again with a fresh alert element', async () => {
    const client = buildFakeClient({
      listUsers: vi.fn().mockResolvedValue([alice]),
      deleteUser: vi.fn().mockRejectedValue(new ApiError({ status: 500, message: 'boom' })),
    });
    render(<App client={client} />);

    await deleteUserRow(alice.userId);
    await screen.findByText(strings.deleteUserFailed({ detail: 'boom' }));
    const first = onlyBanner();

    await deleteUserRow(alice.userId);
    await waitFor(() => expect(client.deleteUser).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(onlyBanner() !== first).toBe(true));
    expect(onlyBanner()).toHaveTextContent(strings.deleteUserFailed({ detail: 'boom' }));
  });

  describe('out-of-order refreshUsers', () => {
    async function renderWithTwoPendingLoads() {
      const first = deferred<UserSummaryRow[]>();
      const second = deferred<UserSummaryRow[]>();
      const listUsers = vi
        .fn()
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise);
      render(<App client={buildFakeClient({ listUsers })} />);
      await submitProvision();
      await waitFor(() => expect(listUsers).toHaveBeenCalledTimes(2));
      return { first, second };
    }

    type UserSummaryRow = { userId: string; apps: string[]; topicPatterns: string[] };
    const oldUser = { userId: 'u_oldoldoldold2222', apps: [], topicPatterns: [] };
    const newUser = { userId: 'u_newnewnewnew3333', apps: [], topicPatterns: [] };

    it('ignores an older failure that settles after a newer success', async () => {
      const { first, second } = await renderWithTwoPendingLoads();
      await act(async () => {
        second.resolve([newUser]);
      });
      await act(async () => {
        first.reject(new ApiError({ status: 500, message: 'stale' }));
      });
      await settle();

      expect(banners().length).toBe(0);
      expect(screen.getAllByText(newUser.userId).length > 0).toBe(true);
    });

    it('keeps the newer failure banner when an older success settles after it', async () => {
      const { first, second } = await renderWithTwoPendingLoads();
      await act(async () => {
        second.reject(new ApiError({ status: 500, message: 'newer down' }));
      });
      await act(async () => {
        first.resolve([oldUser]);
      });
      await settle();

      expect(onlyBanner()).toHaveTextContent(strings.usersLoadFailed({ detail: 'newer down' }));
      expect(screen.queryByText(oldUser.userId)).toBeNull();
    });

    it('keeps the newer users when an older success settles after a newer success', async () => {
      const { first, second } = await renderWithTwoPendingLoads();
      await act(async () => {
        second.resolve([newUser]);
      });
      await act(async () => {
        first.resolve([oldUser]);
      });
      await settle();

      expect(screen.getAllByText(newUser.userId).length > 0).toBe(true);
      expect(screen.queryByText(oldUser.userId)).toBeNull();
    });

    it('stays loading when an older call settles while the newest is pending', async () => {
      const { first, second } = await renderWithTwoPendingLoads();
      const usersSection = sectionByHeading(strings.usersHeading);
      await act(async () => {
        first.resolve([oldUser]);
      });
      await settle();
      expect(within(usersSection).getByText(strings.usersLoading)).toBeInTheDocument();

      await act(async () => {
        second.resolve([newUser]);
      });
      await settle();
      expect(within(usersSection).queryByText(strings.usersLoading)).toBeNull();
    });
  });

  it('leaves an action error untouched by a failing background load, then clears it normally', async () => {
    const listUsers = vi
      .fn()
      .mockResolvedValueOnce([alice])
      .mockRejectedValueOnce(new ApiError({ status: 500, message: 'users down' }))
      .mockResolvedValueOnce([alice])
      .mockRejectedValue(new ApiError({ status: 500, message: 'users down again' }));
    const deleteUser = vi
      .fn()
      .mockRejectedValueOnce(new ApiError({ status: 500, message: 'boom' }))
      .mockResolvedValue(undefined);
    render(<App client={buildFakeClient({ listUsers, deleteUser })} />);

    await deleteUserRow(alice.userId);
    const failedText = strings.deleteUserFailed({ detail: 'boom' });
    await screen.findByText(failedText);
    const actionBanner = onlyBanner();

    // A failing refresh is hidden behind the action error.
    await submitProvision();
    await waitFor(() => expect(listUsers).toHaveBeenCalledTimes(2));
    await settle();
    expect(onlyBanner() === actionBanner).toBe(true);
    expect(screen.queryByText(/users down/)).toBeNull();

    // A newest successful refresh leaves it alone too, with no users-load banner at any point.
    await submitProvision();
    await waitFor(() => expect(listUsers).toHaveBeenCalledTimes(3));
    await settle();
    expect(onlyBanner() === actionBanner).toBe(true);
    expect(actionBanner).toHaveTextContent(failedText);
    expect(screen.queryByText(/users down/)).toBeNull();

    // A successful action clears it; the next failing refresh writes the users-load banner.
    await deleteUserRow(alice.userId);
    await waitFor(() =>
      expect(onlyBanner()).toHaveTextContent(
        strings.usersLoadFailed({ detail: 'users down again' }),
      ),
    );
  });

  it('lets an action failure replace a showing users-load error', async () => {
    const listUsers = vi
      .fn()
      .mockResolvedValueOnce([alice])
      .mockRejectedValue(new ApiError({ status: 500, message: 'users down' }));
    const deleteUser = vi.fn().mockRejectedValue(new ApiError({ status: 500, message: 'boom' }));
    render(<App client={buildFakeClient({ listUsers, deleteUser })} />);
    await within(sectionByHeading(strings.usersHeading)).findByText(alice.userId);

    await submitProvision();
    const loadText = strings.usersLoadFailed({ detail: 'users down' });
    await waitFor(() => expect(onlyBanner()).toHaveTextContent(loadText));
    const loadBanner = onlyBanner();

    await deleteUserRow(alice.userId);
    const failedText = strings.deleteUserFailed({ detail: 'boom' });
    await waitFor(() => expect(onlyBanner()).toHaveTextContent(failedText));
    expect(onlyBanner() !== loadBanner).toBe(true);
    expect(banners().length).toBe(1);
    expect(screen.queryByText(loadText)).toBeNull();
  });

  it('fires the mount load once per client, including after error writes and rerenders', async () => {
    const okClient = buildFakeClient({ listUsers: vi.fn().mockResolvedValue([alice]) });
    const { rerender, unmount } = render(<App client={okClient} />);
    await within(sectionByHeading(strings.usersHeading)).findByText(alice.userId);
    expect(okClient.listUsers).toHaveBeenCalledTimes(1);
    rerender(<App client={okClient} />);
    await settle();
    expect(okClient.listUsers).toHaveBeenCalledTimes(1);
    unmount();

    const failingClient = buildFakeClient({
      listUsers: vi.fn().mockRejectedValue(new ApiError({ status: 500, message: 'users down' })),
    });
    render(<App client={failingClient} />);
    await screen.findByText(strings.usersLoadFailed({ detail: 'users down' }));
    await settle();
    expect(failingClient.listUsers).toHaveBeenCalledTimes(1);
  });

  it('does not reload users after a failed delete writes an error', async () => {
    const client = buildFakeClient({
      listUsers: vi.fn().mockResolvedValue([alice]),
      deleteUser: vi.fn().mockRejectedValue(new ApiError({ status: 500, message: 'boom' })),
    });
    render(<App client={client} />);
    await deleteUserRow(alice.userId);
    await screen.findByText(strings.deleteUserFailed({ detail: 'boom' }));
    await settle();
    expect(client.listUsers).toHaveBeenCalledTimes(1);
  });

  it('does not reload users after a failed deprovision writes an error', async () => {
    const client = buildFakeClient({
      listUsers: vi.fn().mockResolvedValue([alice]),
      deprovision: vi.fn().mockRejectedValue(new ApiError({ status: 500, message: 'boom' })),
    });
    render(<App client={client} />);
    const row = (
      await within(sectionByHeading(strings.usersHeading)).findByText(alice.userId)
    ).closest('tr');
    if (row === null) {
      throw new Error('user row not found');
    }
    await userEvent.click(
      within(row).getByRole('button', { name: `${strings.deprovisionAction} urls4irl` }),
    );
    await userEvent.click(
      screen.getByRole('button', { name: `${strings.confirmDeprovisionAction} urls4irl` }),
    );
    await screen.findByText(strings.deprovisionFailed({ appId: 'urls4irl', detail: 'boom' }));
    await settle();
    expect(client.listUsers).toHaveBeenCalledTimes(1);
  });

  it('replaces a showing users-load error with a newer failing load', async () => {
    const listUsers = vi
      .fn()
      .mockRejectedValueOnce(new ApiError({ status: 500, message: 'first down' }))
      .mockRejectedValue(new ApiError({ status: 500, message: 'second down' }));
    render(<App client={buildFakeClient({ listUsers })} />);
    await screen.findByText(strings.usersLoadFailed({ detail: 'first down' }));

    await submitProvision();
    await waitFor(() =>
      expect(onlyBanner()).toHaveTextContent(strings.usersLoadFailed({ detail: 'second down' })),
    );
  });
});

describe('App app display names context', () => {
  const USERS = [{ userId: 'u_76gzqgp4byjl6dje', apps: ['urls4irl'], topicPatterns: ['t-*'] }];

  function appRows(displayName: string) {
    return [
      {
        appId: 'urls4irl',
        displayName,
        description: null,
        createdAt: '2026-07-25T10:00:00Z',
      },
    ];
  }

  function chip() {
    return screen.findByText('urls4irl', { selector: '.users-table__chip .app-label__id' });
  }

  it('supplies names without tabs (non-tab layout)', async () => {
    render(
      <App
        client={buildFakeClient({ listUsers: vi.fn().mockResolvedValue(USERS) })}
        personClient={buildFakePersonClient({
          listApps: vi.fn().mockResolvedValue(appRows('URLs4IRL')),
        })}
        appsEnabled
      />,
    );

    const label = (await chip()).closest('.users-table__chip');
    await waitFor(() => expect(label).toHaveTextContent('URLs4IRL urls4irl'));
  });

  it('puts the provision form before the users table on the People tab, outside .app__forms', async () => {
    render(
      <App
        client={buildFakeClient({ listUsers: vi.fn().mockResolvedValue(USERS) })}
        personClient={buildFakePersonClient({
          listApps: vi.fn().mockResolvedValue(appRows('URLs4IRL')),
        })}
        appsEnabled
        deliveryClient={buildFakeDeliveryClient()}
        personalDestinationsEnabled
      />,
    );

    await userEvent.click(screen.getByRole('tab', { name: strings.tabPeople }));
    const provision = await screen.findByRole('heading', { name: strings.provisionHeading });
    const users = await screen.findByRole('heading', { name: strings.usersHeading });
    expect(
      provision.compareDocumentPosition(users) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(provision.closest('.app__forms')).toBeNull();
  });

  it('keeps Provision and Add an app inside one .app__forms on the legacy page (no tabs)', async () => {
    render(
      <App
        client={buildFakeClient({ listUsers: vi.fn().mockResolvedValue(USERS) })}
        personClient={buildFakePersonClient({
          listApps: vi.fn().mockResolvedValue(appRows('URLs4IRL')),
        })}
        appsEnabled
      />,
    );

    const provision = await screen.findByRole('heading', { name: strings.provisionHeading });
    const addApp = await screen.findByRole('heading', { name: strings.addAppHeading });
    const wrapper = provision.closest('.app__forms');
    expect(wrapper !== null).toBe(true);
    expect(wrapper === addApp.closest('.app__forms')).toBe(true);
  });

  it('supplies names to the user chips and the personal destination badges on the People tab (tab layout)', async () => {
    const deliveryClient = buildFakeDeliveryClient({
      listPersonalDestinations: vi.fn().mockResolvedValue({
        personalDestinations: [
          {
            id: 1,
            personHash: '76gzqgp4byjl6dje',
            label: 'Alpha',
            type: 'discord',
            config: {},
            secrets: { webhook_url: 'https://discord.com/****' },
            enabled: true,
            disabledBy: null,
            disabledReason: null,
            registeredByAppId: 'urls4irl',
            registrarRemoved: false,
            optedInAppIds: ['urls4irl'],
            createdAt: '2026-10-21T18:04:00Z',
            updatedAt: '2026-10-21T18:04:00Z',
          },
        ],
        total: 1,
      }),
    });
    render(
      <App
        client={buildFakeClient({ listUsers: vi.fn().mockResolvedValue(USERS) })}
        personClient={buildFakePersonClient({
          listApps: vi.fn().mockResolvedValue(appRows('URLs4IRL')),
        })}
        appsEnabled
        deliveryClient={deliveryClient}
        personalDestinationsEnabled
      />,
    );

    await userEvent.click(screen.getByRole('tab', { name: strings.tabPeople }));
    const usersChip = (await chip()).closest('.users-table__chip');
    await waitFor(() => expect(usersChip).toHaveTextContent('URLs4IRL urls4irl'));

    const badge = (
      await screen.findAllByText('urls4irl', { selector: '.owner-badge .app-label__id' })
    )[0].closest('.owner-badge');
    expect(badge).toHaveTextContent('URLs4IRL urls4irl');
  });

  it('shows the id only, with no error text in the label, when the initial load fails', async () => {
    render(
      <App
        client={buildFakeClient({ listUsers: vi.fn().mockResolvedValue(USERS) })}
        personClient={buildFakePersonClient({
          listApps: vi.fn().mockRejectedValue(new Error('boom')),
        })}
        appsEnabled
      />,
    );

    const label = (await chip()).closest('.users-table__chip');
    await screen.findByText(strings.appsLoadError);
    expect(label).toHaveTextContent(/^urls4irl$/);
  });

  it('shows the id only when the Apps section is disabled', async () => {
    const personClient = buildFakePersonClient();
    render(
      <App
        client={buildFakeClient({ listUsers: vi.fn().mockResolvedValue(USERS) })}
        personClient={personClient}
      />,
    );

    const label = (await chip()).closest('.users-table__chip');
    expect(label).toHaveTextContent(/^urls4irl$/);
    expect(personClient.listApps).not.toHaveBeenCalled();
  });

  it('updates on a reload with a renamed app and keeps the last good names after a failed reload', async () => {
    const client = buildFakeClient({ listUsers: vi.fn().mockResolvedValue(USERS) });
    const first = buildFakePersonClient({
      listApps: vi.fn().mockResolvedValue(appRows('URLs4IRL')),
    });
    const { rerender } = render(<App client={client} personClient={first} appsEnabled />);
    await chip();
    // Re-queried each time, so a remounted chip is never read through a stale node.
    const label = () => document.querySelector('.users-table__chip');
    await waitFor(() => expect(label()).toHaveTextContent('URLs4IRL urls4irl'));

    // A new personClient makes App reload the apps list.
    const renamed = buildFakePersonClient({
      listApps: vi.fn().mockResolvedValue(appRows('Renamed App')),
    });
    rerender(<App client={client} personClient={renamed} appsEnabled />);
    await waitFor(() => expect(label()).toHaveTextContent('Renamed App urls4irl'));

    const failing = buildFakePersonClient({
      listApps: vi.fn().mockRejectedValue(new Error('boom')),
    });
    rerender(<App client={client} personClient={failing} appsEnabled />);
    await waitFor(() => expect(failing.listApps).toHaveBeenCalled());
    await screen.findByText(strings.appsLoadError);
    expect(label()).toHaveTextContent('Renamed App urls4irl');
  });
});

describe('App Overview needs attention', () => {
  const STALE_READINESS = {
    kind: 'ok' as const,
    schemaVersion: 4,
    expectedSchemaVersion: 4,
    heartbeatChecker: { lastTickAt: '2026-10-19T09:00:00Z', stale: true },
    lastMigrationFailure: null,
  };
  const deadRow = {
    id: 7,
    messageId: '01JA9X0000000000000007Q',
    appId: 'chores4irl',
    channel: 'digest',
    destination: 'chores_hook',
    destinationType: 'webhook' as const,
    state: 'dead' as const,
    deadReason: 'budget_exhausted',
    attemptCount: 8,
    lastStatusCode: 503,
    nextAttemptAt: null,
    deliveredAt: null,
    createdAt: '2026-10-17T07:00:00Z',
    updatedAt: '2026-10-17T08:12:44Z',
    targetKind: 'destination' as const,
    personHash: null,
  };
  const ghostUser = { userId: 'u_ghostghostgh2222', apps: ['ghost'], topicPatterns: [] };
  const urls4irlApp = {
    appId: 'urls4irl',
    displayName: 'URLs4IRL',
    description: null,
    createdAt: '2026-07-25T10:00:00Z',
  };

  beforeEach(() => {
    window.history.replaceState(null, '', '/');
  });

  afterEach(() => {
    vi.useRealTimers();
    window.history.replaceState(null, '', '/');
  });

  function tab(name: string) {
    return screen.getByRole('tab', { name });
  }

  function callCount(mock: unknown): number {
    return vi.mocked(mock as () => unknown).mock.calls.length;
  }

  function deadCallCount(deliveryClient: DeliveryApiClient): number {
    return vi
      .mocked(deliveryClient.listDeliveries)
      .mock.calls.filter(([params]) => params.state === 'dead').length;
  }

  function attentionCounts(deliveryClient: DeliveryApiClient) {
    return [
      callCount(deliveryClient.listHeartbeats),
      callCount(deliveryClient.listIdentityRequests),
      callCount(deliveryClient.listDeliveries),
    ];
  }

  function allSourcesProps(deliveryClient: DeliveryApiClient) {
    return {
      client: buildFakeClient(),
      deliveryClient,
      destinationsEnabled: true,
      heartbeatsEnabled: true,
      appIdentitiesEnabled: true,
      deliveryLogEnabled: true,
    };
  }

  async function clickRefresh(user: ReturnType<typeof userEvent.setup>) {
    const button = screen.getByRole('button', { name: strings.deliveryStatusRefresh });
    await waitFor(() => expect(button).not.toHaveAttribute('aria-disabled', 'true'));
    await user.click(button);
  }

  function ghostPersonClient(overrides: Partial<PersonApiClient> = {}) {
    return buildFakePersonClient({
      listApps: vi.fn().mockImplementation(() => Promise.resolve([{ ...urls4irlApp }])),
      ...overrides,
    });
  }

  it('makes exactly one call per enabled source on the first Overview landing', async () => {
    const deliveryClient = buildFakeDeliveryClient();
    render(<App {...allSourcesProps(deliveryClient)} />);
    await settle();

    // listHeartbeats: the attention source plus the watchdog card's names.
    expect(attentionCounts(deliveryClient)).toEqual([2, 1, 1]);
    expect(deliveryClient.listDeliveries).toHaveBeenCalledWith({
      state: 'dead',
      limit: DEFAULT_DELIVERIES_LIMIT,
    });
    expect(deliveryClient.getReadiness).toHaveBeenCalledTimes(1);
  });

  it('People then Overview runs one quiet refresh and touches no users, apps or held load', async () => {
    const user = userEvent.setup();
    const deliveryClient = buildFakeDeliveryClient();
    const client = buildFakeClient();
    const personClient = ghostPersonClient();
    render(
      <App
        {...allSourcesProps(deliveryClient)}
        client={client}
        personClient={personClient}
        appsEnabled
      />,
    );
    await settle();
    await user.click(tab(strings.tabPeople));
    await settle();
    await user.click(tab(strings.tabOverview));
    expect(screen.queryByText(strings.deliveryStatusChecking)).toBeNull();
    await settle();

    // listHeartbeats: attention and names each load on first landing and on re-activation.
    expect(attentionCounts(deliveryClient)).toEqual([4, 2, 2]);
    expect(deliveryClient.getReadiness).toHaveBeenCalledTimes(2);
    expect(deliveryClient.getHeldMessages).toHaveBeenCalledTimes(1);
    expect(client.listUsers).toHaveBeenCalledTimes(1);
    expect(personClient.listApps).toHaveBeenCalledTimes(1);
  });

  it('card Refresh reloads every source, readiness and the held counts once', async () => {
    const user = userEvent.setup();
    const second = deferred<unknown>();
    const deliveryClient = buildFakeDeliveryClient({
      getReadiness: vi
        .fn()
        .mockResolvedValueOnce(STALE_READINESS)
        .mockReturnValueOnce(second.promise),
    });
    render(
      <App {...allSourcesProps(deliveryClient)} personClient={ghostPersonClient()} appsEnabled />,
    );
    await settle();
    await clickRefresh(user);
    // A non-quiet refresh nulls the readiness result: the card pill shows Checking until it settles.
    await waitFor(() => expect(deliveryClient.getReadiness).toHaveBeenCalledTimes(2));
    expect(screen.getAllByText(strings.deliveryStatusChecking).length > 0).toBe(true);
    await act(async () => {
      second.resolve(STALE_READINESS);
    });
    await settle();

    // The delivery card's Refresh is not a watchdog edge, so the names load stays at its first call.
    expect(attentionCounts(deliveryClient)).toEqual([3, 2, 2]);
    expect(deliveryClient.getReadiness).toHaveBeenCalledTimes(2);
    expect(deliveryClient.getHeldMessages).toHaveBeenCalledTimes(2);
  });

  it('a Heartbeats tick reloads readiness only, never an attention source', async () => {
    const deliveryClient = buildFakeDeliveryClient();
    render(<App {...allSourcesProps(deliveryClient)} />);
    await settle();
    expect(screen.queryByText(strings.attentionChecking)).toBeNull();
    expect(deliveryClient.getReadiness).toHaveBeenCalledTimes(1);

    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    });
    await act(async () => {
      fireEvent.click(tab(strings.tabHeartbeats));
      await vi.advanceTimersByTimeAsync(0);
    });
    const baseline = attentionCounts(deliveryClient);
    const readinessBaseline = callCount(deliveryClient.getReadiness);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TICK_MS);
    });

    expect(callCount(deliveryClient.getReadiness)).toBe(readinessBaseline + 1);
    expect(attentionCounts(deliveryClient)).toEqual(baseline);
  });

  it.each([
    { destinationsEnabled: true, hint: strings.attentionUnprovisionedHintRefresh },
    { destinationsEnabled: false, hint: strings.attentionUnprovisionedHintReload },
  ])(
    'shows the recovery hint when listUsers rejects (destinations $destinationsEnabled)',
    async ({ destinationsEnabled, hint }) => {
      render(
        <App
          client={buildFakeClient({ listUsers: vi.fn().mockRejectedValue(new Error('down')) })}
          personClient={ghostPersonClient()}
          deliveryClient={buildFakeDeliveryClient()}
          appsEnabled
          destinationsEnabled={destinationsEnabled}
          deliveryLogEnabled
        />,
      );

      expect(await screen.findByText(hint)).toBeInTheDocument();
      const otherHint =
        hint === strings.attentionUnprovisionedHintRefresh
          ? strings.attentionUnprovisionedHintReload
          : strings.attentionUnprovisionedHintRefresh;
      expect(screen.queryByText(otherHint)).toBeNull();
    },
  );

  it('makes no getReadiness call at the Overview edge in an apps-only build', async () => {
    const user = userEvent.setup();
    const deliveryClient = buildFakeDeliveryClient();
    render(
      <App
        client={buildFakeClient()}
        personClient={ghostPersonClient()}
        deliveryClient={deliveryClient}
        appsEnabled
        pendingSendsEnabled
      />,
    );
    await settle();
    await user.click(tab(strings.tabApps));
    await user.click(tab(strings.tabOverview));
    await settle();

    expect(deliveryClient.getReadiness).not.toHaveBeenCalled();
  });

  it('keeps the Stalled row and the checker block on their last value while a Refresh is pending', async () => {
    const user = userEvent.setup();
    const second = deferred<typeof STALE_READINESS>();
    const deliveryClient = buildFakeDeliveryClient({
      getReadiness: vi
        .fn()
        .mockResolvedValueOnce(STALE_READINESS)
        .mockResolvedValueOnce(STALE_READINESS)
        .mockReturnValueOnce(second.promise),
    });
    render(
      <App
        client={buildFakeClient()}
        deliveryClient={deliveryClient}
        destinationsEnabled
        heartbeatsEnabled
      />,
    );
    const stalledLink = 'Open Heartbeats, heartbeat checker stalled';
    expect(await screen.findByRole('link', { name: stalledLink })).toBeInTheDocument();
    // Mount the checker block, then come back: the edge makes the second (quiet) readiness call.
    await user.click(tab(strings.tabHeartbeats));
    await user.click(tab(strings.tabOverview));
    await waitFor(() => expect(deliveryClient.getReadiness).toHaveBeenCalledTimes(2));
    await settle();

    await clickRefresh(user);
    await waitFor(() => expect(deliveryClient.getReadiness).toHaveBeenCalledTimes(3));
    expect(screen.getByRole('link', { name: stalledLink })).toBeInTheDocument();
    await user.click(tab(strings.tabHeartbeats));
    const panel = screen.getByRole('tabpanel', { name: strings.tabHeartbeats });
    expect(within(panel).getAllByText(strings.heartbeatCheckerStateStalled).length > 0).toBe(true);

    await act(async () => {
      second.resolve({ ...STALE_READINESS, heartbeatChecker: { lastTickAt: 'x', stale: false } });
    });
    await waitFor(() =>
      expect(screen.queryByRole('link', { name: stalledLink, hidden: true })).toBeNull(),
    );
  });

  it('keeps the previous counts while a reload is in flight and ignores a stale response', async () => {
    const user = userEvent.setup();
    const refresh = deferred<unknown>();
    const edge = deferred<unknown>();
    const listDeliveries = vi
      .fn()
      .mockResolvedValueOnce({ deliveries: [deadRow], parkedTtlDays: null })
      .mockReturnValueOnce(refresh.promise)
      .mockReturnValueOnce(edge.promise);
    render(
      <App
        client={buildFakeClient()}
        deliveryClient={buildFakeDeliveryClient({ listDeliveries })}
        destinationsEnabled
        deliveryLogEnabled
      />,
    );
    const deadLink = 'Open Activity, 1 dead delivery';
    expect(await screen.findByRole('link', { name: deadLink })).toBeInTheDocument();

    await clickRefresh(user);
    await waitFor(() => expect(listDeliveries).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('link', { name: deadLink })).toBeInTheDocument();
    expect(screen.queryByText(strings.attentionAllClear)).toBeNull();

    await user.click(tab(strings.tabPeople));
    await user.click(tab(strings.tabOverview));
    await waitFor(() => expect(listDeliveries).toHaveBeenCalledTimes(3));
    await act(async () => {
      edge.resolve({ deliveries: [], parkedTtlDays: null });
    });
    expect(await screen.findByText(strings.attentionAllClear)).toBeInTheDocument();
    await act(async () => {
      refresh.resolve({ deliveries: [deadRow], parkedTtlDays: null });
    });
    await settle();
    expect(screen.getByText(strings.attentionAllClear)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: deadLink })).toBeNull();
  });

  it('a first Overview visit after a #heartbeats landing makes one call per source and no extra readiness', async () => {
    window.history.replaceState(null, '', '/#heartbeats');
    const user = userEvent.setup();
    const deliveryClient = buildFakeDeliveryClient({
      getReadiness: vi.fn().mockResolvedValue(STALE_READINESS),
    });
    render(<App {...allSourcesProps(deliveryClient)} />);
    await screen.findByText(strings.heartbeatsEmpty);
    await settle();
    expect(deliveryClient.getReadiness).toHaveBeenCalledTimes(1);
    const before = attentionCounts(deliveryClient);

    await user.click(tab(strings.tabOverview));
    await settle();

    // The first Overview visit adds one call per attention source plus the card's names load.
    expect(attentionCounts(deliveryClient)).toEqual([before[0] + 2, before[1] + 1, before[2] + 1]);
    expect(deliveryClient.getReadiness).toHaveBeenCalledTimes(1);
    expect(
      screen.getByRole('link', { name: 'Open Heartbeats, heartbeat checker stalled' }),
    ).toBeInTheDocument();
  });

  it.each(['listUsers', 'listApps'] as const)(
    'card Refresh retries a failed %s once and the row recovers',
    async (failing) => {
      const user = userEvent.setup();
      const client = buildFakeClient({
        listUsers:
          failing === 'listUsers'
            ? vi.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValue([ghostUser])
            : vi.fn().mockResolvedValue([ghostUser]),
      });
      const personClient = buildFakePersonClient({
        listApps:
          failing === 'listApps'
            ? vi.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValue([])
            : vi.fn().mockResolvedValue([]),
      });
      render(
        <App
          client={client}
          personClient={personClient}
          deliveryClient={buildFakeDeliveryClient()}
          appsEnabled
          destinationsEnabled
        />,
      );
      expect(
        await screen.findByRole('link', { name: 'Open Apps, unprovisioned apps unavailable' }),
      ).toBeInTheDocument();

      await clickRefresh(user);

      expect(
        await screen.findByRole('link', { name: 'Open Apps, 1 unprovisioned app' }),
      ).toBeInTheDocument();
      await settle();
      expect(callCount(client.listUsers)).toBe(failing === 'listUsers' ? 2 : 1);
      expect(callCount(personClient.listApps)).toBe(failing === 'listApps' ? 2 : 1);
    },
  );

  it('makes no extra users or apps call on a healthy Refresh, nor at the edge while failed', async () => {
    const user = userEvent.setup();
    const client = buildFakeClient();
    const personClient = ghostPersonClient();
    render(
      <App
        client={client}
        personClient={personClient}
        deliveryClient={buildFakeDeliveryClient()}
        appsEnabled
        destinationsEnabled
      />,
    );
    await settle();
    await clickRefresh(user);
    await settle();
    expect(client.listUsers).toHaveBeenCalledTimes(1);
    expect(personClient.listApps).toHaveBeenCalledTimes(1);

    const failingClient = buildFakeClient({ listUsers: vi.fn().mockRejectedValue(new Error('x')) });
    const failingPerson = ghostPersonClient();
    cleanup();
    render(
      <App
        client={failingClient}
        personClient={failingPerson}
        deliveryClient={buildFakeDeliveryClient()}
        appsEnabled
        destinationsEnabled
      />,
    );
    await screen.findByRole('link', { name: 'Open Apps, unprovisioned apps unavailable' });
    await settle();
    await user.click(tab(strings.tabPeople));
    await user.click(tab(strings.tabOverview));
    await settle();
    expect(failingClient.listUsers).toHaveBeenCalledTimes(1);
    expect(failingPerson.listApps).toHaveBeenCalledTimes(1);
  });

  describe('Dead deliveries link', () => {
    function deadClient() {
      return buildFakeDeliveryClient({
        listDeliveries: vi.fn().mockImplementation(({ state }: { state: string }) =>
          Promise.resolve({
            deliveries: state === 'dead' ? [deadRow] : [],
            parkedTtlDays: null,
          }),
        ),
      });
    }
    const deadLink = 'Open Activity, 1 dead delivery';

    it('puts an already visited Activity back on the Dead filter and reloads it once', async () => {
      const user = userEvent.setup();
      const deliveryClient = deadClient();
      render(
        <App
          client={buildFakeClient()}
          deliveryClient={deliveryClient}
          destinationsEnabled
          deliveryLogEnabled
        />,
      );
      await user.click(tab(strings.tabActivity));
      await user.click(
        await screen.findByRole('button', { name: strings.deliveryLogFilterPending }),
      );
      await settle();
      await user.click(tab(strings.tabOverview));
      await settle();
      const baseline = deadCallCount(deliveryClient);

      await user.click(await screen.findByRole('link', { name: deadLink }));
      await settle();

      expect(tab(strings.tabActivity)).toHaveAttribute('aria-selected', 'true');
      expect(screen.getByRole('button', { name: strings.deliveryLogFilterDead })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      expect(deadCallCount(deliveryClient)).toBe(baseline + 1);
      expect(deliveryClient.listDeliveries).toHaveBeenLastCalledWith({ state: 'dead' });
    });

    it('loads Activity once, on the Dead filter, when it was never visited', async () => {
      const user = userEvent.setup();
      const deliveryClient = deadClient();
      render(
        <App
          client={buildFakeClient()}
          deliveryClient={deliveryClient}
          destinationsEnabled
          deliveryLogEnabled
        />,
      );
      const link = await screen.findByRole('link', { name: deadLink });
      await settle();
      const baseline = deadCallCount(deliveryClient);

      await user.click(link);
      await settle();

      expect(deadCallCount(deliveryClient)).toBe(baseline + 1);
      expect(screen.getByRole('button', { name: strings.deliveryLogFilterDead })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
    });
  });

  it('an Overview link selects Heartbeats without a history entry and focuses its tab', async () => {
    const user = userEvent.setup();
    render(
      <App
        client={buildFakeClient()}
        deliveryClient={buildFakeDeliveryClient({
          getReadiness: vi.fn().mockResolvedValue(STALE_READINESS),
        })}
        destinationsEnabled
        heartbeatsEnabled
      />,
    );
    const link = await screen.findByRole('link', {
      name: 'Open Heartbeats, heartbeat checker stalled',
    });
    const historyLength = window.history.length;

    await user.click(link);

    expect(window.location.hash).toBe('#heartbeats');
    expect(window.history.length).toBe(historyLength);
    expect(document.activeElement === tab(strings.tabHeartbeats)).toBe(true);
  });

  describe('usersLoadFailed ordering', () => {
    function unavailableLink() {
      return screen.queryByRole('link', { name: 'Open Apps, unprovisioned apps unavailable' });
    }
    function countLink() {
      return screen.queryByRole('link', { name: 'Open Apps, 1 unprovisioned app' });
    }

    function renderOverviewApp(client: ApiClient) {
      render(
        <App
          client={client}
          personClient={ghostPersonClient()}
          deliveryClient={buildFakeDeliveryClient()}
          appsEnabled
          destinationsEnabled
        />,
      );
    }

    // A successful removal makes one more refreshUsers call; the Apps tab holds the Remove button.
    async function removeApp(user: ReturnType<typeof userEvent.setup>) {
      await user.click(tab(strings.tabApps));
      await user.click(
        await screen.findByRole('button', { name: `${strings.removeAction} URLs4IRL` }),
      );
      await user.click(
        screen.getByRole('button', { name: `${strings.confirmRemoveAction} URLs4IRL` }),
      );
    }

    it('shows unavailable when the load fails', async () => {
      renderOverviewApp(buildFakeClient({ listUsers: vi.fn().mockRejectedValue(new Error('x')) }));
      await waitFor(() => expect(unavailableLink()).not.toBeNull());
    });

    it('stays unavailable after an action error replaces the banner', async () => {
      const user = userEvent.setup();
      renderOverviewApp(
        buildFakeClient({
          listUsers: vi.fn().mockRejectedValue(new Error('x')),
          deprovisionApp: vi
            .fn()
            .mockRejectedValue(new ApiError({ status: 400, message: 'said 400' })),
        }),
      );
      await settle();
      await removeApp(user);
      expect(
        await screen.findByText(strings.removeAppFailed({ appId: 'urls4irl', detail: 'said 400' })),
      ).toBeInTheDocument();
      await user.click(tab(strings.tabOverview));

      expect(unavailableLink()).not.toBeNull();
    });

    it('shows the count after the newest refreshUsers succeeds', async () => {
      const user = userEvent.setup();
      renderOverviewApp(
        buildFakeClient({
          listUsers: vi.fn().mockRejectedValueOnce(new Error('x')).mockResolvedValue([ghostUser]),
        }),
      );
      await waitFor(() => expect(unavailableLink()).not.toBeNull());
      await removeApp(user);
      await user.click(tab(strings.tabOverview));

      await waitFor(() => expect(countLink()).not.toBeNull());
      expect(unavailableLink()).toBeNull();
    });

    async function renderTwoPending() {
      const user = userEvent.setup();
      const first = deferred<unknown[]>();
      const second = deferred<unknown[]>();
      const listUsers = vi
        .fn()
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise);
      renderOverviewApp(buildFakeClient({ listUsers }));
      await removeApp(user);
      await waitFor(() => expect(listUsers).toHaveBeenCalledTimes(2));
      await user.click(tab(strings.tabOverview));
      return { first, second };
    }

    it('keeps the count when a stale older failure settles after a newer success', async () => {
      const { first, second } = await renderTwoPending();
      await act(async () => {
        second.resolve([ghostUser]);
      });
      await act(async () => {
        first.reject(new Error('stale'));
      });
      await settle();

      expect(countLink()).not.toBeNull();
      expect(unavailableLink()).toBeNull();
    });

    it('stays unavailable when a stale older success settles after a newer failure', async () => {
      const { first, second } = await renderTwoPending();
      await act(async () => {
        second.reject(new Error('newer'));
      });
      await act(async () => {
        first.resolve([ghostUser]);
      });
      await settle();

      expect(unavailableLink()).not.toBeNull();
      expect(countLink()).toBeNull();
    });
  });
});

describe('App Access hosts coupling', () => {
  const HOST = 'chores.4irl.app';

  function probeCheck({ allowlisted }: { allowlisted: boolean }) {
    return {
      id: 7,
      appId: 'urls4irl',
      name: 'web_health',
      label: null,
      periodSeconds: 60,
      graceSeconds: 60,
      paused: false,
      state: 'up' as const,
      lastPingAt: null,
      lastPingKind: null,
      downSince: null,
      deadlineAt: null,
      destinations: [],
      ownerKind: 'operator' as const,
      ownerAppId: null,
      downReason: null,
      probe: {
        url: `https://${HOST}/health`,
        expectedStatuses: [200],
        bodyMatch: null,
        timeoutSeconds: 10,
        intervalSeconds: 60,
        consecutiveFailures: 0,
        failureThreshold: 3,
        hasAccessToken: false,
        external: true,
        lastResult: null,
      },
      accessHostAllowlisted: allowlisted,
      createdAt: '2026-10-17T10:00:00Z',
      updatedAt: '2026-10-18T08:01:00Z',
    };
  }

  interface Server {
    allowlisted: boolean;
    hosts: { host: string; externalCheckCount: number }[];
  }

  function renderHeartbeatsTab({
    server,
    overrides = {},
  }: {
    server: Server;
    overrides?: Partial<DeliveryApiClient>;
  }) {
    window.history.replaceState(null, '', '/#heartbeats');
    const deliveryClient = buildFakeDeliveryClient({
      listHeartbeats: vi
        .fn()
        .mockImplementation(() =>
          Promise.resolve([probeCheck({ allowlisted: server.allowlisted })]),
        ),
      listAccessHosts: vi.fn().mockImplementation(() => Promise.resolve([...server.hosts])),
      ...overrides,
    });
    render(
      <App
        client={buildFakeClient()}
        deliveryClient={deliveryClient}
        destinationsEnabled
        heartbeatsEnabled
      />,
    );
    return deliveryClient;
  }

  async function settledCounts(deliveryClient: DeliveryApiClient) {
    await screen.findByText(strings.accessHostsHeading);
    await waitFor(() => expect(deliveryClient.listAccessHosts).toHaveBeenCalled());
    await settle();
    return {
      heartbeats: vi.mocked(deliveryClient.listHeartbeats).mock.calls.length,
      hosts: vi.mocked(deliveryClient.listAccessHosts).mock.calls.length,
    };
  }

  function heartbeatCalls(deliveryClient: DeliveryApiClient): number {
    return vi.mocked(deliveryClient.listHeartbeats).mock.calls.length;
  }

  function hostCalls(deliveryClient: DeliveryApiClient): number {
    return vi.mocked(deliveryClient.listAccessHosts).mock.calls.length;
  }

  function noteCount(): number {
    return screen.queryAllByText(strings.probeOutsideOnlyNote).length;
  }

  async function confirmRemoveOf({
    user,
    host,
  }: {
    user: ReturnType<typeof userEvent.setup>;
    host: string;
  }) {
    await user.click(screen.getByRole('button', { name: `Remove ${host}` }));
    const dialog = await screen.findByRole('dialog');
    await user.click(
      within(dialog).getByRole('button', { name: strings.accessHostsRemoveConfirm }),
    );
  }

  it('register then remove flips the row note in both directions, one extra call each, no cascade', async () => {
    const user = userEvent.setup();
    const server: Server = { allowlisted: false, hosts: [] };
    const deliveryClient = renderHeartbeatsTab({
      server,
      overrides: {
        registerAccessHost: vi.fn().mockImplementation(() => {
          server.allowlisted = true;
          server.hosts = [{ host: HOST, externalCheckCount: 1 }];
          return Promise.resolve({ host: HOST, externalCheckCount: 1 });
        }),
        removeAccessHost: vi.fn().mockImplementation(() => {
          server.allowlisted = false;
          server.hosts = [];
          return Promise.resolve({ removed: true, affectedExternalChecks: 1 });
        }),
      },
    });
    const before = await settledCounts(deliveryClient);
    expect(noteCount()).toBe(0);

    await user.type(screen.getByLabelText(strings.accessHostsFieldLabel), HOST);
    await user.click(screen.getByRole('button', { name: strings.accessHostsRegisterSubmit }));
    await waitFor(() => expect(noteCount()).toBe(1));
    await settle();
    // Exactly one extra of each: the register reloads the hosts, onChanged reloads the checks,
    // and neither reload calls back.
    expect(heartbeatCalls(deliveryClient)).toBe(before.heartbeats + 1);
    expect(hostCalls(deliveryClient)).toBe(before.hosts + 1);

    const afterRegister = {
      heartbeats: heartbeatCalls(deliveryClient),
      hosts: hostCalls(deliveryClient),
    };
    await confirmRemoveOf({ user, host: HOST });
    await waitFor(() => expect(noteCount()).toBe(0));
    await settle();
    expect(heartbeatCalls(deliveryClient)).toBe(afterRegister.heartbeats + 1);
    expect(hostCalls(deliveryClient)).toBe(afterRegister.hosts + 1);
  });

  it('a 500 remove after the delete completed causes exactly one extra checks reload and drops the note', async () => {
    const user = userEvent.setup();
    const server: Server = { allowlisted: true, hosts: [{ host: HOST, externalCheckCount: 1 }] };
    const deliveryClient = renderHeartbeatsTab({
      server,
      overrides: {
        removeAccessHost: vi.fn().mockImplementation(() => {
          server.allowlisted = false;
          server.hosts = [];
          return Promise.reject(new ApiError({ status: 500, message: 'internal error' }));
        }),
      },
    });
    const before = await settledCounts(deliveryClient);
    await waitFor(() => expect(noteCount()).toBe(1));

    await confirmRemoveOf({ user, host: HOST });
    await waitFor(() => expect(noteCount()).toBe(0));
    await settle();
    expect(heartbeatCalls(deliveryClient)).toBe(before.heartbeats + 1);
  });

  it('a plain 404 remove failure causes no checks reload', async () => {
    const user = userEvent.setup();
    const server: Server = { allowlisted: true, hosts: [{ host: HOST, externalCheckCount: 1 }] };
    const deliveryClient = renderHeartbeatsTab({
      server,
      overrides: {
        removeAccessHost: vi
          .fn()
          .mockRejectedValue(new ApiError({ status: 404, message: 'access host not found' })),
      },
    });
    const before = await settledCounts(deliveryClient);

    await confirmRemoveOf({ user, host: HOST });
    await screen.findByText(`Couldn't remove ${HOST}: access host not found`);
    await settle();
    expect(heartbeatCalls(deliveryClient)).toBe(before.heartbeats);
    expect(noteCount()).toBe(1);
  });

  it('the row hints follow the heartbeat field when the hosts list fails to load', async () => {
    const server: Server = { allowlisted: true, hosts: [] };
    renderHeartbeatsTab({
      server,
      overrides: { listAccessHosts: vi.fn().mockRejectedValue(new Error('boom')) },
    });
    await screen.findByText(/Couldn't load Access hosts/);
    await waitFor(() => expect(noteCount()).toBe(1));
  });

  it('the row hints follow the heartbeat field when the hosts list disagrees', async () => {
    const server: Server = {
      allowlisted: false,
      hosts: [{ host: HOST, externalCheckCount: 1 }],
    };
    renderHeartbeatsTab({ server });
    await screen.findByText(HOST, { selector: '.access-hosts__host' });
    await settle();
    expect(noteCount()).toBe(0);
  });

  it('a heartbeat change reloads the host counts exactly once', async () => {
    const user = userEvent.setup();
    const server: Server = { allowlisted: false, hosts: [] };
    const deliveryClient = renderHeartbeatsTab({
      server,
      overrides: { deleteHeartbeat: vi.fn().mockResolvedValue(undefined) },
    });
    const before = await settledCounts(deliveryClient);
    await user.click(await screen.findByRole('button', { name: /^Delete / }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: /^Confirm delete/ }));
    await waitFor(() => expect(hostCalls(deliveryClient)).toBe(before.hosts + 1));
    await settle();
    expect(hostCalls(deliveryClient)).toBe(before.hosts + 1);
  });
});

describe('App Access toggle in the Add check form', () => {
  const HOST = 'chores.4irl.app';
  const urls4irlApp = {
    appId: 'urls4irl',
    displayName: 'URLs4IRL',
    description: null,
    createdAt: '2026-07-25T10:00:00Z',
  };
  const created = {
    id: 9,
    appId: 'urls4irl',
    name: 'site',
    label: null,
    periodSeconds: 60,
    graceSeconds: 60,
    paused: false,
    state: 'up' as const,
    lastPingAt: null,
    lastPingKind: null,
    downSince: null,
    deadlineAt: null,
    destinations: [],
    ownerKind: 'operator' as const,
    ownerAppId: null,
    downReason: null,
    probe: {
      url: `https://${HOST}/health`,
      expectedStatuses: [200],
      bodyMatch: null,
      timeoutSeconds: 5,
      intervalSeconds: 300,
      consecutiveFailures: 0,
      failureThreshold: 3,
      hasAccessToken: false,
      external: true,
      lastResult: null,
    },
    accessHostAllowlisted: true,
    createdAt: '2026-10-17T10:00:00Z',
    updatedAt: '2026-10-18T08:01:00Z',
  };

  beforeEach(() => {
    window.history.replaceState(null, '', '/');
  });

  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });

  function counts(deliveryClient: DeliveryApiClient) {
    return {
      heartbeats: vi.mocked(deliveryClient.listHeartbeats).mock.calls.length,
      hosts: vi.mocked(deliveryClient.listAccessHosts).mock.calls.length,
    };
  }

  async function fillTickedForm(overrides: Partial<DeliveryApiClient>) {
    const deliveryClient = buildFakeDeliveryClient(overrides);
    const user = userEvent.setup();
    render(
      <App
        client={buildFakeClient()}
        personClient={buildFakePersonClient({ listApps: vi.fn().mockResolvedValue([urls4irlApp]) })}
        deliveryClient={deliveryClient}
        appsEnabled
        destinationsEnabled
        heartbeatsEnabled
      />,
    );
    await user.click(screen.getByRole('tab', { name: strings.tabHeartbeats }));
    await screen.findByText(strings.heartbeatsEmpty);
    await screen.findByText(strings.accessHostsHeading);
    await settle();
    const before = counts(deliveryClient);
    await user.click(screen.getByRole('button', { name: strings.addHeartbeatAction }));
    const form = screen.getByRole('form', { name: strings.addHeartbeatHeading });
    await user.click(within(form).getByRole('radio', { name: strings.heartbeatKindProbe }));
    await waitFor(() =>
      expect(within(form).getByLabelText(strings.heartbeatAppIdLabel)).toContainElement(
        within(form).getByRole('option', { name: 'URLs4IRL (urls4irl)' }),
      ),
    );
    await user.selectOptions(within(form).getByLabelText(strings.heartbeatAppIdLabel), 'urls4irl');
    await user.type(within(form).getByLabelText(strings.heartbeatNameLabel), 'site');
    await user.type(within(form).getByLabelText(strings.heartbeatProbeUrlLabel), `${HOST}/health`);
    await user.click(within(form).getByRole('checkbox', { name: strings.heartbeatAccessToggle }));
    const submitButton = within(form)
      .getAllByRole('button', { name: strings.addHeartbeatAction })
      .find((element) => element.getAttribute('type') === 'submit');
    if (submitButton === undefined) {
      throw new Error('submit button not found');
    }
    return { deliveryClient, user, form, before, submitButton };
  }

  it('a ticked save registers once and reloads each list exactly once', async () => {
    const { deliveryClient, user, before, submitButton } = await fillTickedForm({
      createHeartbeat: vi.fn().mockResolvedValue(created),
    });
    await user.click(submitButton);
    await waitFor(() => expect(counts(deliveryClient).hosts).toBe(before.hosts + 1));
    await settle();
    expect(deliveryClient.registerAccessHost).toHaveBeenCalledWith({ host: HOST });
    expect(deliveryClient.createHeartbeat).toHaveBeenCalledTimes(1);
    expect(counts(deliveryClient).hosts).toBe(before.hosts + 1);
    expect(counts(deliveryClient).heartbeats).toBe(before.heartbeats + 1);
  });

  it('a register that succeeds then a create that fails shows the note and reloads only the hosts', async () => {
    const { deliveryClient, user, form, before, submitButton } = await fillTickedForm({
      createHeartbeat: vi
        .fn()
        .mockRejectedValue(new ApiError({ status: 422, message: 'create refused' })),
    });
    await user.click(submitButton);
    await within(form).findByText(/create refused/);
    expect(within(form).getByRole('alert')).toHaveTextContent(
      strings.heartbeatAccessRegisteredNote,
    );
    await settle();
    expect(counts(deliveryClient).hosts).toBe(before.hosts + 1);
    expect(counts(deliveryClient).heartbeats).toBe(before.heartbeats);
  });

  it('a register that rejects with a 503 shows the error without the note and reloads only the hosts', async () => {
    const { deliveryClient, user, form, before, submitButton } = await fillTickedForm({
      registerAccessHost: vi
        .fn()
        .mockRejectedValue(new ApiError({ status: 503, message: 'register unavailable' })),
    });
    await user.click(submitButton);
    await within(form).findByText(/register unavailable/);
    expect(within(form).getByRole('alert')).not.toHaveTextContent(
      strings.heartbeatAccessRegisteredNote,
    );
    await settle();
    expect(deliveryClient.createHeartbeat).not.toHaveBeenCalled();
    expect(counts(deliveryClient).hosts).toBe(before.hosts + 1);
    expect(counts(deliveryClient).heartbeats).toBe(before.heartbeats);
  });

  it('a register that rejects with a 400 reloads neither list', async () => {
    const { deliveryClient, user, form, before, submitButton } = await fillTickedForm({
      registerAccessHost: vi
        .fn()
        .mockRejectedValue(new ApiError({ status: 400, message: 'bad host' })),
    });
    await user.click(submitButton);
    await within(form).findByText(/bad host/);
    await settle();
    expect(deliveryClient.createHeartbeat).not.toHaveBeenCalled();
    expect(counts(deliveryClient)).toEqual(before);
  });
});

describe('App heartbeat App ID select', () => {
  const urls4irlApp = {
    appId: 'urls4irl',
    displayName: 'URLs4IRL',
    description: null,
    createdAt: '2026-07-25T10:00:00Z',
  };

  function bindingOf(appId: string) {
    return {
      appId,
      githubRepository: `4IRL/${appId}`,
      githubRepositoryId: 812345601,
      githubOwnerId: 55,
      workflowPath: '.github/workflows/prod-deploy.yml',
      gitRef: 'refs/heads/main',
      environment: 'production',
      approvedAt: '2026-10-21T18:10:00Z',
      registrar: null,
      acknowledgedAt: '2026-10-21T18:10:00Z',
      keys: [],
    };
  }

  beforeEach(() => {
    window.history.replaceState(null, '', '/');
  });

  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });

  async function openAddCheck({
    deliveryClient,
    personClient = buildFakePersonClient(),
    appIdentitiesEnabled = false,
  }: {
    deliveryClient: DeliveryApiClient;
    personClient?: PersonApiClient;
    appIdentitiesEnabled?: boolean;
  }) {
    const user = userEvent.setup();
    render(
      <App
        client={buildFakeClient()}
        personClient={personClient}
        deliveryClient={deliveryClient}
        appsEnabled
        destinationsEnabled
        heartbeatsEnabled
        appIdentitiesEnabled={appIdentitiesEnabled}
      />,
    );
    await user.click(screen.getByRole('tab', { name: strings.tabHeartbeats }));
    await screen.findByText(strings.heartbeatsEmpty);
    await user.click(screen.getByRole('button', { name: strings.addHeartbeatAction }));
    return user;
  }

  function appSelect(): HTMLSelectElement {
    const form = screen.getByRole('form', { name: strings.addHeartbeatHeading });
    return within(form).getByLabelText(strings.heartbeatAppIdLabel) as HTMLSelectElement;
  }

  function optionLabels(): string[] {
    return within(appSelect())
      .getAllByRole('option')
      .map((option) => option.textContent ?? '');
  }

  it('offers the de-duplicated, sorted union of registry apps and approved bindings', async () => {
    const deliveryClient = buildFakeDeliveryClient({
      listIdentityBindings: vi.fn().mockResolvedValue([bindingOf('urls4irl'), bindingOf('app_1')]),
    });
    await openAddCheck({
      deliveryClient,
      personClient: buildFakePersonClient({ listApps: vi.fn().mockResolvedValue([urls4irlApp]) }),
    });

    await waitFor(() =>
      expect(optionLabels()).toEqual([
        strings.heartbeatAppIdPlaceholder,
        'app_1',
        'URLs4IRL (urls4irl)',
      ]),
    );
  });

  it('fetches the bindings once, even with the identities panel off', async () => {
    const deliveryClient = buildFakeDeliveryClient({
      listIdentityBindings: vi.fn().mockResolvedValue([bindingOf('app_1')]),
    });
    await openAddCheck({ deliveryClient, appIdentitiesEnabled: false });

    await waitFor(() => expect(optionLabels()).toContain('app_1'));
    expect(deliveryClient.listIdentityBindings).toHaveBeenCalledTimes(1);
  });

  it('fetches the bindings once when the identities panel is on too', async () => {
    const deliveryClient = buildFakeDeliveryClient();
    const user = await openAddCheck({ deliveryClient, appIdentitiesEnabled: true });
    await user.click(screen.getByRole('tab', { name: strings.tabApps }));
    await screen.findByText(strings.identitiesRequestsEmpty);

    expect(deliveryClient.listIdentityBindings).toHaveBeenCalledTimes(1);
  });

  it('shows the registry apps with the incomplete note when the bindings load fails, and the identities banner with Retry', async () => {
    const listIdentityBindings = vi
      .fn()
      .mockRejectedValueOnce(new ApiError({ status: 503, message: 'bindings down' }))
      .mockResolvedValue([bindingOf('app_1')]);
    const deliveryClient = buildFakeDeliveryClient({ listIdentityBindings });
    const user = await openAddCheck({
      deliveryClient,
      personClient: buildFakePersonClient({ listApps: vi.fn().mockResolvedValue([urls4irlApp]) }),
      appIdentitiesEnabled: true,
    });

    await waitFor(() =>
      expect(optionLabels()).toEqual([strings.heartbeatAppIdPlaceholder, 'URLs4IRL (urls4irl)']),
    );
    expect(screen.getByText(strings.heartbeatAppIdIncomplete)).toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: strings.tabApps }));
    expect(await screen.findByText(/bindings down/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: strings.identitiesRetry }));
    await waitFor(() => expect(screen.queryByText(/bindings down/)).toBeNull());
    expect(await screen.findByText(strings.identitiesRequestsEmpty)).toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: strings.tabHeartbeats }));
    await waitFor(() => expect(optionLabels()).toContain('app_1'));
    expect(screen.queryByText(strings.heartbeatAppIdIncomplete)).toBeNull();
  });

  it('adds an app registered on the Apps tab to the select without a reload', async () => {
    const listApps = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValue([{ ...urls4irlApp, appId: 'tasktracker', displayName: 'Task Tracker' }]);
    const deliveryClient = buildFakeDeliveryClient();
    const user = userEvent.setup();
    render(
      <App
        client={buildFakeClient()}
        personClient={buildFakePersonClient({ listApps })}
        deliveryClient={deliveryClient}
        appsEnabled
        destinationsEnabled
        heartbeatsEnabled
        appIdentitiesEnabled
      />,
    );
    await user.click(screen.getByRole('tab', { name: strings.tabApps }));
    const form = within(sectionByHeading(strings.addAppHeading));
    await user.type(form.getByLabelText(strings.appIdLabel), 'tasktracker');
    await user.type(form.getByLabelText(strings.appDisplayNameLabel), 'Task Tracker');
    await user.click(form.getByRole('button', { name: strings.addAppAction }));
    await waitFor(() => expect(listApps).toHaveBeenCalledTimes(2));

    await user.click(screen.getByRole('tab', { name: strings.tabHeartbeats }));
    await screen.findByText(strings.heartbeatsEmpty);
    await user.click(screen.getByRole('button', { name: strings.addHeartbeatAction }));

    expect(optionLabels()).toContain('Task Tracker (tasktracker)');
  });

  it('refreshes the select when an identity request is approved on the Apps tab', async () => {
    const deliveryClient = buildFakeDeliveryClient({
      listIdentityRequests: vi.fn().mockResolvedValue([
        {
          id: 1,
          kind: 'app' as const,
          appId: 'app_1',
          githubRepository: '4IRL/app_1',
          githubRepositoryId: 812345601,
          workflowPath: '.github/workflows/prod-deploy.yml',
          gitRef: 'refs/heads/main',
          environment: 'production',
          githubRunId: '14022',
          status: 'pending' as const,
          createdAt: '2026-10-21T18:04:00Z',
          updatedAt: '2026-10-21T18:04:00Z',
        },
      ]),
      approveIdentityRequest: vi.fn().mockResolvedValue(bindingOf('app_1')),
      listIdentityBindings: vi
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValue([bindingOf('app_1')]),
    });
    const user = await openAddCheck({ deliveryClient, appIdentitiesEnabled: true });
    expect(optionLabels()).not.toContain('app_1');

    await user.click(screen.getByRole('tab', { name: strings.tabApps }));
    await user.click(
      await screen.findByRole('button', { name: 'Approve identity request for app_1' }),
    );
    await waitFor(() => expect(deliveryClient.approveIdentityRequest).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole('tab', { name: strings.tabHeartbeats }));

    await waitFor(() => expect(optionLabels()).toContain('app_1'));
  });
});

describe('App Reminders tab', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/');
  });

  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });

  it('has no Reminders tab when remindersEnabled is off, and rewrites #reminders to the first tab', () => {
    window.history.replaceState(null, '', '/#reminders');
    render(
      <App
        client={buildFakeClient()}
        deliveryClient={buildFakeDeliveryClient()}
        destinationsEnabled
      />,
    );

    expect(screen.queryByRole('tab', { name: strings.tabReminders })).toBeNull();
    expect(screen.getByRole('tab', { name: strings.tabOverview })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(window.location.hash).toBe('#overview');
  });

  it('renders the Reminders tab between Heartbeats and Activity when the flag is on', async () => {
    const user = userEvent.setup();
    render(
      <App
        client={buildFakeClient()}
        deliveryClient={buildFakeDeliveryClient()}
        destinationsEnabled
        heartbeatsEnabled
        remindersEnabled
      />,
    );

    const names = screen.getAllByRole('tab').map((element) => element.textContent);
    expect(names.indexOf(strings.tabReminders)).toBe(names.indexOf(strings.tabHeartbeats) + 1);
    expect(names.indexOf(strings.tabActivity)).toBe(names.indexOf(strings.tabReminders) + 1);
    await user.click(screen.getByRole('tab', { name: strings.tabReminders }));
    expect(await screen.findByRole('heading', { name: strings.remindersHeading })).toBeTruthy();
  });

  it('a reminders-only build renders the tab bar and fills the App ID select from the bindings', async () => {
    window.history.replaceState(null, '', '/#reminders');
    const deliveryClient = buildFakeDeliveryClient({
      listIdentityBindings: vi.fn().mockResolvedValue([
        {
          appId: 'chores4irl',
          githubRepository: '4IRL/chores4irl',
          githubRepositoryId: 812345601,
          githubOwnerId: 55,
          workflowPath: '.github/workflows/prod-deploy.yml',
          gitRef: 'refs/heads/main',
          environment: 'production',
          approvedAt: '2026-10-21T18:10:00Z',
          registrar: null,
          acknowledgedAt: '2026-10-21T18:10:00Z',
        },
      ]),
    });
    render(<App client={buildFakeClient()} deliveryClient={deliveryClient} remindersEnabled />);

    expect(screen.getByRole('tab', { name: strings.tabReminders })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(await screen.findByRole('option', { name: 'chores4irl' })).toBeTruthy();
  });
});
