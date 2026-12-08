import type { AppSummary } from './api/personClient';
import type { IdentityBinding } from './api/deliveryClient';

/** Where one known-apps source stands: not settled yet, loaded, failed, or not in use. */
export type KnownAppsSourceStatus = 'loading' | 'ok' | 'error' | 'disabled';

/**
 * `loading`: no source has settled yet. `ready`: every source that is in use loaded.
 * `incomplete`: one source loaded and the other failed. `none`: nothing to choose from.
 */
export type KnownAppsStatus = 'loading' | 'ready' | 'incomplete' | 'none';

export interface KnownApp {
  appId: string;
  /** The registry display name, or null when the app is only an approved binding. */
  displayName: string | null;
}

export interface KnownApps {
  options: KnownApp[];
  status: KnownAppsStatus;
}

/** What the heartbeat form sees when its owner passes nothing: no apps to choose. */
export const NO_KNOWN_APPS: KnownApps = { options: [], status: 'none' };

/** The text an option is sorted and shown by: the display name, else the app id. */
export function knownAppLabel(app: KnownApp): string {
  return app.displayName !== null && app.displayName !== '' ? app.displayName : app.appId;
}

/** The dropdown text: "Name (app_id)" for a named app, else the bare app id. */
export function knownAppOptionText(app: KnownApp): string {
  return app.displayName !== null && app.displayName !== ''
    ? `${knownAppLabel(app)} (${app.appId})`
    : app.appId;
}

/**
 * The de-duplicated union of registry apps (person-service) and approved bindings
 * (delivery-api), sorted by display name (or app id) case-insensitively. A source
 * only contributes while it is `ok`.
 */
export function buildKnownApps({
  apps,
  appsStatus,
  bindings,
  bindingsStatus,
}: {
  apps: readonly AppSummary[];
  appsStatus: KnownAppsSourceStatus;
  bindings: readonly IdentityBinding[];
  bindingsStatus: KnownAppsSourceStatus;
}): KnownApps {
  const statuses = [appsStatus, bindingsStatus];
  const used = statuses.filter((status) => status !== 'disabled');
  const okCount = statuses.filter((status) => status === 'ok').length;
  const errorCount = statuses.filter((status) => status === 'error').length;
  const loadingCount = statuses.filter((status) => status === 'loading').length;

  // Only the initial load blocks: while any used source is unsettled and none has loaded.
  if (okCount === 0 && loadingCount > 0) {
    return { options: [], status: 'loading' };
  }
  if (okCount === 0) {
    return { options: [], status: 'none' };
  }

  const byId = new Map<string, KnownApp>();
  if (appsStatus === 'ok') {
    for (const app of apps) {
      byId.set(app.appId, {
        appId: app.appId,
        displayName: app.displayName === '' ? null : app.displayName,
      });
    }
  }
  if (bindingsStatus === 'ok') {
    for (const binding of bindings) {
      if (!byId.has(binding.appId)) {
        byId.set(binding.appId, { appId: binding.appId, displayName: null });
      }
    }
  }
  const options = [...byId.values()].sort((left, right) => {
    const byLabel = knownAppLabel(left)
      .toLowerCase()
      .localeCompare(knownAppLabel(right).toLowerCase());
    return byLabel !== 0 ? byLabel : left.appId.localeCompare(right.appId);
  });

  // A source still loading may add apps, so an empty merge is not yet "no apps".
  if (loadingCount > 0 && options.length === 0) {
    return { options, status: 'loading' };
  }
  if (errorCount > 0 && used.length > okCount) {
    return { options, status: 'incomplete' };
  }
  if (options.length === 0) {
    return { options, status: 'none' };
  }
  return { options, status: 'ready' };
}
