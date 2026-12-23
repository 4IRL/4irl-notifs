import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';

import { MAX_CATALOG_BODY_BYTES, validateCatalog } from './onboard-reminders.mjs';

const FIXTURE = new URL('../delivery-api/internal/reminders/catalog_cases.json', import.meta.url);
const TOO_LARGE = { field: '$', problem: 'too large (max 512 KiB)' };

function pingCatalog(title = '{label}') {
  return {
    version: 1,
    slot_minutes: 15,
    types: [
      {
        id: 'chore_due',
        kind: 'ping',
        stages: ['due'],
        templates: { title, body: 'body' },
      },
    ],
  };
}

describe('validateCatalog fixture parity', () => {
  it('agrees with catalog_cases.json on every catalog row', () => {
    const rows = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
    let checked = 0;
    for (const row of rows) {
      const isRaw = row.raw !== undefined;
      const isCatalog = 'catalog' in row;
      assert.ok(isRaw !== isCatalog, `row "${row.name}" must have exactly one of catalog/raw`);
      if (isRaw) continue;
      checked += 1;
      const errors = validateCatalog(row.catalog);
      assert.equal(
        errors.length === 0,
        row.valid,
        `row "${row.name}": want valid=${row.valid}, got errors ${JSON.stringify(errors)}`,
      );
      if (!row.valid) {
        assert.ok(
          errors.some((e) => e.field === row.field),
          `row "${row.name}": want field ${row.field}, got ${JSON.stringify(errors)}`,
        );
      }
    }
    assert.ok(checked >= 150, `only ${checked} catalog rows checked`);
  });
});

describe('validateCatalog direct cases', () => {
  it('counts template length in code points', () => {
    const emoji = '\u{1F600}';
    assert.deepEqual(validateCatalog(pingCatalog(emoji.repeat(120))), []);
    assert.deepEqual(validateCatalog(pingCatalog(emoji.repeat(121))), [
      { field: 'types[0].templates.title', problem: 'length out of range' },
    ]);
  });

  it('applies the 512 KiB cap exactly at 524289 compact bytes', () => {
    // Unknown-key padding makes the value invalid for another reason.
    const build = (target) => {
      const value = { ...pingCatalog(), pad: '' };
      const base = Buffer.byteLength(JSON.stringify(value), 'utf8');
      value.pad = 'x'.repeat(target - base);
      assert.equal(Buffer.byteLength(JSON.stringify(value), 'utf8'), target);
      return value;
    };
    assert.equal(MAX_CATALOG_BODY_BYTES, 524288);
    assert.ok(!validateCatalog(build(524288)).some((e) => e.problem === TOO_LARGE.problem));
    assert.deepEqual(
      validateCatalog(build(524289)).filter(
        (e) => e.field === '$' && e.problem === TOO_LARGE.problem,
      ),
      [TOO_LARGE],
    );
  });

  it('refuses explicit null at an array element, nested object and scalar field', () => {
    const fields = (value) => validateCatalog(value).map((e) => `${e.field}:${e.problem}`);
    assert.ok(fields({ ...pingCatalog(), types: [null] }).includes('types[0]:must not be null'));
    const stages = pingCatalog();
    stages.types[0].stages = [null];
    assert.ok(fields(stages).includes('types[0].stages[0]:must not be null'));
    assert.ok(
      fields({ ...pingCatalog(), caps: { items: null } }).includes('caps.items:must not be null'),
    );
    assert.ok(fields({ ...pingCatalog(), caps: null }).includes('caps:must not be null'));
  });

  it('reports cadence days without every at the days path', () => {
    const value = pingCatalog();
    value.types[0].defaults = { cadence: { days: 3 } };
    assert.ok(
      validateCatalog(value).some(
        (e) =>
          e.field === 'types[0].defaults.cadence.days' && e.problem === 'not allowed for this kind',
      ),
    );
  });

  it('reports defaults.cadence as not allowed when kind is missing', () => {
    const value = pingCatalog();
    delete value.types[0].kind;
    value.types[0].defaults = { cadence: { every: 'once' } };
    assert.ok(
      validateCatalog(value).some(
        (e) =>
          e.field === 'types[0].defaults.cadence' && e.problem === 'not allowed for this kind',
      ),
    );
    value.types[0].kind = 5;
    assert.ok(!validateCatalog(value).some((e) => e.field === 'types[0].defaults.cadence'));
  });

  it('reports a duplicate id only for a valid slug', () => {
    const value = pingCatalog();
    value.types.push({ ...value.types[0] });
    assert.ok(
      validateCatalog(value).some((e) => e.field === 'types[1].id' && e.problem === 'duplicate'),
    );
    value.types[0].id = 'Bad';
    value.types[1].id = 'Bad';
    assert.ok(!validateCatalog(value).some((e) => e.problem === 'duplicate'));
  });

  it('refuses non-object top-level values', () => {
    assert.deepEqual(validateCatalog(null), [{ field: '$', problem: 'must not be null' }]);
    for (const value of [[], 1, 'x', true]) {
      assert.deepEqual(validateCatalog(value), [{ field: '$', problem: 'wrong type' }]);
    }
  });
});
