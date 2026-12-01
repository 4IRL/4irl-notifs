//go:build integration

package dispatch_test

import (
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/dispatch"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/message"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
)

// TestPipelineDefersADeliveryToAPendingDestinationWithoutSpendingAttempts runs the real worker against a
// destination that has no URL yet: the delivery is created, stays pending, spends no attempt, is pushed out
// by the fixed backoff and has its budget clock restarted on every defer.
func TestPipelineDefersADeliveryToAPendingDestinationWithoutSpendingAttempts(testInstance *testing.T) {
	live := startPipeline(testInstance, func(int) int { return http.StatusOK }, false)
	const pendingChannel = "pending_chan"
	if _, createErr := live.registryService.CreateDestination(live.ctx, registry.DestinationInput{
		Name: "pending_hook", Type: registry.TypeWebhook,
	}); createErr != nil {
		testInstance.Fatalf("create pending destination: %v", createErr)
	}
	if _, routeErr := live.registryService.CreateRoute(live.ctx, registry.RouteInput{
		AppPattern: "*", ChannelPattern: pendingChannel, Destinations: []string{"pending_hook"},
	}); routeErr != nil {
		testInstance.Fatalf("create route: %v", routeErr)
	}

	submittedAt := time.Now()
	stored, _, submitErr := live.messages.Submit(live.ctx, message.Envelope{
		AppID: pipelineAppID, Channel: pendingChannel, IdempotencyKey: "pending-1",
		Payload: json.RawMessage(`{"order":42}`), Display: &message.Display{Title: "Hello"},
	})
	if submitErr != nil || len(stored.Deliveries) != 1 {
		testInstance.Fatalf("Submit = (%+v, %v), want one delivery to the pending destination", stored.Deliveries, submitErr)
	}

	deferred := func(delivery message.Delivery) bool {
		return delivery.State == message.StatePending &&
			delivery.NextAttemptAt.After(submittedAt.Add(dispatch.PendingDestinationBackoff-time.Minute))
	}
	delivery := live.waitForDelivery(testInstance, stored.ID, "the first deferral", deferred)
	if delivery.AttemptCount != 0 || delivery.BudgetAttempts != 0 {
		testInstance.Fatalf("delivery = %+v, want no attempt spent", delivery)
	}
	if got := len(live.attempts(testInstance, delivery.ID)); got != 0 {
		testInstance.Fatalf("attempt rows = %d, want 0", got)
	}

	// Age the budget clock to 25h, make the delivery due on the worker's clock, and expect the next defer to
	// restart the clock.
	if _, execErr := live.pool.Exec(live.ctx,
		`UPDATE message_deliveries SET budget_started_at = now() - interval '25 hours' WHERE id = $1`,
		delivery.ID); execErr != nil {
		testInstance.Fatalf("age budget clock: %v", execErr)
	}
	live.clock.Advance(dispatch.PendingDestinationBackoff + time.Minute)
	reset := func(current message.Delivery) bool {
		return time.Since(current.BudgetStartedAt) < time.Hour
	}
	delivery = live.waitForDelivery(testInstance, stored.ID, "the budget clock to restart on the next defer", reset)
	if delivery.State != message.StatePending || delivery.AttemptCount != 0 || delivery.BudgetAttempts != 0 {
		testInstance.Fatalf("delivery = %+v, want still pending with no attempt spent", delivery)
	}
	if got := len(live.receiver.received()); got != 0 {
		testInstance.Fatalf("receiver saw %d requests, want 0", got)
	}
}
