interface TabVisibilityFlags {
  destinationsEnabled?: boolean;
  appIdentitiesEnabled?: boolean;
  personalDestinationsEnabled?: boolean;
  pendingSendsEnabled?: boolean;
  deliveryLogEnabled?: boolean;
  /** `destinationsEnabled && heartbeatsEnabled`, computed by the caller. */
  heartbeatsSectionEnabled?: boolean;
}

/**
 * Which optional tabs show. Fail closed: an unset flag counts as off, so each tab shows only
 * when a flag is explicitly true. Delivery needs a remaining delivery flag of its own (Heartbeats
 * alone never keeps an empty Delivery tab).
 */
export function tabVisibility({
  destinationsEnabled = false,
  appIdentitiesEnabled = false,
  personalDestinationsEnabled = false,
  pendingSendsEnabled = false,
  deliveryLogEnabled = false,
  heartbeatsSectionEnabled = false,
}: TabVisibilityFlags): { delivery: boolean; heartbeats: boolean } {
  return {
    delivery:
      destinationsEnabled ||
      appIdentitiesEnabled ||
      personalDestinationsEnabled ||
      pendingSendsEnabled ||
      deliveryLogEnabled,
    heartbeats: heartbeatsSectionEnabled,
  };
}
