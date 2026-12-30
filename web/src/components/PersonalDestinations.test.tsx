import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../api/client';
import type { DeliveryApiClient, PersonalDestinationSummary } from '../api/deliveryClient';
import { strings } from '../strings';
import { accessibleNameOf, labelInNameViolations } from '../test-labels';
import { setCompactViewport } from '../test-viewport';
import { AppNamesContext } from './AppLabel';
import { PersonalDestinations } from './PersonalDestinations';

afterEach(() => {
  cleanup();
});

function buildRow(
  overrides: Partial<PersonalDestinationSummary> & { id: number },
): PersonalDestinationSummary {
  return {
    personHash: '76gzqgp4byjl6dje',
    label: `Endpoint ${overrides.id}`,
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
    ...overrides,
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

function listOf(rows: PersonalDestinationSummary[], total = rows.length) {
  return { personalDestinations: rows, total };
}

const HASH = '76gzqgp4byjl6dje';
const ROW_1 = buildRow({ id: 1, label: 'Alpha' });
const ROW_2 = buildRow({ id: 2, label: 'Beta' });
const ROW_3 = buildRow({ id: 3, label: 'Gamma' });

function name(row: PersonalDestinationSummary): string {
  return strings.personalRowName({
    label: row.label,
    id: row.id,
    hash: row.personHash,
  });
}

function summary(): HTMLElement {
  return screen.getAllByRole('status')[0];
}

function resultLine(): HTMLElement {
  return screen.getAllByRole('status')[1];
}

function rowOf(id: number): HTMLElement {
  const row = document.querySelector<HTMLElement>(`tr[data-personal-id="${id}"]`);
  if (row === null) {
    throw new Error(`row ${id} not found`);
  }
  return row;
}

/** The compact row's expand button (the kebab is a separate control). */
function expandOf(id: number): HTMLElement {
  const toggle = rowOf(id).querySelector<HTMLElement>('button[aria-controls^="personal-details-"]');
  if (toggle === null) {
    throw new Error(`expand control for row ${id} not found`);
  }
  return toggle;
}

describe('PersonalDestinations, roomy layout', () => {
  it('shows a loading line, then the rows with hash, label, id, target and badges', async () => {
    const client = buildClient({
      listPersonalDestinations: vi.fn().mockResolvedValue(
        listOf([
          ROW_1,
          buildRow({
            id: 2,
            label: 'Beta',
            type: 'webhook',
            secrets: { url: 'https://hooks.example.net/****' },
            registrarRemoved: true,
            registeredByAppId: 'gone-app',
            optedInAppIds: [],
          }),
        ]),
      ),
    });
    render(<PersonalDestinations client={client} />);
    expect(screen.getByText(strings.personalLoading)).toBeInTheDocument();

    await screen.findByText('Alpha');
    expect(within(rowOf(1)).getByText(HASH)).toBeInTheDocument();
    expect(within(rowOf(1)).getByText('#1')).toBeInTheDocument();
    expect(within(rowOf(1)).getByText('https://discord.com/****')).toBeInTheDocument();
    expect(
      within(rowOf(1)).getByText(strings.personalRegisteredByPrefix.trim()),
    ).toBeInTheDocument();
    expect(within(rowOf(2)).getByText('https://hooks.example.net/****')).toBeInTheDocument();
    expect(within(rowOf(2)).getByText(strings.personalAppRemoved)).toBeInTheDocument();
    expect(within(rowOf(2)).getByText('gone-app')).toBeInTheDocument();
    expect(within(rowOf(2)).getByText(strings.personalNoApps)).toBeInTheDocument();
    expect(summary()).toHaveTextContent('2 personal destinations, 0 disabled');
    // The person is identified by hash only: the hash is shown verbatim on
    // every row and nothing on the page looks like an email address.
    expect(screen.getAllByText(HASH)).toHaveLength(2);
    expect(document.body.textContent).not.toMatch(/\S+@\S+/);
  });

  it('shows the empty card and a zero summary when there are none', async () => {
    render(<PersonalDestinations client={buildClient()} />);
    expect(await screen.findByText(strings.personalEmpty)).toBeInTheDocument();
    expect(summary()).toHaveTextContent(strings.personalSummaryEmpty);
  });

  it('shows the load error with Retry, and Retry reloads', async () => {
    const user = userEvent.setup();
    const listPersonalDestinations = vi
      .fn()
      .mockRejectedValueOnce(new ApiError({ status: 500, message: 'boom' }))
      .mockResolvedValue(listOf([ROW_1]));
    render(<PersonalDestinations client={buildClient({ listPersonalDestinations })} />);

    expect(await screen.findByRole('alert')).toHaveTextContent(
      strings.personalLoadFailed({ message: 'boom' }),
    );
    await user.click(screen.getByRole('button', { name: strings.personalRetry }));
    expect(await screen.findByText('Alpha')).toBeInTheDocument();
    expect(listPersonalDestinations).toHaveBeenCalledTimes(2);
  });

  it('reads the truncation in the summary and hint only when total exceeds the rows shown', async () => {
    const rows = [
      ROW_1,
      buildRow({ id: 2, label: 'Beta', enabled: false, disabledBy: 'operator' }),
    ];
    render(
      <PersonalDestinations
        client={buildClient({
          listPersonalDestinations: vi.fn().mockResolvedValue(listOf(rows, 5)),
        })}
      />,
    );
    await screen.findByText('Alpha');
    expect(summary()).toHaveTextContent('5 personal destinations, 1 disabled among the newest 2');
    expect(screen.getByText(strings.personalTruncatedHint({ shown: 2, total: 5 }))).toBeVisible();
  });

  it('explains each disabled reason', async () => {
    render(
      <PersonalDestinations
        client={buildClient({
          listPersonalDestinations: vi
            .fn()
            .mockResolvedValue(
              listOf([
                buildRow({ id: 1, enabled: false, disabledBy: 'operator', disabledReason: 'spam' }),
                buildRow({ id: 2, enabled: false, disabledBy: 'operator' }),
                buildRow({ id: 3, enabled: false, disabledBy: 'system' }),
                buildRow({ id: 4, enabled: false, disabledBy: 'app' }),
                buildRow({ id: 5, enabled: false, disabledBy: null }),
              ]),
            ),
        })}
      />,
    );
    await screen.findByText('spam');
    expect(screen.getByText(strings.destinationDisabledNoReason)).toBeInTheDocument();
    expect(screen.getByText(strings.personalDisabledBySystem)).toBeInTheDocument();
    expect(screen.getByText(strings.personalDisabledByApp)).toBeInTheDocument();
    expect(screen.getByText(strings.personalDisabledUnknown)).toBeInTheDocument();
  });

  it('disables through a dialog and announces the result, landing focus on Enable', async () => {
    const user = userEvent.setup();
    const setPersonalDestinationEnabled = vi.fn().mockResolvedValue(undefined);
    const listPersonalDestinations = vi
      .fn()
      .mockResolvedValueOnce(listOf([ROW_1]))
      .mockResolvedValue(
        listOf([buildRow({ id: 1, label: 'Alpha', enabled: false, disabledBy: 'operator' })]),
      );
    render(
      <PersonalDestinations
        client={buildClient({ listPersonalDestinations, setPersonalDestinationEnabled })}
      />,
    );
    await screen.findByText('Alpha');

    await user.click(
      screen.getByRole('button', { name: strings.disablePersonal({ row: name(ROW_1) }) }),
    );
    expect(
      screen.getByRole('dialog', { name: strings.disablePersonalDialogTitle }),
    ).toHaveTextContent(strings.disablePersonalNotice);
    expect(setPersonalDestinationEnabled).not.toHaveBeenCalled();
    await user.click(
      screen.getByRole('button', { name: strings.confirmDisablePersonal({ row: name(ROW_1) }) }),
    );

    await waitFor(() =>
      expect(setPersonalDestinationEnabled).toHaveBeenCalledWith({ id: 1, enabled: false }),
    );
    await waitFor(() =>
      expect(resultLine()).toHaveTextContent(
        strings.personalDisabledResult({ label: 'Alpha', id: 1 }),
      ),
    );
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: strings.enablePersonal({ row: name(ROW_1) }) }),
      ).toHaveFocus(),
    );
  });

  it('enables with no confirm dialog', async () => {
    const user = userEvent.setup();
    const disabledRow = buildRow({ id: 1, label: 'Alpha', enabled: false, disabledBy: 'operator' });
    const setPersonalDestinationEnabled = vi.fn().mockResolvedValue(undefined);
    const listPersonalDestinations = vi
      .fn()
      .mockResolvedValueOnce(listOf([disabledRow]))
      .mockResolvedValue(listOf([ROW_1]));
    render(
      <PersonalDestinations
        client={buildClient({ listPersonalDestinations, setPersonalDestinationEnabled })}
      />,
    );
    await screen.findByText('Alpha');
    await user.click(
      screen.getByRole('button', { name: strings.enablePersonal({ row: name(ROW_1) }) }),
    );

    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() =>
      expect(setPersonalDestinationEnabled).toHaveBeenCalledWith({ id: 1, enabled: true }),
    );
    await waitFor(() =>
      expect(resultLine()).toHaveTextContent(
        strings.personalEnabledResult({ label: 'Alpha', id: 1 }),
      ),
    );
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: strings.disablePersonal({ row: name(ROW_1) }) }),
      ).toHaveFocus(),
    );
  });

  it('deletes after a notice naming the opted-in apps, and focus moves to the next row', async () => {
    const user = userEvent.setup();
    const deletePersonalDestination = vi.fn().mockResolvedValue(undefined);
    const listPersonalDestinations = vi
      .fn()
      .mockResolvedValueOnce(listOf([ROW_1, ROW_2]))
      .mockResolvedValue(listOf([ROW_2]));
    render(
      <PersonalDestinations
        client={buildClient({ listPersonalDestinations, deletePersonalDestination })}
      />,
    );
    await screen.findByText('Alpha');

    await user.click(
      screen.getByRole('button', { name: strings.deletePersonal({ row: name(ROW_1) }) }),
    );
    expect(
      screen.getByRole('dialog', { name: strings.deletePersonalDialogTitle }),
    ).toHaveTextContent(strings.deletePersonalNotice({ apps: ['urls4irl'] }));
    await user.click(
      screen.getByRole('button', { name: strings.confirmDeletePersonal({ row: name(ROW_1) }) }),
    );

    await waitFor(() => expect(deletePersonalDestination).toHaveBeenCalledWith({ id: 1 }));
    await waitFor(() =>
      expect(resultLine()).toHaveTextContent(
        strings.personalDeletedResult({ label: 'Alpha', id: 1 }),
      ),
    );
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: strings.disablePersonal({ row: name(ROW_2) }) }),
      ).toHaveFocus(),
    );
  });

  it('uses the no-apps notice when nothing is opted in, and focus falls to the heading for the last row', async () => {
    const user = userEvent.setup();
    const lonely = buildRow({ id: 1, label: 'Alpha', optedInAppIds: [] });
    const listPersonalDestinations = vi
      .fn()
      .mockResolvedValueOnce(listOf([lonely]))
      .mockResolvedValue(listOf([]));
    render(
      <PersonalDestinations
        client={buildClient({
          listPersonalDestinations,
          deletePersonalDestination: vi.fn().mockResolvedValue(undefined),
        })}
      />,
    );
    await screen.findByText('Alpha');
    await user.click(
      screen.getByRole('button', { name: strings.deletePersonal({ row: name(lonely) }) }),
    );
    expect(screen.getByRole('dialog')).toHaveTextContent(strings.deletePersonalNoAppsNotice);
    await user.click(
      screen.getByRole('button', { name: strings.confirmDeletePersonal({ row: name(lonely) }) }),
    );
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: strings.personalHeading })).toHaveFocus(),
    );
  });

  it('a failed action shows a per-row alert, keeps it across the reload, returns focus, and clears it on the next action', async () => {
    const user = userEvent.setup();
    const deletePersonalDestination = vi
      .fn()
      .mockRejectedValueOnce(new ApiError({ status: 500, message: 'nope' }))
      .mockResolvedValue(undefined);
    const listPersonalDestinations = vi.fn().mockResolvedValue(listOf([ROW_1, ROW_2]));
    render(
      <PersonalDestinations
        client={buildClient({ listPersonalDestinations, deletePersonalDestination })}
      />,
    );
    await screen.findByText('Alpha');
    const deleteButton = () =>
      screen.getByRole('button', { name: strings.deletePersonal({ row: name(ROW_1) }) });
    await user.click(deleteButton());
    await user.click(
      screen.getByRole('button', { name: strings.confirmDeletePersonal({ row: name(ROW_1) }) }),
    );

    const alert = await within(rowOf(1)).findByRole('alert');
    expect(alert).toHaveTextContent(strings.personalDeleteFailed);
    await waitFor(() => expect(listPersonalDestinations).toHaveBeenCalledTimes(2));
    expect(within(rowOf(1)).getByRole('alert')).toBeInTheDocument();
    expect(within(rowOf(2)).queryByRole('alert')).toBeNull();
    await waitFor(() => expect(deleteButton()).toHaveFocus());
    expect(deleteButton()).not.toHaveAttribute('aria-disabled', 'true');

    await user.click(deleteButton());
    await user.click(
      screen.getByRole('button', { name: strings.confirmDeletePersonal({ row: name(ROW_1) }) }),
    );
    await waitFor(() => expect(deletePersonalDestination).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(within(rowOf(1)).queryByRole('alert')).toBeNull());
  });

  it('a 404 is announced in the status region with no row alert, and the list reloads', async () => {
    const user = userEvent.setup();
    const listPersonalDestinations = vi
      .fn()
      .mockResolvedValueOnce(listOf([ROW_1, ROW_2]))
      .mockResolvedValue(listOf([ROW_2]));
    render(
      <PersonalDestinations
        client={buildClient({
          listPersonalDestinations,
          deletePersonalDestination: vi
            .fn()
            .mockRejectedValue(new ApiError({ status: 404, message: 'gone' })),
        })}
      />,
    );
    await screen.findByText('Alpha');
    await user.click(
      screen.getByRole('button', { name: strings.deletePersonal({ row: name(ROW_1) }) }),
    );
    await user.click(
      screen.getByRole('button', { name: strings.confirmDeletePersonal({ row: name(ROW_1) }) }),
    );

    await waitFor(() =>
      expect(resultLine()).toHaveTextContent(strings.personalGone({ label: 'Alpha', id: 1 })),
    );
    expect(screen.queryByRole('alert')).toBeNull();
    await waitFor(() => expect(screen.queryByText('Alpha')).toBeNull());
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: strings.disablePersonal({ row: name(ROW_2) }) }),
      ).toHaveFocus(),
    );
  });

  it('a 404 whose reload also removes the neighbour lands focus on the heading', async () => {
    const user = userEvent.setup();
    const listPersonalDestinations = vi
      .fn()
      .mockResolvedValueOnce(listOf([ROW_1, ROW_2]))
      .mockResolvedValue(listOf([]));
    render(
      <PersonalDestinations
        client={buildClient({
          listPersonalDestinations,
          deletePersonalDestination: vi
            .fn()
            .mockRejectedValue(new ApiError({ status: 404, message: 'gone' })),
        })}
      />,
    );
    await screen.findByText('Alpha');
    await user.click(
      screen.getByRole('button', { name: strings.deletePersonal({ row: name(ROW_1) }) }),
    );
    await user.click(
      screen.getByRole('button', { name: strings.confirmDeletePersonal({ row: name(ROW_1) }) }),
    );

    await waitFor(() => expect(screen.queryByText('Beta')).toBeNull());
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: strings.personalHeading })).toHaveFocus(),
    );
  });

  it('row buttons read the bare verb and keep the label and hash in their names', async () => {
    render(
      <PersonalDestinations
        client={buildClient({
          listPersonalDestinations: vi
            .fn()
            .mockResolvedValue(
              listOf([
                ROW_1,
                buildRow({ id: 2, label: 'Beta', enabled: false, disabledBy: 'app' }),
              ]),
            ),
        })}
      />,
    );
    await screen.findByText('Alpha');

    const buttons = (id: number) =>
      within(rowOf(id))
        .getAllByRole('button')
        .map((button) => [button.textContent, accessibleNameOf(button)]);
    expect(buttons(1)).toEqual([
      ['Disable', `Disable personal destination Alpha #1 of ${HASH}`],
      ['Delete', `Delete personal destination Alpha #1 of ${HASH}`],
    ]);
    expect(buttons(2)).toEqual([
      ['Enable', `Enable personal destination Beta #2 of ${HASH}`],
      ['Delete', `Delete personal destination Beta #2 of ${HASH}`],
    ]);
    expect(labelInNameViolations(screen.getAllByRole('button'))).toEqual([]);
  });

  it('cancelling a dialog returns focus to its trigger', async () => {
    const user = userEvent.setup();
    render(
      <PersonalDestinations
        client={buildClient({
          listPersonalDestinations: vi.fn().mockResolvedValue(listOf([ROW_1])),
        })}
      />,
    );
    await screen.findByText('Alpha');
    const trigger = screen.getByRole('button', {
      name: strings.deletePersonal({ row: name(ROW_1) }),
    });
    await user.click(trigger);
    await user.click(
      screen.getByRole('button', {
        name: strings.cancelActionNamed({ subject: strings.deletePersonal({ row: name(ROW_1) }) }),
      }),
    );
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it('disables only the acting row while its request is in flight', async () => {
    const user = userEvent.setup();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    render(
      <PersonalDestinations
        client={buildClient({
          listPersonalDestinations: vi.fn().mockResolvedValue(listOf([ROW_1, ROW_2, ROW_3])),
          deletePersonalDestination: vi.fn().mockReturnValue(pending),
        })}
      />,
    );
    await screen.findByText('Alpha');
    await user.click(
      screen.getByRole('button', { name: strings.deletePersonal({ row: name(ROW_1) }) }),
    );
    await user.click(
      screen.getByRole('button', { name: strings.confirmDeletePersonal({ row: name(ROW_1) }) }),
    );

    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: strings.disablePersonal({ row: name(ROW_1) }) }),
      ).toHaveAttribute('aria-disabled', 'true'),
    );
    expect(
      screen.getByRole('button', { name: strings.disablePersonal({ row: name(ROW_2) }) }),
    ).not.toHaveAttribute('aria-disabled', 'true');
    release();
    await waitFor(() =>
      expect(resultLine()).toHaveTextContent(
        strings.personalDeletedResult({ label: 'Alpha', id: 1 }),
      ),
    );
  });

  it('a 404 on disable is announced with no row alert', async () => {
    const user = userEvent.setup();
    render(
      <PersonalDestinations
        client={buildClient({
          listPersonalDestinations: vi
            .fn()
            .mockResolvedValueOnce(listOf([ROW_1, ROW_2]))
            .mockResolvedValue(listOf([ROW_2])),
          setPersonalDestinationEnabled: vi
            .fn()
            .mockRejectedValue(new ApiError({ status: 404, message: 'gone' })),
        })}
      />,
    );
    await screen.findByText('Alpha');
    await user.click(
      screen.getByRole('button', { name: strings.disablePersonal({ row: name(ROW_1) }) }),
    );
    await user.click(
      screen.getByRole('button', { name: strings.confirmDisablePersonal({ row: name(ROW_1) }) }),
    );
    await waitFor(() =>
      expect(resultLine()).toHaveTextContent(strings.personalGone({ label: 'Alpha', id: 1 })),
    );
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a failed disable shows a row alert and returns focus to the Disable button', async () => {
    const user = userEvent.setup();
    render(
      <PersonalDestinations
        client={buildClient({
          listPersonalDestinations: vi.fn().mockResolvedValue(listOf([ROW_1])),
          setPersonalDestinationEnabled: vi
            .fn()
            .mockRejectedValue(new ApiError({ status: 500, message: 'x' })),
        })}
      />,
    );
    await screen.findByText('Alpha');
    const trigger = screen.getByRole('button', {
      name: strings.disablePersonal({ row: name(ROW_1) }),
    });
    await user.click(trigger);
    await user.click(
      screen.getByRole('button', { name: strings.confirmDisablePersonal({ row: name(ROW_1) }) }),
    );
    expect(await within(rowOf(1)).findByRole('alert')).toHaveTextContent(
      strings.personalDisableFailed,
    );
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(trigger).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('reloads quietly when the refresh signal changes', async () => {
    const listPersonalDestinations = vi.fn().mockResolvedValue(listOf([ROW_1]));
    const client = buildClient({ listPersonalDestinations });
    const { rerender } = render(<PersonalDestinations client={client} refreshSignal={0} />);
    await screen.findByText('Alpha');
    expect(listPersonalDestinations).toHaveBeenCalledTimes(1);

    rerender(<PersonalDestinations client={client} refreshSignal={1} />);
    await waitFor(() => expect(listPersonalDestinations).toHaveBeenCalledTimes(2));
    expect(screen.queryByText(strings.personalLoading)).toBeNull();
  });
});

