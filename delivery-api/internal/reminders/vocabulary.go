// Package reminders holds the reminders engine's shared vocabulary, domain
// types, validation and storage. This file names every fire status, outcome
// and reason once; vocabulary.json mirrors it for the web UI and a test keeps
// the two in step.
package reminders

// Status is the lifecycle state of a fire-ledger row.
type Status string

// The fire-ledger statuses.
const (
	StatusClaimed Status = "claimed"
	StatusSent    Status = "sent"
	StatusFailed  Status = "failed"
	StatusSkipped Status = "skipped"
)

// Outcome is the recorded result of a completed fire.
type Outcome string

// The fire outcomes.
const (
	OutcomeSent         Outcome = "sent"
	OutcomeSentFallback Outcome = "sent_fallback"
	OutcomeSkipped      Outcome = "skipped"
	OutcomeFailed       Outcome = "failed"
)

// Reason explains a failed or skipped fire. "sent" and "sent_fallback" are
// outcomes only and are never reasons. "cadence_wait" is deliberately absent:
// a cadence wait is not recorded in the ledger.
type Reason string

// Re-claimable reasons (status failed).
const (
	ReasonSendFailed             Reason = "send_failed"
	ReasonOverCap                Reason = "over_cap"
	ReasonMissingTimezone        Reason = "missing_timezone"
	ReasonMissingTemplate        Reason = "missing_template"
	ReasonDestinationUnavailable Reason = "destination_unavailable"
)

// Terminal skip reasons (status skipped).
const (
	ReasonInvalidMessage   Reason = "invalid_message"
	ReasonPaused           Reason = "paused"
	ReasonStale            Reason = "stale"
	ReasonUnknownType      Reason = "unknown_type"
	ReasonUnknownStage     Reason = "unknown_stage"
	ReasonMuted            Reason = "muted"
	ReasonNotOptedIn       Reason = "not_opted_in"
	ReasonNotAudience      Reason = "not_audience"
	ReasonActorExcluded    Reason = "actor_excluded"
	ReasonDisabled         Reason = "disabled"
	ReasonEmpty            Reason = "empty"
	ReasonRecipientRefused Reason = "recipient_refused"
)

// KnownStatuses returns a fresh slice of every status.
func KnownStatuses() []Status {
	return []Status{StatusClaimed, StatusSent, StatusFailed, StatusSkipped}
}

// KnownOutcomes returns a fresh slice of every outcome.
func KnownOutcomes() []Outcome {
	return []Outcome{OutcomeSent, OutcomeSentFallback, OutcomeSkipped, OutcomeFailed}
}

// KnownReasons returns a fresh slice of every reason, in vocabulary.json order.
func KnownReasons() []Reason {
	return []Reason{
		ReasonSendFailed,
		ReasonInvalidMessage,
		ReasonPaused,
		ReasonOverCap,
		ReasonStale,
		ReasonUnknownType,
		ReasonUnknownStage,
		ReasonMissingTimezone,
		ReasonMissingTemplate,
		ReasonMuted,
		ReasonNotOptedIn,
		ReasonNotAudience,
		ReasonActorExcluded,
		ReasonDisabled,
		ReasonEmpty,
		ReasonRecipientRefused,
		ReasonDestinationUnavailable,
	}
}

// IsReclaimableReason reports whether a failed row with this reason may be
// claimed again. An unknown reason returns false (fail closed).
func IsReclaimableReason(reason Reason) bool {
	switch reason {
	case ReasonSendFailed, ReasonOverCap, ReasonMissingTimezone,
		ReasonMissingTemplate, ReasonDestinationUnavailable:
		return true
	default:
		return false
	}
}

// IsTerminalReason reports whether a skipped row with this reason is final.
// An unknown reason returns false (fail closed).
func IsTerminalReason(reason Reason) bool {
	switch reason {
	case ReasonInvalidMessage, ReasonPaused, ReasonStale, ReasonUnknownType,
		ReasonUnknownStage, ReasonMuted, ReasonNotOptedIn, ReasonNotAudience,
		ReasonActorExcluded, ReasonDisabled, ReasonEmpty, ReasonRecipientRefused:
		return true
	default:
		return false
	}
}
