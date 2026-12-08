import { describe, expect, it } from 'vitest';

import type { IdentityBinding } from './api/deliveryClient';
import type { AppSummary } from './api/personClient';
import { buildKnownApps } from './knownApps';
import type { KnownAppsSourceStatus } from './knownApps';

function app({ appId, displayName }: { appId: string; displayName: string }): AppSummary {
  return { appId, displayName, description: null, createdAt: '2026-10-19T09:12:00Z' };
}

function binding(appId: string): IdentityBinding {
  return { appId } as IdentityBinding;
}

function build({
  apps = [],
  appsStatus = 'ok',
  bindings = [],
  bindingsStatus = 'ok',
}: {
  apps?: AppSummary[];
  appsStatus?: KnownAppsSourceStatus;
  bindings?: IdentityBinding[];
  bindingsStatus?: KnownAppsSourceStatus;
}) {
  return buildKnownApps({ apps, appsStatus, bindings, bindingsStatus });
}

describe('buildKnownApps', () => {
  it('de-duplicates the union and sorts by display name or app id, case-insensitively', () => {
    const known = build({
      apps: [
        app({ appId: 'urls4irl', displayName: 'URLs4IRL' }),
        app({ appId: 'chores4irl', displayName: 'chores' }),
      ],
      bindings: [binding('urls4irl'), binding('alpha'), binding('Zeta')],
    });

    expect(known.status).toBe('ready');
    expect(known.options.map((option) => option.appId)).toEqual([
      'alpha',
      'chores4irl',
      'urls4irl',
      'Zeta',
    ]);
    expect(known.options.find((option) => option.appId === 'urls4irl')?.displayName).toBe(
      'URLs4IRL',
    );
    expect(known.options.find((option) => option.appId === 'alpha')?.displayName).toBeNull();
  });

  it('is loading while no used source has settled', () => {
    expect(build({ appsStatus: 'loading', bindingsStatus: 'loading' }).status).toBe('loading');
    expect(build({ appsStatus: 'loading', bindingsStatus: 'disabled' }).status).toBe('loading');
    expect(build({ appsStatus: 'error', bindingsStatus: 'loading' }).status).toBe('loading');
  });

  it('keeps the loaded options while the other source is still loading', () => {
    const known = build({
      apps: [app({ appId: 'a', displayName: 'A' })],
      bindingsStatus: 'loading',
    });
    expect(known.status).toBe('ready');
    expect(known.options).toHaveLength(1);
  });

  it('is loading, not none, while one source is empty and the other is still loading', () => {
    expect(build({ appsStatus: 'ok', bindingsStatus: 'loading' }).status).toBe('loading');
    expect(build({ appsStatus: 'loading', bindingsStatus: 'ok' }).status).toBe('loading');
  });

  it('is incomplete with the loaded source options when the other source failed', () => {
    const known = build({
      apps: [app({ appId: 'a', displayName: 'A' })],
      bindingsStatus: 'error',
    });
    expect(known.status).toBe('incomplete');
    expect(known.options.map((option) => option.appId)).toEqual(['a']);
  });

  it('is none when neither source loaded, or nothing is registered', () => {
    expect(build({ appsStatus: 'error', bindingsStatus: 'error' }).status).toBe('none');
    expect(build({ appsStatus: 'disabled', bindingsStatus: 'error' }).status).toBe('none');
    expect(build({ appsStatus: 'disabled', bindingsStatus: 'disabled' }).status).toBe('none');
    expect(build({}).status).toBe('none');
  });

  it('ignores a failed source list', () => {
    const known = build({
      apps: [app({ appId: 'stale', displayName: 'Stale' })],
      appsStatus: 'error',
      bindings: [binding('live')],
    });
    expect(known.options.map((option) => option.appId)).toEqual(['live']);
  });
});
