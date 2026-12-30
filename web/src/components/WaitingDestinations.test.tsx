import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../api/client';
import type { DeliveryApiClient, DestinationSummary } from '../api/deliveryClient';
import { useDestinations } from '../hooks/useDestinations';
import { strings } from '../strings';
import { chooseRowAction, findRowKebab, openRowMenu } from '../test-row-menu';
import { setCompactViewport } from '../test-viewport';
import { DestinationsSection } from './DestinationsSection';
import { formatDateTimeZone } from './formatLocalTime';
import { formatRelativePast } from './formatRelative';
import { deleteConfirmNotice, waitingDestinationsOf } from './waitingDestinations';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
});

afterEach(() => {
  cleanup();
  setCompactViewport(false);
  vi.useRealTimers();
});

const FILL_URL = 'https://discord.com/api/webhooks/1/abc';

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

let nextId = 100;

function buildPending(
  name: string,
  overrides: Partial<DestinationSummary> = {},
): DestinationSummary {
  nextId += 1;
  return buildDestination({
    name,
    id: nextId,
    type: 'discord',
    config: {},
    secrets: {},
    pending: true,
    state: 'pending',
    filledBy: null,
    ownerKind: 'app',
    ownerAppId: 'chores',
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

/** A client whose first list is `before` and whose later lists are `after`. */
function buildDeleteClient({
  before,
  after,
  overrides = {},
}: {
  before: DestinationSummary[];
  after: DestinationSummary[];
  overrides?: Partial<DeliveryApiClient>;
}): DeliveryApiClient {
  return buildClient({
    listDestinations: vi.fn().mockResolvedValueOnce(before).mockResolvedValue(after),
    ...overrides,
  });
}

function SectionHost({ client }: { client: DeliveryApiClient }) {
  const destinations = useDestinations({ client, enabled: true, started: true, refreshSignal: 0 });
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

async function renderSection(client: DeliveryApiClient) {
  render(<SectionHost client={client} />);
  await screen.findByRole('heading', { name: strings.destinationsHeading });
}

function waitingRegion(): HTMLElement {
  return screen.getByRole('region', { name: strings.waitingHeading });
}

/** The destinations table's own scroller (the region of the whole section also holds Waiting). */
function tableRegion(): HTMLElement {
  return screen.getByRole('group', { name: strings.destinationsHeading });
}

/** The section's polite status line (other role=status elements also exist on the page). */
function politeStatus(): HTMLElement {
  const found = screen
    .getAllByRole('status')
    .find(
      (element) =>
        element.getAttribute('aria-live') === 'polite' &&
        element.classList.contains('destinations__status'),
    );
  if (found === undefined) {
    throw new Error('no polite section status line');
  }
  return found;
}

function waitingNames(): string[] {
  return within(waitingRegion())
    .getAllByRole('row')
    .slice(1)
    .map((row) => within(row).getAllByRole('cell')[0]?.getAttribute('title') ?? '');
}

async function findWaitingRegion(): Promise<HTMLElement> {
  return screen.findByRole('region', { name: strings.waitingHeading });
}

function waitingButton({ name }: { name: string }): HTMLElement {
  return within(waitingRegion()).getByRole('button', { name });
}

function waitingKebabName(row: string): string {
  return strings.waitingRowLabel({ name: row });
}

function cancelNamed(subject: string): string {
  return strings.cancelActionNamed({ subject });
}

describe('Waiting list rows', () => {
  it('lists only pending rows, both kinds, and labels a disabled pending row disabled', async () => {
    const client = buildClient({
      listDestinations: vi
        .fn()
        .mockResolvedValue([
          buildPending('health_hook', { kind: 'health', enabled: false, disabledBy: 'operator' }),
          buildPending('biz_hook', { kind: 'business', type: 'webhook' }),
          buildDestination({ name: 'ops_ntfy' }),
        ]),
    });
    await renderSection(client);

    const waiting = await findWaitingRegion();
    expect(waitingNames().sort()).toEqual(['biz_hook', 'health_hook']);
    expect(within(waiting).queryByText('ops_ntfy')).toBeNull();
    expect(within(waiting).getByText(strings.fillKindLabels.health)).toBeVisible();
    expect(within(waiting).getByText(strings.fillKindLabels.business)).toBeVisible();
    expect(within(waiting).getByText(strings.destinationDisabled)).toBeVisible();
    expect(
      within(waiting).getByText(strings.destinationDisabledBy({ by: 'operator' })),
    ).toBeVisible();
    // The enabled pending row reads Waiting; the hint is shown.
    expect(within(waiting).getByText(strings.fillMetaWaiting)).toBeVisible();
    expect(within(waiting).getByText(strings.waitingHint)).toBeVisible();
    // A non-pending row whose state field says pending is not listed (the boolean decides).
    expect(waitingDestinationsOf([buildDestination({ name: 'x', state: 'pending' })])).toEqual([]);
  });

  it('shows waiting since with an accessible absolute time, or nothing waiting', async () => {
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([
        buildPending('has_messages', {
          waitingCount: 4,
          oldestWaitingAt: '2026-10-01T00:00:00Z',
        }),
        buildPending('no_messages', { waitingCount: 0 }),
      ]),
    });
    await renderSection(client);

    const waiting = await findWaitingRegion();
    expect(within(waiting).getByText(strings.fillWaitingCount({ count: 4 }))).toBeVisible();
    const expected = strings.waitingSince({
      when: formatRelativePast({ at: '2026-10-01T00:00:00Z', now: Date.now() }),
    });
    const time = within(waiting).getByText(expected);
    expect(time.tagName).toBe('TIME');
    expect(time.getAttribute('datetime')).toBe('2026-10-01T00:00:00Z');
    expect(time.getAttribute('title')).toBe(
      formatDateTimeZone({ timestamp: '2026-10-01T00:00:00Z' }),
    );
    expect(within(waiting).getByText(strings.waitingNothing)).toBeVisible();
  });

  it('defers loading and error states to the section status line', async () => {
    const pendingClient = buildClient({
      listDestinations: vi.fn().mockReturnValue(new Promise(() => undefined)),
    });
    const { unmount } = render(<SectionHost client={pendingClient} />);
    expect(await screen.findByText(strings.destinationsLoading)).toBeVisible();
    expect(screen.queryByRole('region', { name: strings.waitingHeading })).toBeNull();
    unmount();

    const failingClient = buildClient({
      listDestinations: vi
        .fn()
        .mockRejectedValue(new ApiError({ status: 500, message: 'list failed' })),
    });
    render(<SectionHost client={failingClient} />);
    await waitFor(() => expect(screen.getAllByRole('alert')).toHaveLength(1));
    expect(screen.queryByRole('region', { name: strings.waitingHeading })).toBeNull();
    expect(screen.queryByText(strings.waitingEmpty)).toBeNull();
  });

  it('orders by oldest waiting message, nulls last, ties by name', async () => {
    const client = buildClient({
      listDestinations: vi
        .fn()
        .mockResolvedValue([
          buildPending('zeta', { oldestWaitingAt: null }),
          buildPending('alpha', { oldestWaitingAt: null }),
          buildPending('newer', { oldestWaitingAt: '2026-11-01T00:00:00Z', waitingCount: 1 }),
          buildPending('older_b', { oldestWaitingAt: '2026-10-01T00:00:00Z', waitingCount: 1 }),
          buildPending('older_a', { oldestWaitingAt: '2026-10-01T00:00:00Z', waitingCount: 1 }),
        ]),
    });
    await renderSection(client);
    await findWaitingRegion();

    expect(waitingNames()).toEqual(['older_a', 'older_b', 'newer', 'alpha', 'zeta']);
  });

  it('renders the same rows and actions in the compact layout', async () => {
    setCompactViewport(true);
    const client = buildClient({
      listDestinations: vi
        .fn()
        .mockResolvedValue([
          buildPending('ops_discord', { waitingCount: 2, oldestWaitingAt: '2026-10-01T00:00:00Z' }),
        ]),
    });
    const user = userEvent.setup();
    await renderSection(client);

    const waiting = await findWaitingRegion();
    expect(within(waiting).getByText(strings.fillKindLabels.business)).toBeVisible();
    expect(within(waiting).getByText(strings.fillMetaWaiting)).toBeVisible();
    expect(within(waiting).getByText(strings.fillWaitingCount({ count: 2 }))).toBeVisible();
    await openRowMenu({ user, row: waitingKebabName('ops_discord') });
    expect(screen.getByRole('menuitem', { name: 'Set URL for ops_discord' })).toBeVisible();
    expect(screen.getByRole('menuitem', { name: 'Delete ops_discord' })).toBeVisible();
    expect(screen.queryByRole('menuitem', { name: /^Edit / })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: /^Enable / })).toBeNull();
  });

  it('keeps owner, kind, type and status as their own columns in the compact layout', async () => {
    setCompactViewport(true);
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([buildPending('ops_discord')]),
    });
    await renderSection(client);

    const waiting = await findWaitingRegion();
    const headers = within(waiting)
      .getAllByRole('columnheader')
      .map((header) => header.textContent);
    expect(headers).toEqual([
      strings.columnDestName,
      strings.columnOwner,
      strings.columnWaitingKind,
      strings.columnDestType,
      strings.columnWaitingMessages,
      strings.columnDestStatus,
      '',
    ]);
    const row = within(waiting).getByText('ops_discord').closest('tr');
    expect(row).not.toBeNull();
    const cells = within(row as HTMLElement).getAllByRole('cell');
    expect(cells).toHaveLength(7);
    expect(cells[0]?.textContent).toBe('ops_discord');
    expect(cells[1]?.textContent).not.toBe('');
    expect(cells[2]?.textContent).toBe(strings.fillKindLabels.business);
    expect(cells[3]?.textContent).toBe(strings.destinationTypeLabels.discord);
    expect(row?.querySelector('.admin-table__owner-line, .admin-table__sub')).toBeNull();
    expect(cells[5]?.textContent).toContain(strings.fillMetaWaiting);
  });

  it('tones the row-menu note by manifest form: neutral for runtime only', async () => {
    setCompactViewport(true);
    const forms = [
      {
        name: 'env_hook',
        manifestForm: 'env',
        text: strings.ownerManagedEnvInlineNote,
        neutral: false,
      },
      {
        name: 'runtime_hook',
        manifestForm: 'runtime',
        text: strings.ownerManagedRuntimeInlineNote,
        neutral: true,
      },
      {
        name: 'plain_hook',
        manifestForm: null,
        text: strings.ownerManagedInlineNote,
        neutral: false,
      },
    ] as const;
    const client = buildClient({
      listDestinations: vi
        .fn()
        .mockResolvedValue(
          forms.map(({ name, manifestForm }) => buildPending(name, { manifestForm })),
        ),
    });
    const user = userEvent.setup();
    await renderSection(client);
    await findWaitingRegion();

    for (const { name, text, neutral } of forms) {
      const menu = await openRowMenu({ user, row: waitingKebabName(name) });
      const note = menu.children[0];
      expect(note.textContent).toBe(text);
      expect(note.classList.contains('row-menu__note--neutral')).toBe(neutral);
      await user.keyboard('{Escape}');
    }
  });

  it('uses the narrow kebab column only in the compact layout', async () => {
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([buildPending('ops_discord')]),
    });
    await renderSection(client);
    await findWaitingRegion();
    const wideCell = waitingButton({ name: 'Set URL for ops_discord' }).closest('td');
    expect(wideCell?.classList.contains('admin-table__actions')).toBe(true);
    expect(wideCell?.classList.contains('admin-table__kebab')).toBe(false);
    cleanup();

    setCompactViewport(true);
    await renderSection(client);
    await findWaitingRegion();
    const compactCell = (await findRowKebab(waitingKebabName('ops_discord'))).closest('td');
    expect(compactCell?.classList.contains('admin-table__kebab')).toBe(true);
  });
});

