import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';

import { ApiError } from '../api/client';
import type { DestinationSummary } from '../api/deliveryClient';
import { strings } from '../strings';
import { FillUrlForm } from './FillUrlForm';
import type { FillSavedOutcome } from './FillUrlForm';

afterEach(() => {
  cleanup();
});

const NOW = Date.parse('2026-10-05T00:00:00Z');
const FILL_URL = 'https://hooks.example.com/abc';

function buildRow(overrides: Partial<DestinationSummary> = {}): DestinationSummary {
  return {
    name: 'ops_discord',
    type: 'discord',
    enabled: true,
    disabledReason: null,
    config: {},
    secrets: {},
    ownerKind: 'app',
    ownerAppId: 'chores4irl',
    createdAt: '2026-10-01T00:00:00Z',
    updatedAt: '2026-10-01T00:00:00Z',
    id: 1,
    state: 'active',
    pending: true,
    kind: 'business',
    filledBy: null,
    disabledBy: null,
    lastChangedBy: 'app',
    waitingCount: 2,
    oldestWaitingAt: '2026-10-02T00:00:00Z',
    lastChangedAt: '2026-10-01T00:00:00Z',
    ...overrides,
  };
}

function buildWebhookRow(overrides: Partial<DestinationSummary> = {}): DestinationSummary {
  return buildRow({ name: 'hook_one', type: 'webhook', ...overrides });
}

interface Harness {
  onStale: Mock<() => void>;
  onRowGone: Mock<() => void>;
  onAdopt: Mock<(destination: DestinationSummary) => void>;
  onSaved: Mock<(outcome: FillSavedOutcome) => Promise<void>>;
  onClose: Mock<() => void>;
  onDirtyChange: Mock<(dirty: boolean) => void>;
  fetchLatest: Mock<() => Promise<DestinationSummary>>;
  save: Mock<(secrets: Record<string, string>) => Promise<DestinationSummary>>;
}

function renderForm({
  row,
  latest,
  busy = false,
  gone = false,
}: {
  row: DestinationSummary;
  latest?: DestinationSummary;
  busy?: boolean;
  gone?: boolean;
}): Harness {
  const harness: Harness = {
    onStale: vi.fn(),
    onRowGone: vi.fn(),
    onAdopt: vi.fn(),
    onSaved: vi.fn().mockResolvedValue(undefined),
    onClose: vi.fn(),
    onDirtyChange: vi.fn(),
    fetchLatest: vi.fn().mockResolvedValue(latest ?? row),
    save: vi.fn().mockImplementation(() => Promise.resolve({ ...row, pending: false })),
  };
  render(
    <FillUrlForm
      destination={row}
      now={NOW}
      busy={busy}
      gone={gone}
      run={(work) => work()}
      fetchLatest={harness.fetchLatest}
      save={harness.save}
      onStale={harness.onStale}
      onRowGone={harness.onRowGone}
      onAdopt={harness.onAdopt}
      onSaved={harness.onSaved}
      onClose={harness.onClose}
      onDirtyChange={harness.onDirtyChange}
      firstFieldRef={createRef<HTMLInputElement>()}
    />,
  );
  return harness;
}

function savedSecrets(harness: Harness): Record<string, string> {
  const call = harness.save.mock.calls[0] as [Record<string, string>];
  return call[0];
}

function lastDirty(harness: Harness): boolean {
  const calls = harness.onDirtyChange.mock.calls;
  return calls[calls.length - 1][0] as boolean;
}

