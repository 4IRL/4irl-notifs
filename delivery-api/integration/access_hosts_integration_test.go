//go:build integration

package integration

// End-to-end tests of the Access-host allowlist (/v1/admin/access-hosts) against the live compose stack:
// registration and its validation, per-host external check counts, the Access carve-out for registered hosts on create and
// patch, the watchdog targets' send_access_token flag, the admin view's access_host_allowlisted fact and
// the absence of both the fact and the label from app-scoped responses. Every test registers its own
// unique .invalid host and removes it in a cleanup (the DB is shared and packages run with -p 1).
//
// The prober's suppression of allowlisted external checks against the real PGStore is proven in
// internal/heartbeat/prober_access_integration_test.go (TestProberSkipsAllowlistedExternalCheckOnTheRealStore
// and TestProberSuppressionLeavesExistingDownStateUntouched): those tests need that package's prober
// harness (fake clock, TLS target), so they stay there rather than being duplicated here.

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
)

const (
	accessHostsAdminPath = "/access-hosts"

	messageHostRequired     = "host is required"
	messageHostControl      = "host must not contain spaces or control characters"
	messageHostnameOnly     = "enter the hostname only"
	messageHostUserinfo     = "host must not include a username or password"
	messageHostPath         = "host must not include a path"
	messageHostWildcard     = "wildcard hosts are not allowed"
	messageHostIP           = "host must be a hostname, not an IP address"
	messageHostPort         = "host must not include a port"
	messageHostEmptyLabel   = "host must not start with a dot or contain empty labels"
	messageHostLocalhost    = "localhost hosts are not allowed"
	messageHostCharacters   = "host may contain only letters, digits, hyphens and dots"
	messageHostLength       = "host labels must be at most 63 characters and the host at most 253"
	messageHostSingleLabel  = "host must be a full domain name with at least one dot"
	messageHostAlreadyAdded = "access host already registered"
	messageHostNotFound     = "access host not found"
)

type accessHostJSON struct {
	Host               string `json:"host"`
	ExternalCheckCount int    `json:"external_check_count"`
}

type accessHostListJSON struct {
	Hosts []accessHostJSON `json:"hosts"`
}

type deleteAccessHostJSON struct {
	Removed                bool `json:"removed"`
	AffectedExternalChecks int  `json:"affected_external_checks"`
}

// uniqueAccessHost returns a registrable host no other test or run uses.
func uniqueAccessHost(testInstance *testing.T) string {
	testInstance.Helper()
	return "p3-" + randomSuffix(testInstance) + ".invalid"
}

// registerAccessHost registers host through the admin API and removes it again in a cleanup. Register it
// before creating the checks that use it: Cleanup is LIFO, so the checks go first.
func registerAccessHost(testInstance *testing.T, host string) accessHostJSON {
	testInstance.Helper()
	status, body := adminRequest(testInstance, http.MethodPost, accessHostsAdminPath, map[string]any{"host": host})
	requireStatus(testInstance, "POST access host "+host, status, http.StatusCreated, body)
	var created accessHostJSON
	decodeBody(testInstance, "registered access host", body, &created)
	testInstance.Cleanup(func() {
		cleanupCtx, cancelCleanup := context.WithTimeout(context.WithoutCancel(context.Background()), adminCleanupTimeout)
		defer cancelCleanup()
		// 404 is fine: the test may have removed the host itself.
		cleanupStatus, cleanupBody := adminRequestContext(testInstance, cleanupCtx, http.MethodDelete, accessHostsAdminPath+"/"+created.Host, nil)
		if cleanupStatus != http.StatusOK && cleanupStatus != http.StatusNotFound {
			testInstance.Errorf("cleanup: DELETE access host %s status = %d, body: %s", host, cleanupStatus, cleanupBody)
		}
	})
	return created
}