describe('PersonalDestinations onPersonHashes', () => {
  const OTHER_HASH = 'kfhnlmh2yvc2gzky';

  it('reports the distinct person hashes after load', async () => {
    const onPersonHashes = vi.fn();
    const rows = [ROW_1, ROW_2, buildRow({ id: 3, personHash: OTHER_HASH })];
    render(
      <PersonalDestinations
        client={buildClient({ listPersonalDestinations: vi.fn().mockResolvedValue(listOf(rows)) })}
        onPersonHashes={onPersonHashes}
      />,
    );
    await screen.findByText('Alpha');
    expect(onPersonHashes).toHaveBeenCalledTimes(1);
    expect(onPersonHashes).toHaveBeenLastCalledWith([HASH, OTHER_HASH]);
  });

  it('reports again after a reload from the refresh signal', async () => {
    const onPersonHashes = vi.fn();
    const listPersonalDestinations = vi
      .fn()
      .mockResolvedValueOnce(listOf([ROW_1]))
      .mockResolvedValue(listOf([buildRow({ id: 3, personHash: OTHER_HASH })]));
    const client = buildClient({ listPersonalDestinations });
    const { rerender } = render(
      <PersonalDestinations client={client} refreshSignal={0} onPersonHashes={onPersonHashes} />,
    );
    await screen.findByText('Alpha');
    rerender(
      <PersonalDestinations client={client} refreshSignal={1} onPersonHashes={onPersonHashes} />,
    );
    await waitFor(() => expect(onPersonHashes).toHaveBeenLastCalledWith([OTHER_HASH]));
  });

  it('reports the remaining hashes after a delete', async () => {
    const user = userEvent.setup();
    const onPersonHashes = vi.fn();
    const listPersonalDestinations = vi
      .fn()
      .mockResolvedValueOnce(listOf([ROW_1, buildRow({ id: 2, personHash: OTHER_HASH })]))
      .mockResolvedValue(listOf([buildRow({ id: 2, personHash: OTHER_HASH })]));
    render(
      <PersonalDestinations
        client={buildClient({
          listPersonalDestinations,
          deletePersonalDestination: vi.fn().mockResolvedValue(undefined),
        })}
        onPersonHashes={onPersonHashes}
      />,
    );
    await screen.findByText('Alpha');
    expect(onPersonHashes).toHaveBeenLastCalledWith([HASH, OTHER_HASH]);

    await user.click(
      screen.getByRole('button', { name: strings.deletePersonal({ row: name(ROW_1) }) }),
    );
    await user.click(
      screen.getByRole('button', { name: strings.confirmDeletePersonal({ row: name(ROW_1) }) }),
    );
    await waitFor(() => expect(onPersonHashes).toHaveBeenLastCalledWith([OTHER_HASH]));
  });

  it('reports [] for an empty list', async () => {
    const onPersonHashes = vi.fn();
    render(
      <PersonalDestinations
        client={buildClient({ listPersonalDestinations: vi.fn().mockResolvedValue(listOf([])) })}
        onPersonHashes={onPersonHashes}
      />,
    );
    await waitFor(() => expect(onPersonHashes).toHaveBeenCalledWith([]));
  });

  it('reports [] on a non-quiet failed load (initial and Retry)', async () => {
    const user = userEvent.setup();
    const onPersonHashes = vi.fn();
    const listPersonalDestinations = vi
      .fn()
      .mockRejectedValueOnce(new ApiError({ status: 500, message: 'boom' }))
      .mockResolvedValueOnce(listOf([ROW_1]))
      .mockRejectedValue(new ApiError({ status: 500, message: 'boom' }));
    render(
      <PersonalDestinations
        client={buildClient({ listPersonalDestinations })}
        onPersonHashes={onPersonHashes}
      />,
    );
    await screen.findByRole('alert');
    expect(onPersonHashes).toHaveBeenLastCalledWith([]);

    await user.click(screen.getByRole('button', { name: strings.personalRetry }));
    await screen.findByText('Alpha');
    expect(onPersonHashes).toHaveBeenLastCalledWith([HASH]);
  });

  it('does not report on a quiet failed load', async () => {
    const onPersonHashes = vi.fn();
    const listPersonalDestinations = vi
      .fn()
      .mockResolvedValueOnce(listOf([ROW_1]))
      .mockRejectedValue(new ApiError({ status: 500, message: 'boom' }));
    const client = buildClient({ listPersonalDestinations });
    const { rerender } = render(
      <PersonalDestinations client={client} refreshSignal={0} onPersonHashes={onPersonHashes} />,
    );
    await screen.findByText('Alpha');
    rerender(
      <PersonalDestinations client={client} refreshSignal={1} onPersonHashes={onPersonHashes} />,
    );
    await waitFor(() => expect(listPersonalDestinations).toHaveBeenCalledTimes(2));
    // Let the rejection settle before asserting that nothing was reported for it.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(onPersonHashes).toHaveBeenCalledTimes(1);
    expect(onPersonHashes).toHaveBeenLastCalledWith([HASH]);
  });

  it('reports [] when a Refresh (non-quiet) fails after a successful load', async () => {
    const user = userEvent.setup();
    const onPersonHashes = vi.fn();
    const listPersonalDestinations = vi
      .fn()
      .mockResolvedValueOnce(listOf([ROW_1]))
      .mockRejectedValue(new ApiError({ status: 500, message: 'boom' }));
    render(
      <PersonalDestinations
        client={buildClient({ listPersonalDestinations })}
        onPersonHashes={onPersonHashes}
      />,
    );
    await screen.findByText('Alpha');
    await user.click(screen.getByRole('button', { name: strings.personalRefresh }));
    await screen.findByRole('alert');
    expect(onPersonHashes).toHaveBeenLastCalledWith([]);

    // A failing Retry reports [] again.
    onPersonHashes.mockClear();
    await user.click(screen.getByRole('button', { name: strings.personalRetry }));
    await waitFor(() => expect(onPersonHashes).toHaveBeenCalledWith([]));
  });

  it('never reports a superseded (stale) load', async () => {
    let resolveFirst!: (value: ReturnType<typeof listOf>) => void;
    const first = new Promise<ReturnType<typeof listOf>>((resolve) => {
      resolveFirst = resolve;
    });
    const onPersonHashes = vi.fn();
    const listPersonalDestinations = vi
      .fn()
      .mockReturnValueOnce(first)
      .mockResolvedValue(listOf([buildRow({ id: 3, personHash: OTHER_HASH })]));
    const client = buildClient({ listPersonalDestinations });
    const { rerender } = render(
      <PersonalDestinations client={client} refreshSignal={0} onPersonHashes={onPersonHashes} />,
    );
    rerender(
      <PersonalDestinations client={client} refreshSignal={1} onPersonHashes={onPersonHashes} />,
    );
    await waitFor(() => expect(onPersonHashes).toHaveBeenLastCalledWith([OTHER_HASH]));

    await act(async () => {
      resolveFirst(listOf([ROW_1]));
    });
    expect(onPersonHashes).not.toHaveBeenCalledWith([HASH]);
    expect(onPersonHashes).toHaveBeenCalledTimes(1);
  });

  it('does not reload when only the callback identity changes', async () => {
    const listPersonalDestinations = vi.fn().mockResolvedValue(listOf([ROW_1]));
    const client = buildClient({ listPersonalDestinations });
    const { rerender } = render(<PersonalDestinations client={client} onPersonHashes={vi.fn()} />);
    await screen.findByText('Alpha');
    rerender(<PersonalDestinations client={client} onPersonHashes={vi.fn()} />);
    expect(listPersonalDestinations).toHaveBeenCalledTimes(1);
  });
});