describe('FillUrlForm', () => {
  it('masks the URL input, labels it and sends the trimmed Discord URL', async () => {
    const user = userEvent.setup();
    const harness = renderForm({ row: buildRow() });
    const input = screen.getByLabelText(strings.destDiscordUrlLabel);
    expect(input).toHaveAttribute('type', 'password');

    await user.type(input, `  ${FILL_URL}  `);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));

    await waitFor(() => expect(harness.save).toHaveBeenCalledTimes(1));
    expect(Object.keys(savedSecrets(harness))).toEqual(['webhook_url']);
    expect(savedSecrets(harness).webhook_url).toBe(FILL_URL);
    expect(harness.onSaved).toHaveBeenCalledTimes(1);
    const outcome = harness.onSaved.mock.calls[0][0] as FillSavedOutcome;
    expect(outcome.secret).toBeNull();
  });

  it('sends nothing for an empty or whitespace URL and focuses the input with its error', async () => {
    const user = userEvent.setup();
    const harness = renderForm({ row: buildRow() });
    const input = screen.getByLabelText(strings.destDiscordUrlLabel);

    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    expect(harness.fetchLatest).not.toHaveBeenCalled();
    expect(input).toHaveFocus();
    expect(input).toHaveAttribute('aria-invalid', 'true');
    const error = screen.getByText(strings.fillUrlRequired);
    expect(error).toHaveAttribute('role', 'alert');
    expect(input.getAttribute('aria-describedby')).toBe(error.id);

    await user.type(input, '   ');
    expect(screen.queryByText(strings.fillUrlRequired)).toBeNull();
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    expect(screen.getByText(strings.fillUrlRequired)).toBeVisible();
    expect(harness.save).not.toHaveBeenCalled();
  });

  it('rejects a non-https URL before any request', async () => {
    const user = userEvent.setup();
    const harness = renderForm({ row: buildRow() });
    await user.type(screen.getByLabelText(strings.destDiscordUrlLabel), 'http://insecure.example');
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));

    expect(screen.getByLabelText(strings.destDiscordUrlLabel)).toHaveAttribute(
      'aria-invalid',
      'true',
    );
    expect(harness.fetchLatest).not.toHaveBeenCalled();
  });

  it('pre-fills and requires the signing secret on a pending webhook and sends it', async () => {
    const user = userEvent.setup();
    const harness = renderForm({ row: buildWebhookRow() });
    const secretInput = screen.getByLabelText(strings.destSigningSecretLabel);
    expect((secretInput as HTMLInputElement).value).not.toBe('');

    await user.type(screen.getByLabelText(strings.destWebhookUrlLabel), FILL_URL);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));

    await waitFor(() => expect(harness.save).toHaveBeenCalledTimes(1));
    expect(Object.keys(savedSecrets(harness)).sort()).toEqual(['signing_secret', 'url']);
    const outcome = harness.onSaved.mock.calls[0][0] as FillSavedOutcome;
    expect(outcome.secret).toBe((secretInput as HTMLInputElement).value);
  });

  it('focuses the secret input with aria-invalid when the required secret is blank', async () => {
    const user = userEvent.setup();
    const harness = renderForm({ row: buildWebhookRow() });
    await user.type(screen.getByLabelText(strings.destWebhookUrlLabel), FILL_URL);
    await user.clear(screen.getByLabelText(strings.destSigningSecretLabel));
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));

    const secretInput = screen.getByLabelText(strings.destSigningSecretLabel);
    expect(secretInput).toHaveFocus();
    expect(secretInput).toHaveAttribute('aria-invalid', 'true');
    expect(harness.fetchLatest).not.toHaveBeenCalled();
  });

  it('keeps the current signing secret on a filled webhook unless one is typed', async () => {
    const user = userEvent.setup();
    const harness = renderForm({ row: buildWebhookRow({ pending: false }) });
    const secretInput = screen.getByLabelText(
      strings.fillOptionalLabel({ label: strings.destSigningSecretLabel }),
    );
    expect(secretInput).toHaveValue('');
    expect(secretInput.getAttribute('aria-describedby')).toContain('secret-hint');
    expect(screen.getByText(strings.fillSigningSecretHint)).toBeVisible();

    await user.type(screen.getByLabelText(strings.destWebhookUrlLabel), FILL_URL);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));

    await waitFor(() => expect(harness.save).toHaveBeenCalledTimes(1));
    expect(Object.keys(savedSecrets(harness))).toEqual(['url']);
    const outcome = harness.onSaved.mock.calls[0][0] as FillSavedOutcome;
    expect(outcome.secret).toBeNull();
  });

  it('dirty tracks the URL and an edited secret, not an untouched pre-filled secret', async () => {
    const user = userEvent.setup();
    const harness = renderForm({ row: buildWebhookRow() });
    expect(lastDirty(harness)).toBe(false);

    await user.type(screen.getByLabelText(strings.destSigningSecretLabel), 'x');
    await waitFor(() => expect(lastDirty(harness)).toBe(true));

    await user.type(screen.getByLabelText(strings.destWebhookUrlLabel), 'a');
    await user.clear(screen.getByLabelText(strings.destWebhookUrlLabel));
    // The secret is still edited, so the form stays dirty.
    expect(lastDirty(harness)).toBe(true);
  });

  it('treats a typed secret on a filled webhook as dirty and clean when emptied', async () => {
    const user = userEvent.setup();
    const harness = renderForm({ row: buildWebhookRow({ pending: false }) });
    const input = screen.getByLabelText(
      strings.fillOptionalLabel({ label: strings.destSigningSecretLabel }),
    );
    await user.type(input, 'abcdefghijklmnopqrstuvwxyz012345');
    await waitFor(() => expect(lastDirty(harness)).toBe(true));
    await user.clear(input);
    await waitFor(() => expect(lastDirty(harness)).toBe(false));
  });

  it('warns on a changed row, shows who and when, and PATCHes nothing', async () => {
    const user = userEvent.setup();
    const latest = buildRow({ lastChangedAt: '2026-10-04T00:00:00Z', lastChangedBy: 'operator' });
    const harness = renderForm({ row: buildRow(), latest });
    await user.type(screen.getByLabelText(strings.destDiscordUrlLabel), FILL_URL);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));

    const warning = await screen.findByRole('alert');
    await waitFor(() => expect(warning).toHaveFocus());
    expect(warning).toHaveTextContent('An operator');
    expect(harness.save).not.toHaveBeenCalled();
    expect(harness.onStale).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: strings.fillSaveAction })).toBeNull();
    expect(screen.getByLabelText(strings.destDiscordUrlLabel)).toHaveAttribute('readonly');
    expect(screen.getByRole('button', { name: strings.fillReloadAction })).toBeVisible();
  });

  it('names the app when the app changed the row', async () => {
    const user = userEvent.setup();
    const latest = buildRow({ lastChangedAt: '2026-10-04T00:00:00Z', lastChangedBy: 'app' });
    renderForm({ row: buildRow(), latest });
    await user.type(screen.getByLabelText(strings.destDiscordUrlLabel), FILL_URL);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    expect(await screen.findByText(/The app \(chores4irl\)/)).toBeVisible();
  });

  it('Reload clears the input, adopts the row and focuses the URL input; a later bump warns again', async () => {
    const user = userEvent.setup();
    const first = buildRow({ lastChangedAt: '2026-10-04T00:00:00Z' });
    const second = buildRow({ lastChangedAt: '2026-10-04T12:00:00Z' });
    const harness = renderForm({ row: buildRow(), latest: first });
    await user.type(screen.getByLabelText(strings.destDiscordUrlLabel), FILL_URL);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    await user.click(await screen.findByRole('button', { name: strings.fillReloadAction }));

    await waitFor(() => expect(screen.getByLabelText(strings.destDiscordUrlLabel)).toHaveFocus());
    expect(screen.getByLabelText(strings.destDiscordUrlLabel)).toHaveValue('');
    expect(harness.onAdopt).toHaveBeenCalledTimes(1);

    // Same lastChangedAt as the adopted baseline: the next submit PATCHes once, no warning.
    await user.type(screen.getByLabelText(strings.destDiscordUrlLabel), FILL_URL);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    await waitFor(() => expect(harness.save).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('button', { name: strings.fillReloadAction })).toBeNull();

    // The row is bumped again after that save; the next submit differs from the adopted baseline.
    harness.fetchLatest.mockResolvedValue(second);
    await user.type(screen.getByLabelText(strings.destDiscordUrlLabel), FILL_URL);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    expect(await screen.findByRole('button', { name: strings.fillReloadAction })).toBeVisible();
    expect(harness.save).toHaveBeenCalledTimes(1);
  });

  it('Replace anyway adopts the refetched row and PATCHes once', async () => {
    const user = userEvent.setup();
    const latest = buildRow({ lastChangedAt: '2026-10-04T00:00:00Z' });
    const harness = renderForm({ row: buildRow(), latest });
    await user.type(screen.getByLabelText(strings.destDiscordUrlLabel), FILL_URL);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    await user.click(await screen.findByRole('button', { name: strings.fillReplaceAnywayAction }));

    await waitFor(() => expect(harness.save).toHaveBeenCalledTimes(1));
    expect(harness.onAdopt).toHaveBeenCalledTimes(1);
    expect(harness.fetchLatest).toHaveBeenCalledTimes(1);
  });

  it('Replace anyway never sends the pre-generated secret over a webhook the app just filled', async () => {
    const user = userEvent.setup();
    const latest = buildWebhookRow({ pending: false, lastChangedAt: '2026-10-04T00:00:00Z' });
    const harness = renderForm({ row: buildWebhookRow(), latest });
    await user.type(screen.getByLabelText(strings.destWebhookUrlLabel), FILL_URL);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    // The pre-generated secret was cleared when the warning appeared for a filled row.
    await screen.findByRole('button', { name: strings.fillReplaceAnywayAction });
    expect(
      screen.getByLabelText(strings.fillOptionalLabel({ label: strings.destSigningSecretLabel })),
    ).toHaveValue('');
    await user.click(screen.getByRole('button', { name: strings.fillReplaceAnywayAction }));
    await waitFor(() => expect(harness.save).toHaveBeenCalledTimes(1));
    expect(Object.keys(savedSecrets(harness))).toEqual(['url']);
  });

  it('Replace anyway sends the typed signing secret while the webhook is still pending', async () => {
    const user = userEvent.setup();
    const typed = 'abcdefghijklmnopqrstuvwxyz012345';
    const latest = buildWebhookRow({ lastChangedAt: '2026-10-04T00:00:00Z' });
    const harness = renderForm({ row: buildWebhookRow(), latest });
    await user.type(screen.getByLabelText(strings.destWebhookUrlLabel), FILL_URL);
    const secretInput = screen.getByLabelText(strings.destSigningSecretLabel);
    await user.clear(secretInput);
    await user.type(secretInput, typed);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    await user.click(await screen.findByRole('button', { name: strings.fillReplaceAnywayAction }));

    await waitFor(() => expect(harness.save).toHaveBeenCalledTimes(1));
    expect(savedSecrets(harness).signing_secret).toBe(typed);
    const outcome = harness.onSaved.mock.calls[0][0] as FillSavedOutcome;
    expect(outcome.secret).toBe(typed);
  });

  it('keeps an operator-typed secret when a pending webhook turns filled, and Replace anyway sends it', async () => {
    const user = userEvent.setup();
    const typed = 'abcdefghijklmnopqrstuvwxyz012345';
    const latest = buildWebhookRow({ pending: false, lastChangedAt: '2026-10-04T00:00:00Z' });
    const harness = renderForm({ row: buildWebhookRow(), latest });
    await user.type(screen.getByLabelText(strings.destWebhookUrlLabel), FILL_URL);
    const secretInput = screen.getByLabelText(strings.destSigningSecretLabel);
    await user.clear(secretInput);
    await user.type(secretInput, typed);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    await user.click(await screen.findByRole('button', { name: strings.fillReplaceAnywayAction }));

    const kept = screen.getByLabelText(
      strings.fillOptionalLabel({ label: strings.destSigningSecretLabel }),
    );
    expect(kept).toHaveValue(typed);
    expect(kept).toHaveAttribute('readonly');
    await waitFor(() => expect(harness.save).toHaveBeenCalledTimes(1));
    expect(savedSecrets(harness).signing_secret).toBe(typed);
  });

  it('keeps an operator-typed replacement secret when a filled webhook changes again', async () => {
    const user = userEvent.setup();
    const typed = 'abcdefghijklmnopqrstuvwxyz012345';
    const latest = buildWebhookRow({ pending: false, lastChangedAt: '2026-10-04T00:00:00Z' });
    const harness = renderForm({ row: buildWebhookRow({ pending: false }), latest });
    await user.type(screen.getByLabelText(strings.destWebhookUrlLabel), FILL_URL);
    await user.type(
      screen.getByLabelText(strings.fillOptionalLabel({ label: strings.destSigningSecretLabel })),
      typed,
    );
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    await user.click(await screen.findByRole('button', { name: strings.fillReplaceAnywayAction }));

    await waitFor(() => expect(harness.save).toHaveBeenCalledTimes(1));
    expect(savedSecrets(harness).signing_secret).toBe(typed);
  });

  it('a Replace anyway failure hides the warning, keeps the typed URL and re-enables Save without re-warning', async () => {
    const user = userEvent.setup();
    const latest = buildRow({ lastChangedAt: '2026-10-04T00:00:00Z' });
    const harness = renderForm({ row: buildRow(), latest });
    harness.save.mockRejectedValueOnce(new ApiError({ status: 500, message: 'boom' }));
    await user.type(screen.getByLabelText(strings.destDiscordUrlLabel), FILL_URL);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    await user.click(await screen.findByRole('button', { name: strings.fillReplaceAnywayAction }));

    expect(await screen.findByText('boom')).toHaveAttribute('role', 'alert');
    expect(screen.queryByRole('button', { name: strings.fillReplaceAnywayAction })).toBeNull();
    expect(screen.getByLabelText(strings.destDiscordUrlLabel)).toHaveValue(FILL_URL);

    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    await waitFor(() => expect(harness.save).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('button', { name: strings.fillReloadAction })).toBeNull();
  });

  it('a non-404 Reload failure keeps the warning and the focus on Reload', async () => {
    const user = userEvent.setup();
    const latest = buildRow({ lastChangedAt: '2026-10-04T00:00:00Z' });
    const harness = renderForm({ row: buildRow(), latest });
    await user.type(screen.getByLabelText(strings.destDiscordUrlLabel), FILL_URL);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    const reload = await screen.findByRole('button', { name: strings.fillReloadAction });
    harness.fetchLatest.mockRejectedValueOnce(new ApiError({ status: 500, message: 'down' }));
    reload.focus();
    await user.click(reload);

    expect(await screen.findByText('down')).toHaveAttribute('role', 'alert');
    expect(screen.getByRole('button', { name: strings.fillReloadAction })).toHaveFocus();
    expect(harness.onAdopt).not.toHaveBeenCalled();
  });

  it('reports row-gone for a 404 on the refetch, on Reload and on the PATCH', async () => {
    const user = userEvent.setup();
    const missing = new ApiError({ status: 404, message: 'gone' });

    const refetch = renderForm({ row: buildRow() });
    refetch.fetchLatest.mockRejectedValueOnce(missing);
    await user.type(screen.getByLabelText(strings.destDiscordUrlLabel), FILL_URL);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    await waitFor(() => expect(refetch.onRowGone).toHaveBeenCalledTimes(1));
    expect(refetch.save).not.toHaveBeenCalled();
    cleanup();

    const patch = renderForm({ row: buildRow() });
    patch.save.mockRejectedValueOnce(missing);
    await user.type(screen.getByLabelText(strings.destDiscordUrlLabel), FILL_URL);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    await waitFor(() => expect(patch.onRowGone).toHaveBeenCalledTimes(1));
    expect(patch.onSaved).not.toHaveBeenCalled();
    cleanup();

    const reload = renderForm({
      row: buildRow(),
      latest: buildRow({ lastChangedAt: '2026-10-04T00:00:00Z' }),
    });
    await user.type(screen.getByLabelText(strings.destDiscordUrlLabel), FILL_URL);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    const reloadButton = await screen.findByRole('button', { name: strings.fillReloadAction });
    reload.fetchLatest.mockRejectedValueOnce(missing);
    await user.click(reloadButton);
    await waitFor(() => expect(reload.onRowGone).toHaveBeenCalledTimes(1));
  });

  it('hides every action when the row is gone', () => {
    renderForm({ row: buildRow(), gone: true });
    expect(screen.queryByRole('button', { name: strings.fillSaveAction })).toBeNull();
    expect(screen.queryByRole('button', { name: strings.cancelAction })).toBeNull();
  });

  it('shows a server error inline, keeps the typed URL and leaves focus on Save', async () => {
    const user = userEvent.setup();
    const harness = renderForm({ row: buildRow() });
    harness.save.mockRejectedValueOnce(new ApiError({ status: 400, message: 'bad url' }));
    await user.type(screen.getByLabelText(strings.destDiscordUrlLabel), FILL_URL);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));

    const alerts = await screen.findAllByRole('alert');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toHaveTextContent('bad url');
    expect(screen.getByLabelText(strings.destDiscordUrlLabel)).toHaveValue(FILL_URL);
    expect(screen.getByRole('button', { name: strings.fillSaveAction })).toHaveFocus();
  });

  it('shows the generic error for a non-404 refetch failure and sends no PATCH', async () => {
    const user = userEvent.setup();
    const harness = renderForm({ row: buildRow() });
    harness.fetchLatest.mockRejectedValueOnce(
      new ApiError({ status: 500, message: 'refetch down' }),
    );
    await user.type(screen.getByLabelText(strings.destDiscordUrlLabel), FILL_URL);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));

    expect(await screen.findByText('refetch down')).toHaveAttribute('role', 'alert');
    expect(harness.save).not.toHaveBeenCalled();
  });

  it('marks Save and Cancel aria-disabled while busy and starts no second request', async () => {
    const user = userEvent.setup();
    const harness = renderForm({ row: buildRow(), busy: true });
    expect(screen.getByRole('button', { name: strings.savingDestination })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    await user.type(screen.getByLabelText(strings.destDiscordUrlLabel), FILL_URL);
    await user.click(screen.getByRole('button', { name: strings.savingDestination }));
    expect(harness.fetchLatest).not.toHaveBeenCalled();
    const cancel = screen.getByRole('button', { name: strings.cancelAction });
    expect(cancel).toHaveAttribute('aria-disabled', 'true');
    await user.click(cancel);
    expect(harness.onClose).not.toHaveBeenCalled();
  });

  it('announces and retitles when a Reload finds the webhook now filled', async () => {
    const user = userEvent.setup();
    const latest = buildWebhookRow({ pending: false, lastChangedAt: '2026-10-04T00:00:00Z' });
    renderForm({ row: buildWebhookRow(), latest });
    await user.type(screen.getByLabelText(strings.destWebhookUrlLabel), FILL_URL);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    await user.click(await screen.findByRole('button', { name: strings.fillReloadAction }));

    expect(await screen.findByText(strings.fillModeNowFilled)).toBeVisible();
    expect(
      screen.getByLabelText(strings.fillOptionalLabel({ label: strings.destSigningSecretLabel })),
    ).toHaveValue('');
    expect(
      screen.getByRole('form', { name: strings.replaceUrlTitle({ name: 'hook_one' }) }),
    ).toBeVisible();
  });
});
