import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { HeartbeatCheck, WatchdogStatus, WatchdogTarget } from '../api/deliveryClient';
import type { WatchdogResult } from '../hooks/useWatchdogStatus';
import { strings } from '../strings';
import { useTimeZone } from '../test-timezone';
import { TICK_MS } from './heartbeatRowState';
import { WatchdogStatusCard } from './WatchdogStatusCard';

const NOW = Date.parse('2026-11-29T18:38:00Z');
const REPORTED_AT = '2026-11-29T18:35:03Z';

function target(overrides: Partial<WatchdogTarget> & { id: string }): WatchdogTarget {
  return { ok: true, detail: null, httpStatus: 200, durationMs: 142, ...overrides };
}

function okResult(overrides: Partial<WatchdogStatus> = {}): WatchdogResult {
  return {
    kind: 'ok',
    status: {
      reportedAt: REPORTED_AT,
      runAt: '2026-11-29T18:35:00Z',
      stale: false,
      staleAfterSeconds: 900,
      targets: [target({ id: 'delivery-api' }), target({ id: 'ntfy', durationMs: 61 })],
      ...overrides,
    },
  };
}

interface RenderArgs {
  result: WatchdogResult | null;
  isActive?: boolean;
  reload?: (options: { quiet: boolean }) => Promise<void>;
}

function renderCard({ result, isActive = true, reload }: RenderArgs) {
  const reloadFn = reload ?? vi.fn().mockResolvedValue(undefined);
  const view = render(
    <WatchdogStatusCard result={result} loadedAt={NOW} reload={reloadFn} isActive={isActive} />,
  );
  return { reloadFn, view };
}

function pillText(): string {
  return screen.getByRole('status').textContent ?? '';
}

