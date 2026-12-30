import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../api/client';
import type {
  DeliveryApiClient,
  ReminderGroup,
  ReminderItem,
  ReminderPage,
  ReminderPreference,
  ReminderSummary,
} from '../api/deliveryClient';
import type { KnownApps } from '../knownApps';
import { strings } from '../strings';
import { Reminders } from './Reminders';
import { noteAnnouncement } from './reminderNote';

afterEach(() => {
  cleanup();
});

const KNOWN_APPS: KnownApps = {
  status: 'ready',
  options: [
    { appId: 'chores4irl', displayName: 'Chores' },
    { appId: 'urls4irl', displayName: null },
  ],
};

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  let reject: (reason: unknown) => void = () => undefined;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

type ListMock = ReturnType<typeof vi.fn>;

function summaryOf(overrides: Partial<ReminderSummary> = {}): ReminderSummary {
  return {
    appId: 'chores4irl',
    catalogExists: true,
    settings: {
      paused: false,
      capOverride: null,
      effectiveCap: 100,
      capSource: 'catalog',
      capBounds: null,
    },
    loop: { enabled: true, lastRunAt: '2026-12-29T14:02:30Z', stale: false },
    counts: { groups: 3, items: 41, preferences: 7 },
    fallbacks: { windowDays: 7, byPerson: {} },
    ...overrides,
  };
}

function page<T>(rows: T[], nextCursor: string | null = null): ReminderPage<T> {
  return { rows, nextCursor };
}

function group(index: number): ReminderGroup {
  return {
    groupKey: `g${index}`,
    label: `Group ${index}`,
    zone: 'America/Denver',
    members: ['m1', 'm2'],
    destinations: [{ destinationId: 1, name: 'House ntfy', status: 'active' }],
  };
}

function item(index: number): ReminderItem {
  return {
    itemId: `i${index}`,
    type: 'chore_due',
    groupKey: 'g1',
    label: `Item ${index}`,
    url: null,
    actor: null,
    audience: [],
    zone: 'America/Denver',
    stageEpoch: 1,
    expiresAt: '2026-12-31T18:00:00Z',
    stages: [{ stage: 'due_soon', at: '2026-12-30T18:00:00Z' }],
  };
}

function hash(index: number): string {
  return `abcdefgh${String(index).padStart(8, '2')}`;
}

function preference(index: number): ReminderPreference {
  return {
    personHash: hash(index),
    zone: null,
    enabled: true,
    types: [{ type: 'chore_due', enabled: null, routing: null, personalDestinationId: null }],
    mutedItems: [],
  };
}

interface ListCase {
  title: string;
  noun: string;
  mock: 'listReminderGroups' | 'listReminderItems' | 'listReminderPreferences';
  label: (index: number) => string;
  make: (index: number) => unknown;
  empty: string;
}

const LIST_CASES: ListCase[] = [
  {
    title: 'Groups',
    noun: 'groups',
    mock: 'listReminderGroups',
    label: (index) => `Group ${index}`,
    make: group,
    empty: strings.remindersNoGroups,
  },
  {
    title: 'Items',
    noun: 'items',
    mock: 'listReminderItems',
    label: (index) => `Item ${index}`,
    make: item,
    empty: strings.remindersNoItems,
  },
  {
    title: 'Preferences',
    noun: 'people',
    mock: 'listReminderPreferences',
    label: (index) => hash(index),
    make: preference,
    empty: strings.remindersNoPreferences,
  },
];

interface Mocks {
  summary: ListMock;
  groups: ListMock;
  items: ListMock;
  preferences: ListMock;
}

function makeMocks(): Mocks {
  return {
    summary: vi.fn().mockResolvedValue(summaryOf()),
    groups: vi.fn().mockResolvedValue(page([group(1), group(2), group(3)])),
    items: vi.fn().mockResolvedValue(page([item(1), item(2)])),
    preferences: vi.fn().mockResolvedValue(page([preference(1), preference(2)])),
  };
}

