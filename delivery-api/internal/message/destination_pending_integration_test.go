//go:build integration

package message_test

import (
	"testing"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/message"
)

func TestListDeliveriesReportsDestinationPendingOnlyForURLlessDestinations(testInstance *testing.T) {
	fixture := newParkFixture(testInstance)

	pendingTarget, _ := fixture.pendingTarget(testInstance, "dp_pending", true)
	disabledTarget, disabledID := fixture.pendingTarget(testInstance, "dp_disabled_pending", true)
	fixture.disable(testInstance, disabledID)
	filledTarget, filledID := fixture.pendingTarget(testInstance, "dp_filled", true)
	fixture.fill(testInstance, filledID, true)
	nullTarget := message.DeliveryTarget{DestinationName: "dp_null_destination", DestinationType: "webhook"}
	personalTarget := message.DeliveryTarget{DestinationName: "@personal_999", DestinationType: "webhook"}

	want := map[int64]bool{
		fixture.delivery(testInstance, "dp-pending", pendingTarget):   true,
		fixture.delivery(testInstance, "dp-disabled", disabledTarget): true,
		fixture.delivery(testInstance, "dp-filled", filledTarget):     false,
		fixture.delivery(testInstance, "dp-null", nullTarget):         false,
		fixture.delivery(testInstance, "dp-personal", personalTarget): false,
	}

	listed, listErr := fixture.store.ListDeliveries(fixture.ctx, message.StatePending, 500)
	if listErr != nil {
		testInstance.Fatalf("ListDeliveries: %v", listErr)
	}
	seen := 0
	for _, delivery := range listed {
		expected, tracked := want[delivery.ID]
		if !tracked {
			continue
		}
		seen++
		if delivery.DestinationPending != expected {
			testInstance.Errorf("delivery %d (%s) DestinationPending = %v, want %v",
				delivery.ID, delivery.DestinationName, delivery.DestinationPending, expected)
		}
	}
	if seen != len(want) {
		testInstance.Fatalf("listed %d of %d seeded deliveries", seen, len(want))
	}
}

// Replay refuses a destination without a URL (ErrDestinationPending), so a Replay response can
// never carry destination_pending=true; the true cases are covered through ListDeliveries above.
func TestReplayResponseReportsDestinationPendingFalseOnceFilled(testInstance *testing.T) {
	fixture := newParkFixture(testInstance)
	deliveryID, destinationID := fixture.deadParkedRow(testInstance, "dp_replay_filled", true)
	fixture.fill(testInstance, destinationID, true)

	replayed, replayErr := fixture.store.Replay(fixture.ctx, deliveryID, parkNow)
	if replayErr != nil {
		testInstance.Fatalf("Replay: %v", replayErr)
	}
	if replayed.DestinationPending {
		testInstance.Errorf("replayed DestinationPending = true, want false for a filled destination")
	}
}
