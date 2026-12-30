import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../api/client';
import type { DeliveryApiClient, ReminderSummary } from '../api/deliveryClient';
import type { KnownApps } from '../knownApps';
import { strings } from '../strings';
import { Reminders } from './Reminders';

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

function clientWith({
  getRemindersSummary,
  updateRemindersSettings = vi.fn(),
}: {
  getRemindersSummary: ReturnType<typeof vi.fn>;
  updateRemindersSettings?: ReturnType<typeof vi.fn>;
}): DeliveryApiClient {
  // The lists mount under a successful summary; these tests only look at the summary side.
  const emptyPage = vi.fn().mockResolvedValue({ rows: [], nextCursor: null });
  return {
    getRemindersSummary,
    updateRemindersSettings,
    listReminderGroups: emptyPage,
    listReminderItems: emptyPage,
    listReminderPreferences: emptyPage,
    listReminderFires: emptyPage,
  } as unknown as DeliveryApiClient;
}

function setup({
  getRemindersSummary,
  updateRemindersSettings,
  knownApps = KNOWN_APPS,
}: {
  getRemindersSummary: ReturnType<typeof vi.fn>;
  updateRemindersSettings?: ReturnType<typeof vi.fn>;
  knownApps?: KnownApps;
}) {
  const user = userEvent.setup();
  render(
    <Reminders
      client={clientWith({ getRemindersSummary, updateRemindersSettings })}
      knownApps={knownApps}
    />,
  );
  return user;
}

async function pickApp({
  user,
  appId,
}: {
  user: ReturnType<typeof userEvent.setup>;
  appId: string;
}) {
  await user.selectOptions(screen.getByLabelText(strings.remindersAppLabel), appId);
}

function refreshButton() {
  return screen.getByRole('button', { name: strings.remindersRefresh });
}

function retryButton() {
  return screen.getByRole('button', { name: strings.remindersRetry });
}

/** The summary-level alert; the controls' own always-mounted alert region is excluded. */
function summaryAlertOrNull(): HTMLElement | null {
  return (
    screen.queryAllByRole('alert').find((element) => !element.closest('.reminders__controls')) ??
    null
  );
}

function summaryAlert(): HTMLElement {
  const alert = summaryAlertOrNull();
  if (alert === null) {
    throw new Error('no summary alert');
  }
  return alert;
}

async function findSummaryAlert(): Promise<HTMLElement> {
  return vi.waitFor(summaryAlert);
}

function loadedRegion() {
  return document.querySelector('.reminders__loaded') as HTMLElement;
}

const NOT_DEPLOYED = new ApiError({ status: 503, message: 'reminders unavailable' });
const OTHER_503 = new ApiError({ status: 503, message: 'app lookup unavailable' });
const UNKNOWN_APP = new ApiError({ status: 404, message: 'unknown app', code: 'unknown_app' });

