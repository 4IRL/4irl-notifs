import { describe, expect, it } from 'vitest';
import { sanitiseLine } from '../src/format';
import {
  PENDING_HEALTH_ALERTS_PER_RUN,
  PENDING_HEALTH_ALERT_AGE_SECONDS,
  PENDING_HEALTH_NAME_MAX,
  decidePendingHealth,
} from '../src/pending-health';
import type { PendingHealthDestination, PendingHealthSnapshot, PendingHealthState } from '../src/types';

const NOW_MS = Date.UTC(2026, 9, 19, 12, 0, 0);
const NOW_ISO = new Date(NOW_MS).toISOString();
const OPENED_ISO = new Date(NOW_MS - 2 * 3_600_000).toISOString();

function destination(overrides: Partial<PendingHealthDestination> = {}): PendingHealthDestination {
  return {
    id: 42,
    name: 'minecrafting_backups_ops',
    appId: 'minecrafting-backups',
    enabled: true,
    waitingCount: 3,
    oldestAgeSeconds: 5400,
    ...overrides,
  };
}

function snapshot(
  destinations: PendingHealthDestination[],
  overrides: Partial<PendingHealthSnapshot> = {},
): PendingHealthSnapshot {
  return { stale: false, destinations, more: 0, ...overrides };
}

function decide({
  previous,
  snap,
}: {
  previous?: PendingHealthState;
  snap: PendingHealthSnapshot | undefined;
}) {
  return decidePendingHealth({ previous, snapshot: snap, nowIso: NOW_ISO, nowMs: NOW_MS });
}

const OPEN_42: PendingHealthState = { '42': { alert_since: OPENED_ISO, name: 'minecrafting_backups_ops' } };