describe('Waiting list empty states', () => {
  it('shows only the table empty text on an empty hub', async () => {
    const client = buildClient();
    render(<SectionHost client={client} />);

    expect(await screen.findByText(strings.destinationsEmpty)).toBeVisible();
    expect(screen.queryByText(strings.waitingEmpty)).toBeNull();
    expect(screen.queryByRole('heading', { name: strings.waitingHeading })).toBeNull();
    expect(screen.queryByText(strings.waitingHint)).toBeNull();
  });

  it('shows its own empty text when destinations exist but none is pending', async () => {
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([buildDestination({ name: 'ops_ntfy' })]),
    });
    await renderSection(client);

    expect(await screen.findByText(strings.waitingEmpty)).toBeVisible();
    expect(strings.waitingEmpty).not.toBe(strings.destinationsEmpty);
    expect(screen.queryByText(strings.destinationsEmpty)).toBeNull();
  });
});

describe('delete confirmation', () => {
  it('names the approximate waiting count and focuses Cancel, from the Waiting list', async () => {
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi
        .fn()
        .mockResolvedValue([buildPending('ops_discord', { waitingCount: 3 })]),
    });
    await renderSection(client);
    await findWaitingRegion();

    await user.click(waitingButton({ name: 'Delete ops_discord' }));

    const dialog = screen.getByRole('dialog', { name: strings.deleteDestinationDialogTitle });
    expect(dialog).toHaveTextContent('About 3 waiting messages');
    expect(dialog).toHaveTextContent('as of the last refresh');
    expect(dialog).toHaveTextContent('cannot be replayed');
    expect(within(dialog).getByText('ops_discord')).toBeVisible();
    expect(
      within(dialog).getByRole('button', { name: cancelNamed('Delete ops_discord') }),
    ).toHaveFocus();
  });

  it('Cancel deletes nothing and returns focus to the Waiting Delete button', async () => {
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi
        .fn()
        .mockResolvedValue([buildPending('ops_discord', { waitingCount: 2 })]),
    });
    await renderSection(client);
    await findWaitingRegion();

    await user.click(waitingButton({ name: 'Delete ops_discord' }));
    await user.click(screen.getByRole('button', { name: cancelNamed('Delete ops_discord') }));

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(client.deleteDestination).not.toHaveBeenCalled();
    expect(waitingButton({ name: 'Delete ops_discord' })).toHaveFocus();
  });

  it('Cancel from the table returns focus to the table kebab', async () => {
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi
        .fn()
        .mockResolvedValue([buildPending('ops_discord', { waitingCount: 2 })]),
    });
    await renderSection(client);
    await findWaitingRegion();

    await chooseRowAction({ user, row: 'ops_discord', name: 'Delete ops_discord' });
    expect(
      within(screen.getByRole('dialog')).getByRole('button', {
        name: cancelNamed('Delete ops_discord'),
      }),
    ).toHaveFocus();
    await user.click(screen.getByRole('button', { name: cancelNamed('Delete ops_discord') }));

    expect(client.deleteDestination).not.toHaveBeenCalled();
    expect(await findRowKebab('ops_discord')).toHaveFocus();
  });

  it('shows the count notice and focuses Cancel from the compact table kebab', async () => {
    setCompactViewport(true);
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi
        .fn()
        .mockResolvedValue([buildPending('ops_discord', { waitingCount: 1 })]),
    });
    await renderSection(client);
    await findWaitingRegion();

    await chooseRowAction({ user, row: 'ops_discord', name: 'Delete ops_discord' });

    const dialog = screen.getByRole('dialog', { name: strings.deleteDestinationDialogTitle });
    expect(dialog).toHaveTextContent(strings.deleteWaitingNotice({ count: 1 }));
    expect(dialog).toHaveTextContent('About 1 waiting message ');
    expect(
      within(dialog).getByRole('button', { name: cancelNamed('Delete ops_discord') }),
    ).toHaveFocus();
  });

  it('Cancel from the compact Waiting kebab returns focus to that kebab', async () => {
    setCompactViewport(true);
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi
        .fn()
        .mockResolvedValue([buildPending('ops_discord', { waitingCount: 2 })]),
    });
    await renderSection(client);
    await findWaitingRegion();

    await chooseRowAction({
      user,
      row: waitingKebabName('ops_discord'),
      name: 'Delete ops_discord',
    });
    await user.click(screen.getByRole('button', { name: cancelNamed('Delete ops_discord') }));

    expect(await findRowKebab(waitingKebabName('ops_discord'))).toHaveFocus();
    expect(client.deleteDestination).not.toHaveBeenCalled();
  });

  it('shows the count notice and focuses Cancel from the compact Waiting kebab', async () => {
    setCompactViewport(true);
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi
        .fn()
        .mockResolvedValue([buildPending('ops_discord', { waitingCount: 4 })]),
    });
    await renderSection(client);
    await findWaitingRegion();

    await chooseRowAction({
      user,
      row: waitingKebabName('ops_discord'),
      name: 'Delete ops_discord',
    });

    const dialog = screen.getByRole('dialog', { name: strings.deleteDestinationDialogTitle });
    expect(dialog).toHaveTextContent(strings.deleteWaitingNotice({ count: 4 }));
    expect(
      within(dialog).getByRole('button', { name: cancelNamed('Delete ops_discord') }),
    ).toHaveFocus();
  });

  it('Cancel from the wide table returns focus to the table delete control', async () => {
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([buildDestination({ name: 'ops_ntfy' })]),
    });
    await renderSection(client);
    await screen.findByText(strings.waitingEmpty);

    await chooseRowAction({ user, row: 'ops_ntfy', name: 'Delete ops_ntfy' });
    await user.click(screen.getByRole('button', { name: cancelNamed('Delete ops_ntfy') }));

    expect(client.deleteDestination).not.toHaveBeenCalled();
    expect(await findRowKebab('ops_ntfy')).toHaveFocus();
  });

  it('gives the Waiting list and the table the identical notice for the same row', async () => {
    const user = userEvent.setup();
    const row = buildPending('ops_discord', { waitingCount: 5 });
    const client = buildClient({ listDestinations: vi.fn().mockResolvedValue([row]) });
    await renderSection(client);
    await findWaitingRegion();

    await user.click(waitingButton({ name: 'Delete ops_discord' }));
    const fromWaiting = screen.getByRole('dialog').textContent;
    await user.click(screen.getByRole('button', { name: cancelNamed('Delete ops_discord') }));
    await chooseRowAction({ user, row: 'ops_discord', name: 'Delete ops_discord' });
    const fromTable = screen.getByRole('dialog').textContent;

    expect(fromWaiting).toBe(fromTable);
    const notice = deleteConfirmNotice(row);
    expect(notice).toBeDefined();
    expect(fromWaiting).toContain(notice);
    // The owner note leads, then the count.
    expect(deleteConfirmNotice(row)).toBe(
      `${strings.ownerManagedNote({ appId: 'chores' })} ${strings.deleteWaitingNotice({ count: 5 })}`,
    );
  });

  it('leads with the form-specific delete note, then the waiting notice, on both surfaces', async () => {
    const user = userEvent.setup();
    const row = buildPending('ops_discord', {
      waitingCount: 3,
      ownerKind: 'app',
      ownerAppId: 'chores',
      manifestForm: 'runtime',
    });
    const client = buildClient({ listDestinations: vi.fn().mockResolvedValue([row]) });
    await renderSection(client);
    await findWaitingRegion();

    const expected = `${strings.ownerManagedRuntimeDeleteNote({ appId: 'chores' })} ${strings.deleteWaitingNotice({ count: 3 })}`;
    expect(deleteConfirmNotice(row)).toBe(expected);

    await user.click(waitingButton({ name: 'Delete ops_discord' }));
    expect(screen.getByRole('dialog').textContent).toContain(expected);
    await user.click(screen.getByRole('button', { name: cancelNamed('Delete ops_discord') }));
    await chooseRowAction({ user, row: 'ops_discord', name: 'Delete ops_discord' });
    expect(screen.getByRole('dialog').textContent).toContain(expected);
  });

  it('keeps today delete note for an app row with an unknown form', () => {
    const row = buildPending('ops_discord', {
      waitingCount: 0,
      ownerKind: 'app',
      ownerAppId: 'chores',
      manifestForm: null,
    });
    expect(deleteConfirmNotice(row)).toBe(strings.ownerManagedNote({ appId: 'chores' }));
  });

  it('omits the About text and the status count when nothing is waiting', async () => {
    const user = userEvent.setup();
    const row = buildPending('ops_discord', { waitingCount: 0 });
    const client = buildDeleteClient({ before: [row], after: [] });
    await renderSection(client);
    await findWaitingRegion();

    await user.click(waitingButton({ name: 'Delete ops_discord' }));
    expect(screen.getByRole('dialog')).not.toHaveTextContent('About');
    await user.click(screen.getByRole('button', { name: 'Confirm delete ops_discord' }));

    expect(
      await screen.findByText(strings.destinationDeleted({ name: 'ops_discord' })),
    ).toBeVisible();
    expect(screen.queryByText(/about 0/i)).toBeNull();
  });
});

