package message

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/pgutil"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
)

// maxInsertAttempts bounds the InsertMessage retry when the conflicting row is
// deleted between the conflict and the re-select.
const maxInsertAttempts = 2

// DeleteExpiredBatchSize is how many messages one DeleteExpired statement
// removes. Each message cascades to its deliveries and attempts, so the batch
// is kept small enough that a statement stays short.
const DeleteExpiredBatchSize = 500

// DeleteExpiredMaxBatches is how many batches one DeleteExpired call runs
// before it stops and leaves the rest for the next sweep, so a huge backlog
// cannot keep a single call (and its database load) running unbounded.
const DeleteExpiredMaxBatches = 200

// deleteExpiredSQL deletes one batch of expired messages (see DeleteExpired for
// the retention rules). The created_at < $1 bound is kept redundantly so the
// planner can use messages_created_at_idx.
const deleteExpiredSQL = `DELETE FROM messages WHERE id IN (
  SELECT m.id FROM messages m WHERE m.created_at < $1
  AND ((m.cancelled_at IS NULL AND greatest(m.created_at, COALESCE(m.deliver_at, m.created_at),
         COALESCE(m.released_at, m.created_at), COALESCE(m.release_failed_at, m.created_at)) < $1)
    OR m.cancelled_at < $1)
  AND m.held_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM message_deliveries d WHERE d.message_id = m.id AND d.state IN ('pending', 'scheduled', 'parked'))
  ORDER BY m.created_at, m.id LIMIT $2)`

// deleteExpiredHeldSQL deletes one batch of held messages whose held_at is
// older than $1. held_at IS NOT NULL is re-checked in the DELETE under the row
// lock taken by the candidate select, so a message the releaser has just
// released (held_at cleared) is never deleted; rows locked by another
// transaction are skipped.
const deleteExpiredHeldSQL = `DELETE FROM messages WHERE held_at IS NOT NULL AND id IN (
  SELECT m.id FROM messages m WHERE m.held_at IS NOT NULL AND m.held_at < $1
  ORDER BY m.held_at, m.id LIMIT $2 FOR UPDATE SKIP LOCKED)`

// Attempt text caps, matching the delivery_attempts CHECK constraints: the error
// is capped in runes (char_length) and the response snippet in bytes
// (octet_length).
const (
	maxAttemptErrorRunes    = 500
	maxResponseSnippetBytes = 1024
)

// readSnapshotOptions gives a multi-statement read one consistent snapshot.
var readSnapshotOptions = pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly}

// Column lists. The uuid columns are selected as text so scanning never depends
// on the driver's uuid codec, and the nullable to_* columns are coalesced so the
// plain-string Envelope fields read back as "" when omitted.
const (
	messageColumns = `id::text, app_id, channel, idempotency_key,
	COALESCE(to_destination, ''), COALESCE(to_recipient, ''), deliver_at, critical, payload, display, created_at, cancelled_at,
	held_at, held_cancelled_at, released_at, release_failed_at, COALESCE(release_failed_reason, ''),
	COALESCE(to_recipient_via, ''), to_personal_destination_ids, to_broadcast`

	deliveryColumns = `id, message_id::text, destination_id, destination_name, destination_type, state, dead_reason,
	attempt_count, budget_attempts, budget_started_at, next_attempt_at, last_status_code, delivered_at,
	created_at, updated_at, parked_until`

	// adminDeliveryColumns is deliveryColumns qualified with the d alias of
	// adminDeliveryFrom, followed by the parent message's app_id and channel.
	adminDeliveryColumns = `d.id, d.message_id::text, d.destination_id, d.destination_name, d.destination_type,
	d.state, d.dead_reason, d.attempt_count, d.budget_attempts, d.budget_started_at, d.next_attempt_at,
	d.last_status_code, d.delivered_at, d.created_at, d.updated_at, d.parked_until, m.app_id, m.channel,
	(d.destination_id IS NOT NULL AND dest.sealed_secrets IS NULL), COALESCE(m.to_recipient, '')`

	// adminDeliveryFrom joins a delivery to its message, and LEFT joins its
	// destination (for the pending flag only), so a deleted destination keeps its row.
	adminDeliveryFrom = `message_deliveries d JOIN messages m ON m.id = d.message_id
	LEFT JOIN destinations dest ON dest.id = d.destination_id`

	attemptColumns = `id, delivery_id, attempt_number, outcome, status_code, latency_ms, error, response_snippet, started_at`

	// deliveryOrder sorts bytewise (COLLATE "C") so ordering never depends on the
	// database's locale: destination names are [a-z0-9_] slugs, and glibc locales
	// ignore underscores when comparing.
	deliveryOrder = `ORDER BY destination_name COLLATE "C", id`
)

// canonicalUUIDPattern is the 8-4-4-4-12 hex form. A malformed id is rejected
// here, before the query, so Postgres never raises invalid_text_representation.
var canonicalUUIDPattern = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

