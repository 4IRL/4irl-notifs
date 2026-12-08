import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';

import { ApiError } from '../api/client';
import type { DestinationSummary } from '../api/deliveryClient';
import type { KnownApps } from '../knownApps';
import { strings } from '../strings';
import { HeartbeatForm } from './HeartbeatForm';
import type { HeartbeatAddSubmission } from './HeartbeatForm';

afterEach(() => {
  cleanup();
});

const DESTINATIONS: DestinationSummary[] = [
  {
    name: 'ops_discord',
    type: 'discord',
    enabled: true,
    secretHint: null,
    createdAt: '2026-10-17T10:00:00Z',
    updatedAt: '2026-10-17T10:00:00Z',
  } as unknown as DestinationSummary,
];

const READY: KnownApps = {
  status: 'ready',
  options: [
    { appId: 'urls4irl', displayName: 'URLs4IRL' },
    { appId: 'zqapp', displayName: null },
  ],
};

function renderForm({
  knownApps = READY,
  onSubmit = vi.fn().mockResolvedValue(undefined),
  reloadKnownApps = vi.fn(),
}: {
  knownApps?: KnownApps;
  onSubmit?: Mock<(submission: HeartbeatAddSubmission) => Promise<void>>;
  reloadKnownApps?: Mock<() => void>;
} = {}) {
  const props = { onSubmit, reloadKnownApps };
  const view = render(
    <HeartbeatForm
      destinations={DESTINATIONS}
      destinationsReady
      knownApps={knownApps}
      onClose={vi.fn()}
      {...props}
    />,
  );
  return {
    ...props,
    rerenderWith: (next: KnownApps) =>
      view.rerender(
        <HeartbeatForm
          destinations={DESTINATIONS}
          destinationsReady
          knownApps={next}
          onClose={vi.fn()}
          {...props}
        />,
      ),
  };
}

function appSelect(): HTMLSelectElement {
  return screen.getByLabelText(strings.heartbeatAppIdLabel) as HTMLSelectElement;
}

function statusRegion(): HTMLElement {
  return within(appSelect().closest('.destination-form__field') as HTMLElement).getByRole('status');
}

function describedByText(element: HTMLElement): string {
  return (element.getAttribute('aria-describedby') ?? '')
    .split(' ')
    .map((id) => document.getElementById(id)?.textContent ?? '')
    .join(' ');
}

async function fillRest(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByLabelText(strings.heartbeatNameLabel), 'nightly');
}

function submitButton(): HTMLElement {
  const found = screen
    .getAllByRole('button', { name: strings.addHeartbeatAction })
    .find((element) => element.getAttribute('type') === 'submit');
  if (found === undefined) {
    throw new Error('submit button not found');
  }
  return found;
}

