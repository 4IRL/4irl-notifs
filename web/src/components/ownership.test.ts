import { describe, expect, it } from 'vitest';

import type { ManifestForm, OwnerKind } from '../api/deliveryClient';
import { strings } from '../strings';
import {
  destinationUsableBy,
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

describe('destinationUsableBy mirrors the Go DestinationUsableBy rule', () => {
  const owned = (sharedApps: string[]) => ({ ...APP, ownerAppId: 'urls4irl', sharedApps });
  const operator = { ...OPERATOR, sharedApps: [] as string[] };

  it.each<[string, Parameters<typeof destinationUsableBy>[0]['destination'], string, boolean]>([
    ['shared app can use an app owned destination', owned(['chores4irl']), 'chores4irl', true],
    ['unshared app still cannot', owned(['chores4irl']), 'other', false],
    ['share is literal, not a prefix', owned(['chores4irl']), 'chores4', false],
    ['wildcard never matches a share', owned(['chores4irl']), '*', false],
    ['prefix wildcard never matches a share', owned(['chores4irl']), 'chores4irl*', false],
    ['wildcard literally in the list is refused', owned(['*']), '*', false],
    ['empty app id never matches an empty share', owned(['']), '', false],
    [
      'share on an operator row grants nothing extra',
      { ...operator, sharedApps: ['x'] },
      'x',
      true,
    ],
    [
      'share on an unknown owner grants nothing',
      { ...UNKNOWN, sharedApps: ['chores4irl'] },
      'chores4irl',
      false,
    ],
    [
      'app row with no owner id grants nothing',
      { ownerKind: 'app', ownerAppId: null, sharedApps: ['chores4irl'] },
      'chores4irl',
      false,
    ],
    ['empty share list is owner only', owned([]), 'chores4irl', false],
    ['operator owned is usable by any app', operator, 'urls4irl', true],
    ['operator owned is usable by an empty app id', operator, '', true],
    ['operator owned is usable by a wildcard app id', operator, '*', true],
    ['app owned is usable by its owner', owned([]), 'urls4irl', true],
    ['app owned is not usable by a prefix of the owner', owned([]), 'urls4', false],
    ['app owned is not usable by an empty app id', owned([]), '', false],
    ['unknown owner kind fails closed', { ...UNKNOWN, sharedApps: [] }, 'urls4irl', false],
  ])('%s', (_label, destination, appId, expected) => {
    expect(destinationUsableBy({ destination, appId })).toBe(expected);
  });
});