// PGStore is the Postgres-backed Store. It is covered by the integration
// tests, not unit tests.
type PGStore struct {
	pool *pgxpool.Pool
	// insertHeldTx runs one held-insert transaction; NewPGStore sets
	// it to insertHeldOnce; it is a field only so a unit test can script the retry
	// loop around it.
	insertHeldTx insertHeldFunc
}

// Compile-time check that PGStore satisfies Store.
var _ Store = (*PGStore)(nil)

// NewPGStore returns a PGStore over pool.
func NewPGStore(pool *pgxpool.Pool) *PGStore {
	store := &PGStore{pool: pool}
	store.insertHeldTx = store.insertHeldOnce
	return store
}

// InsertMessage persists envelope and one delivery per target atomically. The
// insert uses ON CONFLICT DO NOTHING on (app_id, idempotency_key), so a
// concurrent submit of the same key waits for the first transaction and then
// takes the duplicate path: it re-selects the existing message and inserts
// nothing. If the existing row vanishes between the conflict and the re-select
// (for example a retention sweep), the insert is retried once. At least one
// target is required; a stored message always has a delivery.
func (store *PGStore) InsertMessage(
	ctx context.Context, envelope Envelope, targets []DeliveryTarget,
) (StoredMessage, bool, error) {
	return store.insertWithRetry(ctx, envelope, targets, pendingNow, ScheduledCaps{})
}

// InsertScheduledMessage is InsertMessage for a message held until
// envelope.DeliverAt. The deliveries are inserted 'scheduled' with
// next_attempt_at = deliver_at. Before the new message is stored, the app's
// scheduled counts are checked under two advisory locks held to the end of the
// transaction (the global one first, then the app's, always in that order), so
// concurrent scheduled submits can never exceed caps.Total across apps or
// caps.PerApp for one app. When both caps are full the per-app one is reported
// (ErrTooManyScheduled), as the more specific. A duplicate key is returned as
// is, without a cap check.
func (store *PGStore) InsertScheduledMessage(
	ctx context.Context, envelope Envelope, targets []DeliveryTarget, caps ScheduledCaps,
) (StoredMessage, bool, error) {
	if envelope.DeliverAt == nil {
		return StoredMessage{}, false, errors.New("insert scheduled message: deliver_at must be set")
	}
	if caps.PerApp < 1 {
		return StoredMessage{}, false, errors.New("insert scheduled message: max scheduled per app must be positive")
	}
	if caps.Total < 1 {
		return StoredMessage{}, false, errors.New("insert scheduled message: max scheduled total must be positive")
	}
	deliverAt := envelope.DeliverAt.UTC()
	envelope.DeliverAt = &deliverAt
	schedule := deliverySchedule{state: StateScheduled, nextAttemptAt: &deliverAt}
	return store.insertWithRetry(ctx, envelope, targets, schedule, caps)
}

// insertWithRetry runs insertOnce, retrying once when the conflicting row is
// deleted between the conflict and the re-select. A non-zero caps.PerApp
// enforces the scheduled caps.
func (store *PGStore) insertWithRetry(
	ctx context.Context, envelope Envelope, targets []DeliveryTarget, schedule deliverySchedule, caps ScheduledCaps,
) (StoredMessage, bool, error) {
	if len(targets) == 0 {
		return StoredMessage{}, false, errors.New("insert message: no delivery targets")
	}
	payload := []byte(envelope.Payload)
	displayJSON, displayErr := encodeDisplay(envelope.Display)
	if displayErr != nil {
		return StoredMessage{}, false, displayErr
	}

	for range maxInsertAttempts {
		stored, duplicate, insertErr := store.insertOnce(ctx, envelope, targets, schedule, caps, payload, displayJSON)
		if errors.Is(insertErr, ErrMessageNotFound) {
			continue
		}
		return stored, duplicate, insertErr
	}
	return StoredMessage{}, false, errors.New("insert message: conflicting message deleted during every attempt")
}

