import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { DeliveryApiClient, ReminderSettings, ReminderSummary } from '../api/deliveryClient';
import type { KnownApps } from '../knownApps';
import { strings } from '../strings';
import { Reminders } from './Reminders';

interface ControlsProps {
  appId: string;
  settings: ReminderSettings;
  onSaved: (result: { appId: string; settings: ReminderSettings }) => void;
  onWriteRefused: (result: { appId: string }) => void;
}

// The stub records the latest props Reminders passes, so the test can call onSaved directly.
const seen: { latest: ControlsProps | null } = { latest: null };

vi.mock('./RemindersControls', () => ({
  RemindersControls: (props: ControlsProps) => {
    seen.latest = props;
    return <p data-testid="controls-stub">{props.settings.paused ? 'paused' : 'active'}</p>;
  },
}));

afterEach(() => {
  cleanup();
  seen.latest = null;
});

const KNOWN_APPS: KnownApps = {
  status: 'ready',
  options: [{ appId: 'chores4irl', displayName: null }],
};

const SETTINGS: ReminderSettings = {
  paused: false,
  capOverride: null,
  effectiveCap: 100,
  capSource: 'catalog',
  capBounds: null,
};

const SUMMARY: ReminderSummary = {
  appId: 'chores4irl',
  catalogExists: true,
  settings: SETTINGS,
  loop: { enabled: true, lastRunAt: '2026-12-29T14:02:30Z', stale: false },
  counts: { groups: 1, items: 2, preferences: 3 },
  fallbacks: { windowDays: 7, byPerson: {} },
};

describe('Reminders merge guard', () => {
  it('ignores a result for another app and replaces only settings for the current one', async () => {
    const emptyPage = vi.fn().mockResolvedValue({ rows: [], nextCursor: null });
    const client = {
      getRemindersSummary: vi.fn().mockResolvedValue(SUMMARY),
      listReminderGroups: emptyPage,
      listReminderItems: emptyPage,
      listReminderPreferences: emptyPage,
      listReminderFires: emptyPage,
    } as unknown as DeliveryApiClient;
    const user = userEvent.setup();
    render(<Reminders client={client} knownApps={KNOWN_APPS} />);
    await user.selectOptions(screen.getByLabelText(strings.remindersAppLabel), 'chores4irl');
    await screen.findByTestId('controls-stub');

    act(() => {
      seen.latest?.onSaved({ appId: 'urls4irl', settings: { ...SETTINGS, paused: true } });
    });
    expect(screen.getByTestId('controls-stub')).toHaveTextContent('active');

    act(() => {
      seen.latest?.onSaved({ appId: 'chores4irl', settings: { ...SETTINGS, paused: true } });
    });
    expect(screen.getByTestId('controls-stub')).toHaveTextContent('paused');
    // Only settings changed: the facts card still shows the loaded counts.
    expect(screen.getByText(strings.remindersFactCatalog)).toBeTruthy();
    expect(seen.latest?.appId).toBe('chores4irl');
  });

  it('reloads nothing for a refused write of another app, and once for the current one', async () => {
    const emptyPage = vi.fn().mockResolvedValue({ rows: [], nextCursor: null });
    const getRemindersSummary = vi.fn().mockResolvedValue(SUMMARY);
    const client = {
      getRemindersSummary,
      listReminderGroups: emptyPage,
      listReminderItems: emptyPage,
      listReminderPreferences: emptyPage,
      listReminderFires: emptyPage,
    } as unknown as DeliveryApiClient;
    const user = userEvent.setup();
    render(<Reminders client={client} knownApps={KNOWN_APPS} />);
    await user.selectOptions(screen.getByLabelText(strings.remindersAppLabel), 'chores4irl');
    await screen.findByTestId('controls-stub');
    expect(getRemindersSummary).toHaveBeenCalledTimes(1);

    act(() => {
      seen.latest?.onWriteRefused({ appId: 'urls4irl' });
    });
    expect(getRemindersSummary).toHaveBeenCalledTimes(1);

    act(() => {
      seen.latest?.onWriteRefused({ appId: 'chores4irl' });
    });
    expect(getRemindersSummary).toHaveBeenCalledTimes(2);
  });
});
