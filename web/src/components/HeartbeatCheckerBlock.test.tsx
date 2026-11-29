import { act, render, screen } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ReadinessResult } from '../api/deliveryClient';
import { strings } from '../strings';
import { HeartbeatCheckerBlock } from './HeartbeatCheckerBlock';
import { TICK_MS } from './heartbeatRowState';

const NOW = Date.parse('2026-10-19T09:00:00Z');

function okWith(heartbeatChecker: { lastTickAt: string | null; stale: boolean }): ReadinessResult {
  return {
    kind: 'ok',
    schemaVersion: 4,
    expectedSchemaVersion: 4,
    lastMigrationFailure: null,
    heartbeatChecker,
  };
}

const RUNNING = okWith({ lastTickAt: '2026-10-19T08:59:48Z', stale: false });
const STALLED = okWith({ lastTickAt: '2026-10-19T08:53:00Z', stale: true });
const UNREACHABLE: ReadinessResult = { kind: 'unreachable', message: 'boom' };

function liveRegion(container: HTMLElement): HTMLElement {
  return container.querySelector('[aria-live="polite"]') as HTMLElement;
}

function renderBlock({
  result,
  loadedAt = NOW,
  reload = vi.fn(() => Promise.resolve()),
  refreshSignal = 0,
}: {
  result: ReadinessResult | null;
  loadedAt?: number;
  reload?: (opts: { quiet: boolean }) => Promise<void>;
  refreshSignal?: number;
}) {
  const view = render(
    <HeartbeatCheckerBlock
      result={result}
      loadedAt={loadedAt}
      reload={reload}
      refreshSignal={refreshSignal}
    />,
  );
  function rerenderWith(next: {
    result: ReadinessResult | null;
    loadedAt?: number;
    refreshSignal?: number;
  }) {
    view.rerender(
      <HeartbeatCheckerBlock
        result={next.result}
        loadedAt={next.loadedAt ?? loadedAt}
        reload={reload}
        refreshSignal={next.refreshSignal ?? refreshSignal}
      />,
    );
  }
  return { ...view, reload, rerenderWith };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('HeartbeatCheckerBlock rendering', () => {
  it('shows the placeholder before the first settle, with an empty live region', () => {
    const { container } = renderBlock({ result: null });

    expect(
      screen.getByRole('heading', { name: strings.heartbeatCheckerLabel }),
    ).toBeInTheDocument();
    expect(screen.getByText(strings.deliveryStatusChecking)).toBeInTheDocument();
    expect(liveRegion(container)).toBeEmptyDOMElement();
  });

  it('shows Running with the relative last run and no warning while fresh', () => {
    renderBlock({ result: RUNNING });

    expect(screen.getByText(strings.heartbeatCheckerStatusLabel)).toBeInTheDocument();
    const fact = screen.getByText('Running · last run 12 s ago');
    expect(fact).not.toHaveClass('status-card__stalled');
    expect(screen.queryByText(strings.heartbeatCheckerStalledWarning)).not.toBeInTheDocument();
  });

  it('shows Stalled in the accent colour plus the warning for a stale ok result', () => {
    renderBlock({ result: STALLED });

    expect(screen.getByText('Stalled · last run 7 min ago')).toHaveClass('status-card__stalled');
    expect(screen.getByText(strings.heartbeatCheckerStalledWarning)).toBeInTheDocument();
  });

  it('shows the checker fact on a schema mismatch', () => {
    renderBlock({
      result: {
        kind: 'schema_mismatch',
        schemaVersion: 3,
        expectedSchemaVersion: 4,
        lastMigrationFailure: null,
        heartbeatChecker: { lastTickAt: null, stale: true },
      },
    });

    expect(screen.getByText('Stalled · last run never')).toBeInTheDocument();
  });

  it.each([
    ['unavailable', { kind: 'unavailable' } as ReadinessResult],
    ['unreachable', UNREACHABLE],
  ])('shows the unavailable line and no fact or warning for %s', (_name, result) => {
    renderBlock({ result });

    expect(screen.getByText(strings.heartbeatCheckerUnavailable)).toBeInTheDocument();
    expect(screen.queryByText(strings.heartbeatCheckerStatusLabel)).not.toBeInTheDocument();
    expect(screen.queryByText(strings.heartbeatCheckerStalledWarning)).not.toBeInTheDocument();
  });

  it('renders a result whose checker field was absent on the wire as stalled', () => {
    renderBlock({ result: okWith({ lastTickAt: null, stale: true }) });

    expect(screen.getByText('Stalled · last run never')).toBeInTheDocument();
    expect(screen.getByText(strings.heartbeatCheckerStalledWarning)).toBeInTheDocument();
  });

  it('renders an already-settled result on the first render with no placeholder', () => {
    renderBlock({ result: RUNNING });

    expect(screen.queryByText(strings.deliveryStatusChecking)).not.toBeInTheDocument();
    expect(screen.getByText('Running · last run 12 s ago')).toBeInTheDocument();
  });
});

describe('HeartbeatCheckerBlock live region', () => {
  it('is empty on the first render pass, even when mounted with a settled result', () => {
    // Server rendering runs no effects, so it shows exactly what the first render emits.
    const html = renderToString(
      <HeartbeatCheckerBlock result={RUNNING} loadedAt={NOW} reload={vi.fn()} refreshSignal={0} />,
    );

    expect(html).toMatch(/<span[^>]*aria-live="polite"[^>]*><\/span>/);
  });

  it('holds the state word after the post-mount effect when mounted already settled', () => {
    const { container } = renderBlock({ result: RUNNING });

    expect(liveRegion(container)).toHaveTextContent(strings.heartbeatCheckerStateRunning);
  });

  it.each([
    ['running', RUNNING, strings.heartbeatCheckerStateRunning],
    ['stalled', STALLED, strings.heartbeatCheckerStateStalled],
    ['unreachable', UNREACHABLE, strings.heartbeatCheckerStateUnavailable],
    [
      'unavailable',
      { kind: 'unavailable' } as ReadinessResult,
      strings.heartbeatCheckerStateUnavailable,
    ],
  ])('holds only the %s state word', (_name, result, word) => {
    const { container } = renderBlock({ result });

    expect(liveRegion(container)).toHaveTextContent(new RegExp(`^${word}$`));
    expect(liveRegion(container)).toHaveClass('visually-hidden');
  });

  it('stays empty before the first settle and fills when the first result arrives', () => {
    const { container, rerenderWith } = renderBlock({ result: null });
    expect(liveRegion(container)).toBeEmptyDOMElement();

    rerenderWith({ result: STALLED });
    expect(liveRegion(container)).toHaveTextContent(strings.heartbeatCheckerStateStalled);
  });
});

describe('HeartbeatCheckerBlock timer', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  it('calls reload quietly on a tick while visible', () => {
    const { reload } = renderBlock({ result: RUNNING });

    act(() => {
      vi.advanceTimersByTime(TICK_MS);
    });

    expect(reload).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledWith({ quiet: true });
  });

  it('makes no call for five ticks while its panel is hidden', () => {
    const { reload, container } = renderBlock({ result: RUNNING });
    container.hidden = true;

    act(() => {
      vi.advanceTimersByTime(TICK_MS * 5);
    });

    expect(reload).not.toHaveBeenCalled();
  });

  it('makes no call while the browser tab is hidden', () => {
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    const { reload } = renderBlock({ result: RUNNING });

    act(() => {
      vi.advanceTimersByTime(TICK_MS * 5);
    });

    expect(reload).not.toHaveBeenCalled();
  });

  it('clears the interval on unmount', () => {
    const { reload, unmount } = renderBlock({ result: RUNNING });
    unmount();

    act(() => {
      vi.advanceTimersByTime(TICK_MS * 3);
    });

    expect(reload).not.toHaveBeenCalled();
  });

  it('keeps the rendering across a quiet tick, then updates the relative time', () => {
    const { reload, rerenderWith } = renderBlock({ result: RUNNING });
    act(() => {
      vi.advanceTimersByTime(TICK_MS);
    });
    expect(reload).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Running · last run 12 s ago')).toBeInTheDocument();

    rerenderWith({ result: RUNNING, loadedAt: NOW + TICK_MS });
    expect(screen.getByText('Running · last run 42 s ago')).toBeInTheDocument();
  });

  it('reloads quietly on a refreshSignal bump, even while hidden', () => {
    const { reload, container, rerenderWith } = renderBlock({ result: RUNNING });
    container.hidden = true;

    rerenderWith({ result: RUNNING, refreshSignal: 1 });

    expect(reload).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledWith({ quiet: true });
  });

  it('does not reload when mounted with a non-zero refreshSignal; a later bump reloads once', () => {
    const { reload, rerenderWith } = renderBlock({ result: RUNNING, refreshSignal: 3 });
    expect(reload).not.toHaveBeenCalled();

    rerenderWith({ result: RUNNING, refreshSignal: 4 });

    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('keeps the last rendering while result is null mid-refresh', () => {
    const { container, rerenderWith } = renderBlock({ result: STALLED });

    rerenderWith({ result: null });

    expect(liveRegion(container)).toHaveTextContent(strings.heartbeatCheckerStateStalled);
    expect(screen.getByText('Stalled · last run 7 min ago')).toBeInTheDocument();
    expect(screen.queryByText(strings.deliveryStatusChecking)).not.toBeInTheDocument();
  });

  it('shows the unavailable line immediately when a quiet tick fails', () => {
    const { container, rerenderWith } = renderBlock({ result: RUNNING });

    rerenderWith({ result: UNREACHABLE });

    expect(screen.getByText(strings.heartbeatCheckerUnavailable)).toBeInTheDocument();
    expect(screen.queryByText(/last run/)).not.toBeInTheDocument();
    expect(screen.queryByText(strings.heartbeatCheckerStalledWarning)).not.toBeInTheDocument();
    expect(liveRegion(container)).toHaveTextContent(strings.heartbeatCheckerStateUnavailable);
  });
});
