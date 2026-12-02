package message

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/pgutil"
)

// Fixed, secret-free attempt text for the parking-path dead-letters. The
// registry and appteardown sites cannot import this package, so they repeat the
// literals and a test pins each one.
const (
	// AttemptTextParkedCapReached is the attempt text of a delivery dead-lettered at the per-app parked cap.
	AttemptTextParkedCapReached = "parked cap reached"
	// AttemptTextDestinationDeleted is the attempt text of every destination_deleted dead-letter; the worker's
	// errorTextDestinationDeleted must equal it.
	AttemptTextDestinationDeleted = "destination no longer exists"
)

// ParkOutcome is what ParkDelivery did with the delivery.
type ParkOutcome int

const (
	// ParkOutcomeSkipped means the row was no longer pending for the requested
	// destination; nothing was written.
	ParkOutcomeSkipped ParkOutcome = iota
	// ParkOutcomeParked means the delivery is now parked.
	ParkOutcomeParked
	// ParkOutcomeDeadAtCap means the app was at its parked cap, so the delivery
	// was dead-lettered destination_never_registered.
	ParkOutcomeDeadAtCap
	// ParkOutcomeDeadDestinationDeleted means the destination was deleted, so
	// the delivery was dead-lettered destination_deleted.
	ParkOutcomeDeadDestinationDeleted
	// ParkOutcomeLeftPending means the destination already has a URL; the
	// delivery stays pending and is due now.
	ParkOutcomeLeftPending
)

// ParkRequest carries the caller's view of the delivery's destination and the
// parking limits (passed in because the registry and dispatch own the values).
type ParkRequest struct {
	// DestinationID is the delivery's destination as the worker claimed it. It
	// is needed first, for the lock order.
	DestinationID   int64
	Now             time.Time
	TTL             time.Duration
	MaxParkedPerApp int
}

// lockAppParkedCap serializes parks for one app until the transaction ends. It
// is a key family no held insert ever takes, so it cannot form a cycle with the
// held locks.
func lockAppParkedCap(ctx context.Context, tx pgx.Tx, appID string) error {
	if _, execErr := tx.Exec(ctx,
		`SELECT pg_advisory_xact_lock(hashtextextended('parked_cap:' || $1::text, 0))`, appID); execErr != nil {
		return pgutil.WrapDBError("lock parked cap", execErr)
	}
	return nil
}

// ParkDelivery parks a pending delivery whose destination has no URL yet.
//
// Lock order inside the one transaction, never reversed: (1) the destination
// row FOR SHARE, (2) the delivery row FOR UPDATE, (3) the per-app parked
// advisory lock. A fill or delete holds the destination FOR UPDATE, so parking
// waits for it and then sees the committed row. It never takes a held-insert
// lock.
func (store *PGStore) ParkDelivery(ctx context.Context, deliveryID int64, request ParkRequest) (ParkOutcome, error) {
	if request.MaxParkedPerApp < 1 {
		return ParkOutcomeSkipped, errors.New("park delivery: max parked per app must be positive")
	}
	if request.TTL <= 0 {
		return ParkOutcomeSkipped, errors.New("park delivery: ttl must be positive")
	}
	outcome := ParkOutcomeSkipped
	txErr := pgutil.WithTx(ctx, store.pool, pgx.TxOptions{}, func(tx pgx.Tx) error {
		var pendingURL bool
		destinationGone := false
		scanErr := tx.QueryRow(ctx,
			`SELECT sealed_secrets IS NULL FROM destinations WHERE id = $1 FOR SHARE`,
			request.DestinationID).Scan(&pendingURL)
		if errors.Is(scanErr, pgx.ErrNoRows) {
			destinationGone = true
		} else if scanErr != nil {
			return pgutil.WrapDBError("lock destination for park", scanErr)
		}

		current, lockErr := lockDelivery(ctx, tx, deliveryID)
		if errors.Is(lockErr, ErrDeliveryNotFound) {
			return nil
		}
		if lockErr != nil {
			return lockErr
		}
		if current.State != StatePending {
			return nil
		}
		if destinationGone {
			// A delete nulls destination_id (ON DELETE SET NULL), so a null id
			// still belongs to the deleted destination.
			if current.DestinationID != nil && *current.DestinationID != request.DestinationID {
				return nil
			}
			outcome = ParkOutcomeDeadDestinationDeleted
			return deadLetterParked(ctx, tx, current, DeadReasonDestinationDeleted, AttemptTextDestinationDeleted, request.Now)
		}
		if current.DestinationID == nil || *current.DestinationID != request.DestinationID {
			return nil
		}
		if !pendingURL {
			outcome = ParkOutcomeLeftPending
			if _, execErr := tx.Exec(ctx,
				`UPDATE message_deliveries SET next_attempt_at = $2, updated_at = $2 WHERE id = $1`,
				deliveryID, request.Now); execErr != nil {
				return pgutil.WrapDBError("release park lease", execErr)
			}
			return nil
		}

		var appID string
		if appErr := tx.QueryRow(ctx,
			`SELECT app_id FROM messages WHERE id = $1::text::uuid`, current.MessageID).Scan(&appID); appErr != nil {
			return pgutil.WrapDBError("read parked app", appErr)
		}
		if capLockErr := lockAppParkedCap(ctx, tx, appID); capLockErr != nil {
			return capLockErr
		}
		var parkedCount int
		if countErr := tx.QueryRow(ctx,
			`SELECT count(*) FROM message_deliveries d JOIN messages m ON m.id = d.message_id
WHERE m.app_id = $1 AND d.state = 'parked'`, appID).Scan(&parkedCount); countErr != nil {
			return pgutil.WrapDBError("count parked deliveries", countErr)
		}
		if parkedCount >= request.MaxParkedPerApp {
			outcome = ParkOutcomeDeadAtCap
			return deadLetterParked(ctx, tx, current, DeadReasonDestinationNeverRegistered, AttemptTextParkedCapReached, request.Now)
		}
		if _, execErr := tx.Exec(ctx,
			`UPDATE message_deliveries
SET state = 'parked', parked_until = COALESCE(parked_until, $2::timestamptz + $3::interval), parked_at = $2, updated_at = $2
WHERE id = $1`,
			deliveryID, request.Now, request.TTL); execErr != nil {
			return pgutil.WrapDBError("park delivery", execErr)
		}
		outcome = ParkOutcomeParked
		return nil
	})
	if txErr != nil {
		return ParkOutcomeSkipped, txErr
	}
	return outcome, nil
}

