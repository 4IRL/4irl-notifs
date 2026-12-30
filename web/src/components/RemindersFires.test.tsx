import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../api/client';
import type {
  DeliveryApiClient,
  ListReminderFiresParams,
  ReminderFire,
  ReminderPage,
  ReminderSummary,
} from '../api/deliveryClient';
import type { KnownApps } from '../knownApps';
import { strings } from '../strings';
import { setCoarsePointer } from '../test-viewport';
import { Reminders } from './Reminders';
import { RemindersFires } from './RemindersFires';
import { normalizePerson, shouldWriteResult } from './remindersFiresFilters';

beforeEach(() => {
  vi.useFakeTimers();
  // Testing Library only drives fake timers when it sees a `jest` global with
  // advanceTimersByTime; without the shim every `await user.*` hangs on a real setTimeout(0).
  vi.stubGlobal('jest', {
    advanceTimersByTime: (milliseconds: number) => vi.advanceTimersByTime(milliseconds),
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const H1 = 'abcdefghabcdefgh';
const H2 = 'bbbbbbbbcccccccc';

function fire(overrides: Partial<ReminderFire> = {}): ReminderFire {
  return {
    status: 'sent',
    outcome: 'sent',
    reason: null,
    personHash: H1,
    destinationId: null,
    groupKey: null,
    type: 'chore_due',
    item: 'recycling_42',
    slotAt: '2026-12-29T15:00:00Z',
    zone: 'America/Los_Angeles',
    ...overrides,
  };
}

function page(rows: ReminderFire[], nextCursor: string | null = null): ReminderPage<ReminderFire> {
  return { rows, nextCursor };
}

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

async function settle(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

type FiresMock = ReturnType<typeof vi.fn>;

function paramsOfCall({
  mock,
  index,
}: {
  mock: FiresMock;
  index: number;
}): ListReminderFiresParams {
  return mock.mock.calls[index][0] as ListReminderFiresParams;
}

function clientOf(listReminderFires: FiresMock): DeliveryApiClient {
  return { listReminderFires } as unknown as DeliveryApiClient;
}

async function setup({
  fires = vi.fn().mockResolvedValue(page([fire({ item: 'item_a' }), fire({ item: 'item_b' })])),
}: { fires?: FiresMock } = {}) {
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  const view = render(
    <RemindersFires client={clientOf(fires)} appId="chores4irl" reloadToken={0} />,
  );
  await settle();
  return { user, fires, view };
}

function reasonSelect(): HTMLSelectElement {
  return screen.getByRole('combobox', { name: strings.remindersReasonFilterLabel });
}

function personInput(): HTMLInputElement {
  return screen.getByRole('textbox', { name: strings.remindersPersonFilterLabel });
}

function clearButton(): HTMLElement {
  return screen.getByRole('button', { name: strings.remindersClearPerson });
}

function loadMoreButton(): HTMLElement {
  return screen.getByRole('button', {
    name: strings.remindersLoadMore({ noun: strings.remindersNounFires }),
  });
}

function retryButton(): HTMLElement {
  return screen.getByRole('button', { name: strings.remindersRetry });
}

function resultText(): string {
  return document.querySelector('.reminders__result')!.textContent ?? '';
}

function noteElement(): HTMLElement {
  return document.querySelector('.reminders__note')!;
}

/** Compares as a boolean so a failure never prints the DOM node. */
function isFocused(element: Element): boolean {
  return document.activeElement === element;
}

function bodyRowText(index: number): string {
  return within(screen.getByRole('table')).getAllByRole('row')[index + 1].textContent ?? '';
}

describe('normalizePerson and shouldWriteResult', () => {
  it('trims, lowercases and classifies the person input', () => {
    expect(normalizePerson('')).toEqual({ kind: 'empty', value: '' });
    expect(normalizePerson('   ')).toEqual({ kind: 'empty', value: '' });
    expect(normalizePerson(` ${H1.toUpperCase()} `)).toEqual({ kind: 'valid', value: H1 });
    expect(normalizePerson('abc').kind).toBe('invalid');
    expect(normalizePerson('abcdefghabcdefg1').kind).toBe('invalid');
  });

  it('stays quiet when the settle moves focus to the note', () => {
    expect(shouldWriteResult({ movesFocusToNote: true })).toBe(false);
    expect(shouldWriteResult({ movesFocusToNote: false })).toBe(true);
  });
});

describe('RemindersFires rendering', () => {
  it('renders status, reason, type and the person button with a full-hash name', async () => {
    const fires = vi.fn().mockResolvedValue(
      page([
        fire({ outcome: 'sent_fallback', status: 'sent', item: 'row_fallback' }),
        fire({
          outcome: 'failed',
          status: 'failed',
          reason: 'missing_timezone',
          zone: null,
          item: 'row_nozone',
          personHash: H2,
        }),
      ]),
    );
    await setup({ fires });
    expect(screen.getByText(strings.reminderOutcomeSentFallback)).toBeTruthy();
    // The reason also appears as a select option, so look inside the table only.
    const table = screen.getByRole('table');
    expect(within(table).getByText(strings.reminderReasonMissingTimezone)).toBeTruthy();
    expect(within(table).getByText(strings.reminderNoTimeZone)).toBeTruthy();
    const button = screen.getByRole('button', {
      name: strings.showOnlyReminderPerson({ hash: H2 }),
    });
    expect(button.textContent).toBe(H2.slice(0, 8));
    expect(button.getAttribute('aria-label')).toContain(H2.slice(0, 8));
    expect(button.getAttribute('aria-label')).toContain(H2);
  });

  it('uses the status copy when there is no outcome and the dash when there is no reason', async () => {
    const fires = vi
      .fn()
      .mockResolvedValue(page([fire({ outcome: null, status: 'claimed', reason: null })]));
    await setup({ fires });
    expect(screen.getByText(strings.reminderStatusClaimed)).toBeTruthy();
    expect(bodyRowText(0)).toContain(strings.reminderStatusClaimed);
    expect(bodyRowText(0)).toContain(strings.noValue);
  });

  it('shows the group key, the destination name or a dash in the person cell of group rows', async () => {
    const fires = vi
      .fn()
      .mockResolvedValue(
        page([
          fire({ personHash: null, groupKey: 'house', item: 'a1' }),
          fire({ personHash: null, groupKey: null, destinationId: 7, item: 'a2' }),
          fire({ personHash: null, groupKey: null, destinationId: null, item: 'a3' }),
        ]),
      );
    await setup({ fires });
    expect(bodyRowText(0)).toContain('house');
    expect(screen.getByText(strings.reminderDestinationNamed({ id: 7 }))).toBeTruthy();
    expect(screen.queryAllByRole('button', { name: /Show only/ })).toHaveLength(0);
  });

  it('shows the empty copy when there are no fires and no filter', async () => {
    await setup({ fires: vi.fn().mockResolvedValue(page([])) });
    expect(screen.getByText(strings.remindersNoFires)).toBeTruthy();
    expect(resultText()).toBe('');
  });

  it('shows the no-match copy, distinct from the empty copy, when a filter is applied', async () => {
    const fires = vi
      .fn()
      .mockResolvedValueOnce(page([fire()]))
      .mockResolvedValueOnce(page([]));
    const { user } = await setup({ fires });
    await user.selectOptions(reasonSelect(), 'paused');
    await settle();
    expect(screen.queryByText(strings.remindersNoFires)).toBeNull();
    expect(screen.getByText(strings.remindersFiresNoMatchWithHint)).toBeTruthy();
    expect(resultText()).toBe(strings.remindersFiresNoMatch);
    // The filter bar stays mounted.
    expect(reasonSelect().value).toBe('paused');
    expect(personInput()).toBeTruthy();
  });

  it('offers every reason by its plain-words label', async () => {
    await setup();
    expect(
      within(reasonSelect()).getByRole('option', { name: strings.remindersReasonAny }),
    ).toBeTruthy();
    expect(
      within(reasonSelect()).getByRole('option', { name: strings.reminderReasonPaused }),
    ).toBeTruthy();
  });
});

describe('RemindersFires filters', () => {
  it('debounces the person input and sends the trimmed, lowercased value once', async () => {
    const { user, fires } = await setup();
    await user.type(personInput(), `  ${H1.toUpperCase()} `);
    await settle(249);
    expect(fires).toHaveBeenCalledTimes(1);
    await settle(1);
    expect(fires).toHaveBeenCalledTimes(2);
    expect(paramsOfCall({ mock: fires, index: 1 }).person).toBe(H1);
    expect(paramsOfCall({ mock: fires, index: 1 }).cursor).toBeUndefined();
  });

  it('shows an inline error for an invalid hash, sends nothing and keeps the previous rows', async () => {
    const { user, fires } = await setup();
    await user.type(personInput(), 'zzz');
    await settle(400);
    expect(fires).toHaveBeenCalledTimes(1);
    const alert = screen.getByText(strings.remindersPersonNotApplied);
    expect(alert.getAttribute('role')).toBe('alert');
    expect(personInput().getAttribute('aria-invalid')).toBe('true');
    const describedBy = personInput().getAttribute('aria-describedby') ?? '';
    expect(describedBy).toContain(alert.id);
    const hint = screen.getByText(strings.remindersPersonHint);
    expect(describedBy).toContain(hint.id);
    expect(screen.getAllByText('item_a').length).toBeGreaterThan(0);
    expect(resultText()).toBe(strings.remindersFiresLoaded({ count: 2 }));
  });

  it('sends the selected reason at once', async () => {
    const { user, fires } = await setup();
    await user.selectOptions(reasonSelect(), 'paused');
    await settle();
    expect(fires).toHaveBeenCalledTimes(2);
    expect(paramsOfCall({ mock: fires, index: 1 }).reason).toBe('paused');
  });

  it('a filter change drops the cursor', async () => {
    const fires = vi
      .fn()
      .mockResolvedValueOnce(page([fire({ item: 'p1' })], 'c1'))
      .mockResolvedValueOnce(page([fire({ item: 'p2' })], 'c2'))
      .mockResolvedValue(page([fire({ item: 'p3' })]));
    const { user } = await setup({ fires });
    await user.click(loadMoreButton());
    await settle();
    expect(paramsOfCall({ mock: fires, index: 1 }).cursor).toBe('c1');
    await user.selectOptions(reasonSelect(), 'stale');
    await settle();
    expect(paramsOfCall({ mock: fires, index: 2 }).cursor).toBeUndefined();
  });

  it('never renders a stale response from before a filter change', async () => {
    const older = deferred<ReminderPage<ReminderFire>>();
    const newer = deferred<ReminderPage<ReminderFire>>();
    const fires = vi
      .fn()
      .mockResolvedValueOnce(page([fire({ item: 'first_page' })]))
      .mockReturnValueOnce(older.promise)
      .mockReturnValueOnce(newer.promise);
    const { user } = await setup({ fires });
    await user.selectOptions(reasonSelect(), 'paused');
    await user.selectOptions(reasonSelect(), 'stale');
    await act(async () => {
      newer.resolve(page([fire({ item: 'newer_row' })]));
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      older.resolve(page([fire({ item: 'older_row' })]));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.queryByText('older_row')).toBeNull();
    expect(screen.getAllByText('newer_row').length).toBeGreaterThan(0);
  });

  it('the row button applies the filter at once, cancels a pending debounce and focuses the input', async () => {
    const fires = vi
      .fn()
      .mockImplementation((params: ListReminderFiresParams) =>
        Promise.resolve(
          params.person === undefined
            ? page([fire({ item: 'row_one' }), fire({ item: 'row_two', personHash: H2 })])
            : page([fire({ item: 'row_one' })]),
        ),
      );
    const { user } = await setup({ fires });
    const input = personInput();
    const focusSpy = vi.spyOn(input, 'focus');
    await user.type(input, 'abc');
    await user.click(
      screen.getByRole('button', { name: strings.showOnlyReminderPerson({ hash: H1 }) }),
    );
    await settle(1000);
    expect(fires).toHaveBeenCalledTimes(2);
    expect(paramsOfCall({ mock: fires, index: 1 }).person).toBe(H1);
    expect(input.value).toBe(H1);
    expect(screen.queryByText('row_two')).toBeNull();
    expect(isFocused(input)).toBe(true);
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });

    // Clear restores the rows, applies at once and leaves focus on the input.
    await user.click(clearButton());
    await settle(1000);
    expect(input.value).toBe('');
    expect(fires).toHaveBeenCalledTimes(3);
    expect(paramsOfCall({ mock: fires, index: 2 }).person).toBeUndefined();
    expect(screen.getAllByText('row_two').length).toBeGreaterThan(0);
    expect(isFocused(input)).toBe(true);
  });

  it('on a coarse pointer the row button and Clear focus the Person wrapper, not the input', async () => {
    setCoarsePointer(true);
    const { user } = await setup();
    const wrapper = screen.getByRole('group', { name: strings.remindersPersonFilterLabel });
    const focusSpy = vi.spyOn(wrapper, 'focus');
    await user.click(
      screen.getAllByRole('button', { name: strings.showOnlyReminderPerson({ hash: H1 }) })[0],
    );
    await settle();
    expect(isFocused(wrapper)).toBe(true);
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
    focusSpy.mockClear();
    await user.click(clearButton());
    await settle();
    expect(isFocused(wrapper)).toBe(true);
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
  });

  it('Clear is aria-disabled only when both the input and the applied filter are empty', async () => {
    const { user, fires } = await setup();
    expect(clearButton().getAttribute('aria-disabled')).toBe('true');
    expect(clearButton().hasAttribute('disabled')).toBe(false);
    await user.type(personInput(), 'zzz');
    expect(clearButton().getAttribute('aria-disabled')).toBeNull();
    await user.click(clearButton());
    await settle(400);
    expect(personInput().value).toBe('');
    expect(clearButton().getAttribute('aria-disabled')).toBe('true');
    expect(fires).toHaveBeenCalledTimes(1);
  });

  it('clicking an inert Clear sends nothing and does not move focus', async () => {
    const { user, fires } = await setup();
    const clear = clearButton();
    await user.click(clear);
    await settle(400);
    expect(fires).toHaveBeenCalledTimes(1);
    expect(isFocused(personInput())).toBe(false);
  });

  it('never renders a stale response from before a person change', async () => {
    const older = deferred<ReminderPage<ReminderFire>>();
    const newer = deferred<ReminderPage<ReminderFire>>();
    const fires = vi
      .fn()
      .mockResolvedValueOnce(
        page([fire({ item: 'first_page' }), fire({ item: 'x', personHash: H2 })]),
      )
      .mockReturnValueOnce(older.promise)
      .mockReturnValueOnce(newer.promise);
    const { user } = await setup({ fires });
    await user.click(
      screen.getByRole('button', { name: strings.showOnlyReminderPerson({ hash: H1 }) }),
    );
    await user.click(clearButton());
    await act(async () => {
      newer.resolve(page([fire({ item: 'newer_row' })]));
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      older.resolve(page([fire({ item: 'older_row' })]));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.queryByText('older_row')).toBeNull();
    expect(screen.getAllByText('newer_row').length).toBeGreaterThan(0);
  });
});

describe('RemindersFires announcements and paging', () => {
  it('announces loaded counts, the count added by Load more and the matched count', async () => {
    const fires = vi
      .fn()
      .mockResolvedValueOnce(page([fire({ item: 'a1' }), fire({ item: 'a2' })], 'c1'))
      .mockResolvedValueOnce(page([fire({ item: 'a3' }), fire({ item: 'a4' })], 'c2'))
      .mockResolvedValueOnce(page([fire({ item: 'a5' })]))
      .mockResolvedValueOnce(page([fire({ item: 'a9' })]));
    const { user } = await setup({ fires });
    expect(resultText()).toBe(strings.remindersFiresLoaded({ count: 2 }));
    expect(noteElement().textContent).toBe(strings.remindersShowingLatest({ count: 2 }));

    await user.click(loadMoreButton());
    await settle();
    expect(resultText()).toBe(strings.remindersFiresLoadedMore({ added: 2, shown: 4 }));
    expect(isFocused(loadMoreButton())).toBe(true);

    // The last page moves focus to the note and leaves the live region as it was.
    await user.click(loadMoreButton());
    await settle();
    expect(resultText()).toBe(strings.remindersFiresLoadedMore({ added: 2, shown: 4 }));
    expect(noteElement().textContent).toBe(strings.remindersShowingAll({ count: 5 }));
    expect(isFocused(noteElement())).toBe(true);

    await user.selectOptions(reasonSelect(), 'paused');
    await settle();
    expect(resultText()).toBe(strings.remindersFiresMatched({ count: 1 }));
  });

  it('Load more is aria-disabled and aria-busy while in flight and inert', async () => {
    const pending = deferred<ReminderPage<ReminderFire>>();
    const fires = vi
      .fn()
      .mockResolvedValueOnce(page([fire({ item: 'a1' })], 'c1'))
      .mockReturnValueOnce(pending.promise);
    const { user } = await setup({ fires });
    await user.click(loadMoreButton());
    expect(loadMoreButton().getAttribute('aria-disabled')).toBe('true');
    expect(loadMoreButton().getAttribute('aria-busy')).toBe('true');
    await user.click(loadMoreButton());
    expect(fires).toHaveBeenCalledTimes(2);
    await act(async () => {
      pending.resolve(page([fire({ item: 'a2' })]));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getAllByText('a2').length).toBeGreaterThan(0);
  });

  it('a rejected Load more keeps rows, shows the alert and Retry re-sends the same cursor', async () => {
    const retryPage = deferred<ReminderPage<ReminderFire>>();
    const fires = vi
      .fn()
      .mockResolvedValueOnce(page([fire({ item: 'a1' })], 'c1'))
      .mockRejectedValueOnce(new Error('boom'))
      .mockReturnValueOnce(retryPage.promise);
    const { user } = await setup({ fires });
    await user.click(loadMoreButton());
    await settle();
    expect(
      screen.getByText(strings.remindersListLoadMoreFailed({ noun: strings.remindersNounFires }), {
        exact: false,
      }),
    ).toBeTruthy();
    expect(screen.getAllByText('a1').length).toBeGreaterThan(0);

    await user.click(retryButton());
    expect(retryButton().getAttribute('aria-disabled')).toBe('true');
    expect(retryButton().getAttribute('aria-busy')).toBe('true');
    expect(isFocused(retryButton())).toBe(true);
    expect(paramsOfCall({ mock: fires, index: 2 }).cursor).toBe('c1');
    const before = resultText();
    await user.click(retryButton());
    expect(fires).toHaveBeenCalledTimes(3);
    await act(async () => {
      retryPage.resolve(page([fire({ item: 'a2' })]));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(isFocused(noteElement())).toBe(true);
    expect(resultText()).toBe(before);
  });

  it('Load more is inert while a Refresh reload is in flight', async () => {
    const reloading = deferred<ReminderPage<ReminderFire>>();
    const fires = vi
      .fn()
      .mockResolvedValueOnce(page([fire({ item: 'a1' })], 'c1'))
      .mockReturnValueOnce(reloading.promise);
    const { user, view } = await setup({ fires });
    view.rerender(<RemindersFires client={clientOf(fires)} appId="chores4irl" reloadToken={1} />);
    await settle();
    expect(fires).toHaveBeenCalledTimes(2);
    expect(loadMoreButton().getAttribute('aria-disabled')).toBe('true');
    await user.click(loadMoreButton());
    expect(fires).toHaveBeenCalledTimes(2);
    await act(async () => {
      reloading.resolve(page([fire({ item: 'a_new' })]));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getAllByText('a_new').length).toBeGreaterThan(0);
  });

  it('Load more is inert while a Retry is in flight', async () => {
    const retryPage = deferred<ReminderPage<ReminderFire>>();
    const fires = vi
      .fn()
      .mockResolvedValueOnce(page([fire({ item: 'a1' })], 'c1'))
      .mockRejectedValueOnce(new Error('boom'))
      .mockReturnValueOnce(retryPage.promise);
    const { user } = await setup({ fires });
    await user.click(loadMoreButton());
    await settle();
    await user.click(retryButton());
    expect(fires).toHaveBeenCalledTimes(3);
    expect(loadMoreButton().getAttribute('aria-disabled')).toBe('true');
    await user.click(loadMoreButton());
    expect(fires).toHaveBeenCalledTimes(3);
    await act(async () => {
      retryPage.resolve(page([fire({ item: 'a2' })]));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getAllByText('a2').length).toBeGreaterThan(0);
  });

  it('a second Retry failure leaves focus on Retry', async () => {
    const fires = vi
      .fn()
      .mockResolvedValueOnce(page([fire({ item: 'a1' })], 'c1'))
      .mockRejectedValue(new Error('boom'));
    const { user } = await setup({ fires });
    await user.click(loadMoreButton());
    await settle();
    await user.click(retryButton());
    await settle();
    expect(isFocused(retryButton())).toBe(true);
  });

  it('keeps the filter bar on a failed first page and Retry ends on the note', async () => {
    const retryPage = deferred<ReminderPage<ReminderFire>>();
    const fires = vi
      .fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockReturnValueOnce(retryPage.promise);
    const { user } = await setup({ fires });
    expect(
      screen.getByText(strings.remindersListFailed({ noun: strings.remindersNounFires }), {
        exact: false,
      }),
    ).toBeTruthy();
    expect(reasonSelect()).toBeTruthy();
    expect(personInput()).toBeTruthy();
    expect(clearButton()).toBeTruthy();
    await user.click(retryButton());
    expect(retryButton().getAttribute('aria-disabled')).toBe('true');
    expect(retryButton().getAttribute('aria-busy')).toBe('true');
    expect(isFocused(retryButton())).toBe(true);
    await act(async () => {
      retryPage.resolve(page([fire({ item: 'a1' })]));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(isFocused(noteElement())).toBe(true);
    expect(resultText()).toBe('');
  });

  it('a 400 invalid cursor on Load more is the generic list failure with no field error', async () => {
    const fires = vi
      .fn()
      .mockResolvedValueOnce(page([fire({ item: 'a1' })], 'c1'))
      .mockRejectedValueOnce(new ApiError({ status: 400, message: 'invalid cursor' }));
    const { user } = await setup({ fires });
    await user.click(loadMoreButton());
    await settle();
    expect(retryButton()).toBeTruthy();
    expect(screen.queryByText(strings.remindersPersonNotApplied)).toBeNull();
    expect(screen.queryByText(strings.remindersReasonNotApplied)).toBeNull();
  });
});

describe('RemindersFires server filter rejections', () => {
  it('a 422 unknown_reason restores the settled rows and shows only the Reason field error', async () => {
    const fires = vi
      .fn()
      .mockResolvedValueOnce(page([fire({ item: 'a1' }), fire({ item: 'a2' })], 'c1'))
      .mockRejectedValueOnce(
        new ApiError({ status: 422, message: 'unknown reason', code: 'unknown_reason' }),
      )
      .mockResolvedValue(page([fire({ item: 'a7' })]));
    const { user } = await setup({ fires });
    await user.selectOptions(reasonSelect(), 'paused');
    await settle();
    const alert = screen.getByText(strings.remindersReasonNotApplied);
    expect(alert.getAttribute('role')).toBe('alert');
    expect(reasonSelect().getAttribute('aria-invalid')).toBe('true');
    expect(reasonSelect().getAttribute('aria-describedby')).toBe(alert.id);
    expect(screen.getAllByText('a1').length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: strings.remindersRetry })).toBeNull();
    expect(screen.queryByText(strings.remindersNoFires)).toBeNull();
    expect(screen.queryByText(strings.remindersFiresNoMatch, { exact: false })).toBeNull();
    expect(resultText()).toBe(strings.remindersFiresLoaded({ count: 2 }));

    // Load more stays visible but inert: the restored cursor belongs to the previous filter.
    expect(loadMoreButton().getAttribute('aria-disabled')).toBe('true');
    expect(loadMoreButton().getAttribute('aria-busy')).toBeNull();
    await user.click(loadMoreButton());
    expect(fires).toHaveBeenCalledTimes(2);

    // The next filter change starts a new request and clears the error.
    await user.selectOptions(reasonSelect(), 'stale');
    await settle();
    expect(screen.queryByText(strings.remindersReasonNotApplied)).toBeNull();
    expect(screen.getAllByText('a7').length).toBeGreaterThan(0);
  });

  it('a 400 invalid person with no prior settle shows only the Person field error', async () => {
    const fires = vi
      .fn()
      .mockRejectedValue(new ApiError({ status: 400, message: 'invalid person' }));
    await setup({ fires });
    expect(screen.getByText(strings.remindersPersonNotApplied).getAttribute('role')).toBe('alert');
    expect(personInput().getAttribute('aria-invalid')).toBe('true');
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.queryByText(strings.remindersNoFires)).toBeNull();
    expect(screen.queryByText(strings.remindersFiresNoMatch, { exact: false })).toBeNull();
    expect(screen.queryByRole('button', { name: strings.remindersRetry })).toBeNull();
    expect(noteElement().textContent).toBe('');
  });

  it('a filter rejection on Load more keeps the loaded rows and cursor', async () => {
    const fires = vi
      .fn()
      .mockResolvedValueOnce(page([fire({ item: 'a1' })], 'c1'))
      .mockRejectedValueOnce(new ApiError({ status: 400, message: 'invalid person' }))
      .mockResolvedValue(page([fire({ item: 'a9' })]));
    const { user } = await setup({ fires });
    await user.click(loadMoreButton());
    await settle();
    expect(screen.getByText(strings.remindersPersonNotApplied).getAttribute('role')).toBe('alert');
    expect(personInput().getAttribute('aria-invalid')).toBe('true');
    expect(screen.getAllByText('a1').length).toBeGreaterThan(0);
    expect(loadMoreButton().getAttribute('aria-disabled')).toBe('true');
    expect(resultText()).toBe(strings.remindersFiresLoaded({ count: 1 }));
    await user.click(loadMoreButton());
    expect(fires).toHaveBeenCalledTimes(2);
    await user.selectOptions(reasonSelect(), 'paused');
    await settle();
    expect(fires).toHaveBeenCalledTimes(3);
  });
});

describe('RemindersFires refresh and app change', () => {
  it('a changed reloadToken reloads in place, keeping the filters and rows until it settles', async () => {
    const reloading = deferred<ReminderPage<ReminderFire>>();
    const fires = vi
      .fn()
      .mockResolvedValueOnce(page([fire({ item: 'a1' })]))
      .mockResolvedValueOnce(page([fire({ item: 'a1' })]))
      .mockReturnValueOnce(reloading.promise);
    const { user, view } = await setup({ fires });
    await user.selectOptions(reasonSelect(), 'paused');
    await settle();
    view.rerender(<RemindersFires client={clientOf(fires)} appId="chores4irl" reloadToken={1} />);
    await settle();
    expect(fires).toHaveBeenCalledTimes(3);
    expect(paramsOfCall({ mock: fires, index: 2 }).reason).toBe('paused');
    expect(reasonSelect().value).toBe('paused');
    expect(screen.getAllByText('a1').length).toBeGreaterThan(0);
    await act(async () => {
      reloading.resolve(page([fire({ item: 'a_new' })]));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getAllByText('a_new').length).toBeGreaterThan(0);
  });

  it('a failed reload keeps the stale rows with the alert and Retry re-runs it', async () => {
    const fires = vi
      .fn()
      .mockResolvedValueOnce(page([fire({ item: 'a1' })]))
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValue(page([fire({ item: 'a2' })]));
    const { view } = await setup({ fires });
    view.rerender(<RemindersFires client={clientOf(fires)} appId="chores4irl" reloadToken={1} />);
    await settle();
    expect(
      screen.getByText(
        strings.remindersListRefreshFailedStale({ noun: strings.remindersNounFires }),
        {
          exact: false,
        },
      ),
    ).toBeTruthy();
    expect(screen.getAllByText('a1').length).toBeGreaterThan(0);
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await user.click(retryButton());
    await settle();
    expect(screen.getAllByText('a2').length).toBeGreaterThan(0);
  });

  it('an app change resets the filters, cancels a pending debounce and clears the live region', async () => {
    const KNOWN_APPS: KnownApps = {
      status: 'ready',
      options: [
        { appId: 'chores4irl', displayName: null },
        { appId: 'urls4irl', displayName: null },
      ],
    };
    const summary = {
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
      counts: { groups: 0, items: 0, preferences: 0 },
      fallbacks: { windowDays: 7, byPerson: {} },
    } as ReminderSummary;
    const emptyPage = vi.fn().mockResolvedValue({ rows: [], nextCursor: null });
    const fires = vi.fn().mockResolvedValue(page([fire({ item: 'a1' })]));
    const client = {
      getRemindersSummary: vi.fn().mockResolvedValue(summary),
      listReminderGroups: emptyPage,
      listReminderItems: emptyPage,
      listReminderPreferences: emptyPage,
      listReminderFires: fires,
    } as unknown as DeliveryApiClient;
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<Reminders client={client} knownApps={KNOWN_APPS} />);
    await user.selectOptions(screen.getByLabelText(strings.remindersAppLabel), 'chores4irl');
    await settle();
    await user.selectOptions(reasonSelect(), 'paused');
    await settle();
    expect(resultText()).not.toBe('');
    await user.type(personInput(), H1);

    await user.selectOptions(screen.getByLabelText(strings.remindersAppLabel), 'urls4irl');
    await settle(1000);
    expect(reasonSelect().value).toBe('');
    expect(personInput().value).toBe('');
    const urlsCalls = fires.mock.calls
      .map((call) => call[0] as ListReminderFiresParams)
      .filter((params) => params.appId === 'urls4irl');
    expect(urlsCalls.length).toBeGreaterThan(0);
    for (const params of urlsCalls) {
      expect(params.person).toBeUndefined();
      expect(params.reason).toBeUndefined();
    }
    const appCalls = fires.mock.calls.map((call) => call[0] as ListReminderFiresParams);
    expect(appCalls.filter((params) => params.person !== undefined)).toHaveLength(0);
  });
});
