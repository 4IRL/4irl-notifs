import { describe, expect, it } from 'vitest';

import { tabVisibility } from './tabVisibility';

const ALL_OFF = {
  destinationsEnabled: false,
  appsSectionEnabled: false,
  appIdentitiesEnabled: false,
  personalDestinationsEnabled: false,
  pendingSendsEnabled: false,
  deliveryLogEnabled: false,
  heartbeatsSectionEnabled: false,
};

describe('tabVisibility', () => {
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
        personalDestinationsEnabled: true,
        pendingSendsEnabled: true,
        deliveryLogEnabled: true,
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
        personalDestinationsEnabled: true,
        pendingSendsEnabled: true,
        deliveryLogEnabled: true,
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
      apps: false,
      people: true,
      routing: false,
      heartbeats: false,
      activity: true,
    });
  });
});
