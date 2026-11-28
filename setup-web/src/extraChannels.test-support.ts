import { parseSetupParams } from './params';
import type { ExtraChannel } from './params';

const BASE = '?app=chores4irl&user=u_abcdefghijklmnop';

/** Builds the `channel=` query fragment for `id:label` entries. */
export function channelQuery(entries: string[]): string {
  return entries.map((entry) => `&channel=${encodeURIComponent(entry)}`).join('');
}

/** Parses `id:label` entries through the real parser, so fixtures match the page. */
export function channelsFrom(entries: string[]): ExtraChannel[] {
  const params = parseSetupParams(`${BASE}${channelQuery(entries)}`);
  if (!params.ok) throw new Error('fixture link must parse');
  return [...params.extraChannels];
}
