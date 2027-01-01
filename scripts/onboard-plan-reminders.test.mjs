import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { computePlan, formatPlan } from './onboard-plan.mjs';
import { canonicalizeCatalog, catalogsEqual } from './onboard-reminders.mjs';

const scope = { kind: 'app', appId: 'myapp', knownAppIds: ['myapp'] };
const emptyServer = { destinations: [], routes: [], checks: [] };

function ping(id, overrides = {}) {
  return {
    id,
    kind: 'ping',
    stages: ['due'],
    templates: { title: '{label} SECRET-TITLE', body: 'Group {group} SECRET-BODY' },
    ...overrides,
  };
}

function catalog(overrides = {}) {
  return { version: 1, slot_minutes: 15, types: [ping('a'), ping('b')], ...overrides };
}

const canonical = (value) => canonicalizeCatalog(value);

function desiredWith(reminders) {
  return {
    destinations: [],
    shared: [],
    routes: [],
    checks: [],
    reminders,
    notices: [],
  };
}

function plan(want, server, options = {}) {
  return computePlan(desiredWith(want), { ...emptyServer, reminders: server }, scope, options);
}

describe('canonicalizeCatalog', () => {
  it('fills defaults and keeps kind-specific keys only where they belong', () => {
    const result = canonical(
      catalog({
        types: [
          ping('p', { defaults: { cadence: { every: 'every_n_days', days: 3 } } }),
          {
            id: 'd',
            kind: 'digest',
            stages: ['x'],
            digest_window: 'state',
            templates: { title: 't', body: 'b' },
          },
          {
            id: 'l',
            kind: 'lookahead',
            stages: ['x'],
            lookahead_days: 7,
            expires_after_seconds: 3600,
            templates: { title: 't', body: 'b' },
          },
        ],
      }),
    );
    assert.deepEqual(result.caps, { items: 2000, groups: 200, persons: 500, sends_per_tick: 100 });
    assert.deepEqual(result.types[0].defaults, {
      enabled: true,
      routing: 'ntfy',
      cadence: { every: 'every_n_days', days: 3 },
    });
    assert.equal(result.types[0].expires_after_seconds, 604800);
    assert.deepEqual(result.types[1].defaults, { enabled: true, routing: 'ntfy' });
    assert.equal(result.types[1].digest_window, 'state');
    assert.equal('lookahead_days' in result.types[1], false);
    assert.equal(result.types[2].lookahead_days, 7);
    assert.equal(result.types[2].expires_after_seconds, 3600);
    assert.equal('digest_window' in result.types[2], false);
  });

  it('keeps a chosen channel and drops the default one', () => {
    assert.equal(canonical(catalog({ channel: 'all' })).channel, 'all');
    assert.equal('channel' in canonical(catalog({ channel: 'reminders' })), false);
    assert.deepEqual(canonical(catalog({ channel: 'reminders' })), canonical(catalog()));
  });

  it('does not mutate its input', () => {
    const input = catalog();
    const snapshot = JSON.stringify(input);
    canonical(input);
    assert.equal(JSON.stringify(input), snapshot);
  });
});

describe('catalogsEqual', () => {
  it('ignores key order but respects array order', () => {
    assert.equal(catalogsEqual({ a: 1, b: [1, 2] }, { b: [1, 2], a: 1 }), true);
    assert.equal(catalogsEqual({ b: [1, 2] }, { b: [2, 1] }), false);
    assert.equal(catalogsEqual({ a: 1 }, { a: 1, b: 2 }), false);
  });
});

