import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createRef, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';

import { ApiError } from '../api/client';
import type {
  DestinationSummary,
  HeartbeatCheck,
  RouteSummary,
  UrlSuggestion,
} from '../api/deliveryClient';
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
    fingerprint: null,
    sharedWith: null,
    sharedApps: [],
    manifestForm: null,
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
  fetchSuggestions: Mock<() => Promise<UrlSuggestion[]>>;
  fetchHeartbeats: Mock<() => Promise<HeartbeatCheck[]>>;
  fetchRoutes: Mock<() => Promise<RouteSummary[]>>;
  copyFrom: Mock<(source: string) => Promise<DestinationSummary>>;
}

function buildSuggestion(overrides: Partial<UrlSuggestion> = {}): UrlSuggestion {
  return {
    name: 'app_filled',
    kind: 'business',
    maskedUrl: 'https://hooks.example.com/****',
    fingerprint: null,
    enabled: true,
    ...overrides,
  };
}

function renderForm({
  row,
  latest,
  busy = false,
  gone = false,
  suggestions = [],
  fetchSuggestions,
  fetchHeartbeats,
  fetchRoutes,
  heartbeats = [],
  routes = [],
  destinations = [],
  destinationsStale = false,
  copyFrom,
  trackBusy = false,
}: {
  trackBusy?: boolean;
  fetchHeartbeats?: () => Promise<HeartbeatCheck[]>;
  fetchRoutes?: () => Promise<RouteSummary[]>;
  heartbeats?: HeartbeatCheck[];
  routes?: RouteSummary[];
  destinations?: DestinationSummary[];
  destinationsStale?: boolean;
  row: DestinationSummary;
  latest?: DestinationSummary;
  busy?: boolean;
  gone?: boolean;
  suggestions?: UrlSuggestion[];
  fetchSuggestions?: () => Promise<UrlSuggestion[]>;
  copyFrom?: (source: string) => Promise<DestinationSummary>;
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
    fetchSuggestions: vi.fn(fetchSuggestions ?? (() => Promise.resolve(suggestions))),
    fetchHeartbeats: vi.fn(fetchHeartbeats ?? (() => Promise.resolve(heartbeats))),
    fetchRoutes: vi.fn(fetchRoutes ?? (() => Promise.resolve(routes))),
    copyFrom: vi.fn(copyFrom ?? (() => Promise.resolve({ ...row, pending: false }))),
  };
  function Host() {
    const [running, setRunning] = useState(false);
    const run = trackBusy
      ? async (work: () => Promise<void>) => {
          setRunning(true);
          try {
            await work();
          } finally {
            setRunning(false);
          }
        }
      : (work: () => Promise<void>) => work();
    return (
      <FillUrlForm
        destination={row}
        now={NOW}
        busy={busy || running}
        gone={gone}
        run={run}
        fetchLatest={harness.fetchLatest}
        save={harness.save}
        fetchSuggestions={harness.fetchSuggestions}
        fetchHeartbeats={harness.fetchHeartbeats}
        fetchRoutes={harness.fetchRoutes}
        destinations={destinations}
        destinationsStale={destinationsStale}
        copyFrom={harness.copyFrom}
        onStale={harness.onStale}
        onRowGone={harness.onRowGone}
        onAdopt={harness.onAdopt}
        onSaved={harness.onSaved}
        onClose={harness.onClose}
        onDirtyChange={harness.onDirtyChange}
        firstFieldRef={createRef<HTMLInputElement>()}
      />
    );
  }
  render(<Host />);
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
  it('shows the URL input as plain text, labels it and sends the trimmed Discord URL', async () => {
    const user = userEvent.setup();
    const harness = renderForm({ row: buildRow() });
    const input = screen.getByLabelText(strings.destDiscordUrlLabel);
    expect(input).toHaveAttribute('type', 'text');
    expect(input).toHaveAttribute('inputmode', 'url');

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
      screen.getByRole('form', { name: strings.replaceUrlFor({ name: 'hook_one' }) }),
    ).toBeVisible();
  });
});

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

function defer<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolveFn, rejectFn) => {
    resolve = resolveFn;
    reject = rejectFn;
  });
  return { promise, resolve, reject };
}

/** A rejected promise that is pre-marked handled, so a queued answer never trips the runner. */
function failing(message: string): Promise<UrlSuggestion[]> {
  const rejected = Promise.reject<UrlSuggestion[]>(new Error(message));
  rejected.catch(() => undefined);
  return rejected;
}

const HEADING = strings.fillSuggestionsHeading({ app: 'chores4irl' });

function suggestionsArea(): Element | null {
  return document.querySelector('.fill-form__suggestions-area');
}

function hiddenRegion(): Element | null {
  return document.querySelector('.fill-form__suggestions-area .visually-hidden');
}

function useButton(name: string): HTMLElement {
  return screen.getByRole('button', { name: new RegExp(`copied from ${name}$`) });
}

function buildHeartbeat(overrides: Partial<HeartbeatCheck> = {}): HeartbeatCheck {
  return {
    id: 1,
    appId: 'chores4irl',
    name: 'nightly',
    destinations: [{ name: 'app_one', type: 'discord', enabled: true }],
    ...overrides,
  } as HeartbeatCheck;
}

function buildRoute(overrides: Partial<RouteSummary> = {}): RouteSummary {
  return {
    id: 1,
    appPattern: 'chores4irl',
    channelPattern: 'alerts',
    destinations: ['app_one'],
    enabled: true,
    ...overrides,
  } as RouteSummary;
}

function cardTexts(): string[] {
  return Array.from(
    document.querySelectorAll('.fill-form__suggestion'),
    (card) => card.textContent ?? '',
  );
}

