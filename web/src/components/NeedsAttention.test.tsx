import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';

import type { AttentionItem, AttentionKey, AttentionState } from '../needsAttention';
import { strings } from '../strings';
import type { TabId } from './AppTabs';
import { NeedsAttention } from './NeedsAttention';

afterEach(() => {
  cleanup();
});

function item(key: AttentionKey, state: AttentionState): AttentionItem {
  return { key, state };
}

function ready(count: number, capped = false): AttentionState {
  return { status: 'ready', count, capped };
}

const LOADING: AttentionState = { status: 'loading' };
const UNAVAILABLE: AttentionState = { status: 'unavailable' };

interface Handlers {
  onNavigate: Mock<(tabId: TabId) => void>;
  onRequestDeadFilter: Mock<() => void>;
}

function setup(items: AttentionItem[], canRefresh = true) {
  const handlers: Handlers = { onNavigate: vi.fn(), onRequestDeadFilter: vi.fn() };
  const view = render(<NeedsAttention items={items} canRefresh={canRefresh} {...handlers} />);
  return { ...view, ...handlers };
}

function heading(): HTMLElement {
  return screen.getByRole('heading', { name: strings.attentionHeading });
}

describe('NeedsAttention rows', () => {
  it('renders each state with its pill label', () => {
    setup([
      item('down', ready(2)),
      item('stalled', ready(1)),
      item('pending', ready(3)),
      item('unprovisioned', UNAVAILABLE),
      item('dead', ready(50, true)),
    ]);
    const rows = screen.getAllByRole('listitem');
    expect(rows).toHaveLength(5);
    expect(within(rows[0]).getByText(strings.attentionPillDown)).toHaveClass(
      'status-card__pill--fail',
    );
    expect(within(rows[0]).getByText('2 down checks')).toBeInTheDocument();
    expect(within(rows[1]).getByText(strings.attentionPillStalled)).toBeInTheDocument();
    expect(within(rows[2]).getByText(strings.attentionPillPending)).toHaveClass(
      'status-card__pill--warn',
    );
    expect(within(rows[3]).getByText(strings.attentionPillUnavailable)).toHaveClass(
      'status-card__pill--warn',
    );
    expect(within(rows[4]).getByText('50+ dead deliveries')).toBeInTheDocument();
  });

  it('renders a loading row with a neutral pill', () => {
    setup([item('down', LOADING), item('dead', ready(1))]);
    const rows = screen.getAllByRole('listitem');
    expect(within(rows[0]).getByText(strings.attentionPillChecking)).toHaveClass(
      'status-card__pill--neutral',
    );
  });

  it('renders the waiting-for-a-URL row with a warn pill and the section hint', () => {
    setup([item('waitingUrl', ready(2))]);
    const row = screen.getByRole('listitem');
    expect(within(row).getByText(strings.attentionPillWaiting)).toHaveClass(
      'status-card__pill--warn',
    );
    expect(
      within(row).getByText(
        strings.attentionRowReady({ key: 'waitingUrl', count: 2, countText: '2' }),
      ),
    ).toBeVisible();
    expect(within(row).getByText(strings.attentionWaitingUrlHint)).toBeInTheDocument();
    expect(
      screen.getByRole('link', {
        name: 'Open Routing, 2 health destinations are waiting for a URL',
      }),
    ).toHaveAttribute('href', '#routing');
  });

  it('omits the waiting-for-a-URL hint while the row is unavailable or loading', () => {
    setup([item('waitingUrl', UNAVAILABLE)]);
    expect(screen.queryByText(strings.attentionWaitingUrlHint)).toBeNull();
    cleanup();
    setup([item('waitingUrl', LOADING)]);
    expect(screen.queryByText(strings.attentionWaitingUrlHint)).toBeNull();
  });

  it('uses the singular copy for one waiting destination', () => {
    setup([item('waitingUrl', ready(1))]);
    expect(screen.getByText('1 health destination is waiting for a URL')).toBeInTheDocument();
  });

  it('renders a pending identity request and a waiting health destination as two rows', async () => {
    const user = userEvent.setup();
    const view = setup([item('pending', ready(1)), item('waitingUrl', ready(1))]);
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
    expect(screen.getByText('1 pending identity request')).toBeInTheDocument();
    expect(screen.getByText('1 health destination is waiting for a URL')).toBeInTheDocument();
    await user.click(
      screen.getByRole('link', { name: 'Open Routing, 1 health destination is waiting for a URL' }),
    );
    expect(view.onNavigate).toHaveBeenCalledWith('routing');
  });

  it('hides a zero waiting row', () => {
    setup([item('waitingUrl', ready(0)), item('down', ready(1))]);
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
  });

  it('shows the unavailable state for waiting destinations, not a false zero', () => {
    setup([item('waitingUrl', UNAVAILABLE)]);
    expect(screen.getByText(strings.attentionRowUnavailable('waitingUrl'))).toBeInTheDocument();
  });

  it('omits zero-count rows and renders nothing for empty items', () => {
    setup([item('down', ready(0)), item('dead', ready(2))]);
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
    cleanup();
    const empty = setup([]);
    expect(empty.container.innerHTML).toBe('');
  });
});

