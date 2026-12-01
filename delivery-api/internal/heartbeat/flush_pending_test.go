package heartbeat

import (
	"context"
	"testing"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
)

// A pending destination looks like any other to heartbeat (it only knows id, name,
// type and enabled), so these tests exercise the id-based key and the flag.

func TestBuildAlertEnvelopeKeyIsTheDestinationIDAndSurvivesARename(t *testing.T) {
	check := downMissedCheck()
	original := DestinationRef{ID: 42, Name: "ops_hook", Type: registry.TypeWebhook, Enabled: true}
	renamed := DestinationRef{ID: 42, Name: "ops_hook_renamed", Type: registry.TypeWebhook, Enabled: true}

	first, firstErr := buildAlertEnvelope(check, AlertDown, original)
	second, secondErr := buildAlertEnvelope(check, AlertDown, renamed)
	if firstErr != nil || secondErr != nil {
		t.Fatalf("buildAlertEnvelope errors = %v, %v", firstErr, secondErr)
	}
	const wantKey = "hb:7:3:42"
	if first.IdempotencyKey != wantKey || second.IdempotencyKey != wantKey {
		t.Errorf("keys = %q and %q, want both %q (a rename must not change it)",
			first.IdempotencyKey, second.IdempotencyKey, wantKey)
	}
	if first.ToDestination != "ops_hook" || second.ToDestination != "ops_hook_renamed" {
		t.Errorf("ToDestination = %q and %q, want the current names", first.ToDestination, second.ToDestination)
	}
}

func TestBuildAlertEnvelopeTwoDestinationsGetDistinctKeys(t *testing.T) {
	check := downMissedCheck()
	first, _ := buildAlertEnvelope(check, AlertDown, DestinationRef{ID: 1, Name: "a"})
	second, _ := buildAlertEnvelope(check, AlertDown, DestinationRef{ID: 2, Name: "b"})
	if first.IdempotencyKey == second.IdempotencyKey {
		t.Errorf("both destinations got key %q, want distinct keys", first.IdempotencyKey)
	}
}

func TestFlushEnabledPendingDestinationSubmitsOnceWithTheFlagAndTheIDKey(t *testing.T) {
	ref := DestinationRef{ID: 9, Name: "app_hook", Type: registry.TypeNtfy, Enabled: true}
	store := &fakeStore{pending: []StoredCheck{flushCheck(ref)}}
	messages := &fakeMessages{}
	service, _ := newTestService(t, store, messages)

	if err := service.Tick(context.Background()); err != nil {
		t.Fatalf("Tick: %v", err)
	}
	envelopes := messages.submitted()
	if len(envelopes) != 1 {
		t.Fatalf("submits = %d, want 1", len(envelopes))
	}
	if !envelopes[0].AllowPendingDestination {
		t.Error("AllowPendingDestination = false, want true so a pending destination parks the alert")
	}
	if envelopes[0].ToDestination != "app_hook" {
		t.Errorf("ToDestination = %q, want app_hook", envelopes[0].ToDestination)
	}
	if envelopes[0].IdempotencyKey != "hb:7:3:9" {
		t.Errorf("key = %q, want hb:7:3:9", envelopes[0].IdempotencyKey)
	}
	if len(store.clearedCalls()) != 1 {
		t.Errorf("clears = %d, want 1: the parked alert is accepted", len(store.clearedCalls()))
	}
}

func TestFlushDisabledPendingDestinationNeverSubmitsAndTheAlertStaysPending(t *testing.T) {
	ref := DestinationRef{ID: 9, Name: "app_hook", Type: registry.TypeNtfy, Enabled: false}
	store := &fakeStore{pending: []StoredCheck{flushCheck(ref)}}
	messages := &fakeMessages{}
	service, _ := newTestService(t, store, messages)

	if err := service.Tick(context.Background()); err != nil {
		t.Fatalf("Tick: %v", err)
	}
	if got := len(messages.submitted()); got != 0 {
		t.Errorf("submits = %d, want 0 for a disabled destination", got)
	}
	if got := len(store.clearedCalls()); got != 0 {
		t.Errorf("clears = %d, want 0: the alert stays pending", got)
	}
}
