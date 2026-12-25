import type { DestinationSummary, DestinationType } from '../api/deliveryClient';
import { strings } from '../strings';

export const MASKED_HOST_PATTERN = /^https:\/\/([A-Za-z0-9.-]+(?::\d{1,5})?)\/\*{4}$/;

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
  return targetLabelOfUrl({ type: destination.type, maskedUrl: destination.secrets.url ?? '' });
}

/** The target label from a masked URL: the type, plus the host for a webhook. Never echoes the string. */
export function targetLabelOfUrl({
  type,
  maskedUrl,
}: {
  type: DestinationType;
  maskedUrl: string;
}): string {
  if (type !== 'webhook') {
    return strings.destinationTypeLabels[type];
  }
  const host = MASKED_HOST_PATTERN.exec(maskedUrl)?.[1];
  if (host === undefined) {
    return strings.destinationTypeLabels.webhook;
  }
  return strings.destinationTargetWithDetail({
    type: strings.destinationTypeLabels.webhook,
    detail: host,
  });
}
