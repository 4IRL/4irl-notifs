package dispatch

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/message"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
)

// assertDeferredOnly fails unless the worker deferred exactly deliveryID by the fixed backoff and
// neither sent nor recorded an attempt.
func assertDeferredOnly(testInstance *testing.T, harnessInstance *harness, deliveryID int64) {
	testInstance.Helper()
	waitFor(testInstance, "a deferral", func() bool { return len(harnessInstance.queue.deferCalls()) >= 1 })
	// The worker polls again after finishing the claim; wait for that so a stray record or send would show.
	waitFor(testInstance, "the claim to be consumed", func() bool { return harnessInstance.queue.claimCallCount() >= 2 })
	calls := harnessInstance.queue.deferCalls()
	if len(calls) != 1 || calls[0].deliveryID != deliveryID {
		testInstance.Fatalf("defer calls = %+v, want exactly one for delivery %d", calls, deliveryID)
	}
	earliest := testClockStart.Add(PendingDestinationBackoff)
	latest := earliest.Add(100 * testClockStep)
	if next := calls[0].nextAttemptAt; next.Before(earliest) || next.After(latest) {
		testInstance.Errorf("next_attempt_at = %v, want now + %v (between %v and %v)", next, PendingDestinationBackoff, earliest, latest)
	}
	if got := len(harnessInstance.queue.parkCalls()); got != 0 {
		testInstance.Errorf("park calls = %d, want 0 (a non-pending empty secret is deferred, never parked)", got)
	}
	if got := harnessInstance.sink.callCount(); got != 0 {
		testInstance.Errorf("sink calls = %d, want 0", got)
	}
	if got := harnessInstance.queue.recordCallCount(); got != 0 {
		testInstance.Errorf("RecordAttempt calls = %d, want 0", got)
	}
}

func pendingResolution() map[string]resolveResult {
	return map[string]resolveResult{testDestination: {
		destinations: []registry.ResolvedDestination{{
			ID: 7, Name: testDestination, Type: registry.TypeWebhook,
			Config: map[string]string{}, Secrets: map[string]string{}, Pending: true,
		}},
	}}
}

func TestWorkerParksADeliveryToAPendingDestination(testInstance *testing.T) {
	harnessInstance := newHarness(testInstance, nil)
	harnessInstance.queue.parkOutcome = message.ParkOutcomeParked
	harnessInstance.resolver.results = pendingResolution()
	harnessInstance.queue.add(newClaim(500, testDestination))
	harnessInstance.start()
	defer harnessInstance.stop(testInstance)

	waitFor(testInstance, "a park", func() bool { return len(harnessInstance.queue.parkCalls()) >= 1 })
	waitFor(testInstance, "the claim to be consumed", func() bool { return harnessInstance.queue.claimCallCount() >= 2 })
	calls := harnessInstance.queue.parkCalls()
	if len(calls) != 1 || calls[0].deliveryID != 500 {
		testInstance.Fatalf("park calls = %+v, want exactly one for delivery 500", calls)
	}
	request := calls[0].request
	if request.DestinationID != 7 || request.TTL != 7*24*time.Hour || request.MaxParkedPerApp != message.DefaultMaxHeldPerApp {
		testInstance.Errorf("park request = %+v, want destination 7, ttl 7d, cap %d", request, message.DefaultMaxHeldPerApp)
	}
	if got := len(harnessInstance.queue.deferCalls()); got != 0 {
		testInstance.Errorf("defer calls = %d, want 0", got)
	}
	if got := harnessInstance.sink.callCount(); got != 0 {
		testInstance.Errorf("sink calls = %d, want 0", got)
	}
	if got := harnessInstance.queue.recordCallCount(); got != 0 {
		testInstance.Errorf("RecordAttempt calls = %d, want 0", got)
	}
	if !strings.Contains(harnessInstance.logs.String(), "delivery parked") {
		testInstance.Errorf("the park was not logged: %s", harnessInstance.logs.String())
	}
}

func TestWorkerLogsEachParkOutcome(testInstance *testing.T) {
	tests := map[message.ParkOutcome]string{
		message.ParkOutcomeDeadAtCap:              "parked cap reached; delivery dead",
		message.ParkOutcomeDeadDestinationDeleted: "destination deleted while parking; delivery dead",
		message.ParkOutcomeLeftPending:            "destination filled while parking; delivery left pending",
	}
	for outcome, want := range tests {
		harnessInstance := newHarness(testInstance, nil)
		harnessInstance.queue.parkOutcome = outcome
		destination := registry.ResolvedDestination{ID: 7, Name: testDestination, Type: registry.TypeWebhook, Pending: true}
		harnessInstance.worker.park(context.Background(), newClaim(504, testDestination), destination)
		if !strings.Contains(harnessInstance.logs.String(), want) {
			testInstance.Errorf("outcome %v: log %q missing %q", outcome, harnessInstance.logs.String(), want)
		}
		woken := len(harnessInstance.worker.wake) == 1
		if woken != (outcome == message.ParkOutcomeLeftPending) {
			testInstance.Errorf("outcome %v: woken = %v", outcome, woken)
		}
	}
}

