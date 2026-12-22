import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../api/client';
import type { DeliveryApiClient, DestinationSummary } from '../api/deliveryClient';
import { useDestinations } from '../hooks/useDestinations';
import type { KnownApps } from '../knownApps';
import { strings } from '../strings';
import { chooseRowAction } from '../test-row-menu';
import { DestinationsSection } from './DestinationsSection';

afterEach(() => {
  cleanup();
});

const NAME = 'ops_ntfy';
const OWNER = 'owner_app';

const KNOWN: KnownApps = {
  status: 'ready',
  options: [
    { appId: 'other_app', displayName: null },
    { appId: OWNER, displayName: null },
    { appId: 'third_app', displayName: null },
  ],
};

function build(overrides: Partial<DestinationSummary> & { name: string }): DestinationSummary {
  return {
    type: 'ntfy',
    enabled: true,
    disabledReason: null,
    config: { topic: 'family_alerts' },
    secrets: {},
    ownerKind: 'app',
    ownerAppId: OWNER,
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

/** A partial client: the section only calls the methods stubbed here. */
function buildClient(overrides: Partial<DeliveryApiClient>): DeliveryApiClient {
  return {
    listDestinations: vi.fn().mockResolvedValue([]),
    listRoutes: vi.fn().mockResolvedValue([]),
    listHeartbeats: vi.fn().mockResolvedValue([]),
    ...overrides,
  } as unknown as DeliveryApiClient;
}

/**
 * Owns `useDestinations` the way App does. `reloadOverride` wraps the reload the section gets so a
 * test can make it resolve false once (a superseded reload).
 */
function Host({
  client,
  knownApps = KNOWN,
  reloadOverride,
}: {
  client: DeliveryApiClient;
  knownApps?: KnownApps;
  reloadOverride?: (real: () => Promise<boolean>) => Promise<boolean>;
}) {
  const destinations = useDestinations({ client, enabled: true, started: true, refreshSignal: 0 });
  return (
    <DestinationsSection
      client={client}
      state={destinations.state}
      errorMessage={destinations.errorMessage}
      reload={
        reloadOverride === undefined
          ? destinations.reload
          : () => reloadOverride(destinations.reload)
      }
      latestDestinations={destinations.latestDestinations}
      knownApps={knownApps}
    />
  );
}

async function openEditor({
  user,
  name = NAME,
}: {
  user: ReturnType<typeof userEvent.setup>;
  name?: string;
}) {
  await chooseRowAction({ user, row: name, name: `Edit ${name}` });
  return screen.getByRole('dialog', { name: `Edit destination ${name}` });
}

describe('Also usable by table column', () => {
  it('shows chips for shared rows only, with an overflow pill and a full accessible list', async () => {
    const client = buildClient({
      listDestinations: vi
        .fn()
        .mockResolvedValue([
          build({ name: 'solo' }),
          build({ name: 'two', id: 2, sharedApps: ['a_app', 'b_app'] }),
          build({ name: 'many', id: 3, sharedApps: ['a_app', 'b_app', 'c_app', 'd_app'] }),
          build({ name: 'oper', id: 4, ownerKind: 'operator', ownerAppId: null }),
        ]),
    });
    render(<Host client={client} />);
    await screen.findByText('many');

    const lists = screen.getAllByRole('list', { name: /^Also usable by:/ });
    expect(lists.map((list) => list.getAttribute('aria-label'))).toEqual([
      'Also usable by: a_app, b_app',
      'Also usable by: a_app, b_app, c_app, d_app',
    ]);
    expect(within(lists[0]).getAllByRole('listitem')).toHaveLength(2);
    // Two chips and one "+2" pill for the four-app row.
    const manyItems = within(lists[1]).getAllByRole('listitem');
    expect(manyItems.map((item) => item.textContent)).toEqual(['a_app', 'b_app', '+2']);

    // Empty cells carry a screen-reader reason: every app for the operator row, none for the rest.
    const cellOf = (name: string): HTMLElement => {
      const cell = screen.getByText(name).closest('tr')?.querySelector('td.also-usable');
      if (!(cell instanceof HTMLElement)) {
        throw new Error(`no also-usable cell for ${name}`);
      }
      return cell;
    };
    expect(cellOf('oper').textContent).toBe(`—${strings.alsoUsableByEveryApp}`);
    expect(cellOf('solo').textContent).toBe(`—${strings.alsoUsableByNotShared}`);
  });
});

describe('Also usable by edit section', () => {
  it('adds a chosen app, announces it and shows it from the reloaded row', async () => {
    const user = userEvent.setup();
    let shared: string[] = [];
    const add = vi.fn().mockImplementation(async ({ appId }: { appId: string }) => {
      shared = [...shared, appId];
      return build({ name: NAME, sharedApps: shared });
    });
    const client = buildClient({
      listDestinations: vi
        .fn()
        .mockImplementation(async () => [build({ name: NAME, sharedApps: shared })]),
      addDestinationSharedApp: add,
    });
    render(<Host client={client} />);
    await screen.findByText(NAME);
    const dialog = await openEditor({ user });

    const select = within(dialog).getByRole('combobox', { name: strings.sharedAppsAddLabel });
    // Owner is never offered.
    const offered = within(select)
      .getAllByRole('option')
      .map((option) => option.textContent);
    expect(offered).toEqual([strings.sharedAppsAddPlaceholder, 'other_app', 'third_app']);

    await user.selectOptions(select, 'other_app');
    await user.click(within(dialog).getByRole('button', { name: strings.sharedAppsAddAction }));

    expect(add).toHaveBeenCalledWith({ name: NAME, appId: 'other_app' });
    expect(
      await within(dialog).findByText(strings.sharedAppsAdded({ name: NAME, app: 'other_app' })),
    ).toBeInTheDocument();
    // The list renders from the reloaded live row, and the added app is no longer offered.
    expect(
      within(dialog).getByRole('button', {
        name: strings.sharedAppsRemoveLabel({ name: NAME, app: 'other_app' }),
      }),
    ).toBeInTheDocument();
    const after = within(within(dialog).getByRole('combobox', { name: strings.sharedAppsAddLabel }))
      .getAllByRole('option')
      .map((option) => option.textContent);
    expect(after).toEqual([strings.sharedAppsAddPlaceholder, 'third_app']);
  });

  it('blocks Save, Rotate and Close while an add is in flight', async () => {
    const user = userEvent.setup();
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let shared: string[] = [];
    const add = vi.fn().mockImplementation(async () => {
      await held;
      shared = ['other_app'];
      return build({ name: NAME, type: 'webhook', sharedApps: shared });
    });
    const client = buildClient({
      listDestinations: vi
        .fn()
        .mockImplementation(async () => [
          build({ name: NAME, type: 'webhook', config: {}, sharedApps: shared }),
        ]),
      addDestinationSharedApp: add,
    });
    render(<Host client={client} />);
    await screen.findByText(NAME);
    const dialog = await openEditor({ user });

    await user.selectOptions(
      within(dialog).getByRole('combobox', { name: strings.sharedAppsAddLabel }),
      'other_app',
    );
    await user.click(within(dialog).getByRole('button', { name: strings.sharedAppsAddAction }));

    const labels = [
      strings.saveDestination({ name: NAME }),
      strings.rotateDestination({ name: NAME }),
      strings.closeEditAction,
    ];
    const states = labels.map((name) =>
      within(dialog).getByRole('button', { name }).getAttribute('aria-disabled'),
    );
    expect(states).toEqual(['true', 'true', 'true']);

    release();
    await within(dialog).findByText(strings.sharedAppsAdded({ name: NAME, app: 'other_app' }));
  });

  it('removes an app only after an in-dialog confirm, then focuses the neighbour Remove', async () => {
    const user = userEvent.setup();
    let shared = ['other_app', 'third_app'];
    const remove = vi.fn().mockImplementation(async ({ appId }: { appId: string }) => {
      shared = shared.filter((candidate) => candidate !== appId);
      return build({ name: NAME, sharedApps: shared });
    });
    const client = buildClient({
      listDestinations: vi
        .fn()
        .mockImplementation(async () => [build({ name: NAME, sharedApps: shared })]),
      removeDestinationSharedApp: remove,
    });
    render(<Host client={client} />);
    await screen.findByText(NAME);
    const dialog = await openEditor({ user });

    await user.click(
      within(dialog).getByRole('button', {
        name: strings.sharedAppsRemoveLabel({ name: NAME, app: 'other_app' }),
      }),
    );
    expect(remove).not.toHaveBeenCalled();
    // The confirm renders inside the one dialog (no second modal).
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(
      screen.getByText(strings.sharedAppsConfirmRemoveMessage({ name: NAME, app: 'other_app' })),
    ).toBeInTheDocument();

    await user.click(
      screen.getByRole('button', {
        name: strings.sharedAppsConfirmRemove({ name: NAME, app: 'other_app' }),
      }),
    );

    expect(
      await screen.findByText(strings.sharedAppsRemoved({ name: NAME, app: 'other_app' })),
    ).toBeInTheDocument();
    expect(remove).toHaveBeenCalledWith({ name: NAME, appId: 'other_app' });
    const neighbour = screen.getByRole('button', {
      name: strings.sharedAppsRemoveLabel({ name: NAME, app: 'third_app' }),
    });
    await waitFor(() => expect(neighbour).toHaveFocus());
  });

  it('Cancel on the remove confirm leaves the list and returns focus to that Remove', async () => {
    const user = userEvent.setup();
    const remove = vi.fn();
    const client = buildClient({
      listDestinations: vi
        .fn()
        .mockResolvedValue([build({ name: NAME, sharedApps: ['other_app'] })]),
      removeDestinationSharedApp: remove,
    });
    render(<Host client={client} />);
    await screen.findByText(NAME);
    const dialog = await openEditor({ user });
    const removeButton = within(dialog).getByRole('button', {
      name: strings.sharedAppsRemoveLabel({ name: NAME, app: 'other_app' }),
    });
    await user.click(removeButton);
    await user.click(screen.getByRole('button', { name: strings.cancelAction }));

    expect(remove).not.toHaveBeenCalled();
    await waitFor(() => expect(removeButton).toHaveFocus());
  });

  it('shows a refused removal (409) in the alert and leaves the list unchanged', async () => {
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi
        .fn()
        .mockResolvedValue([build({ name: NAME, sharedApps: ['other_app'] })]),
      removeDestinationSharedApp: vi.fn().mockRejectedValue(
        new ApiError({
          status: 409,
          message: 'other_app still uses ops_ntfy: 2 checks',
          code: 'shared_app_in_use',
        }),
      ),
    });
    render(<Host client={client} />);
    await screen.findByText(NAME);
    const dialog = await openEditor({ user });
    await user.click(
      within(dialog).getByRole('button', {
        name: strings.sharedAppsRemoveLabel({ name: NAME, app: 'other_app' }),
      }),
    );
    await user.click(
      screen.getByRole('button', {
        name: strings.sharedAppsConfirmRemove({ name: NAME, app: 'other_app' }),
      }),
    );

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'other_app still uses ops_ntfy: 2 checks',
    );
    expect(
      within(dialog).getByRole('button', {
        name: strings.sharedAppsRemoveLabel({ name: NAME, app: 'other_app' }),
      }),
    ).toBeInTheDocument();
  });

  it('is partial success, not success, when the reload resolves true with a stale list', async () => {
    const user = userEvent.setup();
    let listCalls = 0;
    const client = buildClient({
      listDestinations: vi.fn().mockImplementation(async () => {
        listCalls += 1;
        if (listCalls > 1) {
          throw new ApiError({ status: 502, message: 'bad gw' });
        }
        return [build({ name: NAME })];
      }),
      addDestinationSharedApp: vi
        .fn()
        .mockResolvedValue(build({ name: NAME, sharedApps: ['other_app'] })),
    });
    render(<Host client={client} />);
    await screen.findByText(NAME);
    const dialog = await openEditor({ user });
    await user.selectOptions(
      within(dialog).getByRole('combobox', { name: strings.sharedAppsAddLabel }),
      'other_app',
    );
    const addButton = within(dialog).getByRole('button', { name: strings.sharedAppsAddAction });
    await user.click(addButton);

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      strings.sharedAppsAddRefreshFailed({ name: NAME, app: 'other_app' }),
    );
    expect(
      within(dialog).queryByText(strings.sharedAppsAdded({ name: NAME, app: 'other_app' })),
    ).toBeNull();
    await waitFor(() => expect(addButton).toHaveFocus());
  });

  it('retries a superseded reload and then succeeds', async () => {
    const user = userEvent.setup();
    let shared: string[] = [];
    const listDestinations = vi
      .fn()
      .mockImplementation(async () => [build({ name: NAME, sharedApps: shared })]);
    const client = buildClient({
      listDestinations,
      addDestinationSharedApp: vi.fn().mockImplementation(async () => {
        shared = ['other_app'];
        return build({ name: NAME, sharedApps: shared });
      }),
    });
    let wrapped = 0;
    render(
      <Host
        client={client}
        reloadOverride={async (real) => {
          wrapped += 1;
          const result = await real();
          // The first reload of the flow reports "superseded"; the retry reports the real result.
          return wrapped === 1 ? false : result;
        }}
      />,
    );
    await screen.findByText(NAME);
    const dialog = await openEditor({ user });
    await user.selectOptions(
      within(dialog).getByRole('combobox', { name: strings.sharedAppsAddLabel }),
      'other_app',
    );
    await user.click(within(dialog).getByRole('button', { name: strings.sharedAppsAddAction }));

    expect(
      await within(dialog).findByText(strings.sharedAppsAdded({ name: NAME, app: 'other_app' })),
    ).toBeInTheDocument();
    expect(wrapped).toBe(2);
  });

  it('shows no controls for an operator-owned row, only the note', async () => {
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi
        .fn()
        .mockResolvedValue([build({ name: NAME, ownerKind: 'operator', ownerAppId: null })]),
    });
    render(<Host client={client} />);
    await screen.findByText(NAME);
    const dialog = await openEditor({ user });

    expect(within(dialog).getByText(strings.sharedAppsOperatorNote)).toBeInTheDocument();
    expect(within(dialog).queryByRole('combobox', { name: strings.sharedAppsAddLabel })).toBeNull();
    expect(within(dialog).queryByRole('button', { name: strings.sharedAppsAddAction })).toBeNull();
  });

  it('shows no controls for an unknown owner (fail closed)', async () => {
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([
        build({
          name: NAME,
          ownerKind: 'unknown',
          ownerAppId: null,
          sharedApps: ['other_app'],
        }),
      ]),
    });
    render(<Host client={client} />);
    await screen.findByText(NAME);
    const dialog = await openEditor({ user });

    expect(within(dialog).getByText(strings.sharedAppsUnknownOwnerHint)).toBeInTheDocument();
    expect(within(dialog).queryByRole('combobox', { name: strings.sharedAppsAddLabel })).toBeNull();
    expect(within(dialog).queryByRole('button', { name: /^Stop sharing/ })).toBeNull();
  });

  it('shows no controls while the known apps are not ready', async () => {
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([build({ name: NAME })]),
    });
    render(<Host client={client} knownApps={{ status: 'loading', options: [] }} />);
    await screen.findByText(NAME);
    const dialog = await openEditor({ user });

    expect(within(dialog).getByText(strings.sharedAppsAppsUnavailableHint)).toBeInTheDocument();
    expect(within(dialog).queryByRole('combobox', { name: strings.sharedAppsAddLabel })).toBeNull();
  });

  it('moves focus to the heading when the last addable app is added', async () => {
    const user = userEvent.setup();
    let shared: string[] = [];
    const add = vi.fn().mockImplementation(async ({ appId }: { appId: string }) => {
      shared = [...shared, appId];
      return build({ name: NAME, sharedApps: shared });
    });
    const client = buildClient({
      listDestinations: vi
        .fn()
        .mockImplementation(async () => [build({ name: NAME, sharedApps: shared })]),
      addDestinationSharedApp: add,
    });
    render(
      <Host
        client={client}
        knownApps={{
          status: 'ready',
          options: [
            { appId: OWNER, displayName: null },
            { appId: 'only_app', displayName: null },
          ],
        }}
      />,
    );
    await screen.findByText(NAME);
    const dialog = await openEditor({ user });

    await user.selectOptions(
      within(dialog).getByRole('combobox', { name: strings.sharedAppsAddLabel }),
      'only_app',
    );
    await user.click(within(dialog).getByRole('button', { name: strings.sharedAppsAddAction }));

    expect(
      await within(dialog).findByText(strings.sharedAppsAdded({ name: NAME, app: 'only_app' })),
    ).toBeInTheDocument();
    expect(within(dialog).getByText(strings.sharedAppsNoMoreApps)).toBeInTheDocument();
    expect(within(dialog).getByRole('heading', { name: strings.sharedAppsHeading })).toHaveFocus();
  });

  it('shows no controls when the known apps are incomplete (one source failed)', async () => {
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi.fn().mockResolvedValue([build({ name: NAME })]),
    });
    render(<Host client={client} knownApps={{ status: 'incomplete', options: [] }} />);
    await screen.findByText(NAME);
    const dialog = await openEditor({ user });

    expect(within(dialog).getByText(strings.sharedAppsAppsUnavailableHint)).toBeInTheDocument();
    expect(within(dialog).queryByRole('combobox', { name: strings.sharedAppsAddLabel })).toBeNull();
    expect(within(dialog).queryByRole('button', { name: /^Stop sharing/ })).toBeNull();
  });

  it('does not offer the owner or an already-shared app', async () => {
    const user = userEvent.setup();
    const client = buildClient({
      listDestinations: vi
        .fn()
        .mockResolvedValue([build({ name: NAME, sharedApps: ['other_app'] })]),
    });
    render(<Host client={client} />);
    await screen.findByText(NAME);
    const dialog = await openEditor({ user });

    const offered = within(
      within(dialog).getByRole('combobox', { name: strings.sharedAppsAddLabel }),
    )
      .getAllByRole('option')
      .map((option) => option.textContent);
    expect(offered).toEqual([strings.sharedAppsAddPlaceholder, 'third_app']);
  });
});
