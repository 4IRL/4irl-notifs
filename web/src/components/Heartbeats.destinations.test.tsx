import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useRef, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../api/client';
import type { DeliveryApiClient, DestinationSummary, HeartbeatCheck } from '../api/deliveryClient';
import { strings } from '../strings';
import { TEST_KNOWN_APPS } from '../test-known-apps';
import { Heartbeats } from './Heartbeats';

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

function destination({
  name,
  ownerAppId = null,
  sharedApps = [],
}: {
  name: string;
  ownerAppId?: string | null;
  sharedApps?: string[];
}): DestinationSummary {
  return {
    id: 1,
    name,
    type: 'ntfy',
    enabled: true,
    ownerKind: ownerAppId === null ? 'operator' : 'app',
    ownerAppId,
    sharedApps,
  } as unknown as DestinationSummary;
}

const OPS = destination({ name: 'ops_ntfy' });
const CHORES = destination({ name: 'chores_ops', ownerAppId: 'chores4irl' });
const BACKUP = destination({ name: 'chores4irlbackup_ops', ownerAppId: 'chores4irlbackup' });
const URLS = destination({ name: 'urls_ops', ownerAppId: 'urls4irl' });

function buildCheck(destinationNames: string[]): HeartbeatCheck {
  return {
    id: 7,
    appId: 'urls4irl',
    name: 'nightly',
    label: null,
    periodSeconds: 86400,
    graceSeconds: 7200,
    paused: false,
    state: 'up',
    lastPingAt: '2026-10-18T08:01:00Z',
    lastPingKind: 'success',
    downSince: null,
    deadlineAt: '2099-01-01T10:00:00Z',
    destinations: destinationNames.map((name) => ({ name, type: 'ntfy', enabled: true })),
    ownerKind: 'operator',
    ownerAppId: null,
    downReason: null,
    probe: null,
    accessHostAllowlisted: false,
    createdAt: '2026-10-17T10:00:00Z',
    updatedAt: '2026-10-18T08:01:00Z',
  } as unknown as HeartbeatCheck;
}

interface HarnessOptions {
  checks?: HeartbeatCheck[];
  ready?: boolean;
  addShared?: () => Promise<unknown>;
  reload?: (apply: () => void) => Promise<boolean>;
  updateHeartbeat?: () => Promise<unknown>;
  /** The initial destination list. */
  list?: DestinationSummary[];
}

/** The real Heartbeats over a mutable "server" destination list, like App wires it. */
function renderHeartbeats({
  checks = [],
  ready = true,
  addShared = async () => undefined,
  reload = async (apply) => {
    apply();
    return true;
  },
  updateHeartbeat = async () => checks[0],
  list: initialList = [OPS, CHORES, BACKUP, URLS],
}: HarnessOptions = {}) {
  const server: { list: DestinationSummary[] } = { list: initialList };
  const controls: { setList: (next: DestinationSummary[]) => void } = { setList: () => undefined };
  const addDestinationSharedApp = vi.fn(
    async ({ name, appId }: { name: string; appId: string }) => {
      await addShared();
      server.list = server.list.map((row) =>
        row.name === name ? { ...row, sharedApps: [...row.sharedApps, appId] } : row,
      );
    },
  );
  const updateSpy = vi.fn(updateHeartbeat);
  const client = {
    listHeartbeats: vi.fn().mockResolvedValue(checks),
    addDestinationSharedApp,
    updateHeartbeat: updateSpy,
    createHeartbeat: vi.fn(),
  } as unknown as DeliveryApiClient;
  const reloadSpy = vi.fn();

  function Harness() {
    const [list, setList] = useState<DestinationSummary[]>(server.list);
    const latest = useRef(list);
    controls.setList = (next) => {
      server.list = next;
      latest.current = next;
      setList(next);
    };
    return (
      <Heartbeats
        client={client}
        knownApps={TEST_KNOWN_APPS}
        destinationsState={{ status: ready ? 'ready' : 'loading', destinations: list }}
        reloadDestinations={() => {
          reloadSpy();
          return reload(() => {
            latest.current = server.list;
            setList(server.list);
          });
        }}
        latestDestinations={() => latest.current}
      />
    );
  }
  render(<Harness />);
  return { addDestinationSharedApp, updateSpy, reloadSpy, controls };
}

async function openAdd() {
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: strings.addHeartbeatAction }));
  return user;
}

