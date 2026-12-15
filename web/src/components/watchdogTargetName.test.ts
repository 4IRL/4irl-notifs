import { describe, expect, it } from 'vitest';

import type { HeartbeatCheck } from '../api/deliveryClient';
import { strings } from '../strings';
import { checksByTargetId, watchdogTargetDisplay } from './watchdogTargetName';

function makeCheck({
  id,
  appId,
  name,
  paused = false,
  probe = null,
}: {
  id: number;
  appId: string;
  name: string;
  paused?: boolean;
  probe?: HeartbeatCheck['probe'];
}): HeartbeatCheck {
  return { id, appId, name, paused, probe } as HeartbeatCheck;
}

const CHECKS = [
  makeCheck({ id: 7, appId: 'urls4irl', name: 'homepage' }),
  makeCheck({ id: 12, appId: 'chores', name: 'api', paused: true }),
];

describe('checksByTargetId', () => {
  it('keys checks by probe target id', () => {
    const map = checksByTargetId(CHECKS);
    expect([...map.keys()]).toEqual(['probe-7', 'probe-12']);
  });

  it.each([[null], [undefined], [[]]])('gives an empty map for %j', (input) => {
    expect(checksByTargetId(input).size).toBe(0);
  });
});

describe('watchdogTargetDisplay', () => {
  const checksByTarget = checksByTargetId(CHECKS);

  it('maps a known probe target to app / name with the id beneath', () => {
    const display = watchdogTargetDisplay({ targetId: 'probe-7', checksByTarget });
    expect(display).toEqual({
      mapped: true,
      primary: strings.watchdogTargetCheckName({ appId: 'urls4irl', name: 'homepage' }),
      secondary: 'probe-7',
    });
    expect(display.primary).toBe('urls4irl / homepage');
  });

  it('still maps a paused check', () => {
    const display = watchdogTargetDisplay({ targetId: 'probe-12', checksByTarget });
    expect(display.mapped).toBe(true);
    expect(display.primary).toBe('chores / api');
  });

  it('still maps a check that is not externally probed (probe: null)', () => {
    const pushCheck = makeCheck({ id: 21, appId: 'discord', name: 'cron', probe: null });
    const display = watchdogTargetDisplay({
      targetId: 'probe-21',
      checksByTarget: checksByTargetId([pushCheck]),
    });
    expect(pushCheck.probe).toBeNull();
    expect(display.mapped).toBe(true);
    expect(display.primary).toBe('discord / cron');
  });

  it('keeps a mapped "app / " label for a check with an empty name', () => {
    const display = watchdogTargetDisplay({
      targetId: 'probe-30',
      checksByTarget: checksByTargetId([makeCheck({ id: 30, appId: 'urls4irl', name: '' })]),
    });
    expect(display).toEqual({ mapped: true, primary: 'urls4irl / ', secondary: 'probe-30' });
  });

  it('keeps a mapped " / name" label for a check with an empty app id', () => {
    const display = watchdogTargetDisplay({
      targetId: 'probe-31',
      checksByTarget: checksByTargetId([makeCheck({ id: 31, appId: '', name: 'cron' })]),
    });
    expect(display).toEqual({ mapped: true, primary: ' / cron', secondary: 'probe-31' });
  });

  it('leads with the label and puts app / name with the id beneath for a labelled check', () => {
    const labelled = { ...makeCheck({ id: 4, appId: 'urls4irl', name: 'nightly_backup' }) };
    labelled.label = 'Nightly database backup';
    const display = watchdogTargetDisplay({
      targetId: 'probe-4',
      checksByTarget: checksByTargetId([labelled]),
    });
    expect(display).toEqual({
      mapped: true,
      primary: 'Nightly database backup',
      secondary: 'urls4irl / nightly_backup · probe-4',
    });
  });

  it.each([[null], ['  ']])('gives the unlabelled output for label %j', (label) => {
    const check = makeCheck({ id: 4, appId: 'urls4irl', name: 'nightly_backup' });
    check.label = label;
    expect(
      watchdogTargetDisplay({ targetId: 'probe-4', checksByTarget: checksByTargetId([check]) }),
    ).toEqual({ mapped: true, primary: 'urls4irl / nightly_backup', secondary: 'probe-4' });
  });

  it.each([
    ['delivery-api'],
    ['provisioning-api'],
    ['ntfy'],
    ['urls4irl-site'],
    ['probe-999'],
    ['probe-'],
    ['probe-07'],
    ['probe-abc'],
  ])('leaves %j unmapped', (targetId) => {
    expect(watchdogTargetDisplay({ targetId, checksByTarget })).toEqual({
      mapped: false,
      primary: targetId,
      secondary: null,
    });
  });

  it('leaves everything unmapped for an empty or null list', () => {
    for (const checks of [[], null]) {
      expect(
        watchdogTargetDisplay({
          targetId: 'probe-7',
          checksByTarget: checksByTargetId(checks),
        }).mapped,
      ).toBe(false);
    }
  });
});
