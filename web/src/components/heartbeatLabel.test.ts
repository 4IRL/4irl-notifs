import { describe, expect, it } from 'vitest';

import { displayLabelOf } from './heartbeatLabel';

describe('displayLabelOf', () => {
  it('is null for an absent or blank label', () => {
    expect(displayLabelOf({ label: null })).toBeNull();
    expect(displayLabelOf({ label: '   ' })).toBeNull();
  });

  it('trims what Go TrimSpace trims (U+0085)', () => {
    expect(displayLabelOf({ label: '\u0085Prod site\u0085' })).toBe('Prod site');
  });

  it('keeps U+FEFF, which Go TrimSpace does not trim (JS String.trim would)', () => {
    expect(displayLabelOf({ label: '﻿x' })).toBe('﻿x');
  });
});