describe('Reminders summary states', () => {
  it('asks for an app before anything loads', () => {
    const getRemindersSummary = vi.fn();
    setup({ getRemindersSummary });

    expect(screen.getByText(strings.remindersPickApp)).toBeTruthy();
    expect(getRemindersSummary).not.toHaveBeenCalled();
    expect(refreshButton()).toHaveAttribute('aria-disabled', 'true');
  });

  it('lists the known apps in the App ID select', () => {
    setup({ getRemindersSummary: vi.fn() });

    const select = screen.getByLabelText(strings.remindersAppLabel);
    const labels = within(select)
      .getAllByRole('option')
      .map((option) => option.textContent);
    expect(labels).toEqual([strings.remindersAppPlaceholder, 'Chores (chores4irl)', 'urls4irl']);
  });

  it('shows loading text with aria-busy while the first load is pending', async () => {
    const pending = deferred<ReminderSummary>();
    const user = setup({ getRemindersSummary: vi.fn().mockReturnValue(pending.promise) });
    await pickApp({ user, appId: 'chores4irl' });

    const loading = screen.getByText(strings.remindersLoading({ appId: 'chores4irl' }));
    expect(loading).toHaveAttribute('aria-busy', 'true');
    expect(loadedRegion()).toBeEmptyDOMElement();
  });

  it('shows the facts block for a loaded summary', async () => {
    const user = setup({ getRemindersSummary: vi.fn().mockResolvedValue(summaryOf()) });
    await pickApp({ user, appId: 'chores4irl' });

    expect(await screen.findByText(strings.remindersFactCatalog)).toBeTruthy();
    expect(screen.getByText('41')).toBeTruthy();
    expect(screen.getByText('100 (catalog)')).toBeTruthy();
    expect(screen.getByText(strings.remindersStatusActive)).toBeTruthy();
  });

  it('shows the not deployed banner for the dark-config 503', async () => {
    const user = setup({ getRemindersSummary: vi.fn().mockRejectedValue(NOT_DEPLOYED) });
    await pickApp({ user, appId: 'chores4irl' });

    const alert = await findSummaryAlert();
    expect(alert).toHaveTextContent(strings.remindersNotDeployedTitle);
    expect(screen.queryByText(strings.remindersFactCatalog)).toBeNull();
    expect(loadedRegion()).toBeEmptyDOMElement();
  });

  it('shows the generic failure with Retry for any other 503', async () => {
    const user = setup({ getRemindersSummary: vi.fn().mockRejectedValue(OTHER_503) });
    await pickApp({ user, appId: 'chores4irl' });

    const alert = await findSummaryAlert();
    expect(alert).toHaveTextContent(strings.remindersSummaryFailed({ appId: 'chores4irl' }));
    expect(alert).not.toHaveTextContent(strings.remindersNotDeployedTitle);
    expect(retryButton()).toBeTruthy();
  });

  it('shows the app not found banner for unknown_app', async () => {
    const user = setup({ getRemindersSummary: vi.fn().mockRejectedValue(UNKNOWN_APP) });
    await pickApp({ user, appId: 'chores4irl' });

    const alert = await findSummaryAlert();
    expect(alert).toHaveTextContent(strings.remindersNotFoundTitle);
    expect(alert).toHaveTextContent(strings.remindersNotFoundBody({ appId: 'chores4irl' }));
  });

  it('shows the no catalog banner', async () => {
    const user = setup({
      getRemindersSummary: vi.fn().mockResolvedValue(
        summaryOf({
          catalogExists: false,
          counts: { groups: 0, items: 0, preferences: 0 },
        }),
      ),
    });
    await pickApp({ user, appId: 'chores4irl' });

    expect(await screen.findByText(strings.remindersNoCatalogTitle)).toBeTruthy();
    expect(screen.getByText(strings.remindersCatalogNone)).toBeTruthy();
  });

  it('shows the paused banner and Paused status as text', async () => {
    const user = setup({
      getRemindersSummary: vi.fn().mockResolvedValue(
        summaryOf({
          settings: {
            paused: true,
            capOverride: null,
            effectiveCap: 100,
            capSource: 'default',
            capBounds: null,
          },
        }),
      ),
    });
    await pickApp({ user, appId: 'chores4irl' });

    expect(await screen.findByText(strings.remindersPausedTitle)).toBeTruthy();
    expect(screen.getByText(strings.remindersStatusPaused)).toBeTruthy();
    expect(screen.queryByText(strings.remindersLoopStalledTitle)).toBeNull();
  });

  it('shows the loop disabled banner', async () => {
    const user = setup({
      getRemindersSummary: vi
        .fn()
        .mockResolvedValue(summaryOf({ loop: { enabled: false, lastRunAt: null, stale: true } })),
    });
    await pickApp({ user, appId: 'chores4irl' });

    expect(await screen.findByText(strings.remindersLoopDisabledTitle)).toBeTruthy();
    expect(screen.queryByText(strings.remindersLoopStartingTitle)).toBeNull();
    expect(screen.queryByText(strings.remindersLoopStalledTitle)).toBeNull();
  });

  it('shows starting, not stalled, for a loop that never ticked', async () => {
    const user = setup({
      getRemindersSummary: vi
        .fn()
        .mockResolvedValue(summaryOf({ loop: { enabled: true, lastRunAt: null, stale: true } })),
    });
    await pickApp({ user, appId: 'chores4irl' });

    expect(await screen.findByText(strings.remindersLoopStartingTitle)).toBeTruthy();
    expect(screen.queryByText(strings.remindersLoopStalledTitle)).toBeNull();
  });

  it('shows the stalled banner with the last run as a UTC time and no time zone text', async () => {
    const user = setup({
      getRemindersSummary: vi.fn().mockResolvedValue(
        summaryOf({
          loop: { enabled: true, lastRunAt: '2026-12-29T14:02:30Z', stale: true },
        }),
      ),
    });
    await pickApp({ user, appId: 'chores4irl' });

    const banner = (await screen.findByText(strings.remindersLoopStalledTitle)).closest(
      'p',
    ) as HTMLElement;
    expect(banner).toHaveTextContent('2026-12-29 14:02 UTC');
    expect(banner.textContent).not.toContain(strings.reminderNoTimeZone);
    expect(banner).toHaveAttribute('role', 'status');
  });

  it('shows paused and stalled banners together', async () => {
    const user = setup({
      getRemindersSummary: vi.fn().mockResolvedValue(
        summaryOf({
          settings: {
            paused: true,
            capOverride: null,
            effectiveCap: 100,
            capSource: 'default',
            capBounds: null,
          },
          loop: { enabled: true, lastRunAt: '2026-12-29T14:02:30Z', stale: true },
        }),
      ),
    });
    await pickApp({ user, appId: 'chores4irl' });

    expect(await screen.findByText(strings.remindersPausedTitle)).toBeTruthy();
    expect(screen.getByText(strings.remindersLoopStalledTitle)).toBeTruthy();
  });

  it('never renders a late summary for the previous app after switching', async () => {
    const first = deferred<ReminderSummary>();
    const second = deferred<ReminderSummary>();
    const getRemindersSummary = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const user = setup({ getRemindersSummary });
    await pickApp({ user, appId: 'chores4irl' });
    await pickApp({ user, appId: 'urls4irl' });

    await act(async () => {
      first.resolve(
        summaryOf({
          appId: 'chores4irl',
          settings: {
            paused: true,
            capOverride: null,
            effectiveCap: 100,
            capSource: 'default',
            capBounds: null,
          },
        }),
      );
    });

    expect(screen.queryByText(strings.remindersPausedTitle)).toBeNull();
    expect(screen.getByText(strings.remindersLoading({ appId: 'urls4irl' }))).toBeTruthy();

    await act(async () => {
      second.resolve(summaryOf({ appId: 'urls4irl' }));
    });
    expect(screen.queryByText(strings.remindersPausedTitle)).toBeNull();
    expect(screen.getByText(strings.remindersFactCatalog)).toBeTruthy();
  });

  it('resets everything below the select when the app is cleared', async () => {
    const user = setup({ getRemindersSummary: vi.fn().mockResolvedValue(summaryOf()) });
    await pickApp({ user, appId: 'chores4irl' });
    await screen.findByText(strings.remindersFactCatalog);

    await pickApp({ user, appId: '' });

    expect(screen.queryByText(strings.remindersFactCatalog)).toBeNull();
    expect(screen.getByText(strings.remindersPickApp)).toBeTruthy();
    expect(loadedRegion()).toBeEmptyDOMElement();
  });
});

