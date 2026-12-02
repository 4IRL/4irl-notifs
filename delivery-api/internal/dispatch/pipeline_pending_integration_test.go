//go:build integration

package dispatch_test

import (
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/message"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
)

// TestPipelineReleasesAParkedDeliveryOnFillAndDeliversItWithoutSpentAttempts parks a delivery to a pending
// destination, fills the URL through the registry service (the release runs in the fill's transaction) and
// lets the worker deliver it: no attempt was spent while parked and the budget clock restarts at the release.
func TestPipelineReleasesAParkedDeliveryOnFillAndDeliversItWithoutSpentAttempts(testInstance *testing.T) {
	live := startPipeline(testInstance, func(int) int { return http.StatusOK }, false)
	const releaseChannel = "release_chan"
	if _, createErr := live.registryService.CreateDestination(live.ctx, registry.DestinationInput{
		Name: "release_hook", Type: registry.TypeWebhook,
	}); createErr != nil {
		testInstance.Fatalf("create pending destination: %v", createErr)
	}
	if _, routeErr := live.registryService.CreateRoute(live.ctx, registry.RouteInput{
		AppPattern: "*", ChannelPattern: releaseChannel, Destinations: []string{"release_hook"},
	}); routeErr != nil {
		testInstance.Fatalf("create route: %v", routeErr)
	}
	stored, _, submitErr := live.messages.Submit(live.ctx, message.Envelope{
		AppID: pipelineAppID, Channel: releaseChannel, IdempotencyKey: "release-1",
		Payload: json.RawMessage(`{"order":7}`), Display: &message.Display{Title: "Hello"},
	})
	if submitErr != nil || len(stored.Deliveries) != 1 {
		testInstance.Fatalf("Submit = (%+v, %v), want one delivery", stored.Deliveries, submitErr)
	}
	parked := live.waitForDelivery(testInstance, stored.ID, "the delivery to park", stateIs(message.StateParked))
	if parked.BudgetAttempts != 0 || parked.AttemptCount != 0 {
		testInstance.Fatalf("parked delivery = %+v, want no attempt spent while parked", parked)
	}

	fillStarted := time.Now().Add(-2 * time.Second)
	if _, fillErr := live.registryService.UpdateDestination(live.ctx, "release_hook", registry.DestinationPatch{
		Secrets: map[string]string{"url": live.receiver.server.URL + "/hook", "signing_secret": pipelineSigningSecret},
	}); fillErr != nil {
		testInstance.Fatalf("fill: %v", fillErr)
	}
	fillFinished := time.Now().Add(2 * time.Second)

	delivered := live.waitForDelivery(testInstance, stored.ID, "the released delivery to be delivered",
		deliveredAfterAttempts(1))
	if delivered.BudgetStartedAt.Before(fillStarted) || delivered.BudgetStartedAt.After(fillFinished) {
		testInstance.Errorf("budget_started_at = %v, want the release time within [%v, %v]",
			delivered.BudgetStartedAt, fillStarted, fillFinished)
	}
	if delivered.ParkedUntil == nil || !delivered.ParkedUntil.Equal(*parked.ParkedUntil) {
		testInstance.Errorf("parked_until = %v, want %v kept through the release", delivered.ParkedUntil, parked.ParkedUntil)
	}
	if got := len(live.receiver.received()); got != 1 {
		testInstance.Errorf("receiver saw %d requests, want 1", got)
	}
}

// TestPipelineParksADeliveryToAPendingDestinationWithoutSpendingAttempts runs the real worker against a
// destination that has no URL yet: the delivery is created, parked with a 7-day expiry, spends no attempt
// and sends nothing, and ?wait= returns before its cap.
func TestPipelineParksADeliveryToAPendingDestinationWithoutSpendingAttempts(testInstance *testing.T) {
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

	parked := func(delivery message.Delivery) bool { return delivery.State == message.StateParked }
	delivery := live.waitForDelivery(testInstance, stored.ID, "the delivery to park", parked)
	if delivery.AttemptCount != 0 || delivery.BudgetAttempts != 0 {
		testInstance.Fatalf("delivery = %+v, want no attempt spent", delivery)
	}
	if delivery.ParkedUntil == nil || delivery.ParkedUntil.Before(submittedAt.Add(6*24*time.Hour)) {
		testInstance.Fatalf("parked_until = %v, want about 7 days after %v", delivery.ParkedUntil, submittedAt)
	}
	if got := len(live.attempts(testInstance, delivery.ID)); got != 0 {
		testInstance.Fatalf("attempt rows = %d, want 0", got)
	}
	if got := len(live.receiver.received()); got != 0 {
		testInstance.Fatalf("receiver saw %d requests, want 0", got)
	}
	// ?wait= stops blocking once the delivery is parked: the message reads back as pending.
	awaitStart := time.Now()
	awaited, awaitErr := live.messages.Await(live.ctx, live.appID, stored.ID, 10*time.Second)
	if awaitErr != nil {
		testInstance.Fatalf("Await: %v", awaitErr)
	}
	if status := message.DeriveStatus(awaited.Deliveries, awaited.State()); status != message.StatusPending {
		testInstance.Fatalf("message status = %q, want pending", status)
	}
	if elapsed := time.Since(awaitStart); elapsed > 5*time.Second {
		testInstance.Fatalf("Await took %v, want it to return before the 10s cap", elapsed)
	}
}
