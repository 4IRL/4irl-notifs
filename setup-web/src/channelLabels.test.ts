import { describe, expect, it } from 'vitest';

import { distinctChannelLabels } from './channelLabels';
import { channelsFrom } from './extraChannels.test-support';
import { strings } from './strings';

describe('distinctChannelLabels', () => {
  it('leaves unique labels unchanged', () => {
    const channels = channelsFrom(['k1:Anniversary', 'k2:Other']);
    expect(distinctChannelLabels({ channels })).toEqual(['Anniversary', 'Other']);
  });

  it('appends the id to labels that repeat', () => {
    const channels = channelsFrom(['k1:Birthday', 'k2:Birthday', 'k3:Unique']);
    expect(distinctChannelLabels({ channels })).toEqual([
      'Birthday (k1)',
      'Birthday (k2)',
      'Unique',
    ]);
  });

  it('keeps four crafted entries distinct, in the worked 3-round case', () => {
    const channels = channelsFrom([
      'k1:Birthday',
      'k2:Birthday',
      'k3:Birthday (k2)',
      'k4:Birthday (k2) (k2)',
    ]);
    const labels = distinctChannelLabels({ channels });
    expect(labels).toEqual([
      'Birthday (k1)',
      'Birthday (k2) (k2) (k2)',
      'Birthday (k2) (k3)',
      'Birthday (k2) (k2) (k4)',
    ]);
    expect(new Set(labels).size).toBe(4);
  });

  it('falls back to "Channel <id>" for the worked case when only 2 rounds are allowed', () => {
    const channels = channelsFrom([
      'k1:Birthday',
      'k2:Birthday',
      'k3:Birthday (k2)',
      'k4:Birthday (k2) (k2)',
    ]);
    expect(distinctChannelLabels({ channels, maxRounds: 2 })).toEqual([
      'Channel k1',
      'Channel k2',
      'Channel k3',
      'Channel k4',
    ]);
  });

  it('converges on the worked-case names in exactly 3 rounds', () => {
    const channels = channelsFrom([
      'k1:Birthday',
      'k2:Birthday',
      'k3:Birthday (k2)',
      'k4:Birthday (k2) (k2)',
    ]);
    expect(distinctChannelLabels({ channels, maxRounds: 3 })).toEqual([
      'Birthday (k1)',
      'Birthday (k2) (k2) (k2)',
      'Birthday (k2) (k3)',
      'Birthday (k2) (k2) (k4)',
    ]);
  });

  it('separates labels that equal a fixed field label', () => {
    const channels = channelsFrom(['k1:Announcements', 'k2:Your notifications']);
    expect(distinctChannelLabels({ channels })).toEqual([
      'Announcements (k1)',
      'Your notifications (k2)',
    ]);
  });

  it('handles a clash with a fixed field plus a lookalike entry', () => {
    const channels = channelsFrom(['k1:Announcements', 'k2:Announcements (k1)']);
    expect(distinctChannelLabels({ channels })).toEqual([
      'Announcements (k1) (k1)',
      'Announcements (k1) (k2)',
    ]);
  });

  it('falls back to "Channel <id>" for every entry when the round bound is too small', () => {
    const channels = channelsFrom(['k1:Birthday', 'k2:Birthday', 'k3:Other']);
    expect(distinctChannelLabels({ channels, maxRounds: 0 })).toEqual([
      'Channel k1',
      'Channel k2',
      'Channel k3',
    ]);
  });

  it('does not fall back when no round bound is needed', () => {
    const channels = channelsFrom(['k1:Birthday', 'k2:Other']);
    expect(distinctChannelLabels({ channels, maxRounds: 0 })).toEqual(['Birthday', 'Other']);
  });
});

describe('channel intro strings', () => {
  it('never say "reminder"', () => {
    const intros = [
      strings.iosChannelsIntroBefore + strings.iosChannelsIntroBold + strings.iosChannelsIntroAfter,
      strings.androidChannelsIntro,
      strings.androidOneTapChannelsIntro,
    ];
    intros.forEach((intro) => expect(intro.toLowerCase()).not.toContain('reminder'));
  });
});
