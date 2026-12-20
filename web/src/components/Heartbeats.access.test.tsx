import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';

import { ApiError } from '../api/client';
import type { DeliveryApiClient, HeartbeatCheck } from '../api/deliveryClient';
import { strings } from '../strings';
import { TEST_KNOWN_APPS } from '../test-known-apps';
import { Heartbeats } from './Heartbeats';
import type { DestinationsLoadState } from './RoutesSection';

// The stub isolates the owner from the form, so the register/save ordering can be driven directly
// through submit buttons that hand the owner an `accessHost`.
vi.mock('./HeartbeatForm', () => ({
  HeartbeatForm: function HeartbeatFormStub(props: {
    check?: HeartbeatCheck;
    saving?: boolean;
    onSubmit: (submission: Record<string, unknown>) => Promise<void>;
  }) {
    const [failure, setFailure] = useState('');
    const isEdit = props.check !== undefined;
    const submit = (submission: Record<string, unknown>) => {
      setFailure('');
      props.onSubmit(submission).catch((rejection: unknown) => {
        setFailure(rejection instanceof Error ? rejection.message : 'non-error');
      });
    };
    return (
      <div>
        <button
          type="button"
          onClick={() =>
            submit(
              isEdit
                ? { label: 'New label', accessHost: 'app.example.com' }
                : { appId: 'urls4irl', name: 'site', accessHost: 'app.example.com' },
            )
          }
        >
          stub submit
        </button>
        {isEdit && (
          <button type="button" onClick={() => submit({ accessHost: 'app.example.com' })}>
            stub access only
          </button>
        )}
        {isEdit && (
          <button
            type="button"
            onClick={() => submit({ label: undefined, accessHost: 'app.example.com' })}
          >
            stub undefined key
          </button>
        )}
        <button
          type="button"
          onClick={() => submit(isEdit ? { label: 'Plain' } : { appId: 'urls4irl', name: 'plain' })}
        >
          stub plain
        </button>
        <p data-testid="stub-failure">{failure}</p>
        <p data-testid="stub-saving">{String(props.saving)}</p>
      </div>
    );
  },
}));

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

const READY: DestinationsLoadState = { status: 'ready', destinations: [] };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function buildCheck(id: number): HeartbeatCheck {
  return {
    id,
    appId: 'urls4irl',
    name: `check_${id}`,
    label: null,
    periodSeconds: 86400,
    graceSeconds: 7200,
    paused: false,
    state: 'up',
    lastPingAt: '2026-10-18T08:01:00Z',
    lastPingKind: 'success',
    downSince: null,
    deadlineAt: '2099-01-01T10:00:00Z',
    destinations: [{ name: 'ops_discord', type: 'discord', enabled: true }],
    ownerKind: 'operator',
    ownerAppId: null,
    downReason: null,
    probe: null,
    accessHostAllowlisted: false,
    createdAt: '2026-10-17T10:00:00Z',
    updatedAt: '2026-10-18T08:01:00Z',
  };
}

const CHECK_1 = buildCheck(1);

function buildClient(overrides: Record<string, Mock> = {}) {
  const client = {
    listDestinations: vi.fn().mockResolvedValue([]),
    listHeartbeats: vi.fn().mockResolvedValue([CHECK_1]),
    createHeartbeat: vi.fn().mockResolvedValue(buildCheck(9)),
    updateHeartbeat: vi.fn().mockResolvedValue({ ...CHECK_1, label: 'New label' }),
    registerAccessHost: vi
      .fn()
      .mockResolvedValue({ host: 'app.example.com', externalCheckCount: 0 }),
    ...overrides,
  };
  return client;
}

function renderSection(client: ReturnType<typeof buildClient>) {
  const onListChanged = vi.fn();
  const onAccessHostRegistered = vi.fn();
  render(
    <Heartbeats
      client={client as unknown as DeliveryApiClient}
      knownApps={TEST_KNOWN_APPS}
      destinationsState={READY}
      onListChanged={onListChanged}
      onAccessHostRegistered={onAccessHostRegistered}
    />,
  );
  return { onListChanged, onAccessHostRegistered };
}

async function openAdd() {
  const user = userEvent.setup();
  await screen.findByRole('table');
  await user.click(screen.getByRole('button', { name: strings.addHeartbeatAction }));
  return user;
}

async function openEdit() {
  const user = userEvent.setup();
  await screen.findByRole('table');
  await user.click(screen.getByRole('button', { name: 'Edit urls4irl/check_1' }));
  return user;
}

