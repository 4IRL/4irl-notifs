//go:build integration

package message_test

import (
	"errors"
	"testing"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/message"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
)

func TestZeroValueDeleteModeRefusesAParkedDestinationAndLeavesTheRow(testInstance *testing.T) {
	fixture := newParkFixture(testInstance)
	deliveryID, destinationID := fixture.parkedRow(testInstance, "refuse", parkedState{enabled: true})

	var zeroMode registry.ParkedDeleteMode
	deleted, err := fixture.registryStore.DeleteDestinationLocked(fixture.ctx, "refuse", nil, zeroMode)
	if !errors.Is(err, registry.ErrDestinationInUse) || deleted {
		testInstance.Fatalf("zero-mode delete = (%v, %v), want (false, ErrDestinationInUse)", deleted, err)
	}
	row := fixture.row(testInstance, deliveryID)
	if row.state != message.StateParked || row.deadReason != nil || row.attemptCount != 0 {
		testInstance.Fatalf("row = %+v, want unchanged parked", row)
	}
	if _, getErr := fixture.registryStore.GetDestination(fixture.ctx, "refuse"); getErr != nil {
		testInstance.Fatalf("destination %d must remain: %v", destinationID, getErr)
	}
}

// The app delete path passes ParkedRefuse (after its ownership guard): a parked row blocks it with the
// reference-agnostic in-use error, which writeServiceError maps to 409 "destination is in use".
func TestParkedRefuseAfterAGuardStillRefusesAParkedDestination(testInstance *testing.T) {
	fixture := newParkFixture(testInstance)
	deliveryID, _ := fixture.parkedRow(testInstance, "app_owned", parkedState{enabled: true})

	guardRan := false
	deleted, err := fixture.registryStore.DeleteDestinationLocked(fixture.ctx, "app_owned",
		func(registry.StoredDestination) error { guardRan = true; return nil }, registry.ParkedRefuse)
	if !guardRan || !errors.Is(err, registry.ErrDestinationInUse) || deleted || err.Error() != "destination is in use" {
		testInstance.Fatalf("delete = (%v, %v), guard ran %v, want (false, destination is in use)", deleted, err, guardRan)
	}
	if row := fixture.row(testInstance, deliveryID); row.state != message.StateParked {
		testInstance.Fatalf("row = %+v, want still parked", row)
	}
}

func TestParkedRefuseDeletesADestinationWithNoParkedRows(testInstance *testing.T) {
	fixture := newParkFixture(testInstance)
	fixture.pendingTarget(testInstance, "empty", true)

	deleted, err := fixture.registryStore.DeleteDestinationLocked(fixture.ctx, "empty", nil, registry.ParkedRefuse)
	if err != nil || !deleted {
		testInstance.Fatalf("delete = (%v, %v), want (true, nil)", deleted, err)
	}
}

func TestParkedDeadLetterDeleteFailsTheParkedRowsWithOneAttemptEach(testInstance *testing.T) {
	fixture := newParkFixture(testInstance)
	fresh, destinationID := fixture.parkedRow(testInstance, "doomed", parkedState{enabled: true})
	// A second parked row on the same destination that already spent two attempts: it must end at 3 with
	// an attempt row numbered 3.
	target := message.DeliveryTarget{
		DestinationID: &destinationID, DestinationName: "doomed", DestinationType: registry.TypeWebhook,
	}
	retried := fixture.delivery(testInstance, "doomed_retried", target)
	if outcome, err := fixture.store.ParkDelivery(fixture.ctx, retried, fixture.request(destinationID, parkNow, 10)); err != nil ||
		outcome != message.ParkOutcomeParked {
		testInstance.Fatalf("park retried = %v, %v", outcome, err)
	}
	if _, execErr := fixture.pool.Exec(fixture.ctx,
		`UPDATE message_deliveries SET attempt_count = 2 WHERE id = $1`, retried); execErr != nil {
		testInstance.Fatalf("seed attempt_count: %v", execErr)
	}

	deleted, err := fixture.registryStore.DeleteDestinationLocked(fixture.ctx, "doomed", nil, registry.ParkedDeadLetter)
	if err != nil || !deleted {
		testInstance.Fatalf("operator delete = (%v, %v), want (true, nil)", deleted, err)
	}
	for deliveryID, wantCount := range map[int64]int{fresh: 1, retried: 3} {
		row := fixture.row(testInstance, deliveryID)
		if row.state != message.StateDead || row.deadReason == nil || *row.deadReason != message.DeadReasonDestinationDeleted {
			testInstance.Errorf("delivery %d = %+v, want dead / destination_deleted", deliveryID, row)
		}
		if row.attemptCount != wantCount {
			testInstance.Errorf("delivery %d attempt_count = %d, want %d", deliveryID, row.attemptCount, wantCount)
		}
		attempts := fixture.attempts(testInstance, deliveryID)
		want := "terminal:" + string(rune('0'+wantCount)) + ":" + message.AttemptTextDestinationDeleted
		if len(attempts) != 1 || attempts[0] != want {
			testInstance.Errorf("delivery %d attempts = %v, want exactly [%s]", deliveryID, attempts, want)
		}
		var destinationIsNull bool
		if scanErr := fixture.pool.QueryRow(fixture.ctx,
			`SELECT destination_id IS NULL FROM message_deliveries WHERE id = $1`, deliveryID).Scan(&destinationIsNull); scanErr != nil {
			testInstance.Fatalf("load destination_id: %v", scanErr)
		}
		if !destinationIsNull {
			testInstance.Errorf("delivery %d still points at a destination after the delete", deliveryID)
		}
	}
}