function mockOf({ mocks, listCase }: { mocks: Mocks; listCase: ListCase }): ListMock {
  if (listCase.mock === 'listReminderGroups') {
    return mocks.groups;
  }
  return listCase.mock === 'listReminderItems' ? mocks.items : mocks.preferences;
}

async function setup(mocks: Mocks = makeMocks()) {
  const client = {
    getRemindersSummary: mocks.summary,
    listReminderGroups: mocks.groups,
    listReminderItems: mocks.items,
    listReminderPreferences: mocks.preferences,
    listReminderFires: vi.fn().mockResolvedValue(page([])),
  } as unknown as DeliveryApiClient;
  const user = userEvent.setup();
  render(<Reminders client={client} knownApps={KNOWN_APPS} />);
  await user.selectOptions(screen.getByLabelText(strings.remindersAppLabel), 'chores4irl');
  await screen.findByRole('heading', { name: 'Groups', level: 3 });
  return { user, mocks };
}

function listOf(title: string): HTMLElement {
  return screen.getByRole('heading', { name: title, level: 3 }).closest('.reminders__list')!;
}

function noteOf(title: string): HTMLElement {
  return listOf(title).querySelector('.reminders__note')!;
}

function loadMoreButton(title: string, noun: string): HTMLElement {
  return within(listOf(title)).getByRole('button', {
    name: strings.remindersLoadMore({ noun }),
  });
}

function retryIn(title: string): HTMLElement {
  return within(listOf(title)).getByRole('button', { name: strings.remindersRetry });
}

function refreshButton(): HTMLElement {
  return screen.getByRole('button', { name: strings.remindersRefresh });
}

async function settled() {
  await act(async () => {
    await Promise.resolve();
  });
}

const GROUPS_PAGE_ONE = page([group(1), group(2)], 'c1');

describe('Reminders lists rendering', () => {
  it.each(LIST_CASES)('$title shows the empty copy when it has no rows', async (listCase) => {
    const mocks = makeMocks();
    mockOf({ mocks, listCase }).mockResolvedValue(page([]));
    await setup(mocks);
    await waitFor(() =>
      expect(within(listOf(listCase.title)).getByText(listCase.empty)).toBeInTheDocument(),
    );
    expect(within(listOf(listCase.title)).queryByRole('table')).toBeNull();
  });

  it('renders each table with a caption, column headers and the scroll wrapper', async () => {
    await setup();
    const groupsList = listOf('Groups');
    await within(groupsList).findByText('Group 1');
    const table = within(groupsList).getByRole('table', { name: 'Groups' });
    expect(within(table).getAllByRole('columnheader')).toHaveLength(4);
    const scroll = groupsList.querySelector('.admin-table__scroll')!;
    expect(scroll).toHaveAttribute('tabindex', '0');
    expect(within(groupsList).getAllByText('active')).toHaveLength(3);
  });

  it('a page shorter than the limit with a cursor still shows Load more', async () => {
    const mocks = makeMocks();
    mocks.groups.mockResolvedValue(GROUPS_PAGE_ONE);
    await setup(mocks);
    await within(listOf('Groups')).findByText('Group 1');
    expect(loadMoreButton('Groups', 'groups')).toBeInTheDocument();
    expect(within(listOf('Items')).queryByRole('button', { name: /Load more/ })).toBeNull();
  });

  it('shows the fallback window in the header and 0 for people not in byPerson', async () => {
    const mocks = makeMocks();
    mocks.summary.mockResolvedValue(
      summaryOf({ fallbacks: { windowDays: 7, byPerson: { [hash(1)]: 3 } } }),
    );
    await setup(mocks);
    const list = listOf('Preferences');
    await within(list).findByText(hash(1));
    expect(
      within(list).getByRole('columnheader', { name: 'Ntfy fallbacks (last 7 days)' }),
    ).toBeInTheDocument();
    const rows = within(list).getAllByRole('row').slice(1);
    expect(within(rows[0]).getAllByRole('cell')[4]).toHaveTextContent('3');
    expect(within(rows[1]).getAllByRole('cell')[4]).toHaveTextContent('0');
    expect(within(rows[0]).getAllByRole('cell')[3]).toHaveTextContent('chore_due: default');
  });

  it('an app switch during an in-flight page never shows the old app rows', async () => {
    const mocks = makeMocks();
    const oldPage = deferred<ReminderPage<ReminderGroup>>();
    mocks.groups.mockReturnValueOnce(oldPage.promise);
    const { user } = await setup(mocks);
    mocks.groups.mockResolvedValueOnce(page([group(9)]));
    await user.selectOptions(screen.getByLabelText(strings.remindersAppLabel), 'urls4irl');
    await within(listOf('Groups')).findByText('Group 9');
    await act(async () => {
      oldPage.resolve(page([group(1)]));
      await oldPage.promise;
    });
    expect(screen.queryByText('Group 1')).toBeNull();
  });
});