// insertOnce runs one insert transaction. It returns ErrMessageNotFound only
// when the insert hit a conflict and the conflicting row was gone by the
// re-select.
func (store *PGStore) insertOnce(
	ctx context.Context, envelope Envelope, targets []DeliveryTarget, schedule deliverySchedule, caps ScheduledCaps,
	payload []byte, displayJSON []byte,
) (StoredMessage, bool, error) {
	var stored StoredMessage
	var duplicate bool
	capped := caps.PerApp > 0
	txErr := pgutil.WithTx(ctx, store.pool, pgx.TxOptions{}, func(tx pgx.Tx) error {
		if capped {
			// Fixed order (global, then app) so two submits can never deadlock.
			if lockErr := lockGlobalScheduleCap(ctx, tx); lockErr != nil {
				return lockErr
			}
			if lockErr := lockAppScheduleCap(ctx, tx, envelope.AppID); lockErr != nil {
				return lockErr
			}
		}
		var messageID string
		insertErr := tx.QueryRow(ctx,
			`INSERT INTO messages (app_id, channel, idempotency_key, to_destination, to_recipient, deliver_at, critical, payload, display,
  to_recipient_via, to_personal_destination_ids, to_broadcast)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
ON CONFLICT (app_id, idempotency_key) DO NOTHING
RETURNING id::text`,
			envelope.AppID, envelope.Channel, envelope.IdempotencyKey,
			nullIfEmpty(envelope.ToDestination), nullIfEmpty(envelope.ToRecipient),
			envelope.DeliverAt, envelope.Critical, payload, displayJSON,
			nullIfEmpty(string(envelope.ToRecipientVia)), nullIfNoIDs(envelope.ToPersonalDestinationIDs),
			envelope.ToBroadcast,
		).Scan(&messageID)
		if errors.Is(insertErr, pgx.ErrNoRows) {
			existing, loadErr := queryMessage(ctx, tx, `app_id = $1 AND idempotency_key = $2`,
				envelope.AppID, envelope.IdempotencyKey)
			if loadErr != nil {
				return loadErr
			}
			stored = existing
			duplicate = true
			return nil
		}
		if insertErr != nil {
			return pgutil.WrapDBError("insert message", insertErr)
		}

		if deliveriesErr := insertDeliveries(ctx, tx, messageID, targets, schedule); deliveriesErr != nil {
			return deliveriesErr
		}
		if capped {
			// The counts include the message just inserted. The per-app cap is
			// checked first: when both are full it is the more specific answer.
			appCount, countErr := countScheduledForApp(ctx, tx, envelope.AppID)
			if countErr != nil {
				return countErr
			}
			if appCount > caps.PerApp {
				return ErrTooManyScheduled
			}
			totalCount, totalErr := countScheduledTotal(ctx, tx)
			if totalErr != nil {
				return totalErr
			}
			if totalCount > caps.Total {
				return ErrScheduledCapacityReached
			}
		}
		inserted, loadErr := queryMessage(ctx, tx, `id = $1::text::uuid`, messageID)
		if loadErr != nil {
			return loadErr
		}
		stored = inserted
		return nil
	})
	if txErr != nil {
		return StoredMessage{}, false, txErr
	}
	return stored, duplicate, nil
}

// GetMessage returns the message and its deliveries, or ErrMessageNotFound.
// An id that is not a canonical UUID is a miss, not a database error.
func (store *PGStore) GetMessage(ctx context.Context, id string) (StoredMessage, error) {
	if !canonicalUUIDPattern.MatchString(id) {
		return StoredMessage{}, ErrMessageNotFound
	}
	return store.readMessage(ctx, `id = $1::text::uuid`, id)
}

// GetMessageByKey returns the message for (appID, idempotencyKey), or
// ErrMessageNotFound.
func (store *PGStore) GetMessageByKey(
	ctx context.Context, appID string, idempotencyKey string,
) (StoredMessage, error) {
	return store.readMessage(ctx, `app_id = $1 AND idempotency_key = $2`, appID, idempotencyKey)
}

// readMessage loads a message and its deliveries from one REPEATABLE READ
// read-only snapshot, so a concurrent delivery update can never be seen
// half-applied across the two statements.
func (store *PGStore) readMessage(ctx context.Context, where string, args ...any) (StoredMessage, error) {
	var stored StoredMessage
	txErr := pgutil.WithTx(ctx, store.pool, readSnapshotOptions, func(tx pgx.Tx) error {
		var loadErr error
		stored, loadErr = queryMessage(ctx, tx, where, args...)
		return loadErr
	})
	if txErr != nil {
		return StoredMessage{}, txErr
	}
	return stored, nil
}

// ClaimDue leases the oldest due pending delivery. The SELECT ... FOR UPDATE
// SKIP LOCKED and the lease UPDATE run in one transaction on one connection, so
// a second worker either skips the locked row or sees the pushed-out
// next_attempt_at; no transaction spans the HTTP attempt that follows.
func (store *PGStore) ClaimDue(
	ctx context.Context, now time.Time, lease time.Duration,
) (Claim, bool, error) {
	if lease <= 0 {
		return Claim{}, false, errors.New("claim due: lease must be positive")
	}
	var claim Claim
	var found bool
	txErr := pgutil.WithTx(ctx, store.pool, pgx.TxOptions{}, func(tx pgx.Tx) error {
		due, selectErr := scanDelivery(tx.QueryRow(ctx,
			`SELECT `+deliveryColumns+` FROM message_deliveries
WHERE state = 'pending' AND next_attempt_at <= $1
ORDER BY next_attempt_at, id
FOR UPDATE SKIP LOCKED
LIMIT 1`, now))
		if errors.Is(selectErr, pgx.ErrNoRows) {
			return nil
		}
		if selectErr != nil {
			return pgutil.WrapDBError("claim delivery", selectErr)
		}

		leased, leaseErr := scanDelivery(tx.QueryRow(ctx,
			`UPDATE message_deliveries SET next_attempt_at = $2, updated_at = now()
WHERE id = $1 RETURNING `+deliveryColumns, due.ID, now.Add(lease)))
		if leaseErr != nil {
			return pgutil.WrapDBError("lease delivery", leaseErr)
		}
		parent, parentErr := queryMessageHead(ctx, tx, `id = $1::text::uuid`, leased.MessageID)
		if parentErr != nil {
			return parentErr
		}
		claim = Claim{Delivery: leased, Message: parent}
		found = true
		return nil
	})
	if txErr != nil {
		return Claim{}, false, txErr
	}
	return claim, found, nil
}