function liveCounts(container: HTMLElement): { status: number; alert: number; live: number } {
  return {
    status: container.querySelectorAll('[role=status]').length,
    alert: container.querySelectorAll('[role=alert]').length,
    live: container.querySelectorAll('[aria-live]').length,
  };
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['setInterval', 'clearInterval', 'setTimeout', 'Date'] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('WatchdogStatusCard states', () => {
  useTimeZone('UTC');

  it('fresh and all up shows Reporting with Up targets', () => {
    renderCard({ result: okResult() });

    expect(pillText()).toBe(strings.watchdogPillReporting);
    expect(screen.getAllByText(strings.watchdogTargetUp).length).toBe(2);
    expect(screen.getByText('HTTP 200 · 142 ms')).toBeInTheDocument();
    expect(screen.getByRole('status').querySelector('.status-card__pill--ok')).not.toBeNull();
  });

  it('fresh with one target down shows the singular count', () => {
    renderCard({
      result: okResult({
        targets: [
          target({ id: 'delivery-api' }),
          target({
            id: 'ntfy',
            ok: false,
            detail: 'timeout after 10 s',
            httpStatus: null,
            durationMs: null,
          }),
        ],
      }),
    });

    expect(pillText()).toBe('1 target down');
    expect(screen.getByText(strings.watchdogTargetDown)).toBeInTheDocument();
    expect(screen.getByText('timeout after 10 s')).toBeInTheDocument();
    expect(screen.getByRole('status').querySelector('.status-card__pill--fail')).not.toBeNull();
  });

  it('a down target with both detail and facts shows facts then detail', () => {
    renderCard({
      result: okResult({
        targets: [
          target({
            id: 'ntfy',
            ok: false,
            detail: 'unexpected status',
            httpStatus: 503,
            durationMs: 61,
          }),
        ],
      }),
    });

    expect(screen.getByText('HTTP 503 · 61 ms · unexpected status')).toBeInTheDocument();
  });

  it('an empty detail with no facts renders no detail span', () => {
    const { view } = renderCard({
      result: okResult({
        targets: [target({ id: 'ntfy', detail: '', httpStatus: null, durationMs: null })],
      }),
    });

    expect(view.container.querySelectorAll('.watchdog-card__detail').length).toBe(0);
  });

  it('an empty detail with facts shows only the facts', () => {
    renderCard({ result: okResult({ targets: [target({ id: 'ntfy', detail: '' })] }) });

    expect(screen.getByText('HTTP 200 · 142 ms')).toBeInTheDocument();
  });

  it('pluralises the down count', () => {
    renderCard({
      result: okResult({
        targets: [target({ id: 'a', ok: false }), target({ id: 'b', ok: false })],
      }),
    });

    expect(pillText()).toBe('2 targets down');
  });

  it('stale with ok targets shows Stale, the warning and a dated list', () => {
    const { view } = renderCard({ result: okResult({ stale: true }) });

    expect(pillText()).toBe(strings.watchdogPillStale);
    expect(screen.getByText(strings.watchdogStaleWarning({ minutes: 15 }))).toBeInTheDocument();
    expect(view.container.querySelectorAll('.watchdog-card__targets--dated').length).toBe(1);
    expect(screen.getByRole('status').querySelector('.status-card__pill--warn')).not.toBeNull();
    expect(view.container.querySelectorAll('dd.status-card__stalled').length).toBe(1);
  });

  it('stale with a down target shows Stale, not the down count', () => {
    renderCard({
      result: okResult({
        stale: true,
        targets: [target({ id: 'ntfy', ok: false })],
      }),
    });

    expect(pillText()).toBe(strings.watchdogPillStale);
  });

  it('never prints "over 0 min" when the stale window is missing', () => {
    renderCard({ result: okResult({ stale: true, staleAfterSeconds: 0 }) });

    expect(screen.getByText(strings.watchdogStaleWarningNoAge)).toBeInTheDocument();
    expect(document.body.textContent?.includes('over 0 min')).toBe(false);
  });

  it('never reported shows No report, the warning and no targets list', () => {
    const { view } = renderCard({
      result: okResult({ reportedAt: null, runAt: null, stale: true, targets: [] }),
    });

    expect(pillText()).toBe(strings.watchdogPillNoReport);
    expect(screen.getByText(strings.watchdogNeverWarning)).toBeInTheDocument();
    expect(screen.getByText(strings.watchdogNever)).toBeInTheDocument();
    expect(view.container.querySelectorAll('.watchdog-card__targets').length).toBe(0);
  });

  it('a null reportedAt never shows Reporting even if stale is false', () => {
    renderCard({ result: okResult({ reportedAt: null, stale: false }) });

    expect(pillText()).toBe(strings.watchdogPillNoReport);
  });

  it('loading shows Checking and a busy Refresh', () => {
    renderCard({ result: null });

    expect(pillText()).toBe(strings.watchdogPillChecking);
    expect(screen.getByRole('status').querySelector('.status-card__pill--neutral')).not.toBeNull();
    expect(screen.getByRole('button', { name: strings.watchdogRefresh })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });

  it('unavailable shows the muted line', () => {
    renderCard({ result: { kind: 'unavailable' } });

    expect(pillText()).toBe(strings.watchdogPillUnavailable);
    expect(screen.getByRole('status').querySelector('.status-card__pill--neutral')).not.toBeNull();
    expect(screen.getByText(strings.watchdogUnavailable)).toBeInTheDocument();
  });

  it('error shows the alert line', () => {
    renderCard({ result: { kind: 'error', message: 'internal error' } });

    expect(pillText()).toBe(strings.watchdogPillError);
    expect(screen.getByRole('status').querySelector('.status-card__pill--fail')).not.toBeNull();
    expect(screen.getByRole('alert').textContent).toBe(
      strings.watchdogError({ message: 'internal error' }),
    );
  });

  it('omits a null http status and a null duration', () => {
    renderCard({
      result: okResult({
        targets: [
          target({ id: 'a', durationMs: null }),
          target({ id: 'b', httpStatus: null }),
          target({ id: 'c', httpStatus: null, durationMs: null }),
        ],
      }),
    });

    expect(screen.getByText('HTTP 200')).toBeInTheDocument();
    expect(screen.getByText('142 ms')).toBeInTheDocument();
    expect(screen.queryByText(/HTTP 200 ·/)).toBeNull();
  });

  it('Last report renders a time element with the absolute time as visible text', () => {
    const { view } = renderCard({ result: okResult() });

    const times = view.container.querySelectorAll('time');
    expect(times.length).toBe(1);
    expect(times[0]?.getAttribute('dateTime')).toBe(REPORTED_AT);
    expect(times[0]?.textContent).toBe('2 min ago');
    expect(screen.getByText(/2026-11-29 18:35 UTC/)).toBeInTheDocument();
  });
});

describe('WatchdogStatusCard names', () => {
  const checks = [
    { id: 4, appId: 'urls4irl', name: 'nightly_backup' },
  ] as unknown as readonly HeartbeatCheck[];
  const namedResult = okResult({
    targets: [
      target({ id: 'delivery-api' }),
      target({ id: 'probe-4' }),
      target({ id: 'probe-31' }),
    ],
  });

  function renderNamed(checksProp?: readonly HeartbeatCheck[] | null) {
    return render(
      <WatchdogStatusCard
        result={namedResult}
        loadedAt={NOW}
        reload={vi.fn().mockResolvedValue(undefined)}
        isActive
        checks={checksProp}
      />,
    );
  }

  function rowTexts(container: HTMLElement): string[] {
    return Array.from(container.querySelectorAll('.watchdog-card__target dt')).map(
      (node) => node.textContent ?? '',
    );
  }

  it('maps a known probe and keeps other rows raw', () => {
    const { container } = renderNamed(checks);

    expect(rowTexts(container)).toEqual([
      'delivery-api',
      'urls4irl / nightly_backup, probe-4',
      'probe-31',
    ]);
  });

  it('shows the label first with app / name and the id on the second line', () => {
    const labelled = [
      { id: 4, appId: 'urls4irl', name: 'nightly_backup', label: 'Nightly database backup' },
    ] as unknown as readonly HeartbeatCheck[];
    const { container } = renderNamed(labelled);

    expect(rowTexts(container)[1]).toBe(
      'Nightly database backup, urls4irl / nightly_backup · probe-4',
    );
    const rows = Array.from(container.querySelectorAll('.watchdog-card__target dt'));
    expect(rows.map((row) => row.querySelectorAll('.watchdog-card__id').length)).toEqual([1, 1, 1]);
  });

  it('renders a markup-like label as literal text', () => {
    const hostile = [
      { id: 4, appId: 'urls4irl', name: 'nightly_backup', label: '<img src=x onerror=alert(1)>' },
    ] as unknown as readonly HeartbeatCheck[];
    const { container } = renderNamed(hostile);

    expect(container.querySelectorAll('img').length).toBe(0);
    expect(rowTexts(container)[1]).toContain('<img src=x onerror=alert(1)>');
  });

  it('each row has exactly one id element; unmapped is empty and aria-hidden', () => {
    const { container } = renderNamed(checks);
    const rows = Array.from(container.querySelectorAll('.watchdog-card__target dt'));

    expect(rows.map((row) => row.querySelectorAll('.watchdog-card__id').length)).toEqual([1, 1, 1]);
    const ids = rows.map((row) => row.querySelector('.watchdog-card__id'));
    expect(ids[0]?.getAttribute('aria-hidden')).toBe('true');
    expect(ids[0]?.textContent).toBe('');
    expect(ids[1]?.hasAttribute('aria-hidden')).toBe(false);
    expect(ids[1]?.textContent).toBe('probe-4');
  });

  it('puts the visually hidden separator between name and id', () => {
    const { container } = renderNamed(checks);
    const row = container.querySelectorAll('.watchdog-card__target dt')[1];

    const parts = Array.from(row?.children ?? []).map((child) => child.className);
    expect(parts).toEqual(['watchdog-card__name', 'visually-hidden', 'watchdog-card__id']);
    expect(row?.children[1]?.textContent).toBe(', ');
  });

  it.each([undefined, null])('without checks (%s) every row is raw', (value) => {
    const { container } = renderNamed(value);

    expect(rowTexts(container)).toEqual(['delivery-api', 'probe-4', 'probe-31']);
  });

  it('rerendering from null to a loaded list keeps row and id counts', () => {
    const view = renderNamed(null);
    const counts = () => [
      view.container.querySelectorAll('.watchdog-card__target').length,
      view.container.querySelectorAll('.watchdog-card__id').length,
    ];
    expect(counts()).toEqual([3, 3]);
    expect(rowTexts(view.container)[1]).toBe('probe-4');

    view.rerender(
      <WatchdogStatusCard
        result={namedResult}
        loadedAt={NOW}
        reload={vi.fn().mockResolvedValue(undefined)}
        isActive
        checks={checks}
      />,
    );

    expect(counts()).toEqual([3, 3]);
    expect(rowTexts(view.container)[1]).toBe('urls4irl / nightly_backup, probe-4');
  });
});

describe('WatchdogStatusCard accessibility', () => {
  const cases: Array<[string, WatchdogResult | null, number]> = [
    ['loading', null, 0],
    ['reporting', okResult(), 0],
    ['stale', okResult({ stale: true }), 0],
    ['never', okResult({ reportedAt: null, stale: true, targets: [] }), 0],
    ['unavailable', { kind: 'unavailable' }, 0],
    ['error', { kind: 'error', message: 'x' }, 1],
  ];

  it.each(cases)(
    '%s has one status, the expected alerts and no aria-live',
    (_name, result, alerts) => {
      const { view } = renderCard({ result });

      expect(liveCounts(view.container)).toEqual({ status: 1, alert: alerts, live: 0 });
      expect(screen.getByRole('button', { name: 'Refresh watchdog status' })).toBeInTheDocument();
    },
  );
});

describe('WatchdogStatusCard reloads', () => {
  it('polls quietly at TICK_MS and stops on unmount', () => {
    const { reloadFn, view } = renderCard({ result: okResult() });

    act(() => {
      vi.advanceTimersByTime(TICK_MS);
    });
    expect(reloadFn).toHaveBeenCalledTimes(1);
    expect(reloadFn).toHaveBeenLastCalledWith({ quiet: true });

    view.unmount();
    act(() => {
      vi.advanceTimersByTime(TICK_MS * 3);
    });
    expect(reloadFn).toHaveBeenCalledTimes(1);
  });

  it('skips the poll while the browser tab is hidden', () => {
    const { reloadFn } = renderCard({ result: okResult() });
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);

    act(() => {
      vi.advanceTimersByTime(TICK_MS);
    });
    expect(reloadFn).toHaveBeenCalledTimes(0);
    hidden.mockRestore();
  });

  it('skips the poll while the in-app panel is hidden', () => {
    const reloadFn = vi.fn().mockResolvedValue(undefined);
    const panel = document.createElement('div');
    panel.hidden = true;
    document.body.appendChild(panel);
    render(
      <WatchdogStatusCard result={okResult()} loadedAt={NOW} reload={reloadFn} isActive={false} />,
      { container: panel.appendChild(document.createElement('div')) },
    );

    act(() => {
      vi.advanceTimersByTime(TICK_MS * 2);
    });
    expect(reloadFn).toHaveBeenCalledTimes(0);
    panel.remove();
  });

  it('reloads once on isActive false to true, never on mount or while steady', () => {
    const reloadFn = vi.fn().mockResolvedValue(undefined);
    const element = (isActive: boolean) => (
      <WatchdogStatusCard
        result={okResult()}
        loadedAt={NOW}
        reload={reloadFn}
        isActive={isActive}
      />
    );
    const view = render(element(false));
    expect(reloadFn).toHaveBeenCalledTimes(0);

    view.rerender(element(false));
    expect(reloadFn).toHaveBeenCalledTimes(0);

    view.rerender(element(true));
    expect(reloadFn).toHaveBeenCalledTimes(1);
    expect(reloadFn).toHaveBeenLastCalledWith({ quiet: true });

    view.rerender(element(true));
    expect(reloadFn).toHaveBeenCalledTimes(1);

    view.rerender(element(false));
    expect(reloadFn).toHaveBeenCalledTimes(1);
  });

  it('does not reload on first mount when already active', () => {
    const { reloadFn } = renderCard({ result: okResult(), isActive: true });

    expect(reloadFn).toHaveBeenCalledTimes(0);
  });

  it('reloads once when the browser tab returns to visible', () => {
    const { reloadFn } = renderCard({ result: okResult() });
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);

    fireEvent(document, new Event('visibilitychange'));
    expect(reloadFn).toHaveBeenCalledTimes(0);

    hidden.mockReturnValue(false);
    fireEvent(document, new Event('visibilitychange'));
    expect(reloadFn).toHaveBeenCalledTimes(1);
    expect(reloadFn).toHaveBeenLastCalledWith({ quiet: true });
    hidden.mockRestore();
  });

  it('does not reload on visibilitychange when the in-app panel is hidden', () => {
    const reloadFn = vi.fn().mockResolvedValue(undefined);
    const panel = document.createElement('div');
    panel.hidden = true;
    document.body.appendChild(panel);
    render(
      <WatchdogStatusCard result={okResult()} loadedAt={NOW} reload={reloadFn} isActive={false} />,
      { container: panel.appendChild(document.createElement('div')) },
    );

    fireEvent(document, new Event('visibilitychange'));
    expect(reloadFn).toHaveBeenCalledTimes(0);
    panel.remove();
  });

  it('removes the visibilitychange listener on unmount', () => {
    const { reloadFn, view } = renderCard({ result: okResult() });
    view.unmount();

    fireEvent(document, new Event('visibilitychange'));
    expect(reloadFn).toHaveBeenCalledTimes(0);
  });

  it('a Refresh click reloads non-quietly and focus stays on the button', () => {
    const { reloadFn } = renderCard({ result: okResult() });
    const button = screen.getByRole('button', { name: strings.watchdogRefresh });

    button.focus();
    fireEvent.click(button);

    expect(reloadFn).toHaveBeenCalledTimes(1);
    expect(reloadFn).toHaveBeenLastCalledWith({ quiet: false });
    expect(document.activeElement === button).toBe(true);
  });
});
