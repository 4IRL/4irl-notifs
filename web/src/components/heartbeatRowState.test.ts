import { afterEach, describe, expect, it, vi } from 'vitest';

import type { HeartbeatCheck, HeartbeatProbe, HeartbeatProbeResult } from '../api/deliveryClient';
import {
  TICK_MS,
  isOutsideOnlyProbe,
  isSectionHidden,
  liveStateOf,
  needsReload,
  nullWindowExpired,
  probeAccessHintOf,
  probePausedWasOf,
  rowStateOf,
  turnedLateLocally,
} from './heartbeatRowState';

const NOW = Date.parse('2026-10-26T12:00:00Z');
const INTERVAL = 300;
const MS = 1000;

function pushCheck(overrides: Partial<HeartbeatCheck> = {}): HeartbeatCheck {
  return {
    id: 1,
    appId: 'app',
    name: 'job',
    label: null,
    periodSeconds: 600,
    graceSeconds: 60,
    paused: false,
    state: 'up',
    lastPingAt: null,
    lastPingKind: null,
    downSince: null,
    deadlineAt: new Date(NOW + 600 * MS).toISOString(),
    destinations: [],
    downReason: null,
    probe: null,
    accessHostAllowlisted: false,
    createdAt: '2026-10-01T00:00:00Z',
    updatedAt: '2026-10-01T00:00:00Z',
    ownerKind: 'app',
    ownerAppId: 'app',
    ...overrides,
  };
}

function probeCheck({
  check = {},
  probe = {},
}: {
  check?: Partial<HeartbeatCheck>;
  probe?: Partial<HeartbeatProbe>;
} = {}): HeartbeatCheck {
  const result: HeartbeatProbeResult = {
    at: new Date(NOW - 10 * MS).toISOString(),
    status: 200,
    reason: null,
  };
  return pushCheck({
    // Derived backstop values: long in the past, as a probe's can be.
    deadlineAt: new Date(NOW - 3600 * MS).toISOString(),
    graceSeconds: 30,
    probe: {
      url: 'https://example.com/',
      expectedStatuses: [200],
      bodyMatch: null,
      timeoutSeconds: 5,
      intervalSeconds: INTERVAL,
      consecutiveFailures: 0,
      failureThreshold: 3,
      hasAccessToken: false,
      external: false,
      lastResult: result,
      ...probe,
    },
    ...check,
  });
}

describe('isSectionHidden', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.replaceChildren();
  });

  function mountSection({ panelHidden }: { panelHidden: boolean }): HTMLElement {
    const panel = document.createElement('div');
    panel.hidden = panelHidden;
    const section = document.createElement('section');
    panel.append(section);
    document.body.append(panel);
    return section;
  }

  it('is hidden when the section is unmounted', () => {
    expect(isSectionHidden(null)).toBe(true);
  });

  it('is hidden while the browser tab is hidden', () => {
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    expect(isSectionHidden(mountSection({ panelHidden: false }))).toBe(true);
  });

  it('is hidden inside a [hidden] ancestor', () => {
    expect(isSectionHidden(mountSection({ panelHidden: true }))).toBe(true);
  });

  it('is visible when mounted in a visible panel of a visible tab', () => {
    expect(isSectionHidden(mountSection({ panelHidden: false }))).toBe(false);
  });
});

describe('liveStateOf for a probe', () => {
  it.each([
    ['new', 'waiting'],
    ['up', 'up'],
    ['down', 'down'],
    ['late', 'down'],
    ['weird', 'down'],
  ] as const)('maps state %s to %s', (state, expected) => {
    const check = probeCheck({ check: { state: state as HeartbeatCheck['state'] } });
    expect(liveStateOf({ check, now: NOW })).toBe(expected);
  });

  it('reads up for an up probe whose deadline and late boundary are long past', () => {
    expect(liveStateOf({ check: probeCheck(), now: NOW })).toBe('up');
  });

  it('is paused when paused regardless of state', () => {
    const check = probeCheck({ check: { paused: true, state: 'down' } });
    expect(rowStateOf({ check, now: NOW })).toBe('paused');
  });
});

describe('liveStateOf for a push check (unchanged)', () => {
  it('reads late once past the grace boundary', () => {
    const check = pushCheck({ deadlineAt: new Date(NOW - 1 * MS).toISOString() });
    expect(liveStateOf({ check, now: NOW })).toBe('late');
  });

  it('reads up before the boundary', () => {
    expect(liveStateOf({ check: pushCheck(), now: NOW })).toBe('up');
  });

  it('fails closed on an unknown state', () => {
    const check = pushCheck({ state: 'weird' as HeartbeatCheck['state'] });
    expect(liveStateOf({ check, now: NOW })).toBe('down');
  });
});

