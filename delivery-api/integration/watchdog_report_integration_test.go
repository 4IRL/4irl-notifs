//go:build integration

package integration

// End-to-end tests of the watchdog report routes against the live compose stack: the Worker's
// POST /v1/watchdog/report (shared Bearer token) and the operator's GET /v1/admin/watchdog, plus
// the in-process ping of the notifs_ops/watchdog_report heartbeat check on a stored report.

import (
	"fmt"
	"net/http"
	"os"
	"reflect"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
)

const (
	watchdogReportPath = "/v1/watchdog/report"
	watchdogAdminPath  = "/watchdog" // adminRequest prefixes /v1/admin
	// defaultWatchdogToken is the public dev-only value of DELIVERY_WATCHDOG_REPORT_TOKEN in
	// docker-compose.yml; NOTIFS_DELIVERY_WATCHDOG_TOKEN overrides it for a stack with another.
	defaultWatchdogToken = "0a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f9"
	// watchdogOpsAppID and watchdogOpsCheckName are the manifest-managed heartbeat the report pings.
	watchdogOpsAppID     = "notifs_ops"
	watchdogOpsCheckName = "watchdog_report"
)

type watchdogTargetJSON struct {
	ID         string  `json:"id"`
	OK         bool    `json:"ok"`
	Detail     *string `json:"detail"`
	HTTPStatus *int    `json:"http_status"`
	DurationMS *int    `json:"duration_ms"`
}

type watchdogStatusJSON struct {
	ReportedAt        *string              `json:"reported_at"`
	RunAt             *string              `json:"run_at"`
	Stale             bool                 `json:"stale"`
	StaleAfterSeconds int                  `json:"stale_after_seconds"`
	Targets           []watchdogTargetJSON `json:"targets"`
}

type watchdogStoredJSON struct {
	Stored bool `json:"stored"`
}

func watchdogToken() string {
	if value := os.Getenv("NOTIFS_DELIVERY_WATCHDOG_TOKEN"); value != "" {
		return value
	}
	return defaultWatchdogToken
}

// registerWatchdogRowCleanup empties the one-row report table when the test ends.
func registerWatchdogRowCleanup(testInstance *testing.T) {
	testInstance.Helper()
	testInstance.Cleanup(func() {
		psql(testInstance, "DELETE FROM watchdog_report")
	})
}

func postWatchdogReport(testInstance *testing.T, runAt time.Time, targetID string) (int, []byte) {
	testInstance.Helper()
	detail := "integration detail"
	return apiRequestWithAuthorization(testInstance, bearer(watchdogToken()), http.MethodPost, watchdogReportPath,
		map[string]any{
			"run_at": runAt.UTC().Format(time.RFC3339),
			"targets": []map[string]any{
				{"id": targetID, "ok": false, "detail": detail, "http_status": 503, "duration_ms": 142},
			},
		})
}

func getWatchdogStatus(testInstance *testing.T) watchdogStatusJSON {
	testInstance.Helper()
	status, body := adminRequest(testInstance, http.MethodGet, watchdogAdminPath, nil)
	requireStatus(testInstance, "GET admin watchdog", status, http.StatusOK, body)
	var decoded watchdogStatusJSON
	decodeBody(testInstance, "GET admin watchdog", body, &decoded)
	return decoded
}

func TestWatchdogReportRejectsBadToken(testInstance *testing.T) {
	waitForReady(testInstance)

	payload := map[string]any{
		"run_at":  time.Now().UTC().Format(time.RFC3339),
		"targets": []map[string]any{{"id": "delivery-api", "ok": true}},
	}
	missingStatus, missingBody := apiRequestWithAuthorization(testInstance, "", http.MethodPost, watchdogReportPath, payload)
	requireStatus(testInstance, "report without a token", missingStatus, http.StatusUnauthorized, missingBody)
	wrongStatus, wrongBody := apiRequestWithAuthorization(
		testInstance, bearer("not-the-watchdog-token"), http.MethodPost, watchdogReportPath, payload)
	requireStatus(testInstance, "report with a wrong token", wrongStatus, http.StatusUnauthorized, wrongBody)
	requireErrorMessage(testInstance, "report with a wrong token", wrongBody, "invalid watchdog token")
}