describe('delete errors are keyed by origin', () => {
  const inUse = () => new ApiError({ status: 409, message: 'destination is in use' });

  it.each([{ layout: 'wide' }, { layout: 'compact' }])(
    'shows a Waiting-list delete 409 once, in the Waiting row only ($layout)',
    async ({ layout }) => {
      setCompactViewport(layout === 'compact');
      const user = userEvent.setup();
      const client = buildClient({
        listDestinations: vi.fn().mockResolvedValue([buildPending('ops_discord')]),
        deleteDestination: vi.fn().mockRejectedValue(inUse()),
      });
      await renderSection(client);
      await findWaitingRegion();

      if (layout === 'wide') {
        await user.click(waitingButton({ name: 'Delete ops_discord' }));
      } else {
        await chooseRowAction({
          user,
          row: waitingKebabName('ops_discord'),
          name: 'Delete ops_discord',
        });
      }
      await user.click(screen.getByRole('button', { name: 'Confirm delete ops_discord' }));

      await waitFor(() => expect(screen.getAllByRole('alert')).toHaveLength(1));
      expect(within(waitingRegion()).getByRole('alert')).toHaveTextContent('destination is in use');
      expect(within(tableRegion()).queryByRole('alert')).toBeNull();
    },
  );

  it.each([{ layout: 'wide' }, { layout: 'compact' }])(
    'shows a table delete 409 once, in the table row only ($layout)',
    async ({ layout }) => {
      setCompactViewport(layout === 'compact');
      const user = userEvent.setup();
      const client = buildClient({
        listDestinations: vi.fn().mockResolvedValue([buildPending('ops_discord')]),
        deleteDestination: vi.fn().mockRejectedValue(inUse()),
      });
      await renderSection(client);
      await findWaitingRegion();

      await chooseRowAction({ user, row: 'ops_discord', name: 'Delete ops_discord' });
      await user.click(screen.getByRole('button', { name: 'Confirm delete ops_discord' }));

      await waitFor(() => expect(screen.getAllByRole('alert')).toHaveLength(1));
      expect(within(tableRegion()).getByRole('alert')).toHaveTextContent('destination is in use');
      expect(within(waitingRegion()).queryByRole('alert')).toBeNull();
    },
  );

  it('clears the waiting error at the start of a retry and leaves neither key after success', async () => {
    const user = userEvent.setup();
    const row = buildPending('ops_discord');
    let finishRetry: () => void = () => undefined;
    const retry = vi
      .fn()
      .mockRejectedValueOnce(inUse())
      .mockReturnValue(
        new Promise<void>((resolve) => {
          finishRetry = resolve;
        }),
      );
    const client = buildDeleteClient({
      before: [row],
      after: [],
      overrides: { deleteDestination: retry },
    });
    await renderSection(client);
    await findWaitingRegion();

    await user.click(waitingButton({ name: 'Delete ops_discord' }));
    await user.click(screen.getByRole('button', { name: 'Confirm delete ops_discord' }));
    await waitFor(() => expect(screen.getAllByRole('alert')).toHaveLength(1));

    await user.click(waitingButton({ name: 'Delete ops_discord' }));
    await user.click(screen.getByRole('button', { name: 'Confirm delete ops_discord' }));

    await waitFor(() => expect(retry).toHaveBeenCalledTimes(2));
    // Cleared while the retry is still in flight, not only on success.
    expect(screen.queryByRole('alert')).toBeNull();
    finishRetry();
    expect(await screen.findByText(strings.destinationsEmpty)).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText('destination is in use')).toBeNull();
  });

  it('clears a table-origin 409 when the delete is retried from the Waiting list', async () => {
    const user = userEvent.setup();
    const row = buildPending('ops_discord');
    const retry = vi.fn().mockRejectedValueOnce(inUse()).mockResolvedValue(undefined);
    const client = buildDeleteClient({
      before: [row],
      after: [],
      overrides: { deleteDestination: retry },
    });
    await renderSection(client);
    await findWaitingRegion();

    await chooseRowAction({ user, row: 'ops_discord', name: 'Delete ops_discord' });
    await user.click(screen.getByRole('button', { name: 'Confirm delete ops_discord' }));
    await waitFor(() => expect(within(tableRegion()).getAllByRole('alert')).toHaveLength(1));

    await user.click(waitingButton({ name: 'Delete ops_discord' }));
    await user.click(screen.getByRole('button', { name: 'Confirm delete ops_discord' }));

    expect(await screen.findByText(strings.destinationsEmpty)).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('focus and status after a delete', () => {
  it('from the Waiting list: neighbour row, then the Waiting heading, with a polite status', async () => {
    const user = userEvent.setup();
    const first = buildPending('first_one', {
      waitingCount: 2,
      oldestWaitingAt: '2026-10-01T00:00:00Z',
    });
    const second = buildPending('second_one', {
      waitingCount: 1,
      oldestWaitingAt: '2026-10-02T00:00:00Z',
    });
    const other = buildDestination({ name: 'ops_ntfy' });
    const client = buildClient({
      listDestinations: vi
        .fn()
        .mockResolvedValueOnce([first, second, other])
        .mockResolvedValueOnce([second, other])
        .mockResolvedValue([other]),
    });
    await renderSection(client);
    await findWaitingRegion();

    await user.click(waitingButton({ name: 'Delete first_one' }));
    await user.click(screen.getByRole('button', { name: 'Confirm delete first_one' }));
    await waitFor(() =>
      expect(politeStatus()).toHaveTextContent(
        strings.destinationDeletedDiscarded({ name: 'first_one', count: 2 }),
      ),
    );
    await waitFor(() => expect(waitingButton({ name: 'Set URL for second_one' })).toHaveFocus());

    await user.click(waitingButton({ name: 'Delete second_one' }));
    await user.click(screen.getByRole('button', { name: 'Confirm delete second_one' }));
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: strings.waitingHeading })).toHaveFocus(),
    );
    expect(await screen.findByText(strings.waitingEmpty)).toBeVisible();
    expect(politeStatus()).toHaveTextContent(
      strings.destinationDeletedDiscarded({ name: 'second_one', count: 1 }),
    );
  });

  it('from the compact Waiting kebab: confirmed delete writes the status and focuses the neighbour kebab', async () => {
    setCompactViewport(true);
    const user = userEvent.setup();
    const first = buildPending('first_one', {
      waitingCount: 2,
      oldestWaitingAt: '2026-10-01T00:00:00Z',
    });
    const second = buildPending('second_one', { oldestWaitingAt: '2026-10-02T00:00:00Z' });
    const client = buildDeleteClient({ before: [first, second], after: [second] });
    await renderSection(client);
    await findWaitingRegion();

    await chooseRowAction({
      user,
      row: waitingKebabName('first_one'),
      name: 'Delete first_one',
    });
    await user.click(screen.getByRole('button', { name: 'Confirm delete first_one' }));

    await waitFor(() =>
      expect(politeStatus()).toHaveTextContent(
        strings.destinationDeletedDiscarded({ name: 'first_one', count: 2 }),
      ),
    );
    expect(client.deleteDestination).toHaveBeenCalledWith({ name: 'first_one' });
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: `Actions for ${waitingKebabName('second_one')}` }),
      ).toHaveFocus(),
    );
  });

  it('falls back to the neighbour delete control when it has no Set URL control', async () => {
    const user = userEvent.setup();
    const first = buildPending('first_one', { oldestWaitingAt: '2026-10-01T00:00:00Z' });
    const second = buildPending('second_one', {
      type: 'ntfy',
      config: { topic: 'family_alerts' },
      oldestWaitingAt: '2026-10-02T00:00:00Z',
    });
    const client = buildDeleteClient({ before: [first, second], after: [second] });
    await renderSection(client);
    await findWaitingRegion();
    expect(
      within(waitingRegion()).queryByRole('button', { name: 'Set URL for second_one' }),
    ).toBeNull();

    await user.click(waitingButton({ name: 'Delete first_one' }));
    await user.click(screen.getByRole('button', { name: 'Confirm delete first_one' }));

    await waitFor(() => expect(waitingButton({ name: 'Delete second_one' })).toHaveFocus());
  });

  it('prefers the previous waiting row when the deleted one is last', async () => {
    const user = userEvent.setup();
    const first = buildPending('first_one', { oldestWaitingAt: '2026-10-01T00:00:00Z' });
    const second = buildPending('second_one', { oldestWaitingAt: '2026-10-02T00:00:00Z' });
    const client = buildDeleteClient({ before: [first, second], after: [first] });
    await renderSection(client);
    await findWaitingRegion();

    await user.click(waitingButton({ name: 'Delete second_one' }));
    await user.click(screen.getByRole('button', { name: 'Confirm delete second_one' }));

    await waitFor(() => expect(waitingButton({ name: 'Set URL for first_one' })).toHaveFocus());
  });

  it('deleting the only destination from the Waiting list focuses the Destinations heading', async () => {
    const user = userEvent.setup();
    const client = buildDeleteClient({ before: [buildPending('ops_discord')], after: [] });
    await renderSection(client);
    await findWaitingRegion();

    await user.click(waitingButton({ name: 'Delete ops_discord' }));
    await user.click(screen.getByRole('button', { name: 'Confirm delete ops_discord' }));

    await waitFor(() =>
      expect(screen.getByRole('heading', { name: strings.destinationsHeading })).toHaveFocus(),
    );
    expect(await screen.findByText(strings.destinationsEmpty)).toBeVisible();
    expect(screen.queryByRole('heading', { name: strings.waitingHeading })).toBeNull();
    // Exactly the initial load and the one reload; no request fires from a later row mount.
    expect(client.listDestinations).toHaveBeenCalledTimes(2);
    expect(client.getDestination).not.toHaveBeenCalled();
  });

  it('from the table keeps its existing focus rule and writes the same approximate status', async () => {
    const user = userEvent.setup();
    const pending = buildPending('a_pending', { waitingCount: 3 });
    const other = buildDestination({ name: 'b_other' });
    const client = buildDeleteClient({ before: [pending, other], after: [other] });
    await renderSection(client);
    await findWaitingRegion();

    await chooseRowAction({ user, row: 'a_pending', name: 'Delete a_pending' });
    await user.click(screen.getByRole('button', { name: 'Confirm delete a_pending' }));

    await waitFor(() =>
      expect(politeStatus()).toHaveTextContent(
        strings.destinationDeletedDiscarded({ name: 'a_pending', count: 3 }),
      ),
    );
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Actions for b_other' })).toHaveFocus(),
    );
  });

  it('keeps both surfaces working after one of two pending rows is deleted from the table', async () => {
    const user = userEvent.setup();
    const first = buildPending('a_pending', { oldestWaitingAt: '2026-10-01T00:00:00Z' });
    const second = buildPending('b_pending', { oldestWaitingAt: '2026-10-02T00:00:00Z' });
    const client = buildDeleteClient({ before: [first, second], after: [second] });
    await renderSection(client);
    await findWaitingRegion();

    await chooseRowAction({ user, row: 'a_pending', name: 'Delete a_pending' });
    await user.click(screen.getByRole('button', { name: 'Confirm delete a_pending' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Actions for b_pending' })).toHaveFocus(),
    );

    // The Waiting list's own key still works for the remaining row.
    await user.click(waitingButton({ name: 'Delete b_pending' }));
    await user.click(screen.getByRole('button', { name: cancelNamed('Delete b_pending') }));
    expect(waitingButton({ name: 'Delete b_pending' })).toHaveFocus();

    // And so does the table's.
    await chooseRowAction({ user, row: 'b_pending', name: 'Delete b_pending' });
    await user.click(screen.getByRole('button', { name: cancelNamed('Delete b_pending') }));
    expect(await findRowKebab('b_pending')).toHaveFocus();
  });
});

