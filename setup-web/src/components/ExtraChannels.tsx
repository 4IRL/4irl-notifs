import type { ReactNode } from 'react';

import { distinctChannelLabels } from '../channelLabels';
import { subscribeHref } from '../ntfyLinks';
import type { ExtraChannel } from '../params';
import { strings } from '../strings';
import { CopyField } from './CopyField';

interface ExtraChannelsProps {
  channels: ReadonlyArray<ExtraChannel>;
  oneTap: boolean;
  intro: ReactNode;
}

// Disclosure of the link's extra personal channels, shown inside a subscribe step. The
// native <details> starts open for 3 or fewer channels. Label text is rendered as React
// text only, never parsed as HTML. The disclosure's open state resets when the Android
// variant remounts (one-tap vs copy-only); accepted and documented.
export function ExtraChannels({ channels, oneTap, intro }: ExtraChannelsProps) {
  if (channels.length === 0) {
    return null;
  }
  const labels = distinctChannelLabels({ channels });
  return (
    <details className="setup-page__channels" open={channels.length <= 3}>
      <summary className="setup-page__channels-summary">
        {strings.channelsSummary(channels.length)}
      </summary>
      <p>{intro}</p>
      <ul className="setup-page__channel-list" role="list">
        {channels.map(({ channel, topic }, index) => (
          <li className="setup-page__channel" key={channel}>
            {oneTap && (
              <a
                className="setup-page__primary setup-page__primary--secondary"
                href={subscribeHref(topic)}
              >
                {strings.channelOneTap(labels[index])}
              </a>
            )}
            <CopyField label={strings.channelTopicLabel(labels[index])} value={topic} />
          </li>
        ))}
      </ul>
    </details>
  );
}
