import { describe, expect, it } from 'vitest';

import { HEARTBEAT_LABEL_MAX_CHARS, heartbeatLabelProblem, trimHeartbeatLabel } from './validation';

// Code points are built with fromCodePoint so no raw invisible character lands in this source.
const cp = (...points: number[]): string => String.fromCodePoint(...points);

// The edge-rule rows (tab/newline, NUL, FEFF, 200B, 00A0, 0085) are the same list, in the same
// order, with the same expectations as TestNormalizeLabel in
// delivery-api/internal/heartbeat/validate_test.go; change one table and the other must change with
// it. The Go "invalid utf-8" row has no JS counterpart: a JS string cannot hold invalid UTF-8.
const rows: Array<{ name: string; raw: string; trimmed: string; problem: 'invalid' | null }> = [
  { name: 'plain', raw: 'Billing site', trimmed: 'Billing site', problem: null },
  { name: 'trimmed', raw: '  Billing site  ', trimmed: 'Billing site', problem: null },
  { name: 'empty clears', raw: '', trimmed: '', problem: null },
  { name: 'whitespace only clears', raw: ' \t\n ', trimmed: '', problem: null },
  {
    name: '80 multi-byte ok',
    raw: 'é'.repeat(80),
    trimmed: 'é'.repeat(80),
    problem: null,
  },
  { name: '81 rejected', raw: 'é'.repeat(81), trimmed: 'é'.repeat(81), problem: 'invalid' },
  { name: 'interior tab', raw: 'a\tb', trimmed: 'a\tb', problem: 'invalid' },
  { name: 'interior newline', raw: 'a\nb', trimmed: 'a\nb', problem: 'invalid' },
  {
    name: 'leading tab and trailing newline trimmed',
    raw: '\ta\n',
    trimmed: 'a',
    problem: null,
  },
  { name: 'NUL leading', raw: cp(0) + 'a', trimmed: cp(0) + 'a', problem: 'invalid' },
  { name: 'NUL trailing', raw: 'a' + cp(0), trimmed: 'a' + cp(0), problem: 'invalid' },
  { name: 'NUL interior', raw: 'a' + cp(0) + 'b', trimmed: 'a' + cp(0) + 'b', problem: 'invalid' },
  { name: 'FEFF leading', raw: cp(0xfeff) + 'a', trimmed: cp(0xfeff) + 'a', problem: 'invalid' },
  { name: 'FEFF trailing', raw: 'a' + cp(0xfeff), trimmed: 'a' + cp(0xfeff), problem: 'invalid' },
  {
    name: 'FEFF interior',
    raw: 'a' + cp(0xfeff) + 'b',
    trimmed: 'a' + cp(0xfeff) + 'b',
    problem: 'invalid',
  },
  {
    name: '200B interior',
    raw: 'a' + cp(0x200b) + 'b',
    trimmed: 'a' + cp(0x200b) + 'b',
    problem: 'invalid',
  },
  {
    name: '00A0 at the ends trimmed',
    raw: cp(0xa0) + 'a' + cp(0xa0),
    trimmed: 'a',
    problem: null,
  },
  {
    name: '0085 at the ends trimmed',
    raw: cp(0x85) + 'a' + cp(0x85),
    trimmed: 'a',
    problem: null,
  },
  {
    name: '0085 interior',
    raw: 'a' + cp(0x85) + 'b',
    trimmed: 'a' + cp(0x85) + 'b',
    problem: 'invalid',
  },
];

describe('heartbeat label rule (mirrors Go NormalizeLabel)', () => {
  it('uses the same cap as the server', () => {
    expect(HEARTBEAT_LABEL_MAX_CHARS).toBe(80);
  });

  // Intentionally divergent from Go: the client counts UTF-16 units, so 41 astral characters (82
  // units) are rejected here while the server accepts up to 80 code points. Never looser than the
  // server; see "80 astral ok" in TestNormalizeLabel.
  it('rejects 41 astral characters client-side where the server would accept them', () => {
    expect(heartbeatLabelProblem(cp(0x1f600).repeat(40))).toBe(null);
    expect(heartbeatLabelProblem(cp(0x1f600).repeat(41))).toBe('invalid');
  });

  it.each(rows)('trimHeartbeatLabel: $name', ({ raw, trimmed }) => {
    expect(trimHeartbeatLabel(raw) === trimmed).toBe(true);
  });

  it.each(rows)('heartbeatLabelProblem: $name', ({ raw, problem }) => {
    expect(heartbeatLabelProblem(raw)).toBe(problem);
  });
});