describe('Reminders summary Retry', () => {
  it('re-requests the summary and keeps focus on Retry while pending', async () => {
    const retry = deferred<ReminderSummary>();
    const getRemindersSummary = vi
      .fn()
      .mockRejectedValueOnce(OTHER_503)
      .mockReturnValueOnce(retry.promise);
    const user = setup({ getRemindersSummary });
    await pickApp({ user, appId: 'chores4irl' });
    await findSummaryAlert();

    await user.click(retryButton());

    expect(getRemindersSummary).toHaveBeenCalledTimes(2);
    expect(summaryAlert()).toBeTruthy();
    expect(retryButton()).toHaveAttribute('aria-disabled', 'true');
    expect(retryButton()).toHaveAttribute('aria-busy', 'true');
    expect(retryButton()).toHaveFocus();

    await user.click(retryButton());
    expect(getRemindersSummary).toHaveBeenCalledTimes(2);

    await act(async () => {
      retry.resolve(summaryOf());
    });
    expect(summaryAlertOrNull()).toBeNull();
    expect(screen.getByRole('heading', { name: strings.remindersHeading })).toHaveFocus();
    expect(loadedRegion()).toHaveTextContent(strings.remindersLoaded({ appId: 'chores4irl' }));
  });

  it('keeps the alert and focus on Retry after a second failure', async () => {
    const retry = deferred<ReminderSummary>();
    const user = setup({
      getRemindersSummary: vi
        .fn()
        .mockRejectedValueOnce(OTHER_503)
        .mockReturnValueOnce(retry.promise),
    });
    await pickApp({ user, appId: 'chores4irl' });
    await findSummaryAlert();
    await user.click(retryButton());

    await act(async () => {
      retry.reject(OTHER_503);
    });

    expect(summaryAlert()).toBeTruthy();
    expect(retryButton()).not.toHaveAttribute('aria-disabled');
    expect(retryButton()).toHaveFocus();
    expect(loadedRegion()).toBeEmptyDOMElement();
  });

  it('moves focus to the heading when the retry settles as not deployed', async () => {
    const retry = deferred<ReminderSummary>();
    const user = setup({
      getRemindersSummary: vi
        .fn()
        .mockRejectedValueOnce(OTHER_503)
        .mockReturnValueOnce(retry.promise),
    });
    await pickApp({ user, appId: 'chores4irl' });
    await findSummaryAlert();
    await user.click(retryButton());

    await act(async () => {
      retry.reject(NOT_DEPLOYED);
    });

    expect(summaryAlert()).toHaveTextContent(strings.remindersNotDeployedTitle);
    expect(screen.queryByRole('button', { name: strings.remindersRetry })).toBeNull();
    expect(screen.getByRole('heading', { name: strings.remindersHeading })).toHaveFocus();
  });
});

