import { describe, expect, it } from 'vitest';

import type { DestinationSummary } from '../api/deliveryClient';
import { targetLabelOf, targetLabelOfUrl } from './destinationTarget';

function build(overrides: Partial<DestinationSummary>): DestinationSummary {
  return {
    name: 'dest',
    type: 'webhook',
    enabled: true,
    disabledReason: null,
    config: {},
    secrets: {},
    ownerKind: 'operator',
    ownerAppId: null,
    createdAt: '2026-10-01T00:00:00Z',
    updatedAt: '2026-10-01T00:00:00Z',
    id: 1,
    state: 'active',
    pending: false,
    kind: 'business',
    filledBy: 'operator',
    disabledBy: null,
    lastChangedBy: 'operator',
    lastChangedAt: '2026-10-01T00:00:00Z',
    waitingCount: 0,
    oldestWaitingAt: null,
    fingerprint: null,
    sharedWith: null,
    sharedApps: [],
    manifestForm: null,
    ...overrides,
  };
}

describe('targetLabelOf', () => {
  it('names a discord destination by type only', () => {
    expect(
      targetLabelOf(
        build({ type: 'discord', secrets: { webhook_url: 'https://discord.com/****' } }),
      ),
    ).toBe('Discord');
  });

  it('adds the host for a webhook', () => {
    expect(targetLabelOf(build({ secrets: { url: 'https://hooks.slack.com/****' } }))).toBe(
      'Webhook · hooks.slack.com',
    );
  });

  it('never echoes an unexpected masked value', () => {
    expect(targetLabelOf(build({ secrets: { url: '****' } }))).toBe('Webhook');
    expect(targetLabelOf(build({ secrets: { url: 'https://a.b/secret' } }))).toBe('Webhook');
  });

  it('drops userinfo hosts and keeps a port', () => {
    expect(targetLabelOf(build({ secrets: { url: 'https://user@host.example/****' } }))).toBe(
      'Webhook',
    );
    expect(targetLabelOf(build({ secrets: { url: 'https://hooks.example.com:8443/****' } }))).toBe(
      'Webhook · hooks.example.com:8443',
    );
  });

  it('labels a suggestion by type and host without echoing unexpected strings', () => {
    expect(targetLabelOfUrl({ type: 'discord', maskedUrl: 'https://discord.com/****' })).toBe(
      'Discord',
    );
    expect(targetLabelOfUrl({ type: 'webhook', maskedUrl: 'https://hooks.slack.com/****' })).toBe(
      'Webhook · hooks.slack.com',
    );
    expect(targetLabelOfUrl({ type: 'webhook', maskedUrl: '****' })).toBe('Webhook');
    expect(targetLabelOfUrl({ type: 'webhook', maskedUrl: 'https://a.b/secret' })).toBe('Webhook');
  });

  it('adds the topic for ntfy', () => {
    expect(targetLabelOf(build({ type: 'ntfy', config: { topic: 'family' } }))).toBe(
      'ntfy · topic: family',
    );
  });
});
