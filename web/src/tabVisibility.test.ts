import { describe, expect, it } from 'vitest';

import { tabVisibility } from './tabVisibility';

const ALL_OFF = {
  destinationsEnabled: false,
  appsSectionEnabled: false,
  appIdentitiesEnabled: false,
  heartbeatsSectionEnabled: false,
  deliveryLogEnabled: false,
  remindersEnabled: false,
};

describe('tabVisibility', () => {
  it.each([
    'destinationsEnabled',
    'appsSectionEnabled',
    'appIdentitiesEnabled',
    'heartbeatsSectionEnabled',
    'deliveryLogEnabled',
  ] as const)('shows Overview when only %s is on', (flag) => {
    expect(tabVisibility({ ...ALL_OFF, [flag]: true }).overview).toBe(true);
  });

  it('hides Overview when every enabling flag is off', () => {
    expect(tabVisibility(ALL_OFF).overview).toBe(false);
  });

  it.each(['appsSectionEnabled', 'appIdentitiesEnabled'] as const)(
    'shows Apps when only %s is on',
    (flag) => {
      expect(tabVisibility({ ...ALL_OFF, [flag]: true }).apps).toBe(true);
    },
  );

  it('hides Apps when neither the apps section nor App identities is on', () => {
    expect(
      tabVisibility({
        ...ALL_OFF,
        destinationsEnabled: true,
        heartbeatsSectionEnabled: true,
      }).apps,
    ).toBe(false);
  });

  it('shows Routing only from destinationsEnabled', () => {
    expect(tabVisibility({ ...ALL_OFF, destinationsEnabled: true }).routing).toBe(true);
    expect(
      tabVisibility({
        ...ALL_OFF,
        appsSectionEnabled: true,
        appIdentitiesEnabled: true,
        heartbeatsSectionEnabled: true,
      }).routing,
    ).toBe(false);
  });

  it('shows Heartbeats only from heartbeatsSectionEnabled', () => {
    expect(tabVisibility({ ...ALL_OFF, heartbeatsSectionEnabled: true }).heartbeats).toBe(true);
    expect(tabVisibility({ ...ALL_OFF, destinationsEnabled: true }).heartbeats).toBe(false);
  });

  it('always shows People and Activity', () => {
    expect(tabVisibility(ALL_OFF)).toMatchObject({ people: true, activity: true });
    expect(tabVisibility({})).toMatchObject({ people: true, activity: true });
  });

  it('counts an unset flag as off', () => {
    expect(tabVisibility({})).toEqual({
      overview: false,
      apps: false,
      people: true,
      routing: false,
      heartbeats: false,
      reminders: false,
      activity: true,
    });
  });

  it('shows Reminders only from its own flag and never from the Overview flags', () => {
    expect(tabVisibility({ ...ALL_OFF, remindersEnabled: true }).reminders).toBe(true);
    expect(tabVisibility({ ...ALL_OFF, remindersEnabled: true }).overview).toBe(false);
    expect(tabVisibility({ ...ALL_OFF, destinationsEnabled: true }).reminders).toBe(false);
    expect(tabVisibility(ALL_OFF).reminders).toBe(false);
  });
});
