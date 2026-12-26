// Package engine is the reminders loop: it works out which digests are due in
// each person's local time, records them in the fire ledger and sends them.
// This file and its siblings hold the pure time and key functions.
package engine

import "time"

// The loop constants (plan Contract).
const (
	// Tick is how often the loop scans.
	Tick = 60 * time.Second
	// ReclaimTimeout is how old a claimed row must be before it may be re-taken.
	ReclaimTimeout = 5 * time.Minute
	// FreshnessLimit is how long without a tick before /readyz reports stale.
	FreshnessLimit = 3 * Tick
	// CatchUpWindow is how long after its slot a digest may still fire.
	CatchUpWindow = 3 * time.Hour
	// SinceLastMaxWindow clamps a since_last digest window.
	SinceLastMaxWindow = 7 * 24 * time.Hour
	// SubmitTimeout bounds one Submit call.
	SubmitTimeout = 30 * time.Second
	// MaxRetrySpacing caps the spacing between send_failed retries.
	MaxRetrySpacing = 15 * time.Minute
	// MaxSubmitAttemptsPerAppTick bounds Submit calls per app per tick.
	MaxSubmitAttemptsPerAppTick = 200
	// MaxConsecutiveSubmitFailures bounds consecutive send_failed outcomes.
	MaxConsecutiveSubmitFailures = 5
	// MaxAgedSweep is the aged-row sweep size per app per tick.
	MaxAgedSweep = 200
	// MaxLabelRunes caps each digest list line's label.
	MaxLabelRunes = 100
	// RekeyScanExtra widens the UTC rekey read beyond the catch-up window.
	RekeyScanExtra = 48 * time.Hour
	// DefaultSlotMinute is 08:00 local.
	DefaultSlotMinute = 480
	// Channel is the message channel every reminder uses.
	Channel = "reminders"
	// MaxBodyRunes is the digest body rune bound.
	MaxBodyRunes = 2000
	// MaxBodyBytes is the digest body byte bound.
	MaxBodyBytes = 4096
	// MaxTitleBytes is the digest title byte bound.
	MaxTitleBytes = 250
	// DefaultWeekday is the lookahead weekday when none is stored (ISO Monday).
	DefaultWeekday = 1
	// StageTimeLayout formats a stage instant in a ping body.
	StageTimeLayout = "Mon 2 Jan 15:04"
)
