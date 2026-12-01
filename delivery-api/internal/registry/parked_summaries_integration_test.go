//go:build integration

package registry_test

import (
	"context"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// seedSummaryDelivery inserts a message and one delivery in state to destinationID. parked_at and created_at
// are set explicitly so a query that reads the wrong clock cannot pass.
func seedSummaryDelivery(
	ctx context.Context, testInstance *testing.T, pool *pgxpool.Pool,
	key string, destinationID int64, state string, createdAt time.Time, parkedAt *time.Time,
) {
	testInstance.Helper()
	var messageID string
	if err := pool.QueryRow(ctx,
		`INSERT INTO messages (app_id, channel, idempotency_key, payload) VALUES ('summary_app', 'alerts', $1, '{}')
RETURNING id`, key).Scan(&messageID); err != nil {
		testInstance.Fatalf("insert message %s: %v", key, err)
	}
	var parkedUntil *time.Time
	if parkedAt != nil {
		until := parkedAt.Add(7 * 24 * time.Hour)
		parkedUntil = &until
	}
	var deadReason *string
	if state == "dead" {
		reason := "budget_exhausted"
		deadReason = &reason
	}
	if _, err := pool.Exec(ctx,
		`INSERT INTO message_deliveries
  (message_id, destination_id, destination_name, destination_type, state, dead_reason, created_at, parked_at, parked_until)
VALUES ($1, $2, 'summary_target', 'webhook', $3, $4, $5, $6, $7)`,
		messageID, destinationID, state, deadReason, createdAt, parkedAt, parkedUntil); err != nil {
		testInstance.Fatalf("insert %s delivery %s: %v", state, key, err)
	}
}

func TestParkedSummariesCountsOnlyParkedAndUsesParkedAt(testInstance *testing.T) {
	ctx, store, pool := newTestStore(testInstance)
	destinationA := mustInsertDestination(ctx, testInstance, store, "summary_a")
	destinationB := mustInsertDestination(ctx, testInstance, store, "summary_b")
	destinationC := mustInsertDestination(ctx, testInstance, store, "summary_c")

	base := time.Date(2026, 11, 1, 12, 0, 0, 0, time.UTC)
	olderParkedAt := base.Add(48 * time.Hour)
	newerParkedAt := base.Add(72 * time.Hour)
	// The row with the older parked_at has the newer created_at, so min(created_at) would pick the other one.
	seedSummaryDelivery(ctx, testInstance, pool, "a_old_park", destinationA.ID, "parked", base.Add(24*time.Hour), &olderParkedAt)
	seedSummaryDelivery(ctx, testInstance, pool, "a_new_park", destinationA.ID, "parked", base, &newerParkedAt)
	seedSummaryDelivery(ctx, testInstance, pool, "a_pending", destinationA.ID, "pending", base.Add(-96*time.Hour), nil)
	seedSummaryDelivery(ctx, testInstance, pool, "a_dead", destinationA.ID, "dead", base.Add(-96*time.Hour), nil)
	seedSummaryDelivery(ctx, testInstance, pool, "a_delivered", destinationA.ID, "delivered", base.Add(-96*time.Hour), nil)
	bParkedAt := base.Add(10 * time.Hour)
	seedSummaryDelivery(ctx, testInstance, pool, "b_park", destinationB.ID, "parked", base, &bParkedAt)

	summaries, err := store.ParkedSummaries(ctx, []int64{destinationA.ID, destinationB.ID, destinationC.ID})
	if err != nil {
		testInstance.Fatalf("ParkedSummaries: %v", err)
	}
	summaryA := summaries[destinationA.ID]
	if summaryA.WaitingCount != 2 || summaryA.OldestWaitingAt == nil || !summaryA.OldestWaitingAt.Equal(olderParkedAt) {
		testInstance.Errorf("destination A summary = %+v, want count 2 and oldest %v", summaryA, olderParkedAt)
	}
	summaryB := summaries[destinationB.ID]
	if summaryB.WaitingCount != 1 || summaryB.OldestWaitingAt == nil || !summaryB.OldestWaitingAt.Equal(bParkedAt) {
		testInstance.Errorf("destination B summary = %+v, want count 1 and oldest %v", summaryB, bParkedAt)
	}
	if summaryC, present := summaries[destinationC.ID]; present {
		testInstance.Errorf("destination C summary = %+v, want absent from the map", summaryC)
	}
	if len(summaries) != 2 {
		testInstance.Errorf("summaries has %d entries, want 2", len(summaries))
	}
}

func TestParkedSummariesWithNoIDsReturnsEmptyMap(testInstance *testing.T) {
	ctx, store, _ := newTestStore(testInstance)
	summaries, err := store.ParkedSummaries(ctx, nil)
	if err != nil {
		testInstance.Fatalf("ParkedSummaries: %v", err)
	}
	if summaries == nil || len(summaries) != 0 {
		testInstance.Errorf("summaries = %v, want an empty non-nil map", summaries)
	}
}