describe('turnedLateLocally', () => {
  it.each(['new', 'up', 'down', 'late', 'weird'])('is false for a probe in state %s', (state) => {
    const check = probeCheck({ check: { state: state as HeartbeatCheck['state'] } });
    expect(turnedLateLocally({ check, now: NOW })).toBe(false);
  });

  it('is true for a push check that crossed its late boundary', () => {
    const check = pushCheck({ deadlineAt: new Date(NOW - 1 * MS).toISOString() });
    expect(turnedLateLocally({ check, now: NOW })).toBe(true);
  });
});

describe('nullWindowExpired', () => {
  const window = INTERVAL * MS + TICK_MS;

  it.each([
    ['inside the window', NOW + window - 1, false],
    ['exactly at the boundary', NOW + window, false],
    ['one ms past the boundary', NOW + window + 1, true],
  ] as const)('%s', (_label, now, expected) => {
    expect(nullWindowExpired({ nullSeenAt: NOW, intervalSeconds: INTERVAL, now })).toBe(expected);
  });
});

describe('needsReload for a probe', () => {
  const window = INTERVAL * MS + TICK_MS;

  it('never reloads a paused probe', () => {
    const check = probeCheck({ check: { paused: true, state: 'down' } });
    expect(needsReload({ check, now: NOW })).toBe(false);
  });

  it('reloads a down probe', () => {
    expect(needsReload({ check: probeCheck({ check: { state: 'down' } }), now: NOW })).toBe(true);
  });

  it('does not reload a fresh up probe even with a passed deadlineAt', () => {
    expect(needsReload({ check: probeCheck(), now: NOW })).toBe(false);
  });

  it('reloads a stale up probe', () => {
    const at = new Date(NOW - (INTERVAL * MS + 1)).toISOString();
    const check = probeCheck({ probe: { lastResult: { at, status: 200, reason: null } } });
    expect(needsReload({ check, now: NOW })).toBe(true);
  });

  it('reloads on an unparsable result time', () => {
    const check = probeCheck({
      probe: { lastResult: { at: 'garbage', status: 200, reason: null } },
    });
    expect(needsReload({ check, now: NOW })).toBe(true);
  });

  it('does not reload a null last result when no window was recorded', () => {
    const check = probeCheck({ probe: { lastResult: null } });
    expect(needsReload({ check, now: NOW })).toBe(false);
  });

  it.each([
    ['inside the window', window - 1, false],
    ['exactly at the boundary', window, false],
    ['past the window', window + 1, true],
  ] as const)('null last result %s', (_label, elapsed, expected) => {
    const check = probeCheck({ probe: { lastResult: null } });
    expect(needsReload({ check, now: NOW + elapsed, nullSeenAt: NOW })).toBe(expected);
  });
});

describe('needsReload for a push check (unchanged)', () => {
  it('reloads once past the deadline', () => {
    const check = pushCheck({ deadlineAt: new Date(NOW - 1 * MS).toISOString() });
    expect(needsReload({ check, now: NOW })).toBe(true);
  });

  it('does not reload a healthy check', () => {
    expect(needsReload({ check: pushCheck(), now: NOW })).toBe(false);
  });

  it('ignores nullSeenAt', () => {
    expect(needsReload({ check: pushCheck(), now: NOW, nullSeenAt: 0 })).toBe(false);
  });
});