describe('computePlan — reminders', () => {
  it('creates when the server holds no catalog', () => {
    const actions = plan(canonical(catalog()), null);
    assert.equal(actions.length, 1);
    assert.equal(actions[0].type, 'create-reminders');
    assert.equal(actions[0].target, 'myapp');
  });

  it('plans nothing for identical catalogs and prints No changes.', () => {
    const want = canonical(catalog());
    const actions = plan(want, structuredClone(want));
    assert.deepEqual(actions, []);
    assert.equal(formatPlan(actions), 'No changes.');
  });

  it('plans an update when the manifest drops a channel the hub holds', () => {
    const server = canonical(catalog({ channel: 'all' }));
    const actions = plan(canonical(catalog()), server);
    assert.equal(actions.length, 1);
    assert.equal(actions[0].type, 'update-reminders');
    assert.notEqual(formatPlan(actions), 'No changes.');
    assert.deepEqual(actions[0].changes, [{ field: 'channel', before: 'all', after: 'reminders' }]);
  });

  it('plans a channel-only update naming channel when the manifest adds one', () => {
    const server = canonical(catalog());
    const actions = plan(canonical(catalog({ channel: 'all' })), server);
    assert.equal(actions.length, 1);
    assert.equal(actions[0].type, 'update-reminders');
    assert.deepEqual(actions[0].changes, [{ field: 'channel', before: 'reminders', after: 'all' }]);
    assert.match(formatPlan(actions), /channel: reminders → all/);
  });

  it('plans nothing for a manifest without a channel against a catalog stored without one', () => {
    const want = canonical(catalog());
    assert.deepEqual(plan(want, structuredClone(want)), []);
  });

  it('plans nothing when desired omits defaults the server has filled in', () => {
    const server = {
      version: 1,
      slot_minutes: 15,
      caps: { items: 2000, groups: 200, persons: 500, sends_per_tick: 100 },
      types: ['a', 'b'].map((id) => ({
        id,
        kind: 'ping',
        stages: ['due'],
        defaults: { enabled: true, routing: 'ntfy', cadence: { every: 'once' } },
        expires_after_seconds: 604800,
        templates: { title: '{label} SECRET-TITLE', body: 'Group {group} SECRET-BODY' },
      })),
    };
    assert.deepEqual(plan(canonical(catalog()), server), []);
  });

  it('reports each changes field independently', () => {
    const server = canonical(catalog());
    const changesOf = (want) => plan(canonical(want), server)[0].changes;

    assert.deepEqual(changesOf(catalog({ slot_minutes: 30 })), [
      { field: 'slot_minutes', before: 15, after: 30 },
    ]);
    assert.deepEqual(changesOf(catalog({ caps: { items: 5 } })), [
      { field: 'caps.items', before: 2000, after: 5 },
    ]);
    assert.deepEqual(changesOf(catalog({ types: [ping('a'), ping('b'), ping('c')] })), [
      { field: 'types.added', before: '-', after: 'c' },
    ]);
    assert.deepEqual(changesOf(catalog({ types: [ping('a')] })), [
      { field: 'types.removed', before: '-', after: 'b' },
    ]);
    assert.deepEqual(
      changesOf(catalog({ types: [ping('a'), ping('b', { stages: ['due', 'late'] })] })),
      [{ field: 'types.changed', before: '-', after: 'b' }],
    );
    assert.deepEqual(changesOf(catalog({ types: [ping('b'), ping('a')] })), [
      { field: 'types.order', before: 'a,b', after: 'b,a' },
    ]);
  });

  it('reports a fallback change when only an uninspected field differs', () => {
    const server = canonical(catalog());
    const want = canonical(catalog());
    want.version = 2;
    const actions = plan(want, server);
    assert.equal(actions[0].type, 'update-reminders');
    assert.deepEqual(actions[0].changes, [{ field: 'catalog', before: '-', after: 'differs' }]);
  });

  it('plans nothing when reminders is not declared, even with prune and a server catalog', () => {
    const server = canonical(catalog());
    for (const want of [null, undefined]) {
      assert.deepEqual(plan(want, server, { prune: true }), []);
    }
  });

  it('plans nothing when declared but the server catalog was not fetched', () => {
    assert.deepEqual(plan(canonical(catalog()), undefined), []);
  });

  it('puts the reminders action ahead of destination actions', () => {
    const want = {
      ...desiredWith(canonical(catalog())),
      destinations: [
        {
          name: 'myapp_ops',
          type: 'webhook',
          enabled: true,
          config: {},
          secrets: {},
          runtime: false,
        },
      ],
    };
    const actions = computePlan(want, { ...emptyServer, reminders: null }, scope);
    assert.equal(actions[0].type, 'create-reminders');
    assert.equal(actions[1].type, 'create-destination');
  });

  it('never prints template text', () => {
    const server = canonical(catalog());
    const created = formatPlan(plan(canonical(catalog()), null));
    const updateActions = plan(
      canonical(
        catalog({ types: [ping('a', { templates: { title: 'NEW', body: 'NEW' } }), ping('b')] }),
      ),
      server,
    );
    assert.deepEqual(updateActions[0].changes, [
      { field: 'types.changed', before: '-', after: 'a' },
    ]);
    const updated = formatPlan(updateActions);
    for (const text of [created, updated]) {
      assert.equal(text.includes('SECRET'), false);
      assert.equal(text.includes('NEW'), false);
    }
    assert.match(updated, /~ update reminders myapp: .*types\.changed: - → a/);
  });
});
