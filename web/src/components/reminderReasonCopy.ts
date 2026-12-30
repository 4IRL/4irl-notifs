import { strings } from '../strings';

/** Plain-English label for a reminder ledger status. Unknown values show the raw value. */
export function reminderStatusCopy({ status }: { status: string }): string {
  switch (status) {
    case 'claimed':
      return strings.reminderStatusClaimed;
    case 'sent':
      return strings.reminderStatusSent;
    case 'failed':
      return strings.reminderStatusFailed;
    case 'skipped':
      return strings.reminderStatusSkipped;
    default:
      return strings.reminderValueUnknown({ value: status });
  }
}

/** Plain-English label for a reminder fire outcome. Unknown values show the raw value. */
export function reminderOutcomeCopy({ outcome }: { outcome: string }): string {
  switch (outcome) {
    case 'sent':
      return strings.reminderOutcomeSent;
    case 'sent_fallback':
      return strings.reminderOutcomeSentFallback;
    case 'skipped':
      return strings.reminderOutcomeSkipped;
    case 'failed':
      return strings.reminderOutcomeFailed;
    default:
      return strings.reminderValueUnknown({ value: outcome });
  }
}

/** Plain-English label for a reminder skip/fail reason. Unknown values show the raw value. */
export function reminderReasonCopy({ reason }: { reason: string }): string {
  switch (reason) {
    case 'send_failed':
      return strings.reminderReasonSendFailed;
    case 'invalid_message':
      return strings.reminderReasonInvalidMessage;
    case 'paused':
      return strings.reminderReasonPaused;
    case 'over_cap':
      return strings.reminderReasonOverCap;
    case 'stale':
      return strings.reminderReasonStale;
    case 'unknown_type':
      return strings.reminderReasonUnknownType;
    case 'unknown_stage':
      return strings.reminderReasonUnknownStage;
    case 'missing_timezone':
      return strings.reminderReasonMissingTimezone;
    case 'missing_template':
      return strings.reminderReasonMissingTemplate;
    case 'muted':
      return strings.reminderReasonMuted;
    case 'not_opted_in':
      return strings.reminderReasonNotOptedIn;
    case 'not_audience':
      return strings.reminderReasonNotAudience;
    case 'actor_excluded':
      return strings.reminderReasonActorExcluded;
    case 'disabled':
      return strings.reminderReasonDisabled;
    case 'empty':
      return strings.reminderReasonEmpty;
    case 'recipient_refused':
      return strings.reminderReasonRecipientRefused;
    case 'destination_unavailable':
      return strings.reminderReasonDestinationUnavailable;
    default:
      return strings.reminderValueUnknown({ value: reason });
  }
}
