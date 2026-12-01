//go:build integration

package message_test

import (
	"context"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/message"
)

type deferRow struct {
	nextAttemptAt   time.Time
	budgetStartedAt time.Time
	updatedAt       time.Time
	attemptCount    int
	budgetAttempts  int
}

func loadDeferRow(ctx context.Context, testInstance *testing.T, pool *pgxpool.Pool, deliveryID int64) deferRow {
	testInstance.Helper()
	var row deferRow
	scanErr := pool.QueryRow(ctx,
		`SELECT next_attempt_at, budget_started_at, updated_at, attempt_count, budget_attempts
FROM message_deliveries WHERE id = $1`, deliveryID).
		Scan(&row.nextAttemptAt, &row.budgetStartedAt, &row.updatedAt, &row.attemptCount, &row.budgetAttempts)
	if scanErr != nil {
		testInstance.Fatalf("load delivery %d: %v", deliveryID, scanErr)
	}
	return row
}

func TestDeferDeliveryMovesAPendingDeliveryWithoutAnAttempt(testInstance *testing.T) {
	ctx, store, registryStore, pool := newMessageStore(testInstance)
	_, ids := seedQueue(ctx, testInstance, store, registryStore, pool, "defer-pending", "only")
	old := time.Now().Add(-25 * time.Hour)
	if _, execErr := pool.Exec(ctx,
		`UPDATE message_deliveries SET budget_started_at = $2 WHERE id = $1`, ids["only"], old); execErr != nil {
		testInstance.Fatalf("age the budget clock: %v", execErr)
	}
	next := time.Now().Add(5 * time.Minute).UTC().Truncate(time.Millisecond)

	if deferErr := store.DeferDelivery(ctx, ids["only"], next); deferErr != nil {
		testInstance.Fatalf("DeferDelivery: %v", deferErr)
	}

	row := loadDeferRow(ctx, testInstance, pool, ids["only"])
	if !row.nextAttemptAt.Equal(next) {
		testInstance.Errorf("next_attempt_at = %v, want %v", row.nextAttemptAt, next)
	}
	if time.Since(row.budgetStartedAt) > time.Minute {
		testInstance.Errorf("budget_started_at = %v, want reset to about now", row.budgetStartedAt)
	}
	if row.attemptCount != 0 || row.budgetAttempts != 0 {
		testInstance.Errorf("counters = %d/%d, want 0/0", row.attemptCount, row.budgetAttempts)
	}
	if got := countRows(ctx, testInstance, pool, "delivery_attempts"); got != 0 {
		testInstance.Errorf("delivery_attempts rows = %d, want 0", got)
	}
}

func TestDeferDeliveryOnANonPendingDeliveryChangesNothing(testInstance *testing.T) {
	ctx, store, registryStore, pool := newMessageStore(testInstance)
	_, ids := seedQueue(ctx, testInstance, store, registryStore, pool, "defer-nonpending", "delivered", "dead", "cancelled")
	deadReason := message.DeadReasonGone
	forceState(ctx, testInstance, pool, ids["delivered"], message.StateDelivered, nil, queueBaseTime)
	forceState(ctx, testInstance, pool, ids["dead"], message.StateDead, &deadReason, queueBaseTime)
	forceState(ctx, testInstance, pool, ids["cancelled"], message.StateCancelled, nil, queueBaseTime)

	for name, deliveryID := range ids {
		before := loadDeferRow(ctx, testInstance, pool, deliveryID)
		if deferErr := store.DeferDelivery(ctx, deliveryID, queueBaseTime.Add(time.Hour)); deferErr != nil {
			testInstance.Fatalf("DeferDelivery %s: %v", name, deferErr)
		}
		after := loadDeferRow(ctx, testInstance, pool, deliveryID)
		if !after.nextAttemptAt.Equal(before.nextAttemptAt) ||
			!after.budgetStartedAt.Equal(before.budgetStartedAt) || !after.updatedAt.Equal(before.updatedAt) {
			testInstance.Errorf("%s: row changed by DeferDelivery: before %+v, after %+v", name, before, after)
		}
	}
}
