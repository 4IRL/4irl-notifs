import type { DestinationSummary } from '../api/deliveryClient';
import { strings } from '../strings';

const MASKED_HOST_PATTERN = /^https:\/\/([A-Za-z0-9.-]+(?::\d{1,5})?)\/\*{4}$/;

/** What a destination points at: its type, plus the host (webhook) or topic (ntfy). */
export function targetLabelOf(destination: DestinationSummary): string {
  if (destination.type === 'discord') {
    return strings.destinationTypeLabels.discord;
  }
  if (destination.type === 'ntfy') {
    return strings.destinationTargetWithDetail({
      type: strings.destinationTypeLabels.ntfy,
      detail: strings.destinationTarget({ topic: destination.config.topic ?? '' }),
    });
  }
  const host = MASKED_HOST_PATTERN.exec(destination.secrets.url ?? '')?.[1];
  if (host === undefined) {
    return strings.destinationTypeLabels.webhook;
  }
  return strings.destinationTargetWithDetail({
    type: strings.destinationTypeLabels.webhook,
    detail: host,
  });
}