describe('PersonalDestinations, narrow layout', () => {
  it('renders one control set: a kebab named for the row, with target, id and reason in the lead cell', async () => {
    setCompactViewport(true);
    const user = userEvent.setup();
    const disabledRow = buildRow({
      id: 2,
      label: 'Beta',
      enabled: false,
      disabledBy: 'operator',
      disabledReason: 'spam',
    });
    render(
      <PersonalDestinations
        client={buildClient({
          listPersonalDestinations: vi.fn().mockResolvedValue(listOf([ROW_1, disabledRow])),
        })}
      />,
    );
    await screen.findByRole('button', { name: `Actions for ${name(ROW_1)}` });

    expect(screen.queryByRole('button', { name: /^(Disable|Enable|Delete) personal/ })).toBeNull();
    // Collapsed: hash, status, label and id only.
    expect(within(rowOf(1)).getByText('#1')).toBeVisible();
    expect(within(rowOf(1)).getByText(HASH)).toBeVisible();
    expect(within(rowOf(1)).getByText(strings.destinationEnabled)).toBeVisible();
    expect(within(rowOf(1)).getByText('Alpha')).toBeVisible();
    expect(within(rowOf(1)).getByText('https://discord.com/****')).not.toBeVisible();
    expect(
      within(rowOf(1)).getByText('urls4irl', { selector: '.personal__chips *' }),
    ).not.toBeVisible();
    expect(within(rowOf(2)).getByText('spam')).not.toBeVisible();

    await user.click(screen.getByRole('button', { name: `Actions for ${name(ROW_1)}` }));
    expect(screen.getAllByRole('menuitem').map((item) => item.getAttribute('aria-label'))).toEqual([
      strings.disablePersonal({ row: name(ROW_1) }),
      strings.deletePersonal({ row: name(ROW_1) }),
    ]);
  });

  it('expands on tap with aria-expanded, revealing the target, type, registrar and apps', async () => {
    setCompactViewport(true);
    const user = userEvent.setup();
    const disabledRow = buildRow({
      id: 2,
      label: 'Beta',
      enabled: false,
      disabledBy: 'operator',
      disabledReason: 'spam',
      registrarRemoved: true,
      optedInAppIds: [],
    });
    render(
      <PersonalDestinations
        client={buildClient({
          listPersonalDestinations: vi.fn().mockResolvedValue(listOf([ROW_1, disabledRow])),
        })}
      />,
    );
    await screen.findByText('Alpha');
    const toggle = expandOf(1);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    const controlled = document.getElementById(toggle.getAttribute('aria-controls') ?? '');
    expect(controlled).not.toBeNull();

    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(within(rowOf(1)).getByText('https://discord.com/****')).toBeVisible();
    // The registrar badge and the opted-in chip both show the app.
    const badges = within(rowOf(1)).getAllByText('urls4irl', {
      selector: '.owner-badge .app-label__id',
      exact: false,
    });
    expect(badges).toHaveLength(2);
    badges.forEach((badge) => expect(badge).toBeVisible());
    expect(
      within(rowOf(1)).getByText(strings.personalRegisteredByPrefix.trim(), { exact: false }),
    ).toBeInTheDocument();
    expect(within(rowOf(1)).getByText('Discord')).toBeVisible();
    expect(within(rowOf(2)).getByText('spam')).not.toBeVisible();

    // The second row opens independently, with its registrar-removed, no-apps and reason lines.
    await user.click(expandOf(2));
    expect(within(rowOf(2)).getByText('spam')).toBeVisible();
    expect(within(rowOf(2)).getByText(strings.personalAppRemoved)).toBeVisible();
    expect(within(rowOf(2)).getByText(strings.personalNoApps)).toBeVisible();

    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(within(rowOf(1)).getByText('https://discord.com/****')).not.toBeVisible();
  });

  it('expands from the keyboard and keeps the compact header to hash and actions', async () => {
    setCompactViewport(true);
    const user = userEvent.setup();
    render(
      <PersonalDestinations
        client={buildClient({
          listPersonalDestinations: vi.fn().mockResolvedValue(listOf([ROW_1])),
        })}
      />,
    );
    await screen.findByText('Alpha');
    expect(screen.getAllByRole('columnheader')).toHaveLength(2);
    expandOf(1).focus();
    await user.keyboard('{Enter}');
    expect(expandOf(1)).toHaveAttribute('aria-expanded', 'true');
    await user.keyboard(' ');
    expect(expandOf(1)).toHaveAttribute('aria-expanded', 'false');
  });

  it('keeps the expand control and the kebab separate: a kebab tap never toggles expansion', async () => {
    setCompactViewport(true);
    const user = userEvent.setup();
    render(
      <PersonalDestinations
        client={buildClient({
          listPersonalDestinations: vi.fn().mockResolvedValue(listOf([ROW_1])),
        })}
      />,
    );
    const kebab = await screen.findByRole('button', { name: `Actions for ${name(ROW_1)}` });
    await user.click(kebab);
    expect(expandOf(1)).toHaveAttribute('aria-expanded', 'false');
  });

  it('keeps a row expanded across a quiet reload and drops it when the row disappears', async () => {
    setCompactViewport(true);
    const user = userEvent.setup();
    const listPersonalDestinations = vi
      .fn()
      .mockResolvedValueOnce(listOf([ROW_1, ROW_2]))
      .mockResolvedValueOnce(listOf([ROW_1]))
      .mockResolvedValue(listOf([ROW_1, ROW_2]));
    const client = buildClient({ listPersonalDestinations });
    const { rerender } = render(<PersonalDestinations client={client} refreshSignal={0} />);
    await screen.findByText('Alpha');
    await user.click(expandOf(1));
    await user.click(expandOf(2));

    rerender(<PersonalDestinations client={client} refreshSignal={1} />);
    await waitFor(() => expect(listPersonalDestinations).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(document.querySelector('tr[data-personal-id="2"]')).toBeNull());
    expect(expandOf(1)).toHaveAttribute('aria-expanded', 'true');

    // Row 2 comes back collapsed.
    rerender(<PersonalDestinations client={client} refreshSignal={2} />);
    await waitFor(() => expect(document.querySelector('tr[data-personal-id="2"]')).not.toBeNull());
    expect(expandOf(2)).toHaveAttribute('aria-expanded', 'false');
  });

  it('disables from the menu, then focuses the kebab', async () => {
    setCompactViewport(true);
    const user = userEvent.setup();
    const setPersonalDestinationEnabled = vi.fn().mockResolvedValue(undefined);
    render(
      <PersonalDestinations
        client={buildClient({
          listPersonalDestinations: vi.fn().mockResolvedValue(listOf([ROW_1])),
          setPersonalDestinationEnabled,
        })}
      />,
    );
    const kebab = await screen.findByRole('button', { name: `Actions for ${name(ROW_1)}` });
    await user.click(kebab);
    await user.click(
      screen.getByRole('menuitem', { name: strings.disablePersonal({ row: name(ROW_1) }) }),
    );
    expect(screen.getByRole('dialog', { name: strings.disablePersonalDialogTitle })).toBeVisible();
    await user.click(
      screen.getByRole('button', { name: strings.confirmDisablePersonal({ row: name(ROW_1) }) }),
    );

    await waitFor(() =>
      expect(setPersonalDestinationEnabled).toHaveBeenCalledWith({ id: 1, enabled: false }),
    );
    await waitFor(() =>
      expect(screen.getByRole('button', { name: `Actions for ${name(ROW_1)}` })).toHaveFocus(),
    );
  });

  it('shows a failed action once, in the lead cell, even while the row is collapsed', async () => {
    setCompactViewport(true);
    const user = userEvent.setup();
    render(
      <PersonalDestinations
        client={buildClient({
          listPersonalDestinations: vi.fn().mockResolvedValue(listOf([ROW_1])),
          setPersonalDestinationEnabled: vi
            .fn()
            .mockRejectedValue(new ApiError({ status: 500, message: 'x' })),
        })}
      />,
    );
    await user.click(await screen.findByRole('button', { name: `Actions for ${name(ROW_1)}` }));
    await user.click(
      screen.getByRole('menuitem', { name: strings.disablePersonal({ row: name(ROW_1) }) }),
    );
    await user.click(
      screen.getByRole('button', { name: strings.confirmDisablePersonal({ row: name(ROW_1) }) }),
    );

    const alerts = await screen.findAllByRole('alert');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toHaveTextContent(strings.personalDisableFailed);
    expect(alerts[0]).toBeVisible();
    expect(expandOf(1)).toHaveAttribute('aria-expanded', 'false');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: `Actions for ${name(ROW_1)}` })).toHaveFocus(),
    );
    expect(screen.getAllByRole('alert')).toHaveLength(1);
  });

  it('puts the no-apps delete notice in the menu dialog', async () => {
    setCompactViewport(true);
    const user = userEvent.setup();
    const lonely = buildRow({ id: 1, label: 'Alpha', optedInAppIds: [] });
    render(
      <PersonalDestinations
        client={buildClient({
          listPersonalDestinations: vi.fn().mockResolvedValue(listOf([lonely])),
        })}
      />,
    );
    await user.click(await screen.findByRole('button', { name: `Actions for ${name(lonely)}` }));
    await user.click(
      screen.getByRole('menuitem', { name: strings.deletePersonal({ row: name(lonely) }) }),
    );
    expect(screen.getByRole('dialog')).toHaveTextContent(strings.deletePersonalNoAppsNotice);
  });
});

