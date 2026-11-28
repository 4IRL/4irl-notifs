import { render, screen } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { channelsFrom } from '../extraChannels.test-support';
import { QR_LINK_MAX_BYTES } from '../params';
import type { ExtraChannel } from '../params';
import { strings } from '../strings';
import { QrHandoff } from './QrHandoff';

const qrValues = vi.hoisted(() => ({ calls: [] as string[] }));

// Deliberately NOT replacing the encoder: the real qrcode.react throws when the link
// exceeds the QR capacity, which is what this guards against. The wrapper only records
// the encoded value so the tests can inspect it.
vi.mock('qrcode.react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('qrcode.react')>();
  return {
    ...actual,
    QRCodeSVG: (props: { value: string }) => {
      qrValues.calls.push(props.value);
      return createElement(actual.QRCodeSVG, props as never);
    },
  };
});

const PRODUCTION_ORIGIN = 'https://notifs-setup.4irl.app';
const USER = 'u_abcdefghijklmnop';
const EMOJI = '\u{1F600}';
const APP = 'a'.repeat(63);

// jsdom's origin is shorter than production's, which would understate the byte length.
beforeEach(() => {
  vi.stubGlobal('location', new URL(`${PRODUCTION_ORIGIN}/`));
  qrValues.calls.length = 0;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function utf8Length(value: string): number {
  return new TextEncoder().encode(value).length;
}

/** Mirrors QrHandoff's link construction (no return, no name) to measure the final href. */
function hrefFor(channels: ReadonlyArray<ExtraChannel>): string {
  const link = new URL('/', PRODUCTION_ORIGIN);
  link.searchParams.set('app', APP);
  link.searchParams.set('user', USER);
  for (const { channel, label, labelIsFallback } of channels) {
    link.searchParams.append('channel', labelIsFallback ? channel : `${channel}:${label}`);
  }
  return link.href;
}

function renderWith({
  name = null,
  returnUrl = null,
  extraChannels,
}: {
  name?: string | null;
  returnUrl?: string | null;
  extraChannels: ReadonlyArray<ExtraChannel>;
}) {
  render(
    <QrHandoff
      app={APP}
      user={USER}
      name={name}
      returnUrl={returnUrl}
      extraChannels={extraChannels}
    />,
  );
}

describe('QrHandoff capacity', () => {
  it('renders the real QR svg for the worst-case combination of params', () => {
    const prefix = 'https://a.4irl.app/?q=';
    const returnUrl = `${prefix}${'['.repeat(400 - prefix.length)}`;
    const name = EMOJI.repeat(64);

    renderWith({ name, returnUrl, extraChannels: [] });

    const qr = screen.getByRole('img', { name: strings.qrAriaLabel });
    expect(qr.querySelector('svg')).not.toBeNull();
    expect(screen.queryByText(strings.qrChannelsOmitted)).toBeNull();
  });

  it('drops every channel and shows the note for 20 worst-case channels', () => {
    const prefix = 'https://a.4irl.app/?q=';
    const returnUrl = `${prefix}${'['.repeat(400 - prefix.length)}`;
    const entries = Array.from({ length: 20 }, (_, index) => `k${index}:${EMOJI.repeat(32)}`);
    const extraChannels = channelsFrom(entries);
    expect(extraChannels).toHaveLength(20);

    renderWith({ name: EMOJI.repeat(64), returnUrl, extraChannels });

    const qr = screen.getByRole('img', { name: strings.qrAriaLabel });
    expect(qr.querySelector('svg')).not.toBeNull();
    expect(qrValues.calls.at(-1)).not.toContain('channel=');
    expect(screen.getByText(strings.qrChannelsOmitted)).toBeInTheDocument();
  });

  it('puts 2 short channels in the QR value with no note', () => {
    renderWith({ extraChannels: channelsFrom(['k12:Anniversary', 'k3:Other kinds']) });

    const value = qrValues.calls.at(-1) ?? '';
    expect(new URL(value).searchParams.getAll('channel')).toEqual([
      'k12:Anniversary',
      'k3:Other kinds',
    ]);
    expect(screen.queryByText(strings.qrChannelsOmitted)).toBeNull();
  });

  it('omits the label from the QR for a fallback label', () => {
    renderWith({ extraChannels: channelsFrom(['k7']) });

    const value = qrValues.calls.at(-1) ?? '';
    expect(new URL(value).searchParams.getAll('channel')).toEqual(['k7']);
  });

  describe('boundary at QR_LINK_MAX_BYTES', () => {
    // Five full multibyte-label channels, plus a sixth whose label mixes emoji (12 encoded
    // characters each) and ASCII (1 each) so the href lands on an exact byte length.
    function channelsWithHrefLength(target: number): ExtraChannel[] {
      const fixed = Array.from({ length: 5 }, (_, index) => `k${index}:${EMOJI.repeat(32)}`);
      const base = utf8Length(hrefFor(channelsFrom([...fixed, 'k9:a'])));
      const delta = target - base;
      for (let emojiCount = 0; emojiCount <= 31; emojiCount += 1) {
        for (let asciiCount = 1; asciiCount + emojiCount <= 32; asciiCount += 1) {
          if (emojiCount * 12 + (asciiCount - 1) === delta) {
            const label = `${EMOJI.repeat(emojiCount)}${'a'.repeat(asciiCount)}`;
            return channelsFrom([...fixed, `k9:${label}`]);
          }
        }
      }
      throw new Error(`no label reaches ${target} bytes (delta ${delta})`);
    }

    it('keeps the channels at exactly 2331 bytes', () => {
      const extraChannels = channelsWithHrefLength(QR_LINK_MAX_BYTES);
      expect(utf8Length(hrefFor(extraChannels))).toBe(QR_LINK_MAX_BYTES);

      renderWith({ extraChannels });

      expect(new URL(qrValues.calls.at(-1) ?? '').searchParams.getAll('channel')).toHaveLength(6);
      expect(screen.queryByText(strings.qrChannelsOmitted)).toBeNull();
    });

    it('drops the channels at 2332 bytes and shows the note', () => {
      const extraChannels = channelsWithHrefLength(QR_LINK_MAX_BYTES + 1);
      expect(utf8Length(hrefFor(extraChannels))).toBe(QR_LINK_MAX_BYTES + 1);

      renderWith({ extraChannels });

      expect(qrValues.calls.at(-1)).not.toContain('channel=');
      expect(screen.getByText(strings.qrChannelsOmitted)).toBeInTheDocument();
    });
  });
});
