import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { PersonRow } from '../api/personClient';
import { strings } from '../strings';
import { useTimeZone } from '../test-timezone';
import { setCompactViewport } from '../test-viewport';
import { PeopleTable } from './PeopleTable';

afterEach(() => {
  cleanup();
});

function provisioned({
  personHash,
  email,
  createdAt,
}: {
  personHash: string;
  email: string;
  createdAt: string;
}): PersonRow {
  return { personHash, email, createdAt, provisioned: true };
}

function hashOnly(personHash: string): PersonRow {
  return { personHash, email: null, createdAt: null, provisioned: false };
}

function renderTable({
  people,
  loading = false,
  error = null,
  onDelete = vi.fn(),
}: {
  people: PersonRow[];
  loading?: boolean;
  error?: string | null;
  onDelete?: () => void;
}) {
  return render(
    <PeopleTable people={people} loading={loading} error={error} onDelete={onDelete} />,
  );
}

const alice = provisioned({
  personHash: '76gzqgp4byjl6dje',
  email: 'alice@example.com',
  createdAt: '2026-07-19T18:12:03Z',
});

describe('PeopleTable created time in a non-UTC zone', () => {
  useTimeZone('Asia/Kolkata');

  it('shows createdAt in the viewer zone with its abbreviation', () => {
    renderTable({ people: [alice] });

    const created = screen.getByText('2026-07-19 23:42 GMT+5:30');
    expect(created.tagName).toBe('TIME');
    expect(created).toHaveAttribute('title', '2026-07-19T18:12:03.000Z');
  });

  it('shows the same local time element in the compact layout', () => {
    setCompactViewport(true);
    renderTable({ people: [alice] });

    expect(screen.getByText('2026-07-19 23:42 GMT+5:30').tagName).toBe('TIME');
  });
});

