import type { KnownApps } from './knownApps';

/** App ids the heartbeat add-form tests choose from. Tests only. */
export const TEST_KNOWN_APP_IDS = [
  'chores4irl',
  'minecrafting',
  'urls4irl',
  'zqapp',
  'external_app',
] as const;

/** A fully loaded known-apps list over `TEST_KNOWN_APP_IDS` (no display names). Tests only. */
export const TEST_KNOWN_APPS: KnownApps = {
  options: TEST_KNOWN_APP_IDS.map((appId) => ({ appId, displayName: null })),
  status: 'ready',
};
