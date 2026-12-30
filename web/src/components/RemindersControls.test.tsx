import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../api/client';
import type { DeliveryApiClient, ReminderSettings } from '../api/deliveryClient';
import { strings } from '../strings';
import { RemindersControls } from './RemindersControls';

afterEach(() => {
  cleanup();
});

const APP = 'chores4irl';

function settingsOf(overrides: Partial<ReminderSettings> = {}): ReminderSettings {
  return {
    paused: false,
    capOverride: null,
    effectiveCap: 100,
    capSource: 'catalog',
    capBounds: null,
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

function setup({
  update,
  settings = settingsOf(),
  summaryPending = false,
}: {
  update: ReturnType<typeof vi.fn>;
  settings?: ReminderSettings;
  summaryPending?: boolean;
}) {
  const user = userEvent.setup();
  const onSaved = vi.fn();
  const onBusyChange = vi.fn();
  const onWriteRefused = vi.fn();
  const client = { updateRemindersSettings: update } as unknown as DeliveryApiClient;
  const element = (nextSettings: ReminderSettings, pending = summaryPending) => (
    <RemindersControls
      client={client}
      appId={APP}
      settings={nextSettings}
      summaryPending={pending}
      onSaved={onSaved}
      onBusyChange={onBusyChange}
      onWriteRefused={onWriteRefused}
    />
  );
  const view = render(element(settings));
  return { user, onSaved, onBusyChange, onWriteRefused, view, element };
}

function trigger(name: string) {
  return screen.getByRole('button', { name });
}

async function confirmInDialog({
  user,
  name,
}: {
  user: ReturnType<typeof userEvent.setup>;
  name: string;
}) {
  await user.click(trigger(name));
  const dialog = screen.getByRole('dialog');
  await user.click(within(dialog).getByRole('button', { name }));
}

function pauseAlert() {
  return document.querySelector('.reminders__controls [role="alert"]') as HTMLElement;
}

function statusRegion() {
  return document.querySelector('.reminders__pause-status') as HTMLElement;
}

describe('RemindersControls pause and resume', () => {
  it('has the status and error regions in the DOM before any click', () => {
    setup({ update: vi.fn() });

    expect(statusRegion()).toHaveTextContent(strings.remindersPauseStatusActive({ appId: APP }));
    expect(statusRegion()).toHaveAttribute('aria-live', 'polite');
    expect(pauseAlert()).toBeEmptyDOMElement();
    expect(screen.queryByText(strings.remindersControlsBlocked)).toBeNull();
    expect(trigger(strings.remindersPauseTrigger)).not.toHaveAttribute('aria-pressed');
    expect(trigger(strings.remindersPauseTrigger)).not.toHaveAttribute('aria-label');
  });

  it('keeps the status sentence in step with the trigger label when settings change', () => {
    const { view, element } = setup({ update: vi.fn() });

    view.rerender(element(settingsOf({ paused: true })));

    expect(statusRegion()).toHaveTextContent(strings.remindersPauseStatusPaused({ appId: APP }));
    expect(trigger(strings.remindersResumeTrigger)).toBeTruthy();
  });

  it('names the app and the no-backfill rule in the pause dialog', async () => {
    const { user } = setup({ update: vi.fn() });

    await user.click(trigger(strings.remindersPauseTrigger));

    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(strings.remindersPauseDialogTitle)).toBeTruthy();
    expect(within(dialog).getByText(APP)).toBeTruthy();
    expect(within(dialog).getByText(strings.remindersPauseNotice({ appId: APP }))).toBeTruthy();
    expect(
      within(dialog).getByRole('button', { name: strings.remindersPauseDismiss }),
    ).toBeTruthy();
  });

  it('names the app and the no-backfill rule in the resume dialog', async () => {
    const { user } = setup({ update: vi.fn(), settings: settingsOf({ paused: true }) });

    await user.click(trigger(strings.remindersResumeTrigger));

    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(strings.remindersResumeDialogTitle)).toBeTruthy();
    expect(within(dialog).getByText(strings.remindersResumeNotice({ appId: APP }))).toBeTruthy();
    expect(
      within(dialog).getByRole('button', { name: strings.remindersResumeDismiss }),
    ).toBeTruthy();
  });

  it('sends nothing when the dialog is cancelled or dismissed with Escape', async () => {
    const update = vi.fn();
    const { user } = setup({ update });

    await user.click(trigger(strings.remindersPauseTrigger));
    await user.click(screen.getByRole('button', { name: strings.remindersPauseDismiss }));
    await user.click(trigger(strings.remindersPauseTrigger));
    await user.keyboard('{Escape}');

    expect(update).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('sends exactly {paused: true} and reports the saved settings', async () => {
    const saved = settingsOf({ paused: true, capOverride: 7 });
    const update = vi.fn().mockResolvedValue(saved);
    const { user, onSaved, onBusyChange } = setup({
      update,
      settings: settingsOf({ capOverride: 7 }),
    });

    await confirmInDialog({ user, name: strings.remindersPauseTrigger });

    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith({ appId: APP, patch: { paused: true } });
    expect(onSaved).toHaveBeenCalledWith({ appId: APP, settings: saved });
    expect(onBusyChange.mock.calls.map((call) => call[0])).toEqual([true, false]);
    expect(pauseAlert()).toBeEmptyDOMElement();
  });

  it('sends exactly {paused: false} for a resume', async () => {
    const update = vi.fn().mockResolvedValue(settingsOf());
    const { user } = setup({ update, settings: settingsOf({ paused: true }) });

    await confirmInDialog({ user, name: strings.remindersResumeTrigger });

    expect(update).toHaveBeenCalledWith({ appId: APP, patch: { paused: false } });
  });

  it.each([
    {
      label: 'a 500',
      rejection: new ApiError({ status: 500, message: 'internal error' }),
      reason: 'internal error',
    },
    {
      label: 'a 503 reminders unavailable',
      rejection: new ApiError({ status: 503, message: 'reminders unavailable' }),
      reason: strings.remindersReasonNotDeployed,
    },
    {
      label: 'a network TypeError',
      rejection: new TypeError('Failed to fetch'),
      reason: strings.remindersReasonNetwork,
    },
    {
      label: 'a malformed 2xx response',
      rejection: new Error('reminders: malformed response'),
      reason: strings.remindersReasonMalformed,
    },
  ])('shows the failure, keeps the label and focus after $label', async ({ rejection, reason }) => {
    const update = vi.fn().mockRejectedValue(rejection);
    const { user, onSaved } = setup({ update });

    await confirmInDialog({ user, name: strings.remindersPauseTrigger });

    expect(onSaved).not.toHaveBeenCalled();
    expect(pauseAlert()).toHaveTextContent(strings.remindersPauseFailed({ appId: APP, reason }));
    expect(statusRegion()).toHaveTextContent(strings.remindersPauseStatusActive({ appId: APP }));
    expect(trigger(strings.remindersPauseTrigger)).toHaveFocus();
    expect(trigger(strings.remindersPauseTrigger)).not.toHaveAttribute('aria-disabled');
  });

  it('uses the resume failure sentence for a failed resume', async () => {
    const update = vi.fn().mockRejectedValue(new ApiError({ status: 500, message: 'boom' }));
    const { user } = setup({ update, settings: settingsOf({ paused: true }) });

    await confirmInDialog({ user, name: strings.remindersResumeTrigger });

    expect(pauseAlert()).toHaveTextContent(
      strings.remindersResumeFailed({ appId: APP, reason: 'boom' }),
    );
  });

  it('clears the pause error when the next write starts', async () => {
    const pending = deferred<ReminderSettings>();
    const update = vi
      .fn()
      .mockRejectedValueOnce(new ApiError({ status: 500, message: 'boom' }))
      .mockReturnValueOnce(pending.promise);
    const { user } = setup({ update });

    await confirmInDialog({ user, name: strings.remindersPauseTrigger });
    expect(pauseAlert()).not.toBeEmptyDOMElement();

    await confirmInDialog({ user, name: strings.remindersPauseTrigger });

    expect(pauseAlert()).toBeEmptyDOMElement();
    await act(async () => {
      pending.resolve(settingsOf({ paused: true }));
    });
  });

  it('blocks the trigger while its own write runs and ignores a second activation', async () => {
    const pending = deferred<ReminderSettings>();
    const update = vi.fn().mockReturnValue(pending.promise);
    const { user } = setup({ update });

    await confirmInDialog({ user, name: strings.remindersPauseTrigger });

    const busyTrigger = trigger(strings.remindersPauseBusy);
    expect(busyTrigger).toHaveAttribute('aria-disabled', 'true');
    const note = screen.getByText(strings.remindersControlsBlocked);
    expect(busyTrigger).toHaveAttribute('aria-describedby', note.id);
    await user.click(busyTrigger);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(update).toHaveBeenCalledTimes(1);
    const section = document.querySelector('.reminders__controls') as HTMLElement;
    expect(section.lastElementChild?.id).toBe(note.id);

    await act(async () => {
      pending.resolve(settingsOf({ paused: true }));
    });
    expect(screen.queryByText(strings.remindersControlsBlocked)).toBeNull();
  });

  it('blocks the trigger, with the note, while the summary is pending', async () => {
    const update = vi.fn();
    const { user } = setup({ update, summaryPending: true });

    const blockedTrigger = trigger(strings.remindersPauseTrigger);
    expect(blockedTrigger).toHaveAttribute('aria-disabled', 'true');
    expect(blockedTrigger).toHaveAttribute(
      'aria-describedby',
      screen.getByText(strings.remindersControlsBlocked).id,
    );
    await user.click(blockedTrigger);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(update).not.toHaveBeenCalled();
  });

  it('keeps onBusyChange true across a parent re-render and releases it on unmount', async () => {
    const pending = deferred<ReminderSettings>();
    const update = vi.fn().mockReturnValue(pending.promise);
    const { user, onBusyChange, onSaved, view, element } = setup({ update });

    await confirmInDialog({ user, name: strings.remindersPauseTrigger });
    view.rerender(element(settingsOf()));
    expect(onBusyChange.mock.calls.map((call) => call[0])).toEqual([true]);

    view.unmount();
    expect(onBusyChange.mock.calls.map((call) => call[0])).toEqual([true, false]);

    await act(async () => {
      pending.resolve(settingsOf({ paused: true }));
    });
    expect(onSaved).not.toHaveBeenCalled();
    expect(onBusyChange.mock.calls.map((call) => call[0])).toEqual([true, false]);
  });

  it('asks the parent to reload after a refused write, once, after busy clears', async () => {
    const update = vi
      .fn()
      .mockRejectedValue(
        new ApiError({ status: 404, message: 'unknown app', code: 'unknown_app' }),
      );
    const { user, onBusyChange, onWriteRefused } = setup({ update });

    await confirmInDialog({ user, name: strings.remindersPauseTrigger });

    expect(onWriteRefused).toHaveBeenCalledTimes(1);
    expect(onWriteRefused).toHaveBeenCalledWith({ appId: APP });
    expect(onBusyChange.mock.calls.map((call) => call[0])).toEqual([true, false]);
    expect(pauseAlert()).toHaveTextContent(strings.remindersReasonAppNotFound);
  });

  it('asks the parent to reload after a 503 reminders unavailable refusal', async () => {
    const update = vi
      .fn()
      .mockRejectedValue(new ApiError({ status: 503, message: 'reminders unavailable' }));
    const { user, onWriteRefused } = setup({ update });

    await confirmInDialog({ user, name: strings.remindersPauseTrigger });

    expect(onWriteRefused).toHaveBeenCalledTimes(1);
    expect(onWriteRefused).toHaveBeenCalledWith({ appId: APP });
    expect(pauseAlert()).toHaveTextContent(strings.remindersReasonNotDeployed);
  });

  it('fires no callback beyond the unmount release when a refusal lands after unmount', async () => {
    const pending = deferred<ReminderSettings>();
    const update = vi.fn().mockReturnValue(pending.promise);
    const { user, onBusyChange, onSaved, onWriteRefused, view } = setup({ update });

    await confirmInDialog({ user, name: strings.remindersPauseTrigger });
    view.unmount();

    await act(async () => {
      pending.reject(new ApiError({ status: 404, message: 'unknown app', code: 'unknown_app' }));
    });

    expect(onWriteRefused).not.toHaveBeenCalled();
    expect(onSaved).not.toHaveBeenCalled();
    expect(onBusyChange.mock.calls.map((call) => call[0])).toEqual([true, false]);
  });

  it('puts no aria-label on the dialog confirm and dismiss buttons', async () => {
    const { user } = setup({ update: vi.fn() });

    await user.click(trigger(strings.remindersPauseTrigger));

    const dialog = screen.getByRole('dialog');
    const confirm = within(dialog).getByRole('button', { name: strings.remindersPauseTrigger });
    const dismiss = within(dialog).getByRole('button', { name: strings.remindersPauseDismiss });
    expect(confirm).not.toHaveAttribute('aria-label');
    expect(dismiss).not.toHaveAttribute('aria-label');
  });

  it('does not ask for a reload after a 500 or a network failure', async () => {
    const update = vi
      .fn()
      .mockRejectedValueOnce(new ApiError({ status: 500, message: 'boom' }))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const { user, onWriteRefused } = setup({ update });

    await confirmInDialog({ user, name: strings.remindersPauseTrigger });
    await confirmInDialog({ user, name: strings.remindersPauseTrigger });

    expect(update).toHaveBeenCalledTimes(2);
    expect(onWriteRefused).not.toHaveBeenCalled();
  });
});

const BOUNDS = { min: 1, max: 1000 };

function capInput() {
  return screen.getByLabelText(strings.remindersCapLabel) as HTMLInputElement;
}

function saveButton() {
  return screen.getByRole('button', { name: strings.remindersCapSave });
}

function clearButton() {
  return screen.getByRole('button', { name: strings.remindersCapClear });
}

/** Compares by identity inside a boolean so a failure never prints the DOM graph. */
function isFocused(element: HTMLElement): boolean {
  return document.activeElement === element;
}

function capStatusRegion() {
  return document.querySelector('.reminders__cap-form [role="status"]') as HTMLElement;
}

function capAlert() {
  return document.querySelector('.reminders__cap-form [role="alert"]') as HTMLElement;
}

function capFieldErrorEl() {
  return document.querySelector('.destination-form__field-error') as HTMLElement;
}

async function typeCap({
  user,
  value,
}: {
  user: ReturnType<typeof userEvent.setup>;
  value: string;
}) {
  await user.clear(capInput());
  if (value !== '') {
    await user.type(capInput(), value);
  }
}

describe('RemindersControls send cap form', () => {
  it('labels the field and shows the effective cap, source and range in its hint', () => {
    setup({ update: vi.fn(), settings: settingsOf({ capBounds: BOUNDS }) });

    const hint = strings.remindersCapHint({
      cap: 100,
      source: strings.remindersCapSourceCatalog,
      min: 1,
      max: 1000,
    });
    expect(screen.getByText(hint)).toBeTruthy();
    expect(capInput()).toHaveAttribute('aria-describedby', screen.getByText(hint).id);
    expect(capInput()).not.toHaveAttribute('aria-invalid');
    expect(capFieldErrorEl()).not.toHaveAttribute('role');
    expect(capFieldErrorEl()).toBeEmptyDOMElement();
    expect(capStatusRegion()).toBeEmptyDOMElement();
    expect(capAlert()).toBeEmptyDOMElement();
  });

  it('shows an unknown cap source raw in the hint', () => {
    const unknownSource = 'mystery' as unknown as ReminderSettings['capSource'];
    setup({
      update: vi.fn(),
      settings: settingsOf({ capBounds: BOUNDS, capSource: unknownSource }),
    });

    const hint = strings.remindersCapHint({ cap: 100, source: 'mystery', min: 1, max: 1000 });
    expect(screen.getByText(hint)).toBeTruthy();
  });

  it.each(['', '-5', '1.5', '1e2', 'abc', '0', '1001'])(
    'rejects %j client side with no client call and focuses the input',
    async (value) => {
      const update = vi.fn();
      const { user } = setup({ update, settings: settingsOf({ capBounds: BOUNDS }) });

      await typeCap({ user, value });
      await user.click(saveButton());

      expect(update).not.toHaveBeenCalled();
      expect(capFieldErrorEl()).toHaveTextContent(strings.remindersCapFieldError(BOUNDS));
      expect(capInput()).toHaveAttribute('aria-invalid', 'true');
      expect(capInput().getAttribute('aria-describedby')).toContain(capFieldErrorEl().id);
      expect(isFocused(capInput())).toBe(true);
    },
  );

  it.each([1, 1000])('accepts the bound %d and sends exactly the cap override', async (cap) => {
    const saved = settingsOf({ capBounds: BOUNDS, capOverride: cap, effectiveCap: cap });
    const update = vi.fn().mockResolvedValue(saved);
    const { user, onSaved } = setup({ update, settings: settingsOf({ capBounds: BOUNDS }) });

    await typeCap({ user, value: ` ${cap} ` });
    await user.click(saveButton());

    expect(update).toHaveBeenCalledWith({ appId: APP, patch: { capOverride: cap } });
    expect(onSaved).toHaveBeenCalledWith({ appId: APP, settings: saved });
    expect(capStatusRegion()).toHaveTextContent(strings.remindersCapSaved({ appId: APP, cap }));
  });

  it('clears the override with a null patch and reports the catalog default', async () => {
    const saved = settingsOf({ capBounds: BOUNDS, capOverride: null, effectiveCap: 100 });
    const update = vi.fn().mockResolvedValue(saved);
    const { user } = setup({
      update,
      settings: settingsOf({
        capBounds: BOUNDS,
        capOverride: 7,
        effectiveCap: 7,
        capSource: 'override',
      }),
    });

    await user.click(clearButton());

    expect(update).toHaveBeenCalledWith({ appId: APP, patch: { capOverride: null } });
    expect(capStatusRegion()).toHaveTextContent(
      strings.remindersCapReset({ appId: APP, cap: 100 }),
    );
    expect(capInput().value).toBe('');
  });

  it('keeps the draft and shows the bounds under the field for a 422 cap_out_of_range', async () => {
    const update = vi
      .fn()
      .mockRejectedValue(new ApiError({ status: 422, message: 'range', code: 'cap_out_of_range' }));
    const { user, onWriteRefused } = setup({
      update,
      settings: settingsOf({ capBounds: BOUNDS }),
    });

    await typeCap({ user, value: '50' });
    await user.click(saveButton());

    expect(capFieldErrorEl()).toHaveTextContent(strings.remindersCapFieldError(BOUNDS));
    expect(capAlert()).toBeEmptyDOMElement();
    expect(capInput().value).toBe('50');
    expect(isFocused(capInput())).toBe(true);
    expect(onWriteRefused).not.toHaveBeenCalled();
  });

  it('shows the cap failure in the alert for a 422 cap_out_of_range with no bounds', async () => {
    const pending = deferred<ReminderSettings>();
    const update = vi.fn().mockReturnValue(pending.promise);
    const { user, view, element } = setup({
      update,
      settings: settingsOf({ capBounds: BOUNDS }),
    });
    await typeCap({ user, value: '50' });
    await user.click(saveButton());
    // The catalog disappears (a refreshed summary) before the answer arrives.
    view.rerender(element(settingsOf({ capBounds: null })));

    await act(async () => {
      pending.reject(new ApiError({ status: 422, message: 'range', code: 'cap_out_of_range' }));
    });

    expect(capFieldErrorEl()).toBeEmptyDOMElement();
    expect(capAlert()).toHaveTextContent(
      strings.remindersCapFailed({ appId: APP, reason: 'range' }),
    );
  });

  it.each([
    [
      new ApiError({ status: 422, message: 'x', code: 'no_catalog' }),
      strings.remindersReasonNoCatalog,
    ],
    [new ApiError({ status: 400, message: 'bad body' }), 'bad body'],
    [new ApiError({ status: 500, message: 'boom' }), 'boom'],
    [new TypeError('Failed to fetch'), strings.remindersReasonNetwork],
  ])('shows the cap failure in the alert and keeps the draft (%#)', async (rejection, reason) => {
    const update = vi.fn().mockRejectedValue(rejection);
    const { user, onWriteRefused } = setup({
      update,
      settings: settingsOf({ capBounds: BOUNDS }),
    });

    await typeCap({ user, value: '50' });
    await user.click(saveButton());

    expect(capAlert()).toHaveTextContent(strings.remindersCapFailed({ appId: APP, reason }));
    expect(capFieldErrorEl()).toBeEmptyDOMElement();
    expect(capInput().value).toBe('50');
    expect(isFocused(saveButton())).toBe(true);
    expect(onWriteRefused).not.toHaveBeenCalled();
  });

  it.each([
    [
      new ApiError({ status: 404, message: 'x', code: 'unknown_app' }),
      strings.remindersReasonAppNotFound,
    ],
    [
      new ApiError({ status: 503, message: 'reminders unavailable' }),
      strings.remindersReasonNotDeployed,
    ],
  ])('asks for a reload once after a refused save (%#)', async (rejection, reason) => {
    const update = vi.fn().mockRejectedValue(rejection);
    const { user, onWriteRefused, onBusyChange } = setup({
      update,
      settings: settingsOf({ capBounds: BOUNDS }),
    });

    await typeCap({ user, value: '50' });
    await user.click(saveButton());

    expect(capAlert()).toHaveTextContent(strings.remindersCapFailed({ appId: APP, reason }));
    expect(onWriteRefused).toHaveBeenCalledTimes(1);
    expect(onWriteRefused).toHaveBeenCalledWith({ appId: APP });
    expect(onBusyChange.mock.calls.map((call) => call[0])).toEqual([true, false]);
  });

  it('clears the cap alert when a pause starts and the pause alert when a save starts', async () => {
    const update = vi
      .fn()
      .mockRejectedValueOnce(new ApiError({ status: 500, message: 'boom' }))
      .mockRejectedValueOnce(new ApiError({ status: 500, message: 'down' }))
      .mockResolvedValue(settingsOf({ capBounds: BOUNDS, capOverride: 5, effectiveCap: 5 }));
    const { user } = setup({ update, settings: settingsOf({ capBounds: BOUNDS }) });

    await typeCap({ user, value: '5' });
    await user.click(saveButton());
    expect(capAlert()).not.toBeEmptyDOMElement();

    await confirmInDialog({ user, name: strings.remindersPauseTrigger });
    expect(capAlert()).toBeEmptyDOMElement();
    expect(pauseAlert()).not.toBeEmptyDOMElement();

    await user.click(saveButton());
    expect(pauseAlert()).toBeEmptyDOMElement();
    expect(capStatusRegion()).not.toBeEmptyDOMElement();
  });

  it('is inert with no catalog and no override, and a pause still works', async () => {
    const update = vi.fn().mockResolvedValue(settingsOf({ paused: true }));
    const { user } = setup({ update, settings: settingsOf({ capBounds: null }) });

    expect(capInput()).toHaveAttribute('readonly');
    expect(capInput()).toHaveAttribute('aria-disabled', 'true');
    expect(capInput()).not.toBeDisabled();
    expect(saveButton()).toHaveAttribute('aria-disabled', 'true');
    expect(saveButton()).not.toBeDisabled();
    expect(clearButton()).toHaveAttribute('aria-disabled', 'true');
    expect(clearButton()).not.toBeDisabled();
    expect(
      screen.getByText(strings.remindersCapHintNoCatalog({ appId: APP, cap: 100 })),
    ).toBeTruthy();

    await user.click(saveButton());
    await user.click(clearButton());
    expect(update).not.toHaveBeenCalled();

    await confirmInDialog({ user, name: strings.remindersPauseTrigger });
    expect(update).toHaveBeenCalledWith({ appId: APP, patch: { paused: true } });
  });

  it('clears a stale override with no catalog and keeps focus on the button', async () => {
    const saved = settingsOf({
      capBounds: null,
      capOverride: null,
      effectiveCap: 50,
      capSource: 'default',
    });
    const update = vi.fn().mockResolvedValue(saved);
    const stale = settingsOf({
      capBounds: null,
      capOverride: 7,
      effectiveCap: 7,
      capSource: 'override',
    });
    const { user, view, element } = setup({ update, settings: stale });

    expect(capInput()).toHaveAttribute('aria-disabled', 'true');
    expect(saveButton()).toHaveAttribute('aria-disabled', 'true');
    expect(clearButton()).not.toHaveAttribute('aria-disabled');
    expect(
      screen.getByText(
        strings.remindersCapHintNoCatalogOverride({
          appId: APP,
          cap: 7,
          source: strings.remindersCapSourceOverride,
        }),
      ),
    ).toBeTruthy();

    await user.click(clearButton());
    expect(update).toHaveBeenCalledWith({ appId: APP, patch: { capOverride: null } });
    expect(capStatusRegion()).toHaveTextContent(
      strings.remindersCapRemoved({ appId: APP, cap: 50 }),
    );

    view.rerender(element(saved));
    expect(clearButton()).toHaveAttribute('aria-disabled', 'true');
    expect(clearButton()).not.toBeDisabled();
    expect(isFocused(clearButton())).toBe(true);
  });

  it('keeps Use catalog default inert with its hint when no override is set', async () => {
    const update = vi.fn();
    const { user } = setup({ update, settings: settingsOf({ capBounds: BOUNDS }) });

    expect(clearButton()).toHaveAttribute('aria-disabled', 'true');
    expect(clearButton().getAttribute('aria-describedby')).toBe(
      capInput().getAttribute('aria-describedby'),
    );
    await user.click(clearButton());

    expect(update).not.toHaveBeenCalled();
    expect(screen.queryByText(strings.remindersControlsBlocked)).toBeNull();
  });

  it('blocks a double submit and the other write while one is in flight', async () => {
    const pending = deferred<ReminderSettings>();
    const update = vi.fn().mockReturnValue(pending.promise);
    const overridden = settingsOf({ capBounds: BOUNDS, capOverride: 7, capSource: 'override' });
    const { user } = setup({ update, settings: overridden });

    await user.click(saveButton());
    await user.click(screen.getByRole('button', { name: strings.remindersCapSaveBusy }));
    await user.click(clearButton());
    await user.type(capInput(), '{Enter}');

    expect(update).toHaveBeenCalledTimes(1);
    const busySave = screen.getByRole('button', { name: strings.remindersCapSaveBusy });
    expect(busySave).toHaveAttribute('aria-busy', 'true');
    expect(capInput()).toHaveAttribute('readonly');
    const note = screen.getByText(strings.remindersControlsBlocked);
    expect(clearButton().getAttribute('aria-describedby')).toBe(note.id);
    expect(busySave.getAttribute('aria-describedby')).toBe(note.id);

    await act(async () => {
      pending.resolve(overridden);
    });
    expect(screen.queryByText(strings.remindersControlsBlocked)).toBeNull();
  });

  it('sends nothing on Enter while the summary refreshes', async () => {
    const update = vi.fn();
    const { user } = setup({
      update,
      settings: settingsOf({ capBounds: BOUNDS, capOverride: 7, capSource: 'override' }),
      summaryPending: true,
    });

    await user.type(capInput(), '{Enter}');

    expect(update).not.toHaveBeenCalled();
    expect(saveButton().getAttribute('aria-describedby')).toBe(
      screen.getByText(strings.remindersControlsBlocked).id,
    );
  });

  it('keeps an edited draft over a refreshed override and follows when untouched', async () => {
    const { user, view, element } = setup({
      update: vi.fn(),
      settings: settingsOf({ capBounds: BOUNDS, capOverride: 7 }),
    });

    view.rerender(element(settingsOf({ capBounds: BOUNDS, capOverride: 9 })));
    expect(capInput().value).toBe('9');

    await typeCap({ user, value: '12' });
    view.rerender(element(settingsOf({ capBounds: BOUNDS, capOverride: 20 })));
    expect(capInput().value).toBe('12');
  });

  it('clears the field error and status when the draft is edited', async () => {
    const { user } = setup({ update: vi.fn(), settings: settingsOf({ capBounds: BOUNDS }) });

    await typeCap({ user, value: 'abc' });
    await user.click(saveButton());
    expect(capFieldErrorEl()).not.toBeEmptyDOMElement();

    await user.type(capInput(), '1');

    expect(capFieldErrorEl()).toBeEmptyDOMElement();
    expect(capInput()).not.toHaveAttribute('aria-invalid');
    expect(capInput().getAttribute('aria-describedby')).not.toContain(capFieldErrorEl().id);
  });

  it('clears the cap status when the draft is edited', async () => {
    const update = vi
      .fn()
      .mockResolvedValue(settingsOf({ capBounds: BOUNDS, capOverride: 5, effectiveCap: 5 }));
    const { user } = setup({ update, settings: settingsOf({ capBounds: BOUNDS }) });

    await typeCap({ user, value: '5' });
    await user.click(saveButton());
    expect(capStatusRegion()).not.toBeEmptyDOMElement();

    await user.type(capInput(), '0');

    expect(capStatusRegion()).toBeEmptyDOMElement();
  });

  it('empties the cap status and field error when a pause starts', async () => {
    const update = vi
      .fn()
      .mockResolvedValueOnce(settingsOf({ capBounds: BOUNDS, capOverride: 5, effectiveCap: 5 }))
      .mockResolvedValue(settingsOf({ capBounds: BOUNDS, paused: true }));
    const { user } = setup({ update, settings: settingsOf({ capBounds: BOUNDS }) });

    await typeCap({ user, value: '5' });
    await user.click(saveButton());
    expect(capStatusRegion()).not.toBeEmptyDOMElement();
    await typeCap({ user, value: 'abc' });
    await user.click(saveButton());
    expect(capFieldErrorEl()).not.toBeEmptyDOMElement();

    await confirmInDialog({ user, name: strings.remindersPauseTrigger });

    expect(capStatusRegion()).toBeEmptyDOMElement();
    expect(capFieldErrorEl()).toBeEmptyDOMElement();
  });

  it('blocks the cap writes and Enter while a pause is in flight', async () => {
    const pending = deferred<ReminderSettings>();
    const update = vi.fn().mockReturnValue(pending.promise);
    const { user } = setup({
      update,
      settings: settingsOf({ capBounds: BOUNDS, capOverride: 7, capSource: 'override' }),
    });

    await confirmInDialog({ user, name: strings.remindersPauseTrigger });
    await user.click(saveButton());
    await user.click(clearButton());
    await user.type(capInput(), '{Enter}');

    expect(update).toHaveBeenCalledTimes(1);
    const note = screen.getByText(strings.remindersControlsBlocked);
    expect(saveButton().getAttribute('aria-describedby')).toBe(note.id);
    expect(clearButton().getAttribute('aria-describedby')).toBe(note.id);

    await act(async () => {
      pending.resolve(settingsOf({ paused: true }));
    });
  });

  it('blocks a pause while a cap save is in flight', async () => {
    const pending = deferred<ReminderSettings>();
    const update = vi.fn().mockReturnValue(pending.promise);
    const { user } = setup({ update, settings: settingsOf({ capBounds: BOUNDS }) });

    await typeCap({ user, value: '5' });
    await user.click(saveButton());
    await user.click(trigger(strings.remindersPauseTrigger));

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(update).toHaveBeenCalledTimes(1);

    await act(async () => {
      pending.resolve(settingsOf({ capBounds: BOUNDS, capOverride: 5, effectiveCap: 5 }));
    });
  });
});