describe('NeedsAttention summary', () => {
  it('keeps the status element empty while checking and shows a separate non-live line', () => {
    const { container } = setup([item('down', LOADING), item('dead', ready(1))]);
    const status = screen.getByRole('status');
    expect(status.textContent).toBe('');
    const checking = container.querySelector('.attention__checking') as HTMLElement;
    expect(checking.textContent).toBe(strings.attentionChecking);
    expect(checking.getAttribute('role')).toBeNull();
    expect(checking.getAttribute('aria-live')).toBeNull();
    expect(checking === status).toBe(false);
  });

  it('writes the summary after the settle and drops the checking line', () => {
    const view = setup([item('down', LOADING)]);
    view.rerender(
      <NeedsAttention
        items={[item('down', ready(2)), item('dead', UNAVAILABLE)]}
        canRefresh
        onNavigate={view.onNavigate}
        onRequestDeadFilter={view.onRequestDeadFilter}
      />,
    );
    expect(screen.queryByText(strings.attentionChecking)).toBeNull();
    expect(document.querySelector('.attention__checking')).toBeNull();
    expect(screen.getByRole('status').textContent).toBe(
      strings.attentionSummary({ needing: 1, unavailable: 1 }),
    );
  });

  it('reads the unavailable-only and clear summaries', () => {
    setup([item('down', UNAVAILABLE), item('dead', ready(0))]);
    expect(screen.getByRole('status').textContent).toBe(
      strings.attentionUnavailableOnly({ unavailable: 1 }),
    );
    cleanup();
    setup([item('down', ready(0)), item('dead', ready(0))]);
    expect(screen.getByRole('status').textContent).toBe(strings.attentionAllClear);
    expect(screen.queryByRole('list')).toBeNull();
  });

  it('has exactly one status element and no aria-busy', () => {
    const { container } = setup([item('down', ready(1)), item('dead', ready(2))]);
    expect(screen.getAllByRole('status')).toHaveLength(1);
    expect(container.querySelector('[aria-busy]')).toBeNull();
  });
});

describe('NeedsAttention recovery hint', () => {
  it('shows the refresh hint on the unavailable unprovisioned row when the card is present', () => {
    setup([item('unprovisioned', UNAVAILABLE)], true);
    expect(screen.getByText(strings.attentionUnprovisionedHintRefresh)).toBeInTheDocument();
  });

  it('shows the reload hint when the card is absent', () => {
    setup([item('unprovisioned', UNAVAILABLE)], false);
    expect(screen.getByText(strings.attentionUnprovisionedHintReload)).toBeInTheDocument();
  });

  it('keeps the hint out of the link and its accessible name', () => {
    setup([item('unprovisioned', UNAVAILABLE)]);
    const hint = screen.getByText(strings.attentionUnprovisionedHintRefresh);
    const link = screen.getByRole('link', {
      name: 'Open Apps, unprovisioned apps unavailable',
    });
    expect(link.contains(hint)).toBe(false);
    expect(hint.getAttribute('role')).toBeNull();
  });

  it('shows no hint for other states or other keys', () => {
    setup([
      item('unprovisioned', ready(2)),
      item('down', UNAVAILABLE),
      item('pending', UNAVAILABLE),
      item('dead', UNAVAILABLE),
    ]);
    expect(screen.queryByText(strings.attentionUnprovisionedHintRefresh)).toBeNull();
    expect(screen.queryByText(strings.attentionUnprovisionedHintReload)).toBeNull();
    cleanup();
    setup([item('unprovisioned', LOADING)]);
    expect(screen.queryByText(strings.attentionUnprovisionedHintRefresh)).toBeNull();
  });
});