describe('Reminders Refresh', () => {
  it('re-requests the summary in place, keeps focus, and ignores a second click', async () => {
    const refresh = deferred<ReminderSummary>();
    const getRemindersSummary = vi
      .fn()
      .mockResolvedValueOnce(summaryOf())
      .mockReturnValueOnce(refresh.promise);
    const user = setup({ getRemindersSummary });
    await pickApp({ user, appId: 'chores4irl' });
    await screen.findByText(strings.remindersFactCatalog);
    expect(loadedRegion()).toHaveTextContent(strings.remindersLoaded({ appId: 'chores4irl' }));

    await user.click(refreshButton());

    expect(getRemindersSummary).toHaveBeenCalledTimes(2);
    expect(screen.getByText(strings.remindersFactCatalog)).toBeTruthy();
    expect(refreshButton()).toHaveFocus();
    expect(refreshButton()).toHaveAttribute('aria-disabled', 'true');
    expect(refreshButton()).toHaveAttribute('aria-busy', 'true');
    expect(refreshButton()).not.toBeDisabled();
    expect(screen.getByRole('region', { name: strings.remindersHeading })).not.toHaveAttribute(
      'aria-busy',
    );

    await user.click(refreshButton());
    expect(getRemindersSummary).toHaveBeenCalledTimes(2);

    await act(async () => {
      refresh.resolve(summaryOf({ counts: { groups: 4, items: 5, preferences: 6 } }));
    });
    expect(screen.getByText('5')).toBeTruthy();
    expect(refreshButton()).not.toHaveAttribute('aria-busy');
    expect(refreshButton()).toHaveFocus();
  });

  it('does not rewrite the Loaded announcement', async () => {
    const getRemindersSummary = vi.fn().mockResolvedValue(summaryOf());
    const user = setup({ getRemindersSummary });
    await pickApp({ user, appId: 'chores4irl' });
    await screen.findByText(strings.remindersFactCatalog);
    const region = loadedRegion();
    const writes: string[] = [];
    const observer = new MutationObserver(() => {
      writes.push(region.textContent ?? '');
    });
    observer.observe(region, { childList: true, characterData: true, subtree: true });

    await user.click(refreshButton());
    await screen.findByText(strings.remindersFactCatalog);
    await act(async () => {
      await Promise.resolve();
    });
    observer.disconnect();

    expect(writes).toEqual([]);
    expect(region).toHaveTextContent(strings.remindersLoaded({ appId: 'chores4irl' }));
  });

  it('keeps the summary and shows the stale-aware alert when Refresh fails, and Retry re-requests only the summary', async () => {
    const getRemindersSummary = vi
      .fn()
      .mockResolvedValueOnce(summaryOf())
      .mockRejectedValueOnce(OTHER_503)
      .mockResolvedValueOnce(summaryOf({ counts: { groups: 9, items: 9, preferences: 9 } }));
    const user = setup({ getRemindersSummary });
    await pickApp({ user, appId: 'chores4irl' });
    await screen.findByText(strings.remindersFactCatalog);

    await user.click(refreshButton());

    const alert = await findSummaryAlert();
    expect(alert).toHaveTextContent(strings.remindersSummaryFailedStale({ appId: 'chores4irl' }));
    expect(screen.getByText('41')).toBeTruthy();

    await user.click(retryButton());
    expect(getRemindersSummary).toHaveBeenCalledTimes(3);
    expect(await screen.findAllByText('9')).toHaveLength(3);
    expect(summaryAlertOrNull()).toBeNull();
  });

  it('bumps reloadToken on Refresh only, never on Retry, an ignored click or an app change', async () => {
    const pending = deferred<ReminderSummary>();
    const getRemindersSummary = vi
      .fn()
      .mockResolvedValueOnce(summaryOf())
      .mockReturnValueOnce(pending.promise)
      .mockRejectedValueOnce(OTHER_503)
      .mockResolvedValue(summaryOf());
    const user = setup({ getRemindersSummary });
    const section = () => screen.getByRole('region', { name: strings.remindersHeading });
    expect(section()).toHaveAttribute('data-reload-token', '0');
    await pickApp({ user, appId: 'chores4irl' });
    await screen.findByText(strings.remindersFactCatalog);
    expect(section()).toHaveAttribute('data-reload-token', '0');

    await user.click(refreshButton());
    expect(section()).toHaveAttribute('data-reload-token', '1');
    await user.click(refreshButton());
    expect(section()).toHaveAttribute('data-reload-token', '1');
    await act(async () => {
      pending.reject(OTHER_503);
    });
    await findSummaryAlert();

    await user.click(retryButton());
    await screen.findByText(strings.remindersFactCatalog);
    expect(section()).toHaveAttribute('data-reload-token', '1');

    await pickApp({ user, appId: 'urls4irl' });
    expect(section()).toHaveAttribute('data-reload-token', '1');
  });

  it('re-announces Loaded when Retry succeeds after a failed Refresh', async () => {
    const getRemindersSummary = vi
      .fn()
      .mockResolvedValueOnce(summaryOf())
      .mockRejectedValueOnce(OTHER_503)
      .mockResolvedValueOnce(summaryOf());
    const user = setup({ getRemindersSummary });
    await pickApp({ user, appId: 'chores4irl' });
    await screen.findByText(strings.remindersFactCatalog);
    await user.click(refreshButton());
    await findSummaryAlert();
    const region = loadedRegion();
    const writes: string[] = [];
    const observer = new MutationObserver(() => {
      writes.push(region.textContent ?? '');
    });
    observer.observe(region, { childList: true, characterData: true, subtree: true });

    await user.click(retryButton());
    await act(async () => {
      await Promise.resolve();
    });
    observer.disconnect();

    expect(writes.at(-1)).toBe(strings.remindersLoaded({ appId: 'chores4irl' }));
  });

  it('treats Refresh after a failed first load as a fresh load and keeps focus off the heading', async () => {
    const user = setup({
      getRemindersSummary: vi.fn().mockRejectedValueOnce(OTHER_503).mockResolvedValue(summaryOf()),
    });
    await pickApp({ user, appId: 'chores4irl' });
    await findSummaryAlert();

    await user.click(refreshButton());

    expect(await screen.findByText(strings.remindersFactCatalog)).toBeTruthy();
    expect(screen.getByRole('heading', { name: strings.remindersHeading })).not.toHaveFocus();
  });

  it('replaces the content with the banner when Refresh settles as app not found', async () => {
    const user = setup({
      getRemindersSummary: vi
        .fn()
        .mockResolvedValueOnce(summaryOf())
        .mockRejectedValueOnce(UNKNOWN_APP),
    });
    await pickApp({ user, appId: 'chores4irl' });
    await screen.findByText(strings.remindersFactCatalog);

    await user.click(refreshButton());

    expect(await findSummaryAlert()).toHaveTextContent(strings.remindersNotFoundTitle);
    expect(screen.queryByText(strings.remindersFactCatalog)).toBeNull();
    expect(loadedRegion()).toBeEmptyDOMElement();
  });
});

