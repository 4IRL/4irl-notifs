interface TabVisibilityFlags {
  destinationsEnabled?: boolean;
  /** VITE_APPS_ENABLED: the Apps section (Add app, Apps table, Unregistered apps). */
  appsSectionEnabled?: boolean;
  appIdentitiesEnabled?: boolean;
  /** `destinationsEnabled && heartbeatsEnabled`, computed by the caller. */
  heartbeatsSectionEnabled?: boolean;
  deliveryLogEnabled?: boolean;
  /** VITE_REMINDERS_ENABLED: the Reminders tab (view, pause and send-cap controls). */
  remindersEnabled?: boolean;
}

/**
 * Which tabs show. Fail closed: an unset flag counts as off, so Apps, Routing and Heartbeats show
 * only when their flag is explicitly true. People and Activity always show (the caller only
 * renders tabs at all when some delivery flag is on).
 */
export function tabVisibility({
  destinationsEnabled = false,
  appsSectionEnabled = false,
  appIdentitiesEnabled = false,
  heartbeatsSectionEnabled = false,
  deliveryLogEnabled = false,
  remindersEnabled = false,
}: TabVisibilityFlags): {
  overview: boolean;
  apps: boolean;
  people: boolean;
  routing: boolean;
  heartbeats: boolean;
  reminders: boolean;
  activity: boolean;
} {
  return {
    overview:
      destinationsEnabled ||
      heartbeatsSectionEnabled ||
      appIdentitiesEnabled ||
      appsSectionEnabled ||
      deliveryLogEnabled,
    apps: appsSectionEnabled || appIdentitiesEnabled,
    people: true,
    routing: destinationsEnabled,
    heartbeats: heartbeatsSectionEnabled,
    reminders: remindersEnabled,
    activity: true,
  };
}
