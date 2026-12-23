//go:build integration

package integration

// End-to-end test of the operator app rename (POST /v1/admin/apps/{app_id}/rename) against the live
// compose stack: a bound app with a key and a publisher is renamed, the same key must authenticate as
// the new id at once, the person-service directory row must follow, and the reverse rename must
// restore the original state. person-service is reached only through the docker exec helper.

import (
	"fmt"
	"net/http"
	"strings"
	"testing"
)

const (
	renameTestDisplayName = "Rename Test App"
	renameTestDescription = "rename integration test"
)

type renameCountsJSON struct {
	Bindings             int64 `json:"bindings"`
	Keys                 int64 `json:"keys"`
	RegistrationRequests int64 `json:"registration_requests"`
	PersonalDestinations int64 `json:"personal_destinations"`
	PersonalOptIns       int64 `json:"personal_opt_ins"`
	HeartbeatChecks      int64 `json:"heartbeat_checks"`
	SharedDestinations   int64 `json:"shared_destinations"`
	Messages             int64 `json:"messages"`
}

type renameResponseJSON struct {
	AppID     string           `json:"app_id"`
	NewAppID  string           `json:"new_app_id"`
	DryRun    bool             `json:"dry_run"`
	Outcome   string           `json:"outcome"`
	Moved     renameCountsJSON `json:"moved"`
	Directory struct {
		Created bool `json:"created"`
		Deleted bool `json:"deleted"`
	} `json:"directory"`
	Leftover renameCountsJSON `json:"leftover_on_old_id"`
}

func renameAppPath(appID string) string { return adminBasePath + "/apps/" + appID + "/rename" }

// renameApp calls the rename route and requires a 200, returning the decoded answer.
func renameApp(testInstance *testing.T, label, oldID, newID string, dryRun bool) renameResponseJSON {
	testInstance.Helper()
	status, body := apiRequest(testInstance, http.MethodPost, renameAppPath(oldID),
		map[string]any{"app_id": oldID, "new_app_id": newID, "dry_run": dryRun})
	requireStatus(testInstance, label, status, http.StatusOK, body)
	var answer renameResponseJSON
	decodeBody(testInstance, label, body, &answer)
	if answer.DryRun != dryRun {
		testInstance.Fatalf("%s: dry_run = %v, want %v: %s", label, answer.DryRun, dryRun, body)
	}
	return answer
}

// personServiceAppRow returns the directory row for appID, or nil when there is none.
func personServiceAppRow(testInstance *testing.T, appID string) *struct {
	AppID       string  `json:"app_id"`
	DisplayName string  `json:"display_name"`
	Description *string `json:"description"`
} {
	testInstance.Helper()
	status, body := personServiceRequest(testInstance, http.MethodGet, "/apps")
	requireStatus(testInstance, "list person-service apps", status, http.StatusOK, []byte(body))
	var listed struct {
		Apps []struct {
			AppID       string  `json:"app_id"`
			DisplayName string  `json:"display_name"`
			Description *string `json:"description"`
		} `json:"apps"`
	}
	decodeBody(testInstance, "list person-service apps", []byte(body), &listed)
	for index := range listed.Apps {
		if listed.Apps[index].AppID == appID {
			return &listed.Apps[index]
		}
	}
	return nil
}

func requireDirectoryRow(testInstance *testing.T, appID string, wantPresent bool) {
	testInstance.Helper()
	row := personServiceAppRow(testInstance, appID)
	if (row != nil) != wantPresent {
		testInstance.Fatalf("person-service row for %s present = %v, want %v", appID, row != nil, wantPresent)
	}
	if row != nil && (row.DisplayName != renameTestDisplayName || row.Description == nil || *row.Description != renameTestDescription) {
		testInstance.Fatalf("person-service row for %s = %+v, want display name %q and description %q",
			appID, row, renameTestDisplayName, renameTestDescription)
	}
}

func requireBindingCounts(testInstance *testing.T, oldID, newID, wantOld, wantNew string) {
	testInstance.Helper()
	query := "select count(*) from app_bindings where app_id = '%s'"
	if got := psql(testInstance, fmt.Sprintf(query, oldID)); got != wantOld {
		testInstance.Fatalf("app_bindings rows for %s = %s, want %s", oldID, got, wantOld)
	}
	if got := psql(testInstance, fmt.Sprintf(query, newID)); got != wantNew {
		testInstance.Fatalf("app_bindings rows for %s = %s, want %s", newID, got, wantNew)
	}
}

// requireKeyAuthenticatesAs proves key is accepted for liveID and refused (403) for otherID.
func requireKeyAuthenticatesAs(testInstance *testing.T, key, liveID, otherID string) {
	testInstance.Helper()
	status, _, body := apiResponse(testInstance, bearer(key), http.MethodGet, "/v1/apps/"+liveID+"/routes", nil)
	requireStatus(testInstance, "key under "+liveID, status, http.StatusOK, body)
	status, _, body = apiResponse(testInstance, bearer(key), http.MethodGet, "/v1/apps/"+otherID+"/routes", nil)
	requireStatus(testInstance, "key under "+otherID, status, http.StatusForbidden, body)
}