// DeferDelivery pushes a pending delivery's next_attempt_at out to nextAttemptAt
// and restarts its retry-budget clock, without recording an attempt or touching
// any counter. It only affects a delivery still in state 'pending'; any other
// state (or a missing id) is a no-op, never an error.
func (store *PGStore) DeferDelivery(ctx context.Context, deliveryID int64, nextAttemptAt time.Time) error {
	if _, execErr := store.pool.Exec(ctx,
		`UPDATE message_deliveries SET next_attempt_at = $2, budget_started_at = now(), updated_at = now()
WHERE id = $1 AND state = 'pending'`, deliveryID, nextAttemptAt); execErr != nil {
		return pgutil.WrapDBError("defer delivery", execErr)
	}
	return nil
}

// RecordAttempt logs the attempt and applies its transition under a row lock on
// the delivery, so concurrent recorders serialize and attempt numbers stay
// gap-free and monotonic.
func (store *PGStore) RecordAttempt(ctx context.Context, result AttemptResult) (Delivery, error) {
	if validateErr := validateAttemptResult(result); validateErr != nil {
		return Delivery{}, validateErr
	}
	record := result.Record
	errorText := cleanOptionalText(record.Error, maxAttemptErrorRunes, truncateRunes)
	snippet := cleanOptionalText(record.ResponseSnippet, maxResponseSnippetBytes, truncateBytes)

	var updated Delivery
	txErr := pgutil.WithTx(ctx, store.pool, pgx.TxOptions{}, func(tx pgx.Tx) error {
		current, lockErr := lockDelivery(ctx, tx, record.DeliveryID)
		if lockErr != nil {
			return lockErr
		}
		if current.State != StatePending {
			updated = current
			return nil
		}

		if _, insertErr := tx.Exec(ctx,
			`INSERT INTO delivery_attempts
  (delivery_id, attempt_number, outcome, status_code, latency_ms, error, response_snippet, started_at)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
			current.ID, current.AttemptCount+1, record.Outcome, record.StatusCode, record.LatencyMS,
			errorText, snippet, record.StartedAt); insertErr != nil {
			return pgutil.WrapDBError("insert attempt", insertErr)
		}

		nextAttemptAt := current.NextAttemptAt
		if result.NextState == StatePending {
			nextAttemptAt = result.NextAttemptAt
		}
		var updateErr error
		updated, updateErr = scanDelivery(tx.QueryRow(ctx,
			`UPDATE message_deliveries SET
  state = $2, dead_reason = $3,
  attempt_count = attempt_count + 1, budget_attempts = budget_attempts + 1,
  next_attempt_at = $4, last_status_code = $5,
  delivered_at = CASE WHEN $2::text = 'delivered' THEN now() ELSE delivered_at END,
  updated_at = now()
WHERE id = $1 RETURNING `+deliveryColumns,
			current.ID, result.NextState, result.DeadReason, nextAttemptAt, record.StatusCode))
		if updateErr != nil {
			return pgutil.WrapDBError("update delivery", updateErr)
		}
		return nil
	})
	if txErr != nil {
		return Delivery{}, txErr
	}
	return updated, nil
}

// ListDeliveries returns up to limit deliveries in state, most recently updated
// first.
func (store *PGStore) ListDeliveries(ctx context.Context, state string, limit int) ([]AdminDelivery, error) {
	if !isDeliveryState(state) {
		return nil, &ValidationError{Message: "invalid state"}
	}
	if limit < 1 {
		return nil, &ValidationError{Message: "invalid limit"}
	}
	rows, queryErr := store.pool.Query(ctx,
		`SELECT `+adminDeliveryColumns+` FROM `+adminDeliveryFrom+` WHERE d.state = $1
ORDER BY d.updated_at DESC, d.id DESC LIMIT $2`, state, limit)
	if queryErr != nil {
		return nil, pgutil.WrapDBError("list deliveries", queryErr)
	}
	deliveries, collectErr := collectAdminDeliveries(rows)
	if collectErr != nil {
		return nil, pgutil.WrapDBError("list deliveries", collectErr)
	}
	return deliveries, nil
}

// ListAttempts returns a delivery's attempts in attempt order. The existence
// check and the read share one snapshot, so an absent delivery is
// ErrDeliveryNotFound rather than an empty list.
func (store *PGStore) ListAttempts(ctx context.Context, deliveryID int64) ([]Attempt, error) {
	attempts := []Attempt{}
	txErr := pgutil.WithTx(ctx, store.pool, readSnapshotOptions, func(tx pgx.Tx) error {
		var exists bool
		if existsErr := tx.QueryRow(ctx,
			`SELECT EXISTS (SELECT 1 FROM message_deliveries WHERE id = $1)`, deliveryID,
		).Scan(&exists); existsErr != nil {
			return pgutil.WrapDBError("check delivery", existsErr)
		}
		if !exists {
			return ErrDeliveryNotFound
		}

		rows, queryErr := tx.Query(ctx,
			`SELECT `+attemptColumns+` FROM delivery_attempts WHERE delivery_id = $1 ORDER BY attempt_number`,
			deliveryID)
		if queryErr != nil {
			return pgutil.WrapDBError("list attempts", queryErr)
		}
		defer rows.Close()
		for rows.Next() {
			var attempt Attempt
			if scanErr := rows.Scan(
				&attempt.ID, &attempt.DeliveryID, &attempt.AttemptNumber, &attempt.Outcome, &attempt.StatusCode,
				&attempt.LatencyMS, &attempt.Error, &attempt.ResponseSnippet, &attempt.StartedAt,
			); scanErr != nil {
				return pgutil.WrapDBError("list attempts", scanErr)
			}
			attempts = append(attempts, attempt)
		}
		if rowsErr := rows.Err(); rowsErr != nil {
			return pgutil.WrapDBError("list attempts", rowsErr)
		}
		return nil
	})
	if txErr != nil {
		return nil, txErr
	}
	return attempts, nil
}

// Replay returns a dead delivery to the queue with a fresh retry budget. The
// cumulative attempt_count is kept so log numbering stays monotonic.
func (store *PGStore) Replay(ctx context.Context, deliveryID int64, now time.Time) (AdminDelivery, error) {
	if now.IsZero() {
		return AdminDelivery{}, errors.New("replay delivery: now must be set")
	}
	var replayed AdminDelivery
	txErr := pgutil.WithTx(ctx, store.pool, pgx.TxOptions{}, func(tx pgx.Tx) error {
		current, lockErr := lockDelivery(ctx, tx, deliveryID)
		if lockErr != nil {
			return lockErr
		}
		if current.State != StateDead {
			return ErrDeliveryNotDead
		}
		if current.DestinationID != nil {
			// A destination with no URL yet (sealed_secrets IS NULL, including a
			// disabled one) cannot take a replay: the delivery would only re-park.
			var pending bool
			if pendingErr := tx.QueryRow(ctx,
				`SELECT sealed_secrets IS NULL FROM destinations WHERE id = $1`, *current.DestinationID,
			).Scan(&pending); pendingErr != nil && !errors.Is(pendingErr, pgx.ErrNoRows) {
				return pgutil.WrapDBError("replay delivery", pendingErr)
			}
			if pending {
				return registry.ErrDestinationPending
			}
		}
		if _, updateErr := tx.Exec(ctx,
			`UPDATE message_deliveries SET
  state = 'pending', dead_reason = NULL, budget_attempts = 0,
  budget_started_at = $2, next_attempt_at = $2, updated_at = now()
WHERE id = $1`, current.ID, now); updateErr != nil {
			return pgutil.WrapDBError("replay delivery", updateErr)
		}
		var selectErr error
		replayed, selectErr = scanAdminDelivery(tx.QueryRow(ctx,
			`SELECT `+adminDeliveryColumns+` FROM `+adminDeliveryFrom+` WHERE d.id = $1`, current.ID))
		if selectErr != nil {
			return pgutil.WrapDBError("replay delivery", selectErr)
		}
		return nil
	})
	if txErr != nil {
		return AdminDelivery{}, txErr
	}
	return replayed, nil
}

// DeleteExpired deletes messages older than cutoff that have no pending,
// scheduled or parked delivery. Deliveries and attempts cascade.
//
// A message's age counts from the latest of created_at, deliver_at, released_at
// and release_failed_at, so a long-scheduled or long-held message keeps its full
// retention after it is released. A cancelled message ages from cancelled_at
// instead, so a far-future deliver_at does not keep it. A message that is still
// held (held_at set) is never deleted here; DeleteExpiredHeld owns it. The
// sargable created_at < cutoff bound stays in the predicate so
// messages_created_at_idx remains usable.
//
// Known, accepted race: a Replay of a dead delivery on a message sitting right
// at the retention cutoff can commit between this statement's snapshot and its
// cascade, and the replayed delivery is then deleted with its message. The
// window is one statement long and the operator is replaying a delivery that is
// already about to age out, so it is not worth a lock protocol.
//
// It deletes in batches of DeleteExpiredBatchSize, one short statement each, so a
// large backlog never holds one long transaction or lock, and it stops after
// DeleteExpiredMaxBatches batches (the next sweep continues). On an error it
// returns the count deleted so far together with the error.
func (store *PGStore) DeleteExpired(ctx context.Context, cutoff time.Time) (int64, error) {
	return store.DeleteExpiredInBatches(ctx, cutoff, DeleteExpiredBatchSize)
}

// DeleteExpiredInBatches is DeleteExpired with an explicit batch size, which
// must be positive; it is exported only so tests can use a small batch size. It
// stops early, with the context's error, once ctx is done, and stops after
// DeleteExpiredMaxBatches batches with the total so far and a nil error.
func (store *PGStore) DeleteExpiredInBatches(ctx context.Context, cutoff time.Time, batchSize int) (int64, error) {
	if batchSize < 1 {
		return 0, errors.New("delete expired messages: batch size must be positive")
	}
	var total int64
	for range DeleteExpiredMaxBatches {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return total, fmt.Errorf("delete expired messages: %w", ctxErr)
		}
		tag, execErr := store.pool.Exec(ctx, deleteExpiredSQL, cutoff, batchSize)
		if execErr != nil {
			return total, pgutil.WrapDBError("delete expired messages", execErr)
		}
		deleted := tag.RowsAffected()
		total += deleted
		if deleted < int64(batchSize) {
			return total, nil
		}
	}
	return total, nil
}

// DeleteExpiredHeld deletes held messages (held_at set) whose held_at is older
// than heldCutoff and returns how many. A message the releaser has just released
// (held_at cleared) or that another transaction has row-locked is never deleted:
// a message is either released intact or deleted while still held. It is batched
// and capped like DeleteExpired.
func (store *PGStore) DeleteExpiredHeld(ctx context.Context, heldCutoff time.Time) (int64, error) {
	return store.DeleteExpiredHeldInBatches(ctx, heldCutoff, DeleteExpiredBatchSize)
}

// DeleteExpiredHeldInBatches is DeleteExpiredHeld with an explicit positive
// batch size, exported only so tests can use a small one. It stops early, with
// the context's error, once ctx is done, and after DeleteExpiredMaxBatches
// batches with the total so far and a nil error.
func (store *PGStore) DeleteExpiredHeldInBatches(ctx context.Context, heldCutoff time.Time, batchSize int) (int64, error) {
	if batchSize < 1 {
		return 0, errors.New("delete expired held messages: batch size must be positive")
	}
	var total int64
	for range DeleteExpiredMaxBatches {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return total, fmt.Errorf("delete expired held messages: %w", ctxErr)
		}
		tag, execErr := store.pool.Exec(ctx, deleteExpiredHeldSQL, heldCutoff, batchSize)
		if execErr != nil {
			return total, pgutil.WrapDBError("delete expired held messages", execErr)
		}
		deleted := tag.RowsAffected()
		total += deleted
		if deleted < int64(batchSize) {
			return total, nil
		}
	}
	return total, nil
}

// lockDelivery selects a delivery FOR UPDATE, or ErrDeliveryNotFound.
func lockDelivery(ctx context.Context, db pgutil.Querier, deliveryID int64) (Delivery, error) {
	delivery, scanErr := scanDelivery(db.QueryRow(ctx,
		`SELECT `+deliveryColumns+` FROM message_deliveries WHERE id = $1 FOR UPDATE`, deliveryID))
	if errors.Is(scanErr, pgx.ErrNoRows) {
		return Delivery{}, ErrDeliveryNotFound
	}
	if scanErr != nil {
		return Delivery{}, pgutil.WrapDBError("lock delivery", scanErr)
	}
	return delivery, nil
}

// validateAttemptResult rejects a result whose transition would break the
// state / dead_reason invariant. It fails closed: an unknown NextState is an
// error, never a silent pending.
func validateAttemptResult(result AttemptResult) error {
	if (result.Record.Outcome == OutcomeSuccess) != (result.NextState == StateDelivered) {
		return errors.New("record attempt: outcome success must pair with state delivered, and no other outcome may")
	}
	switch result.NextState {
	case StatePending:
		if result.NextAttemptAt.IsZero() {
			return errors.New("record attempt: pending result needs next_attempt_at")
		}
		if result.DeadReason != nil {
			return errors.New("record attempt: dead_reason set on a non-dead result")
		}
	case StateDelivered:
		if result.DeadReason != nil {
			return errors.New("record attempt: dead_reason set on a non-dead result")
		}
	case StateDead:
		if result.DeadReason == nil || *result.DeadReason == "" {
			return errors.New("record attempt: dead result needs dead_reason")
		}
	default:
		return fmt.Errorf("record attempt: unknown next state %q", result.NextState)
	}
	return nil
}

// isDeliveryState reports whether state is a Delivery Log state. The scheduled
// and cancelled states are deliberately not in the Log, so they are rejected;
// parked is in the Log (operators watch it).
func isDeliveryState(state string) bool {
	return state == StatePending || state == StateDelivered || state == StateDead || state == StateParked
}

// cleanOptionalText makes untrusted remote text storable and bounded: invalid
// UTF-8 becomes U+FFFD and NUL bytes (which Postgres text rejects) are dropped,
// then truncate cuts it to limit. A nil input stays nil (SQL NULL).
func cleanOptionalText(text *string, limit int, truncate func(string, int) string) *string {
	if text == nil {
		return nil
	}
	cleaned := strings.ToValidUTF8(*text, string(utf8.RuneError))
	cleaned = strings.ReplaceAll(cleaned, "\x00", "")
	cleaned = truncate(cleaned, limit)
	return &cleaned
}

// truncateRunes returns text cut to at most limit runes. text must be valid UTF-8.
func truncateRunes(text string, limit int) string {
	if limit <= 0 {
		return ""
	}
	count := 0
	for index := range text {
		if count == limit {
			return text[:index]
		}
		count++
	}
	return text
}

// truncateBytes returns text cut to at most limit bytes, backing up to a rune
// boundary so a multi-byte rune is dropped whole. text must be valid UTF-8.
func truncateBytes(text string, limit int) string {
	if limit <= 0 {
		return ""
	}
	if len(text) <= limit {
		return text
	}
	cut := limit
	for cut > 0 && !utf8.RuneStart(text[cut]) {
		cut--
	}
	return text[:cut]
}

// deliverySchedule is the initial state a batch of new deliveries is inserted
// in. A nil time takes the column default (the transaction's now()).
type deliverySchedule struct {
	state           string
	nextAttemptAt   *time.Time
	budgetStartedAt *time.Time
}

// pendingNow queues deliveries immediately, due at the transaction's now().
var pendingNow = deliverySchedule{state: StatePending}

// insertDeliveries bulk-inserts one delivery per target in the given initial
// state.
func insertDeliveries(
	ctx context.Context, tx pgx.Tx, messageID string, targets []DeliveryTarget, schedule deliverySchedule,
) error {
	// A *int64 slice encodes a nil entry (a recipient target) as SQL NULL.
	destinationIDs := make([]*int64, 0, len(targets))
	destinationNames := make([]string, 0, len(targets))
	destinationTypes := make([]string, 0, len(targets))
	for _, target := range targets {
		destinationIDs = append(destinationIDs, target.DestinationID)
		destinationNames = append(destinationNames, target.DestinationName)
		destinationTypes = append(destinationTypes, target.DestinationType)
	}
	if _, execErr := tx.Exec(ctx,
		`INSERT INTO message_deliveries
  (message_id, destination_id, destination_name, destination_type, state, next_attempt_at, budget_started_at)
SELECT $1::text::uuid, destination_id, destination_name, destination_type,
  $5::text, COALESCE($6::timestamptz, now()), COALESCE($7::timestamptz, now())
FROM unnest($2::bigint[], $3::text[], $4::text[]) AS target(destination_id, destination_name, destination_type)`,
		messageID, destinationIDs, destinationNames, destinationTypes,
		schedule.state, schedule.nextAttemptAt, schedule.budgetStartedAt); execErr != nil {
		return pgutil.WrapDBError("insert deliveries", execErr)
	}
	return nil
}

// queryMessage loads the message matching the where clause and its deliveries,
// or ErrMessageNotFound.
func queryMessage(ctx context.Context, db pgutil.Querier, where string, args ...any) (StoredMessage, error) {
	stored, headErr := queryMessageHead(ctx, db, where, args...)
	if headErr != nil {
		return StoredMessage{}, headErr
	}

	rows, queryErr := db.Query(ctx,
		`SELECT `+deliveryColumns+` FROM message_deliveries WHERE message_id = $1::text::uuid `+deliveryOrder, stored.ID)
	if queryErr != nil {
		return StoredMessage{}, pgutil.WrapDBError("get deliveries", queryErr)
	}
	deliveries, collectErr := collectDeliveries(rows)
	if collectErr != nil {
		return StoredMessage{}, pgutil.WrapDBError("get deliveries", collectErr)
	}
	stored.Deliveries = deliveries
	return stored, nil
}

// queryMessageHead loads the message matching the where clause without its
// deliveries, or ErrMessageNotFound.
func queryMessageHead(ctx context.Context, db pgutil.Querier, where string, args ...any) (StoredMessage, error) {
	stored, scanErr := scanMessage(db.QueryRow(ctx, `SELECT `+messageColumns+` FROM messages WHERE `+where, args...))
	if scanErr != nil {
		if errors.Is(scanErr, pgx.ErrNoRows) {
			return StoredMessage{}, ErrMessageNotFound
		}
		return StoredMessage{}, pgutil.WrapDBError("get message", scanErr)
	}
	return stored, nil
}

// scanMessage reads one row selected with messageColumns (Deliveries is left
// for the caller).
func scanMessage(row pgutil.RowScanner) (StoredMessage, error) {
	var stored StoredMessage
	var payload, displayJSON []byte
	if scanErr := row.Scan(
		&stored.ID, &stored.Envelope.AppID, &stored.Envelope.Channel, &stored.Envelope.IdempotencyKey,
		&stored.Envelope.ToDestination, &stored.Envelope.ToRecipient, &stored.Envelope.DeliverAt,
		&stored.Envelope.Critical, &payload, &displayJSON, &stored.CreatedAt, &stored.CancelledAt,
		&stored.HeldAt, &stored.HeldCancelledAt, &stored.ReleasedAt, &stored.ReleaseFailedAt, &stored.ReleaseFailedReason,
		&stored.Envelope.ToRecipientVia, &stored.Envelope.ToPersonalDestinationIDs,
		&stored.Envelope.ToBroadcast,
	); scanErr != nil {
		return StoredMessage{}, scanErr
	}
	stored.Envelope.Payload = json.RawMessage(payload)
	if displayJSON != nil {
		var display Display
		if unmarshalErr := json.Unmarshal(displayJSON, &display); unmarshalErr != nil {
			return StoredMessage{}, fmt.Errorf("decode display: %w", unmarshalErr)
		}
		stored.Envelope.Display = &display
	}
	return stored, nil
}

// collectDeliveries drains rows into a non-nil slice and closes them.
func collectDeliveries(rows pgx.Rows) ([]Delivery, error) {
	defer rows.Close()
	deliveries := []Delivery{}
	for rows.Next() {
		delivery, scanErr := scanDelivery(rows)
		if scanErr != nil {
			return nil, scanErr
		}
		deliveries = append(deliveries, delivery)
	}
	if rowsErr := rows.Err(); rowsErr != nil {
		return nil, rowsErr
	}
	return deliveries, nil
}

// scanDelivery reads one row selected with deliveryColumns.
func scanDelivery(row pgutil.RowScanner) (Delivery, error) {
	var delivery Delivery
	if scanErr := row.Scan(
		&delivery.ID, &delivery.MessageID, &delivery.DestinationID, &delivery.DestinationName,
		&delivery.DestinationType, &delivery.State, &delivery.DeadReason, &delivery.AttemptCount,
		&delivery.BudgetAttempts, &delivery.BudgetStartedAt, &delivery.NextAttemptAt,
		&delivery.LastStatusCode, &delivery.DeliveredAt, &delivery.CreatedAt, &delivery.UpdatedAt,
		&delivery.ParkedUntil,
	); scanErr != nil {
		return Delivery{}, scanErr
	}
	return delivery, nil
}

// collectAdminDeliveries drains rows into a non-nil slice and closes them.
func collectAdminDeliveries(rows pgx.Rows) ([]AdminDelivery, error) {
	defer rows.Close()
	deliveries := []AdminDelivery{}
	for rows.Next() {
		delivery, scanErr := scanAdminDelivery(rows)
		if scanErr != nil {
			return nil, scanErr
		}
		deliveries = append(deliveries, delivery)
	}
	if rowsErr := rows.Err(); rowsErr != nil {
		return nil, rowsErr
	}
	return deliveries, nil
}

// scanAdminDelivery reads one row selected with adminDeliveryColumns.
func scanAdminDelivery(row pgutil.RowScanner) (AdminDelivery, error) {
	var delivery AdminDelivery
	if scanErr := row.Scan(
		&delivery.ID, &delivery.MessageID, &delivery.DestinationID, &delivery.DestinationName,
		&delivery.DestinationType, &delivery.State, &delivery.DeadReason, &delivery.AttemptCount,
		&delivery.BudgetAttempts, &delivery.BudgetStartedAt, &delivery.NextAttemptAt,
		&delivery.LastStatusCode, &delivery.DeliveredAt, &delivery.CreatedAt, &delivery.UpdatedAt,
		&delivery.ParkedUntil, &delivery.AppID, &delivery.Channel, &delivery.DestinationPending, &delivery.ToRecipient,
	); scanErr != nil {
		return AdminDelivery{}, scanErr
	}
	return delivery, nil
}

// encodeDisplay returns the display as JSON, or nil (SQL NULL) when absent.
func encodeDisplay(display *Display) ([]byte, error) {
	if display == nil {
		return nil, nil
	}
	encoded, marshalErr := json.Marshal(display)
	if marshalErr != nil {
		return nil, fmt.Errorf("encode display: %w", marshalErr)
	}
	return encoded, nil
}

// nullIfNoIDs maps an empty id list to nil (SQL NULL), never an empty array, so
// the to_personal_destination_ids CHECKs see NULL.
func nullIfNoIDs(ids []int64) []int64 {
	if len(ids) == 0 {
		return nil
	}
	return ids
}

// nullIfEmpty maps an omitted (empty) string to SQL NULL, so the
// num_nonnulls(to_destination, to_recipient) <= 1 CHECK sees NULL, not ”.
func nullIfEmpty(value string) *string {
	if value == "" {
		return nil
	}
	return &value
}
