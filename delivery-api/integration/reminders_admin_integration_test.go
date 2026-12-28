//go:build integration

package integration

// Live tests of the reminders admin routes (/v1/admin/reminders/apps/{app_id}) against the compose stack. The routes
// answer whatever the loop flag is, so TestRemindersAdminRoutes runs in the always-on set. The pause test needs the
// loop on (make delivery-integration-test-reminders): it pauses the app BEFORE seeding a due digest, so the first tick
// that sees the digest already finds the pause, and then reads the ledger through psql.

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"
)

const remindersAdminPath = "/reminders/apps/"

type remindersAdminSettings struct {
	Paused       bool   `json:"paused"`
	CapOverride  *int   `json:"cap_override"`
	EffectiveCap int    `json:"effective_cap"`
	CapSource    string `json:"cap_source"`
}

func decodeRemindersAdmin(testInstance *testing.T, what string, body []byte, into any) {
	testInstance.Helper()
	if decodeErr := json.Unmarshal(body, into); decodeErr != nil {
		testInstance.Fatalf("%s: decoding %q: %v", what, body, decodeErr)
	}
}

func remindersAdminGet(testInstance *testing.T, appID, suffix string, wantStatus int) []byte {
	testInstance.Helper()
	status, body := adminRequest(testInstance, http.MethodGet, remindersAdminPath+appID+suffix, nil)
	requireStatus(testInstance, "GET reminders admin "+appID+suffix, status, wantStatus, body)
	return body
}

func remindersAdminPatch(testInstance *testing.T, appID string, payload any, wantStatus int) []byte {
	testInstance.Helper()
	status, body := adminRequest(testInstance, http.MethodPatch, remindersAdminPath+appID+"/settings", payload)
	requireStatus(testInstance, fmt.Sprintf("PATCH reminders admin settings %s %v", appID, payload), status, wantStatus, body)
	return body
}

func requireRemindersSettings(testInstance *testing.T, what string, body []byte, want remindersAdminSettings) {
	testInstance.Helper()
	var envelope struct {
		Settings remindersAdminSettings `json:"settings"`
	}
	decodeRemindersAdmin(testInstance, what, body, &envelope)
	got := envelope.Settings
	if got.Paused != want.Paused || got.EffectiveCap != want.EffectiveCap || got.CapSource != want.CapSource ||
		(got.CapOverride == nil) != (want.CapOverride == nil) ||
		(got.CapOverride != nil && *got.CapOverride != *want.CapOverride) {
		testInstance.Fatalf("%s: settings = %+v (override %v), want %+v (override %v)", what, got, got.CapOverride, want, want.CapOverride)
	}
}

// requireRemindersList decodes a list route body and returns its rows (never null) and next_cursor.
func requireRemindersList(testInstance *testing.T, what, key string, body []byte) ([]json.RawMessage, *string) {
	testInstance.Helper()
	var fields map[string]json.RawMessage
	decodeRemindersAdmin(testInstance, what, body, &fields)
	rawRows, ok := fields[key]
	if !ok || strings.TrimSpace(string(rawRows)) == "null" {
		testInstance.Fatalf("%s: %q is missing or null in %s", what, key, body)
	}
	var rows []json.RawMessage
	decodeRemindersAdmin(testInstance, what, rawRows, &rows)
	var next *string
	decodeRemindersAdmin(testInstance, what, fields["next_cursor"], &next)
	return rows, next
}