// deadLetterParked dead-letters a never-sent delivery with one terminal attempt
// row, in the caller's transaction. attempt_number is the pre-increment count
// plus 1, which equals the post-update attempt_count; budget columns are left
// untouched.
func deadLetterParked(
	ctx context.Context, tx pgx.Tx, current Delivery, deadReason, errorText string, now time.Time,
) error {
	if _, execErr := tx.Exec(ctx,
		`UPDATE message_deliveries
SET state = 'dead', dead_reason = $2, attempt_count = attempt_count + 1, updated_at = $3
WHERE id = $1`, current.ID, deadReason, now); execErr != nil {
		return pgutil.WrapDBError("dead-letter parked delivery", execErr)
	}
	if _, execErr := tx.Exec(ctx,
		`INSERT INTO delivery_attempts
  (delivery_id, attempt_number, outcome, status_code, latency_ms, error, response_snippet, started_at)
VALUES ($1, $2, 'terminal', NULL, 0, $3, NULL, $4)`,
		current.ID, current.AttemptCount+1, errorText, now); execErr != nil {
		return pgutil.WrapDBError("insert parked dead-letter attempt", execErr)
	}
	return nil
}

// ReleaseParked is the backstop sweep: it returns up to limit parked deliveries
// whose destination is enabled and has a URL to pending, oldest id first. It
// ignores parked_until (release wins over expiry), resets next_attempt_at and
// budget_started_at like a fill's release, and keeps parked_until and
// parked_at. It locks only delivery rows (SKIP LOCKED); the destination join is
// a plain read, so no destination lock is taken after a delivery lock. A disable
// that commits between the read and the UPDATE can release a row onto a
// now-disabled destination; the worker handles that at claim (accepted).
func (store *PGStore) ReleaseParked(ctx context.Context, now time.Time, limit int) (int64, error) {
	if limit < 1 {
		return 0, errors.New("release parked: limit must be positive")
	}
	tag, execErr := store.pool.Exec(ctx,
		`UPDATE message_deliveries SET state = 'pending', next_attempt_at = $1, budget_started_at = $1,
  budget_attempts = 0, updated_at = $1
WHERE id IN (
  SELECT d.id FROM message_deliveries d
  JOIN destinations dest ON dest.id = d.destination_id
  WHERE d.state = 'parked' AND dest.enabled AND dest.sealed_secrets IS NOT NULL
  ORDER BY d.id LIMIT $2
  FOR UPDATE OF d SKIP LOCKED)`, now, limit)
	if execErr != nil {
		return 0, pgutil.WrapDBError("release parked deliveries", execErr)
	}
	return tag.RowsAffected(), nil
}

