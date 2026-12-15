import { describe, expect, it } from 'vitest';

import type { ManifestForm, OwnerKind } from '../api/deliveryClient';
import { strings } from '../strings';
import {
  ownerDeleteNoteOf,
  ownerInlineNoteOf,
  ownerInlineNoteToneOf,
  ownerNoteOf,
} from './ownership';

type FormInput = ManifestForm | null | undefined;

const APP = { ownerKind: 'app' as OwnerKind, ownerAppId: 'chores4irl' };
const OPERATOR = { ownerKind: 'operator' as OwnerKind, ownerAppId: null };
const UNKNOWN = { ownerKind: 'unknown' as OwnerKind, ownerAppId: null };

function withForm(owner: typeof APP | typeof OPERATOR | typeof UNKNOWN, form: FormInput) {
  return form === undefined ? owner : { ...owner, manifestForm: form };
}

const FORMS: FormInput[] = ['env', 'runtime', null, undefined];

describe('ownerNoteOf by manifest form', () => {
  it.each<[string, FormInput, string]>([
    [
      'env',
      'env',
      "Managed by chores4irl's deploy — each deploy resets its config to the manifest. A disable made here holds; deploys skip it.",
    ],
    [
      'runtime',
      'runtime',
      "Declared by chores4irl's deploy — its URL and settings are managed here, and deploys leave them alone. A disable made here holds; deploys skip it.",
    ],
    ['null', null, strings.ownerManagedNote({ appId: 'chores4irl' })],
    ['absent', undefined, strings.ownerManagedNote({ appId: 'chores4irl' })],
  ])('app owner, form %s', (_label, form, expected) => {
    expect(ownerNoteOf(withForm(APP, form))).toBe(expected);
  });

  it('keeps an unrecognised form on the conservative app note', () => {
    expect(ownerNoteOf({ ...APP, manifestForm: 'weird' as ManifestForm })).toBe(
      strings.ownerManagedNote({ appId: 'chores4irl' }),
    );
  });

  it.each(FORMS)('unknown owner keeps today note whatever the form (%s)', (form) => {
    expect(ownerNoteOf(withForm(UNKNOWN, form))).toBe(strings.ownerUnknownNote);
  });

  it.each(FORMS)('operator is null whatever the form (%s)', (form) => {
    expect(ownerNoteOf(withForm(OPERATOR, form))).toBeNull();
  });
});

describe('ownerInlineNoteOf by manifest form', () => {
  it.each<[string, FormInput, string]>([
    ['env', 'env', 'Deploys reset config to the manifest'],
    ['runtime', 'runtime', 'Deploys keep the URL and settings here'],
    ['null', null, 'Edits are overridden on next deploy'],
    ['absent', undefined, 'Edits are overridden on next deploy'],
  ])('app owner, form %s', (_label, form, expected) => {
    expect(ownerInlineNoteOf(withForm(APP, form))).toBe(expected);
  });

  it.each(FORMS)('unknown owner keeps today note (%s)', (form) => {
    expect(ownerInlineNoteOf(withForm(UNKNOWN, form))).toBe(strings.ownerUnknownInlineNote);
  });

  it.each(FORMS)('operator is null (%s)', (form) => {
    expect(ownerInlineNoteOf(withForm(OPERATOR, form))).toBeNull();
  });

  it('every inline note is at most 40 characters, even for a long app id', () => {
    const longApp = { ownerKind: 'app' as OwnerKind, ownerAppId: 'a_very_long_app_identifier' };
    for (const owner of [longApp, UNKNOWN]) {
      for (const form of FORMS) {
        expect(ownerInlineNoteOf(withForm(owner, form))!.length).toBeLessThanOrEqual(40);
      }
    }
  });
});

describe('ownerDeleteNoteOf by manifest form', () => {
  it.each<[string, FormInput, string]>([
    [
      'env',
      'env',
      "Managed by chores4irl's deploy — its next deploy re-creates this destination from the manifest.",
    ],
    [
      'runtime',
      'runtime',
      "Declared by chores4irl's deploy — its next deploy re-creates it with no URL, waiting to be filled in again.",
    ],
    ['null', null, strings.ownerManagedNote({ appId: 'chores4irl' })],
    ['absent', undefined, strings.ownerManagedNote({ appId: 'chores4irl' })],
  ])('app owner, form %s', (_label, form, expected) => {
    expect(ownerDeleteNoteOf(withForm(APP, form))).toBe(expected);
  });

  it.each(FORMS)('unknown owner keeps today note (%s)', (form) => {
    expect(ownerDeleteNoteOf(withForm(UNKNOWN, form))).toBe(strings.ownerUnknownNote);
  });

  it.each(FORMS)('operator is null (%s)', (form) => {
    expect(ownerDeleteNoteOf(withForm(OPERATOR, form))).toBeNull();
  });
});

describe('ownerInlineNoteToneOf', () => {
  it('is neutral only for an app owner with the runtime form', () => {
    expect(ownerInlineNoteToneOf(withForm(APP, 'runtime'))).toBe('neutral');
  });

  it.each([
    ['app env', withForm(APP, 'env')],
    ['app null', withForm(APP, null)],
    ['app absent (route-shaped)', APP],
    ['unknown runtime', withForm(UNKNOWN, 'runtime')],
    ['unknown absent', UNKNOWN],
    ['operator runtime', withForm(OPERATOR, 'runtime')],
    ['operator absent', OPERATOR],
  ])('is accent for %s', (_label, owner) => {
    expect(ownerInlineNoteToneOf(owner)).toBe('accent');
  });
});