function failureText(): string {
  return screen.getByTestId('stub-failure').textContent ?? '';
}

const NOTE = strings.heartbeatAccessRegisteredNote;

describe('Heartbeats Add with an access host', () => {
  it('registers before creating and keeps accessHost out of the create args', async () => {
    const client = buildClient();
    const { onListChanged, onAccessHostRegistered } = renderSection(client);
    const user = await openAdd();

    await user.click(screen.getByRole('button', { name: 'stub submit' }));

    await waitFor(() => expect(client.createHeartbeat).toHaveBeenCalledTimes(1));
    expect(client.registerAccessHost).toHaveBeenCalledWith({ host: 'app.example.com' });
    expect(client.registerAccessHost.mock.invocationCallOrder[0]).toBeLessThan(
      client.createHeartbeat.mock.invocationCallOrder[0],
    );
    expect(client.createHeartbeat).toHaveBeenCalledWith({ appId: 'urls4irl', name: 'site' });
    expect(Object.keys(client.createHeartbeat.mock.calls[0][0])).toEqual(['appId', 'name']);
    expect(onListChanged).toHaveBeenCalledTimes(1);
    expect(onAccessHostRegistered).not.toHaveBeenCalled();
  });

  it('treats a 409 as success: creates with no note and no callback', async () => {
    const client = buildClient({
      registerAccessHost: vi.fn().mockRejectedValue(new ApiError({ status: 409, message: 'dup' })),
    });
    const { onListChanged, onAccessHostRegistered } = renderSection(client);
    const user = await openAdd();

    await user.click(screen.getByRole('button', { name: 'stub submit' }));

    await waitFor(() => expect(client.createHeartbeat).toHaveBeenCalledTimes(1));
    expect(onListChanged).toHaveBeenCalledTimes(1);
    expect(onAccessHostRegistered).not.toHaveBeenCalled();
  });

  it('a 400 register shows the message and stops with no callbacks, and the form is unlocked', async () => {
    const client = buildClient({
      registerAccessHost: vi
        .fn()
        .mockRejectedValue(new ApiError({ status: 400, message: 'bad host' })),
    });
    const { onListChanged, onAccessHostRegistered } = renderSection(client);
    const user = await openAdd();

    await user.click(screen.getByRole('button', { name: 'stub submit' }));

    await waitFor(() => expect(failureText()).toBe('bad host'));
    expect(client.createHeartbeat).not.toHaveBeenCalled();
    expect(onListChanged).not.toHaveBeenCalled();
    expect(onAccessHostRegistered).not.toHaveBeenCalled();
    // The Add form receives no submitting prop from the owner, so this is a proxy: a stuck
    // addSubmitting would make the Add toggle ignore the click (formLocked), not close the form.
    // Not locked: the Add toggle closes the open form again.
    await user.click(screen.getByRole('button', { name: strings.addHeartbeatAction }));
    expect(screen.queryByRole('button', { name: 'stub submit' })).toBeNull();
  });

  it.each([503, 500])(
    'a %i register shows the message, stops, and reloads only the Access hosts list',
    async (status) => {
      const client = buildClient({
        registerAccessHost: vi.fn().mockRejectedValue(new ApiError({ status, message: 'down' })),
      });
      const { onListChanged, onAccessHostRegistered } = renderSection(client);
      const user = await openAdd();

      await user.click(screen.getByRole('button', { name: 'stub submit' }));

      await waitFor(() => expect(failureText()).toBe('down'));
      expect(client.createHeartbeat).not.toHaveBeenCalled();
      expect(onListChanged).not.toHaveBeenCalled();
      expect(onAccessHostRegistered).toHaveBeenCalledTimes(1);
    },
  );

  it('a non-ApiError register rejection is rethrown unchanged with no note, and calls the callback once', async () => {
    const client = buildClient({
      registerAccessHost: vi.fn().mockRejectedValue(new Error('network')),
    });
    const { onListChanged, onAccessHostRegistered } = renderSection(client);
    const user = await openAdd();

    await user.click(screen.getByRole('button', { name: 'stub submit' }));

    await waitFor(() => expect(failureText()).toBe('network'));
    expect(failureText()).not.toContain(NOTE);
    expect(client.createHeartbeat).not.toHaveBeenCalled();
    expect(onListChanged).not.toHaveBeenCalled();
    expect(onAccessHostRegistered).toHaveBeenCalledTimes(1);
  });

  it('partial failure appends the note, skips onListChanged, and a retry creates once with no second note', async () => {
    const client = buildClient({
      createHeartbeat: vi
        .fn()
        .mockRejectedValueOnce(new ApiError({ status: 422, message: 'cannot create' }))
        .mockResolvedValue(buildCheck(9)),
      registerAccessHost: vi
        .fn()
        .mockResolvedValueOnce({ host: 'app.example.com', externalCheckCount: 0 })
        .mockRejectedValueOnce(new ApiError({ status: 409, message: 'dup' })),
    });
    const { onListChanged, onAccessHostRegistered } = renderSection(client);
    const user = await openAdd();

    await user.click(screen.getByRole('button', { name: 'stub submit' }));

    await waitFor(() => expect(failureText()).toBe(`cannot create ${NOTE}`));
    expect(onListChanged).not.toHaveBeenCalled();
    expect(onAccessHostRegistered).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: 'stub submit' }));

    await waitFor(() => expect(client.createHeartbeat).toHaveBeenCalledTimes(2));
    expect(client.registerAccessHost).toHaveBeenCalledTimes(2);
    expect(client.createHeartbeat.mock.calls[1][0]).toEqual({ appId: 'urls4irl', name: 'site' });
    expect(onListChanged).toHaveBeenCalledTimes(1);
    expect(onAccessHostRegistered).toHaveBeenCalledTimes(1);
  });

  it('an unknown-app 400 after a fresh register is rethrown unchanged but still calls the callback', async () => {
    const client = buildClient({
      createHeartbeat: vi
        .fn()
        .mockRejectedValue(new ApiError({ status: 400, message: 'unknown app' })),
    });
    const { onListChanged, onAccessHostRegistered } = renderSection(client);
    const user = await openAdd();

    await user.click(screen.getByRole('button', { name: 'stub submit' }));

    await waitFor(() => expect(failureText()).toBe('unknown app'));
    expect(onListChanged).not.toHaveBeenCalled();
    expect(onAccessHostRegistered).toHaveBeenCalledTimes(1);
  });

  it('a non-ApiError create rejection after a fresh register shows genericError then the note', async () => {
    const client = buildClient({
      createHeartbeat: vi.fn().mockRejectedValue(new Error('network')),
    });
    const { onAccessHostRegistered } = renderSection(client);
    const user = await openAdd();

    await user.click(screen.getByRole('button', { name: 'stub submit' }));

    await waitFor(() => expect(failureText()).toBe(`${strings.genericError} ${NOTE}`));
    expect(onAccessHostRegistered).toHaveBeenCalledTimes(1);
  });

  it('a submission with no accessHost makes no register call', async () => {
    const client = buildClient();
    const { onAccessHostRegistered } = renderSection(client);
    const user = await openAdd();

    await user.click(screen.getByRole('button', { name: 'stub plain' }));

    await waitFor(() => expect(client.createHeartbeat).toHaveBeenCalledTimes(1));
    expect(client.registerAccessHost).not.toHaveBeenCalled();
    expect(client.createHeartbeat).toHaveBeenCalledWith({ appId: 'urls4irl', name: 'plain' });
    expect(onAccessHostRegistered).not.toHaveBeenCalled();
  });
});