describe('PeopleTable', () => {
  it('renders the people heading', () => {
    renderTable({ people: [] });

    expect(screen.getByRole('heading', { name: strings.peopleHeading })).toBeInTheDocument();
  });

  it('shows the loading copy and no table rows when loading', () => {
    renderTable({ people: [], loading: true });

    expect(screen.getByText(strings.peopleLoading)).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('hides the table while loading even when rows exist', () => {
    renderTable({ people: [alice, hashOnly('kfhnlmh2yvc2gzky')], loading: true });

    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('shows the empty-state copy when there are no people', () => {
    renderTable({ people: [] });

    expect(screen.getByText(strings.peopleEmpty)).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('shows an alert and no empty copy when loading fails and there are no rows', () => {
    renderTable({ people: [], error: 'Could not load people.' });

    expect(screen.getByRole('alert')).toHaveTextContent('Could not load people.');
    expect(screen.queryByText(strings.peopleEmpty)).not.toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('shows the alert and the hash-only rows when loading fails', () => {
    renderTable({ people: [hashOnly('kfhnlmh2yvc2gzky')], error: 'Could not load people.' });

    expect(screen.getByRole('alert')).toHaveTextContent('Could not load people.');
    expect(screen.getByText('kfhnlmh2yvc2gzky')).toBeInTheDocument();
    expect(screen.queryByText(strings.peopleEmpty)).not.toBeInTheDocument();
  });

  it('renders a table with column headers and a row per person', () => {
    const people = [
      alice,
      provisioned({
        personHash: 'c2wpnf5d55mzzwrg',
        email: 'smoketest@example.com',
        createdAt: '2026-07-19T18:14:41Z',
      }),
    ];

    renderTable({ people });

    const headers = screen.getAllByRole('columnheader').map((header) => header.textContent);
    expect(headers).toEqual([
      strings.columnPersonHash,
      strings.columnEmail,
      strings.columnNtfy + strings.columnNtfyHidden,
      strings.columnCreated,
      '',
    ]);

    const rows = screen.getAllByRole('row');
    // Header row + one row per person.
    expect(rows).toHaveLength(3);

    expect(
      screen.getByText('76gzqgp4byjl6dje', { selector: '.people-table__hash' }),
    ).toBeInTheDocument();
    expect(screen.getByText('alice@example.com')).toBeInTheDocument();
    const created = screen.getByText('2026-07-19 18:12 UTC');
    expect(created.tagName).toBe('TIME');
    expect(created).toHaveAttribute('datetime', '2026-07-19T18:12:03.000Z');
    expect(created).toHaveAttribute('title', '2026-07-19T18:12:03.000Z');
    expect(screen.getByText('smoketest@example.com')).toBeInTheDocument();
    expect(screen.getAllByText(strings.ntfyProvisioned)).toHaveLength(2);
  });

  it("names each row's own person in its delete dialog and keeps the per-row cancel name", async () => {
    const user = userEvent.setup();
    const people = [
      provisioned({
        personHash: 'aaaa',
        email: 'alice@example.com',
        createdAt: '2026-07-19T18:12:03Z',
      }),
      provisioned({
        personHash: 'bbbb',
        email: 'bob@example.com',
        createdAt: '2026-07-19T18:14:41Z',
      }),
    ];
    renderTable({ people });

    for (const email of ['alice@example.com', 'bob@example.com']) {
      const subject = `${strings.deleteAction} ${email}`;
      await user.click(screen.getByRole('button', { name: subject }));
      const dialog = screen.getByRole('dialog', { name: strings.deletePersonDialogTitle });
      expect(within(dialog).getByText(email)).toBeInTheDocument();
      expect(within(dialog).getByText(strings.deletePersonNotice)).toBeInTheDocument();
      const dismiss = within(dialog).getByRole('button', {
        name: strings.cancelActionNamed({ subject }),
      });
      expect(dismiss).toHaveTextContent(strings.cancelAction);
      await user.click(dismiss);
      expect(screen.queryByRole('dialog')).toBeNull();
    }
  });

  it('calls onDelete with the personHash after confirming a row delete', async () => {
    const user = userEvent.setup();
    const onDelete = vi.fn();

    renderTable({ people: [alice], onDelete });

    await user.click(
      screen.getByRole('button', { name: `${strings.deleteAction} alice@example.com` }),
    );
    expect(onDelete).not.toHaveBeenCalled();

    await user.click(
      screen.getByRole('button', { name: `${strings.confirmDeleteAction} alice@example.com` }),
    );
    expect(onDelete).toHaveBeenCalledTimes(1);
    expect(onDelete).toHaveBeenCalledWith({ personHash: '76gzqgp4byjl6dje' });
  });
});

describe('PeopleTable webhook-only (hash-only) rows', () => {
  const hash = 'kfhnlmh2yvc2gzky';

  function rowOf(text: string): HTMLElement {
    const row = screen.getByText(text).closest('tr');
    if (row === null) {
      throw new Error(`no row for ${text}`);
    }
    return row;
  }

  it('wide: shows No email, Not yet, a dash with hidden text, the hint and no Delete', () => {
    renderTable({ people: [alice, hashOnly(hash)] });

    const row = rowOf(hash);
    expect(within(row).getByText(strings.peopleNoEmail)).toBeInTheDocument();
    expect(within(row).getByText(strings.ntfyNotYet)).toHaveClass('people-table__pill--neutral');
    const cells = within(row).getAllByRole('cell');
    expect(cells).toHaveLength(5);
    expect(cells[3]).toHaveTextContent(
      strings.peopleNotApplicable + strings.peopleNotApplicableHidden,
    );
    expect(within(row).getByText(strings.peopleWebhookOnly)).toHaveClass('people-table__hint');
    expect(within(row).queryByRole('button')).toBeNull();

    // The provisioned row in the same render keeps its pill and Delete.
    const aliceRow = rowOf('alice@example.com');
    expect(within(aliceRow).getByText(strings.ntfyProvisioned)).toHaveClass(
      'people-table__pill--ok',
    );
    expect(
      within(aliceRow).getByRole('button', { name: `${strings.deleteAction} alice@example.com` }),
    ).toBeInTheDocument();
  });

  it('compact: no new column, pill with hidden prefix, no kebab, empty actions cell kept', () => {
    setCompactViewport(true);
    renderTable({ people: [alice, hashOnly(hash)] });

    const headers = screen.getAllByRole('columnheader').map((header) => header.textContent);
    expect(headers).toEqual([strings.columnPerson, strings.columnCreated, '']);

    const row = rowOf(hash);
    const cells = within(row).getAllByRole('cell');
    expect(cells).toHaveLength(headers.length);
    expect(cells[0]).toHaveAttribute('title', hash);
    expect(cells[0]).toHaveTextContent(hash);
    expect(within(cells[0]).getByText(strings.peopleNoEmail)).toBeInTheDocument();
    expect(cells[0]).toHaveTextContent(strings.ntfyPrefix + strings.ntfyNotYet);
    expect(within(cells[0]).getByText(strings.peopleWebhookOnly)).toHaveClass('people-table__hint');
    expect(cells[2]).toBeEmptyDOMElement();
    expect(within(row).queryByRole('button')).toBeNull();

    const aliceRow = rowOf('alice@example.com');
    expect(
      within(aliceRow).getByRole('button', { name: `Actions for alice@example.com` }),
    ).toBeInTheDocument();
    expect(within(aliceRow).getAllByRole('cell')[0]).toHaveTextContent(
      strings.ntfyPrefix + strings.ntfyProvisioned,
    );
  });
});