describe('decidePendingHealth', () => {
  it('returns the previous state and no lines for an undefined snapshot', () => {
    expect(decide({ previous: OPEN_42, snap: undefined })).toEqual({ next: OPEN_42, lines: [], opened: [] });
    expect(decide({ snap: undefined })).toEqual({ next: undefined, lines: [], opened: [] });
  });

  it.each([
    [3599, false],
    [3600, false],
    [3601, true],
  ])('age %i seconds alerts: %s', (age, alerts) => {
    expect(PENDING_HEALTH_ALERT_AGE_SECONDS).toBe(3600);
    const result = decide({ snap: snapshot([destination({ oldestAgeSeconds: age })]) });
    expect(result.lines.length).toBe(alerts ? 1 : 0);
    expect(result.next === undefined).toBe(!alerts);
  });

  it('is driven by age, not count', () => {
    const result = decide({ snap: snapshot([destination({ waitingCount: 5000, oldestAgeSeconds: 600 })]) });
    expect(result).toEqual({ next: undefined, lines: [], opened: [] });
  });

  it('opens an alert line naming destination, app, count and age, and records the entry', () => {
    const result = decide({ snap: snapshot([destination()]) });
    expect(result.lines).toEqual([
      '🟠 **PENDING HEALTH** `minecrafting_backups_ops` from `minecrafting-backups`: 3 messages waiting for a webhook URL, oldest 1 h 30 min',
    ]);
    expect(result.next).toEqual({ '42': { alert_since: NOW_ISO, name: 'minecrafting_backups_ops' } });
  });

  it('marks a disabled destination and names an operator-owned one', () => {
    const result = decide({
      snap: snapshot([destination({ enabled: false, appId: null, waitingCount: 1 })]),
    });
    expect(result.lines[0]).toContain('(disabled) from operator: 1 message waiting');
  });

  it('stays quiet and keeps the entry while the destination stays listed, even under the threshold', () => {
    for (const age of [7200, 100]) {
      const result = decide({ previous: OPEN_42, snap: snapshot([destination({ oldestAgeSeconds: age })]) });
      expect(result.lines).toEqual([]);
      expect(JSON.stringify(result.next)).toBe(JSON.stringify(OPEN_42));
    }
  });

  it('posts a neutral recovery line once a fresh untruncated snapshot omits the destination', () => {
    const result = decide({ previous: OPEN_42, snap: snapshot([]) });
    expect(result.next).toBeUndefined();
    expect(result.lines).toEqual([
      '🟢 **PENDING HEALTH CLEARED** `minecrafting_backups_ops` no longer has messages waiting (filled, expired or removed) (open 2 h)',
    ]);
  });

  it.each([
    ['stale', { stale: true }],
    ['truncated', { more: 2 }],
  ])('keeps an unlisted open entry on a %s snapshot', (_label, overrides) => {
    const result = decide({ previous: OPEN_42, snap: snapshot([], overrides) });
    expect(result).toEqual({ next: OPEN_42, lines: [], opened: [] });
  });

  it.each([
    ['stale', { stale: true }],
    ['truncated', { more: 2 }],
  ])('alerts a new over-threshold destination without clearing an omitted open one on a %s snapshot', (_label, overrides) => {
    const result = decide({
      previous: OPEN_42,
      snap: snapshot([destination({ id: 57, name: 'other_ops', oldestAgeSeconds: 3601 })], overrides),
    });
    expect(result.lines.length).toBe(1);
    expect(result.lines[0]).toContain('PENDING HEALTH');
    expect(result.lines[0]).toContain('`other_ops`');
    expect(result.lines.join('\n')).not.toContain('CLEARED');
    expect(Object.keys(result.next ?? {})).toEqual(['42', '57']);
    expect(result.opened.map((entry) => entry.id)).toEqual([57]);
  });

  it('lets a stale snapshot open an alert', () => {
    const result = decide({ snap: snapshot([destination()], { stale: true }) });
    expect(result.lines.length).toBe(1);
    expect(result.next).toBeDefined();
  });

  it('alerts and recovers two destinations independently', () => {
    const previous: PendingHealthState = {
      ...OPEN_42,
      '57': { alert_since: OPENED_ISO, name: 'other_ops' },
    };
    const result = decide({
      previous,
      snap: snapshot([destination({ id: 57, name: 'other_ops' }), destination({ id: 90, name: 'third' })]),
    });
    expect(result.lines.length).toBe(2);
    expect(result.lines[0]).toContain('CLEARED');
    expect(result.lines[0]).toContain('minecrafting_backups_ops');
    expect(result.lines[1]).toContain('`third`');
    expect(Object.keys(result.next ?? {})).toEqual(['57', '90']);
  });

  it('caps new alerts at 5 per run with an "and N more" line and opens only the named ones', () => {
    const many = Array.from({ length: 7 }, (_unused, index) => destination({ id: index + 1, name: `dest${index + 1}` }));
    const first = decide({ snap: snapshot(many) });
    expect(PENDING_HEALTH_ALERTS_PER_RUN).toBe(5);
    expect(first.lines.length).toBe(6);
    expect(first.lines[5]).toBe('…and 2 more pending health destinations');
    expect(Object.keys(first.next ?? {})).toEqual(['1', '2', '3', '4', '5']);
    const second = decide({ previous: first.next, snap: snapshot(many) });
    expect(second.lines.length).toBe(2);
    expect(second.lines[0]).toContain('`dest6`');
    expect(second.lines[1]).toContain('`dest7`');
    expect(Object.keys(second.next ?? {}).length).toBe(7);
  });

  it('caps cleared lines at 5 plus an "and N more cleared" line and removes every cleared entry', () => {
    const previous: PendingHealthState = {};
    for (let id = 1; id <= 40; id += 1) {
      previous[String(id)] = { alert_since: OPENED_ISO, name: 'n'.repeat(80) };
    }
    const result = decide({ previous, snap: snapshot([]) });
    expect(result.next).toBeUndefined();
    expect(result.lines.length).toBe(6);
    expect(result.lines[5]).toBe('…and 35 more pending health destinations cleared');
    expect(result.lines.join('\n').length).toBeLessThan(2000);
  });

  it('sanitises and truncates names and app ids in alert and recovery lines', () => {
    const evil = `a\`b\nc d${'x'.repeat(100)}`;
    const alert = decide({ snap: snapshot([destination({ name: evil, appId: evil })]) });
    expect(alert.lines.length).toBe(1);
    expect(alert.lines[0]).not.toContain('\n');
    expect(alert.lines[0]).not.toContain(' ');
    expect(alert.lines[0]).toContain('…');
    expect(alert.lines[0]?.length).toBeLessThan(260);
    const cleared = decide({ previous: { '42': { alert_since: OPENED_ISO, name: evil } }, snap: snapshot([]) });
    expect(cleared.lines[0]).not.toContain('\n');
    expect(cleared.lines[0]).toContain('…');
  });

  it('gives an all-control name the fallback label', () => {
    const result = decide({ snap: snapshot([destination({ name: '\u0001\u0002', appId: '`' })]) });
    expect(result.lines[0]).toContain('`(unnamed)`');
    expect(result.lines[0]).toContain('from `(unnamed)`');
  });
});

describe('sanitiseLine', () => {
  it('truncates to maxLength characters including the ellipsis', () => {
    const cut = sanitiseLine({ text: 'y'.repeat(PENDING_HEALTH_NAME_MAX + 10), maxLength: PENDING_HEALTH_NAME_MAX, fallback: 'f' });
    expect(Array.from(cut).length).toBe(PENDING_HEALTH_NAME_MAX);
    expect(cut.endsWith('…')).toBe(true);
  });
});
