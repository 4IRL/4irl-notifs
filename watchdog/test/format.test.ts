import { describe, expect, it } from 'vitest';
import { buildNameResolver, discordName } from '../src/format';

describe('discordName', () => {
  it('keeps a code-formatted id for a target with no spec', () => {
    expect(discordName({ id: 'ntfy', spec: undefined, ambiguous: false })).toBe('`ntfy`');
  });

  it('cuts a display label to 80 code points before escaping, so no escape pair is split', () => {
    const name = discordName({ id: 'probe-1', spec: { label: 'a/b', displayLabel: '*'.repeat(90) }, ambiguous: false });
    expect(name).toBe(`**${'\\*'.repeat(79)}…**`);
  });

  it('cuts the label, app and name independently in a disambiguated name', () => {
    const name = discordName({
      id: 'probe-1',
      spec: { label: `${'b'.repeat(90)}/${'_'.repeat(90)}`, displayLabel: 'a'.repeat(90) },
      ambiguous: true,
    });
    expect(name).toBe(`**${'a'.repeat(79)}… (${'b'.repeat(79)}… / ${'\\_'.repeat(79)}…)**`);
  });
});

describe('buildNameResolver', () => {
  it('adds the app and name suffix only when two names collide', () => {
    const nameOf = buildNameResolver(
      new Map([
        ['probe-1', { label: 'a/x', displayLabel: 'Same' }],
        ['probe-2', { label: 'b/y', displayLabel: 'Same' }],
        ['probe-3', { label: 'c/z', displayLabel: null }],
      ]),
    );
    expect(nameOf('probe-1')).toBe('**Same (a / x)**');
    expect(nameOf('probe-2')).toBe('**Same (b / y)**');
    expect(nameOf('probe-3')).toBe('**c / z**');
    expect(nameOf('delivery-api')).toBe('`delivery-api`');
  });
});
