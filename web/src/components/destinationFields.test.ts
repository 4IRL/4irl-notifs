import { describe, expect, it } from 'vitest';

import {
  fieldsFor,
  inputAttributesFor,
  isUrlField,
  URL_INPUT_ATTRIBUTES,
} from './destinationFields';

function fieldOf({ type, key }: { type: 'ntfy' | 'discord' | 'webhook'; key: string }) {
  const field = fieldsFor(type).find((candidate) => candidate.key === key);
  if (field === undefined) {
    throw new Error(`no ${key} field on ${type}`);
  }
  return field;
}

describe('isUrlField', () => {
  it('is true for the webhook and Discord URL secret fields', () => {
    expect(isUrlField(fieldOf({ type: 'webhook', key: 'url' }))).toBe(true);
    expect(isUrlField(fieldOf({ type: 'discord', key: 'webhook_url' }))).toBe(true);
  });

  it('is false for the signing secret, the ntfy token and config fields', () => {
    expect(isUrlField(fieldOf({ type: 'webhook', key: 'signing_secret' }))).toBe(false);
    expect(isUrlField(fieldOf({ type: 'ntfy', key: 'access_token' }))).toBe(false);
    expect(isUrlField(fieldOf({ type: 'ntfy', key: 'topic' }))).toBe(false);
  });

  it('is false for a config field that reuses a URL key name', () => {
    expect(isUrlField({ key: 'url', section: 'config', label: 'x', requiredOnAdd: false })).toBe(
      false,
    );
  });
});

describe('URL_INPUT_ATTRIBUTES', () => {
  it('is the plain-text URL attribute set', () => {
    expect(URL_INPUT_ATTRIBUTES).toEqual({
      type: 'text',
      inputMode: 'url',
      autoComplete: 'off',
      autoCapitalize: 'none',
      autoCorrect: 'off',
      spellCheck: false,
    });
  });
});

describe('inputAttributesFor', () => {
  it('returns the URL attributes for a URL field whether or not it is masked', () => {
    const field = fieldOf({ type: 'webhook', key: 'url' });
    expect(inputAttributesFor({ field, masked: true })).toEqual(URL_INPUT_ATTRIBUTES);
    expect(inputAttributesFor({ field, masked: false })).toEqual(URL_INPUT_ATTRIBUTES);
  });

  it('masks a non-URL secret and asks for new-password autocomplete', () => {
    const field = fieldOf({ type: 'ntfy', key: 'access_token' });
    expect(inputAttributesFor({ field, masked: true })).toEqual({
      type: 'password',
      autoComplete: 'new-password',
    });
  });

  it('shows an unmasked secret as text but keeps new-password autocomplete', () => {
    const field = fieldOf({ type: 'webhook', key: 'signing_secret' });
    expect(inputAttributesFor({ field, masked: false })).toEqual({
      type: 'text',
      autoComplete: 'new-password',
    });
  });

  it('gives a config field plain text with autocomplete off', () => {
    const field = fieldOf({ type: 'ntfy', key: 'topic' });
    expect(inputAttributesFor({ field, masked: false })).toEqual({
      type: 'text',
      autoComplete: 'off',
    });
  });
});
