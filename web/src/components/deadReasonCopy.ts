import { strings } from '../strings';

/** Operator text for a delivery's `dead_reason`. Other reasons read as today: underscores to spaces. */
export function deadReasonCopy({ reason }: { reason: string }): string {
  switch (reason) {
    case 'destination_never_registered':
      return strings.deadReasonNeverRegistered;
    case 'destination_deleted':
      return strings.deadReasonDestinationDeleted;
    default:
      return reason.replaceAll('_', ' ');
  }
}