describe('FillUrlForm suggestions', () => {
  it('lists a discord row`s candidates with a Disabled pill only for a disabled source', async () => {
    renderForm({
      row: buildRow(),
      suggestions: [
        buildSuggestion({ name: 'app_filled' }),
        buildSuggestion({ name: 'app_off', kind: 'health', enabled: false }),
      ],
    });
    expect(await screen.findByText(HEADING)).toBeVisible();
    expect(screen.getByText(strings.fillSuggestionsHint)).toBeVisible();
    expect(screen.queryByText(strings.fillSuggestionsWebhookHint)).toBeNull();
    expect(screen.getAllByText(strings.fillSuggestionDisabled).length).toBe(1);
    expect(document.body.textContent?.includes('/****')).toBe(false);
    expect(cardTexts().length).toBe(2);
    expect(useButton('app_filled')).toHaveTextContent(strings.fillSuggestionUse);
    expect(useButton('app_off')).toBeVisible();
    expect(
      screen.getByRole('region', { name: HEADING }).querySelector('h3')?.hasAttribute('tabindex'),
    ).toBe(false);
  });

  it('shows each suggestion fingerprint with a screen-reader prefix, and none when null', async () => {
    renderForm({
      row: buildRow(),
      suggestions: [
        buildSuggestion({ name: 'app_filled', fingerprint: 'a1b2c3d4' }),
        buildSuggestion({ name: 'app_other', fingerprint: null }),
      ],
    });
    await screen.findByText(HEADING);
    const spans = document.querySelectorAll('.fill-form__suggestion .destinations__fingerprint');
    expect(spans.length).toBe(1);
    expect(
      cardTexts().filter((text) => text.includes(strings.fillSuggestionFingerprintUnavailable))
        .length,
    ).toBe(1);
    expect(spans[0]?.textContent).toBe(`${strings.fillSuggestionFingerprintLabel} a1b2c3d4`);
    expect(spans[0]?.getAttribute('translate')).toBe('no');
    expect(spans[0]?.querySelector('.visually-hidden')?.textContent).toBe(
      `${strings.fillSuggestionFingerprintLabel} `,
    );
    expect(useButton('app_filled')).toHaveTextContent(strings.fillSuggestionUse);
  });

  it('tells same-masked-URL suggestions apart and a pick still sends only the source name', async () => {
    const user = userEvent.setup();
    const harness = renderForm({
      row: buildRow(),
      suggestions: [
        buildSuggestion({ name: 'app_one', fingerprint: 'a1b2c3d4' }),
        buildSuggestion({ name: 'app_two', fingerprint: 'e5f6a7b8' }),
      ],
    });
    await screen.findByText(HEADING);
    const texts = Array.from(
      document.querySelectorAll('.fill-form__suggestion .destinations__fingerprint'),
      (span) => span.textContent,
    );
    expect(texts).toEqual([
      `${strings.fillSuggestionFingerprintLabel} a1b2c3d4`,
      `${strings.fillSuggestionFingerprintLabel} e5f6a7b8`,
    ]);
    await user.click(useButton('app_two'));
    await waitFor(() => expect(harness.copyFrom).toHaveBeenCalledTimes(1));
    expect(harness.copyFrom.mock.calls[0][0]).toBe('app_two');
  });

  it('shows one card per distinct URL with usage, and copies from the first enabled source', async () => {
    const user = userEvent.setup();
    const harness = renderForm({
      row: buildRow(),
      suggestions: [
        buildSuggestion({ name: 'app_one', fingerprint: 'a1b2c3d4', enabled: false }),
        buildSuggestion({ name: 'app_two', fingerprint: 'a1b2c3d4' }),
        buildSuggestion({ name: 'app_three', fingerprint: 'e5f6a7b8' }),
      ],
      heartbeats: [
        buildHeartbeat({ id: 2, name: 'weekly' }),
        buildHeartbeat({
          id: 3,
          name: 'other',
          destinations: [{ name: 'app_three', type: 'discord', enabled: true }],
        }),
      ],
      routes: [buildRoute()],
    });
    await screen.findByText(HEADING);
    const cards = cardTexts();
    expect(cards.length).toBe(2);
    const shared = cards.find((text) => text.includes('a1b2c3d4')) ?? '';
    expect(shared.includes(strings.fillSuggestionCopiesFrom({ name: 'app_two' }))).toBe(true);
    expect(shared.includes('app_one')).toBe(true);
    expect(
      shared.includes(
        strings.fillSuggestionHeartbeatLabel({ appId: 'chores4irl', name: 'weekly' }),
      ),
    ).toBe(true);
    expect(shared.includes('other')).toBe(false);
    expect(
      shared.includes(
        strings.fillSuggestionRouteLabel({ appPattern: 'chores4irl', channelPattern: 'alerts' }),
      ),
    ).toBe(true);
    const unshared = cards.find((text) => text.includes('e5f6a7b8')) ?? '';
    expect(unshared.includes(strings.fillSuggestionNoRoutes)).toBe(true);
    expect(document.body.textContent?.includes('/****')).toBe(false);
    await user.click(useButton('app_two'));
    await waitFor(() => expect(harness.copyFrom).toHaveBeenCalledTimes(1));
    expect(harness.copyFrom.mock.calls[0][0]).toBe('app_two');
  });

  it('shows a count only for personal sharers whose same label collapsed', async () => {
    renderForm({
      row: buildRow(),
      suggestions: [buildSuggestion({ name: 'app_one', fingerprint: 'a1b2c3d4' })],
      destinations: [
        buildRow({
          name: 'app_one',
          fingerprint: 'a1b2c3d4',
          sharedWith: [
            { name: 'Alerts', source: 'personal', enabled: true },
            { name: 'Alerts', source: 'personal', enabled: true },
            { name: 'Solo', source: 'personal', enabled: true },
          ],
        }),
      ],
    });
    await screen.findByText(HEADING);
    const items = Array.from(
      document.querySelectorAll('.fill-form__suggestion-uses li'),
      (item) => item.textContent ?? '',
    );
    const countText = strings.fillSuggestionSharerCount({ count: 2 });
    expect(items.filter((text) => text.includes(countText)).length).toBe(1);
    const singleText = strings.fillSuggestionSharerCount({ count: 1 });
    expect(items.find((text) => text.includes('Alerts'))?.includes(countText)).toBe(true);
    expect(items.find((text) => text.includes('Solo'))?.includes(singleText)).toBe(false);
    expect(items.find((text) => text.includes('app_one'))?.includes(singleText)).toBe(false);
  });

  it('still renders every card when the heartbeat or route fetch fails', async () => {
    renderForm({
      row: buildRow(),
      suggestions: [buildSuggestion({ name: 'app_one', fingerprint: 'a1b2c3d4' })],
      fetchHeartbeats: () => Promise.reject(new Error('down')),
      fetchRoutes: () => Promise.reject(new Error('down')),
    });
    await screen.findByText(HEADING);
    expect(cardTexts().length).toBe(1);
    expect(screen.getByText(strings.fillSuggestionHeartbeatsUnavailable)).toBeVisible();
    expect(screen.getByText(strings.fillSuggestionRoutesUnavailable)).toBeVisible();
    expect(screen.queryByText(strings.fillSuggestionsLoadError)).toBeNull();
  });

  it('keeps routes when only the heartbeat fetch fails', async () => {
    renderForm({
      row: buildRow(),
      suggestions: [buildSuggestion({ name: 'app_one', fingerprint: 'a1b2c3d4' })],
      fetchHeartbeats: () => Promise.reject(new Error('down')),
      routes: [buildRoute()],
    });
    await screen.findByText(HEADING);
    expect(screen.getByText(strings.fillSuggestionHeartbeatsUnavailable)).toBeVisible();
    expect(screen.queryByText(strings.fillSuggestionRoutesUnavailable)).toBeNull();
  });

  it('shows the cards while the usage lists are still loading, then fills them in', async () => {
    const pendingHeartbeats = defer<HeartbeatCheck[]>();
    const pendingRoutes = defer<RouteSummary[]>();
    renderForm({
      row: buildRow(),
      suggestions: [buildSuggestion({ name: 'app_one', fingerprint: 'a1b2c3d4' })],
      fetchHeartbeats: () => pendingHeartbeats.promise,
      fetchRoutes: () => pendingRoutes.promise,
    });
    await screen.findByText(HEADING);
    expect(cardTexts().length).toBe(1);
    expect(screen.getAllByText(strings.fillSuggestionUsageLoading).length).toBe(2);
    expect(screen.queryByText(strings.fillSuggestionHeartbeatsUnavailable)).toBeNull();
    await act(async () => {
      pendingHeartbeats.resolve([buildHeartbeat({ id: 7, name: 'late' })]);
      pendingRoutes.resolve([buildRoute()]);
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(
        cardTexts()[0]?.includes(
          strings.fillSuggestionHeartbeatLabel({ appId: 'chores4irl', name: 'late' }),
        ),
      ).toBe(true),
    );
    expect(screen.queryByText(strings.fillSuggestionUsageLoading)).toBeNull();
  });

  it('keeps heartbeats when only the route fetch fails', async () => {
    renderForm({
      row: buildRow(),
      suggestions: [buildSuggestion({ name: 'app_one', fingerprint: 'a1b2c3d4' })],
      fetchRoutes: () => Promise.reject(new Error('down')),
      heartbeats: [buildHeartbeat()],
    });
    await screen.findByText(HEADING);
    expect(screen.getByText(strings.fillSuggestionRoutesUnavailable)).toBeVisible();
    expect(screen.queryByText(strings.fillSuggestionHeartbeatsUnavailable)).toBeNull();
    expect(screen.queryByText(strings.fillSuggestionsLoadError)).toBeNull();
  });

  it('Retry refetches suggestions, heartbeats and routes', async () => {
    const user = userEvent.setup();
    const answers: Promise<UrlSuggestion[]>[] = [failing('down')];
    const harness = renderForm({
      row: buildRow(),
      fetchSuggestions: () => answers.shift() ?? Promise.resolve([]),
    });
    await user.click(await screen.findByRole('button', { name: strings.fillSuggestionsRetry }));
    await waitFor(() => expect(harness.fetchSuggestions).toHaveBeenCalledTimes(2));
    expect(harness.fetchHeartbeats).toHaveBeenCalledTimes(2);
    expect(harness.fetchRoutes).toHaveBeenCalledTimes(2);
  });

  it('shows the signing-secret hint for a webhook row only', async () => {
    renderForm({ row: buildWebhookRow(), suggestions: [buildSuggestion()] });
    expect(await screen.findByText(strings.fillSuggestionsWebhookHint)).toBeVisible();
    expect(screen.getByText(strings.fillSuggestionsHint)).toBeVisible();
  });

  it('Save with a pasted URL still sends the same PATCH', async () => {
    const user = userEvent.setup();
    const harness = renderForm({ row: buildRow(), suggestions: [buildSuggestion()] });
    await screen.findByText(HEADING);
    await user.type(screen.getByLabelText(strings.destDiscordUrlLabel), FILL_URL);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    await waitFor(() => expect(harness.save).toHaveBeenCalledTimes(1));
    expect(savedSecrets(harness).webhook_url).toBe(FILL_URL);
    expect(harness.copyFrom).not.toHaveBeenCalled();
  });

  it('fetches nothing for a filled row, an operator-owned row or an ntfy row', async () => {
    const filled = renderForm({
      row: buildRow({ pending: false }),
      suggestions: [buildSuggestion()],
    });
    cleanup();
    const operatorOwned = renderForm({
      row: buildRow({ ownerKind: 'operator', ownerAppId: null }),
      suggestions: [buildSuggestion()],
    });
    cleanup();
    const ntfy = renderForm({ row: buildRow({ type: 'ntfy' }), suggestions: [buildSuggestion()] });
    expect(filled.fetchSuggestions).not.toHaveBeenCalled();
    expect(operatorOwned.fetchSuggestions).not.toHaveBeenCalled();
    expect(ntfy.fetchSuggestions).not.toHaveBeenCalled();
    expect(screen.queryByText(HEADING)).toBeNull();
  });

  it('renders no heading for an empty answer', async () => {
    const harness = renderForm({ row: buildRow(), suggestions: [] });
    await waitFor(() => expect(harness.fetchSuggestions).toHaveBeenCalledTimes(1));
    expect(screen.queryByText(HEADING)).toBeNull();
    expect(screen.queryByRole('region')).toBeNull();
  });

  it('shows loading text without a heading, then the count on a status line with no live region', async () => {
    const pending = defer<UrlSuggestion[]>();
    renderForm({ row: buildRow(), fetchSuggestions: () => pending.promise });
    expect(await screen.findByText(strings.fillSuggestionsLoading)).toBeVisible();
    expect(screen.queryByText(HEADING)).toBeNull();
    pending.resolve([buildSuggestion()]);
    const count = strings.fillSuggestionsCount({ count: 1 });
    const status = (await screen.findAllByText(count)).find(
      (element) => element.getAttribute('aria-live') === 'off',
    );
    expect(status?.getAttribute('aria-live')).toBe('off');
    expect(status?.hasAttribute('role')).toBe(false);
  });

  it('announces the count once in a separate hidden polite region', async () => {
    renderForm({ row: buildRow(), suggestions: [buildSuggestion()] });
    const count = strings.fillSuggestionsCount({ count: 1 });
    await screen.findByText(HEADING);
    expect(hiddenRegion()?.getAttribute('role')).toBe('status');
    expect(hiddenRegion()?.getAttribute('aria-live')).toBe('polite');
    expect(hiddenRegion()?.textContent).toBe(count);
  });

  it('shows the load error with Retry and no heading, and Retry focuses the status line when rows arrive', async () => {
    const user = userEvent.setup();
    const answers = [failing('down'), Promise.resolve([buildSuggestion()])];
    const harness = renderForm({
      row: buildRow(),
      fetchSuggestions: () => answers.shift() ?? Promise.resolve([]),
    });
    expect(await screen.findByText(strings.fillSuggestionsLoadError)).toHaveAttribute(
      'role',
      'alert',
    );
    expect(screen.queryByText(HEADING)).toBeNull();
    // Paste stays usable.
    expect(screen.getByLabelText(strings.destDiscordUrlLabel)).toBeEnabled();

    await user.click(screen.getByRole('button', { name: strings.fillSuggestionsRetry }));
    await screen.findByText(HEADING);
    const count = strings.fillSuggestionsCount({ count: 1 });
    await waitFor(() => {
      const focused = document.activeElement?.textContent;
      expect(focused).toBe(count);
    });
    expect(harness.fetchSuggestions).toHaveBeenCalledTimes(2);
  });

  it('Retry focuses the error alert on a repeat error and the URL input on an empty answer', async () => {
    const user = userEvent.setup();
    const answers: Array<Promise<UrlSuggestion[]>> = [
      failing('down'),
      failing('still down'),
      Promise.resolve([]),
    ];
    renderForm({
      row: buildRow(),
      fetchSuggestions: () => answers.shift() ?? Promise.resolve([]),
    });
    await screen.findByText(strings.fillSuggestionsLoadError);
    await user.click(screen.getByRole('button', { name: strings.fillSuggestionsRetry }));
    await waitFor(() =>
      expect(document.activeElement?.textContent).toBe(strings.fillSuggestionsLoadError),
    );
    await user.click(screen.getByRole('button', { name: strings.fillSuggestionsRetry }));
    await waitFor(() => expect(screen.getByLabelText(strings.destDiscordUrlLabel)).toHaveFocus());
  });

  it('does not steal focus from a field the operator is typing in', async () => {
    const user = userEvent.setup();
    const slow = defer<UrlSuggestion[]>();
    const answers: Array<Promise<UrlSuggestion[]>> = [failing('down'), slow.promise];
    renderForm({
      row: buildWebhookRow(),
      fetchSuggestions: () => answers.shift() ?? Promise.resolve([]),
    });
    await screen.findByText(strings.fillSuggestionsLoadError);
    await user.click(screen.getByRole('button', { name: strings.fillSuggestionsRetry }));
    await user.click(screen.getByLabelText(strings.destSigningSecretLabel));
    slow.resolve([buildSuggestion()]);
    await screen.findByText(HEADING);
    expect(screen.getByLabelText(strings.destSigningSecretLabel)).toHaveFocus();
  });

  it('a 404 from the suggestions fetch reports the row gone', async () => {
    const harness = renderForm({
      row: buildRow(),
      fetchSuggestions: () => Promise.reject(new ApiError({ status: 404, message: 'gone' })),
    });
    await waitFor(() => expect(harness.onRowGone).toHaveBeenCalledTimes(1));
    expect(screen.queryByText(strings.fillSuggestionsLoadError)).toBeNull();
  });

  it('a pick calls only copyFrom with the source, ignores typed values and hands over no secret', async () => {
    const user = userEvent.setup();
    const harness = renderForm({ row: buildWebhookRow(), suggestions: [buildSuggestion()] });
    await screen.findByText(HEADING);
    await user.type(screen.getByLabelText(strings.destWebhookUrlLabel), 'not a url');
    await user.click(useButton('app_filled'));

    await waitFor(() => expect(harness.copyFrom).toHaveBeenCalledTimes(1));
    expect(harness.copyFrom.mock.calls[0][0]).toBe('app_filled');
    expect(harness.save).not.toHaveBeenCalled();
    await waitFor(() => expect(harness.onSaved).toHaveBeenCalledTimes(1));
    const outcome = harness.onSaved.mock.calls[0][0] as FillSavedOutcome;
    expect(outcome.secret).toBeNull();
  });

  it('a stale pick warns with Reload only, copies nothing, and Reload refetches the list', async () => {
    const user = userEvent.setup();
    const latest = buildRow({ lastChangedAt: '2026-10-04T00:00:00Z' });
    const harness = renderForm({
      row: buildRow(),
      latest,
      suggestions: [buildSuggestion()],
    });
    await screen.findByText(HEADING);
    await user.click(useButton('app_filled'));

    expect(await screen.findByRole('button', { name: strings.fillReloadAction })).toBeVisible();
    expect(screen.queryByRole('button', { name: strings.fillReplaceAnywayAction })).toBeNull();
    expect(harness.copyFrom).not.toHaveBeenCalled();
    expect(suggestionsArea()?.hasAttribute('hidden')).toBe(true);

    await user.click(screen.getByRole('button', { name: strings.fillReloadAction }));
    await waitFor(() => expect(harness.fetchSuggestions).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(suggestionsArea()?.hasAttribute('hidden')).toBe(false));
    await user.click(useButton('app_filled'));
    await waitFor(() => expect(harness.copyFrom).toHaveBeenCalledTimes(1));
  });

  it('a paste stale warning still offers Reload and Replace anyway', async () => {
    const user = userEvent.setup();
    renderForm({
      row: buildRow(),
      latest: buildRow({ lastChangedAt: '2026-10-04T00:00:00Z' }),
      suggestions: [buildSuggestion()],
    });
    await user.type(screen.getByLabelText(strings.destDiscordUrlLabel), FILL_URL);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    expect(await screen.findByRole('button', { name: strings.fillReloadAction })).toBeVisible();
    expect(screen.getByRole('button', { name: strings.fillReplaceAnywayAction })).toBeVisible();
  });

  it('a refused pick shows the named alert, keeps the rows, refetches and focuses the status line', async () => {
    const user = userEvent.setup();
    const harness = renderForm({
      row: buildRow(),
      suggestions: [buildSuggestion()],
      copyFrom: () =>
        Promise.reject(
          new ApiError({ status: 409, message: 'nope', code: 'copy_source_unavailable' }),
        ),
    });
    await screen.findByText(HEADING);
    await user.click(useButton('app_filled'));

    const unavailable = strings.fillSuggestionUnavailable({ name: 'app_filled' });
    expect(await screen.findByText(unavailable)).toHaveAttribute('role', 'alert');
    await waitFor(() => expect(harness.fetchSuggestions).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(document.activeElement?.textContent).toBe(strings.fillSuggestionsCount({ count: 1 })),
    );
    expect(useButton('app_filled')).toBeVisible();
    // The next action clears the stale message.
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    expect(screen.queryByText(unavailable)).toBeNull();
  });

  it('a refused pick that leaves an empty list still shows the alert and focuses the URL input', async () => {
    const user = userEvent.setup();
    const answers: Array<Promise<UrlSuggestion[]>> = [
      Promise.resolve([buildSuggestion()]),
      Promise.resolve([]),
    ];
    renderForm({
      row: buildRow(),
      fetchSuggestions: () => answers.shift() ?? Promise.resolve([]),
      copyFrom: () =>
        Promise.reject(
          new ApiError({ status: 409, message: 'nope', code: 'copy_source_unavailable' }),
        ),
    });
    await screen.findByText(HEADING);
    await user.click(useButton('app_filled'));
    expect(
      await screen.findByText(strings.fillSuggestionUnavailable({ name: 'app_filled' })),
    ).toBeVisible();
    await waitFor(() => expect(screen.queryByText(HEADING)).toBeNull());
    await waitFor(() => expect(screen.getByLabelText(strings.destDiscordUrlLabel)).toHaveFocus());
  });

  it('a 404 on the pick reports the row gone', async () => {
    const user = userEvent.setup();
    const harness = renderForm({
      row: buildRow(),
      suggestions: [buildSuggestion()],
      copyFrom: () => Promise.reject(new ApiError({ status: 404, message: 'gone' })),
    });
    await screen.findByText(HEADING);
    await user.click(useButton('app_filled'));
    await waitFor(() => expect(harness.onRowGone).toHaveBeenCalledTimes(1));
  });

  it('an already-filled pick adopts the latest row as a stale warning with the list hidden', async () => {
    const user = userEvent.setup();
    const filled = buildWebhookRow({ pending: false, lastChangedAt: '2026-10-04T00:00:00Z' });
    const harness = renderForm({
      row: buildWebhookRow(),
      suggestions: [buildSuggestion()],
      copyFrom: () =>
        Promise.reject(
          new ApiError({ status: 409, message: 'filled', code: 'destination_already_filled' }),
        ),
    });
    await screen.findByText(HEADING);
    harness.fetchLatest.mockResolvedValueOnce(buildWebhookRow()).mockResolvedValue(filled);
    await user.click(useButton('app_filled'));

    expect(await screen.findByRole('button', { name: strings.fillReloadAction })).toBeVisible();
    expect(screen.queryByRole('button', { name: strings.fillReplaceAnywayAction })).toBeNull();
    expect(suggestionsArea()?.hasAttribute('hidden')).toBe(true);
    expect(harness.copyFrom).toHaveBeenCalledTimes(1);
    // The pre-generated secret is dropped exactly as after a stale Save.
    expect(
      (
        screen.getByLabelText(
          strings.fillOptionalLabel({ label: strings.destSigningSecretLabel }),
        ) as HTMLInputElement
      ).value,
    ).toBe('');
  });

  it('an already-filled pick whose refetch fails with a non-404 shows that error', async () => {
    const user = userEvent.setup();
    const harness = renderForm({
      row: buildWebhookRow(),
      suggestions: [buildSuggestion()],
      copyFrom: () =>
        Promise.reject(
          new ApiError({ status: 409, message: 'filled', code: 'destination_already_filled' }),
        ),
    });
    await screen.findByText(HEADING);
    harness.fetchLatest
      .mockResolvedValueOnce(buildWebhookRow())
      .mockRejectedValueOnce(new ApiError({ status: 500, message: 'refetch down' }));
    await user.click(useButton('app_filled'));

    expect(await screen.findByText('refetch down')).toHaveAttribute('role', 'alert');
    expect(harness.copyFrom).toHaveBeenCalledTimes(1);
    expect(harness.onRowGone).not.toHaveBeenCalled();
  });

  it('an already-filled pick whose refetch is a 404 reports the row gone', async () => {
    const user = userEvent.setup();
    const harness = renderForm({
      row: buildWebhookRow(),
      suggestions: [buildSuggestion()],
      copyFrom: () =>
        Promise.reject(
          new ApiError({ status: 409, message: 'filled', code: 'destination_already_filled' }),
        ),
    });
    await screen.findByText(HEADING);
    harness.fetchLatest
      .mockResolvedValueOnce(buildWebhookRow())
      .mockRejectedValueOnce(new ApiError({ status: 404, message: 'gone' }));
    await user.click(useButton('app_filled'));

    await waitFor(() => expect(harness.onRowGone).toHaveBeenCalledTimes(1));
    expect(harness.copyFrom).toHaveBeenCalledTimes(1);
  });

  it('ignores a second Use click and a Save while a pick is in flight', async () => {
    const user = userEvent.setup();
    const pending = defer<DestinationSummary>();
    const row = buildRow();
    const harness = renderForm({
      row,
      suggestions: [buildSuggestion()],
      copyFrom: () => pending.promise,
      trackBusy: true,
    });
    await screen.findByText(HEADING);
    await user.click(useButton('app_filled'));
    await waitFor(() => expect(harness.copyFrom).toHaveBeenCalledTimes(1));
    await user.click(useButton('app_filled'));
    await user.click(screen.getByRole('button', { name: strings.savingDestination }));

    expect(harness.copyFrom).toHaveBeenCalledTimes(1);
    expect(harness.save).not.toHaveBeenCalled();
    pending.resolve({ ...row, pending: false });
    await waitFor(() => expect(harness.onSaved).toHaveBeenCalledTimes(1));
  });

  it('shows another pick error with the existing message', async () => {
    const user = userEvent.setup();
    renderForm({
      row: buildRow(),
      suggestions: [buildSuggestion()],
      copyFrom: () => Promise.reject(new ApiError({ status: 500, message: 'boom' })),
    });
    await screen.findByText(HEADING);
    await user.click(useButton('app_filled'));
    expect(await screen.findByText('boom')).toHaveAttribute('role', 'alert');
  });

  it('marks every Use button and Retry aria-disabled while busy and ignores clicks', async () => {
    const user = userEvent.setup();
    const harness = renderForm({ row: buildRow(), busy: true, suggestions: [buildSuggestion()] });
    await screen.findByText(HEADING);
    expect(useButton('app_filled')).toHaveAttribute('aria-disabled', 'true');
    await user.click(useButton('app_filled'));
    expect(harness.fetchLatest).not.toHaveBeenCalled();
    expect(harness.copyFrom).not.toHaveBeenCalled();
  });

  it('ignores a Retry answer that lands after Reload adopted a filled row', async () => {
    const user = userEvent.setup();
    const late = defer<UrlSuggestion[]>();
    const answers: Array<Promise<UrlSuggestion[]>> = [failing('down'), late.promise];
    renderForm({
      row: buildRow(),
      latest: buildRow({ pending: false, lastChangedAt: '2026-10-04T00:00:00Z' }),
      fetchSuggestions: () => answers.shift() ?? Promise.resolve([]),
    });
    await screen.findByText(strings.fillSuggestionsLoadError);
    await user.click(screen.getByRole('button', { name: strings.fillSuggestionsRetry }));
    await user.type(screen.getByLabelText(strings.destDiscordUrlLabel), FILL_URL);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    await user.click(await screen.findByRole('button', { name: strings.fillReloadAction }));
    await waitFor(() => expect(screen.getByLabelText(strings.destDiscordUrlLabel)).toHaveFocus());

    await act(async () => {
      late.resolve([buildSuggestion()]);
      await late.promise;
    });
    expect(suggestionsArea()?.hasAttribute('hidden')).toBe(true);
    expect(screen.queryByText(HEADING)).toBeNull();
    expect(screen.queryByText(strings.fillSuggestionsCount({ count: 1 }))).toBeNull();
    expect(hiddenRegion()?.textContent).toBe('');
    expect(screen.getByLabelText(strings.destDiscordUrlLabel)).toHaveFocus();
  });

  it('ignores a late old-baseline answer after Reload adopted another pending row', async () => {
    const user = userEvent.setup();
    const late = defer<UrlSuggestion[]>();
    const fresh = defer<UrlSuggestion[]>();
    const answers: Array<Promise<UrlSuggestion[]>> = [failing('down'), late.promise, fresh.promise];
    const harness = renderForm({
      row: buildRow(),
      latest: buildRow({ lastChangedAt: '2026-10-04T00:00:00Z' }),
      fetchSuggestions: () => answers.shift() ?? Promise.resolve([]),
    });
    await screen.findByText(strings.fillSuggestionsLoadError);
    await user.click(screen.getByRole('button', { name: strings.fillSuggestionsRetry }));
    await user.type(screen.getByLabelText(strings.destDiscordUrlLabel), FILL_URL);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    await user.click(await screen.findByRole('button', { name: strings.fillReloadAction }));
    await waitFor(() => expect(harness.fetchSuggestions).toHaveBeenCalledTimes(3));

    await act(async () => {
      late.resolve([buildSuggestion({ name: 'old_one' })]);
      await late.promise;
    });
    expect(screen.queryByText(HEADING)).toBeNull();
    expect(screen.queryByText(strings.fillSuggestionsCount({ count: 1 }))).toBeNull();
    expect(hiddenRegion()?.textContent).toBe('');

    await act(async () => {
      fresh.resolve([buildSuggestion({ name: 'new_one' })]);
      await fresh.promise;
    });
    expect(screen.queryByText('new_one')).not.toBeNull();
    expect(screen.queryByText('old_one')).toBeNull();
    expect(hiddenRegion()?.textContent).toBe(strings.fillSuggestionsCount({ count: 1 }));
  });

  it('a late Retry answer leaves focus on a showing stale warning', async () => {
    const user = userEvent.setup();
    const late = defer<UrlSuggestion[]>();
    const answers: Array<Promise<UrlSuggestion[]>> = [failing('down'), late.promise];
    renderForm({
      row: buildRow(),
      latest: buildRow({ lastChangedAt: '2026-10-04T00:00:00Z' }),
      fetchSuggestions: () => answers.shift() ?? Promise.resolve([]),
    });
    await screen.findByText(strings.fillSuggestionsLoadError);
    await user.click(screen.getByRole('button', { name: strings.fillSuggestionsRetry }));
    await user.type(screen.getByLabelText(strings.destDiscordUrlLabel), FILL_URL);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    await screen.findByRole('button', { name: strings.fillReloadAction });
    expect(document.activeElement?.classList.contains('fill-form__stale')).toBe(true);

    await act(async () => {
      late.resolve([buildSuggestion()]);
      await late.promise;
    });
    expect(document.activeElement?.classList.contains('fill-form__stale')).toBe(true);
  });

  it('announces once per baseline: a refused-pick refetch does not re-announce, Reload clears and re-announces', async () => {
    const user = userEvent.setup();
    const reloaded = defer<UrlSuggestion[]>();
    const answers: Array<Promise<UrlSuggestion[]>> = [
      Promise.resolve([buildSuggestion()]),
      Promise.resolve([buildSuggestion(), buildSuggestion({ name: 'second' })]),
      reloaded.promise,
    ];
    const harness = renderForm({
      row: buildRow(),
      latest: buildRow({ lastChangedAt: '2026-10-04T00:00:00Z' }),
      fetchSuggestions: () => answers.shift() ?? Promise.resolve([]),
      copyFrom: () =>
        Promise.reject(
          new ApiError({ status: 409, message: 'nope', code: 'copy_source_unavailable' }),
        ),
    });
    await screen.findByText(HEADING);
    expect(hiddenRegion()?.textContent).toBe(strings.fillSuggestionsCount({ count: 1 }));
    harness.fetchLatest.mockResolvedValueOnce(buildRow());
    await user.click(useButton('app_filled'));
    await waitFor(() => expect(harness.fetchSuggestions).toHaveBeenCalledTimes(2));
    await screen.findByText(strings.fillSuggestionsCount({ count: 2 }));
    // The visible status line moved to 2; the announcement for this baseline stays at 1.
    expect(hiddenRegion()?.textContent).toBe(strings.fillSuggestionsCount({ count: 1 }));

    await user.type(screen.getByLabelText(strings.destDiscordUrlLabel), FILL_URL);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    await user.click(await screen.findByRole('button', { name: strings.fillReloadAction }));
    await waitFor(() => expect(harness.fetchSuggestions).toHaveBeenCalledTimes(3));
    expect(hiddenRegion()?.textContent).toBe('');
    await act(async () => {
      reloaded.resolve([
        buildSuggestion(),
        buildSuggestion({ name: 'b' }),
        buildSuggestion({ name: 'c' }),
      ]);
      await reloaded.promise;
    });
    expect(hiddenRegion()?.textContent).toBe(strings.fillSuggestionsCount({ count: 3 }));
  });

  it('keeps the announcement region empty while loading and on a load error', async () => {
    const pending = defer<UrlSuggestion[]>();
    renderForm({ row: buildRow(), fetchSuggestions: () => pending.promise });
    await screen.findByText(strings.fillSuggestionsLoading);
    expect(hiddenRegion()?.textContent).toBe('');
    await act(async () => {
      pending.reject(new Error('down'));
      await pending.promise.catch(() => undefined);
    });
    await screen.findByText(strings.fillSuggestionsLoadError);
    expect(hiddenRegion()?.textContent).toBe('');
  });

  it('Retry is aria-disabled and ignored while busy', async () => {
    const user = userEvent.setup();
    const harness = renderForm({
      row: buildRow(),
      busy: true,
      fetchSuggestions: () => failing('down'),
    });
    const retry = await screen.findByRole('button', { name: strings.fillSuggestionsRetry });
    expect(retry.getAttribute('aria-disabled')).toBe('true');
    await user.click(retry);
    expect(harness.fetchSuggestions).toHaveBeenCalledTimes(1);
  });

  it('a new pick clears the previous unavailable alert and error, and Retry clears the alert', async () => {
    const user = userEvent.setup();
    const unavailableError = new ApiError({
      status: 409,
      message: 'nope',
      code: 'copy_source_unavailable',
    });
    const copyAnswers: Array<Error | null> = [
      unavailableError,
      new ApiError({ status: 500, message: 'boom' }),
      null,
    ];
    const answers: Array<Promise<UrlSuggestion[]>> = [
      Promise.resolve([buildSuggestion()]),
      failing('down'),
      Promise.resolve([buildSuggestion()]),
    ];
    const row = buildRow();
    const harness = renderForm({
      row,
      fetchSuggestions: () => answers.shift() ?? Promise.resolve([buildSuggestion()]),
      copyFrom: () => {
        const next = copyAnswers.shift() ?? null;
        return next === null ? Promise.resolve({ ...row, pending: false }) : Promise.reject(next);
      },
    });
    const unavailable = strings.fillSuggestionUnavailable({ name: 'app_filled' });
    await screen.findByText(HEADING);
    await user.click(useButton('app_filled'));
    // The refetch failed: the alert and the load error show together.
    expect(await screen.findByText(unavailable)).toBeVisible();
    await user.click(await screen.findByRole('button', { name: strings.fillSuggestionsRetry }));
    await screen.findByText(HEADING);
    expect(screen.queryByText(unavailable)).toBeNull();

    await user.click(useButton('app_filled'));
    expect(await screen.findByText('boom')).toBeVisible();
    await user.click(useButton('app_filled'));
    await waitFor(() => expect(harness.onSaved).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('boom')).toBeNull();
  });

  it('keeps the rows mounted during a refused pick`s deferred refetch', async () => {
    const user = userEvent.setup();
    const refetch = defer<UrlSuggestion[]>();
    const answers: Array<Promise<UrlSuggestion[]>> = [
      Promise.resolve([buildSuggestion()]),
      refetch.promise,
    ];
    renderForm({
      row: buildRow(),
      fetchSuggestions: () => answers.shift() ?? Promise.resolve([]),
      copyFrom: () =>
        Promise.reject(
          new ApiError({ status: 409, message: 'nope', code: 'copy_source_unavailable' }),
        ),
    });
    await screen.findByText(HEADING);
    await user.click(useButton('app_filled'));
    await screen.findByText(strings.fillSuggestionUnavailable({ name: 'app_filled' }));
    expect(screen.queryByText(HEADING)).not.toBeNull();
    expect(useButton('app_filled')).toBeVisible();
    await act(async () => {
      refetch.resolve([buildSuggestion()]);
      await refetch.promise;
    });
    expect(useButton('app_filled')).toBeVisible();
  });

  it('a refused pick`s late refetch answer does not steal focus from a field the operator moved to', async () => {
    const user = userEvent.setup();
    const refetch = defer<UrlSuggestion[]>();
    const answers: Array<Promise<UrlSuggestion[]>> = [
      Promise.resolve([buildSuggestion()]),
      refetch.promise,
    ];
    renderForm({
      row: buildWebhookRow(),
      fetchSuggestions: () => answers.shift() ?? Promise.resolve([]),
      copyFrom: () =>
        Promise.reject(
          new ApiError({ status: 409, message: 'nope', code: 'copy_source_unavailable' }),
        ),
    });
    await screen.findByText(HEADING);
    await user.click(useButton('app_filled'));
    await screen.findByText(strings.fillSuggestionUnavailable({ name: 'app_filled' }));
    await user.click(screen.getByLabelText(strings.destSigningSecretLabel));
    await act(async () => {
      refetch.resolve([buildSuggestion()]);
      await refetch.promise;
    });
    expect(screen.getByLabelText(strings.destSigningSecretLabel)).toHaveFocus();
  });

  it('a stale pick on a webhook drops the untouched pre-generated secret', async () => {
    const user = userEvent.setup();
    renderForm({
      row: buildWebhookRow(),
      latest: buildWebhookRow({ pending: false, lastChangedAt: '2026-10-04T00:00:00Z' }),
      suggestions: [buildSuggestion()],
    });
    await screen.findByText(HEADING);
    await user.click(useButton('app_filled'));
    await screen.findByRole('button', { name: strings.fillReloadAction });
    const secretInput = screen.getByLabelText(
      strings.fillOptionalLabel({ label: strings.destSigningSecretLabel }),
    ) as HTMLInputElement;
    expect(secretInput.value).toBe('');
  });

  it('keeps the suggestions wrapper and its status region mounted while hidden for stale and gone', async () => {
    const user = userEvent.setup();
    renderForm({
      row: buildRow(),
      latest: buildRow({ lastChangedAt: '2026-10-04T00:00:00Z' }),
      suggestions: [buildSuggestion()],
    });
    await screen.findByText(HEADING);
    await user.click(useButton('app_filled'));
    await screen.findByRole('button', { name: strings.fillReloadAction });
    expect(suggestionsArea()?.hasAttribute('hidden')).toBe(true);
    expect(suggestionsArea()?.querySelectorAll('[role="status"]').length).toBe(1);
    cleanup();

    renderForm({ row: buildRow(), gone: true, suggestions: [buildSuggestion()] });
    expect(suggestionsArea()?.hasAttribute('hidden')).toBe(true);
    expect(suggestionsArea()?.querySelectorAll('[role="status"]').length).toBe(1);
  });

  it('a Reload after a stale pick restores Replace anyway for a later stale paste', async () => {
    const user = userEvent.setup();
    const harness = renderForm({
      row: buildRow(),
      latest: buildRow({ lastChangedAt: '2026-10-04T00:00:00Z' }),
      suggestions: [buildSuggestion()],
    });
    await screen.findByText(HEADING);
    await user.click(useButton('app_filled'));
    await user.click(await screen.findByRole('button', { name: strings.fillReloadAction }));
    await screen.findByText(HEADING);
    harness.fetchLatest.mockResolvedValue(buildRow({ lastChangedAt: '2026-10-04T12:00:00Z' }));
    await user.type(screen.getByLabelText(strings.destDiscordUrlLabel), FILL_URL);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    expect(await screen.findByRole('button', { name: strings.fillReloadAction })).toBeVisible();
    expect(screen.getByRole('button', { name: strings.fillReplaceAnywayAction })).toBeVisible();
  });

  it('refetches when a Reload brings a row that is now pending, and fetches nothing before that', async () => {
    const user = userEvent.setup();
    const harness = renderForm({
      row: buildRow({ pending: false }),
      latest: buildRow({ pending: true, lastChangedAt: '2026-10-04T00:00:00Z' }),
      suggestions: [buildSuggestion()],
    });
    expect(harness.fetchSuggestions).not.toHaveBeenCalled();
    await user.type(screen.getByLabelText(strings.destDiscordUrlLabel), FILL_URL);
    await user.click(screen.getByRole('button', { name: strings.fillSaveAction }));
    await user.click(await screen.findByRole('button', { name: strings.fillReloadAction }));
    expect(await screen.findByText(HEADING)).toBeVisible();
    expect(harness.fetchSuggestions).toHaveBeenCalledTimes(1);
  });
});
