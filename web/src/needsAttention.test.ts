import { describe, expect, it } from 'vitest';

import { DEFAULT_DELIVERIES_LIMIT, createDeliveryApiClient } from './api/deliveryClient';
import type {
  DeliverySummary,
  DestinationSummary,
  HeartbeatCheck,
  IdentityRequest,
  ReadinessResult,
} from './api/deliveryClient';
import {
  attentionTarget,
  attentionTone,
  deadState,
  downCheckCount,
  pendingIdentityCount,
  stalledState,
  summarizeAttention,
  waitingHealthCount,
} from './needsAttention';
import type { AttentionItem, AttentionState } from './needsAttention';

const NOW = Date.parse('2026-10-26T12:00:00Z');
const MS = 1000;

function check(overrides: Partial<HeartbeatCheck> = {}): HeartbeatCheck {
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

function request(overrides: Partial<IdentityRequest> = {}): IdentityRequest {
  return {
    id: 1,
    kind: 'app',
    appId: 'app',
    githubRepository: 'o/r',
    githubRepositoryId: 1,
    workflowPath: '.github/workflows/d.yml',
    gitRef: 'refs/heads/main',
    environment: null,
    githubRunId: '1',
    status: 'pending',
    createdAt: '2026-10-01T00:00:00Z',
    updatedAt: '2026-10-01T00:00:00Z',
    ...overrides,
  };
}

function rows(count: number): DeliverySummary[] {
  return Array.from({ length: count }, (_, index) => ({ id: index }) as DeliverySummary);
}

const ready = (count: number): AttentionState => ({ status: 'ready', count, capped: false });
const item = (key: AttentionItem['key'], state: AttentionState): AttentionItem => ({
  key,
  state,
});

describe('pendingIdentityCount', () => {
  it('counts pending app and registrar requests only', () => {
    const requests = [
      request({ id: 1, kind: 'app' }),
      request({ id: 2, kind: 'registrar', appId: null }),
      request({ id: 3, status: 'rejected' }),
      request({ id: 4, status: 'unknown' }),
      request({ id: 5, kind: 'unknown', appId: null }),
    ];
    expect(pendingIdentityCount(requests)).toBe(2);
  });
});

describe('downCheckCount', () => {
  it('excludes paused, counts unknown server state, ignores late push checks', () => {
    const checks = [
      check({ id: 1, state: 'down' }),
      check({ id: 2, state: 'down', paused: true }),
      check({ id: 3, state: 'weird' as HeartbeatCheck['state'] }),
      check({ id: 4, deadlineAt: new Date(NOW - 1 * MS).toISOString() }),
      check({ id: 5 }),
    ];
    expect(downCheckCount({ checks, now: NOW })).toBe(2);
  });

  it('counts a labelled check like an unlabelled one (the label is display-only)', () => {
    const checks = [
      check({ id: 1, state: 'down', label: 'Nightly backup' }),
      check({ id: 2, state: 'down' }),
    ];
    expect(downCheckCount({ checks, now: NOW })).toBe(2);
  });
});

describe('deadState', () => {
  it('is not capped below the limit', () => {
    expect(deadState(rows(DEFAULT_DELIVERIES_LIMIT - 1))).toEqual({
      status: 'ready',
      count: 49,
      capped: false,
    });
  });

  it('is capped at the limit', () => {
    expect(deadState(rows(DEFAULT_DELIVERIES_LIMIT))).toEqual({
      status: 'ready',
      count: 50,
      capped: true,
    });
  });

  it('is zero and not capped when empty', () => {
    expect(deadState([])).toEqual({ status: 'ready', count: 0, capped: false });
  });
});

describe('stalledState', () => {
  const okResult = (stale: boolean): Extract<ReadinessResult, { schemaVersion: number }> => ({
    kind: 'ok',
    schemaVersion: 5,
    expectedSchemaVersion: 5,
    lastMigrationFailure: null,
    heartbeatChecker: { lastTickAt: null, stale },
  });

  it('reads unavailable and unreachable as unavailable', () => {
    expect(stalledState({ kind: 'unavailable' })).toEqual({ status: 'unavailable' });
    expect(stalledState({ kind: 'unreachable', message: 'x' })).toEqual({
      status: 'unavailable',
    });
  });

  it('counts a stale checker as 1 and a fresh one as 0', () => {
    expect(stalledState(okResult(true))).toEqual({ status: 'ready', count: 1, capped: false });
    expect(stalledState(okResult(false))).toEqual({ status: 'ready', count: 0, capped: false });
  });

  it('reads schema_mismatch like ok', () => {
    expect(stalledState({ ...okResult(true), kind: 'schema_mismatch' })).toEqual({
      status: 'ready',
      count: 1,
      capped: false,
    });
  });

  it('reads a mapper-produced stale result (absent wire field) as stalled', async () => {
    const fetchImpl = (): Promise<Response> =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            status: 'ok',
            schema_version: 5,
            expected_schema_version: 5,
            last_migration_failure: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    const client = createDeliveryApiClient({ baseUrl: 'https://admin.test/delivery', fetchImpl });
    expect(stalledState(await client.getReadiness())).toEqual({
      status: 'ready',
      count: 1,
      capped: false,
    });
  });
});

describe('summarizeAttention', () => {
  it('is checking while any item loads', () => {
    expect(
      summarizeAttention([item('down', ready(3)), item('dead', { status: 'loading' })]),
    ).toEqual({ kind: 'checking' });
  });

  it('counts needing items with none unavailable', () => {
    expect(summarizeAttention([item('down', ready(3)), item('pending', ready(0))])).toEqual({
      kind: 'attention',
      needing: 1,
      unavailable: 0,
    });
  });

  it('counts needing and unavailable items', () => {
    expect(
      summarizeAttention([item('down', ready(3)), item('dead', { status: 'unavailable' })]),
    ).toEqual({ kind: 'attention', needing: 1, unavailable: 1 });
  });

  it('is unavailableOnly when nothing needs attention', () => {
    expect(
      summarizeAttention([item('down', ready(0)), item('dead', { status: 'unavailable' })]),
    ).toEqual({ kind: 'unavailableOnly', unavailable: 1 });
  });

  it('is clear only when every item is ready with zero', () => {
    expect(summarizeAttention([item('down', ready(0)), item('stalled', ready(0))])).toEqual({
      kind: 'clear',
    });
    expect(summarizeAttention([])).toEqual({ kind: 'clear' });
  });

  it('counts a stalled item as one', () => {
    expect(summarizeAttention([item('stalled', ready(1))])).toEqual({
      kind: 'attention',
      needing: 1,
      unavailable: 0,
    });
  });
});

describe('attentionTone and attentionTarget', () => {
  it('maps tones', () => {
    expect(attentionTone(item('down', ready(1)))).toBe('fail');
    expect(attentionTone(item('stalled', ready(1)))).toBe('fail');
    expect(attentionTone(item('dead', ready(1)))).toBe('fail');
    expect(attentionTone(item('pending', ready(1)))).toBe('warn');
    expect(attentionTone(item('unprovisioned', ready(1)))).toBe('warn');
    expect(attentionTone(item('down', { status: 'unavailable' }))).toBe('warn');
    expect(attentionTone(item('down', { status: 'loading' }))).toBe('neutral');
  });

  it('maps link targets', () => {
    expect(attentionTarget('down')).toBe('heartbeats');
    expect(attentionTarget('stalled')).toBe('heartbeats');
    expect(attentionTarget('pending')).toBe('apps');
    expect(attentionTarget('unprovisioned')).toBe('apps');
    expect(attentionTarget('dead')).toBe('activity');
    expect(attentionTarget('waitingUrl')).toBe('routing');
  });

  it('keeps waitingUrl a distinct warn key next to the identity-request pending key', () => {
    expect(attentionTone(item('waitingUrl', ready(1)))).toBe('warn');
    expect(attentionTone(item('waitingUrl', { status: 'unavailable' }))).toBe('warn');
    expect(attentionTone(item('waitingUrl', { status: 'loading' }))).toBe('neutral');
    expect(attentionTarget('waitingUrl')).not.toBe(attentionTarget('pending'));
  });
});

function destination(overrides: Partial<DestinationSummary>): DestinationSummary {
  return { pending: false, kind: 'health', ...overrides } as DestinationSummary;
}

describe('waitingHealthCount', () => {
  it('counts only pending health rows, including a disabled one', () => {
    const destinations = [
      destination({ pending: true, kind: 'health' }),
      destination({ pending: true, kind: 'health', state: 'disabled' }),
      destination({ pending: true, kind: 'business' }),
      destination({ pending: false, kind: 'health' }),
    ];
    expect(waitingHealthCount(destinations)).toBe(2);
  });

  it('is zero for an empty list', () => {
    expect(waitingHealthCount([])).toBe(0);
  });
});