describe('HeartbeatForm App ID select', () => {
  it('lists "Display name (app_id)" options sorted, bare ids for unnamed apps, with a placeholder first', () => {
    renderForm();
    const labels = within(appSelect())
      .getAllByRole('option')
      .map((option) => option.textContent);
    expect(labels).toEqual([strings.heartbeatAppIdPlaceholder, 'URLs4IRL (urls4irl)', 'zqapp']);
    expect(appSelect()).not.toHaveAttribute('aria-disabled');
  });

  it('focuses the select on mount and submits the chosen app id', async () => {
    const user = userEvent.setup();
    const { onSubmit } = renderForm();
    expect(appSelect()).toHaveFocus();

    await user.selectOptions(appSelect(), 'urls4irl');
    await fillRest(user);
    await user.click(submitButton());

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ appId: 'urls4irl', name: 'nightly' });
  });

  it('refuses to submit with nothing chosen, shows the field error and focuses the select', async () => {
    const user = userEvent.setup();
    const { onSubmit } = renderForm();
    await fillRest(user);
    screen.getByLabelText(strings.heartbeatNameLabel).focus();

    await user.click(submitButton());

    expect(onSubmit).not.toHaveBeenCalled();
    expect(appSelect()).toHaveAttribute('aria-invalid', 'true');
    expect(describedByText(appSelect())).toContain(strings.invalidHeartbeatAppId);
    expect(appSelect()).toHaveFocus();
  });

  it('is blocked with one Loading option while the first load is pending', () => {
    renderForm({ knownApps: { status: 'loading', options: [] } });
    expect(appSelect()).toHaveAttribute('aria-disabled', 'true');
    expect(appSelect()).not.toBeDisabled();
    expect(
      within(appSelect())
        .getAllByRole('option')
        .map((option) => option.textContent),
    ).toEqual([strings.appsLoading]);
    expect(statusRegion()).toHaveTextContent(strings.appsLoading);
    expect(appSelect()).toHaveFocus();
  });

  it('is blocked with a pointer to the Apps tab when there are no apps', () => {
    renderForm({ knownApps: { status: 'none', options: [] } });
    expect(appSelect()).toHaveAttribute('aria-disabled', 'true');
    expect(describedByText(appSelect())).toContain(strings.heartbeatAppIdNone);
    expect(appSelect()).toHaveFocus();
  });

  it('offers the loaded options with a visible note when one list failed', () => {
    renderForm({ knownApps: { ...READY, status: 'incomplete' } });
    expect(appSelect()).not.toHaveAttribute('aria-disabled');
    expect(within(appSelect()).getAllByRole('option')).toHaveLength(3);
    expect(statusRegion()).toHaveTextContent(strings.heartbeatAppIdIncomplete);
    expect(describedByText(appSelect())).toContain(strings.heartbeatAppIdIncomplete);
  });

  it('ignores changes and the keys that open the list while blocked', () => {
    renderForm({ knownApps: { status: 'none', options: [] } });
    fireEvent.change(appSelect(), { target: { value: 'urls4irl' } });
    expect(appSelect()).toHaveValue('');
    expect(fireEvent.keyDown(appSelect(), { key: 'ArrowDown' })).toBe(false);
    expect(fireEvent.keyDown(appSelect(), { key: ' ' })).toBe(false);
    expect(fireEvent.keyDown(appSelect(), { key: 'Tab' })).toBe(true);
    expect(fireEvent.mouseDown(appSelect())).toBe(false);
  });

  it('keeps the options and the selection across a refresh and never shows Loading again', async () => {
    const user = userEvent.setup();
    const { rerenderWith } = renderForm();
    await user.selectOptions(appSelect(), 'zqapp');

    rerenderWith({ ...READY, options: [...READY.options, { appId: 'extra', displayName: null }] });

    expect(appSelect()).toHaveValue('zqapp');
    expect(appSelect()).not.toHaveAttribute('aria-disabled');
    expect(screen.queryByText(strings.appsLoading)).toBeNull();
  });

  it('clears a selection a completed refresh removed, shows the error now and announces it', async () => {
    const user = userEvent.setup();
    const { rerenderWith } = renderForm();
    await user.selectOptions(appSelect(), 'zqapp');

    rerenderWith({ status: 'ready', options: [READY.options[0]] });

    expect(appSelect()).toHaveValue('');
    expect(appSelect()).toHaveAttribute('aria-invalid', 'true');
    expect(describedByText(appSelect())).toContain(strings.invalidHeartbeatAppId);
    expect(statusRegion()).toHaveTextContent(strings.heartbeatAppIdCleared);
  });

  it('keeps the selection while a refresh is reported as loading', async () => {
    const user = userEvent.setup();
    const { rerenderWith } = renderForm();
    await user.selectOptions(appSelect(), 'zqapp');

    rerenderWith({ status: 'loading', options: [] });

    // Nothing is cleared or flagged; the choice returns with the options.
    expect(appSelect()).not.toHaveAttribute('aria-invalid');
    expect(statusRegion()).not.toHaveTextContent(strings.heartbeatAppIdCleared);
    rerenderWith(READY);
    expect(appSelect()).toHaveValue('zqapp');
  });

  describe('server errors', () => {
    async function submitRejected(rejection: unknown) {
      const user = userEvent.setup();
      const onSubmit = vi.fn().mockRejectedValue(rejection);
      const view = renderForm({ onSubmit });
      await user.selectOptions(appSelect(), 'zqapp');
      await fillRest(user);
      await user.click(submitButton());
      await screen.findByRole('alert');
      return { user, ...view };
    }

    it('marks and focuses the select for the exact 400 unknown app, reloads once, clears on change', async () => {
      const { user, reloadKnownApps } = await submitRejected(
        new ApiError({ message: 'unknown app', status: 400 }),
      );

      expect(screen.getByRole('alert')).toHaveTextContent('unknown app');
      expect(appSelect()).toHaveAttribute('aria-invalid', 'true');
      expect(describedByText(appSelect())).toContain(strings.heartbeatAppIdUnknown);
      expect(appSelect()).toHaveFocus();
      expect(reloadKnownApps).toHaveBeenCalledTimes(1);

      await user.selectOptions(appSelect(), 'urls4irl');
      expect(appSelect()).not.toHaveAttribute('aria-invalid', 'true');
      expect(screen.queryByText(strings.heartbeatAppIdUnknown)).toBeNull();
    });

    it('keeps the dedicated text when the reload drops the refused app', async () => {
      const { user, rerenderWith } = await submitRejected(
        new ApiError({ message: 'unknown app', status: 400 }),
      );

      rerenderWith({ status: 'ready', options: [READY.options[0]] });

      expect(appSelect()).toHaveValue('');
      expect(describedByText(appSelect())).toContain(strings.heartbeatAppIdUnknown);
      expect(describedByText(appSelect())).not.toContain(strings.invalidHeartbeatAppId);

      await user.selectOptions(appSelect(), 'urls4irl');
      expect(screen.queryByText(strings.heartbeatAppIdUnknown)).toBeNull();
    });

    it.each([
      ['another 400', new ApiError({ message: 'unknown destination', status: 400 })],
      ['a 503', new ApiError({ message: 'app lookup unavailable', status: 503 })],
      ['a non-API failure', new Error('network')],
    ])('shows %s only in the alert and leaves the field alone', async (_name, rejection) => {
      const { reloadKnownApps } = await submitRejected(rejection);

      expect(appSelect()).not.toHaveAttribute('aria-invalid', 'true');
      expect(appSelect()).toHaveValue('zqapp');
      expect(screen.getByLabelText(strings.heartbeatNameLabel)).toHaveValue('nightly');
      expect(reloadKnownApps).not.toHaveBeenCalled();
    });
  });
});
