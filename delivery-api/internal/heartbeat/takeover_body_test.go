package heartbeat

import (
	"encoding/json"
	"testing"
)

func takeoverEnvelopeCheck(state string) StoredCheck {
	check := probeCheck(StateDown, 0)
	check.State = state
	check.ID = 7
	check.AlertSeq = 4
	check.PendingAlert = stringPointer(AlertRecovered)
	check.DownReason = nil
	return check
}

func TestBuildAlertEnvelopeTakeoverRecoveryBody(t *testing.T) {
	check := takeoverEnvelopeCheck(StateNew)
	envelope, buildErr := buildAlertEnvelope(check, AlertRecovered, DestinationRef{ID: 3, Name: "ops"})
	if buildErr != nil {
		t.Fatalf("buildAlertEnvelope: %v", buildErr)
	}
	wantBody := "The outside watchdog now probes this check; down since " + *formatTime(check.DownSince) + "."
	if envelope.Display == nil || envelope.Display.Body != wantBody {
		t.Fatalf("body = %+v, want %q", envelope.Display, wantBody)
	}
	if envelope.Critical || envelope.Display.Priority != priorityRecovered {
		t.Fatalf("critical/priority = %v/%q", envelope.Critical, envelope.Display.Priority)
	}
	if envelope.IdempotencyKey != "hb:7:4:3" {
		t.Fatalf("key = %q", envelope.IdempotencyKey)
	}
	var payload map[string]any
	if unmarshalErr := json.Unmarshal(envelope.Payload, &payload); unmarshalErr != nil {
		t.Fatalf("payload: %v", unmarshalErr)
	}
	if payload["type"] != payloadTypeRecovered || payload["reason"] != nil {
		t.Fatalf("type/reason = %v/%v", payload["type"], payload["reason"])
	}
	if payload["down_since"] != *formatTime(check.DownSince) {
		t.Fatalf("down_since = %v", payload["down_since"])
	}
}

func TestBuildAlertEnvelopeTakeoverRecoveryUnknownDownSince(t *testing.T) {
	check := takeoverEnvelopeCheck(StateNew)
	check.DownSince = nil
	envelope, buildErr := buildAlertEnvelope(check, AlertRecovered, DestinationRef{ID: 3, Name: "ops"})
	if buildErr != nil {
		t.Fatalf("buildAlertEnvelope: %v", buildErr)
	}
	const wantBody = "The outside watchdog now probes this check; down since unknown."
	if envelope.Display.Body != wantBody {
		t.Fatalf("body = %q, want %q", envelope.Display.Body, wantBody)
	}
}

func TestBuildAlertEnvelopeUpProbeRecoveryKeepsOrdinaryBody(t *testing.T) {
	check := takeoverEnvelopeCheck(StateUp)
	check.LastPingAt = timePointer(baseTime)
	envelope, buildErr := buildAlertEnvelope(check, AlertRecovered, DestinationRef{ID: 3, Name: "ops"})
	if buildErr != nil {
		t.Fatalf("buildAlertEnvelope: %v", buildErr)
	}
	want := "Probe succeeded at " + *formatTime(check.LastPingAt) + "; down since " + *formatTime(check.DownSince) + "."
	if envelope.Display.Body != want {
		t.Fatalf("body = %q, want %q", envelope.Display.Body, want)
	}
}