describe('Reminders lists items stage detail', () => {
  it('opens and closes from the keyboard with aria-expanded and keeps the state across Load more', async () => {
    const mocks = makeMocks();
    mocks.items.mockResolvedValueOnce(page([item(1), item(2)], 'c1'));
    const { user } = await setup(mocks);
    const list = listOf('Items');
    const toggle = await within(list).findByRole('button', {
      name: strings.showReminderStages({ label: 'Item 1' }),
    });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    act(() => toggle.focus());
    await user.keyboard('{Enter}');
    const open = within(list).getByRole('button', {
      name: strings.hideReminderStages({ label: 'Item 1' }),
    });
    expect(open).toHaveAttribute('aria-expanded', 'true');
    expect(within(list).getByRole('table', { name: 'Stages for Item 1' })).toBeInTheDocument();
    expect(within(list).getByText('due_soon')).toBeInTheDocument();
    mocks.items.mockResolvedValueOnce(page([item(3)]));
    await user.click(loadMoreButton('Items', 'items'));
    await within(list).findByText('Item 3');
    expect(within(list).getByRole('table', { name: 'Stages for Item 1' })).toBeInTheDocument();
    act(() => open.focus());
    await user.keyboard(' ');
    expect(
      within(list).getByRole('button', { name: strings.showReminderStages({ label: 'Item 1' }) }),
    ).toHaveAttribute('aria-expanded', 'false');
    expect(within(list).queryByRole('table', { name: 'Stages for Item 1' })).toBeNull();
  });
});