describe('Reminders pause and resume controls', () => {
  function pauseTrigger() {
    return screen.getByRole('button', { name: strings.remindersPauseTrigger });
  }

  function controlsAlert() {
    return document.querySelector('.reminders__controls [role="alert"]') as HTMLElement;
  }

  async function confirmPause(user: ReturnType<typeof userEvent.setup>) {
    await user.click(pauseTrigger());
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', {
        name: strings.remindersPauseTrigger,
      }),
    );
  }

  async function loadApp(user: ReturnType<typeof userEvent.setup>) {
    await pickApp({ user, appId: 'chores4irl' });
    await screen.findByText(strings.remindersFactCatalog);
  }

  it('shows Paused in the banner and facts after a pause, with one summary request', async () => {
    const getRemindersSummary = vi.fn().mockResolvedValue(summaryOf());
    const updateRemindersSettings = vi
      .fn()
      .mockResolvedValue({ ...summaryOf().settings, paused: true });
    const user = setup({ getRemindersSummary, updateRemindersSettings });
    await loadApp(user);

    await confirmPause(user);

    expect(await screen.findByText(strings.remindersPausedTitle)).toBeTruthy();
    expect(screen.getByText(strings.remindersStatusPaused)).toBeTruthy();
    expect(screen.getByRole('button', { name: strings.remindersResumeTrigger })).toBeTruthy();
    expect(getRemindersSummary).toHaveBeenCalledTimes(1);
  });

  it('locks the select, Refresh and Retry while a write runs, then releases them', async () => {
    const pending = deferred<ReminderSummary['settings']>();
    const getRemindersSummary = vi.fn().mockResolvedValue(summaryOf());
    const user = setup({
      getRemindersSummary,
      updateRemindersSettings: vi.fn().mockReturnValue(pending.promise),
      knownApps: { ...KNOWN_APPS, status: 'incomplete' },
    });
    await loadApp(user);
    const select = screen.getByLabelText(strings.remindersAppLabel);
    const hint = document.getElementById(select.getAttribute('aria-describedby') as string);
    expect(hint).toHaveTextContent(strings.remindersAppsIncomplete);

    await confirmPause(user);

    const locked = strings.remindersAppLockedWrite({ appId: 'chores4irl' });
    expect(hint).toHaveTextContent(locked);
    expect(select).toHaveAttribute('aria-disabled', 'true');
    expect(refreshButton()).toHaveAttribute('aria-disabled', 'true');
    expect(refreshButton()).toHaveAttribute('aria-describedby', hint?.id);
    await user.selectOptions(select, 'urls4irl');
    await user.click(refreshButton());
    expect(getRemindersSummary).toHaveBeenCalledTimes(1);
    expect((select as HTMLSelectElement).value).toBe('chores4irl');

    await act(async () => {
      pending.resolve({ ...summaryOf().settings, paused: true });
    });
    expect(hint).toHaveTextContent(strings.remindersAppsIncomplete);
    expect(select).not.toHaveAttribute('aria-disabled');
    expect(refreshButton()).not.toHaveAttribute('aria-disabled');
  });

  it('releases the lock after a failed write', async () => {
    const user = setup({
      getRemindersSummary: vi.fn().mockResolvedValue(summaryOf()),
      updateRemindersSettings: vi.fn().mockRejectedValue(new TypeError('Failed to fetch')),
    });
    await loadApp(user);

    await confirmPause(user);

    expect(controlsAlert()).toHaveTextContent(strings.remindersReasonNetwork);
    expect(screen.getByLabelText(strings.remindersAppLabel)).not.toHaveAttribute('aria-disabled');
    expect(refreshButton()).not.toHaveAttribute('aria-disabled');
  });

  it('blocks the controls while a Refresh is pending and Refresh is aria-disabled', async () => {
    const refreshing = deferred<ReminderSummary>();
    const user = setup({
      getRemindersSummary: vi
        .fn()
        .mockResolvedValueOnce(summaryOf())
        .mockReturnValueOnce(refreshing.promise),
    });
    await loadApp(user);

    await user.click(refreshButton());

    expect(pauseTrigger()).toHaveAttribute('aria-disabled', 'true');
    await act(async () => {
      refreshing.resolve(summaryOf());
    });
    expect(pauseTrigger()).not.toHaveAttribute('aria-disabled');
  });

  it('changes the sentence and label together when a Refresh returns paused flipped', async () => {
    const user = setup({
      getRemindersSummary: vi
        .fn()
        .mockResolvedValueOnce(summaryOf())
        .mockResolvedValueOnce(summaryOf({ settings: { ...summaryOf().settings, paused: true } })),
    });
    await loadApp(user);

    await user.click(refreshButton());

    expect(
      await screen.findByText(strings.remindersPauseStatusPaused({ appId: 'chores4irl' })),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: strings.remindersResumeTrigger })).toBeTruthy();
  });

  it('still writes over a stale summary after a failed Refresh', async () => {
    const updateRemindersSettings = vi
      .fn()
      .mockResolvedValue({ ...summaryOf().settings, paused: true });
    const user = setup({
      getRemindersSummary: vi
        .fn()
        .mockResolvedValueOnce(summaryOf())
        .mockRejectedValueOnce(new ApiError({ status: 500, message: 'boom' })),
      updateRemindersSettings,
    });
    await loadApp(user);
    await user.click(refreshButton());
    await screen.findByText(strings.remindersSummaryFailedStale({ appId: 'chores4irl' }));

    await confirmPause(user);

    expect(updateRemindersSettings).toHaveBeenCalledWith({
      appId: 'chores4irl',
      patch: { paused: true },
    });
    expect(await screen.findByText(strings.remindersPausedTitle)).toBeTruthy();
  });

  it('reloads the summary once after a refused write and keeps the trigger focused when it is ready', async () => {
    const reload = deferred<ReminderSummary>();
    const getRemindersSummary = vi
      .fn()
      .mockResolvedValueOnce(summaryOf())
      .mockReturnValueOnce(reload.promise);
    const updateRemindersSettings = vi.fn().mockRejectedValue(UNKNOWN_APP);
    const user = setup({ getRemindersSummary, updateRemindersSettings });
    await loadApp(user);

    await confirmPause(user);

    await vi.waitFor(() => expect(getRemindersSummary).toHaveBeenCalledTimes(2));
    expect(controlsAlert()).toHaveTextContent(strings.remindersReasonAppNotFound);
    // While the reload is pending the controls are blocked and a second write is not sent.
    expect(pauseTrigger()).toHaveAttribute('aria-disabled', 'true');
    await user.click(pauseTrigger());
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(updateRemindersSettings).toHaveBeenCalledTimes(1);

    await act(async () => {
      reload.resolve(summaryOf());
    });
    expect(pauseTrigger()).not.toHaveAttribute('aria-disabled');
    expect(pauseTrigger()).toHaveFocus();
    expect(getRemindersSummary).toHaveBeenCalledTimes(2);
  });

  it('focuses the heading when the refused-write reload lands in a banner', async () => {
    const getRemindersSummary = vi
      .fn()
      .mockResolvedValueOnce(summaryOf())
      .mockRejectedValueOnce(UNKNOWN_APP);
    const user = setup({
      getRemindersSummary,
      updateRemindersSettings: vi.fn().mockRejectedValue(UNKNOWN_APP),
    });
    await loadApp(user);

    await confirmPause(user);

    expect(await screen.findByText(strings.remindersNotFoundTitle)).toBeTruthy();
    expect(screen.getByRole('heading', { name: strings.remindersHeading, level: 2 })).toHaveFocus();
  });

  it('focuses the heading when the refused-write reload lands in the not-deployed banner', async () => {
    const getRemindersSummary = vi
      .fn()
      .mockResolvedValueOnce(summaryOf())
      .mockRejectedValueOnce(NOT_DEPLOYED);
    const user = setup({
      getRemindersSummary,
      updateRemindersSettings: vi.fn().mockRejectedValue(NOT_DEPLOYED),
    });
    await loadApp(user);

    await confirmPause(user);

    expect(await screen.findByText(strings.remindersNotDeployedTitle)).toBeTruthy();
    expect(screen.getByRole('heading', { name: strings.remindersHeading, level: 2 })).toHaveFocus();
  });

  it('leaves the controls usable when the refused-write reload itself fails', async () => {
    const getRemindersSummary = vi
      .fn()
      .mockResolvedValueOnce(summaryOf())
      .mockRejectedValueOnce(new ApiError({ status: 500, message: 'boom' }));
    const user = setup({
      getRemindersSummary,
      updateRemindersSettings: vi.fn().mockRejectedValue(NOT_DEPLOYED),
    });
    await loadApp(user);

    await confirmPause(user);

    await screen.findByText(strings.remindersSummaryFailedStale({ appId: 'chores4irl' }));
    expect(pauseTrigger()).not.toHaveAttribute('aria-disabled');
    // A reload after a refusal never bumps the lists' reload token.
    expect(document.querySelector('section.reminders')).toHaveAttribute('data-reload-token', '0');
  });

  it('locks Retry while a write runs over a stale summary, and releases it after', async () => {
    const pending = deferred<ReminderSummary['settings']>();
    const getRemindersSummary = vi
      .fn()
      .mockResolvedValueOnce(summaryOf())
      .mockRejectedValueOnce(new ApiError({ status: 500, message: 'boom' }))
      .mockResolvedValue(summaryOf());
    const user = setup({
      getRemindersSummary,
      updateRemindersSettings: vi.fn().mockReturnValue(pending.promise),
    });
    await loadApp(user);
    await user.click(refreshButton());
    await screen.findByText(strings.remindersSummaryFailedStale({ appId: 'chores4irl' }));
    expect(getRemindersSummary).toHaveBeenCalledTimes(2);

    await confirmPause(user);

    const select = screen.getByLabelText(strings.remindersAppLabel);
    const hintId = select.getAttribute('aria-describedby') as string;
    expect(retryButton()).toHaveAttribute('aria-disabled', 'true');
    expect(retryButton()).toHaveAttribute('aria-describedby', hintId);
    expect(document.getElementById(hintId)).toHaveTextContent(
      strings.remindersAppLockedWrite({ appId: 'chores4irl' }),
    );
    await user.click(retryButton());
    expect(getRemindersSummary).toHaveBeenCalledTimes(2);

    await act(async () => {
      pending.resolve({ ...summaryOf().settings, paused: true });
    });
    expect(retryButton()).not.toHaveAttribute('aria-disabled');
    await user.click(retryButton());
    await vi.waitFor(() => expect(getRemindersSummary).toHaveBeenCalledTimes(3));
  });

  it('keeps a cap override in the facts card after a pause', async () => {
    const withOverride = { ...summaryOf().settings, capOverride: 7, effectiveCap: 7 };
    const user = setup({
      getRemindersSummary: vi
        .fn()
        .mockResolvedValue(summaryOf({ settings: { ...withOverride, capSource: 'override' } })),
      updateRemindersSettings: vi
        .fn()
        .mockResolvedValue({ ...withOverride, capSource: 'override', paused: true }),
    });
    await loadApp(user);
    const capText = strings.remindersCapSource({ cap: 7, source: 'override' });
    expect(screen.getByText(capText)).toBeTruthy();

    await confirmPause(user);

    expect(await screen.findByText(strings.remindersPausedTitle)).toBeTruthy();
    expect(screen.getByText(capText)).toBeTruthy();
  });

  it('does not reload for a 500', async () => {
    const getRemindersSummary = vi.fn().mockResolvedValue(summaryOf());
    const user = setup({
      getRemindersSummary,
      updateRemindersSettings: vi
        .fn()
        .mockRejectedValue(new ApiError({ status: 500, message: 'boom' })),
    });
    await loadApp(user);

    await confirmPause(user);

    expect(controlsAlert()).toHaveTextContent('boom');
    expect(getRemindersSummary).toHaveBeenCalledTimes(1);
  });
});

describe('Reminders Loaded announcement', () => {
  it('is empty before the summary settles, written once on success, and cleared on an app change', async () => {
    const pending = deferred<ReminderSummary>();
    const getRemindersSummary = vi
      .fn()
      .mockReturnValueOnce(pending.promise)
      .mockReturnValueOnce(new Promise(() => undefined));
    const user = setup({ getRemindersSummary });
    expect(loadedRegion()).toBeEmptyDOMElement();

    await pickApp({ user, appId: 'chores4irl' });
    expect(loadedRegion()).toBeEmptyDOMElement();
    await act(async () => {
      pending.resolve(summaryOf());
    });
    expect(loadedRegion()).toHaveTextContent(strings.remindersLoaded({ appId: 'chores4irl' }));

    await pickApp({ user, appId: 'urls4irl' });
    expect(loadedRegion()).toBeEmptyDOMElement();
  });
});