func TestAdminAppRenameRoundTrip(testInstance *testing.T) {
	testInstance.Parallel()
	oldID, key := newPublisherApp(testInstance)
	newID := oldID + "_r"

	// Best-effort cleanup of whatever a failed run leaves on the new id; the original id is cleaned
	// by newPublisherApp and appKeyFor. Registered after them, so it runs first.
	testInstance.Cleanup(func() {
		// A failure after the real rename leaves the binding on the new id: reverse it best effort so
		// the later cleanups find everything on the original id.
		if psql(testInstance, fmt.Sprintf("select count(*) from app_bindings where app_id = '%s'", newID)) == "1" {
			apiRequest(testInstance, http.MethodPost, renameAppPath(newID),
				map[string]any{"app_id": newID, "new_app_id": oldID, "dry_run": false})
		}
		apiRequest(testInstance, http.MethodDelete, identityAdminPath+"/bindings/"+newID, nil)
		deletePersonServiceApp(testInstance, newID)
		deletePersonServiceApp(testInstance, oldID)
	})

	// A publisher row (not moved by the rename) and a directory row with a distinctive name.
	mintStatus, _, mintBody := mintJSON(testInstance, key, oldID, map[string]any{})
	requireStatus(testInstance, "mint publisher", mintStatus, http.StatusOK, mintBody)
	deletePersonServiceApp(testInstance, oldID)
	seedPayload := fmt.Sprintf(`{"app_id":%q,"display_name":%q,"description":%q}`, oldID, renameTestDisplayName, renameTestDescription)
	seedStatus, seedBody := personServiceRequest(testInstance, http.MethodPost, "/apps", seedPayload)
	if seedStatus == http.StatusServiceUnavailable && strings.Contains(seedBody, personServiceRestartedBody) {
		// The local worker restarted mid-request and workerd never retries a POST. The row was deleted
		// just before, so one retry is safe; a 409 means the first attempt landed.
		seedStatus, seedBody = personServiceRequest(testInstance, http.MethodPost, "/apps", seedPayload)
		if seedStatus == http.StatusConflict {
			seedStatus = http.StatusOK
		}
	}
	if seedStatus != http.StatusCreated && seedStatus != http.StatusOK {
		testInstance.Fatalf("seed person-service row status = %d, body: %s", seedStatus, seedBody)
	}
	requireDirectoryRow(testInstance, oldID, true)
	requireKeyAuthenticatesAs(testInstance, key, oldID, newID)

	// Dry run: counts, no change anywhere.
	dry := renameApp(testInstance, "dry run", oldID, newID, true)
	if dry.Outcome != "dry_run" || dry.Moved.Bindings != 1 || dry.Moved.Keys < 1 {
		testInstance.Fatalf("dry run = %+v, want outcome dry_run with 1 binding and at least 1 key", dry)
	}
	if dry.Directory.Created || dry.Directory.Deleted {
		testInstance.Fatalf("dry run touched the directory: %+v", dry.Directory)
	}
	requireBindingCounts(testInstance, oldID, newID, "1", "0")
	requireDirectoryRow(testInstance, oldID, true)
	requireDirectoryRow(testInstance, newID, false)

	// Real rename: the same key authenticates as the new id at once.
	renamed := renameApp(testInstance, "rename", oldID, newID, false)
	if renamed.Outcome != "renamed" || !renamed.Directory.Created || !renamed.Directory.Deleted {
		testInstance.Fatalf("rename = %+v, want outcome renamed with the directory created and deleted", renamed)
	}
	if renamed.Moved.Bindings != 1 || renamed.Moved.Keys != dry.Moved.Keys {
		testInstance.Fatalf("rename moved = %+v, want the dry-run counts %+v", renamed.Moved, dry.Moved)
	}
	if renamed.Leftover != (renameCountsJSON{}) {
		testInstance.Fatalf("rename left rows on the old id: %+v", renamed.Leftover)
	}
	requireBindingCounts(testInstance, oldID, newID, "0", "1")
	requireKeyAuthenticatesAs(testInstance, key, newID, oldID)
	requireDirectoryRow(testInstance, newID, true)
	requireDirectoryRow(testInstance, oldID, false)
	if count := publisherRowCount(testInstance, oldID); count != "1" {
		testInstance.Fatalf("publisher rows on %s after rename = %s, want 1 (not moved)", oldID, count)
	}
	if count := publisherRowCount(testInstance, newID); count != "0" {
		testInstance.Fatalf("publisher rows on %s after rename = %s, want 0", newID, count)
	}

	// Repeats, real and dry, answer already_renamed with nothing moved.
	for _, dryRun := range []bool{false, true} {
		repeat := renameApp(testInstance, fmt.Sprintf("repeat dry_run=%v", dryRun), oldID, newID, dryRun)
		if repeat.Outcome != "already_renamed" || repeat.Moved != (renameCountsJSON{}) || repeat.Directory.Created {
			testInstance.Fatalf("repeat dry_run=%v = %+v, want already_renamed with zero moved counts", dryRun, repeat)
		}
	}
	requireBindingCounts(testInstance, oldID, newID, "0", "1")

	// Reverse rename restores the original state.
	reversed := renameApp(testInstance, "reverse rename", newID, oldID, false)
	if reversed.Outcome != "renamed" || !reversed.Directory.Created || !reversed.Directory.Deleted {
		testInstance.Fatalf("reverse rename = %+v, want outcome renamed with the directory created and deleted", reversed)
	}
	requireBindingCounts(testInstance, oldID, newID, "1", "0")
	requireKeyAuthenticatesAs(testInstance, key, oldID, newID)
	requireDirectoryRow(testInstance, oldID, true)
	requireDirectoryRow(testInstance, newID, false)
	if count := publisherRowCount(testInstance, oldID); count != "1" {
		testInstance.Fatalf("publisher rows on %s after reverse rename = %s, want 1", oldID, count)
	}
}