describe('Reminders lists Load more', () => {
  it('sends the cursor, appends, and reads showing N of M', async () => {
    const mocks = makeMocks();
    mocks.groups.mockResolvedValueOnce(GROUPS_PAGE_ONE);
    const { user } = await setup(mocks);
    await within(listOf('Groups')).findByText('Group 2');
    await waitFor(() =>
      expect(noteOf('Groups')).toHaveTextContent(
        strings.remindersShowingOf({ shown: 2, total: 3, noun: 'groups' }),
      ),
    );
    mocks.groups.mockResolvedValueOnce(page([group(3)], 'c2'));
    await user.click(loadMoreButton('Groups', 'groups'));
    await within(listOf('Groups')).findByText('Group 3');
    expect(mocks.groups).toHaveBeenLastCalledWith({ appId: 'chores4irl', cursor: 'c1', limit: 25 });
    expect(
      within(listOf('Groups'))
        .getAllByRole('row')
        .map((row) => row.textContent),
    ).toHaveLength(4);
    expect(noteOf('Groups')).toHaveTextContent(
      strings.remindersLoadedMore({ added: 1, noun: 'groups', shown: 3, total: 3 }),
    );
    expect(noteOf('Groups')).toHaveAttribute('aria-live', 'polite');
  });

  it('never reads a total below the rows shown (26 loaded against a count of 25)', async () => {
    const mocks = makeMocks();
    mocks.summary.mockResolvedValue(
      summaryOf({ counts: { groups: 25, items: 0, preferences: 0 } }),
    );
    mocks.groups.mockResolvedValueOnce(page([group(1)], 'c1'));
    const { user } = await setup(mocks);
    await within(listOf('Groups')).findByText('Group 1');
    mocks.groups.mockResolvedValueOnce(
      page(
        Array.from({ length: 25 }, (_, index) => group(index + 2)),
        null,
      ),
    );
    await user.click(loadMoreButton('Groups', 'groups'));
    await waitFor(() =>
      expect(noteOf('Groups')).toHaveTextContent(
        strings.remindersLoadedMore({ added: 25, noun: 'groups', shown: 26, total: 26 }),
      ),
    );
  });

  it('moves focus to the note on the last page with the live region off', async () => {
    const mocks = makeMocks();
    mocks.groups.mockResolvedValueOnce(GROUPS_PAGE_ONE);
    const { user } = await setup(mocks);
    await within(listOf('Groups')).findByText('Group 2');
    mocks.groups.mockResolvedValueOnce(page([group(3)]));
    await user.click(loadMoreButton('Groups', 'groups'));
    await within(listOf('Groups')).findByText('Group 3');
    expect(within(listOf('Groups')).queryByRole('button', { name: /Load more/ })).toBeNull();
    await waitFor(() => expect(noteOf('Groups')).toHaveFocus());
    expect(noteOf('Groups')).toHaveAttribute('aria-live', 'off');
  });

  it('is inert while in flight: aria-disabled, aria-busy, a second click sends nothing, focus stays', async () => {
    const mocks = makeMocks();
    mocks.groups.mockResolvedValueOnce(GROUPS_PAGE_ONE);
    const { user } = await setup(mocks);
    await within(listOf('Groups')).findByText('Group 2');
    const more = deferred<ReminderPage<ReminderGroup>>();
    mocks.groups.mockReturnValueOnce(more.promise);
    const button = loadMoreButton('Groups', 'groups');
    await user.click(button);
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveAttribute('aria-busy', 'true');
    expect(button).not.toBeDisabled();
    const calls = mocks.groups.mock.calls.length;
    await user.click(button);
    expect(mocks.groups.mock.calls.length).toBe(calls);
    expect(button).toHaveFocus();
    await act(async () => {
      more.resolve(page([group(3)], 'c2'));
      await more.promise;
    });
    expect(loadMoreButton('Groups', 'groups')).toHaveFocus();
    expect(loadMoreButton('Groups', 'groups')).not.toHaveAttribute('aria-disabled');
  });
});

