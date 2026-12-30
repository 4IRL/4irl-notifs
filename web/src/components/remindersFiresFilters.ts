import type { RefObject } from 'react';

const PERSON_HASH_PATTERN = /^[a-z2-7]{16}$/;

export interface NormalizedPerson {
  kind: 'empty' | 'valid' | 'invalid';
  /** Trimmed and lowercased; empty for `empty`. */
  value: string;
}

/** Trims and lowercases the person input and says whether it can be sent as a filter. */
export function normalizePerson(raw: string): NormalizedPerson {
  const value = raw.trim().toLowerCase();
  if (value === '') {
    return { kind: 'empty', value: '' };
  }
  return { kind: PERSON_HASH_PATTERN.test(value) ? 'valid' : 'invalid', value };
}

/** A settle that moves focus to the note is announced by the focus, so the live region stays quiet. */
export function shouldWriteResult({ movesFocusToNote }: { movesFocusToNote: boolean }): boolean {
  return !movesFocusToNote;
}

/**
 * Focuses the Person field after the row button or Clear. A fine pointer focuses the input; a
 * coarse pointer (a phone) focuses the named wrapper so the soft keyboard is not raised.
 */
export function focusPersonField({
  inputRef,
  wrapperRef,
}: {
  inputRef: RefObject<HTMLInputElement | null>;
  wrapperRef: RefObject<HTMLDivElement | null>;
}): void {
  const coarse = window.matchMedia('(pointer: coarse)').matches;
  const target = coarse ? wrapperRef.current : inputRef.current;
  target?.focus({ preventScroll: true });
}
