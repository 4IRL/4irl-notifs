import { describe, expect, it } from 'vitest';

import { tabVisibility } from './tabVisibility';

const ALL_OFF = {
  destinationsEnabled: false,
  appIdentitiesEnabled: false,
  personalDestinationsEnabled: false,
  pendingSendsEnabled: false,
  deliveryLogEnabled: false,
  heartbeatsSectionEnabled: false,
};

describe('tabVisibility', () => {
  it.each([
    'destinationsEnabled',
    'appIdentitiesEnabled',
    'personalDestinationsEnabled',
    'pendingSendsEnabled',
    'deliveryLogEnabled',
  ] as const)('shows Delivery when only %s is on', (flag) => {
    expect(tabVisibility({ ...ALL_OFF, [flag]: true })).toEqual({
      delivery: true,
      heartbeats: false,
    });
  });

  it('hides Delivery when no delivery flag is on, even with Heartbeats on', () => {
    expect(tabVisibility({ ...ALL_OFF, heartbeatsSectionEnabled: true })).toEqual({
      delivery: false,
      heartbeats: true,
    });
  });

  it('shows Heartbeats from heartbeatsSectionEnabled alone', () => {
    expect(tabVisibility({ ...ALL_OFF, destinationsEnabled: true })).toEqual({
      delivery: true,
      heartbeats: false,
    });
    expect(
      tabVisibility({ ...ALL_OFF, destinationsEnabled: true, heartbeatsSectionEnabled: true }),
    ).toEqual({ delivery: true, heartbeats: true });
  });

  it('counts an unset flag as off', () => {
    expect(tabVisibility({})).toEqual({ delivery: false, heartbeats: false });
  });
});
