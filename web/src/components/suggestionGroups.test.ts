import { describe, expect, it } from 'vitest';

import type {
  DestinationSummary,
  HeartbeatCheck,
  RouteSummary,
  SharedDestination,
  UrlSuggestion,
} from '../api/deliveryClient';
import { groupSuggestions } from './suggestionGroups';

function suggestion(overrides: Partial<UrlSuggestion>): UrlSuggestion {
  return {
    name: 'a',
    kind: 'business',
    maskedUrl: 'https://discord.com/****',
    fingerprint: null,
    enabled: true,
    ...overrides,
  };
}

function row({
  name,
  fingerprint,
  sharedWith,
}: {
  name: string;
  fingerprint: string;
  sharedWith: SharedDestination[] | null;
}) {
  return { name, fingerprint, sharedWith, enabled: true } as DestinationSummary;
}

function check({
  id,
  appId,
  name,
  destination,
}: {
  id: number;
  appId: string;
  name: string;
  destination: string;
}): HeartbeatCheck {
  return {
    id,
    appId,
    name,
    destinations: [{ name: destination, type: 'discord', enabled: true }],
  } as HeartbeatCheck;
}

function route({
  id,
  appPattern,
  channelPattern,
  names,
}: {
  id: number;
  appPattern: string;
  channelPattern: string;
  names: string[];
}) {
  return { id, appPattern, channelPattern, destinations: names, enabled: true } as RouteSummary;
}

const base = { destinations: [], destinationsStale: false, heartbeats: [], routes: [] };

