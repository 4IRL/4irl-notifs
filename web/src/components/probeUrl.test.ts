import { describe, expect, it } from 'vitest';

import { strings } from '../strings';
import { accessHostOf, displayProbeUrl, withHttpsScheme } from './probeUrl';

describe('withHttpsScheme', () => {
  it.each([
    ['', ''],
    ['   ', ''],
    [' example.com/x ', 'https://example.com/x'],
    ['example.com', 'https://example.com'],
    ['localhost:8080', 'https://localhost:8080'],
    ['http://x', 'http://x'],
    ['https://x.com', 'https://x.com'],
    ['HTTPS://X.com', 'https://X.com'],
    ['HTTP://X.com', 'http://X.com'],
    ['ftp://x', 'ftp://x'],
    ['//host', '//host'],
  ])('maps %j to %j', (input, expected) => {
    expect(withHttpsScheme(input)).toBe(expected);
  });

  it('never double-prefixes', () => {
    const once = withHttpsScheme('example.com');
    expect(withHttpsScheme(once)).toBe(once);
  });
});

describe('displayProbeUrl', () => {
  it.each([
    ['https://urls4irl.app/health', 'urls4irl.app/health'],
    ['https://host.example', 'host.example/'],
    ['https://host.example:8443/a/b', 'host.example:8443/a/b'],
    ['https://zq-user:zq-pw@host.example/p?token=SECRET#frag', 'host.example/p'],
    ['https://host.example/p?x=1', 'host.example/p'],
  ])('shows host and path only for %s', (url, expected) => {
    expect(displayProbeUrl(url)).toBe(expected);
  });

  it('fails closed on an unparsable value', () => {
    expect(displayProbeUrl('not a url token=SECRET')).toBe(strings.noValue);
    expect(displayProbeUrl('')).toBe(strings.noValue);
  });
});

describe('accessHostOf', () => {
  it.each([
    ['https://chores.4irl.app/healthz', 'chores.4irl.app'],
    ['https://Chores.4irl.app./healthz', 'chores.4irl.app'],
    ['chores.4irl.app', 'chores.4irl.app'],
    ['https://chores.4irl.app:443/x', 'chores.4irl.app'],
    ['HTTPS://CHORES.4IRL.APP', 'chores.4irl.app'],
  ])('returns the host for %s', (url, expected) => {
    expect(accessHostOf(url)).toBe(expected);
  });

  it.each([
    ['https://chores.4irl.app:8443/x'],
    ['http://chores.4irl.app/x'],
    ['https://192.168.1.10/x'],
    ['https://[::1]/x'],
    ['https://localhost/x'],
    ['https://app.localhost/x'],
    ['https://intranet/x'],
    ['https://bücher.example/x'],
    ['https://user:pw@chores.4irl.app'],
    ['https://@chores.4irl.app'],
    ['https://exa mple.com'],
    ['https://my_host.example/x'],
    ['https://-bad.example/x'],
    ['https://bad-.example/x'],
    [''],
  ])('returns null for %s', (url) => {
    expect(accessHostOf(url)).toBeNull();
  });
});
