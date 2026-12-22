import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { DestinationSummary, RouteSummary } from '../api/deliveryClient';
import { strings } from '../strings';
import { RouteForm } from './RouteForm';
import type { RouteSubmission } from './RouteForm';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function destination({
  name,
  ownerAppId = null,
  sharedApps = [],
}: {
  name: string;
  ownerAppId?: string | null;
  sharedApps?: string[];
}): DestinationSummary {
  return {
    id: 1,
    name,
    type: 'ntfy',
    enabled: true,
    ownerKind: ownerAppId === null ? 'operator' : 'app',
    ownerAppId,
    sharedApps,
  } as unknown as DestinationSummary;
}

const OPS = destination({ name: 'ops_ntfy' });
const CHORES = destination({ name: 'chores_ops', ownerAppId: 'chores4irl' });
const BACKUP = destination({
  name: 'backup_ops',
  ownerAppId: 'chores4irlbackup',
  sharedApps: ['chores4irl'],
});

function box(name: string): HTMLElement {
  return screen.getByRole('checkbox', { name: new RegExp(`^${name}`) });
}

function appInput(): HTMLElement {
  return screen.getByLabelText(strings.routeAppLabel);
}

function statusText(): string {
  return document.querySelector('[id^="route-status-"]')?.textContent ?? '';
}

describe('RouteForm destinations by app pattern', () => {
  it('offers operator, own and shared destinations for a single-app pattern', async () => {
    const user = userEvent.setup();
    render(
      <RouteForm
        destinations={[
          OPS,
          CHORES,
          BACKUP,
          destination({ name: 'urls_ops', ownerAppId: 'urls4irl' }),
        ]}
        onSubmit={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await user.type(appInput(), 'chores4irl');

    expect(box('ops_ntfy')).toBeInTheDocument();
    expect(box('chores_ops')).toBeInTheDocument();
    expect(box('backup_ops')).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: /^urls_ops/ })).toBeNull();
  });

  it('offers operator destinations only for a wildcard pattern, with a hint', async () => {
    const user = userEvent.setup();
    render(<RouteForm destinations={[OPS, CHORES, BACKUP]} onSubmit={vi.fn()} onClose={vi.fn()} />);
    await user.type(appInput(), '*');

    expect(box('ops_ntfy')).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: /^chores_ops/ })).toBeNull();
    expect(screen.getByText(strings.routeDestinationsHintWildcard)).toBeInTheDocument();
  });

  it('shows the single-app empty state when the pattern can use nothing', async () => {
    const user = userEvent.setup();
    render(<RouteForm destinations={[CHORES]} onSubmit={vi.fn()} onClose={vi.fn()} />);
    await user.type(appInput(), 'urls4irl');

    expect(
      screen.getByText(strings.routeDestinationsNoneForApp({ pattern: 'urls4irl' })),
    ).toBeInTheDocument();
    expect(screen.queryAllByRole('checkbox')).toHaveLength(1); // only the Enabled box
  });

  it('shows the wildcard empty state when no operator destination exists', async () => {
    const user = userEvent.setup();
    render(<RouteForm destinations={[CHORES]} onSubmit={vi.fn()} onClose={vi.fn()} />);
    await user.type(appInput(), '*');

    expect(screen.getByText(strings.routeDestinationsNoneWildcard)).toBeInTheDocument();
  });

  it('marks a ticked name the new pattern cannot use, keeps it, announces after a pause, and gates Save', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn<(submission: RouteSubmission) => Promise<void>>().mockResolvedValue();
    render(
      <RouteForm
        route={
          {
            id: 4,
            appPattern: 'chores4irl',
            channelPattern: 'alerts*',
            destinations: ['chores_ops'],
            enabled: true,
          } as RouteSummary
        }
        destinations={[OPS, CHORES]}
        onSubmit={onSubmit}
        onClose={vi.fn()}
      />,
    );
    expect(box('chores_ops')).toBeChecked();
    const save = screen.getByRole('button', { name: strings.saveRoute({ id: 4 }) });
    expect(save).not.toHaveAttribute('aria-disabled');

    await user.clear(appInput());
    await user.type(appInput(), '*');

    // Kept, ticked and marked at once; the announcement is not per keystroke.
    expect(box('chores_ops')).toBeChecked();
    expect(
      screen.getByText(strings.routeDestinationNotUsableMark({ pattern: '*' })),
    ).toBeInTheDocument();
    expect(statusText()).toBe('');
    await waitFor(
      () =>
        expect(statusText()).toBe(
          strings.routeDestinationNotUsableStatus({ names: 'chores_ops', pattern: '*' }),
        ),
      { timeout: 2000 },
    );

    expect(save).toHaveAttribute('aria-disabled', 'true');
    const reason = (save.getAttribute('aria-describedby') ?? '')
      .split(' ')
      .map((id) => document.getElementById(id)?.textContent ?? '')
      .join(' ');
    expect(reason).toContain(strings.routeDestinationNotUsableMark({ pattern: '*' }));
    await user.click(save);
    expect(onSubmit).not.toHaveBeenCalled();

    await user.click(box('chores_ops'));
    await user.click(box('ops_ntfy'));
    expect(save).not.toHaveAttribute('aria-disabled');
    await user.click(save);
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('announces on blur without waiting for the pause, and clears its timer on unmount', () => {
    vi.useFakeTimers();
    const { unmount } = render(
      <RouteForm
        route={
          {
            id: 4,
            appPattern: 'chores4irl',
            channelPattern: 'alerts*',
            destinations: ['chores_ops'],
            enabled: true,
          } as RouteSummary
        }
        destinations={[OPS, CHORES]}
        onSubmit={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    fireEvent.change(appInput(), { target: { value: '*' } });
    expect(statusText()).toBe('');
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    fireEvent.focusOut(appInput());

    expect(statusText()).toBe(
      strings.routeDestinationNotUsableStatus({ names: 'chores_ops', pattern: '*' }),
    );
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not submit on Enter while a ticked name is unusable', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn<(submission: RouteSubmission) => Promise<void>>().mockResolvedValue();
    render(
      <RouteForm
        route={
          {
            id: 4,
            appPattern: 'chores4irl',
            channelPattern: 'alerts*',
            destinations: ['chores_ops'],
            enabled: true,
          } as RouteSummary
        }
        destinations={[OPS, CHORES]}
        onSubmit={onSubmit}
        onClose={vi.fn()}
      />,
    );
    await user.clear(appInput());
    await user.type(appInput(), '*{Enter}');
    expect(onSubmit).not.toHaveBeenCalled();
  });
});
