import { describe, expect, it } from 'vitest';

import { GOLDEN_SETUP_LINK } from './goldenLink.test-support';
import {
  CHANNEL_LABEL_MAX_LENGTH,
  EXTRA_CHANNELS_MAX,
  NAME_MAX_LENGTH,
  NTFY_SERVER,
  NTFY_TOPIC_MAX_LENGTH,
  parseSetupParams,
} from './params';

const VALID_USER = 'u_v4sf4e5teivpe3zi';

describe('parseSetupParams', () => {
  it('derives topics and falls back to app for the display name', () => {
    expect(parseSetupParams(`?app=tasktracker&user=${VALID_USER}`)).toEqual({
      ok: true,
      app: 'tasktracker',
      user: VALID_USER,
      displayName: 'tasktracker',
      nameIsFallback: true,
      returnUrl: null,
      personalTopic: 'tasktracker-v4sf4e5teivpe3zi-all',
      broadcastTopic: 'tasktracker-broadcast',
      extraChannels: [],
    });
  });

  it('accepts a search string without the leading question mark', () => {
    const result = parseSetupParams(`app=tasktracker&user=${VALID_USER}`);
    expect(result.ok).toBe(true);
  });

  it('uses a trimmed name as the display name', () => {
    const result = parseSetupParams(
      `?app=tasktracker&user=${VALID_USER}&name=%20Task%20Tracker%20`,
    );
    expect(result).toMatchObject({
      ok: true,
      displayName: 'Task Tracker',
      nameIsFallback: false,
    });
  });

  it('accepts the example link from docs/app-integration-guide.md', () => {
    // Keep in sync with "Link your users to the setup page" in docs/app-integration-guide.md.
    const exampleLink =
      'https://notifs-setup.4irl.app/?app=chores4irl&user=u_v4sf4e5teivpe3zi&name=Chores4irl&return=https%3A%2F%2Fchores.4irl.app%2F';
    expect(parseSetupParams(new URL(exampleLink).search)).toMatchObject({
      ok: true,
      app: 'chores4irl',
      user: 'u_v4sf4e5teivpe3zi',
      displayName: 'Chores4irl',
      nameIsFallback: false,
      returnUrl: 'https://chores.4irl.app/',
    });
  });

  it('exposes the ntfy server constant without a trailing slash', () => {
    expect(NTFY_SERVER).toBe('https://notifs.4irl.app');
  });

  describe('invalid app or user', () => {
    const cases: Array<[string, string]> = [
      ['missing app', `?user=${VALID_USER}`],
      ['empty app', `?app=&user=${VALID_USER}`],
      ['missing user', '?app=tasktracker'],
      ['empty user', '?app=tasktracker&user='],
      ['no params at all', ''],
      ['reserved app everyone', `?app=everyone&user=${VALID_USER}`],
      ['uppercase app', `?app=TaskTracker&user=${VALID_USER}`],
      ['hyphenated app', `?app=task-tracker&user=${VALID_USER}`],
      ['leading underscore app', `?app=_tasktracker&user=${VALID_USER}`],
      ['64-char app', `?app=${'a'.repeat(64)}&user=${VALID_USER}`],
      ['user without u_ prefix', '?app=tasktracker&user=v4sf4e5teivpe3zi'],
      ['user with 0', '?app=tasktracker&user=u_v4sf4e5teivpe3z0'],
      ['user with 1', '?app=tasktracker&user=u_v4sf4e5teivpe3z1'],
      ['user with 8', '?app=tasktracker&user=u_v4sf4e5teivpe3z8'],
      ['user with 9', '?app=tasktracker&user=u_v4sf4e5teivpe3z9'],
      ['user with uppercase', '?app=tasktracker&user=u_V4sf4e5teivpe3zi'],
      ['user with 15 hash chars', '?app=tasktracker&user=u_v4sf4e5teivpe3z'],
      ['user with 17 hash chars', '?app=tasktracker&user=u_v4sf4e5teivpe3zia'],
    ];

    it.each(cases)('returns ok:false for %s', (_label, search) => {
      expect(parseSetupParams(search)).toEqual({ ok: false });
    });

    it('accepts a 63-char app (the pattern maximum)', () => {
      const app = 'a'.repeat(63);
      expect(parseSetupParams(`?app=${app}&user=${VALID_USER}`)).toMatchObject({ ok: true, app });
    });
  });

  describe('name handling', () => {
    const base = `?app=tasktracker&user=${VALID_USER}`;

    it.each([
      ['whitespace only', '%20%20%20'],
      ['empty', ''],
      ['65 chars after trim', 'a'.repeat(NAME_MAX_LENGTH + 1)],
      ['65 chars after trim with surrounding spaces', `%20${'a'.repeat(NAME_MAX_LENGTH + 1)}%20`],
    ])('falls back to app for a name that is %s', (_label, name) => {
      expect(parseSetupParams(`${base}&name=${name}`)).toMatchObject({
        ok: true,
        displayName: 'tasktracker',
        nameIsFallback: true,
      });
    });

    it('keeps a 64-char name', () => {
      const name = 'a'.repeat(NAME_MAX_LENGTH);
      expect(parseSetupParams(`${base}&name=${name}`)).toMatchObject({
        displayName: name,
        nameIsFallback: false,
      });
    });

    it('counts the name cap in characters, not UTF-16 units', () => {
      const name = '\u{1F600}'.repeat(NAME_MAX_LENGTH);
      expect(parseSetupParams(`${base}&name=${encodeURIComponent(name)}`)).toMatchObject({
        displayName: name,
        nameIsFallback: false,
      });
      const tooLong = '\u{1F600}'.repeat(NAME_MAX_LENGTH + 1);
      expect(parseSetupParams(`${base}&name=${encodeURIComponent(tooLong)}`)).toMatchObject({
        displayName: 'tasktracker',
        nameIsFallback: true,
      });
    });

    it.each([
      ['a control character', 'Task%00Tracker'],
      ['a newline in the middle', 'Task%0ATracker'],
      ['a bidi override (U+202E)', 'Task%E2%80%AETracker'],
      ['a zero-width space (U+200B)', 'Task%E2%80%8BTracker'],
    ])('falls back to app for a name containing %s', (_label, name) => {
      expect(parseSetupParams(`${base}&name=${name}`)).toMatchObject({
        ok: true,
        displayName: 'tasktracker',
        nameIsFallback: true,
      });
    });

    it('keeps markup-looking text as literal text', () => {
      expect(parseSetupParams(`${base}&name=%3Cb%3E`)).toMatchObject({
        displayName: '<b>',
        nameIsFallback: false,
      });
    });

    it('falls back to app when name is absent', () => {
      expect(parseSetupParams(base)).toMatchObject({ nameIsFallback: true });
    });
  });

  describe('return handling', () => {
    const base = `?app=tasktracker&user=${VALID_USER}`;
    const parseReturn = (raw: string) =>
      parseSetupParams(`${base}&return=${encodeURIComponent(raw)}`);

    it.each([
      ['apex', 'https://4irl.app/', 'https://4irl.app/'],
      [
        'subdomain with path and query',
        'https://chores.4irl.app/a/b?x=1',
        'https://chores.4irl.app/a/b?x=1',
      ],
      ['an uppercase host', 'https://APP.4IRL.APP/', 'https://app.4irl.app/'],
      ['an explicit default port', 'https://app.4irl.app:443/', 'https://app.4irl.app/'],
      ['an uppercase scheme', 'HTTPS://app.4irl.app/', 'https://app.4irl.app/'],
      ['a propersi.app apex', 'https://propersi.app/', 'https://propersi.app/'],
      [
        'a propersi.app subdomain with path and query',
        'https://apps.propersi.app/x?y=1',
        'https://apps.propersi.app/x?y=1',
      ],
      [
        'an uppercase propersi.app host',
        'HTTPS://APPS.PROPERSI.APP/',
        'https://apps.propersi.app/',
      ],
      [
        'a propersi.app explicit default port',
        'https://birthdays.propersi.app:443/',
        'https://birthdays.propersi.app/',
      ],
    ])('accepts %s', (_label, raw, href) => {
      expect(parseReturn(raw)).toMatchObject({ ok: true, returnUrl: href });
    });

    it.each([
      ['http', 'http://app.4irl.app/'],
      ['javascript', 'javascript:alert(1)'],
      ['data', 'data:text/html,hi'],
      ['protocol-relative', '//evil.com'],
      ['relative', '/x'],
      ['foreign host', 'https://evil.com'],
      ['suffix lookalike', 'https://4irl.app.evil.com'],
      ['prefix lookalike', 'https://evil4irl.app'],
      ['domain in the query', 'https://evil.com/?a=.4irl.app'],
      ['credentials', 'https://user:pw@app.4irl.app'],
      ['non-default port', 'https://app.4irl.app:8443/'],
      ['trailing-dot host', 'https://4irl.app./'],
      ['backslash authority trick', 'https://evil.com\\@app.4irl.app/'],
      ['percent-encoded dot in the host', 'https://app.4irl.app%2eevil.com/'],
      ['propersi prefix lookalike', 'https://evilpropersi.app'],
      ['propersi not-prefixed lookalike', 'https://notpropersi.app'],
      ['propersi suffix lookalike', 'https://propersi.app.evil.com'],
      ['propersi.com', 'https://propersi.com'],
      ['propersi domain in the query', 'https://evil.com/?a=.propersi.app'],
      ['propersi credentials', 'https://u:pw@birthdays.propersi.app'],
      ['propersi non-default port', 'https://birthdays.propersi.app:8443/'],
      ['propersi http', 'http://birthdays.propersi.app/'],
      ['propersi trailing-dot host', 'https://propersi.app./'],
      ['propersi backslash authority trick', 'https://evil.com\\@birthdays.propersi.app/'],
      ['propersi percent-encoded dot', 'https://birthdays.propersi.app%2eevil.com/'],
      ['empty', ''],
      [
        'raw length 401',
        `https://app.4irl.app/${'a'.repeat(401 - 'https://app.4irl.app/'.length)}`,
      ],
      ['normalized href over 400', `https://app.4irl.app/${'é'.repeat(150)}`],
    ])('drops %s without failing the page', (_label, raw) => {
      expect(parseReturn(raw)).toMatchObject({ ok: true, returnUrl: null });
    });

    it('accepts exactly 400 characters', () => {
      const prefix = 'https://app.4irl.app/';
      const raw = `${prefix}${'a'.repeat(400 - prefix.length)}`;
      expect(raw).toHaveLength(400);
      expect(parseReturn(raw)).toMatchObject({ returnUrl: raw });
    });

    it('accepts exactly 400 characters on propersi.app and drops 401', () => {
      const prefix = 'https://birthdays.propersi.app/';
      const raw = `${prefix}${'a'.repeat(400 - prefix.length)}`;
      expect(raw).toHaveLength(400);
      expect(parseReturn(raw)).toMatchObject({ returnUrl: raw });
      expect(parseReturn(`${raw}a`)).toMatchObject({ ok: true, returnUrl: null });
    });

    it('uses only the first occurrence of a repeated return', () => {
      const result = parseSetupParams(
        `${base}&return=https%3A%2F%2Fa.4irl.app%2F&return=https%3A%2F%2Fb.4irl.app%2F`,
      );
      expect(result).toMatchObject({ returnUrl: 'https://a.4irl.app/' });
    });

    it('does not fall through to a valid later duplicate when the first is invalid', () => {
      const result = parseSetupParams(
        `${base}&return=https%3A%2F%2Fevil.com%2F&return=https%3A%2F%2Fb.4irl.app%2F`,
      );
      expect(result).toMatchObject({ returnUrl: null });
    });
  });

  describe('channel handling', () => {
    const base = `?app=tasktracker&user=${VALID_USER}`;
    const hash = 'v4sf4e5teivpe3zi';

    function channelsOf(search: string) {
      const result = parseSetupParams(search);
      if (!result.ok) {
        throw new Error('expected ok');
      }
      return result.extraChannels;
    }

    function link(...values: string[]): string {
      return base + values.map((value) => `&channel=${encodeURIComponent(value)}`).join('');
    }

    it('keeps two valid channels in URL order with composed topics', () => {
      expect(channelsOf(link('k2:Two', 'k1:One'))).toEqual([
        {
          channel: 'k2',
          label: 'Two',
          labelIsFallback: false,
          topic: `tasktracker-${hash}-k2`,
        },
        {
          channel: 'k1',
          label: 'One',
          labelIsFallback: false,
          topic: `tasktracker-${hash}-k1`,
        },
      ]);
    });

    it.each([
      ['hyphen', 'k-1:X'],
      ['uppercase', 'K1:X'],
      ['leading underscore', '_k1:X'],
      ['33 characters', `${'a'.repeat(33)}:X`],
      ['reserved all', 'all:X'],
      ['empty value', ''],
      ['empty id', ':X'],
    ])('drops an entry with %s and keeps the others', (_name, bad) => {
      const channels = channelsOf(link(bad, 'k1:One'));
      expect(channels.map((entry) => entry.channel)).toEqual(['k1']);
    });

    it('keeps a 32 character id', () => {
      const id = 'a'.repeat(32);
      expect(channelsOf(link(`${id}:X`)).map((entry) => entry.channel)).toEqual([id]);
    });

    it('keeps the first entry of a repeated id even with a fallback label', () => {
      expect(channelsOf(link('k1', 'k1:Valid'))).toMatchObject([
        { channel: 'k1', label: 'k1', labelIsFallback: true },
      ]);
    });

    it('drops an id that makes the topic 65 characters and keeps 64', () => {
      const app = 'a'.repeat(40);
      const prefixLength = `${app}-${hash}-`.length;
      const fits = 'b'.repeat(NTFY_TOPIC_MAX_LENGTH - prefixLength);
      const tooLong = 'b'.repeat(NTFY_TOPIC_MAX_LENGTH - prefixLength + 1);
      const search = `?app=${app}&user=${VALID_USER}&channel=${fits}%3AOk&channel=${tooLong}%3ANo`;
      const result = parseSetupParams(search);
      expect(result).toMatchObject({ ok: true });
      if (result.ok) {
        expect(result.extraChannels.map((entry) => entry.topic.length)).toEqual([
          NTFY_TOPIC_MAX_LENGTH,
        ]);
      }
    });

    it('splits on the first colon only', () => {
      expect(channelsOf(link('k1:Time: 7pm'))).toMatchObject([
        { channel: 'k1', label: 'Time: 7pm', labelIsFallback: false },
      ]);
    });

    it('trims the label', () => {
      expect(channelsOf(link('k1:  Padded  '))).toMatchObject([{ label: 'Padded' }]);
    });

    it.each([
      ['33 code points', `k1:${'x'.repeat(CHANNEL_LABEL_MAX_LENGTH + 1)}`],
      ['whitespace only', 'k1:   '],
      ['zero-width character', 'k1:A\u200BB'],
      ['bidi override', 'k1:A\u202EB'],
      ['control character', 'k1:A\tB'],
      ['33 emoji code points', `k1:${'\u{1F600}'.repeat(CHANNEL_LABEL_MAX_LENGTH + 1)}`],
      ['no label', 'k1'],
      ['empty label', 'k1:'],
      ['ZWJ emoji sequence', 'k1:\u{1F468}‍\u{1F469}‍\u{1F467}'],
    ])('falls back to the id for a label with %s', (_name, value) => {
      expect(channelsOf(link(value))).toEqual([
        {
          channel: 'k1',
          label: 'k1',
          labelIsFallback: true,
          topic: `tasktracker-${hash}-k1`,
        },
      ]);
    });

    it('counts a label of 32 emoji as 32 code points', () => {
      const label = '\u{1F600}'.repeat(CHANNEL_LABEL_MAX_LENGTH);
      expect(channelsOf(link(`k1:${label}`))).toMatchObject([{ label, labelIsFallback: false }]);
    });

    it('keeps only the first EXTRA_CHANNELS_MAX valid entries', () => {
      const values = Array.from(
        { length: EXTRA_CHANNELS_MAX + 5 },
        (_, index) => `k${index}:L${index}`,
      );
      const channels = channelsOf(link(...values));
      expect(channels).toHaveLength(EXTRA_CHANNELS_MAX);
      expect(channels[EXTRA_CHANNELS_MAX - 1].channel).toBe(`k${EXTRA_CHANNELS_MAX - 1}`);
    });

    it('does not count invalid entries toward the cap', () => {
      const invalid = Array.from({ length: 5 }, (_, index) => `BAD${index}:X`);
      const valid = Array.from(
        { length: EXTRA_CHANNELS_MAX + 5 },
        (_, index) => `k${index}:L${index}`,
      );
      const channels = channelsOf(link(...invalid, ...valid));
      expect(channels).toHaveLength(EXTRA_CHANNELS_MAX);
      expect(channels[0].channel).toBe('k0');
    });

    it('still returns ok false for invalid app or user with channels present', () => {
      expect(parseSetupParams(`?app=BAD&user=${VALID_USER}&channel=k1%3AOne`)).toEqual({
        ok: false,
      });
      expect(parseSetupParams('?app=tasktracker&user=nope&channel=k1%3AOne')).toEqual({
        ok: false,
      });
    });

    it('parses the golden link', () => {
      const search = new URL(GOLDEN_SETUP_LINK).search;
      expect(parseSetupParams(search)).toMatchObject({
        ok: true,
        displayName: 'Dates',
        returnUrl: 'https://dates.4irl.app/',
        extraChannels: [
          {
            channel: 'k12',
            label: 'Anniversary',
            labelIsFallback: false,
            topic: 'apps_birthdays-v4sf4e5teivpe3zi-k12',
          },
          {
            channel: 'k3',
            label: 'Other kinds',
            labelIsFallback: false,
            topic: 'apps_birthdays-v4sf4e5teivpe3zi-k3',
          },
        ],
      });
    });
  });

  describe('unknown and duplicate params', () => {
    it('ignores unrecognized params', () => {
      const plain = parseSetupParams(`?app=tasktracker&user=${VALID_USER}`);
      const withExtra = parseSetupParams(`?app=tasktracker&user=${VALID_USER}&foo=bar`);
      expect(withExtra).toEqual(plain);
    });

    it('uses only the first occurrence of a repeated app', () => {
      const result = parseSetupParams(`?app=first&app=second&user=${VALID_USER}`);
      expect(result).toMatchObject({
        ok: true,
        app: 'first',
        personalTopic: 'first-v4sf4e5teivpe3zi-all',
        broadcastTopic: 'first-broadcast',
      });
    });

    it('uses only the first occurrence of a repeated user', () => {
      const result = parseSetupParams(
        `?app=tasktracker&user=${VALID_USER}&user=u_aaaaaaaaaaaaaaaa`,
      );
      expect(result).toMatchObject({ ok: true, user: VALID_USER });
    });

    it('does not fall through to a valid later duplicate when the first is invalid', () => {
      expect(parseSetupParams(`?app=BAD&app=tasktracker&user=${VALID_USER}`)).toEqual({
        ok: false,
      });
    });
  });
});