func TestWatchdogReportStoresAndServesLatest(testInstance *testing.T) {
	waitForReady(testInstance)
	registerWatchdogRowCleanup(testInstance)
	psql(testInstance, "DELETE FROM watchdog_report")

	newer := time.Now().UTC().Truncate(time.Second)
	status, body := postWatchdogReport(testInstance, newer, "delivery-api")
	requireStatus(testInstance, "first report", status, http.StatusOK, body)
	var stored watchdogStoredJSON
	decodeBody(testInstance, "first report", body, &stored)
	if !stored.Stored {
		testInstance.Fatalf("first report stored = false, want true; body: %s", body)
	}

	got := getWatchdogStatus(testInstance)
	if got.Stale || got.ReportedAt == nil || got.RunAt == nil {
		testInstance.Fatalf("status after a report = %+v, want a fresh report", got)
	}
	wantRunAt := newer.Format(time.RFC3339)
	if *got.RunAt != wantRunAt {
		testInstance.Fatalf("run_at = %s, want %s", *got.RunAt, wantRunAt)
	}
	if len(got.Targets) != 1 || got.Targets[0].ID != "delivery-api" || got.Targets[0].OK ||
		got.Targets[0].HTTPStatus == nil || *got.Targets[0].HTTPStatus != 503 {
		testInstance.Fatalf("targets = %+v, want the posted delivery-api target", got.Targets)
	}

	// A late push of an older run is accepted but never replaces the newer one.
	olderStatus, olderBody := postWatchdogReport(testInstance, newer.Add(-time.Hour), "older-target")
	requireStatus(testInstance, "older report", olderStatus, http.StatusOK, olderBody)
	var olderStored watchdogStoredJSON
	decodeBody(testInstance, "older report", olderBody, &olderStored)
	if olderStored.Stored {
		testInstance.Fatalf("older report stored = true, want false; body: %s", olderBody)
	}
	after := getWatchdogStatus(testInstance)
	if !reflect.DeepEqual(after.Targets, got.Targets) || after.RunAt == nil || *after.RunAt != wantRunAt {
		testInstance.Fatalf("status after an older report = %+v, want unchanged %+v", after, got)
	}
}

// deleteExistingWatchdogOpsCheck removes a leftover notifs_ops/watchdog_report check (a failed run
// or a locally applied manifest) so the test can create its own.
func deleteExistingWatchdogOpsCheck(testInstance *testing.T) {
	testInstance.Helper()
	listStatus, listBody := adminRequest(testInstance, http.MethodGet, heartbeatsAdminPath, nil)
	requireStatus(testInstance, "GET heartbeat list", listStatus, http.StatusOK, listBody)
	var listed checksEnvelope
	decodeBody(testInstance, "GET heartbeat list", listBody, &listed)
	for _, existing := range listed.Checks {
		if existing.AppID != watchdogOpsAppID || existing.Name != watchdogOpsCheckName {
			continue
		}
		path := fmt.Sprintf("%s/%d", heartbeatsAdminPath, existing.ID)
		status, body := adminRequest(testInstance, http.MethodDelete, path, nil)
		requireStatus(testInstance, "delete leftover watchdog check", status, http.StatusOK, body)
	}
}

func TestWatchdogReportPingsOpsHeartbeat(testInstance *testing.T) {
	waitForReady(testInstance)
	registerWatchdogRowCleanup(testInstance)
	psql(testInstance, "DELETE FROM watchdog_report")
	deleteExistingWatchdogOpsCheck(testInstance)
	// The admin create refuses an app that is neither registered nor approved.
	seedHeartbeatAppBinding(testInstance, watchdogOpsAppID)

	suffix := randomSuffix(testInstance)
	destinationName := "itest_" + suffix
	createDestination(testInstance, destinationName, map[string]any{
		"type": registry.TypeWebhook,
		"secrets": map[string]string{
			"url":            blockedWebhookURL,
			"signing_secret": ("sign" + suffix + "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx")[:signingSecretLength],
		},
	})
	status, body := adminRequest(testInstance, http.MethodPost, heartbeatsAdminPath, map[string]any{
		"app_id":         watchdogOpsAppID,
		"name":           watchdogOpsCheckName,
		"period_seconds": 3600,
		"grace_seconds":  3600,
		"destinations":   []string{destinationName},
	})
	var created checkEnvelope
	if status == http.StatusCreated {
		decodeBody(testInstance, "created watchdog check", body, &created)
		cleanupHeartbeatCheck(testInstance, created.Check.ID)
	}
	requireStatus(testInstance, "POST watchdog heartbeat check", status, http.StatusCreated, body)
	if created.Check.LastPingAt != nil {
		testInstance.Fatalf("new check last_ping_at = %v, want never pinged", *created.Check.LastPingAt)
	}

	reportStatus, reportBody := postWatchdogReport(testInstance, time.Now().UTC(), "delivery-api")
	requireStatus(testInstance, "report", reportStatus, http.StatusOK, reportBody)
	if got := getCheck(testInstance, created.Check.ID); got.LastPingAt == nil {
		testInstance.Fatalf("check after a stored report = %+v, want last_ping_at set", got)
	}
}