describe('PersonalDestinations with emails and ids', () => {
  const EMAIL = 'emi@example.com';
  const EMAILS = new Map([[HASH, EMAIL]]);
  const ROW_A = buildRow({ id: 1, label: 'Emi Discord' });
  const ROW_B = buildRow({ id: 2, label: 'Emi Discord' });
  const twoRows = () =>
    buildClient({ listPersonalDestinations: vi.fn().mockResolvedValue(listOf([ROW_A, ROW_B])) });

  it('shows the email in its own element beside the hash when known', async () => {
    render(<PersonalDestinations client={twoRows()} emailByPersonHash={EMAILS} />);
    await screen.findAllByText('Emi Discord', { exact: false });
    expect(within(rowOf(1)).getByText(HASH)).toBeInTheDocument();
    const email = within(rowOf(1)).getByText(EMAIL);
    expect(email).toHaveClass('personal__email');
    const hash = within(rowOf(1)).getByText(HASH);
    expect(email === hash).toBe(false);
    expect(email.closest('td') === hash.closest('td')).toBe(true);
  });

  it('shows no email for a hash person-service does not know', async () => {
    render(
      <PersonalDestinations client={twoRows()} emailByPersonHash={new Map([['other', EMAIL]])} />,
    );
    await screen.findAllByText('Emi Discord', { exact: false });
    expect(document.body.textContent).not.toMatch(/\S+@\S+/);
    expect(document.querySelector('.personal__email')).toBeNull();
  });

  it('gives same-label rows distinct button names, the id pill, and the email in the dialog', async () => {
    const user = userEvent.setup();
    render(<PersonalDestinations client={twoRows()} emailByPersonHash={EMAILS} />);
    await screen.findAllByText('Emi Discord', { exact: false });

    const names = (id: number) =>
      within(rowOf(id))
        .getAllByRole('button')
        .map((button) => accessibleNameOf(button));
    expect(names(1)).toEqual([
      `Disable personal destination Emi Discord #1 of ${HASH}`,
      `Delete personal destination Emi Discord #1 of ${HASH}`,
    ]);
    expect(names(2)).toEqual([
      `Disable personal destination Emi Discord #2 of ${HASH}`,
      `Delete personal destination Emi Discord #2 of ${HASH}`,
    ]);
    // The pill keeps the visible "#2" and reads "ID #2".
    const pill = within(rowOf(2)).getByText('#2');
    expect(pill).toHaveClass('personal__id-pill');
    expect(pill).toHaveTextContent(`${strings.personalIdPrefix}#2`);
    expect(labelInNameViolations(screen.getAllByRole('button'))).toEqual([]);

    await user.click(within(rowOf(2)).getByRole('button', { name: /^Disable/ }));
    expect(
      await screen.findByText(
        strings.personalDialogItem({ label: 'Emi Discord', id: 2, hash: HASH, email: EMAIL }),
      ),
    ).toBeInTheDocument();
  });

  it('puts the email in the compact details only when known, and keeps names unique', async () => {
    setCompactViewport(true);
    const user = userEvent.setup();
    const { unmount } = render(
      <PersonalDestinations client={twoRows()} emailByPersonHash={EMAILS} />,
    );
    const kebabName = (id: number) =>
      `Actions for ${strings.personalRowName({ label: 'Emi Discord', id, hash: HASH })}`;
    const kebabOne = await screen.findByRole('button', { name: kebabName(1) });
    const kebabTwo = await screen.findByRole('button', { name: kebabName(2) });
    expect(kebabOne === kebabTwo).toBe(false);
    expect(kebabName(1)).not.toBe(kebabName(2));
    expect(within(rowOf(1)).getByText(EMAIL)).not.toBeVisible();
    await user.click(expandOf(1));
    expect(within(rowOf(1)).getByText(EMAIL)).toBeVisible();
    expect(within(rowOf(1)).getByText(strings.personalEmailField)).toBeVisible();
    expect(accessibleNameOf(expandOf(2))).toContain('ID #2');
    expect(accessibleNameOf(expandOf(1))).not.toContain(EMAIL);
    expect(labelInNameViolations(screen.getAllByRole('button'))).toEqual([]);
    unmount();

    render(<PersonalDestinations client={twoRows()} />);
    await screen.findByRole('button', {
      name: `Actions for ${strings.personalRowName({ label: 'Emi Discord', id: 1, hash: HASH })}`,
    });
    expect(screen.queryByText(strings.personalEmailField)).toBeNull();
  });

  it('names the row without an email in the wide Delete dialog', async () => {
    const user = userEvent.setup();
    render(<PersonalDestinations client={twoRows()} />);
    await screen.findAllByText('Emi Discord', { exact: false });
    await user.click(within(rowOf(2)).getByRole('button', { name: /^Delete/ }));
    expect(
      await screen.findByText(
        strings.personalDialogItem({ label: 'Emi Discord', id: 2, hash: HASH, email: undefined }),
      ),
    ).toBeInTheDocument();
  });

  it('shows the email in the dialog from the compact kebab Disable item', async () => {
    setCompactViewport(true);
    const user = userEvent.setup();
    render(<PersonalDestinations client={twoRows()} emailByPersonHash={EMAILS} />);
    const kebab = await screen.findByRole('button', {
      name: `Actions for ${strings.personalRowName({ label: 'Emi Discord', id: 1, hash: HASH })}`,
    });
    await user.click(kebab);
    await user.click(
      screen.getByRole('menuitem', {
        name: strings.disablePersonal({
          row: strings.personalRowName({ label: 'Emi Discord', id: 1, hash: HASH }),
        }),
      }),
    );
    expect(
      await screen.findByText(
        strings.personalDialogItem({ label: 'Emi Discord', id: 1, hash: HASH, email: EMAIL }),
      ),
    ).toBeInTheDocument();
  });
});