describe('Reminders lists failures and Retry', () => {
  it('one list rejecting shows its own alert while the others render, and Retry re-requests only it', async () => {
    const mocks = makeMocks();
    mocks.items.mockRejectedValueOnce(new Error('boom'));
    const { user } = await setup(mocks);
    const itemsList = listOf('Items');
    await within(itemsList).findByRole('alert');
    expect(within(itemsList).getByRole('alert')).toHaveTextContent(
      strings.remindersListFailed({ noun: 'items' }),
    );
    expect(within(itemsList).queryByRole('table')).toBeNull();
    await within(listOf('Groups')).findByText('Group 1');
    await within(listOf('Preferences')).findByText(hash(1));
    await user.click(retryIn('Items'));
    await within(listOf('Items')).findByText('Item 1');
    expect(mocks.items).toHaveBeenCalledTimes(2);
    expect(mocks.groups).toHaveBeenCalledTimes(1);
    expect(mocks.preferences).toHaveBeenCalledTimes(1);
  });

  it('a list 404 shows the generic list failure', async () => {
    const mocks = makeMocks();
    mocks.items.mockRejectedValueOnce(
      new ApiError({ status: 404, message: 'unknown app', code: 'unknown_app' }),
    );
    await setup(mocks);
    const alert = await within(listOf('Items')).findByRole('alert');
    expect(alert).toHaveTextContent(strings.remindersListFailed({ noun: 'items' }));
  });

  it('a rejected Load more keeps the rows, shows its own copy, and Retry sends the same cursor', async () => {
    const mocks = makeMocks();
    mocks.groups.mockResolvedValueOnce(GROUPS_PAGE_ONE);
    const { user } = await setup(mocks);
    await within(listOf('Groups')).findByText('Group 2');
    mocks.groups.mockRejectedValueOnce(new Error('boom'));
    await user.click(loadMoreButton('Groups', 'groups'));
    const alert = await within(listOf('Groups')).findByRole('alert');
    expect(alert).toHaveTextContent(strings.remindersListLoadMoreFailed({ noun: 'groups' }));
    expect(within(listOf('Groups')).getByText('Group 2')).toBeInTheDocument();
    expect(noteOf('Groups')).toHaveTextContent(
      strings.remindersShowingOf({ shown: 2, total: 3, noun: 'groups' }),
    );
    expect(loadMoreButton('Groups', 'groups')).not.toHaveAttribute('aria-disabled');
    mocks.groups.mockResolvedValueOnce(page([group(3)]));
    await user.click(retryIn('Groups'));
    await within(listOf('Groups')).findByText('Group 3');
    expect(mocks.groups).toHaveBeenLastCalledWith({ appId: 'chores4irl', cursor: 'c1', limit: 25 });
    expect(within(listOf('Groups')).queryByRole('alert')).toBeNull();
  });

  it('Retry keeps focus while pending, then moves it to the note (no cursor left)', async () => {
    const mocks = makeMocks();
    mocks.groups.mockResolvedValueOnce(GROUPS_PAGE_ONE);
    const { user } = await setup(mocks);
    await within(listOf('Groups')).findByText('Group 2');
    mocks.groups.mockRejectedValueOnce(new Error('boom'));
    await user.click(loadMoreButton('Groups', 'groups'));
    await within(listOf('Groups')).findByRole('alert');
    const retried = deferred<ReminderPage<ReminderGroup>>();
    mocks.groups.mockReturnValueOnce(retried.promise);
    await user.click(retryIn('Groups'));
    const retry = retryIn('Groups');
    expect(retry).toHaveFocus();
    expect(retry).toHaveAttribute('aria-disabled', 'true');
    expect(retry).toHaveAttribute('aria-busy', 'true');
    expect(within(listOf('Groups')).getByRole('alert')).toHaveTextContent(
      strings.remindersListLoadMoreFailed({ noun: 'groups' }),
    );
    await act(async () => {
      retried.resolve(page([group(3)]));
      await retried.promise;
    });
    await waitFor(() => expect(noteOf('Groups')).toHaveFocus());
    expect(noteOf('Groups')).toHaveAttribute('aria-live', 'off');
  });

  it('Retry success moves focus to the note even when a cursor remains', async () => {
    const mocks = makeMocks();
    mocks.groups.mockResolvedValueOnce(GROUPS_PAGE_ONE);
    const { user } = await setup(mocks);
    await within(listOf('Groups')).findByText('Group 2');
    mocks.groups.mockRejectedValueOnce(new Error('boom'));
    await user.click(loadMoreButton('Groups', 'groups'));
    await within(listOf('Groups')).findByRole('alert');
    mocks.groups.mockResolvedValueOnce(page([group(3)], 'c2'));
    await user.click(retryIn('Groups'));
    await waitFor(() => expect(noteOf('Groups')).toHaveFocus());
    expect(loadMoreButton('Groups', 'groups')).toBeInTheDocument();
  });

  it('a failed first page: Retry keeps focus, then focuses the note, or the heading for an empty list', async () => {
    const mocks = makeMocks();
    mocks.groups.mockRejectedValueOnce(new Error('boom'));
    mocks.items.mockRejectedValueOnce(new Error('boom'));
    const { user } = await setup(mocks);
    await within(listOf('Groups')).findByRole('alert');
    await within(listOf('Items')).findByRole('alert');
    const groupsRetry = deferred<ReminderPage<ReminderGroup>>();
    mocks.groups.mockReturnValueOnce(groupsRetry.promise);
    await user.click(retryIn('Groups'));
    expect(retryIn('Groups')).toHaveFocus();
    await act(async () => {
      groupsRetry.resolve(page([group(1)]));
      await groupsRetry.promise;
    });
    await waitFor(() => expect(noteOf('Groups')).toHaveFocus());
    mocks.items.mockResolvedValueOnce(page([]));
    await user.click(retryIn('Items'));
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Items', level: 3 })).toHaveFocus(),
    );
    expect(within(listOf('Items')).getByText(strings.remindersNoItems)).toBeInTheDocument();
  });

  it('a second failure leaves the alert mounted and focus on Retry', async () => {
    const mocks = makeMocks();
    mocks.groups.mockRejectedValueOnce(new Error('boom'));
    const { user } = await setup(mocks);
    await within(listOf('Groups')).findByRole('alert');
    mocks.groups.mockRejectedValueOnce(new Error('again'));
    await user.click(retryIn('Groups'));
    await settled();
    expect(within(listOf('Groups')).getByRole('alert')).toBeInTheDocument();
    expect(retryIn('Groups')).toHaveFocus();
    expect(retryIn('Groups')).not.toHaveAttribute('aria-disabled');
  });
});