// Fixed, secret-free attempt texts of the parked-expiry dead-letters.
const (
	// AttemptTextDestinationNeverRegistered is the attempt text of a parked delivery that expired with no URL.
	AttemptTextDestinationNeverRegistered = "destination never registered within 7 days"
	// AttemptTextDestinationDisabled is the attempt text of a parked delivery that expired on a disabled destination.
	AttemptTextDestinationDisabled = "destination is disabled"
)

// ExpireParked dead-letters up to limit parked deliveries whose parked_until is
// at or before now, one short transaction per row so a concurrent fill always
// wins. Candidates are read without locks. Per row the lock order is the Step 2
// order, destination (FOR SHARE) then delivery (FOR UPDATE SKIP LOCKED), never
// the reverse. A row whose destination is releasable (enabled with a URL) is
// skipped and left for ReleaseParked. Otherwise the row dies as
// destination_disabled when the destination has a URL but is disabled, and as
// destination_never_registered in every other case (URL-less, gone, or a null
// destination_id), each with one terminal attempt row. It returns the number
// expired.
func (store *PGStore) ExpireParked(ctx context.Context, now time.Time, limit int) (int64, error) {
	if limit < 1 {
		return 0, errors.New("expire parked: limit must be positive")
	}
	rows, queryErr := store.pool.Query(ctx,
		`SELECT id, destination_id FROM message_deliveries
WHERE state = 'parked' AND parked_until <= $1 ORDER BY id LIMIT $2`, now, limit)
	if queryErr != nil {
		return 0, pgutil.WrapDBError("list due parked deliveries", queryErr)
	}
	type candidate struct {
		id            int64
		destinationID *int64
	}
	var candidates []candidate
	for rows.Next() {
		var found candidate
		if scanErr := rows.Scan(&found.id, &found.destinationID); scanErr != nil {
			rows.Close()
			return 0, pgutil.WrapDBError("scan due parked delivery", scanErr)
		}
		candidates = append(candidates, found)
	}
	rows.Close()
	if rowsErr := rows.Err(); rowsErr != nil {
		return 0, pgutil.WrapDBError("list due parked deliveries", rowsErr)
	}

	// A failing row must not starve the later candidates on every pass (same id order, same batch), so
	// keep going and return the first error at the end.
	var expired int64
	var firstErr error
	for _, found := range candidates {
		didExpire, expireErr := store.expireParkedRow(ctx, found.id, found.destinationID, now)
		if expireErr != nil {
			if firstErr == nil {
				firstErr = expireErr
			}
			if ctx.Err() != nil {
				break
			}
			continue
		}
		if didExpire {
			expired++
		}
	}
	return expired, firstErr
}

// expireParkedRow expires one parked delivery in its own transaction; see ExpireParked.
func (store *PGStore) expireParkedRow(
	ctx context.Context, deliveryID int64, destinationID *int64, now time.Time,
) (bool, error) {
	expired := false
	txErr := pgutil.WithTx(ctx, store.pool, pgx.TxOptions{}, func(tx pgx.Tx) error {
		destinationEnabled, destinationPending := false, true
		if destinationID != nil {
			scanErr := tx.QueryRow(ctx,
				`SELECT enabled, sealed_secrets IS NULL FROM destinations WHERE id = $1 FOR SHARE`,
				*destinationID).Scan(&destinationEnabled, &destinationPending)
			if errors.Is(scanErr, pgx.ErrNoRows) {
				destinationEnabled, destinationPending = false, true
			} else if scanErr != nil {
				return pgutil.WrapDBError("lock destination for expiry", scanErr)
			}
		}

		var attemptCount int
		scanErr := tx.QueryRow(ctx,
			`SELECT attempt_count FROM message_deliveries
WHERE id = $1 AND state = 'parked' AND parked_until <= $2 FOR UPDATE SKIP LOCKED`,
			deliveryID, now).Scan(&attemptCount)
		if errors.Is(scanErr, pgx.ErrNoRows) {
			return nil
		}
		if scanErr != nil {
			return pgutil.WrapDBError("lock parked delivery for expiry", scanErr)
		}

		if destinationEnabled && !destinationPending {
			return nil
		}
		deadReason, errorText := DeadReasonDestinationNeverRegistered, AttemptTextDestinationNeverRegistered
		if !destinationPending && !destinationEnabled {
			deadReason, errorText = DeadReasonDestinationDisabled, AttemptTextDestinationDisabled
		}
		if deadErr := deadLetterParked(ctx, tx, Delivery{ID: deliveryID, AttemptCount: attemptCount},
			deadReason, errorText, now); deadErr != nil {
			return deadErr
		}
		expired = true
		return nil
	})
	if txErr != nil {
		return false, txErr
	}
	return expired, nil
}