describe('groupSuggestions', () => {
  it('groups by fingerprint and gives each null fingerprint its own group', () => {
    const groups = groupSuggestions({
      ...base,
      suggestions: [
        suggestion({ name: 'b', fingerprint: 'aaaaaaaa' }),
        suggestion({ name: 'a', fingerprint: 'aaaaaaaa' }),
        suggestion({ name: 'c', fingerprint: null }),
        suggestion({ name: 'd', fingerprint: null }),
      ],
    });
    expect(groups.map((group) => group.key)).toEqual(['fp:aaaaaaaa', 'name:c', 'name:d']);
    expect(groups[0].sources.map((source) => source.name)).toEqual(['a', 'b']);
  });

  it('picks the first enabled source, else the first with allDisabled', () => {
    const [mixed] = groupSuggestions({
      ...base,
      suggestions: [
        suggestion({ name: 'a', fingerprint: 'aaaaaaaa', enabled: false }),
        suggestion({ name: 'b', fingerprint: 'aaaaaaaa' }),
      ],
    });
    expect(mixed.pick.name).toBe('b');
    expect(mixed.allDisabled).toBe(false);
    const [off] = groupSuggestions({
      ...base,
      suggestions: [
        suggestion({ name: 'b', fingerprint: 'aaaaaaaa', enabled: false }),
        suggestion({ name: 'a', fingerprint: 'aaaaaaaa', enabled: false }),
      ],
    });
    expect(off.pick.name).toBe('a');
    expect(off.allDisabled).toBe(true);
  });

  it('lists list rows across owners plus personal sharers', () => {
    const [group] = groupSuggestions({
      ...base,
      suggestions: [suggestion({ name: 'a', fingerprint: 'aaaaaaaa' })],
      destinations: [
        row({
          name: 'z_other',
          fingerprint: 'aaaaaaaa',
          sharedWith: [{ name: 'pers', source: 'personal', enabled: true }],
        }),
        row({
          name: 'a',
          fingerprint: 'aaaaaaaa',
          sharedWith: [{ name: 'z_other', source: 'destination', enabled: true }],
        }),
        row({ name: 'x', fingerprint: 'bbbbbbbb', sharedWith: [] }),
      ],
    });
    expect(group.users.map((user) => `${user.source}:${user.name}`)).toEqual([
      'destination:a',
      'destination:z_other',
      'personal:pers',
    ]);
    expect(group.sharingUnavailable).toBe(false);
  });

  it('counts same-label personal sharers that collapse into one entry', () => {
    const [group] = groupSuggestions({
      ...base,
      suggestions: [suggestion({ name: 'a', fingerprint: 'aaaaaaaa' })],
      destinations: [
        row({
          name: 'a',
          fingerprint: 'aaaaaaaa',
          sharedWith: [
            { name: 'Alerts', source: 'personal', enabled: true },
            { name: 'Alerts', source: 'personal', enabled: true },
            { name: 'Solo', source: 'personal', enabled: true },
          ],
        }),
        row({
          name: 'b',
          fingerprint: 'aaaaaaaa',
          sharedWith: [
            { name: 'Alerts', source: 'personal', enabled: true },
            { name: 'Alerts', source: 'personal', enabled: true },
            { name: 'Solo', source: 'personal', enabled: true },
          ],
        }),
      ],
    });
    expect(group.users.map((user) => `${user.source}:${user.name}:${user.count}`)).toEqual([
      'destination:a:1',
      'destination:b:1',
      'personal:Alerts:2',
      'personal:Solo:1',
    ]);
  });

  it('flags unknown personal sharing when every matching row has sharedWith null', () => {
    const [group] = groupSuggestions({
      ...base,
      suggestions: [suggestion({ name: 'a', fingerprint: 'aaaaaaaa' })],
      destinations: [row({ name: 'a', fingerprint: 'aaaaaaaa', sharedWith: null })],
    });
    expect(group.sharingUnavailable).toBe(true);
    expect(group.users.length).toBe(1);
  });

  it('falls back to the sources for a stale list, no matching row or a null fingerprint', () => {
    const suggestions = [suggestion({ name: 'a', fingerprint: 'aaaaaaaa' })];
    const stale = groupSuggestions({
      ...base,
      suggestions,
      destinations: [
        row({
          name: 'a',
          fingerprint: 'aaaaaaaa',
          sharedWith: [{ name: 'p', source: 'personal', enabled: true }],
        }),
      ],
      destinationsStale: true,
    })[0];
    expect(stale.users.map((user) => user.name)).toEqual(['a']);
    expect(stale.sharingUnavailable).toBe(true);
    const none = groupSuggestions({ ...base, suggestions })[0];
    expect(none.sharingUnavailable).toBe(true);
    const nullFp = groupSuggestions({
      ...base,
      suggestions: [suggestion({ name: 'a' })],
      destinations: [row({ name: 'a', fingerprint: 'aaaaaaaa', sharedWith: [] })],
    })[0];
    expect(nullFp.sharingUnavailable).toBe(true);
  });

  it('matches heartbeats by destination name, deduped and ordered, and null when unknown', () => {
    const suggestions = [
      suggestion({ name: 'a', fingerprint: 'aaaaaaaa' }),
      suggestion({ name: 'b', fingerprint: 'aaaaaaaa' }),
    ];
    const heartbeats = [
      check({ id: 2, appId: 'zeta', name: 'job', destination: 'a' }),
      check({ id: 1, appId: 'alpha', name: 'job', destination: 'b' }),
      check({ id: 3, appId: 'alpha', name: 'unrelated', destination: 'q' }),
    ];
    const [group] = groupSuggestions({ ...base, suggestions, heartbeats });
    expect(group.heartbeats?.map((entry) => `${entry.appId}/${entry.name}`)).toEqual([
      'alpha/job',
      'zeta/job',
    ]);
    const [unknown] = groupSuggestions({ ...base, suggestions, heartbeats: null });
    expect(unknown.heartbeats).toBeNull();
  });

  it('projects a labelled heartbeat as app and name only (the label is not a suggestion context)', () => {
    const labelled = {
      ...check({ id: 1, appId: 'alpha', name: 'job', destination: 'a' }),
      label: 'Nightly backup',
    } as HeartbeatCheck;
    const [group] = groupSuggestions({
      ...base,
      suggestions: [suggestion({ name: 'a', fingerprint: 'aaaaaaaa' })],
      heartbeats: [labelled],
    });
    expect(JSON.stringify(group.heartbeats?.map((entry) => `${entry.appId}/${entry.name}`))).toBe(
      '["alpha/job"]',
    );
    expect(JSON.stringify(group.heartbeats).includes('Nightly backup')).toBe(false);
  });

  it('matches routes by destination name, deduped within a card and ordered', () => {
    const suggestions = [
      suggestion({ name: 'a', fingerprint: 'aaaaaaaa' }),
      suggestion({ name: 'b', fingerprint: 'aaaaaaaa' }),
    ];
    const routes = [
      route({ id: 1, appPattern: 'z', channelPattern: 'x', names: ['a', 'b'] }),
      route({ id: 2, appPattern: 'a', channelPattern: 'y', names: ['b'] }),
      route({ id: 3, appPattern: 'a', channelPattern: 'b', names: ['a'] }),
      route({ id: 4, appPattern: 'q', channelPattern: 'q', names: ['unrelated'] }),
    ];
    const [group] = groupSuggestions({ ...base, suggestions, routes });
    expect(group.routes?.map((entry) => `${entry.appPattern}/${entry.channelPattern}`)).toEqual([
      'a/b',
      'a/y',
      'z/x',
    ]);
    const [unknown] = groupSuggestions({ ...base, suggestions, routes: null });
    expect(unknown.routes).toBeNull();
  });
});
