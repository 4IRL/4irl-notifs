//go:build integration

package appteardown

import (
	"context"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/pgtest"
)

const (
	parkedTeardownBudget = 30 * time.Second
	teardownPollInterval = 20 * time.Millisecond
)

// insertParkedDelivery inserts a message and a parked delivery to destinationID with the given attempt_count.
func insertParkedDelivery(
	ctx context.Context, testInstance *testing.T, queryer interface {
		QueryRow(context.Context, string, ...any) pgx.Row
	}, appID, key string, destinationID int64, attemptCount int,
) int64 {
	testInstance.Helper()
	var messageID string
	if err := queryer.QueryRow(ctx,
		`INSERT INTO messages (app_id, channel, idempotency_key, payload) VALUES ($1, 'alerts', $2, '{}') RETURNING id`,
		appID, key).Scan(&messageID); err != nil {
		testInstance.Fatalf("insert message %s: %v", key, err)
	}
	var deliveryID int64
	if err := queryer.QueryRow(ctx,
		`INSERT INTO message_deliveries
  (message_id, destination_id, destination_name, destination_type, state, parked_at, parked_until, attempt_count)
VALUES ($1, $2, 'parked_target', 'webhook', 'parked', now(), now() + interval '7 days', $3) RETURNING id`,
		messageID, destinationID, attemptCount).Scan(&deliveryID); err != nil {
		testInstance.Fatalf("insert parked delivery %s: %v", key, err)
	}
	return deliveryID
}

type deliverySnapshot struct {
	state         string
	deadReason    *string
	attemptCount  int
	destinationID *int64
	attempts      []string
}

func loadDelivery(ctx context.Context, testInstance *testing.T, pool *pgxpool.Pool, deliveryID int64) deliverySnapshot {
	testInstance.Helper()
	var snapshot deliverySnapshot
	if err := pool.QueryRow(ctx,
		`SELECT state, dead_reason, attempt_count, destination_id FROM message_deliveries WHERE id = $1`,
		deliveryID).Scan(&snapshot.state, &snapshot.deadReason, &snapshot.attemptCount, &snapshot.destinationID); err != nil {
		testInstance.Fatalf("load delivery %d: %v", deliveryID, err)
	}
	rows, err := pool.Query(ctx,
		`SELECT outcome || ':' || attempt_number || ':' || COALESCE(error, '') FROM delivery_attempts
WHERE delivery_id = $1 ORDER BY attempt_number`, deliveryID)
	if err != nil {
		testInstance.Fatalf("load attempts: %v", err)
	}
	defer rows.Close()
	for rows.Next() {
		var attempt string
		if scanErr := rows.Scan(&attempt); scanErr != nil {
			testInstance.Fatalf("scan attempt: %v", scanErr)
		}
		snapshot.attempts = append(snapshot.attempts, attempt)
	}
	return snapshot
}

func assertDeadLettered(
	testInstance *testing.T, snapshot deliverySnapshot, wantAttemptCount int, wantAttempt string,
) {
	testInstance.Helper()
	if snapshot.state != "dead" || snapshot.deadReason == nil || *snapshot.deadReason != "destination_deleted" {
		testInstance.Errorf("delivery = %+v, want dead / destination_deleted", snapshot)
	}
	if snapshot.destinationID != nil {
		testInstance.Errorf("destination_id = %v, want NULL (destination deleted)", *snapshot.destinationID)
	}
	if snapshot.attemptCount != wantAttemptCount {
		testInstance.Errorf("attempt_count = %d, want %d", snapshot.attemptCount, wantAttemptCount)
	}
	if len(snapshot.attempts) != 1 || snapshot.attempts[0] != wantAttempt {
		testInstance.Errorf("attempt rows = %v, want exactly [%s]", snapshot.attempts, wantAttempt)
	}
}