describe('PersonalDestinations with display names', () => {
  const names = new Map([['urls4irl', 'URLs4IRL']]);

  function renderNamed(rows: PersonalDestinationSummary[]) {
    return render(
      <AppNamesContext.Provider value={names}>
        <PersonalDestinations
          client={buildClient({
            listPersonalDestinations: vi.fn().mockResolvedValue(listOf(rows)),
          })}
        />
      </AppNamesContext.Provider>,
    );
  }

  it('shows the name beside the id in the registered-by badge, keeping its hidden prefix', async () => {
    renderNamed([ROW_1]);
    await screen.findByText('Alpha');

    const badge = within(rowOf(1))
      .getAllByText('urls4irl', { selector: '.owner-badge .app-label__id' })[0]
      .closest('.owner-badge');
    expect(badge).toHaveTextContent(`${strings.personalRegisteredByPrefix}URLs4IRL urls4irl`);
    expect(badge).toHaveClass('owner-badge--app');
  });

  it('lists the opted-in badges as a list of items, each with name and id', async () => {
    renderNamed([buildRow({ id: 1, label: 'Alpha', optedInAppIds: ['urls4irl', 'chores4irl'] })]);
    await screen.findByText('Alpha');

    const list = within(rowOf(1)).getByRole('list');
    const items = within(list).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent('URLs4IRL urls4irl');
    expect(items[1]).toHaveTextContent(/^chores4irl$/);
    // The registered-by badge is a single item, not part of the list.
    expect(within(rowOf(1)).getAllByRole('listitem')).toHaveLength(2);
  });

  it('names each opted-in app as Name (app_id) in the delete notice', async () => {
    const user = userEvent.setup();
    renderNamed([buildRow({ id: 1, label: 'Alpha', optedInAppIds: ['urls4irl', 'chores4irl'] })]);
    await screen.findByText('Alpha');

    await user.click(
      screen.getByRole('button', { name: strings.deletePersonal({ row: name(ROW_1) }) }),
    );
    expect(screen.getByRole('dialog')).toHaveTextContent(
      strings.deletePersonalNotice({ apps: ['URLs4IRL (urls4irl)', 'chores4irl'] }),
    );
  });

  it('keeps the bare id for a removed registrar app', async () => {
    renderNamed([buildRow({ id: 1, label: 'Alpha', registrarRemoved: true })]);
    await screen.findByText('Alpha');

    const sub = within(rowOf(1)).getByText('urls4irl', { selector: '.personal__sub' });
    expect(sub).toHaveTextContent(/^urls4irl$/);
    expect(sub.querySelector('.app-label__name')).toBeNull();
  });
});

