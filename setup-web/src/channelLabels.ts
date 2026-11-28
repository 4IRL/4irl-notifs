import type { ExtraChannel } from './params';
import { strings } from './strings';

// CopyField labels the page always shows; a channel's field label must never equal one.
const RESERVED_KEYS: ReadonlySet<string> = new Set([
  strings.labelServiceUrl,
  strings.labelUsername,
  strings.labelPersonalTopic,
  strings.labelBroadcastTopic,
  strings.labelDefaultServer,
]);

function clashingIndexes(displays: string[]): Set<number> {
  const keys = displays.map((display) => strings.channelTopicLabel(display));
  const counts = new Map<string, number>();
  keys.forEach((key) => counts.set(key, (counts.get(key) ?? 0) + 1));
  const clashing = new Set<number>();
  keys.forEach((key, index) => {
    if (RESERVED_KEYS.has(key) || (counts.get(key) ?? 0) > 1) {
      clashing.add(index);
    }
  });
  return clashing;
}

/**
 * The display label of each channel, in order, guaranteed distinct among the channels and
 * from the page's fixed field labels (as `channelTopicLabel` keys). Every clashing entry
 * gets ` (<id>)` appended, round by round (each round judged on the state at its start),
 * for at most `maxRounds` rounds (default: one per entry). If a clash remains, every entry
 * becomes `Channel <id>`, which is distinct because ids are unique.
 */
export function distinctChannelLabels({
  channels,
  maxRounds = channels.length,
}: {
  channels: ReadonlyArray<Pick<ExtraChannel, 'channel' | 'label'>>;
  maxRounds?: number;
}): string[] {
  let displays = channels.map(({ label }) => label);
  for (let round = 0; round < maxRounds; round += 1) {
    const clashing = clashingIndexes(displays);
    if (clashing.size === 0) {
      return displays;
    }
    displays = displays.map((display, index) =>
      clashing.has(index)
        ? strings.channelLabelWithId({ label: display, channel: channels[index].channel })
        : display,
    );
  }
  if (clashingIndexes(displays).size === 0) {
    return displays;
  }
  return channels.map(({ channel }) => strings.channelFallbackLabel(channel));
}
