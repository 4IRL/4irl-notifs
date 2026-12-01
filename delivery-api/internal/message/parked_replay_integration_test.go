//go:build integration

package message_test

import (
	"errors"
	"testing"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/message"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
)

// deadParkedRow parks one delivery to a new pending destination, then expires it (dead, never registered).
func (fixture parkFixture) deadParkedRow(testInstance *testing.T, name string, enabled bool) (int64, int64) {
	testInstance.Helper()
	deliveryID, destinationID := fixture.parkedRow(testInstance, name, parkedState{enabled: enabled})
	if _, execErr := fixture.pool.Exec(fixture.ctx,
		`UPDATE message_deliveries SET state = 'dead', dead_reason = $2 WHERE id = $1`,
		deliveryID, message.DeadReasonDestinationNeverRegistered); execErr != nil {
		testInstance.Fatalf("expire parked delivery: %v", execErr)
	}
	return deliveryID, destinationID
}

func TestReplayRefusesADeadDeliveryWhoseDestinationHasNoURL(testInstance *testing.T) {
	for _, enabled := range []bool{true, false} {
		name := "replay_pending_disabled"
		if enabled {
			name = "replay_pending_enabled"
		}
		testInstance.Run(name, func(subtest *testing.T) {
			fixture := newParkFixture(subtest)
			deliveryID, _ := fixture.deadParkedRow(subtest, name, enabled)
			before := fixture.row(subtest, deliveryID)

			if _, err := fixture.store.Replay(fixture.ctx, deliveryID, parkNow); !errors.Is(err, registry.ErrDestinationPending) {
				subtest.Fatalf("Replay = %v, want ErrDestinationPending", err)
			}
			if attempts := fixture.attempts(subtest, deliveryID); len(attempts) != 0 {
				subtest.Fatalf("attempts after the refused replay = %v, want none", attempts)
			}
			after := fixture.row(subtest, deliveryID)
			if after.state != message.StateDead || after.deadReason == nil || before.deadReason == nil ||
				*after.deadReason != *before.deadReason || after.attemptCount != before.attemptCount ||
				after.budgetAttempts != before.budgetAttempts || !after.nextAttempt.Equal(before.nextAttempt) ||
				before.parkedUntil == nil || after.parkedUntil == nil || !after.parkedUntil.Equal(*before.parkedUntil) {
				subtest.Fatalf("row after the refused replay = %+v, want unchanged %+v", after, before)
			}
		})
	}
}

func TestReplayAcceptsADeadDeliveryOnceTheDestinationIsFilled(testInstance *testing.T) {
	fixture := newParkFixture(testInstance)
	deliveryID, destinationID := fixture.deadParkedRow(testInstance, "replay_filled", true)
	if _, err := fixture.store.Replay(fixture.ctx, deliveryID, parkNow); !errors.Is(err, registry.ErrDestinationPending) {
		testInstance.Fatalf("Replay before the fill = %v, want ErrDestinationPending", err)
	}
	before := fixture.row(testInstance, deliveryID)

	fixture.fill(testInstance, destinationID, true)
	replayed, err := fixture.store.Replay(fixture.ctx, deliveryID, parkNow)
	if err != nil {
		testInstance.Fatalf("Replay after the fill: %v", err)
	}
	if replayed.State != message.StatePending {
		testInstance.Fatalf("replayed state = %q, want pending", replayed.State)
	}
	after := fixture.row(testInstance, deliveryID)
	if after.state != message.StatePending || after.deadReason != nil || after.budgetAttempts != 0 ||
		after.parkedUntil == nil || before.parkedUntil == nil || !after.parkedUntil.Equal(*before.parkedUntil) {
		testInstance.Fatalf("row after the replay = %+v, want pending with parked_until kept (%+v)", after, before)
	}
}
