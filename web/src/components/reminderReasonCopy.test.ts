import { describe, expect, it } from 'vitest';

import { strings } from '../strings';
import vocabulary from '../../../delivery-api/internal/reminders/vocabulary.json';
import { reminderOutcomeCopy, reminderReasonCopy, reminderStatusCopy } from './reminderReasonCopy';
import { REMINDER_OUTCOMES, REMINDER_REASONS, REMINDER_STATUSES } from './reminderVocabulary';

const MADE_UP = 'brand_new_value';

function checkList({ values, copy }: { values: string[]; copy: (value: string) => string }) {
  const fallbackFor = (value: string) => strings.reminderValueUnknown({ value });
  const texts = values.map((value) => copy(value));
  for (const [index, text] of texts.entries()) {
    expect(text, values[index]).not.toBe('');
    expect(text, values[index]).not.toBe(fallbackFor(values[index]));
  }
  expect(copy(MADE_UP)).toBe(fallbackFor(MADE_UP));
  expect(new Set(texts).size).toBe(texts.length);
}

describe('reminder vocabulary copy', () => {
  it('labels every status from the fixture', () => {
    expect(REMINDER_STATUSES.length).toBeGreaterThan(0);
    checkList({ values: REMINDER_STATUSES, copy: (status) => reminderStatusCopy({ status }) });
  });

  it('labels every outcome from the fixture', () => {
    expect(REMINDER_OUTCOMES.length).toBeGreaterThan(0);
    checkList({ values: REMINDER_OUTCOMES, copy: (outcome) => reminderOutcomeCopy({ outcome }) });
  });

  it('labels every reason from the fixture', () => {
    expect(REMINDER_REASONS.length).toBeGreaterThan(0);
    checkList({ values: REMINDER_REASONS, copy: (reason) => reminderReasonCopy({ reason }) });
  });

  it('says reclaimable reasons are retried', () => {
    const reclaimable = vocabulary.reasons.filter((reason) => reason.class === 'reclaimable');
    expect(reclaimable.length).toBeGreaterThan(0);
    for (const { value } of reclaimable) {
      expect(reminderReasonCopy({ reason: value }), value).toMatch(/retry/);
    }
  });

  it('does not say terminal reasons are retried', () => {
    const terminal = vocabulary.reasons.filter((reason) => reason.class === 'terminal');
    expect(terminal.length).toBeGreaterThan(0);
    for (const { value } of terminal) {
      expect(reminderReasonCopy({ reason: value }), value).not.toMatch(/retry/);
    }
  });

  it('uses the required wording', () => {
    expect(reminderStatusCopy({ status: 'claimed' })).toBe('in progress');
    expect(reminderOutcomeCopy({ outcome: 'sent_fallback' })).toBe('sent via ntfy fallback');
    expect(reminderReasonCopy({ reason: 'missing_timezone' })).toMatch(/No time zone set/);
    expect(reminderReasonCopy({ reason: 'over_cap' })).toMatch(/per-tick send cap/);
    expect(reminderReasonCopy({ reason: 'paused' })).toBe('Paused by an operator');
    expect(reminderReasonCopy({ reason: 'send_failed' })).toBe('Send failed (will retry)');
  });

  it('falls back to the raw value for a made-up value', () => {
    expect(reminderStatusCopy({ status: MADE_UP })).toContain(MADE_UP);
    expect(reminderOutcomeCopy({ outcome: MADE_UP })).toContain(MADE_UP);
    expect(reminderReasonCopy({ reason: MADE_UP })).toContain(MADE_UP);
  });
});