describe('NeedsAttention links', () => {
  it('names each link from its visible text and the item and count', () => {
    setup([item('down', ready(2)), item('stalled', ready(1)), item('dead', ready(50, true))]);
    expect(screen.getByRole('link', { name: 'Open Heartbeats, 2 down checks' })).toHaveAttribute(
      'href',
      '#heartbeats',
    );
    expect(
      screen.getByRole('link', { name: 'Open Heartbeats, heartbeat checker stalled' }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('link', { name: 'Open Activity, 50+ dead deliveries' }),
    ).toBeInTheDocument();
  });

  it('uses singular forms and names loading and unavailable rows', () => {
    setup([
      item('pending', ready(1)),
      item('unprovisioned', ready(1)),
      item('stalled', ready(1)),
      item('down', LOADING),
      item('dead', UNAVAILABLE),
    ]);
    expect(
      screen.getByRole('link', { name: 'Open Apps, 1 pending identity request' }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('link', { name: 'Open Apps, 1 unprovisioned app' }),
    ).toBeInTheDocument();
    expect(screen.getByText('Heartbeat checker stalled')).toBeInTheDocument();
    expect(
      screen.getByRole('link', { name: 'Open Heartbeats, down checks checking' }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('link', { name: 'Open Activity, dead deliveries unavailable' }),
    ).toBeInTheDocument();
  });

  it('navigates to Apps from the pending row', async () => {
    const user = userEvent.setup();
    const view = setup([item('pending', ready(2))]);
    await user.click(screen.getByRole('link', { name: 'Open Apps, 2 pending identity requests' }));
    expect(view.onNavigate).toHaveBeenCalledWith('apps');
  });

  it('navigates on a primary click without changing the hash', async () => {
    const user = userEvent.setup();
    const view = setup([item('down', ready(2)), item('dead', ready(1))]);
    const before = window.location.hash;
    await user.click(screen.getByRole('link', { name: 'Open Heartbeats, 2 down checks' }));
    expect(view.onNavigate).toHaveBeenCalledTimes(1);
    expect(view.onNavigate).toHaveBeenCalledWith('heartbeats');
    expect(view.onRequestDeadFilter).not.toHaveBeenCalled();
    expect(window.location.hash).toBe(before);
  });

  it('requests the Dead filter before navigating to Activity', async () => {
    const user = userEvent.setup();
    const order: string[] = [];
    const view = setup([item('dead', ready(1))]);
    view.onRequestDeadFilter.mockImplementation(() => order.push('request'));
    view.onNavigate.mockImplementation(() => order.push('navigate'));
    await user.click(screen.getByRole('link', { name: 'Open Activity, 1 dead delivery' }));
    expect(view.onRequestDeadFilter).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['request', 'navigate']);
    expect(view.onNavigate).toHaveBeenCalledWith('activity');
  });

  it('leaves modified clicks to the browser', () => {
    const view = setup([item('dead', ready(1))]);
    const link = screen.getByRole('link', { name: 'Open Activity, 1 dead delivery' });
    fireEvent.click(link, { ctrlKey: true });
    fireEvent.click(link, { metaKey: true });
    fireEvent.click(link, { shiftKey: true });
    fireEvent.click(link, { button: 1 });
    expect(view.onNavigate).not.toHaveBeenCalled();
    expect(view.onRequestDeadFilter).not.toHaveBeenCalled();
  });
});

describe('NeedsAttention focus', () => {
  function rerenderWith(view: ReturnType<typeof setup>, items: AttentionItem[]) {
    view.rerender(
      <NeedsAttention
        items={items}
        canRefresh
        onNavigate={view.onNavigate}
        onRequestDeadFilter={view.onRequestDeadFilter}
      />,
    );
  }

  it('moves focus to the heading when the focused row settles to zero', () => {
    const view = setup([item('down', ready(2)), item('dead', ready(1))]);
    const link = screen.getByRole('link', { name: 'Open Heartbeats, 2 down checks' });
    act(() => link.focus());
    expect(document.activeElement === link).toBe(true);
    rerenderWith(view, [item('down', ready(0)), item('dead', ready(1))]);
    expect(document.activeElement === heading()).toBe(true);
  });

  it('moves focus to the heading when the list clears', () => {
    const view = setup([item('down', ready(2))]);
    act(() => screen.getByRole('link').focus());
    rerenderWith(view, [item('down', ready(0))]);
    expect(document.activeElement === heading()).toBe(true);
  });

  it('never steals focus from an element outside the list', async () => {
    const user = userEvent.setup();
    const handlers = { onNavigate: vi.fn(), onRequestDeadFilter: vi.fn() };
    const items = [item('down', ready(2)), item('dead', ready(1))];
    const view = render(
      <div>
        <button type="button">outside</button>
        <NeedsAttention items={items} canRefresh {...handlers} />
      </div>,
    );
    act(() => screen.getByRole('link', { name: 'Open Heartbeats, 2 down checks' }).focus());
    await user.click(screen.getByRole('button', { name: 'outside' }));
    const outside = screen.getByRole('button', { name: 'outside' });
    expect(document.activeElement === outside).toBe(true);
    view.rerender(
      <div>
        <button type="button">outside</button>
        <NeedsAttention
          items={[item('down', ready(0)), item('dead', ready(1))]}
          canRefresh
          {...handlers}
        />
      </div>,
    );
    expect(document.activeElement === outside).toBe(true);
  });

  it('does not focus the heading when focus was never in the list', () => {
    const view = setup([item('down', ready(2))]);
    expect(document.activeElement === document.body).toBe(true);
    rerenderWith(view, [item('down', ready(0))]);
    expect(document.activeElement === heading()).toBe(false);
  });

  it('keeps the focus ref on a blur with a null relatedTarget (row removal)', () => {
    const view = setup([item('down', ready(2)), item('dead', ready(1))]);
    const link = screen.getByRole('link', { name: 'Open Heartbeats, 2 down checks' });
    act(() => link.focus());
    fireEvent.blur(link, { relatedTarget: null });
    act(() => link.blur());
    expect(document.activeElement === document.body).toBe(true);
    rerenderWith(view, [item('down', ready(0)), item('dead', ready(1))]);
    expect(document.activeElement === heading()).toBe(true);
  });

  it('keeps the focus ref when the blur target is no longer connected', () => {
    const handlers = { onNavigate: vi.fn(), onRequestDeadFilter: vi.fn() };
    const view = render(
      <div>
        <button type="button">outside</button>
        <NeedsAttention items={[item('down', ready(2))]} canRefresh {...handlers} />
      </div>,
    );
    const link = screen.getByRole('link');
    const outside = screen.getByRole('button', { name: 'outside' });
    act(() => link.focus());
    Object.defineProperty(link, 'isConnected', { value: false });
    fireEvent.blur(link, { relatedTarget: outside });
    act(() => link.blur());
    view.rerender(
      <div>
        <button type="button">outside</button>
        <NeedsAttention items={[item('down', ready(0))]} canRefresh {...handlers} />
      </div>,
    );
    expect(document.activeElement === heading()).toBe(true);
  });

  it('clears the focus ref when focus moves to an element outside the list', () => {
    const handlers = { onNavigate: vi.fn(), onRequestDeadFilter: vi.fn() };
    const view = render(
      <div>
        <button type="button">outside</button>
        <NeedsAttention items={[item('down', ready(2))]} canRefresh {...handlers} />
      </div>,
    );
    const link = screen.getByRole('link');
    const outside = screen.getByRole('button', { name: 'outside' });
    act(() => link.focus());
    act(() => outside.focus());
    act(() => outside.blur());
    expect(document.activeElement === document.body).toBe(true);
    view.rerender(
      <div>
        <button type="button">outside</button>
        <NeedsAttention items={[item('down', ready(0))]} canRefresh {...handlers} />
      </div>,
    );
    expect(document.activeElement === heading()).toBe(false);
  });
});