describe('Reminders lists Refresh', () => {
  it('reloads every list in place: old rows and expanded stages stay until the new page settles', async () => {
    const { user, mocks } = await setup();
    await within(listOf('Items')).findByText('Item 1');
    await user.click(
      within(listOf('Items')).getByRole('button', {
        name: strings.showReminderStages({ label: 'Item 1' }),
      }),
    );
    const groupsReload = deferred<ReminderPage<ReminderGroup>>();
    mocks.groups.mockReturnValueOnce(groupsReload.promise);
    await user.click(refreshButton());
    expect(mocks.groups).toHaveBeenCalledTimes(2);
    expect(mocks.items).toHaveBeenCalledTimes(2);
    expect(mocks.preferences).toHaveBeenCalledTimes(2);
    expect(within(listOf('Groups')).getByText('Group 1')).toBeInTheDocument();
    expect(within(listOf('Groups')).queryByText(/Loading/)).toBeNull();
    await act(async () => {
      groupsReload.resolve(page([group(7)]));
      await groupsReload.promise;
    });
    await within(listOf('Groups')).findByText('Group 7');
    expect(within(listOf('Groups')).queryByText('Group 1')).toBeNull();
    expect(
      within(listOf('Items')).getByRole('table', { name: 'Stages for Item 1' }),
    ).toBeInTheDocument();
  });

  it('a Refresh whose reload rejects keeps the stale rows with the alert, and Retry re-runs the reload', async () => {
    const { user, mocks } = await setup();
    await within(listOf('Groups')).findByText('Group 1');
    mocks.groups.mockRejectedValueOnce(new Error('boom'));
    await user.click(refreshButton());
    const alert = await within(listOf('Groups')).findByRole('alert');
    expect(alert).toHaveTextContent(strings.remindersListRefreshFailedStale({ noun: 'groups' }));
    expect(within(listOf('Groups')).getByText('Group 1')).toBeInTheDocument();
    mocks.groups.mockResolvedValueOnce(page([group(8)]));
    await user.click(retryIn('Groups'));
    await within(listOf('Groups')).findByText('Group 8');
    expect(mocks.groups).toHaveBeenLastCalledWith({
      appId: 'chores4irl',
      cursor: undefined,
      limit: 25,
    });
  });

  it('the alert copy is unchanged while retrying', async () => {
    const { user, mocks } = await setup();
    await within(listOf('Groups')).findByText('Group 1');
    mocks.groups.mockRejectedValueOnce(new Error('boom'));
    await user.click(refreshButton());
    await within(listOf('Groups')).findByRole('alert');
    mocks.groups.mockReturnValueOnce(deferred<ReminderPage<ReminderGroup>>().promise);
    await user.click(retryIn('Groups'));
    expect(within(listOf('Groups')).getByRole('alert')).toHaveTextContent(
      strings.remindersListRefreshFailedStale({ noun: 'groups' }),
    );
  });

  it.each(LIST_CASES)(
    '$title: Load more is inert while a Refresh reload is in flight',
    async (listCase) => {
      const mocks = makeMocks();
      const listMock = mockOf({ mocks, listCase });
      listMock.mockResolvedValueOnce(page([listCase.make(1), listCase.make(2)], 'c1'));
      const { user } = await setup(mocks);
      await within(listOf(listCase.title)).findByText(listCase.label(1));
      const reload = deferred<ReminderPage<unknown>>();
      listMock.mockReturnValueOnce(reload.promise);
      await user.click(refreshButton());
      const button = loadMoreButton(listCase.title, listCase.noun);
      expect(button).toHaveAttribute('aria-disabled', 'true');
      expect(button).toHaveAttribute('aria-busy', 'true');
      const calls = listMock.mock.calls.length;
      await user.click(button);
      expect(listMock.mock.calls.length).toBe(calls);
      await act(async () => {
        reload.resolve(page([listCase.make(9)], 'c2'));
        await reload.promise;
      });
      await within(listOf(listCase.title)).findByText(listCase.label(9));
      expect(within(listOf(listCase.title)).queryByText(listCase.label(1))).toBeNull();
    },
  );

  it('Load more is inert during a Retry, which still completes and clears the alert', async () => {
    const mocks = makeMocks();
    mocks.groups.mockResolvedValueOnce(GROUPS_PAGE_ONE);
    const { user } = await setup(mocks);
    await within(listOf('Groups')).findByText('Group 2');
    mocks.groups.mockRejectedValueOnce(new Error('boom'));
    await user.click(refreshButton());
    await within(listOf('Groups')).findByRole('alert');
    const retried = deferred<ReminderPage<ReminderGroup>>();
    mocks.groups.mockReturnValueOnce(retried.promise);
    await user.click(retryIn('Groups'));
    const calls = mocks.groups.mock.calls.length;
    await user.click(loadMoreButton('Groups', 'groups'));
    expect(mocks.groups.mock.calls.length).toBe(calls);
    await act(async () => {
      retried.resolve(page([group(5)]));
      await retried.promise;
    });
    await within(listOf('Groups')).findByText('Group 5');
    expect(within(listOf('Groups')).queryByRole('alert')).toBeNull();
  });

  it('after a failed Load more the button is active and a click re-sends that cursor', async () => {
    const mocks = makeMocks();
    mocks.groups.mockResolvedValueOnce(GROUPS_PAGE_ONE);
    const { user } = await setup(mocks);
    await within(listOf('Groups')).findByText('Group 2');
    mocks.groups.mockRejectedValueOnce(new Error('boom'));
    await user.click(loadMoreButton('Groups', 'groups'));
    await within(listOf('Groups')).findByRole('alert');
    mocks.groups.mockResolvedValueOnce(page([group(3)]));
    await user.click(loadMoreButton('Groups', 'groups'));
    await within(listOf('Groups')).findByText('Group 3');
    expect(mocks.groups).toHaveBeenLastCalledWith({ appId: 'chores4irl', cursor: 'c1', limit: 25 });
  });

  it('focus on Load more survives pressing Refresh', async () => {
    const mocks = makeMocks();
    mocks.groups.mockResolvedValueOnce(GROUPS_PAGE_ONE);
    await setup(mocks);
    await within(listOf('Groups')).findByText('Group 2');
    const button = loadMoreButton('Groups', 'groups');
    act(() => button.focus());
    mocks.groups.mockReturnValueOnce(deferred<ReminderPage<ReminderGroup>>().promise);
    act(() => refreshButton().click());
    expect(loadMoreButton('Groups', 'groups') === button).toBe(true);
    expect(button).toHaveFocus();
  });
});