describe('fill from the Waiting list', () => {
  it('removes the row from the Waiting list and focuses the table row', async () => {
    const user = userEvent.setup();
    const row = buildPending('ops_discord', { waitingCount: 2 });
    const other = buildDestination({ name: 'ops_ntfy' });
    const filled = {
      ...row,
      pending: false,
      state: 'active' as const,
      filledBy: 'operator' as const,
    };
    const client = buildClient({
      listDestinations: vi
        .fn()
        .mockResolvedValueOnce([row, other])
        .mockResolvedValue([filled, other]),
      getDestination: vi.fn().mockResolvedValue(row),
      updateDestination: vi.fn().mockResolvedValue(filled),
    });
    await renderSection(client);
    await findWaitingRegion();

    await user.click(waitingButton({ name: 'Set URL for ops_discord' }));
    await user.click(screen.getByLabelText(strings.destDiscordUrlLabel));
    await user.paste(FILL_URL);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));

    expect(
      await screen.findByText(strings.fillStatusActive({ name: 'ops_discord' })),
    ).toBeVisible();
    expect(await screen.findByText(strings.waitingEmpty)).toBeVisible();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Actions for ops_discord' })).toHaveFocus(),
    );
  });

  it('Cancel, Escape and an error all return focus to the Waiting Set URL button', async () => {
    const user = userEvent.setup();
    const row = buildPending('ops_discord');
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([row]),
      getDestination: vi.fn().mockResolvedValue(row),
      updateDestination: vi
        .fn()
        .mockRejectedValue(new ApiError({ status: 400, message: 'bad webhook' })),
    });
    await renderSection(client);
    await findWaitingRegion();

    await user.click(waitingButton({ name: 'Set URL for ops_discord' }));
    await user.click(screen.getByRole('button', { name: strings.cancelAction }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(waitingButton({ name: 'Set URL for ops_discord' })).toHaveFocus();

    await user.click(waitingButton({ name: 'Set URL for ops_discord' }));
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(waitingButton({ name: 'Set URL for ops_discord' })).toHaveFocus();

    await user.click(waitingButton({ name: 'Set URL for ops_discord' }));
    await user.click(screen.getByLabelText(strings.destDiscordUrlLabel));
    await user.paste(FILL_URL);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    expect(await screen.findByText('bad webhook')).toBeVisible();
    await user.click(screen.getByRole('button', { name: strings.cancelAction }));
    // The typed URL is kept, so closing asks before discarding it.
    await user.click(screen.getByRole('button', { name: strings.discardChanges }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(waitingButton({ name: 'Set URL for ops_discord' })).toHaveFocus();
  });

  it('lands on the Waiting heading when the post-save reload fails', async () => {
    const user = userEvent.setup();
    const row = buildPending('ops_discord');
    const client = buildClient({
      listDestinations: vi
        .fn()
        .mockResolvedValueOnce([row])
        .mockRejectedValue(new ApiError({ status: 500, message: 'list failed' })),
      getDestination: vi.fn().mockResolvedValue(row),
      updateDestination: vi.fn().mockResolvedValue({ ...row, pending: false }),
    });
    await renderSection(client);
    await findWaitingRegion();

    await user.click(waitingButton({ name: 'Set URL for ops_discord' }));
    await user.click(screen.getByLabelText(strings.destDiscordUrlLabel));
    await user.paste(FILL_URL);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));

    expect(
      await screen.findByText(strings.fillStatusRefreshFailed({ name: 'ops_discord' })),
    ).toBeVisible();
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: strings.waitingHeading })).toHaveFocus(),
    );
    expect(screen.getByRole('button', { name: 'Actions for ops_discord' })).not.toHaveFocus();
  });

  it('Cancel from a fill opened in the compact Waiting kebab focuses that kebab', async () => {
    setCompactViewport(true);
    const user = userEvent.setup();
    const row = buildPending('ops_discord');
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([row]),
      getDestination: vi.fn().mockResolvedValue(row),
    });
    await renderSection(client);
    await findWaitingRegion();

    await chooseRowAction({
      user,
      row: waitingKebabName('ops_discord'),
      name: 'Set URL for ops_discord',
    });
    await user.click(screen.getByRole('button', { name: strings.cancelAction }));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(await findRowKebab(waitingKebabName('ops_discord'))).toHaveFocus();
  });
});