async function chooseApp({
  user,
  appId,
}: {
  user: ReturnType<typeof userEvent.setup>;
  appId: string;
}) {
  await user.selectOptions(screen.getByLabelText(strings.heartbeatAppIdLabel), appId);
}

function destinationBox(name: string): HTMLElement {
  return screen.getByRole('checkbox', { name: new RegExp(`^${name}`) });
}

function shareButton({ name, app }: { name: string; app: string }): HTMLElement {
  return screen.getByRole('button', { name: strings.heartbeatShareActionNamed({ name, app }) });
}

/** The Cancel button of the in-form share confirm (the Add card has its own Cancel too). */
function confirmCancel(): HTMLElement {
  const confirm = document.querySelector<HTMLElement>('.route-form__other-confirm');
  if (confirm === null) {
    throw new Error('share confirm not open');
  }
  return within(confirm).getByRole('button', { name: strings.cancelAction });
}

async function openOtherApps(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByText(/^Other apps' destinations/));
}

describe('Heartbeat form destinations, Add', () => {
  it('offers only operator destinations until an app is chosen, with the choose-app hint', async () => {
    renderHeartbeats();
    await openAdd();

    expect(destinationBox('ops_ntfy')).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: /^chores_ops/ })).toBeNull();
    expect(screen.getByText(strings.heartbeatDestinationsChooseApp)).toBeInTheDocument();
    // No app chosen: no inline share group.
    expect(screen.queryByText(/^Other apps' destinations/)).toBeNull();
  });

  it('offers operator and the app\'s own destinations, and lists the rest under "Other apps\' destinations"', async () => {
    renderHeartbeats();
    const user = await openAdd();
    await chooseApp({ user, appId: 'chores4irl' });

    expect(destinationBox('ops_ntfy')).toBeInTheDocument();
    expect(destinationBox('chores_ops')).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: /^chores4irlbackup_ops/ })).toBeNull();
    expect(screen.queryByRole('checkbox', { name: /^urls_ops/ })).toBeNull();
    expect(screen.getByText(strings.heartbeatOtherAppsSummary({ count: 2 }))).toBeInTheDocument();
    expect(shareButton({ name: 'chores4irlbackup_ops', app: 'chores4irl' })).toBeInTheDocument();
    expect(shareButton({ name: 'urls_ops', app: 'chores4irl' })).toBeInTheDocument();
    // Operator-owned and own rows never appear as "other apps'".
    expect(screen.queryByRole('button', { name: /Share ops_ntfy/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Share chores_ops/ })).toBeNull();
  });

  it('unticks what the new app cannot use and announces it', async () => {
    renderHeartbeats();
    const user = await openAdd();
    await chooseApp({ user, appId: 'chores4irl' });
    await user.click(destinationBox('chores_ops'));
    await user.click(destinationBox('ops_ntfy'));

    await chooseApp({ user, appId: 'urls4irl' });

    expect(destinationBox('ops_ntfy')).toBeChecked();
    expect(screen.queryByRole('checkbox', { name: /^chores_ops/ })).toBeNull();
    expect(
      screen.getByText(
        strings.heartbeatDestinationsPruned({ names: 'chores_ops', app: 'urls4irl' }),
      ),
    ).toBeInTheDocument();
  });

  it('shares inline: confirm in the form with Cancel focused, then ticks and focuses the new checkbox', async () => {
    const { addDestinationSharedApp } = renderHeartbeats();
    const user = await openAdd();
    await chooseApp({ user, appId: 'chores4irl' });
    await openOtherApps(user);

    await user.click(shareButton({ name: 'chores4irlbackup_ops', app: 'chores4irl' }));
    expect(document.activeElement).toBe(confirmCancel());
    expect(screen.queryAllByRole('dialog')).toHaveLength(0);
    expect(addDestinationSharedApp).not.toHaveBeenCalled();

    // Escape cancels only the confirm (the Add card stays) and returns focus to Share.
    await user.keyboard('{Escape}');
    expect(screen.getByRole('form', { name: strings.addHeartbeatHeading })).toBeInTheDocument();
    expect(document.activeElement).toBe(
      shareButton({ name: 'chores4irlbackup_ops', app: 'chores4irl' }),
    );

    await user.click(shareButton({ name: 'chores4irlbackup_ops', app: 'chores4irl' }));
    await user.click(
      screen.getByRole('button', { name: strings.heartbeatShareAction({ app: 'chores4irl' }) }),
    );

    await waitFor(() => expect(destinationBox('chores4irlbackup_ops')).toBeChecked());
    expect(addDestinationSharedApp).toHaveBeenCalledWith({
      name: 'chores4irlbackup_ops',
      appId: 'chores4irl',
    });
    expect(
      screen.getByText(
        strings.heartbeatShareSucceeded({ name: 'chores4irlbackup_ops', app: 'chores4irl' }),
      ),
    ).toBeInTheDocument();
    expect(screen.getByText(/· shared/)).toBeInTheDocument();
    await waitFor(() =>
      expect(document.activeElement).toBe(destinationBox('chores4irlbackup_ops')),
    );
  });

  it('a rejected share ticks nothing, shows the server message and refocuses Share', async () => {
    renderHeartbeats({
      addShared: async () => {
        throw new ApiError({ status: 400, message: 'unknown app' });
      },
    });
    const user = await openAdd();
    await chooseApp({ user, appId: 'chores4irl' });
    await openOtherApps(user);
    await user.click(shareButton({ name: 'urls_ops', app: 'chores4irl' }));
    await user.click(
      screen.getByRole('button', { name: strings.heartbeatShareAction({ app: 'chores4irl' }) }),
    );

    expect(await screen.findByText('unknown app')).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: /^urls_ops/ })).toBeNull();
    await waitFor(() =>
      expect(document.activeElement).toBe(shareButton({ name: 'urls_ops', app: 'chores4irl' })),
    );
  });

  it('Cancel on the confirm returns focus to Share and shares nothing', async () => {
    const { addDestinationSharedApp } = renderHeartbeats();
    const user = await openAdd();
    await chooseApp({ user, appId: 'chores4irl' });
    await openOtherApps(user);
    await user.click(shareButton({ name: 'urls_ops', app: 'chores4irl' }));
    await user.click(confirmCancel());

    expect(addDestinationSharedApp).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(document.activeElement).toBe(shareButton({ name: 'urls_ops', app: 'chores4irl' })),
    );
  });

  it('shows the partial-success alert and ticks nothing when every reload is superseded', async () => {
    const { reloadSpy } = renderHeartbeats({ reload: async () => false });
    const user = await openAdd();
    await chooseApp({ user, appId: 'chores4irl' });
    await openOtherApps(user);
    await user.click(shareButton({ name: 'urls_ops', app: 'chores4irl' }));
    await user.click(
      screen.getByRole('button', { name: strings.heartbeatShareAction({ app: 'chores4irl' }) }),
    );

    expect(
      await screen.findByText(
        strings.sharedAppsAddRefreshFailed({ name: 'urls_ops', app: 'chores4irl' }),
      ),
    ).toBeInTheDocument();
    expect(reloadSpy).toHaveBeenCalledTimes(3);
    expect(screen.queryByRole('checkbox', { name: /^urls_ops/ })).toBeNull();
    expect(screen.queryByText(/and ticked it/)).toBeNull();
    await waitFor(() =>
      expect(document.activeElement).toBe(shareButton({ name: 'urls_ops', app: 'chores4irl' })),
    );
  });

  it('a reload that resolves true without the share (a failed read) is unconfirmed', async () => {
    renderHeartbeats({ reload: async () => true });
    const user = await openAdd();
    await chooseApp({ user, appId: 'chores4irl' });
    await openOtherApps(user);
    await user.click(shareButton({ name: 'urls_ops', app: 'chores4irl' }));
    await user.click(
      screen.getByRole('button', { name: strings.heartbeatShareAction({ app: 'chores4irl' }) }),
    );

    expect(
      await screen.findByText(
        strings.sharedAppsAddRefreshFailed({ name: 'urls_ops', app: 'chores4irl' }),
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: /^urls_ops/ })).toBeNull();
  });

  it('succeeds on retry when a superseded reload is followed by a confirmed one', async () => {
    let attempts = 0;
    renderHeartbeats({
      reload: async (apply) => {
        attempts += 1;
        if (attempts === 1) {
          return false;
        }
        apply();
        return true;
      },
    });
    const user = await openAdd();
    await chooseApp({ user, appId: 'chores4irl' });
    await openOtherApps(user);
    await user.click(shareButton({ name: 'urls_ops', app: 'chores4irl' }));
    await user.click(
      screen.getByRole('button', { name: strings.heartbeatShareAction({ app: 'chores4irl' }) }),
    );

    await waitFor(() => expect(destinationBox('urls_ops')).toBeChecked());
  });

  it('pins the App ID and keeps the Share buttons read-only while a share is in flight, then ticks the name', async () => {
    const pending = deferred<unknown>();
    const { addDestinationSharedApp } = renderHeartbeats({ addShared: () => pending.promise });
    const user = await openAdd();
    await chooseApp({ user, appId: 'chores4irl' });
    await openOtherApps(user);
    await user.click(shareButton({ name: 'urls_ops', app: 'chores4irl' }));
    await user.click(
      screen.getByRole('button', { name: strings.heartbeatShareAction({ app: 'chores4irl' }) }),
    );

    expect(shareButton({ name: 'chores4irlbackup_ops', app: 'chores4irl' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    await user.click(shareButton({ name: 'chores4irlbackup_ops', app: 'chores4irl' }));
    expect(screen.queryByText(/^Share chores4irlbackup_ops with chores4irl\?/)).toBeNull();

    // The App ID cannot move under a share in flight.
    const appSelect = screen.getByLabelText(strings.heartbeatAppIdLabel);
    expect(appSelect).toHaveAttribute('aria-disabled', 'true');
    await chooseApp({ user, appId: 'zqapp' });
    expect(appSelect).toHaveValue('chores4irl');

    await act(async () => {
      pending.resolve(undefined);
    });

    expect(addDestinationSharedApp).toHaveBeenCalledTimes(1);
    expect(
      await screen.findByText(
        strings.heartbeatShareSucceeded({ name: 'urls_ops', app: 'chores4irl' }),
      ),
    ).toBeInTheDocument();
    expect(destinationBox('urls_ops')).toBeChecked();
    expect(appSelect).not.toHaveAttribute('aria-disabled');
  });
});

describe('Heartbeat form destinations, Edit', () => {
  const STALE_CHECK = buildCheck(['chores4irlbackup_ops']);

  async function openEdit() {
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Edit urls4irl/nightly' }));
    return { user, dialog: await screen.findByRole('dialog') };
  }

  it('keeps a saved destination the app cannot use visible, marked, and blocks Save until it is unticked', async () => {
    const { updateSpy } = renderHeartbeats({ checks: [STALE_CHECK] });
    const { user, dialog } = await openEdit();

    const box = within(dialog).getByRole('checkbox', { name: /^chores4irlbackup_ops/ });
    expect(box).toBeChecked();
    expect(
      within(dialog).getByText(strings.heartbeatDestinationNotUsableMark({ app: 'urls4irl' })),
    ).toBeInTheDocument();
    // Own and operator destinations are offered; other apps' are not.
    expect(within(dialog).getByRole('checkbox', { name: /^ops_ntfy/ })).toBeInTheDocument();
    expect(within(dialog).getByRole('checkbox', { name: /^urls_ops/ })).toBeInTheDocument();
    expect(within(dialog).queryByRole('checkbox', { name: /^chores_ops/ })).toBeNull();

    const save = within(dialog).getByRole('button', { name: strings.saveHeartbeat });
    expect(save).toHaveAttribute('aria-disabled', 'true');
    const reason = (save.getAttribute('aria-describedby') ?? '')
      .split(' ')
      .map((id) => document.getElementById(id)?.textContent ?? '')
      .join(' ');
    expect(reason).toContain(strings.heartbeatDestinationNotUsableMark({ app: 'urls4irl' }));
    await user.click(save);
    expect(updateSpy).not.toHaveBeenCalled();
    // Enter in a text field submits the form without touching Save: the guard must hold too.
    await user.type(within(dialog).getAllByRole('textbox')[0], '{Enter}');
    expect(updateSpy).not.toHaveBeenCalled();

    await user.click(box);
    await user.click(within(dialog).getByRole('checkbox', { name: /^ops_ntfy/ }));
    expect(within(dialog).getByRole('button', { name: strings.saveHeartbeat })).not.toHaveAttribute(
      'aria-disabled',
    );
    await user.click(within(dialog).getByRole('button', { name: strings.saveHeartbeat }));
    await waitFor(() => expect(updateSpy).toHaveBeenCalledTimes(1));
  });

  it('marks a ticked shared name and gates Save when a live list drops the share', async () => {
    const shared = destination({
      name: 'chores_ops',
      ownerAppId: 'chores4irl',
      sharedApps: ['urls4irl'],
    });
    const { controls } = renderHeartbeats({
      checks: [buildCheck(['chores_ops'])],
      list: [OPS, shared, BACKUP, URLS],
    });
    const { dialog } = await openEdit();
    const mark = strings.heartbeatDestinationNotUsableMark({ app: 'urls4irl' });
    expect(within(dialog).getByRole('checkbox', { name: /^chores_ops/ })).toBeChecked();
    expect(within(dialog).queryByText(mark)).toBeNull();
    expect(within(dialog).getByRole('button', { name: strings.saveHeartbeat })).not.toHaveAttribute(
      'aria-disabled',
    );

    act(() => {
      controls.setList([OPS, CHORES, BACKUP, URLS]);
    });

    expect(within(dialog).getByText(mark)).toBeInTheDocument();
    expect(within(dialog).getByRole('checkbox', { name: /^chores_ops/ })).toBeChecked();
    expect(within(dialog).getByRole('button', { name: strings.saveHeartbeat })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });

  it('marks "(not found)" only for a name absent from the registry', async () => {
    renderHeartbeats({ checks: [buildCheck(['gone_destination'])] });
    const { dialog } = await openEdit();

    expect(within(dialog).getByText(/\(not found\)/)).toBeInTheDocument();
    expect(within(dialog).queryByText(/not usable by/)).toBeNull();
  });

  it('confirms an inline share in the dialog bar with the primary tone, blocks Close and Save while pending, then focuses the new checkbox', async () => {
    const pending = deferred<unknown>();
    const { addDestinationSharedApp } = renderHeartbeats({
      checks: [buildCheck([])],
      addShared: () => pending.promise,
    });
    const { user, dialog } = await openEdit();
    await user.click(within(dialog).getByText(/^Other apps' destinations/));
    await user.click(
      within(dialog).getByRole('button', {
        name: strings.heartbeatShareActionNamed({ name: 'chores4irlbackup_ops', app: 'urls4irl' }),
      }),
    );

    // The confirm renders in the one dialog (no stacked modal) and is not danger-styled.
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    const confirm = screen.getByRole('button', {
      name: strings.heartbeatShareAction({ app: 'urls4irl' }),
    });
    expect(confirm.className).toContain('modal__button--primary');
    expect(confirm.className).not.toContain('modal__button--danger');
    expect(screen.getByText(/also covers urls4irl's routes and messages/)).toBeInTheDocument();

    await user.click(confirm);
    await waitFor(() => expect(addDestinationSharedApp).toHaveBeenCalledTimes(1));
    // In flight: Escape does not close, and Save is read-only.
    await user.keyboard('{Escape}');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(
      within(screen.getByRole('dialog')).getByRole('button', { name: strings.saveHeartbeat }),
    ).toHaveAttribute('aria-disabled', 'true');

    await act(async () => {
      pending.resolve(undefined);
    });
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(screen.getByRole('dialog')).getByRole('checkbox', {
          name: /^chores4irlbackup_ops/,
        }),
      ),
    );
    expect(
      within(screen.getByRole('dialog')).getByRole('checkbox', { name: /^chores4irlbackup_ops/ }),
    ).toBeChecked();
  });

  it('a failed share in the dialog refocuses the Share button and shows the message', async () => {
    renderHeartbeats({
      checks: [buildCheck([])],
      addShared: async () => {
        throw new ApiError({ status: 503, message: 'app lookup unavailable' });
      },
    });
    const { user, dialog } = await openEdit();
    await user.click(within(dialog).getByText(/^Other apps' destinations/));
    const name = strings.heartbeatShareActionNamed({ name: 'urls_ops', app: 'urls4irl' });
    // urls_ops is owned by urls4irl itself, so it is already usable: share a foreign one.
    expect(within(dialog).queryByRole('button', { name })).toBeNull();
    const foreign = strings.heartbeatShareActionNamed({
      name: 'chores_ops',
      app: 'urls4irl',
    });
    await user.click(within(dialog).getByRole('button', { name: foreign }));
    await user.click(
      screen.getByRole('button', { name: strings.heartbeatShareAction({ app: 'urls4irl' }) }),
    );

    expect(await screen.findByText('app lookup unavailable')).toBeInTheDocument();
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(screen.getByRole('dialog')).getByRole('button', { name: foreign }),
      ),
    );
  });
});