describe('Reminders lists announcements', () => {
  it('the first-page settle on mount writes the note with the live region off', async () => {
    await setup();
    await waitFor(() =>
      expect(noteOf('Groups')).toHaveTextContent(
        strings.remindersShowingOf({ shown: 3, total: 3, noun: 'groups' }),
      ),
    );
    expect(noteOf('Groups')).toHaveAttribute('aria-live', 'off');
  });

  it.each([
    { name: 'summary settles first', summaryFirst: true },
    { name: 'list settles first', summaryFirst: false },
  ])(
    'a Refresh writes the note once after both halves settle ($name)',
    async ({ summaryFirst }) => {
      const { user, mocks } = await setup();
      await within(listOf('Groups')).findByText('Group 1');
      const note = noteOf('Groups');
      const records: MutationRecord[] = [];
      const observer = new MutationObserver((batch) => records.push(...batch));
      observer.observe(note, { childList: true, characterData: true, subtree: true });
      const summary = deferred<ReminderSummary>();
      const reload = deferred<ReminderPage<ReminderGroup>>();
      mocks.summary.mockReturnValueOnce(summary.promise);
      mocks.groups.mockReturnValueOnce(reload.promise);
      await user.click(refreshButton());
      const resolveSummary = async () =>
        act(async () => {
          summary.resolve(summaryOf({ counts: { groups: 5, items: 41, preferences: 7 } }));
          await summary.promise;
        });
      const resolveList = async () =>
        act(async () => {
          reload.resolve(page([group(1), group(2)]));
          await reload.promise;
        });
      if (summaryFirst) {
        await resolveSummary();
        expect(records).toHaveLength(0);
        await resolveList();
      } else {
        await resolveList();
        expect(records).toHaveLength(0);
        await resolveSummary();
      }
      await settled();
      observer.disconnect();
      expect(records).toHaveLength(1);
      expect(note).toHaveTextContent(
        strings.remindersShowingOf({ shown: 2, total: 5, noun: 'groups' }),
      );
      expect(note).toHaveAttribute('aria-live', 'polite');
    },
  );
});

