import vocabulary from '../../../delivery-api/internal/reminders/vocabulary.json';

export const REMINDER_STATUSES: string[] = vocabulary.statuses;
export const REMINDER_OUTCOMES: string[] = vocabulary.outcomes;
export const REMINDER_REASONS: string[] = vocabulary.reasons.map((reason) => reason.value);
