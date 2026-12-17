import { describe, expect, it } from 'vitest';

import { buildPersonRows } from './personRows';

const alice = { personHash: 'bbbb', email: 'alice@example.com', createdAt: '2026-07-19T18:12:03Z' };
const bob = { personHash: 'aaaa', email: 'bob@example.com', createdAt: '2026-07-19T18:14:41Z' };

describe('buildPersonRows', () => {
  it('lists people first in input order, all provisioned', () => {
    expect(buildPersonRows({ people: [alice, bob], personalHashes: [] })).toEqual([
      { ...alice, provisioned: true },
      { ...bob, provisioned: true },
    ]);
  });

  it('appends hash-only people after, sorted, with no email or created time', () => {
    expect(buildPersonRows({ people: [alice], personalHashes: ['zzzz', 'cccc'] })).toEqual([
      { ...alice, provisioned: true },
      { personHash: 'cccc', email: null, createdAt: null, provisioned: false },
      { personHash: 'zzzz', email: null, createdAt: null, provisioned: false },
    ]);
  });

  it('shows a hash present in both once, as provisioned', () => {
    const rows = buildPersonRows({ people: [alice], personalHashes: ['bbbb'] });
    expect(rows).toEqual([{ ...alice, provisioned: true }]);
  });

  it('collapses duplicate hashes', () => {
    const rows = buildPersonRows({ people: [], personalHashes: ['cccc', 'cccc', 'aaaa'] });
    expect(rows.map((row) => row.personHash)).toEqual(['aaaa', 'cccc']);
  });

  it('returns an empty list for empty inputs', () => {
    expect(buildPersonRows({ people: [], personalHashes: [] })).toEqual([]);
  });
});
