package message

import (
	"context"
	"time"
)

// ScheduledCaps bounds how many messages may sit in the scheduled state.
type ScheduledCaps struct {
	// PerApp is the most scheduled messages one app may hold.
	PerApp int
	// Total is the most scheduled messages all apps may hold together.
	Total int
}

// HeldCaps bounds how many messages may sit in the held (unrouted) state.
type HeldCaps struct {
	// PerApp is the most held messages one app may have.
	PerApp int
	// Total is the most held messages all apps may have together.
	Total int
}

// Store persists messages and their delivery fan-out.
type Store interface {
	// InsertMessage persists envelope and one delivery per target in a single
	// transaction. The bool reports a duplicate: on an (app_id, idempotency_key)
	// hit nothing is inserted and the existing message is returned; the submitted
	// content (channel, payload, targets) is ignored in favor of the original.
	InsertMessage(ctx context.Context, envelope Envelope, targets []DeliveryTarget) (StoredMessage, bool, error)
	// GetMessage returns the message with its deliveries, or ErrMessageNotFound
	// (including for an id that is not a canonical UUID).
	GetMessage(ctx context.Context, id string) (StoredMessage, error)
	// GetMessageByKey returns the message for (appID, idempotencyKey), or
	// ErrMessageNotFound.
	GetMessageByKey(ctx context.Context, appID string, idempotencyKey string) (StoredMessage, error)
	// ClaimDue leases the oldest pending delivery whose next_attempt_at is at or
	// before now, by pushing its next_attempt_at to now+lease in the same
	// transaction (FOR UPDATE SKIP LOCKED), so concurrent workers never claim the
	// same row. The bool is false, with a nil error, when nothing is due. If the
	// worker dies before RecordAttempt, the row is claimable again once the lease
	// expires. The lease must be positive.
	ClaimDue(ctx context.Context, now time.Time, lease time.Duration) (Claim, bool, error)
	// RecordAttempt appends result.Record to the delivery log and applies the
	// transition to the delivery in one transaction, returning the updated row.
	// If the delivery is no longer pending (replayed, or recorded by a duplicate
	// worker) nothing is written and the current row is returned. An unknown
	// delivery is ErrDeliveryNotFound.
	RecordAttempt(ctx context.Context, result AttemptResult) (Delivery, error)
	// ListDeliveries returns up to limit deliveries in state (one of the State*
	// constants), newest-updated first. It never returns nil without an error. An
	// unknown state or a limit below 1 is a *ValidationError. Service validates
	// first; the store repeats the check as defense in depth so a direct call
	// cannot reach SQL with bad arguments.
	ListDeliveries(ctx context.Context, state string, limit int) ([]AdminDelivery, error)
	// ListAttempts returns a delivery's attempts in attempt order, or
	// ErrDeliveryNotFound when the delivery does not exist.
	ListAttempts(ctx context.Context, deliveryID int64) ([]Attempt, error)
	// Replay returns a dead delivery to the queue with a fresh retry budget,
	// due at now. The cumulative attempt count is kept. It returns
	// ErrDeliveryNotFound for an unknown delivery and ErrDeliveryNotDead unless
	// the delivery is dead.
	Replay(ctx context.Context, deliveryID int64, now time.Time) (AdminDelivery, error)
	// DeleteExpired deletes messages past the retention cutoff that have no
	// pending, scheduled or parked delivery (their deliveries and attempts cascade) and
	// returns how many. A message's age counts from the latest of created_at,
	// deliver_at, released_at and release_failed_at, so a long-scheduled or
	// long-held message keeps its full retention after it is released; a
	// cancelled message ages from cancelled_at instead. A still-held message is
	// never deleted here (see DeleteExpiredHeld).
	DeleteExpired(ctx context.Context, cutoff time.Time) (int64, error)
	// DeleteExpiredHeld deletes held messages whose held_at is older than
	// heldCutoff and returns how many. A message just released (held_at cleared)
	// is never deleted.
	DeleteExpiredHeld(ctx context.Context, heldCutoff time.Time) (int64, error)

	// InsertScheduledMessage is InsertMessage for a message held until
	// envelope.DeliverAt (which must be set): the deliveries are inserted
	// 'scheduled' with next_attempt_at = deliver_at (stored as UTC). A new
	// message is refused, storing nothing, when a cap in caps is full: with
	// ErrTooManyScheduled when the app already holds caps.PerApp scheduled
	// messages, else with ErrScheduledCapacityReached when all apps together hold
	// caps.Total. Neither cap is ever exceeded under concurrent submits. A
	// duplicate key returns the existing message without a cap check. Both caps
	// must be positive.
	InsertScheduledMessage(
		ctx context.Context, envelope Envelope, targets []DeliveryTarget, caps ScheduledCaps,
	) (StoredMessage, bool, error)
	// InsertHeldMessage stores envelope as a held (unrouted) message: held_at is
	// now and there are no delivery rows. A new message is refused, storing
	// nothing, with ErrTooManyHeld when the app already has caps.PerApp held
	// messages, else ErrHeldCapacityReached when all apps together have
	// caps.Total. Neither cap is exceeded under concurrent submits. The bool
	// reports a duplicate: the existing message is returned with no cap check.
	// Held messages count against these caps only, never the scheduled ones.
	// Both caps must be positive.
	InsertHeldMessage(ctx context.Context, envelope Envelope, caps HeldCaps, now time.Time) (StoredMessage, bool, error)
	// ListHeldPairs returns up to limit distinct (app, channel) pairs of held,
	// uncancelled, route-mode messages (no to_destination or to_recipient)
	// strictly after the keyset cursor, ordered by app then channel. Never nil.
	ListHeldPairs(ctx context.Context, after HeldPair, limit int) ([]HeldPair, error)
	// ListReleasableHeld is the unlocked probe: up to limit held route-mode
	// messages whose pair is in pairs, ordered held_at then id, without
	// deliveries. Empty pairs returns an empty slice.
	ListReleasableHeld(ctx context.Context, pairs []HeldPair, limit int) ([]StoredMessage, error)
	// ReleaseHeldMessage locks the held message (SKIP LOCKED, re-checking it is
	// still held and uncancelled) and inserts one delivery per target: pending
	// now, or scheduled at a future deliver_at. In the same transaction it sets
	// released_at = now and clears held_at. It returns HeldSkipped, writing
	// nothing, when the lock is not obtained or the message is no longer held.
	// Empty targets are an error. Release is exempt from the scheduled caps.
	ReleaseHeldMessage(
		ctx context.Context, messageID string, targets []DeliveryTarget, now time.Time,
	) (HeldReleaseResult, error)
	// FailHeldRelease terminally fails a held message under the same lock:
	// release_failed_at = now, release_failed_reason = reason, held_at cleared.
	// It reports false when skipped. Only ReleaseFailedReasonInvalid is accepted.
	FailHeldRelease(ctx context.Context, messageID string, reason string, now time.Time) (bool, error)
	// ListHeldFailures returns up to limit release-failed messages, newest
	// first, and the uncapped count, from one snapshot. Never nil.
	ListHeldFailures(ctx context.Context, limit int) ([]HeldFailure, int, error)
	// ReplaceScheduledMessage swaps the content and deliveries of the message at
	// (envelope.AppID, envelope.IdempotencyKey) for the submitted ones, under the
	// message row lock, but only while the message is still scheduled. It keeps
	// the message id and created_at. When envelope.DeliverAt is nil or not after
	// now the message is released at once (deliveries 'pending', due and
	// budgeted from now); otherwise it stays scheduled for the new time. The bool
	// reports whether it replaced: a message already released or cancelled is
	// left untouched and returned as stored with false. An unknown key is
	// ErrMessageNotFound. targets must not be empty.
	ReplaceScheduledMessage(
		ctx context.Context, envelope Envelope, targets []DeliveryTarget, now time.Time,
	) (StoredMessage, bool, error)
	// CancelMessage cancels the scheduled message with the id, or reports its
	// real status when it is not scheduled. The lookup is scoped to appID
	// (another app's message is not found), and an empty appID is not found, so
	// a missing app id can never become an unscoped cancel; the operator's
	// unscoped cancel is AdminCancelMessage. now stamps cancelled_at.
	CancelMessage(ctx context.Context, id string, appID string, now time.Time) (CancelOutcome, error)
	// AdminCancelMessage is CancelMessage for the operator: it finds the message
	// in any app.
	AdminCancelMessage(ctx context.Context, id string, now time.Time) (CancelOutcome, error)
	// CancelMessageByKey is CancelMessage for the message at (appID,
	// idempotencyKey).
	CancelMessageByKey(ctx context.Context, appID string, idempotencyKey string, now time.Time) (CancelOutcome, error)
	// ReleaseDue releases up to limit messages that have scheduled deliveries
	// with next_attempt_at at or before now, oldest first: their deliveries
	// become 'pending' with next_attempt_at and budget_started_at set to now. It
	// locks each message row first (SKIP LOCKED) so it serializes with cancel and
	// replace, and returns how many messages it released. limit must be
	// positive.
	ReleaseDue(ctx context.Context, now time.Time, limit int) (int64, error)
	// ListScheduled returns up to limit scheduled messages ordered by deliver_at
	// then id, plus the total number of scheduled messages. limit must be
	// positive.
	ListScheduled(ctx context.Context, limit int) ([]ScheduledMessage, int, error)
}