func TestRemindersAdminRoutes(testInstance *testing.T) {
	waitForReady(testInstance)
	appID := newLoopAppID(testInstance, "ad")
	seedDueDigest(testInstance, appID)

	var summary struct {
		AppID         string                 `json:"app_id"`
		CatalogExists bool                   `json:"catalog_exists"`
		Settings      remindersAdminSettings `json:"settings"`
		Loop          struct {
			Enabled bool `json:"enabled"`
		} `json:"loop"`
		Counts struct {
			Groups      int `json:"groups"`
			Items       int `json:"items"`
			Preferences int `json:"preferences"`
		} `json:"counts"`
	}
	decodeRemindersAdmin(testInstance, "summary", remindersAdminGet(testInstance, appID, "", http.StatusOK), &summary)
	if summary.AppID != appID || !summary.CatalogExists || summary.Counts.Groups != 1 || summary.Counts.Items != 1 ||
		summary.Counts.Preferences != 1 {
		testInstance.Fatalf("summary = %+v, want the minted app with one group, item and preference", summary)
	}
	if summary.Settings.Paused || summary.Settings.CapOverride != nil || summary.Settings.CapSource != "catalog" {
		testInstance.Fatalf("summary settings = %+v, want unpaused, no override, catalog source", summary.Settings)
	}
	if flag := os.Getenv(remindersFlagEnv); flag != "" && summary.Loop.Enabled != (flag == "1") {
		testInstance.Fatalf("summary loop.enabled = %v with %s=%q", summary.Loop.Enabled, remindersFlagEnv, flag)
	}

	for _, list := range []struct {
		suffix, key string
		wantRows    int
	}{{"/groups", "groups", 1}, {"/items", "items", 1}, {"/preferences", "preferences", 1}, {"/fires", "fires", -1}} {
		rows, next := requireRemindersList(testInstance, "list "+list.suffix, list.key,
			remindersAdminGet(testInstance, appID, list.suffix+"?limit=10", http.StatusOK))
		if list.wantRows >= 0 && len(rows) != list.wantRows {
			testInstance.Fatalf("list %s rows = %d, want %d", list.suffix, len(rows), list.wantRows)
		}
		if next != nil {
			testInstance.Fatalf("list %s next_cursor = %q on a single short page, want null", list.suffix, *next)
		}
	}

	// A PATCH round trip: set, repeat (idempotent), clear.
	override := 3
	body := remindersAdminPatch(testInstance, appID, map[string]any{"cap_override": override}, http.StatusOK)
	requireRemindersSettings(testInstance, "set override", body, remindersAdminSettings{CapOverride: &override, EffectiveCap: 3, CapSource: "override"})
	body = remindersAdminPatch(testInstance, appID, map[string]any{"cap_override": override}, http.StatusOK)
	requireRemindersSettings(testInstance, "repeat override", body, remindersAdminSettings{CapOverride: &override, EffectiveCap: 3, CapSource: "override"})
	body = remindersAdminPatch(testInstance, appID, map[string]any{"paused": true, "cap_override": nil}, http.StatusOK)
	requireRemindersSettings(testInstance, "pause and clear", body, remindersAdminSettings{Paused: true, EffectiveCap: 100, CapSource: "catalog"})
	body = remindersAdminPatch(testInstance, appID, map[string]any{"paused": false}, http.StatusOK)
	requireRemindersSettings(testInstance, "resume", body, remindersAdminSettings{EffectiveCap: 100, CapSource: "catalog"})
	remindersAdminPatch(testInstance, appID, map[string]any{}, http.StatusBadRequest)
	remindersAdminPatch(testInstance, appID, map[string]any{"cap_override": 100000}, http.StatusUnprocessableEntity)

	remindersAdminGet(testInstance, appID, "/groups?cursor=not-a-cursor", http.StatusBadRequest)
	remindersAdminGet(testInstance, appID, "/fires?limit=0", http.StatusBadRequest)

	unknown := newLoopAppID(testInstance, "nx")
	remindersAdminGet(testInstance, unknown, "", http.StatusNotFound)
}

// TestRemindersAdminPauseWhenEnabled needs a stack with the loop on and a short tick (make
// delivery-integration-test-reminders). Serial: it waits on the real clock.
func TestRemindersAdminPauseWhenEnabled(testInstance *testing.T) {
	if os.Getenv(remindersFlagEnv) != "1" {
		testInstance.Skipf("%s is not 1: needs a stack with DELIVERY_REMINDERS_ENABLED=1 "+
			"(run make delivery-integration-test-reminders)", remindersFlagEnv)
	}
	waitForReady(testInstance)
	appID := newLoopAppID(testInstance, "pz")
	seedDigestCatalog(testInstance, appID)
	// Pause before the digest exists, so no tick can send it first (a `sent` row here means the PATCH ran late).
	body := remindersAdminPatch(testInstance, appID, map[string]any{"paused": true}, http.StatusOK)
	requireRemindersSettings(testInstance, "pause", body, remindersAdminSettings{Paused: true, EffectiveCap: 100, CapSource: "catalog"})
	pushDueDigest(testInstance, appID)

	paused := func() bool {
		return psql(testInstance, fmt.Sprintf(
			"SELECT count(*) FROM reminder_fires WHERE app_id = '%s' AND status = 'skipped' AND reason = 'paused'", appID)) != "0"
	}
	deadline := time.Now().Add(remindersOnBudget)
	for time.Now().Before(deadline) && !paused() {
		time.Sleep(remindersPollEvery)
	}
	fires := firesOf(testInstance, appID)
	if !paused() {
		testInstance.Fatalf("no skipped:paused ledger row for %s within %s (rows: %v)", appID, remindersOnBudget, fires)
	}
	// One more tick: still paused, and nothing was ever submitted.
	time.Sleep(2 * remindersTick(testInstance))
	if fires = firesOf(testInstance, appID); countAttempted(fires) != 0 {
		testInstance.Fatalf("paused app %s has sent or failed rows %v", appID, fires)
	}
	requireNoSeedFault(testInstance, fires)
}
