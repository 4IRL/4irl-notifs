package message

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
)

var pendingWebhookDestination = registry.ResolvedDestination{
	ID: 9, Name: "waiting_webhook", Type: registry.TypeWebhook,
	Secrets: map[string]string{}, Pending: true,
}

func TestSubmitNamedSendToAPendingDestinationIsRefusedAndStoresNothing(testInstance *testing.T) {
	fixture := newServiceFixture()
	fixture.resolver.result = []registry.ResolvedDestination{pendingWebhookDestination}
	envelope := validEnvelope()
	envelope.ToDestination = "waiting_webhook"

	_, _, err := fixture.service.Submit(context.Background(), envelope)
	if !errors.Is(err, registry.ErrDestinationPending) {
		testInstance.Fatalf("Submit error = %v, want ErrDestinationPending", err)
	}
	if len(fixture.store.insertCalls) != 0 {
		testInstance.Fatalf("insert calls = %d, want 0 (no delivery row for a refused send)", len(fixture.store.insertCalls))
	}
	if fixture.wakes.calls() != 0 {
		testInstance.Fatalf("Wake calls = %d, want 0", fixture.wakes.calls())
	}
}

func TestResolveRouteDestinationsNamedSendToAPendingDestinationNeedsTheFlag(testInstance *testing.T) {
	fixture := newServiceFixture()
	fixture.resolver.result = []registry.ResolvedDestination{pendingWebhookDestination}
	envelope := validEnvelope()
	envelope.ToDestination = "waiting_webhook"

	if _, err := fixture.service.resolveRouteDestinations(context.Background(), envelope); !errors.Is(err, registry.ErrDestinationPending) {
		testInstance.Fatalf("flag false: err = %v, want ErrDestinationPending", err)
	}
	envelope.AllowPendingDestination = true
	resolved, err := fixture.service.resolveRouteDestinations(context.Background(), envelope)
	if err != nil {
		testInstance.Fatalf("flag true: err = %v, want nil", err)
	}
	targets, targetsErr := fixture.service.routeTargets(envelope, resolved)
	if targetsErr != nil || len(targets) != 1 || targets[0].DestinationName != "waiting_webhook" {
		testInstance.Fatalf("flag true: targets = %+v, err = %v, want the pending destination as a target", targets, targetsErr)
	}
}

func TestSubmitFanOutKeepsAPendingDestinationAsATarget(testInstance *testing.T) {
	fixture := newServiceFixture()
	fixture.resolver.result = []registry.ResolvedDestination{webhookDestination, pendingWebhookDestination}

	if _, _, err := fixture.service.Submit(context.Background(), validEnvelope()); err != nil {
		testInstance.Fatalf("Submit error = %v, want nil (fan-out keeps pending targets)", err)
	}
	if len(fixture.store.insertCalls) != 1 || len(fixture.store.insertCalls[0].targets) != 2 {
		testInstance.Fatalf("insert calls = %+v, want one insert with two targets", fixture.store.insertCalls)
	}
	names := []string{
		fixture.store.insertCalls[0].targets[0].DestinationName,
		fixture.store.insertCalls[0].targets[1].DestinationName,
	}
	if names[0] != "ops_webhook" || names[1] != "waiting_webhook" {
		testInstance.Fatalf("target names = %v", names)
	}
}

// TestAwaitFanOutWithAPendingDestinationBlocksToTheCap pins Await on a still-pending delivery with no attempt
// row (a deferred empty-secret delivery): it cannot return early and waits out its timeout. A parked delivery is
// not pending, so Await returns at once for it (see the dispatch pipeline test).
func TestAwaitFanOutWithAPendingDestinationBlocksToTheCap(testInstance *testing.T) {
	fixture := newServiceFixture()
	settled := messageFor(
		Delivery{State: StateDelivered, AttemptCount: 1},
		Delivery{State: StatePending, AttemptCount: 0, DestinationName: "waiting_webhook"},
	)
	fixture.store.getResults = []StoredMessage{settled}

	started := time.Now()
	stored, err := fixture.service.Await(context.Background(), "urls4irl", "id", 50*time.Millisecond)
	if err != nil {
		testInstance.Fatalf("Await error = %v", err)
	}
	if elapsed := time.Since(started); elapsed < 50*time.Millisecond {
		testInstance.Fatalf("Await returned after %v, want it to run to the 50ms cap", elapsed)
	}
	if stored.Deliveries[1].State != StatePending {
		testInstance.Fatalf("pending delivery = %+v, want still pending", stored.Deliveries[1])
	}
}