describe('probeAccessHintOf', () => {
  function withResult({
    result,
    hasAccessToken,
    paused = false,
  }: {
    result: HeartbeatProbeResult | null;
    hasAccessToken: boolean;
    paused?: boolean;
  }): HeartbeatCheck {
    return probeCheck({
      check: { paused },
      probe: { lastResult: result, hasAccessToken },
    });
  }
  const at = new Date(NOW).toISOString();

  it('says the token was rejected for a 403 with credentials set', () => {
    const result = { at, status: 403, reason: 'http_status' };
    expect(probeAccessHintOf(withResult({ result, hasAccessToken: true }))).toBe('tokenRejected');
  });

  it('says the token is missing for a 403 without credentials', () => {
    const result = { at, status: 403, reason: 'http_status' };
    expect(probeAccessHintOf(withResult({ result, hasAccessToken: false }))).toBe('tokenMissing');
  });

  it.each([
    ['401', { status: 401, reason: 'http_status' }],
    ['500', { status: 500, reason: 'http_status' }],
    ['503', { status: 503, reason: 'http_status' }],
    ['non-http_status reason', { status: 403, reason: 'config' }],
    ['a successful 403-less result', { status: 200, reason: null }],
    ['a 403 with a null reason', { status: 403, reason: null }],
    ['a null status', { status: null, reason: 'http_status' }],
  ])('gives no hint for %s', (_name, partial) => {
    const result = { at, ...partial };
    expect(probeAccessHintOf(withResult({ result, hasAccessToken: true }))).toBeNull();
    expect(probeAccessHintOf(withResult({ result, hasAccessToken: false }))).toBeNull();
  });

  it('gives no hint without a last result', () => {
    expect(probeAccessHintOf(withResult({ result: null, hasAccessToken: true }))).toBeNull();
  });

  it('gives no hint for a paused row', () => {
    const result = { at, status: 403, reason: 'http_status' };
    expect(
      probeAccessHintOf(withResult({ result, hasAccessToken: true, paused: true })),
    ).toBeNull();
  });

  it('gives no hint for a push check', () => {
    expect(probeAccessHintOf(pushCheck())).toBeNull();
  });

  describe('for an outside-probed check', () => {
    const forbidden = { at, status: 403, reason: 'http_status' };
    function externalWith({
      result,
      paused = false,
    }: {
      result: HeartbeatProbeResult;
      paused?: boolean;
    }): HeartbeatCheck {
      return probeCheck({
        check: { paused },
        probe: { lastResult: result, hasAccessToken: false, external: true },
      });
    }

    it('says externalBlocked for a 403, never the credentials advice', () => {
      expect(probeAccessHintOf(externalWith({ result: forbidden }))).toBe('externalBlocked');
    });

    it('keeps tokenMissing / tokenRejected for the same check with external off', () => {
      expect(probeAccessHintOf(withResult({ result: forbidden, hasAccessToken: false }))).toBe(
        'tokenMissing',
      );
      expect(probeAccessHintOf(withResult({ result: forbidden, hasAccessToken: true }))).toBe(
        'tokenRejected',
      );
    });

    it('gives no hint when paused or when the result is not a 403', () => {
      expect(probeAccessHintOf(externalWith({ result: forbidden, paused: true }))).toBeNull();
      const ok = { at, status: 200, reason: null };
      expect(probeAccessHintOf(externalWith({ result: ok }))).toBeNull();
    });
  });
});