describe('Heartbeats Edit with an access host', () => {
  it('registers before patching and passes the same field-by-field args', async () => {
    const client = buildClient();
    const { onListChanged } = renderSection(client);
    const user = await openEdit();

    await user.click(screen.getByRole('button', { name: 'stub submit' }));

    await waitFor(() => expect(client.updateHeartbeat).toHaveBeenCalledTimes(1));
    expect(client.registerAccessHost.mock.invocationCallOrder[0]).toBeLessThan(
      client.updateHeartbeat.mock.invocationCallOrder[0],
    );
    expect(client.updateHeartbeat).toHaveBeenCalledWith({
      id: 1,
      label: 'New label',
      periodSeconds: undefined,
      graceSeconds: undefined,
      destinations: undefined,
      probe: undefined,
      accessToken: undefined,
    });
    expect(onListChanged).toHaveBeenCalledTimes(1);
  });

  it('an access-only edit registers, sends no PATCH, closes and announces with the row label', async () => {
    const client = buildClient();
    const { onListChanged, onAccessHostRegistered } = renderSection(client);
    const user = await openEdit();
    const listCalls = client.listHeartbeats.mock.calls.length;

    await user.click(screen.getByRole('button', { name: 'stub access only' }));

    await waitFor(() =>
      expect(
        screen.getByText(strings.heartbeatSavedResult({ check: 'urls4irl/check_1' })),
      ).toBeInTheDocument(),
    );
    expect(client.registerAccessHost).toHaveBeenCalledTimes(1);
    expect(client.updateHeartbeat).not.toHaveBeenCalled();
    await waitFor(() => expect(client.listHeartbeats.mock.calls.length).toBe(listCalls + 1));
    // Settle, so a second reload would show up before the exact-count checks.
    await act(async () => {});
    expect(client.listHeartbeats.mock.calls.length).toBe(listCalls + 1);
    expect(onListChanged).toHaveBeenCalledTimes(1);
    expect(onAccessHostRegistered).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'stub access only' })).toBeNull();
  });

  it('an edit whose only keys besides accessHost are undefined is access-only: no PATCH', async () => {
    const client = buildClient();
    const { onListChanged } = renderSection(client);
    const user = await openEdit();

    await user.click(screen.getByRole('button', { name: 'stub undefined key' }));

    await waitFor(() =>
      expect(
        screen.getByText(strings.heartbeatSavedResult({ check: 'urls4irl/check_1' })),
      ).toBeInTheDocument(),
    );
    expect(client.registerAccessHost).toHaveBeenCalledTimes(1);
    expect(client.updateHeartbeat).not.toHaveBeenCalled();
    expect(onListChanged).toHaveBeenCalledTimes(1);
  });

  it('an access-only edit whose row was deleted in flight calls onListChanged but neither closes nor announces', async () => {
    const registering = deferred<{ host: string; externalCheckCount: number }>();
    // A Down row makes the 30 s tick reload the list quietly (needsReload is true while any row
    // is Down); that reload no longer has row 1, which is how the row disappears while the
    // register call is still in flight. Without a Down row the tick would not reload at all.
    const DOWN_2 = { ...buildCheck(2), state: 'down' as const };
    const listHeartbeats = vi
      .fn()
      .mockResolvedValueOnce([CHECK_1, DOWN_2])
      .mockResolvedValue([DOWN_2]);
    const client = buildClient({
      listHeartbeats,
      registerAccessHost: vi.fn().mockReturnValue(registering.promise),
    });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    let onListChanged: ReturnType<typeof vi.fn>;
    try {
      ({ onListChanged } = renderSection(client));
      const user = await openEdit();
      await user.click(screen.getByRole('button', { name: 'stub access only' }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(listHeartbeats).toHaveBeenCalledTimes(2);
      await act(async () => {
        registering.resolve({ host: 'app.example.com', externalCheckCount: 0 });
        await registering.promise;
      });
      // The save's continuation (register, onListChanged, row check) has run before the negatives.
      await waitFor(() => expect(onListChanged).toHaveBeenCalledTimes(1));
    } finally {
      vi.useRealTimers();
    }

    expect(onListChanged).toHaveBeenCalledTimes(1);
    expect(client.updateHeartbeat).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'stub access only' })).toBeInTheDocument();
    expect(
      screen.queryByText(strings.heartbeatSavedResult({ check: 'urls4irl/check_1' })),
    ).toBeNull();
  });

  it('a failed register never patches, and a definite refusal calls no callback', async () => {
    const client = buildClient({
      registerAccessHost: vi
        .fn()
        .mockRejectedValue(new ApiError({ status: 403, message: 'forbidden' })),
    });
    const { onListChanged, onAccessHostRegistered } = renderSection(client);
    const user = await openEdit();

    await user.click(screen.getByRole('button', { name: 'stub submit' }));

    await waitFor(() => expect(failureText()).toBe('forbidden'));
    expect(client.updateHeartbeat).not.toHaveBeenCalled();
    expect(onListChanged).not.toHaveBeenCalled();
    expect(onAccessHostRegistered).not.toHaveBeenCalled();
  });

  it('partial failure on Edit appends the note and calls only onAccessHostRegistered', async () => {
    const client = buildClient({
      updateHeartbeat: vi.fn().mockRejectedValue(new ApiError({ status: 422, message: 'nope' })),
    });
    const { onListChanged, onAccessHostRegistered } = renderSection(client);
    const user = await openEdit();

    await user.click(screen.getByRole('button', { name: 'stub submit' }));

    await waitFor(() => expect(failureText()).toBe(`nope ${NOTE}`));
    expect(onListChanged).not.toHaveBeenCalled();
    expect(onAccessHostRegistered).toHaveBeenCalledTimes(1);
  });

  it('a 409 on Edit is success: patches with no note and no callback', async () => {
    const client = buildClient({
      registerAccessHost: vi.fn().mockRejectedValue(new ApiError({ status: 409, message: 'dup' })),
    });
    const { onListChanged, onAccessHostRegistered } = renderSection(client);
    const user = await openEdit();

    await user.click(screen.getByRole('button', { name: 'stub submit' }));

    await waitFor(() => expect(client.updateHeartbeat).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(onListChanged).toHaveBeenCalledTimes(1));
    expect(onAccessHostRegistered).not.toHaveBeenCalled();
  });

  it.each([503, 500])(
    'a %i register on Edit stops: callback once, no note, no update, no onListChanged, form unlocked',
    async (status) => {
      const client = buildClient({
        registerAccessHost: vi.fn().mockRejectedValue(new ApiError({ status, message: 'down' })),
      });
      const { onListChanged, onAccessHostRegistered } = renderSection(client);
      const user = await openEdit();

      await user.click(screen.getByRole('button', { name: 'stub submit' }));

      await waitFor(() => expect(failureText()).toBe('down'));
      expect(client.updateHeartbeat).not.toHaveBeenCalled();
      expect(onListChanged).not.toHaveBeenCalled();
      expect(onAccessHostRegistered).toHaveBeenCalledTimes(1);
      // The edit form receives `saving`; it must be back to false after the rejection.
      expect(screen.getByTestId('stub-saving').textContent).toBe('false');
    },
  );

  it('a non-ApiError update rejection after a fresh register shows genericError then the note', async () => {
    const client = buildClient({
      updateHeartbeat: vi.fn().mockRejectedValue(new Error('network')),
    });
    const { onAccessHostRegistered } = renderSection(client);
    const user = await openEdit();

    await user.click(screen.getByRole('button', { name: 'stub submit' }));

    await waitFor(() => expect(failureText()).toBe(`${strings.genericError} ${NOTE}`));
    expect(onAccessHostRegistered).toHaveBeenCalledTimes(1);
  });

  it('an unknown-app 400 on Edit is rethrown unchanged but still calls the callback once', async () => {
    const client = buildClient({
      updateHeartbeat: vi
        .fn()
        .mockRejectedValue(new ApiError({ status: 400, message: 'unknown app' })),
    });
    const { onListChanged, onAccessHostRegistered } = renderSection(client);
    const user = await openEdit();

    await user.click(screen.getByRole('button', { name: 'stub submit' }));

    await waitFor(() => expect(failureText()).toBe('unknown app'));
    expect(onListChanged).not.toHaveBeenCalled();
    expect(onAccessHostRegistered).toHaveBeenCalledTimes(1);
  });

  it('on Edit a retry after a partial failure patches once with no second note or callback', async () => {
    const client = buildClient({
      updateHeartbeat: vi
        .fn()
        .mockRejectedValueOnce(new ApiError({ status: 422, message: 'nope' }))
        .mockResolvedValue({ ...CHECK_1, label: 'New label' }),
      registerAccessHost: vi
        .fn()
        .mockResolvedValueOnce({ host: 'app.example.com', externalCheckCount: 0 })
        .mockRejectedValueOnce(new ApiError({ status: 409, message: 'dup' })),
    });
    const { onListChanged, onAccessHostRegistered } = renderSection(client);
    const user = await openEdit();

    await user.click(screen.getByRole('button', { name: 'stub submit' }));
    await waitFor(() => expect(failureText()).toBe(`nope ${NOTE}`));
    expect(onAccessHostRegistered).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: 'stub submit' }));

    await waitFor(() => expect(client.updateHeartbeat).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(onListChanged).toHaveBeenCalledTimes(1));
    expect(client.registerAccessHost).toHaveBeenCalledTimes(2);
    expect(onAccessHostRegistered).toHaveBeenCalledTimes(1);
  });

  it('an edit with no accessHost makes no register call', async () => {
    const client = buildClient();
    renderSection(client);
    const user = await openEdit();

    await user.click(screen.getByRole('button', { name: 'stub plain' }));

    await waitFor(() => expect(client.updateHeartbeat).toHaveBeenCalledTimes(1));
    expect(client.registerAccessHost).not.toHaveBeenCalled();
  });
});