describe('noteAnnouncement', () => {
  const base = {
    op: 'first',
    retried: false,
    added: 2,
    hasCursor: true,
    shown: 2,
    total: 3,
  } as const;

  it('stays silent on the first page and when focus moves to the note', () => {
    expect(noteAnnouncement({ ...base, noun: 'groups' }).live).toBe('off');
    const lastPage = noteAnnouncement({
      ...base,
      op: 'loadMore',
      hasCursor: false,
      noun: 'groups',
    });
    expect(lastPage).toMatchObject({ live: 'off', focusNote: true });
    const retried = noteAnnouncement({ ...base, op: 'loadMore', retried: true, noun: 'groups' });
    expect(retried).toMatchObject({ live: 'off', focusNote: true });
  });

  it('announces a Load more with a cursor left and a Refresh reload politely', () => {
    const more = noteAnnouncement({ ...base, op: 'loadMore', noun: 'groups' });
    expect(more).toMatchObject({ live: 'polite', focusNote: false });
    expect(more.text).toBe(
      strings.remindersLoadedMore({ added: 2, noun: 'groups', shown: 2, total: 3 }),
    );
    expect(noteAnnouncement({ ...base, op: 'reload', noun: 'groups' }).live).toBe('polite');
  });

  it('has no text for an empty list and focuses the heading on a Retry success', () => {
    const empty = noteAnnouncement({ ...base, shown: 0, total: 0, retried: true, noun: 'groups' });
    expect(empty).toEqual({ text: '', live: 'off', focusNote: true });
  });
});
