import type { HeartbeatCheck } from '../api/deliveryClient';
import { trimHeartbeatLabel } from '../validation';

/** A check's operator display label, trimmed like the server; `null` when absent or blank. */
export function displayLabelOf(check: Pick<HeartbeatCheck, 'label'>): string | null {
  const trimmed = trimHeartbeatLabel(check.label ?? '');
  return trimmed === '' ? null : trimmed;
}
