//go:build integration

package message_test

import (
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/message"
)

func TestParkedDeliveryIsKeptByRetentionAndListed(testInstance *testing.T) {
	ctx, store, registryStore, pool := newMessageStore(testInstance)
	pager := seedTarget(ctx, testInstance, registryStore, "pager")
	realNow := time.Now().UTC()
	cutoff := realNow.Add(-time.Hour)
	old := cutoff.Add(-24 * time.Hour)

	stored, _, insertErr := store.InsertMessage(ctx, sampleEnvelope("parked-retention"), []message.DeliveryTarget{pager})
	if insertErr != nil {
		testInstance.Fatalf("InsertMessage: %v", insertErr)
	}
	// Park the delivery by hand with both clocks set, as the parking path will.
	if _, execErr := pool.Exec(ctx,
		`UPDATE message_deliveries SET state = 'parked', parked_until = $2, parked_at = $3 WHERE id = $1`,
		stored.Deliveries[0].ID, realNow.Add(7*24*time.Hour), realNow,
	); execErr != nil {
		testInstance.Fatalf("force parked: %v", execErr)
	}
	if _, execErr := pool.Exec(ctx,
		`UPDATE messages SET created_at = $2 WHERE id = $1::text::uuid`, stored.ID, old); execErr != nil {
		testInstance.Fatalf("backdate created_at: %v", execErr)
	}

	// Control: an identically aged message whose delivery is dead (using the
	// never-registered reason, pinning the constant to the SQL literal) is swept.
	control, _, controlInsertErr := store.InsertMessage(ctx, sampleEnvelope("parked-retention-control"), []message.DeliveryTarget{pager})
	if controlInsertErr != nil {
		testInstance.Fatalf("InsertMessage control: %v", controlInsertErr)
	}
	if _, execErr := pool.Exec(ctx,
		`UPDATE message_deliveries SET state = 'dead', dead_reason = $2 WHERE id = $1`,
		control.Deliveries[0].ID, message.DeadReasonDestinationNeverRegistered,
	); execErr != nil {
		testInstance.Fatalf("force dead: %v", execErr)
	}
	if _, execErr := pool.Exec(ctx,
		`UPDATE messages SET created_at = $2 WHERE id = $1::text::uuid`, control.ID, old); execErr != nil {
		testInstance.Fatalf("backdate control created_at: %v", execErr)
	}

	deleted, deleteErr := store.DeleteExpired(ctx, cutoff)
	if deleteErr != nil || deleted != 1 {
		testInstance.Fatalf("DeleteExpired = %d, err %v; want 1: only the dead-delivery message goes", deleted, deleteErr)
	}
	if _, getErr := store.GetMessage(ctx, control.ID); getErr == nil {
		testInstance.Fatalf("control message with a dead delivery survived the sweep")
	}
	if _, getErr := store.GetMessage(ctx, stored.ID); getErr != nil {
		testInstance.Fatalf("message with a parked delivery was deleted: %v", getErr)
	}

	listed, listErr := store.ListDeliveries(ctx, message.StateParked, 10)
	if listErr != nil {
		testInstance.Fatalf("ListDeliveries(parked): %v", listErr)
	}
	if len(listed) != 1 || listed[0].State != message.StateParked || listed[0].ParkedUntil == nil {
		testInstance.Fatalf("ListDeliveries(parked) = %d rows, want 1 parked row with parked_until", len(listed))
	}
}
