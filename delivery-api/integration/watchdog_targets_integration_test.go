//go:build integration

package integration

// End-to-end tests of GET /v1/watchdog/targets against the live compose stack: the Worker's
// bearer-protected list of unpaused, opted-in probe checks. Every external check is seeded through
// the admin API with a .invalid URL, so the opt-in's test GET fails fast and the check saves.

import (
	"fmt"
	"net/http"
	"testing"
)

const watchdogTargetsPath = "/v1/watchdog/targets"

type watchdogTargetListJSON struct {
	Targets []struct {
		ID               string  `json:"id"`
		Label            string  `json:"label"`
		URL              string  `json:"url"`
		ExpectedStatuses []int   `json:"expected_statuses"`
		BodyMatch        *string `json:"body_match"`
		TimeoutSeconds   int     `json:"timeout_seconds"`
		SendAccessToken  bool    `json:"send_access_token"`
	} `json:"targets"`
}

// createExternalProbeCheck creates an operator probe check with no destinations and returns its id.
func createExternalProbeCheck(testInstance *testing.T, appID string, name string, external bool) int64 {
	testInstance.Helper()
	status, body := adminRequest(testInstance, http.MethodPost, heartbeatsAdminPath, map[string]any{
		"app_id": appID, "name": name, "destinations": []string{},
		"probe": map[string]any{
			"url": "https://probe.invalid/health", "expected_statuses": []int{200}, "body_match": "ok",
			"timeout_seconds": 5, "interval_seconds": 300, "external": external,
		},
	})
	var created checkEnvelope
	if status == http.StatusCreated {
		decodeBody(testInstance, "created probe check", body, &created)
		cleanupHeartbeatCheck(testInstance, created.Check.ID)
	}
	requireStatus(testInstance, "POST probe check "+name, status, http.StatusCreated, body)
	return created.Check.ID
}

func TestWatchdogTargetsRequiresToken(testInstance *testing.T) {
	waitForReady(testInstance)

	missingStatus, missingBody := apiRequestWithAuthorization(testInstance, "", http.MethodGet, watchdogTargetsPath, nil)
	requireStatus(testInstance, "targets without a token", missingStatus, http.StatusUnauthorized, missingBody)
	wrongStatus, wrongBody := apiRequestWithAuthorization(
		testInstance, bearer("not-the-watchdog-token"), http.MethodGet, watchdogTargetsPath, nil)
	requireStatus(testInstance, "targets with a wrong token", wrongStatus, http.StatusUnauthorized, wrongBody)
}

// The list is capped at 12 by check id and so is the opt-in, so this test assumes the stack holds
// fewer than 12 other external checks (leftovers from a crashed run would break it).
func TestWatchdogTargetsListsOnlyUnpausedExternalChecks(testInstance *testing.T) {
	waitForReady(testInstance)

	suffix := randomSuffix(testInstance)
	appID := heartbeatAppPrefix + suffix
	registerHeartbeatMessagesCleanup(testInstance, appID)
	externalID := createExternalProbeCheck(testInstance, appID, "outside", true)
	pausedID := createExternalProbeCheck(testInstance, appID, "paused", true)
	plainID := createExternalProbeCheck(testInstance, appID, "plain", false)

	// A display label never reaches the Worker: the target label stays app_id/name.
	labelStatus, labelBody := adminRequest(testInstance, http.MethodPatch,
		fmt.Sprintf("%s/%d", heartbeatsAdminPath, externalID), map[string]any{"label": "Outside view of the site"})
	requireStatus(testInstance, "label the external check", labelStatus, http.StatusOK, labelBody)

	pauseStatus, pauseBody := adminRequest(
		testInstance, http.MethodPost, fmt.Sprintf("%s/%d/pause", heartbeatsAdminPath, pausedID), nil)
	requireStatus(testInstance, "pause external check", pauseStatus, http.StatusOK, pauseBody)

	status, body := apiRequestWithAuthorization(testInstance, bearer(watchdogToken()), http.MethodGet, watchdogTargetsPath, nil)
	requireStatus(testInstance, "GET targets", status, http.StatusOK, body)
	var list watchdogTargetListJSON
	decodeBody(testInstance, "GET targets", body, &list)

	wantID := fmt.Sprintf("probe-%d", externalID)
	found := false
	for _, target := range list.Targets {
		switch target.ID {
		case wantID:
			found = true
			if target.Label != appID+"/outside" || target.URL != "https://probe.invalid/health" ||
				target.TimeoutSeconds != 5 || target.BodyMatch == nil || *target.BodyMatch != "ok" ||
				len(target.ExpectedStatuses) != 1 || target.ExpectedStatuses[0] != 200 {
				testInstance.Fatalf("external target = %+v", target)
			}
		case fmt.Sprintf("probe-%d", pausedID), fmt.Sprintf("probe-%d", plainID):
			testInstance.Fatalf("list holds %s, which is paused or not external: %s", target.ID, body)
		}
	}
	if !found {
		testInstance.Fatalf("list lacks %s: %s", wantID, body)
	}
}
