package httpapi

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/heartbeat"
)

// readyzReminders serves GET /readyz and returns the status code and raw
// top-level keys. remindersAgo < -1 leaves RemindersLoop nil, -1 is a tracker
// that never ticked, otherwise it is the age of the last tick.
func readyzReminders(testInstance *testing.T, remindersAgo time.Duration, mismatch bool) (int, map[string]json.RawMessage) {
	testInstance.Helper()
	now := time.Date(2026, time.December, 24, 9, 0, 0, 0, time.UTC)
	expected := 1
	if mismatch {
		expected = 2
	}
	config := ServerConfig{
		Readiness: &fakeReadinessChecker{readiness: Readiness{SchemaVersion: 1, ExpectedSchemaVersion: expected}},
	}
	if remindersAgo >= -1 {
		freshness := heartbeat.NewFreshness(func() time.Time { return now }, 180*time.Second)
		if remindersAgo >= 0 {
			freshness.Record(now.Add(-remindersAgo))
		}
		config.RemindersLoop = freshness
	}
	recorder := httptest.NewRecorder()
	NewServer(config).Handler().ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/readyz", nil))
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(recorder.Body.Bytes(), &raw); err != nil {
		testInstance.Fatalf("decode body %q: %v", recorder.Body.String(), err)
	}
	return recorder.Code, raw
}

func TestReadyzRemindersAbsentWhenLoopNil(testInstance *testing.T) {
	code, raw := readyzReminders(testInstance, -2*time.Second, false)
	if code != http.StatusOK {
		testInstance.Errorf("code = %d, want 200", code)
	}
	if _, present := raw["reminders"]; present {
		testInstance.Errorf("reminders key present with nil RemindersLoop: %s", raw["reminders"])
	}
}

func TestReadyzRemindersNeverTicked(testInstance *testing.T) {
	code, raw := readyzReminders(testInstance, -1, false)
	if code != http.StatusOK {
		testInstance.Errorf("code = %d, want 200", code)
	}
	if got := string(raw["reminders"]); got != `{"last_tick_at":null,"stale":true}` {
		testInstance.Errorf("reminders = %s", got)
	}
}

func TestReadyzRemindersFreshAndStale(testInstance *testing.T) {
	testCases := []struct {
		name      string
		ago       time.Duration
		mismatch  bool
		wantStale bool
		wantCode  int
		wantState string
	}{
		{"fresh", 10 * time.Second, false, false, http.StatusOK, "ok"},
		{"fresh at 180 s", 180 * time.Second, false, false, http.StatusOK, "ok"},
		{"stale keeps 200", 181 * time.Second, false, true, http.StatusOK, "ok"},
		{"stale keeps 503 schema mismatch", 181 * time.Second, true, true, http.StatusServiceUnavailable, "schema_mismatch"},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(testInstance *testing.T) {
			code, raw := readyzReminders(testInstance, testCase.ago, testCase.mismatch)
			if code != testCase.wantCode {
				testInstance.Errorf("code = %d, want %d", code, testCase.wantCode)
			}
			var status string
			if err := json.Unmarshal(raw["status"], &status); err != nil || status != testCase.wantState {
				testInstance.Errorf("status = %q (%v), want %q", status, err, testCase.wantState)
			}
			var reminders struct {
				LastTickAt *string `json:"last_tick_at"`
				Stale      bool    `json:"stale"`
			}
			if err := json.Unmarshal(raw["reminders"], &reminders); err != nil {
				testInstance.Fatalf("decode reminders %s: %v", raw["reminders"], err)
			}
			if reminders.Stale != testCase.wantStale {
				testInstance.Errorf("stale = %v, want %v", reminders.Stale, testCase.wantStale)
			}
			if reminders.LastTickAt == nil {
				testInstance.Errorf("last_tick_at is null, want a time")
			}
		})
	}
}
