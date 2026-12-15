import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { computePlan, formatPlan, ownedServerState } from './onboard-plan.mjs';

function destinationView(overrides = {}) {
  return {
    id: 1,
    name: 'myapp_ops',
    type: 'discord',
    kind: 'business',
    enabled: true,
    pending: false,
    state: 'ok',
    manifest_declared: true,
    manifest_form: 'env',
    owner_kind: 'app',
    owner_app_id: 'myapp',
    disabled_reason: null,
    config: {},
    secrets: { webhook_url: 'https://discord.com/****' },
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

function routeView(overrides = {}) {
  return {
    id: 1,
    app_pattern: 'myapp',
    channel_pattern: 'ops',
    destinations: ['myapp_ops'],
    enabled: true,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

function checkView(overrides = {}) {
  return {
    id: 1,
    app_id: 'myapp',
    name: 'nightly_backup',
    period_seconds: 86400,
    grace_seconds: 3600,
    paused: false,
    state: 'up',
    last_ping_at: null,
    last_ping_kind: null,
    down_since: null,
    deadline_at: '2026-01-02T01:00:00Z',
    destinations: [{ name: 'myapp_ops', type: 'discord', enabled: true }],
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

function desiredDestination(overrides = {}) {
  return {
    name: 'myapp_ops',
    type: 'discord',
    config: {},
    secrets: { webhook_url: 'https://discord.com/real-webhook' },
    enabled: true,
    ...overrides,
  };
}

function desiredRoute(overrides = {}) {
  return {
    app_pattern: 'myapp',
    channel_pattern: 'ops',
    destinations: ['myapp_ops'],
    enabled: true,
    ...overrides,
  };
}

function desiredCheck(overrides = {}) {
  return {
    app_id: 'myapp',
    name: 'nightly_backup',
    period_seconds: 86400,
    grace_seconds: 3600,
    destinations: ['myapp_ops'],
    ...overrides,
  };
}

function desired(overrides = {}) {
  return {
    destinations: [desiredDestination()],
    shared: [],
    routes: [desiredRoute()],
    checks: [desiredCheck()],
    notices: [],
    ...overrides,
  };
}

const appScope = { kind: 'app', appId: 'myapp', knownAppIds: ['myapp'] };

describe('ownedServerState', () => {
  it('scopes an app to its own routes, checks and <app_id>_-prefixed destinations', () => {
    const server = {
      destinations: [
        destinationView({ name: 'myapp_ops' }),
        destinationView({ name: 'other_ops' }),
      ],
      routes: [routeView({ app_pattern: 'myapp' }), routeView({ app_pattern: 'other', id: 2 })],
      checks: [checkView({ app_id: 'myapp' }), checkView({ app_id: 'other', id: 2 })],
    };
    const owned = ownedServerState(server, appScope);
    assert.deepEqual(
      owned.destinations.map((d) => d.name),
      ['myapp_ops'],
    );
    assert.deepEqual(
      owned.routes.map((r) => r.app_pattern),
      ['myapp'],
    );
    assert.deepEqual(
      owned.checks.map((c) => c.app_id),
      ['myapp'],
    );
  });

  it('scopes the platform to platform_-prefixed destinations and wildcard routes, with no checks', () => {
    const server = {
      destinations: [
        destinationView({ name: 'platform_alerts' }),
        destinationView({ name: 'myapp_ops' }),
      ],
      routes: [routeView({ app_pattern: '*' }), routeView({ app_pattern: 'myapp', id: 2 })],
      checks: [checkView()],
    };
    const owned = ownedServerState(server, { kind: 'platform', knownAppIds: ['myapp'] });
    assert.deepEqual(
      owned.destinations.map((d) => d.name),
      ['platform_alerts'],
    );
    assert.deepEqual(
      owned.routes.map((r) => r.app_pattern),
      ['*'],
    );
    assert.deepEqual(owned.checks, []);
  });

  it('treats a null knownAppIds the same as missing — owns nothing rather than throwing', () => {
    const server = {
      destinations: [destinationView({ name: 'myapp_ops' })],
      routes: [],
      checks: [],
    };
    const scope = { kind: 'app', appId: 'myapp', knownAppIds: null };
    assert.deepEqual(ownedServerState(server, scope).destinations, []);
  });

  it('attributes a prefix-colliding destination to the longer known app id, never the shorter one', () => {
    const server = {
      destinations: [destinationView({ name: 'my_app_ops' })],
      routes: [],
      checks: [],
    };
    const scope = { kind: 'app', appId: 'my', knownAppIds: ['my', 'my_app'] };
    assert.deepEqual(ownedServerState(server, scope).destinations, []);

    const longerScope = { kind: 'app', appId: 'my_app', knownAppIds: ['my', 'my_app'] };
    assert.deepEqual(
      ownedServerState(server, longerScope).destinations.map((d) => d.name),
      ['my_app_ops'],
    );
  });
});

describe('computePlan — ownership exclusion', () => {
  it('never emits an action for another app, a wildcard route or a shared destination, with or without prune', () => {
    const server = {
      destinations: [
        destinationView({ name: 'myapp_ops' }),
        destinationView({ name: 'other_ops' }),
        destinationView({ name: 'shared_ops' }),
      ],
      routes: [
        routeView({ app_pattern: 'myapp' }),
        routeView({ app_pattern: 'other', id: 2 }),
        routeView({ app_pattern: '*', channel_pattern: '*', id: 3, destinations: ['shared_ops'] }),
      ],
      checks: [checkView({ app_id: 'myapp' }), checkView({ app_id: 'other', id: 2 })],
    };
    const d = desired({ routes: [desiredRoute({ destinations: ['myapp_ops', 'shared_ops'] })] });

    for (const prune of [false, true]) {
      const actions = computePlan(d, server, appScope, { prune });
      const targets = actions.map((a) => a.target);
      assert.ok(!targets.includes('other_ops'));
      assert.ok(!targets.includes('shared_ops'));
      assert.ok(!targets.some((t) => t.startsWith('other/')));
      assert.ok(!targets.some((t) => t.startsWith('*/')));
      assert.ok(!actions.some((a) => a.type.endsWith('-check') && a.target.startsWith('other/')));
    }
  });

  it('excludes a server destination owned by a longer-prefix known app id from unmanaged/delete', () => {
    const server = {
      destinations: [destinationView({ name: 'my_app_ops', type: 'discord' })],
      routes: [],
      checks: [],
    };
    const scope = { kind: 'app', appId: 'my', knownAppIds: ['my', 'my_app'] };
    const d = desired({ destinations: [], routes: [], checks: [] });

    for (const prune of [false, true]) {
      const actions = computePlan(d, server, scope, { prune });
      assert.ok(!actions.some((a) => a.target === 'my_app_ops'));
    }
  });
});

describe('computePlan — destination diffing', () => {
  it('creates a destination that does not exist on the server', () => {
    const actions = computePlan(desired(), { destinations: [], routes: [], checks: [] }, appScope);
    assert.deepEqual(
      actions.find((a) => a.type === 'create-destination'),
      {
        type: 'create-destination',
        target: 'myapp_ops',
        body: {
          name: 'myapp_ops',
          type: 'discord',
          enabled: true,
          config: {},
          secrets: { webhook_url: 'https://discord.com/real-webhook' },
        },
      },
    );
  });

  it('produces no action when only the masked secret differs and resendSecrets is unset', () => {
    const server = { destinations: [destinationView()], routes: [], checks: [] };
    const d = desired({ routes: [], checks: [] });
    const actions = computePlan(d, server, appScope);
    assert.deepEqual(actions, []);
  });

  it('with resendSecrets, updates every owned existing destination with all manifest secret keys', () => {
    const server = {
      destinations: [destinationView(), destinationView({ name: 'other_ops' })],
      routes: [],
      checks: [],
    };
    const d = desired({ routes: [], checks: [] });
    const actions = computePlan(d, server, appScope, { resendSecrets: true });
    assert.equal(actions.length, 1);
    assert.equal(actions[0].type, 'update-destination');
    assert.equal(actions[0].target, 'myapp_ops');
    assert.deepEqual(actions[0].body.secrets, { webhook_url: 'https://discord.com/real-webhook' });
  });

  it('with resendSecrets, does not crash on a desired destination with an empty secrets object', () => {
    const server = { destinations: [destinationView({ secrets: {} })], routes: [], checks: [] };
    const d = desired({
      destinations: [desiredDestination({ secrets: {} })],
      routes: [],
      checks: [],
    });
    const actions = computePlan(d, server, appScope, { resendSecrets: true });
    assert.equal(actions.length, 1);
    assert.equal(actions[0].type, 'update-destination');
    assert.deepEqual(actions[0].body.secrets, {});
    assert.deepEqual(actions[0].changes, [{ field: 'secrets', after: ' (resent)' }]);
  });

  it('updates enabled and changed config keys together', () => {
    const server = {
      destinations: [
        destinationView({
          name: 'myapp_push',
          type: 'ntfy',
          config: { topic: 'old-topic' },
          secrets: {},
          enabled: true,
        }),
      ],
      routes: [],
      checks: [],
    };
    const d = desired({
      destinations: [
        desiredDestination({
          name: 'myapp_push',
          type: 'ntfy',
          config: { topic: 'new-topic' },
          secrets: {},
          enabled: false,
        }),
      ],
      routes: [],
      checks: [],
    });
    const actions = computePlan(d, server, appScope);
    assert.equal(actions.length, 1);
    assert.deepEqual(actions[0].body, { enabled: false, config: { topic: 'new-topic' } });
  });

  it('flags a type change as a blocking replace-required', () => {
    const server = {
      destinations: [destinationView({ type: 'ntfy', config: { topic: 't' } })],
      routes: [],
      checks: [],
    };
    const actions = computePlan(desired({ routes: [], checks: [] }), server, appScope);
    assert.deepEqual(actions, [
      { type: 'replace-required', target: 'myapp_ops', reason: 'type: ntfy → discord' },
    ]);
  });

  it('flags a server-only config key as a blocking replace-required', () => {
    const server = {
      destinations: [destinationView({ type: 'ntfy', config: { topic: 't', extra: 'x' } })],
      routes: [],
      checks: [],
    };
    const d = desired({
      destinations: [desiredDestination({ type: 'ntfy', config: { topic: 't' }, secrets: {} })],
      routes: [],
      checks: [],
    });
    const actions = computePlan(d, server, appScope);
    assert.equal(actions.length, 1);
    assert.equal(actions[0].type, 'replace-required');
    assert.match(actions[0].reason, /config\.extra/);
  });

  it('flags a server-only secrets key as a blocking replace-required', () => {
    const server = {
      destinations: [destinationView({ secrets: { webhook_url: '****', extra_secret: '****' } })],
      routes: [],
      checks: [],
    };
    const actions = computePlan(desired({ routes: [], checks: [] }), server, appScope);
    assert.equal(actions.length, 1);
    assert.equal(actions[0].type, 'replace-required');
    assert.match(actions[0].reason, /secrets\.extra_secret/);
  });

  it('flags a missing shared destination as blocking', () => {
    const server = { destinations: [], routes: [], checks: [] };
    const d = desired({ destinations: [], shared: ['shared_ops'], routes: [], checks: [] });
    const actions = computePlan(d, server, appScope);
    assert.deepEqual(actions, [
      {
        type: 'missing-shared',
        target: 'shared_ops',
        reason: 'shared destination "shared_ops" does not exist on the server',
      },
    ]);
  });

  it('does not flag a present shared destination', () => {
    const server = {
      destinations: [destinationView({ name: 'shared_ops' })],
      routes: [],
      checks: [],
    };
    const d = desired({ destinations: [], shared: ['shared_ops'], routes: [], checks: [] });
    const actions = computePlan(d, server, appScope);
    assert.deepEqual(actions, []);
  });

  describe('webhook rotation overlap exception', () => {
    function webhookServer(configOverrides = {}, secretOverrides = {}) {
      return destinationView({
        name: 'myapp_hooks',
        type: 'webhook',
        config: { previous_secret_expires_at: '2026-02-01T00:00:00Z', ...configOverrides },
        secrets: {
          url: '****',
          signing_secret: '****',
          signing_secret_previous: '****',
          ...secretOverrides,
        },
      });
    }

    function webhookDesired() {
      return desiredDestination({
        name: 'myapp_hooks',
        type: 'webhook',
        config: {},
        secrets: { url: 'https://real', signing_secret: 'real-secret' },
      });
    }

    it('produces no replace-required when only the rotation overlap pair is server-only', () => {
      const server = { destinations: [webhookServer()], routes: [], checks: [] };
      const d = desired({ destinations: [webhookDesired()], routes: [], checks: [] });
      const actions = computePlan(d, server, appScope);
      assert.deepEqual(actions, []);
    });

    it('still blocks on an unrelated server-only key on the same webhook destination', () => {
      const server = { destinations: [webhookServer({ unexpected: 'x' })], routes: [], checks: [] };
      const d = desired({ destinations: [webhookDesired()], routes: [], checks: [] });
      const actions = computePlan(d, server, appScope);
      assert.equal(actions.length, 1);
      assert.equal(actions[0].type, 'replace-required');
      assert.match(actions[0].reason, /config\.unexpected/);
    });

    it('still blocks on an unrelated server-only secrets key on the same webhook destination', () => {
      const server = {
        destinations: [webhookServer({}, { other_key: '****' })],
        routes: [],
        checks: [],
      };
      const d = desired({ destinations: [webhookDesired()], routes: [], checks: [] });
      const actions = computePlan(d, server, appScope);
      assert.equal(actions.length, 1);
      assert.equal(actions[0].type, 'replace-required');
      assert.match(actions[0].reason, /secrets\.other_key/);
    });

    it('is not applied to a non-webhook destination carrying the same key names', () => {
      const server = {
        destinations: [
          destinationView({
            name: 'myapp_ops',
            type: 'ntfy',
            config: { topic: 't', previous_secret_expires_at: '2026-02-01T00:00:00Z' },
          }),
        ],
        routes: [],
        checks: [],
      };
      const d = desired({
        destinations: [desiredDestination({ type: 'ntfy', config: { topic: 't' }, secrets: {} })],
        routes: [],
        checks: [],
      });
      const actions = computePlan(d, server, appScope);
      assert.equal(actions.length, 1);
      assert.equal(actions[0].type, 'replace-required');
      assert.match(actions[0].reason, /config\.previous_secret_expires_at/);
    });
  });
});

describe('computePlan — route and check diffing', () => {
  it('creates a route or check that does not exist on the server', () => {
    const actions = computePlan(
      desired({ destinations: [] }),
      { destinations: [], routes: [], checks: [] },
      appScope,
    );
    assert.ok(actions.some((a) => a.type === 'create-route' && a.target === 'myapp/ops'));
    assert.ok(
      actions.some((a) => a.type === 'create-check' && a.target === 'myapp/nightly_backup'),
    );
  });

  it('produces no update when only the order of destinations differs', () => {
    const server = {
      destinations: [],
      routes: [routeView({ destinations: ['b_dest', 'a_dest'] })],
      checks: [
        checkView({
          destinations: [
            { name: 'b_dest', type: 'discord', enabled: true },
            { name: 'a_dest', type: 'discord', enabled: true },
          ],
        }),
      ],
    };
    const d = desired({
      destinations: [],
      routes: [desiredRoute({ destinations: ['a_dest', 'b_dest'] })],
      checks: [desiredCheck({ destinations: ['a_dest', 'b_dest'] })],
    });
    const actions = computePlan(d, server, appScope);
    assert.deepEqual(actions, []);
  });

  it('a route update always carries the full destination list and enabled, even when only enabled changed', () => {
    const server = {
      destinations: [],
      routes: [routeView({ enabled: true, destinations: ['myapp_ops'] })],
      checks: [],
    };
    const d = desired({ destinations: [], routes: [desiredRoute({ enabled: false })], checks: [] });
    const actions = computePlan(d, server, appScope);
    assert.equal(actions.length, 1);
    assert.deepEqual(actions[0].body, { destinations: ['myapp_ops'], enabled: false });
  });

  it('a check update always carries period_seconds, grace_seconds and the full destination list, never app_id/name', () => {
    const server = {
      destinations: [],
      routes: [],
      checks: [checkView({ period_seconds: 86400, grace_seconds: 3600 })],
    };
    const d = desired({
      destinations: [],
      routes: [],
      checks: [desiredCheck({ grace_seconds: 7200 })],
    });
    const actions = computePlan(d, server, appScope);
    assert.equal(actions.length, 1);
    assert.deepEqual(actions[0].body, {
      period_seconds: 86400,
      grace_seconds: 7200,
      destinations: ['myapp_ops'],
    });
    assert.ok(!('app_id' in actions[0].body));
    assert.ok(!('name' in actions[0].body));
  });

  it('a desired empty destination list against a server check with destinations plans one clearing update', () => {
    const server = { destinations: [], routes: [], checks: [checkView()] };
    const d = desired({
      destinations: [],
      routes: [],
      checks: [desiredCheck({ destinations: [] })],
    });
    const actions = computePlan(d, server, appScope);
    assert.equal(actions.length, 1);
    assert.equal(actions[0].type, 'update-check');
    assert.deepEqual(actions[0].body, {
      period_seconds: 86400,
      grace_seconds: 3600,
      destinations: [],
    });
    assert.deepEqual(
      actions[0].changes.find((c) => c.field === 'destinations'),
      { field: 'destinations', before: ['myapp_ops'], after: [] },
    );
  });

  it('plans nothing when both the desired and the server destination lists are empty', () => {
    const server = { destinations: [], routes: [], checks: [checkView({ destinations: [] })] };
    const d = desired({
      destinations: [],
      routes: [],
      checks: [desiredCheck({ destinations: [] })],
    });
    assert.deepEqual(computePlan(d, server, appScope), []);
  });

  it('creates an absent check with an empty destination list', () => {
    const d = desired({
      destinations: [],
      routes: [],
      checks: [desiredCheck({ destinations: [] })],
    });
    const actions = computePlan(d, { destinations: [], routes: [], checks: [] }, appScope);
    const create = actions.find((a) => a.type === 'create-check');
    assert.ok(create);
    assert.deepEqual(create.body.destinations, []);
  });
});

describe('computePlan — unmanaged and prune ordering', () => {
  it('flags owned-but-undeclared objects as unmanaged when not pruning, in checks, routes, destinations order', () => {
    const server = {
      destinations: [destinationView({ name: 'myapp_stale' })],
      routes: [routeView({ channel_pattern: 'stale' })],
      checks: [checkView({ name: 'stale_check' })],
    };
    const d = desired({ destinations: [], routes: [], checks: [] });
    const actions = computePlan(d, server, appScope);
    assert.deepEqual(
      actions.map((a) => a.type),
      ['unmanaged-check', 'unmanaged-route', 'unmanaged-destination'],
    );
  });

  it('with prune, emits deletes in checks, routes, destinations order, after creates/updates', () => {
    const server = {
      destinations: [destinationView({ name: 'myapp_stale' })],
      routes: [routeView({ channel_pattern: 'stale' })],
      checks: [checkView({ name: 'stale_check' })],
    };
    const d = desired();
    const actions = computePlan(d, server, appScope, { prune: true });
    const types = actions.map((a) => a.type);
    assert.deepEqual(types, [
      'create-destination',
      'create-route',
      'create-check',
      'delete-check',
      'delete-route',
      'delete-destination',
    ]);
  });
});

function runtimeWant(overrides = {}) {
  return {
    name: 'myapp_contact',
    type: 'discord',
    kind: 'business',
    runtime: true,
    enabled: null,
    config: {},
    secrets: {},
    ...overrides,
  };
}

function destinationsOnly(wants) {
  return desired({ destinations: wants, routes: [], checks: [] });
}

function serverWith(...views) {
  return { destinations: views, routes: [], checks: [] };
}

describe('computePlan — runtime destinations, marker, kind, gated prune', () => {
  const empty = serverWith();
  const contactRow = (overrides = {}) =>
    destinationView({ name: 'myapp_contact', secrets: {}, manifest_form: 'runtime', ...overrides });

  it('creates a missing runtime destination with only name/type/kind (+ marker under app)', () => {
    const d = destinationsOnly([runtimeWant()]);
    const app = computePlan(d, empty, appScope, { target: 'app' });
    assert.equal(app.length, 1);
    assert.equal(app[0].type, 'create-destination');
    assert.deepEqual(app[0].body, {
      name: 'myapp_contact',
      type: 'discord',
      kind: 'business',
      manifest_declared: true,
      manifest_form: 'runtime',
    });
    const operator = computePlan(d, empty, appScope, { target: 'operator' });
    assert.deepEqual(operator[0].body, {
      name: 'myapp_contact',
      type: 'discord',
      kind: 'business',
    });
  });

  it('defaults target to operator: no action body carries manifest_declared', () => {
    const d = destinationsOnly([runtimeWant(), desiredDestination({ kind: 'health' })]);
    const server = serverWith(
      destinationView({ manifest_declared: false, kind: 'health' }),
      contactRow({ manifest_declared: false, secrets: { webhook_url: '****' } }),
    );
    const actions = computePlan(d, server, appScope);
    const operatorActions = computePlan(d, server, appScope, { target: 'operator' });
    assert.deepEqual(actions, operatorActions);
    assert.equal(actions.length, 0);
    const app = computePlan(d, server, appScope, { target: 'app' });
    assert.equal(app.length, 2);
    for (const action of app) {
      assert.equal(action.type, 'update-destination');
      assert.equal(action.body.manifest_declared, true);
    }
  });

  it('runtime want over a filled row: no replace-required, marker update only when missing', () => {
    const d = destinationsOnly([runtimeWant()]);
    const unmarked = computePlan(
      d,
      serverWith(contactRow({ manifest_declared: false, secrets: { webhook_url: '****' } })),
      appScope,
      {
        target: 'app',
      },
    );
    assert.equal(unmarked.length, 1);
    assert.equal(unmarked[0].type, 'update-destination');
    assert.deepEqual(unmarked[0].body, { manifest_declared: true, manifest_form: 'runtime' });
    assert.ok(!JSON.stringify(unmarked).includes('secrets'));
    assert.match(formatPlan(unmarked), /manifest_declared: set/);
    const marked = computePlan(
      d,
      serverWith(contactRow({ secrets: { webhook_url: '****' } })),
      appScope,
      {
        target: 'app',
      },
    );
    assert.deepEqual(marked, []);
  });

  it('blocks a declared kind that differs from the stored kind, with target-specific reasons', () => {
    const d = destinationsOnly([runtimeWant({ kind: 'health' })]);
    const server = serverWith(contactRow({ manifest_declared: false }));
    const app = computePlan(d, server, appScope, { target: 'app' });
    assert.deepEqual(
      app.map((a) => a.type),
      ['kind-mismatch'],
    );
    assert.match(app[0].reason, /the app key cannot change kind, ask the operator/);
    const operator = computePlan(d, server, appScope, { target: 'operator' });
    assert.deepEqual(
      operator.map((a) => a.type),
      ['kind-mismatch'],
    );
    assert.match(operator[0].reason, /apply does not reclassify/);
    assert.match(formatPlan(app), /^! blocking myapp_contact: declared kind health/);
  });

  it('blocks a declared kind on an {env:} want, and a matching kind yields nothing for kind', () => {
    const mismatch = computePlan(
      desired({ destinations: [desiredDestination({ kind: 'health' })], routes: [], checks: [] }),
      serverWith(destinationView({ kind: 'business' })),
      appScope,
      { target: 'app' },
    );
    assert.deepEqual(
      mismatch.map((a) => a.type),
      ['kind-mismatch'],
    );
    const match = computePlan(
      desired({ destinations: [desiredDestination({ kind: 'business' })], routes: [], checks: [] }),
      serverWith(destinationView({ kind: 'business' })),
      appScope,
      { target: 'app' },
    );
    assert.deepEqual(match, []);
  });

  it('emits only kind-mismatch when both type and kind differ', () => {
    const actions = computePlan(
      destinationsOnly([runtimeWant({ type: 'webhook', kind: 'health' })]),
      serverWith(contactRow({ kind: 'business' })),
      appScope,
      { target: 'app' },
    );
    assert.deepEqual(
      actions.map((a) => a.type),
      ['kind-mismatch'],
    );
  });

  it('fails closed when the server view has no kind field', () => {
    const view = destinationView();
    delete view.kind;
    const actions = computePlan(
      destinationsOnly([runtimeWant()]),
      serverWith({ ...view, name: 'myapp_contact' }),
      appScope,
      {
        target: 'app',
      },
    );
    assert.deepEqual(
      actions.map((a) => a.type),
      ['kind-mismatch'],
    );
  });

  it('omitted kind never produces kind-mismatch', () => {
    const actions = computePlan(
      desired({ destinations: [desiredDestination({ kind: null })], routes: [], checks: [] }),
      serverWith(destinationView({ kind: 'health' })),
      appScope,
      { target: 'app' },
    );
    assert.ok(!actions.some((a) => a.type === 'kind-mismatch'));
  });

  it('{env:} create sends kind only when declared', () => {
    const withKind = computePlan(
      desired({ destinations: [desiredDestination({ kind: 'health' })], routes: [], checks: [] }),
      empty,
      appScope,
      { target: 'app' },
    );
    assert.equal(withKind[0].body.kind, 'health');
    assert.equal(withKind[0].body.manifest_declared, true);
    const without = computePlan(
      desired({ destinations: [desiredDestination()], routes: [], checks: [] }),
      empty,
      appScope,
      { target: 'app' },
    );
    assert.ok(!('kind' in without[0].body));
  });

  it('runtime want with a differing stored type is a blocking replace-required', () => {
    const actions = computePlan(
      destinationsOnly([runtimeWant({ type: 'webhook' })]),
      serverWith(contactRow()),
      appScope,
      { target: 'app' },
    );
    assert.deepEqual(
      actions.map((a) => a.type),
      ['replace-required'],
    );
    assert.ok(!JSON.stringify(actions).includes('secrets'));
  });

  it('{env:} want on an unmarked row merges the marker into its update under app', () => {
    const actions = computePlan(
      desired({ destinations: [desiredDestination({ enabled: false })], routes: [], checks: [] }),
      serverWith(destinationView({ manifest_declared: false })),
      appScope,
      { target: 'app' },
    );
    assert.equal(actions.length, 1);
    assert.deepEqual(actions[0].body, {
      enabled: false,
      manifest_declared: true,
      manifest_form: 'env',
    });
  });

  it('prune gates app-owned rows on manifest_declared and leaves operator-owned rows alone', () => {
    const d = desired({ destinations: [], routes: [], checks: [] });
    const platformScope = { kind: 'platform', knownAppIds: ['myapp'] };
    const server = serverWith(
      destinationView({ name: 'myapp_a', manifest_declared: true }),
      destinationView({ name: 'myapp_b', manifest_declared: false }),
      destinationView({ name: 'myapp_c', manifest_declared: undefined }),
    );
    const actions = computePlan(d, server, appScope, { prune: true, target: 'app' });
    assert.deepEqual(
      actions.map((a) => `${a.type}:${a.target}`),
      [
        'delete-destination:myapp_a',
        'unmanaged-destination:myapp_b',
        'unmanaged-destination:myapp_c',
      ],
    );
    const platform = computePlan(
      d,
      serverWith(
        destinationView({ name: 'platform_x', owner_kind: 'operator', manifest_declared: false }),
      ),
      platformScope,
      { prune: true },
    );
    assert.deepEqual(
      platform.map((a) => a.type),
      ['delete-destination'],
    );
  });

  it('prune treats a row with no owner_kind as unmanaged (app and platform scope)', () => {
    const d = desired({ destinations: [], routes: [], checks: [] });
    const platformScope = { kind: 'platform', knownAppIds: ['myapp'] };
    const ownerless = destinationView({ name: 'platform_y', manifest_declared: true });
    delete ownerless.owner_kind;
    const app = computePlan(d, serverWith(ownerless), appScope, { prune: true, target: 'app' });
    assert.ok(!app.some((a) => a.type === 'delete-destination'));
    const platform = computePlan(d, serverWith(ownerless), platformScope, { prune: true });
    assert.ok(!platform.some((a) => a.type === 'delete-destination'));
  });
});

describe('computePlan — manifest_form', () => {
  const contactRow = (overrides = {}) =>
    destinationView({ name: 'myapp_contact', secrets: {}, ...overrides });
  const envOnly = () => desired({ destinations: [desiredDestination()], routes: [], checks: [] });

  it('(a) app-target create bodies carry the form per entry; the operator target never sends it', () => {
    const wants = [runtimeWant(), desiredDestination({ name: 'myapp_env' })];
    const app = computePlan(destinationsOnly(wants), serverWith(), appScope, { target: 'app' });
    assert.equal(app[0].body.manifest_form, 'runtime');
    assert.equal(app[1].body.manifest_form, 'env');
    const operator = computePlan(destinationsOnly(wants), serverWith(), appScope, {
      target: 'operator',
    });
    assert.ok(operator.length > 0);
    for (const action of operator) {
      assert.ok(!('manifest_form' in action.body));
      assert.ok(!('manifest_declared' in action.body));
    }
  });

  for (const stored of [null, undefined]) {
    it(`(b) a declared runtime row with manifest_form ${stored} plans the form update`, () => {
      const actions = computePlan(
        destinationsOnly([runtimeWant()]),
        serverWith(contactRow({ manifest_form: stored })),
        appScope,
        { target: 'app' },
      );
      assert.equal(actions.length, 1);
      assert.deepEqual(actions[0].body, { manifest_declared: true, manifest_form: 'runtime' });
      assert.deepEqual(actions[0].changes, [
        { field: 'manifest_form', before: null, after: 'runtime' },
      ]);
    });
  }

  it('(c) a row stored with the other form plans the switch', () => {
    const actions = computePlan(
      destinationsOnly([runtimeWant()]),
      serverWith(contactRow({ manifest_form: 'env' })),
      appScope,
      { target: 'app' },
    );
    assert.deepEqual(actions[0].body, { manifest_declared: true, manifest_form: 'runtime' });
    assert.deepEqual(actions[0].changes, [
      { field: 'manifest_form', before: 'env', after: 'runtime' },
    ]);
  });

  it('(d) a converged row plans nothing, and the operator target ignores the form', () => {
    const d = destinationsOnly([runtimeWant()]);
    const row = contactRow({ manifest_form: 'runtime' });
    assert.deepEqual(computePlan(d, serverWith(row), appScope, { target: 'app' }), []);
    const unreported = contactRow({ manifest_form: null });
    assert.deepEqual(computePlan(d, serverWith(unreported), appScope, { target: 'operator' }), []);
  });

  it('(e) an env row with a config change merges both into one update body', () => {
    const actions = computePlan(
      desired({
        destinations: [desiredDestination({ enabled: false })],
        routes: [],
        checks: [],
      }),
      serverWith(destinationView({ manifest_form: null })),
      appScope,
      { target: 'app' },
    );
    assert.equal(actions.length, 1);
    assert.deepEqual(actions[0].body, {
      enabled: false,
      manifest_declared: true,
      manifest_form: 'env',
    });
    assert.ok(actions[0].changes.some((c) => c.field === 'manifest_form' && c.after === 'env'));
  });

  it('(f) formatPlan renders the arrow', () => {
    const actions = computePlan(
      destinationsOnly([runtimeWant()]),
      serverWith(contactRow({ manifest_form: null })),
      appScope,
      { target: 'app' },
    );
    assert.match(formatPlan(actions), /manifest_form: null → runtime/);
  });

  it('keeps an env-only plan empty once converged', () => {
    const actions = computePlan(
      envOnly(),
      serverWith(destinationView({ manifest_form: 'env' })),
      appScope,
      { target: 'app' },
    );
    assert.deepEqual(actions, []);
  });
});

describe('formatPlan', () => {
  it('renders exactly "No changes." for an empty action list', () => {
    assert.equal(formatPlan([]), 'No changes.');
  });

  it('never prints a resolved secret value', () => {
    const server = { destinations: [destinationView()], routes: [], checks: [] };
    const d = desired({ routes: [], checks: [] });
    const actions = computePlan(d, server, appScope, { resendSecrets: true });
    const text = formatPlan(actions);
    assert.ok(!text.includes('https://discord.com/real-webhook'));
    assert.match(text, /secrets: webhook_url \(resent\)/);
  });

  it('prints a summary line with create/update/delete/unmanaged counts', () => {
    const server = { destinations: [], routes: [], checks: [] };
    const actions = computePlan(desired(), server, appScope);
    const text = formatPlan(actions);
    assert.match(text, /3 to create, 0 to update, 0 to delete, 0 unmanaged$/);
  });
});