// createProbeCheckOn creates an operator probe check on url (external or not) and registers its cleanup.
func createProbeCheckOn(testInstance *testing.T, appID, name, url string, external bool) int64 {
	testInstance.Helper()
	status, body := adminRequest(testInstance, http.MethodPost, heartbeatsAdminPath, map[string]any{
		"app_id": appID, "name": name, "destinations": []string{},
		"probe": map[string]any{
			"url": url, "expected_statuses": []int{200}, "body_match": "ok",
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

func listAccessHosts(testInstance *testing.T) []accessHostJSON {
	testInstance.Helper()
	status, body := adminRequest(testInstance, http.MethodGet, accessHostsAdminPath, nil)
	requireStatus(testInstance, "GET access hosts", status, http.StatusOK, body)
	var list accessHostListJSON
	decodeBody(testInstance, "access host list", body, &list)
	return list.Hosts
}

// requireListedCount fails unless host is listed with the wanted external check count.
func requireListedCount(testInstance *testing.T, host string, want int) {
	testInstance.Helper()
	for _, entry := range listAccessHosts(testInstance) {
		if entry.Host == host {
			if entry.ExternalCheckCount != want {
				testInstance.Fatalf("list count for %s = %d, want %d", host, entry.ExternalCheckCount, want)
			}
			return
		}
	}
	testInstance.Fatalf("GET access hosts does not list %s", host)
}

// targetSendsToken returns whether the watchdog targets hold checkID and its send_access_token flag.
func targetSendsToken(testInstance *testing.T, checkID int64) (present bool, sends bool) {
	testInstance.Helper()
	status, body := apiRequestWithAuthorization(testInstance, bearer(watchdogToken()), http.MethodGet, watchdogTargetsPath, nil)
	requireStatus(testInstance, "GET targets", status, http.StatusOK, body)
	var list watchdogTargetListJSON
	decodeBody(testInstance, "GET targets", body, &list)
	wantID := fmt.Sprintf("probe-%d", checkID)
	for _, target := range list.Targets {
		if target.ID == wantID {
			return true, target.SendAccessToken
		}
	}
	return false, false
}

func TestAccessHostRegistrationRoutes(testInstance *testing.T) {
	waitForReady(testInstance)

	host := uniqueAccessHost(testInstance)
	// Trim-then-valid: padding is stripped and the case folded before storing.
	created := registerAccessHost(testInstance, "  "+strings.ToUpper(host)+"  ")
	if created.Host != host || created.ExternalCheckCount != 0 {
		testInstance.Fatalf("created host = %+v, want {%s 0}", created, host)
	}

	for _, variant := range []string{host, strings.ToUpper(host), host + "."} {
		status, body := adminRequest(testInstance, http.MethodPost, accessHostsAdminPath, map[string]any{"host": variant})
		requireStatus(testInstance, "duplicate POST "+variant, status, http.StatusConflict, body)
		requireErrorMessage(testInstance, "duplicate POST "+variant, body, messageHostAlreadyAdded)
	}

	requireListedCount(testInstance, host, 0)

	// DELETE accepts the case and trailing-dot variants and reports the registration gone.
	for index, variant := range []string{strings.ToUpper(host), host + "."} {
		if index > 0 {
			registerAccessHost(testInstance, host)
		}
		status, body := adminRequest(testInstance, http.MethodDelete, accessHostsAdminPath+"/"+variant, nil)
		requireStatus(testInstance, "DELETE "+variant, status, http.StatusOK, body)
		var removed deleteAccessHostJSON
		decodeBody(testInstance, "DELETE "+variant, body, &removed)
		if !removed.Removed || removed.AffectedExternalChecks != 0 {
			testInstance.Fatalf("DELETE %s = %+v", variant, removed)
		}
		for _, entry := range listAccessHosts(testInstance) {
			if entry.Host == host {
				testInstance.Fatalf("host %s still listed after DELETE %s", host, variant)
			}
		}
	}
}

func TestAccessHostInvalidFormsAreRefused(testInstance *testing.T) {
	waitForReady(testInstance)

	label63 := strings.Repeat("a", 63)
	cases := []struct {
		name    string
		host    string
		message string
	}{
		{"empty", "", messageHostRequired},
		{"blank", "   ", messageHostRequired},
		{"inner space", "a b.invalid", messageHostControl},
		{"control character", "a\tb.invalid", messageHostControl},
		{"scheme", "https://p3-x.invalid", messageHostnameOnly},
		{"userinfo", "user@p3-x.invalid", messageHostUserinfo},
		{"path", "p3-x.invalid/health", messageHostPath},
		{"wildcard", "*.p3-x.invalid", messageHostWildcard},
		{"ipv4", "10.0.0.1", messageHostIP},
		{"numeric dotted form", "1.2.3", messageHostIP},
		{"port", "p3-x.invalid:8443", messageHostPort},
		{"leading dot", ".p3-x.invalid", messageHostEmptyLabel},
		{"empty label", "p3-x..invalid", messageHostEmptyLabel},
		{"double trailing dot", "p3-x.invalid..", messageHostEmptyLabel},
		{"localhost", "app.localhost", messageHostLocalhost},
		{"non-LDH", "p3_x.invalid", messageHostCharacters},
		{"label too long", strings.Repeat("a", 64) + ".invalid", messageHostLength},
		{"name too long", strings.Join([]string{label63, label63, label63, label63, "invalid"}, "."), messageHostLength},
		{"single label", "intranet", messageHostSingleLabel},
	}
	for _, testCase := range cases {
		status, body := adminRequest(testInstance, http.MethodPost, accessHostsAdminPath, map[string]any{"host": testCase.host})
		if status == http.StatusCreated {
			// Never leave a registration behind if validation regressed.
			adminRequest(testInstance, http.MethodDelete, accessHostsAdminPath+"/"+strings.TrimSpace(testCase.host), nil)
		}
		requireStatus(testInstance, testCase.name, status, http.StatusBadRequest, body)
		requireErrorMessage(testInstance, testCase.name, body, testCase.message)
	}
}

func TestAccessHostDeleteOfUnknownOrInvalidIsNotFound(testInstance *testing.T) {
	waitForReady(testInstance)

	for _, target := range []string{uniqueAccessHost(testInstance), "10.0.0.1", "not%20valid", "*.x.invalid", "intranet"} {
		status, body := adminRequest(testInstance, http.MethodDelete, accessHostsAdminPath+"/"+target, nil)
		requireStatus(testInstance, "DELETE "+target, status, http.StatusNotFound, body)
		requireErrorMessage(testInstance, "DELETE "+target, body, messageHostNotFound)
	}
}

func TestAccessHostCountsAndCarveOut(testInstance *testing.T) {
	waitForReady(testInstance)

	suffix := randomSuffix(testInstance)
	appID := heartbeatAppPrefix + suffix
	registerHeartbeatMessagesCleanup(testInstance, appID)
	host := uniqueAccessHost(testInstance)
	registerAccessHost(testInstance, host)

	// Create: an external opt-in on a registered https host saves with no refusal.
	externalID := createProbeCheckOn(testInstance, appID, "outside", "https://"+host+"/health", true)
	requireListedCount(testInstance, host, 1)

	// A non-external check on the host is not counted; a paused external one is.
	createProbeCheckOn(testInstance, appID, "plain", "https://"+host+"/plain", false)
	requireListedCount(testInstance, host, 1)
	pausedID := createProbeCheckOn(testInstance, appID, "paused", "https://"+host+"/paused", true)
	status, body := adminRequest(testInstance, http.MethodPost, fmt.Sprintf("%s/%d/pause", heartbeatsAdminPath, pausedID), nil)
	requireStatus(testInstance, "pause external check", status, http.StatusOK, body)
	requireListedCount(testInstance, host, 2)

	// An explicit :443 behaves like no port.
	portID := createProbeCheckOn(testInstance, appID, "port443", "https://"+host+":443/health", true)
	requireListedCount(testInstance, host, 3)
	if got := getCheck(testInstance, portID); !got.AccessHostAllowlisted {
		testInstance.Fatalf("a :443 URL on the host is not flagged allowlisted: %+v", got)
	}

	// Patch an external check from an unregistered host to the registered one and back. Going back runs
	// the test request, which fails on the network for .invalid and still saves.
	otherURL := "https://other-" + suffix + ".invalid/health"
	movingID := createProbeCheckOn(testInstance, appID, "moving", otherURL, true)
	requireListedCount(testInstance, host, 3)
	movePath := fmt.Sprintf("%s/%d", heartbeatsAdminPath, movingID)
	status, body = adminRequest(testInstance, http.MethodPatch, movePath, map[string]any{"probe": map[string]any{"url": "https://" + host + "/moved"}})
	requireStatus(testInstance, "patch onto the registered host", status, http.StatusOK, body)
	requireListedCount(testInstance, host, 4)
	if got := getCheck(testInstance, movingID); !got.AccessHostAllowlisted {
		testInstance.Fatalf("moved check is not flagged allowlisted: %+v", got)
	}
	status, body = adminRequest(testInstance, http.MethodPatch, movePath, map[string]any{"probe": map[string]any{"url": otherURL}})
	requireStatus(testInstance, "patch back to the unregistered host", status, http.StatusOK, body)
	requireListedCount(testInstance, host, 3)
	if got := getCheck(testInstance, movingID); got.AccessHostAllowlisted || got.Probe == nil || !got.Probe.External {
		testInstance.Fatalf("moved-back check = %+v, want not allowlisted and still external", got)
	}

	// DELETE reports the same count the list showed and leaves the checks external.
	status, body = adminRequest(testInstance, http.MethodDelete, accessHostsAdminPath+"/"+host, nil)
	requireStatus(testInstance, "DELETE host", status, http.StatusOK, body)
	var removed deleteAccessHostJSON
	decodeBody(testInstance, "DELETE host", body, &removed)
	if !removed.Removed || removed.AffectedExternalChecks != 3 {
		testInstance.Fatalf("DELETE = %+v, want removed with 3 affected external checks", removed)
	}
	if got := getCheck(testInstance, externalID); got.Probe == nil || !got.Probe.External || got.AccessHostAllowlisted {
		testInstance.Fatalf("check after removal = %+v, want external and not allowlisted", got)
	}
}

func TestAccessHostFlipsTargetsFlagAndAdminView(testInstance *testing.T) {
	waitForReady(testInstance)

	suffix := randomSuffix(testInstance)
	appID := heartbeatAppPrefix + suffix
	registerHeartbeatMessagesCleanup(testInstance, appID)
	host := uniqueAccessHost(testInstance)
	registerAccessHost(testInstance, host)

	checkID := createProbeCheckOn(testInstance, appID, "outside", "https://"+host+"/health", true)
	otherID := createProbeCheckOn(testInstance, appID, "elsewhere", "https://other-"+suffix+".invalid/health", true)

	present, sends := targetSendsToken(testInstance, checkID)
	if !present || !sends {
		testInstance.Fatalf("registered host target present=%v send_access_token=%v, want both true", present, sends)
	}
	if present, sends = targetSendsToken(testInstance, otherID); !present || sends {
		testInstance.Fatalf("unregistered host target present=%v send_access_token=%v, want present and false", present, sends)
	}
	if got := getCheck(testInstance, checkID); !got.AccessHostAllowlisted {
		testInstance.Fatalf("admin view access_host_allowlisted = false for the registered host: %+v", got)
	}
	if got := getCheck(testInstance, otherID); got.AccessHostAllowlisted {
		testInstance.Fatalf("admin view access_host_allowlisted = true for an unregistered host: %+v", got)
	}

	status, body := adminRequest(testInstance, http.MethodDelete, accessHostsAdminPath+"/"+host, nil)
	requireStatus(testInstance, "DELETE host", status, http.StatusOK, body)

	present, sends = targetSendsToken(testInstance, checkID)
	if !present || sends {
		testInstance.Fatalf("after removal target present=%v send_access_token=%v, want present and false", present, sends)
	}
	got := getCheck(testInstance, checkID)
	if got.AccessHostAllowlisted || got.Probe == nil || !got.Probe.External {
		testInstance.Fatalf("after removal admin view = %+v, want external and not allowlisted", got)
	}
}

// requireNoKeys fails when any check object in body (under "check" or "checks") carries one of keys.
func requireNoKeys(testInstance *testing.T, label string, body []byte, keys ...string) {
	testInstance.Helper()
	var decoded map[string]json.RawMessage
	decodeBody(testInstance, label, body, &decoded)
	var views []map[string]any
	if raw, ok := decoded["checks"]; ok {
		decodeBody(testInstance, label+" checks", raw, &views)
	} else {
		var single map[string]any
		decodeBody(testInstance, label+" check", decoded["check"], &single)
		views = append(views, single)
	}
	if len(views) == 0 {
		testInstance.Fatalf("%s: no check in %s", label, body)
	}
	for _, view := range views {
		for _, key := range keys {
			if _, present := view[key]; present {
				testInstance.Fatalf("%s: an app-scoped response carries %q: %s", label, key, body)
			}
		}
	}
}

// App-scoped responses never carry the operator's registration fact or the display label, even while the
// operator has registered a host and labelled the check.
func TestAppResponsesLeakNeitherAccessHostFactNorLabel(testInstance *testing.T) {
	rig := newAppDestinationsRig(testInstance)
	registerAccessHost(testInstance, uniqueAccessHost(testInstance))
	check := rig.createAppCheck(rig.appA, "nightly")
	path := routePath(check.ID)

	status, body := adminRequest(testInstance, http.MethodPatch, fmt.Sprintf("%s/%d", heartbeatsAdminPath, check.ID), map[string]any{"label": "Nightly"})
	requireStatus(testInstance, "operator labels the app check", status, http.StatusOK, body)

	leaked := []string{"access_host_allowlisted", "label"}
	status, body = rig.onCollection(rig.appA, rig.appA, "heartbeats", http.MethodGet, "", nil)
	requireStatus(testInstance, "app list", status, http.StatusOK, body)
	requireNoKeys(testInstance, "app list", body, leaked...)
	status, body = rig.onCollection(rig.appA, rig.appA, "heartbeats", http.MethodGet, path, nil)
	requireStatus(testInstance, "app get", status, http.StatusOK, body)
	requireNoKeys(testInstance, "app get", body, leaked...)
	status, body = rig.onCollection(rig.appA, rig.appA, "heartbeats", http.MethodPatch, path, map[string]any{"period_seconds": 7200})
	requireStatus(testInstance, "app patch", status, http.StatusOK, body)
	requireNoKeys(testInstance, "app patch", body, leaked...)
	status, body = rig.onCollection(rig.appA, rig.appA, "heartbeats", http.MethodPost, "", appCheckBody("second"))
	requireStatus(testInstance, "app create", status, http.StatusCreated, body)
	requireNoKeys(testInstance, "app create", body, leaked...)
	var second struct {
		Check appCheckJSON `json:"check"`
	}
	decodeBody(testInstance, "second check", body, &second)
	cleanupHeartbeatCheck(testInstance, second.Check.ID)
}