describe('Access host hint matrix', () => {
  const at = new Date(NOW - 10 * MS).toISOString();
  const forbidden: HeartbeatProbeResult = { at, status: 403, reason: 'http_status' };
  const notForbidden: HeartbeatProbeResult = { at, status: 500, reason: 'http_status' };

  function matrixCheck({
    allowlisted,
    external,
    hasAccessToken,
    result,
    paused = false,
    url = 'https://host.example/x',
  }: {
    allowlisted: boolean;
    external: boolean;
    hasAccessToken: boolean;
    result: HeartbeatProbeResult | null;
    paused?: boolean;
    url?: string;
  }): HeartbeatCheck {
    return probeCheck({
      check: { paused, accessHostAllowlisted: allowlisted },
      probe: { external, hasAccessToken, lastResult: result, url },
    });
  }

  it.each([
    // [allowlisted, external, token, expected hint on a 403]
    [false, false, false, 'tokenMissing'],
    [false, false, true, 'tokenRejected'],
    [false, true, false, 'externalBlocked'],
    [false, true, true, 'tokenRejected'],
    [true, false, false, 'allowlistedOptIn'],
    [true, false, true, 'tokenRejected'],
    [true, true, false, null],
    [true, true, true, 'tokenRejected'],
  ] as const)(
    'allowlisted=%s external=%s token=%s gives %s on a 403',
    (allowlisted, external, hasAccessToken, expected) => {
      const check = matrixCheck({ allowlisted, external, hasAccessToken, result: forbidden });
      expect(probeAccessHintOf(check)).toBe(expected);
    },
  );

  it.each([
    ['a non-403', notForbidden, false],
    ['a null lastResult', null, false],
    ['a paused check', forbidden, true],
  ] as const)('gives no hint for %s', (_name, result, paused) => {
    const check = matrixCheck({
      allowlisted: true,
      external: false,
      hasAccessToken: false,
      result,
      paused,
    });
    expect(probeAccessHintOf(check)).toBeNull();
  });

  it('never marks an own-token or non-external check outside-only', () => {
    expect(
      isOutsideOnlyProbe(
        matrixCheck({ allowlisted: true, external: true, hasAccessToken: true, result: null }),
      ),
    ).toBe(false);
    expect(
      isOutsideOnlyProbe(
        matrixCheck({ allowlisted: true, external: false, hasAccessToken: false, result: null }),
      ),
    ).toBe(false);
    expect(isOutsideOnlyProbe(pushCheck({ accessHostAllowlisted: true }))).toBe(false);
  });

  it('returns null from the hint for a stale 403 on an outside-only row', () => {
    const check = matrixCheck({
      allowlisted: true,
      external: true,
      hasAccessToken: false,
      result: forbidden,
    });
    expect(isOutsideOnlyProbe(check)).toBe(true);
    expect(probeAccessHintOf(check)).toBeNull();
  });

  it('is outside-only for a paused check too, and never reloads', () => {
    const check = matrixCheck({
      allowlisted: true,
      external: true,
      hasAccessToken: false,
      result: null,
      paused: true,
    });
    expect(isOutsideOnlyProbe(check)).toBe(true);
    expect(needsReload({ check, now: NOW })).toBe(false);
  });

  // The non-443 'externalNotHttps' cases are fixture-only defence in depth: production reaches
  // 'externalNotHttps' only for http:// (the server never allowlists a non-default port, DD-23).
  it.each([
    ['https://host.example/x', true],
    ['https://host.example:443/x', true],
    ['http://host.example/x', false],
    ['https://host.example:8443/x', false],
    ['not a url', false],
  ] as const)('URL %s: outside-only=%s', (url, outsideOnly) => {
    const check = matrixCheck({
      allowlisted: true,
      external: true,
      hasAccessToken: false,
      result: forbidden,
      url,
    });
    expect(isOutsideOnlyProbe(check)).toBe(outsideOnly);
    expect(probeAccessHintOf(check)).toBe(outsideOnly ? null : 'externalNotHttps');
    if (!outsideOnly) {
      const unlisted = matrixCheck({
        allowlisted: false,
        external: true,
        hasAccessToken: false,
        result: forbidden,
        url,
      });
      expect(probeAccessHintOf(unlisted)).toBe('externalBlocked');
    }
  });
});

describe('needsReload for an outside-only probe', () => {
  function row({
    allowlisted,
    check = {},
    probe = {},
  }: {
    allowlisted: boolean;
    check?: Partial<HeartbeatCheck>;
    probe?: Partial<HeartbeatProbe>;
  }): HeartbeatCheck {
    return probeCheck({
      check: { accessHostAllowlisted: allowlisted, ...check },
      probe: { external: true, hasAccessToken: false, ...probe },
    });
  }

  const staleAt = new Date(NOW - 3600 * MS).toISOString();
  const cases: Array<
    [string, Partial<HeartbeatCheck>, Partial<HeartbeatProbe>, number | undefined]
  > = [
    ['Down', { state: 'down' }, {}, undefined],
    [
      'a stale lastResult',
      {},
      { lastResult: { at: staleAt, status: 200, reason: null } },
      undefined,
    ],
    ['a null lastResult past its window', {}, { lastResult: null }, NOW - 3600 * MS],
    [
      'an unparseable lastResult.at',
      {},
      { lastResult: { at: 'garbage', status: 200, reason: null } },
      undefined,
    ],
  ];

  it.each(cases)('is false for %s but true when not allowlisted', (_name, check, probe, seen) => {
    expect(
      needsReload({ check: row({ allowlisted: true, check, probe }), now: NOW, nullSeenAt: seen }),
    ).toBe(false);
    expect(
      needsReload({ check: row({ allowlisted: false, check, probe }), now: NOW, nullSeenAt: seen }),
    ).toBe(true);
  });
});

describe('probePausedWasOf', () => {
  it.each([
    ['up', 'up'],
    ['down', 'down'],
    ['new', null],
    ['weird', null],
  ] as const)('state %s gives %s', (state, expected) => {
    const check = probeCheck({ check: { state: state as HeartbeatCheck['state'] } });
    expect(probePausedWasOf(check)).toBe(expected);
  });
});