func TestDeleteOwnedObjectsDeadLettersOnlyTheAppsParkedDeliveries(testInstance *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), parkedTeardownBudget)
	defer cancel()
	pool := pgtest.IsolatedPool(ctx, testInstance)
	store := NewPGStore(pool)

	appDestination := insertDestination(ctx, testInstance, pool, "urls4irl_hook", "urls4irl")
	otherDestination := insertDestination(ctx, testInstance, pool, "chores4irl_hook", "chores4irl")
	fresh := insertParkedDelivery(ctx, testInstance, pool, "urls4irl", "fresh", appDestination, 0)
	retried := insertParkedDelivery(ctx, testInstance, pool, "urls4irl", "retried", appDestination, 2)
	other := insertParkedDelivery(ctx, testInstance, pool, "chores4irl", "other", otherDestination, 0)

	deleted, err := store.DeleteOwnedObjects(ctx, "urls4irl")
	if err != nil {
		testInstance.Fatalf("DeleteOwnedObjects: %v", err)
	}
	if deleted.DeadLetteredParked != 2 || deleted.Destinations != 1 {
		testInstance.Fatalf("deleted = %+v, want 2 dead-lettered parked and 1 destination", deleted)
	}
	assertDeadLettered(testInstance, loadDelivery(ctx, testInstance, pool, fresh), 1,
		"terminal:1:destination no longer exists")
	// A row that already had attempt_count 2 ends at 3 with an attempt row numbered 3 (no gap, no collision).
	assertDeadLettered(testInstance, loadDelivery(ctx, testInstance, pool, retried), 3,
		"terminal:3:destination no longer exists")

	if remaining := count(ctx, testInstance, pool, `SELECT count(*) FROM destinations WHERE id = $1`, otherDestination); remaining != 1 {
		testInstance.Fatalf("the other app's destination count = %d, want 1", remaining)
	}
	untouched := loadDelivery(ctx, testInstance, pool, other)
	if untouched.state != "parked" || untouched.destinationID == nil || len(untouched.attempts) != 0 {
		testInstance.Fatalf("another app's parked delivery = %+v, want still parked with no attempts", untouched)
	}
}

func TestDeleteOwnedObjectsWaitsForAParkInFlightAndOrphansNothing(testInstance *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), parkedTeardownBudget)
	defer cancel()
	pool := pgtest.IsolatedPool(ctx, testInstance)
	store := NewPGStore(pool)

	appDestination := insertDestination(ctx, testInstance, pool, "urls4irl_hook", "urls4irl")

	// A park in flight: FOR SHARE on the destination and an uncommitted parked delivery.
	parkTx, beginErr := pool.Begin(ctx)
	if beginErr != nil {
		testInstance.Fatalf("begin park tx: %v", beginErr)
	}
	defer func() { _ = parkTx.Rollback(ctx) }()
	if _, lockErr := parkTx.Exec(ctx, `SELECT id FROM destinations WHERE id = $1 FOR SHARE`, appDestination); lockErr != nil {
		testInstance.Fatalf("share-lock destination: %v", lockErr)
	}
	deliveryID := insertParkedDelivery(ctx, testInstance, parkTx, "urls4irl", "inflight", appDestination, 0)

	type teardownResult struct {
		deleted Deleted
		err     error
	}
	resultCh := make(chan teardownResult, 1)
	go func() {
		deleted, err := store.DeleteOwnedObjects(ctx, "urls4irl")
		resultCh <- teardownResult{deleted: deleted, err: err}
	}()

	// Wait until teardown is provably blocked on the destination lock (a backend waiting on a lock whose
	// query is the destination FOR UPDATE), not merely slow to start.
	deadline := time.Now().Add(parkedTeardownBudget / 2)
	for {
		var waiting int
		if err := pool.QueryRow(ctx,
			`SELECT count(*) FROM pg_stat_activity
WHERE wait_event_type = 'Lock' AND query LIKE '%FROM destinations%destination_shared_apps%FOR UPDATE%'`).Scan(&waiting); err != nil {
			testInstance.Fatalf("poll lock waits: %v", err)
		}
		if waiting > 0 {
			break
		}
		select {
		case result := <-resultCh:
			testInstance.Fatalf("teardown finished while a park held the destination lock: %+v", result)
		default:
		}
		if time.Now().After(deadline) {
			testInstance.Fatal("teardown never reached the destination lock wait")
		}
		time.Sleep(teardownPollInterval)
	}

	if commitErr := parkTx.Commit(ctx); commitErr != nil {
		testInstance.Fatalf("commit park: %v", commitErr)
	}
	select {
	case result := <-resultCh:
		if result.err != nil {
			testInstance.Fatalf("DeleteOwnedObjects: %v", result.err)
		}
		if result.deleted.DeadLetteredParked != 1 {
			testInstance.Fatalf("deleted = %+v, want the in-flight park dead-lettered", result.deleted)
		}
	case <-time.After(parkedTeardownBudget):
		testInstance.Fatal("teardown did not finish after the park committed (deadlock?)")
	}

	assertDeadLettered(testInstance, loadDelivery(ctx, testInstance, pool, deliveryID), 1,
		"terminal:1:destination no longer exists")
}