describe('PersonalDestinations Web Push rows', () => {
  const MASKED = 'https://fcm.googleapis.com/****';
  const UNMASKED = 'https://fcm.googleapis.com/fcm/send/secret-token';
  const pushRow = ({
    endpoint,
    id = 5,
    label = 'iPhone',
  }: {
    endpoint: string | undefined;
    id?: number;
    label?: string;
  }) =>
    buildRow({
      id,
      label,
      type: 'webpush',
      secrets: endpoint === undefined ? {} : { endpoint, p256dh: '****', auth: '****' },
    });
  const placeholder = `${strings.personalTargetEmpty}${strings.personalTargetEmptyHidden}`;

  it('shows the label and masked host in the roomy layout', async () => {
    render(
      <PersonalDestinations
        client={buildClient({
          listPersonalDestinations: vi
            .fn()
            .mockResolvedValue(listOf([pushRow({ endpoint: MASKED })])),
        })}
      />,
    );
    await screen.findByText('iPhone');
    expect(within(rowOf(5)).getByText('Web Push')).toBeVisible();
    expect(within(rowOf(5)).getByText(MASKED)).toBeVisible();
  });

  it('shows the label and host in the compact layout only once expanded', async () => {
    setCompactViewport(true);
    const user = userEvent.setup();
    render(
      <PersonalDestinations
        client={buildClient({
          listPersonalDestinations: vi
            .fn()
            .mockResolvedValue(listOf([pushRow({ endpoint: MASKED })])),
        })}
      />,
    );
    await screen.findByText('iPhone');
    expect(within(rowOf(5)).getByText(MASKED)).not.toBeVisible();
    await user.click(expandOf(5));
    expect(within(rowOf(5)).getByText(MASKED)).toBeVisible();
    expect(within(rowOf(5)).getByText('Web Push')).toBeVisible();
  });

  it('never renders an unmasked endpoint, shows the placeholder and keeps the actions', async () => {
    render(
      <PersonalDestinations
        client={buildClient({
          listPersonalDestinations: vi
            .fn()
            .mockResolvedValue(
              listOf([
                pushRow({ endpoint: UNMASKED }),
                pushRow({ endpoint: undefined, id: 6, label: '' }),
              ]),
            ),
        })}
      />,
    );
    await screen.findByText('iPhone');
    expect(document.body.textContent).not.toContain('secret-token');
    expect(document.body.textContent).not.toContain('/fcm/send');
    for (const id of [5, 6]) {
      const cell = rowOf(id).querySelector('td.personal__target');
      expect(cell?.textContent).toBe(placeholder);
    }
    const labels = within(rowOf(5))
      .getAllByRole('button')
      .map((button) => button.getAttribute('aria-label') ?? '');
    expect(labels).toHaveLength(2);
    expect(labels.every((label) => label !== '')).toBe(true);
    expect(labels[0]).toBe(strings.disablePersonal({ row: name(pushRow({ endpoint: UNMASKED })) }));
    expect(within(rowOf(6)).getAllByRole('button')[0].getAttribute('aria-label')).toBe(
      strings.disablePersonal({ row: name(pushRow({ endpoint: undefined, id: 6, label: '' })) }),
    );
    expect(rowOf(5).querySelector('td.personal__target .visually-hidden')?.textContent).toBe(
      strings.personalTargetEmptyHidden,
    );
    expect(
      within(rowOf(6))
        .getAllByRole('button')
        .every((button) => button.getAttribute('aria-label') !== ''),
    ).toBe(true);
  });

  it('shows the placeholder in the compact details and for a discord row with no url', async () => {
    setCompactViewport(true);
    const user = userEvent.setup();
    render(
      <PersonalDestinations
        client={buildClient({
          listPersonalDestinations: vi
            .fn()
            .mockResolvedValue(
              listOf([
                pushRow({ endpoint: UNMASKED }),
                buildRow({ id: 8, label: 'Bare', secrets: {} }),
              ]),
            ),
        })}
      />,
    );
    await screen.findByText('iPhone');
    await user.click(expandOf(5));
    await user.click(expandOf(8));
    for (const id of [5, 8]) {
      expect(rowOf(id).querySelector('dd.personal__target')?.textContent).toBe(placeholder);
    }
    expect(document.body.textContent).not.toContain('secret-token');
  });

  it('shows an unknown type as its raw string', async () => {
    render(
      <PersonalDestinations
        client={buildClient({
          listPersonalDestinations: vi
            .fn()
            .mockResolvedValue(
              listOf([buildRow({ id: 9, label: 'Odd', type: 'carrier' as 'webpush' })]),
            ),
        })}
      />,
    );
    await screen.findByText('Odd');
    expect(within(rowOf(9)).getByText('carrier')).toBeVisible();
  });
});
