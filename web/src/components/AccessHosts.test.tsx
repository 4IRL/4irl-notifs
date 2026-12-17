import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../api/client';
import type { AccessHost, DeliveryApiClient, RemoveAccessHostResult } from '../api/deliveryClient';
import { strings } from '../strings';
import { setCompactViewport } from '../test-viewport';
import { AccessHosts } from './AccessHosts';

afterEach(() => {
  cleanup();
});

const CHORES: AccessHost = { host: 'chores.4irl.app', externalCheckCount: 2 };
const DATES: AccessHost = { host: 'dates.propersi.app', externalCheckCount: 0 };
const NOTIFS: AccessHost = { host: 'notifs-admin.4irl.app', externalCheckCount: 1 };

interface Doubles {
  listAccessHosts: ReturnType<typeof vi.fn>;
  registerAccessHost: ReturnType<typeof vi.fn>;
  removeAccessHost: ReturnType<typeof vi.fn>;
}

function buildClient(overrides: Partial<Doubles> = {}): { client: DeliveryApiClient } & Doubles {
  const doubles: Doubles = {
    listAccessHosts: vi.fn().mockResolvedValue([]),
    registerAccessHost: vi.fn(),
    removeAccessHost: vi.fn(),
    ...overrides,
  };
  return { client: doubles as unknown as DeliveryApiClient, ...doubles };
}

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  let reject: (reason: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function removed(count: number): RemoveAccessHostResult {
  return { removed: true, affectedExternalChecks: count };
}

function mount({
  client,
  onChanged = vi.fn(),
  refreshSignal = 0,
}: {
  client: DeliveryApiClient;
  onChanged?: () => void;
  refreshSignal?: number;
}) {
  const view = render(
    <AccessHosts client={client} onChanged={onChanged} refreshSignal={refreshSignal} />,
  );
  return { ...view, onChanged };
}

/** Lets every pending promise continuation and effect run before a negative assertion. */
async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

function statusText(): string {
  return screen.getAllByRole('status')[0]?.textContent ?? '';
}

function alertRegionText(): string {
  return (
    document.querySelector('p.access-hosts__alert[role="alert"]')?.textContent ?? 'missing region'
  );
}

function removeButton(host: string): HTMLElement {
  return screen.getByRole('button', { name: strings.accessHostsRemoveNamed({ host }) });
}

function registerButton(): HTMLElement {
  return screen.getByRole('button', { name: strings.accessHostsRegisterSubmit });
}

function hostInput(): HTMLElement {
  return screen.getByLabelText(strings.accessHostsFieldLabel);
}

async function confirmRemove({
  user,
  host,
}: {
  user: ReturnType<typeof userEvent.setup>;
  host: string;
}) {
  await user.click(removeButton(host));
  const dialog = await screen.findByRole('dialog');
  await user.click(within(dialog).getByRole('button', { name: strings.accessHostsRemoveConfirm }));
}

describe('load states', () => {
  it('shows loading, then the empty copy', async () => {
    const pending = deferred<AccessHost[]>();
    const { client } = buildClient({ listAccessHosts: vi.fn().mockReturnValue(pending.promise) });
    mount({ client });
    expect(screen.getByText(strings.accessHostsLoading).getAttribute('aria-busy')).toBe('true');
    pending.resolve([]);
    expect(await screen.findByText(strings.accessHostsEmpty)).toBeTruthy();
  });

  it('lists hosts with singular and plural counts', async () => {
    const { client } = buildClient({
      listAccessHosts: vi.fn().mockResolvedValue([CHORES, NOTIFS]),
    });
    mount({ client });
    expect(await screen.findByText(CHORES.host)).toBeTruthy();
    expect(screen.getByText('2 external checks')).toBeTruthy();
    expect(screen.getByText('1 external check')).toBeTruthy();
  });

  it('shows the load failure with Retry, and Retry focuses the heading', async () => {
    const user = userEvent.setup();
    const second = deferred<AccessHost[]>();
    const listAccessHosts = vi
      .fn()
      .mockRejectedValueOnce(new ApiError({ status: 503, message: 'access hosts unavailable' }))
      .mockReturnValueOnce(second.promise);
    const { client } = buildClient({ listAccessHosts });
    mount({ client });
    expect(
      await screen.findByText(/Couldn't load Access hosts: access hosts unavailable/),
    ).toBeTruthy();
    await user.click(screen.getByRole('button', { name: strings.accessHostsRetry }));
    // Focus moved to the heading while the second load is still pending.
    expect(screen.getByText(strings.accessHostsLoading)).toBeTruthy();
    expect(document.activeElement?.textContent).toBe(strings.accessHostsHeading);
    second.resolve([CHORES]);
    expect(await screen.findByText(CHORES.host)).toBeTruthy();
    expect(document.activeElement?.textContent).toBe(strings.accessHostsHeading);
  });

  it('treats a malformed list payload (client rejects) as a load failure, not empty', async () => {
    const { client } = buildClient({
      listAccessHosts: vi.fn().mockRejectedValue(new Error('access hosts: malformed response')),
    });
    mount({ client });
    expect(await screen.findByText(/Couldn't load Access hosts/)).toBeTruthy();
    expect(screen.queryByText(strings.accessHostsEmpty)).toBeNull();
  });

  it('keeps the last good list when a refreshSignal quiet reload fails', async () => {
    const listAccessHosts = vi
      .fn()
      .mockResolvedValueOnce([CHORES])
      .mockRejectedValue(new Error('boom'));
    const { client } = buildClient({ listAccessHosts });
    const { rerender, onChanged } = mount({ client });
    expect(await screen.findByText(CHORES.host)).toBeTruthy();
    rerender(<AccessHosts client={client} onChanged={onChanged} refreshSignal={1} />);
    await waitFor(() => {
      expect(listAccessHosts).toHaveBeenCalledTimes(2);
    });
    await settle();
    expect(screen.getByText(CHORES.host)).toBeTruthy();
    expect(alertRegionText()).toBe('');
    expect(screen.queryByText(/Couldn't load Access hosts/)).toBeNull();
  });

  it('shows no reload-failed alert when a refreshSignal reload supersedes the one after a register', async () => {
    const user = userEvent.setup();
    const actionReload = deferred<AccessHost[]>();
    const signalReload = deferred<AccessHost[]>();
    const listAccessHosts = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockReturnValueOnce(actionReload.promise)
      .mockReturnValueOnce(signalReload.promise);
    const registerAccessHost = vi
      .fn()
      .mockResolvedValue({ host: DATES.host, externalCheckCount: 0 });
    const { client } = buildClient({ listAccessHosts, registerAccessHost });
    const { rerender, onChanged } = mount({ client });
    await screen.findByText(strings.accessHostsEmpty);
    await user.type(hostInput(), DATES.host);
    await user.click(registerButton());
    await waitFor(() => {
      expect(listAccessHosts).toHaveBeenCalledTimes(2);
    });
    rerender(<AccessHosts client={client} onChanged={onChanged} refreshSignal={1} />);
    await waitFor(() => {
      expect(listAccessHosts).toHaveBeenCalledTimes(3);
    });
    signalReload.resolve([DATES]);
    actionReload.resolve([]);
    expect(await screen.findByText(DATES.host)).toBeTruthy();
    await settle();
    expect(alertRegionText()).toBe('');
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(listAccessHosts).toHaveBeenCalledTimes(3);
  });
});

describe('register', () => {
  it('announces success, clears the input, reloads, notifies and focuses the input', async () => {
    const user = userEvent.setup();
    const listAccessHosts = vi.fn().mockResolvedValueOnce([]).mockResolvedValue([DATES]);
    const registerAccessHost = vi
      .fn()
      .mockResolvedValue({ host: DATES.host, externalCheckCount: 0 });
    const { client } = buildClient({ listAccessHosts, registerAccessHost });
    const { onChanged } = mount({ client });
    await screen.findByText(strings.accessHostsEmpty);
    await user.type(hostInput(), 'Dates.Propersi.App.');
    await user.click(registerButton());
    await waitFor(() => {
      expect(statusText()).toBe('Registered dates.propersi.app.');
    });
    expect(registerAccessHost).toHaveBeenCalledWith({ host: 'Dates.Propersi.App.' });
    expect((hostInput() as HTMLInputElement).value).toBe('');
    expect(await screen.findByText(DATES.host)).toBeTruthy();
    expect(onChanged).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(document.activeElement === hostInput()).toBe(true);
    });
  });

  it.each([
    [400, 'host is required'],
    [400, 'host must not contain spaces or control characters'],
    [400, 'enter the hostname only'],
    [400, 'host must not include a username or password'],
    [400, 'host must not include a path'],
    [400, 'wildcard hosts are not allowed'],
    [400, 'host must be a hostname, not an IP address'],
    [400, 'host must not include a port'],
    [400, 'host must not start with a dot or contain empty labels'],
    [400, 'localhost hosts are not allowed'],
    [400, 'host may contain only letters, digits, hyphens and dots'],
    [400, 'host labels must be at most 63 characters and the host at most 253'],
    [400, 'host must be a full domain name with at least one dot'],
    [409, 'access host already registered'],
  ])('shows the %i message inline: %s', async (status, message) => {
    const user = userEvent.setup();
    const registerAccessHost = vi.fn().mockRejectedValue(new ApiError({ status, message }));
    const { client, listAccessHosts } = buildClient({ registerAccessHost });
    const { onChanged } = mount({ client });
    await screen.findByText(strings.accessHostsEmpty);
    await user.type(hostInput(), 'x');
    await user.click(registerButton());
    const inline = await screen.findByText(message);
    expect(inline.getAttribute('role')).toBe('alert');
    expect(hostInput().getAttribute('aria-invalid')).toBe('true');
    expect(hostInput().getAttribute('aria-describedby')).toContain(inline.id);
    expect(document.activeElement === hostInput()).toBe(true);
    // A 4xx never reloads and never notifies.
    await settle();
    expect(listAccessHosts).toHaveBeenCalledTimes(1);
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('clears the error on input change and at submit start, and a failed submit sets it again', async () => {
    const user = userEvent.setup();
    const second = deferred<AccessHost>();
    const registerAccessHost = vi
      .fn()
      .mockRejectedValueOnce(new ApiError({ status: 400, message: 'host is required' }))
      .mockReturnValueOnce(second.promise);
    const { client } = buildClient({ registerAccessHost });
    mount({ client });
    await screen.findByText(strings.accessHostsEmpty);
    await user.click(registerButton());
    await screen.findByText('host is required');
    await user.type(hostInput(), 'a');
    expect(screen.queryByText('host is required')).toBeNull();
    await user.click(registerButton());
    expect(registerAccessHost).toHaveBeenCalledTimes(2);
    expect(screen.queryByText('host is required')).toBeNull();
    second.reject(new ApiError({ status: 400, message: 'host is required' }));
    expect(await screen.findByText('host is required')).toBeTruthy();
  });

  it('shows the generic fallback for a non-ApiError', async () => {
    const user = userEvent.setup();
    const registerAccessHost = vi.fn().mockRejectedValue(new Error('network'));
    const { client } = buildClient({ registerAccessHost });
    mount({ client });
    await screen.findByText(strings.accessHostsEmpty);
    await user.type(hostInput(), 'a.b');
    await user.click(registerButton());
    expect(await screen.findByText(strings.genericError)).toBeTruthy();
  });

  it('is single-flight with aria-busy and drops a second submit', async () => {
    const user = userEvent.setup();
    const pending = deferred<AccessHost>();
    const registerAccessHost = vi.fn().mockReturnValue(pending.promise);
    const { client } = buildClient({
      registerAccessHost,
      listAccessHosts: vi.fn().mockResolvedValue([CHORES]),
    });
    mount({ client });
    await screen.findByText(CHORES.host);
    await user.type(hostInput(), 'a.b');
    await user.click(registerButton());
    const busyButton = await screen.findByRole('button', { name: strings.accessHostsRegistering });
    expect(busyButton.getAttribute('aria-busy')).toBe('true');
    expect(busyButton.getAttribute('aria-disabled')).toBe('true');
    expect(hostInput().hasAttribute('readonly')).toBe(true);
    await user.click(busyButton);
    // Section-busy: every Remove trigger is aria-disabled and a click is dropped.
    expect(removeButton(CHORES.host).getAttribute('aria-disabled')).toBe('true');
    await user.click(removeButton(CHORES.host));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(registerAccessHost).toHaveBeenCalledTimes(1);
    pending.resolve({ host: 'a.b', externalCheckCount: 0 });
    await waitFor(() => {
      expect(statusText()).toBe('Registered a.b.');
    });
    // The dropped second submit and the dropped Remove click did not overwrite it.
    await settle();
    expect(statusText()).toBe('Registered a.b.');
    expect(registerAccessHost).toHaveBeenCalledTimes(1);
  });

  it('clears the status region at the start of the next action', async () => {
    const user = userEvent.setup();
    const second = deferred<AccessHost>();
    const registerAccessHost = vi
      .fn()
      .mockResolvedValueOnce({ host: 'a.b', externalCheckCount: 0 })
      .mockReturnValueOnce(second.promise);
    const { client } = buildClient({ registerAccessHost });
    mount({ client });
    await screen.findByText(strings.accessHostsEmpty);
    await user.type(hostInput(), 'a.b');
    await user.click(registerButton());
    await waitFor(() => {
      expect(statusText()).toBe('Registered a.b.');
    });
    await user.type(hostInput(), 'c.d');
    await user.click(registerButton());
    await waitFor(() => {
      expect(registerAccessHost).toHaveBeenCalledTimes(2);
    });
    expect(statusText()).toBe('');
    second.resolve({ host: 'c.d', externalCheckCount: 0 });
    await waitFor(() => {
      expect(statusText()).toBe('Registered c.d.');
    });
  });

  it('shows the reload-failed notice when the reload after a register fails, and clears it next action', async () => {
    const user = userEvent.setup();
    const listAccessHosts = vi
      .fn()
      .mockResolvedValueOnce([CHORES])
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValue([CHORES]);
    const registerAccessHost = vi.fn().mockResolvedValue({ host: 'a.b', externalCheckCount: 0 });
    const { client } = buildClient({ listAccessHosts, registerAccessHost });
    mount({ client });
    await screen.findByText(CHORES.host);
    await user.type(hostInput(), 'a.b');
    await user.click(registerButton());
    await waitFor(() => {
      expect(alertRegionText()).toBe("Couldn't refresh the list.");
    });
    expect(screen.getByText(CHORES.host)).toBeTruthy();
    await user.type(hostInput(), 'c.d');
    await user.click(registerButton());
    await waitFor(() => {
      expect(registerAccessHost).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(alertRegionText()).toBe('');
    });
  });

  it('reloads after a 5xx and notifies once when the host is now listed', async () => {
    const user = userEvent.setup();
    const listAccessHosts = vi.fn().mockResolvedValueOnce([]).mockResolvedValue([DATES]);
    const registerAccessHost = vi
      .fn()
      .mockRejectedValue(new ApiError({ status: 500, message: 'internal error' }));
    const { client } = buildClient({ listAccessHosts, registerAccessHost });
    const { onChanged } = mount({ client });
    await screen.findByText(strings.accessHostsEmpty);
    await user.type(hostInput(), ' Dates.Propersi.App. ');
    await user.click(registerButton());
    expect(await screen.findByText('internal error')).toBeTruthy();
    await waitFor(() => {
      expect(onChanged).toHaveBeenCalledTimes(1);
    });
    await settle();
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(listAccessHosts).toHaveBeenCalledTimes(2);
  });

  it('does not notify after a non-ApiError when the reload lacks the host', async () => {
    const user = userEvent.setup();
    const listAccessHosts = vi.fn().mockResolvedValueOnce([]).mockResolvedValue([CHORES]);
    const registerAccessHost = vi.fn().mockRejectedValue(new Error('network'));
    const { client } = buildClient({ listAccessHosts, registerAccessHost });
    const { onChanged } = mount({ client });
    await screen.findByText(strings.accessHostsEmpty);
    await user.type(hostInput(), 'dates.propersi.app');
    await user.click(registerButton());
    await screen.findByText(strings.genericError);
    await waitFor(() => {
      expect(listAccessHosts).toHaveBeenCalledTimes(2);
    });
    await settle();
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('does not notify after a non-ApiError when the reload fails', async () => {
    const user = userEvent.setup();
    const listAccessHosts = vi.fn().mockResolvedValueOnce([]).mockRejectedValue(new Error('boom'));
    const registerAccessHost = vi.fn().mockRejectedValue(new Error('network'));
    const { client } = buildClient({ listAccessHosts, registerAccessHost });
    const { onChanged } = mount({ client });
    await screen.findByText(strings.accessHostsEmpty);
    await user.type(hostInput(), 'dates.propersi.app');
    await user.click(registerButton());
    await screen.findByText(strings.genericError);
    await waitFor(() => {
      expect(listAccessHosts).toHaveBeenCalledTimes(2);
    });
    await settle();
    expect(onChanged).not.toHaveBeenCalled();
  });
});

describe('remove', () => {
  it('opens a dialog with Cancel focused, and focus returns to the trigger on cancel', async () => {
    const user = userEvent.setup();
    const { client } = buildClient({ listAccessHosts: vi.fn().mockResolvedValue([CHORES]) });
    mount({ client });
    await screen.findByText(CHORES.host);
    await user.click(removeButton(CHORES.host));
    const dialog = await screen.findByRole('dialog');
    const cancel = within(dialog).getByRole('button', { name: /Cancel/ });
    expect(document.activeElement === cancel).toBe(true);
    await user.click(cancel);
    await waitFor(() => {
      expect(document.activeElement === removeButton(CHORES.host)).toBe(true);
    });
  });

  it.each([
    [
      DATES,
      "No external checks match this host (as of the last load). Removing it changes no check's probing.",
    ],
    [
      NOTIFS,
      '1 external check matches this host (paused or not, as of the last load). It will be probed without the Access token and will go down and alert; a paused one when resumed. A check with its own Access credentials is counted but unaffected.',
    ],
    [
      CHORES,
      '2 external checks match this host (paused or not, as of the last load). They will be probed without the Access token and will go down and alert; paused ones when resumed. A check with its own Access credentials is counted but unaffected.',
    ],
  ])('the dialog notice names the count for %j', async (row, notice) => {
    const user = userEvent.setup();
    const { client } = buildClient({ listAccessHosts: vi.fn().mockResolvedValue([row]) });
    mount({ client });
    await screen.findByText(row.host);
    await user.click(removeButton(row.host));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(notice)).toBeTruthy();
  });

  it.each([
    [0, 'Removed chores.4irl.app. No external checks were affected.'],
    [
      1,
      'Removed chores.4irl.app. 1 external check matched this host and will probe without the Access token.',
    ],
    [
      5,
      'Removed chores.4irl.app. 5 external checks matched this host and will probe without the Access token.',
    ],
  ])(
    'announces the removal using affected_external_checks=%i, not the list count',
    async (affected, text) => {
      const user = userEvent.setup();
      const listAccessHosts = vi.fn().mockResolvedValueOnce([CHORES]).mockResolvedValue([]);
      const removeAccessHost = vi.fn().mockResolvedValue(removed(affected));
      const { client } = buildClient({ listAccessHosts, removeAccessHost });
      const { onChanged } = mount({ client });
      await screen.findByText(CHORES.host);
      await confirmRemove({ user, host: CHORES.host });
      await waitFor(() => {
        expect(statusText()).toBe(text);
      });
      expect(removeAccessHost).toHaveBeenCalledWith({ host: CHORES.host });
      await settle();
      expect(onChanged).toHaveBeenCalledTimes(1);
    },
  );

  it('picks the focus neighbour from the reloaded list when the next row also vanished', async () => {
    const user = userEvent.setup();
    const listAccessHosts = vi
      .fn()
      .mockResolvedValueOnce([CHORES, DATES, NOTIFS])
      .mockResolvedValueOnce([CHORES]);
    const removeAccessHost = vi.fn().mockResolvedValue(removed(0));
    const { client } = buildClient({ listAccessHosts, removeAccessHost });
    mount({ client });
    await screen.findByText(DATES.host);
    await confirmRemove({ user, host: DATES.host });
    await waitFor(() => {
      expect(document.activeElement === removeButton(CHORES.host)).toBe(true);
    });
  });

  it('moves focus to the next row, else the previous one, else the heading', async () => {
    const user = userEvent.setup();
    const listAccessHosts = vi
      .fn()
      .mockResolvedValueOnce([CHORES, DATES])
      .mockResolvedValueOnce([DATES])
      .mockResolvedValueOnce([]);
    const removeAccessHost = vi.fn().mockResolvedValue(removed(0));
    const { client } = buildClient({ listAccessHosts, removeAccessHost });
    mount({ client });
    await screen.findByText(CHORES.host);
    await confirmRemove({ user, host: CHORES.host });
    await waitFor(() => {
      expect(document.activeElement === removeButton(DATES.host)).toBe(true);
    });
    await confirmRemove({ user, host: DATES.host });
    await waitFor(() => {
      expect(document.activeElement?.textContent).toBe(strings.accessHostsHeading);
    });
  });

  it('shows the Removing label for the in-flight row, and drops a second host remove', async () => {
    const user = userEvent.setup();
    const pending = deferred<RemoveAccessHostResult>();
    const removeAccessHost = vi.fn().mockReturnValue(pending.promise);
    const registerAccessHost = vi.fn();
    const { client, listAccessHosts } = buildClient({
      listAccessHosts: vi.fn().mockResolvedValue([CHORES, DATES]),
      removeAccessHost,
      registerAccessHost,
    });
    mount({ client });
    await screen.findByText(CHORES.host);
    await user.type(hostInput(), 'a.b');
    await confirmRemove({ user, host: CHORES.host });
    const busy = await screen.findByRole('button', {
      name: strings.accessHostsRemoveNamed({ host: CHORES.host }),
    });
    expect(busy.textContent).toBe(strings.accessHostsRemoving);
    expect(busy.getAttribute('aria-disabled')).toBe('true');
    // The register button is dropped while a remove is in flight, and so is a submit.
    expect(registerButton().getAttribute('aria-disabled')).toBe('true');
    await user.click(registerButton());
    expect(registerAccessHost).not.toHaveBeenCalled();
    // A second confirm on the same host is dropped too.
    await user.click(busy);
    expect(screen.queryByRole('dialog')).toBeNull();
    await user.click(removeButton(DATES.host));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(removeAccessHost).toHaveBeenCalledTimes(1);
    // Refresh is ignored while an action runs.
    await user.click(screen.getByRole('button', { name: strings.accessHostsRefresh }));
    expect(listAccessHosts).toHaveBeenCalledTimes(1);
    pending.resolve(removed(2));
    await waitFor(() => {
      expect(statusText()).toBe(
        'Removed chores.4irl.app. 2 external checks matched this host and will probe without the Access token.',
      );
    });
    await settle();
    expect(registerAccessHost).not.toHaveBeenCalled();
    expect(removeAccessHost).toHaveBeenCalledTimes(1);
    expect(statusText()).toContain('Removed chores.4irl.app.');
  });

  it('shows no reload-failed alert and re-reads once when a remove fails during a superseding reload', async () => {
    const user = userEvent.setup();
    const actionReload = deferred<AccessHost[]>();
    const signalReload = deferred<AccessHost[]>();
    const listAccessHosts = vi
      .fn()
      .mockResolvedValueOnce([CHORES])
      .mockReturnValueOnce(actionReload.promise)
      .mockReturnValueOnce(signalReload.promise)
      .mockResolvedValue([]);
    const removeAccessHost = vi
      .fn()
      .mockRejectedValue(new ApiError({ status: 500, message: 'internal error' }));
    const { client } = buildClient({ listAccessHosts, removeAccessHost });
    const { rerender, onChanged } = mount({ client });
    await screen.findByText(CHORES.host);
    await confirmRemove({ user, host: CHORES.host });
    await waitFor(() => {
      expect(listAccessHosts).toHaveBeenCalledTimes(2);
    });
    rerender(<AccessHosts client={client} onChanged={onChanged} refreshSignal={1} />);
    await waitFor(() => {
      expect(listAccessHosts).toHaveBeenCalledTimes(3);
    });
    signalReload.resolve([]);
    actionReload.resolve([CHORES]);
    await waitFor(() => {
      expect(onChanged).toHaveBeenCalledTimes(1);
    });
    await settle();
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(alertRegionText()).toBe("Couldn't remove chores.4irl.app: internal error");
  });

  it('clears the section alert when Refresh starts', async () => {
    const user = userEvent.setup();
    const listAccessHosts = vi.fn().mockResolvedValue([CHORES]);
    const removeAccessHost = vi
      .fn()
      .mockRejectedValue(new ApiError({ status: 404, message: 'access host not found' }));
    const { client } = buildClient({ listAccessHosts, removeAccessHost });
    mount({ client });
    await screen.findByText(CHORES.host);
    await confirmRemove({ user, host: CHORES.host });
    await waitFor(() => {
      expect(alertRegionText()).toBe("Couldn't remove chores.4irl.app: access host not found");
    });
    await user.click(screen.getByRole('button', { name: strings.accessHostsRefresh }));
    expect(alertRegionText()).toBe('');
  });

  it('shows the pinned failure text in the section alert, reloads, and survives the row being dropped', async () => {
    const user = userEvent.setup();
    const listAccessHosts = vi.fn().mockResolvedValueOnce([CHORES]).mockResolvedValue([]);
    const removeAccessHost = vi
      .fn()
      .mockRejectedValue(new ApiError({ status: 500, message: 'internal error' }));
    const { client } = buildClient({ listAccessHosts, removeAccessHost });
    const { onChanged } = mount({ client });
    await screen.findByText(CHORES.host);
    await confirmRemove({ user, host: CHORES.host });
    await waitFor(() => {
      expect(alertRegionText()).toBe("Couldn't remove chores.4irl.app: internal error");
    });
    await waitFor(() => {
      expect(screen.queryByText(CHORES.host)).toBeNull();
    });
    expect(alertRegionText()).toBe("Couldn't remove chores.4irl.app: internal error");
    expect(onChanged).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(document.activeElement?.textContent).toBe(strings.accessHostsHeading);
    });
  });

  it('does not notify when a failed remove still lists the host, or when the reload fails', async () => {
    const user = userEvent.setup();
    const listAccessHosts = vi
      .fn()
      .mockResolvedValueOnce([CHORES])
      .mockResolvedValueOnce([CHORES])
      .mockRejectedValue(new Error('boom'));
    const removeAccessHost = vi
      .fn()
      .mockRejectedValue(new ApiError({ status: 404, message: 'access host not found' }));
    const { client } = buildClient({ listAccessHosts, removeAccessHost });
    const { onChanged } = mount({ client });
    await screen.findByText(CHORES.host);
    await confirmRemove({ user, host: CHORES.host });
    await waitFor(() => {
      expect(alertRegionText()).toBe("Couldn't remove chores.4irl.app: access host not found");
    });
    await waitFor(() => {
      expect(listAccessHosts).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(document.activeElement === removeButton(CHORES.host)).toBe(true);
    });
    await confirmRemove({ user, host: CHORES.host });
    await waitFor(() => {
      expect(listAccessHosts).toHaveBeenCalledTimes(3);
    });
    await settle();
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('uses the generic message for a non-ApiError failure', async () => {
    const user = userEvent.setup();
    const removeAccessHost = vi.fn().mockRejectedValue(new Error('network'));
    const { client } = buildClient({
      listAccessHosts: vi.fn().mockResolvedValue([CHORES]),
      removeAccessHost,
    });
    mount({ client });
    await screen.findByText(CHORES.host);
    await confirmRemove({ user, host: CHORES.host });
    await waitFor(() => {
      expect(alertRegionText()).toBe(`Couldn't remove ${CHORES.host}: ${strings.genericError}`);
    });
  });

  it('shows the reload-failed notice when the reload after a remove fails, then clears it next action', async () => {
    const user = userEvent.setup();
    const listAccessHosts = vi
      .fn()
      .mockResolvedValueOnce([CHORES, DATES])
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValue([CHORES, DATES]);
    const removeAccessHost = vi.fn().mockResolvedValue(removed(1));
    const { client } = buildClient({ listAccessHosts, removeAccessHost });
    mount({ client });
    await screen.findByText(CHORES.host);
    await confirmRemove({ user, host: CHORES.host });
    await waitFor(() => {
      expect(alertRegionText()).toBe("Couldn't refresh the list.");
    });
    expect(screen.getByText(CHORES.host)).toBeTruthy();
    await confirmRemove({ user, host: DATES.host });
    await waitFor(() => {
      expect(removeAccessHost).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(alertRegionText()).toBe('');
    });
  });
});

describe('compact layout', () => {
  it('renders a stacked list with host-naming Remove buttons and returns focus on cancel', async () => {
    setCompactViewport(true);
    const user = userEvent.setup();
    const { client } = buildClient({
      listAccessHosts: vi.fn().mockResolvedValue([CHORES, NOTIFS]),
    });
    mount({ client });
    await screen.findByText(CHORES.host);
    expect(screen.queryByRole('table')).toBeNull();
    expect(document.querySelectorAll('.access-hosts__list li').length).toBe(2);
    expect(removeButton(NOTIFS.host).textContent).toBe(strings.accessHostsRemove);
    await user.click(removeButton(CHORES.host));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: /Cancel/ }));
    await waitFor(() => {
      expect(document.activeElement === removeButton(CHORES.host)).toBe(true);
    });
  });
});