func TestWorkerTreatsASkippedParkAsANoOpAndNeverParksWithoutADestinationID(testInstance *testing.T) {
	harnessInstance := newHarness(testInstance, nil)
	harnessInstance.queue.parkOutcome = message.ParkOutcomeSkipped
	destination := registry.ResolvedDestination{ID: 7, Name: testDestination, Type: registry.TypeWebhook, Pending: true}
	harnessInstance.worker.park(context.Background(), newClaim(505, testDestination), destination)
	if got := len(harnessInstance.worker.wake); got != 0 {
		testInstance.Errorf("wake signals = %d after a skipped park, want 0", got)
	}
	if got := len(harnessInstance.queue.deferCalls()); got != 0 {
		testInstance.Errorf("defer calls = %d after a skipped park, want 0", got)
	}

	noID := newClaim(506, testDestination)
	noID.Delivery.DestinationID = nil
	harnessInstance.worker.park(context.Background(), noID, destination)
	if got := len(harnessInstance.queue.parkCalls()); got != 1 {
		testInstance.Errorf("park calls = %d, want 1 (the claim without a destination id must not park)", got)
	}
}

func TestWorkerFanOutParksOnlyThePendingDestination(testInstance *testing.T) {
	harnessInstance := newHarness(testInstance, nil)
	const activeDestination = "active_hook"
	harnessInstance.resolver.results = map[string]resolveResult{
		testDestination: pendingResolution()[testDestination],
		activeDestination: {destinations: []registry.ResolvedDestination{{
			ID: 8, Name: activeDestination, Type: registry.TypeWebhook,
			Config: map[string]string{}, Secrets: map[string]string{"url": secretURL, "signing_secret": secretSigning},
		}}},
	}
	harnessInstance.queue.parkOutcome = message.ParkOutcomeParked
	activeClaim := newClaim(601, activeDestination)
	activeID := int64(8)
	activeClaim.Delivery.DestinationID = &activeID
	harnessInstance.queue.add(newClaim(600, testDestination), activeClaim)
	harnessInstance.start()
	defer harnessInstance.stop(testInstance)

	results := harnessInstance.waitForRecords(testInstance, 1)
	if results[0].Record.DeliveryID != 601 || results[0].NextState != message.StateDelivered {
		testInstance.Fatalf("result = %+v, want delivery 601 delivered", results[0])
	}
	waitFor(testInstance, "the park", func() bool { return len(harnessInstance.queue.parkCalls()) >= 1 })
	calls := harnessInstance.queue.parkCalls()
	if len(calls) != 1 || calls[0].deliveryID != 600 {
		testInstance.Fatalf("park calls = %+v, want exactly one for delivery 600", calls)
	}
	if got := harnessInstance.sink.callCount(); got != 1 {
		testInstance.Errorf("sink calls = %d, want 1 (only the active destination)", got)
	}
}

func TestWorkerDeadLettersADisabledAndPendingDestinationBeforeParking(testInstance *testing.T) {
	harnessInstance := newHarness(testInstance, nil)
	// Resolve reports a disabled destination as ErrDestinationDisabled even when it is also pending.
	harnessInstance.resolver.results = map[string]resolveResult{testDestination: {err: registry.ErrDestinationDisabled}}
	harnessInstance.queue.add(newClaim(602, testDestination))
	harnessInstance.start()
	defer harnessInstance.stop(testInstance)

	result := harnessInstance.waitForRecords(testInstance, 1)[0]
	if result.NextState != message.StateDead || result.DeadReason == nil || *result.DeadReason != message.DeadReasonDestinationDisabled {
		testInstance.Fatalf("result = %+v, want dead / destination_disabled", result)
	}
	if got := len(harnessInstance.queue.parkCalls()); got != 0 {
		testInstance.Errorf("park calls = %d, want 0", got)
	}
}

func TestParkingAttemptTextsMatchTheWorkerConstants(testInstance *testing.T) {
	if message.AttemptTextDestinationDeleted != errorTextDestinationDeleted {
		testInstance.Errorf("store text %q != worker text %q", message.AttemptTextDestinationDeleted, errorTextDestinationDeleted)
	}
	if message.AttemptTextParkedCapReached != "parked cap reached" {
		testInstance.Errorf("cap text = %q", message.AttemptTextParkedCapReached)
	}
}

