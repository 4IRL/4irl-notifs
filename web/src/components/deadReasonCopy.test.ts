import { describe, expect, it } from 'vitest';

import { strings } from '../strings';
import { deadReasonCopy } from './deadReasonCopy';

describe('deadReasonCopy', () => {
  it('words the never-registered reason', () => {
    expect(deadReasonCopy({ reason: 'destination_never_registered' })).toBe(
      strings.deadReasonNeverRegistered,
    );
    expect(strings.deadReasonNeverRegistered).toBe('destination never registered');
  });

  it('words the deleted reason', () => {
    expect(deadReasonCopy({ reason: 'destination_deleted' })).toBe(
      'destination deleted; cannot be replayed',
    );
  });

  it.each([
    ['terminal_status', 'terminal status'],
    ['gone', 'gone'],
    ['budget_exhausted', 'budget exhausted'],
    ['destination_disabled', 'destination disabled'],
    ['blocked_address', 'blocked address'],
    ['unsupported_type', 'unsupported type'],
    ['no_publisher', 'no publisher'],
    ['opted_out', 'opted out'],
  ])('keeps %s as underscore-to-space text', (reason, expected) => {
    expect(deadReasonCopy({ reason })).toBe(expected);
  });
});
