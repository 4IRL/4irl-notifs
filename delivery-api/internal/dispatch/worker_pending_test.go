package dispatch

import (
	"errors"
	"strings"
	"testing"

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
	if got := harnessInstance.sink.callCount(); got != 0 {
		testInstance.Errorf("sink calls = %d, want 0", got)
	}
	if got := harnessInstance.queue.recordCallCount(); got != 0 {
		testInstance.Errorf("RecordAttempt calls = %d, want 0", got)
	}
}

func TestWorkerDefersADeliveryToAPendingDestination(testInstance *testing.T) {
	harnessInstance := newHarness(testInstance, nil)
	harnessInstance.resolver.results = map[string]resolveResult{testDestination: {
		destinations: []registry.ResolvedDestination{{
			ID: 7, Name: testDestination, Type: registry.TypeWebhook,
			Config: map[string]string{}, Secrets: map[string]string{}, Pending: true,
		}},
	}}
	harnessInstance.queue.add(newClaim(500, testDestination))
	harnessInstance.start()
	defer harnessInstance.stop(testInstance)

	assertDeferredOnly(testInstance, harnessInstance, 500)
}

func TestWorkerLogsAFailedDeferAndSpendsNoAttempt(testInstance *testing.T) {
	harnessInstance := newHarness(testInstance, nil)
	harnessInstance.queue.deferError = errors.New("defer failed: database unavailable")
	harnessInstance.resolver.results = map[string]resolveResult{testDestination: {
		destinations: []registry.ResolvedDestination{{
			ID: 7, Name: testDestination, Type: registry.TypeWebhook,
			Config: map[string]string{}, Secrets: map[string]string{}, Pending: true,
		}},
	}}
	harnessInstance.queue.add(newClaim(502, testDestination))
	harnessInstance.start()
	defer harnessInstance.stop(testInstance)

	waitFor(testInstance, "the failed deferral", func() bool { return len(harnessInstance.queue.deferCalls()) >= 1 })
	waitFor(testInstance, "the claim to be consumed", func() bool { return harnessInstance.queue.claimCallCount() >= 2 })
	if !strings.Contains(harnessInstance.logs.String(), "defer delivery to a destination without a URL failed") {
		testInstance.Errorf("the defer failure was not logged: %s", harnessInstance.logs.String())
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