func TestWorkerLogsAFailedParkAndSpendsNoAttempt(testInstance *testing.T) {
	harnessInstance := newHarness(testInstance, nil)
	harnessInstance.queue.parkError = errors.New("park failed: database unavailable")
	harnessInstance.resolver.results = pendingResolution()
	harnessInstance.queue.add(newClaim(502, testDestination))
	harnessInstance.start()
	defer harnessInstance.stop(testInstance)

	waitFor(testInstance, "the failed park", func() bool { return len(harnessInstance.queue.parkCalls()) >= 1 })
	waitFor(testInstance, "the claim to be consumed", func() bool { return harnessInstance.queue.claimCallCount() >= 2 })
	if !strings.Contains(harnessInstance.logs.String(), "park delivery failed") {
		testInstance.Errorf("the park failure was not logged: %s", harnessInstance.logs.String())
	}
	if got := harnessInstance.queue.recordCallCount(); got != 0 {
		testInstance.Errorf("RecordAttempt calls = %d, want 0", got)
	}
	if got := harnessInstance.sink.callCount(); got != 0 {
		testInstance.Errorf("sink calls = %d, want 0", got)
	}
}

func TestWorkerDefersAnActiveURLDestinationWithEmptySecrets(testInstance *testing.T) {
	for _, destinationType := range []string{registry.TypeWebhook, registry.TypeDiscord} {
		testInstance.Run(destinationType, func(testInstance *testing.T) {
			harnessInstance := newHarness(testInstance, func(config *WorkerConfig) {
				config.Sinks[registry.TypeDiscord] = &fakeSink{}
			})
			harnessInstance.resolver.results = map[string]resolveResult{testDestination: {
				destinations: []registry.ResolvedDestination{{
					ID: 7, Name: testDestination, Type: destinationType,
					Config: map[string]string{}, Secrets: map[string]string{},
				}},
			}}
			harnessInstance.queue.add(newClaim(501, testDestination))
			harnessInstance.start()
			defer harnessInstance.stop(testInstance)

			assertDeferredOnly(testInstance, harnessInstance, 501)
		})
	}
}

func TestWorkerDoesNotDeferAPersonalWebhookWithAURL(testInstance *testing.T) {
	// Guards the exported URLSecretKey backstop against the keys personal destinations resolve with.
	harnessInstance, _ := newPersonalHarness(testInstance, nil)
	harnessInstance.queue.add(newPersonalClaim(502))
	harnessInstance.start()
	defer harnessInstance.stop(testInstance)

	result := harnessInstance.waitForRecords(testInstance, 1)[0]
	if result.NextState != message.StateDelivered {
		testInstance.Fatalf("result = %+v, want delivered", result)
	}
	if got := len(harnessInstance.queue.deferCalls()); got != 0 {
		testInstance.Errorf("defer calls = %d, want 0", got)
	}
	if got := harnessInstance.sink.callCount(); got != 1 {
		testInstance.Errorf("sink calls = %d, want 1", got)
	}
}

func TestWorkerDoesNotDeferADiscordDestinationWithAURL(testInstance *testing.T) {
	discordSink := &fakeSink{}
	harnessInstance := newHarness(testInstance, func(config *WorkerConfig) {
		config.Sinks[registry.TypeDiscord] = discordSink
	})
	harnessInstance.resolver.results = map[string]resolveResult{testDestination: {
		destinations: []registry.ResolvedDestination{{
			ID: 7, Name: testDestination, Type: registry.TypeDiscord,
			Config:  map[string]string{},
			Secrets: map[string]string{"webhook_url": secretURL},
		}},
	}}
	harnessInstance.queue.add(newClaim(503, testDestination))
	harnessInstance.start()
	defer harnessInstance.stop(testInstance)

	harnessInstance.waitForRecords(testInstance, 1)
	if got := len(harnessInstance.queue.deferCalls()); got != 0 {
		testInstance.Errorf("defer calls = %d, want 0", got)
	}
	if got := discordSink.callCount(); got != 1 {
		testInstance.Errorf("discord sink calls = %d, want 1", got)
	}
}

func TestURLSecretKey(testInstance *testing.T) {
	tests := map[string]string{
		registry.TypeWebhook: "url",
		registry.TypeDiscord: "webhook_url",
		registry.TypeNtfy:    "",
		"unknown":            "",
	}
	for destinationType, want := range tests {
		if got := registry.URLSecretKey(destinationType); got != want {
			testInstance.Errorf("URLSecretKey(%q) = %q, want %q", destinationType, got, want)
		}
	}
}
