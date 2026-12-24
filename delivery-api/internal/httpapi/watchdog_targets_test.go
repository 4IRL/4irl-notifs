package httpapi

import (
	"bytes"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"regexp"
	"sort"
	"strings"
	"testing"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/heartbeat"
)

const watchdogTargetsPath = "/v1/watchdog/targets"

func getWatchdogTargets(token string, beats Heartbeats, authorization string) *httptest.ResponseRecorder {
	return serveWatchdog(nil, token, beats, nil, watchdogRequest{
		method: http.MethodGet, path: watchdogTargetsPath, authorization: authorization,
	})
}

func getWatchdogTargetsWithHosts(beats Heartbeats, hosts AccessHosts, logger *slog.Logger) *httptest.ResponseRecorder {
	return serveWatchdog(nil, watchdogTestToken, beats, logger, watchdogRequest{
		method: http.MethodGet, path: watchdogTargetsPath, authorization: "Bearer " + watchdogTestToken, accessHosts: hosts,
	})
}

func TestWatchdogTargetsMatchesGoldenFixture(testInstance *testing.T) {
	goldenLabel := "Chores site"
	beats := &fakeHeartbeats{externalResult: []heartbeat.ExternalProbe{
		{CheckID: 7, AppID: "app", Name: "site", URL: "https://app.example.com/health", ExpectedStatuses: []int{200}, TimeoutSeconds: 5, Label: &goldenLabel},
		{CheckID: 9, AppID: "app", Name: "other", URL: "https://other.example.com/", ExpectedStatuses: []int{200}, TimeoutSeconds: 5},
	}}
	recorder := getWatchdogTargetsWithHosts(beats, &fakeAccessHosts{setHosts: []string{"app.example.com"}}, nil)
	if recorder.Code != http.StatusOK {
		testInstance.Fatalf("status = %d, want 200", recorder.Code)
	}
	want, readErr := os.ReadFile("testdata/watchdog-targets.golden.json")
	if readErr != nil {
		testInstance.Fatalf("read golden: %v", readErr)
	}
	if recorder.Body.String() != string(want) {
		testInstance.Fatalf("targets body differs from testdata/watchdog-targets.golden.json: edit the fixture by hand "+
			"if the shape change is intended, and the watchdog's copy of the fixture must change with it.\n got: %q\nwant: %q",
			recorder.Body.String(), string(want))
	}
}

func TestWatchdogTargetsSendAccessToken(testInstance *testing.T) {
	testCases := []struct {
		name     string
		url      string
		hasToken bool
		want     bool
	}{
		{name: "registered host", url: "https://app.example.com/x", want: true},
		{name: "registered host explicit 443", url: "https://app.example.com:443/x", want: true},
		{name: "own token on registered host", url: "https://app.example.com/x", hasToken: true, want: false},
		{name: "subdomain", url: "https://sub.app.example.com/x", want: false},
		{name: "port 8443", url: "https://app.example.com:8443/x", want: false},
		{name: "parent domain", url: "https://example.com/x", want: false},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			beats := &fakeHeartbeats{externalResult: []heartbeat.ExternalProbe{
				{CheckID: 1, AppID: "a", Name: "b", URL: testCase.url, TimeoutSeconds: 5, HasAccessToken: testCase.hasToken},
			}}
			recorder := getWatchdogTargetsWithHosts(beats, &fakeAccessHosts{setHosts: []string{"app.example.com"}}, nil)
			if recorder.Code != http.StatusOK {
				subTest.Fatalf("status = %d", recorder.Code)
			}
			var decoded struct {
				Targets []struct {
					SendAccessToken *bool `json:"send_access_token"`
				} `json:"targets"`
			}
			if decodeErr := json.Unmarshal(recorder.Body.Bytes(), &decoded); decodeErr != nil || len(decoded.Targets) != 1 {
				subTest.Fatalf("decode: %v body %s", decodeErr, recorder.Body.String())
			}
			if decoded.Targets[0].SendAccessToken == nil || *decoded.Targets[0].SendAccessToken != testCase.want {
				subTest.Fatalf("send_access_token = %v, want %v", decoded.Targets[0].SendAccessToken, testCase.want)
			}
		})
	}
}

func TestWatchdogTargetsNilAccessHostsAllFalse(testInstance *testing.T) {
	beats := &fakeHeartbeats{externalResult: []heartbeat.ExternalProbe{
		{CheckID: 1, AppID: "a", Name: "b", URL: "https://app.example.com/", TimeoutSeconds: 5},
	}}
	recorder := getWatchdogTargetsWithHosts(beats, nil, nil)
	if recorder.Code != http.StatusOK || !strings.Contains(recorder.Body.String(), `"send_access_token":false`) {
		testInstance.Fatalf("status %d body %s, want 200 with send_access_token false", recorder.Code, recorder.Body.String())
	}
}

func TestWatchdogTargetsAllowlistReadErrorIs500(testInstance *testing.T) {
	var logs bytes.Buffer
	beats := &fakeHeartbeats{externalResult: []heartbeat.ExternalProbe{
		{CheckID: 1, AppID: "a", Name: "b", URL: "https://app.example.com/", TimeoutSeconds: 5},
	}}
	recorder := getWatchdogTargetsWithHosts(beats, &fakeAccessHosts{setErr: errors.New("pq: allow-secret")}, jsonLogger(&logs))
	assertResponse(testInstance, recorder, http.StatusInternalServerError, `{"error":"internal error"}`+"\n")
	if strings.Contains(recorder.Body.String(), "allow-secret") {
		testInstance.Fatalf("error text leaked: %s", recorder.Body.String())
	}
	if !strings.Contains(logs.String(), "watchdog targets read failed") || !strings.Contains(logs.String(), "allow-secret") {
		testInstance.Fatalf("log missing line: %s", logs.String())
	}
}

func TestWatchdogTargetsShapeAndOrdering(testInstance *testing.T) {
	match := "ok"
	beats := &fakeHeartbeats{externalResult: []heartbeat.ExternalProbe{
		{
			CheckID: 4, AppID: "urls4irl", Name: "site", URL: "https://a.example/health",
			ExpectedStatuses: []int{200, 301}, BodyMatch: &match, TimeoutSeconds: 5,
		},
		{
			CheckID: 9, AppID: "chores", Name: "web", URL: "https://b.example/",
			ExpectedStatuses: []int{200}, TimeoutSeconds: 10,
		},
	}}
	recorder := getWatchdogTargets(watchdogTestToken, beats, "Bearer "+watchdogTestToken)
	if recorder.Code != http.StatusOK {
		testInstance.Fatalf("status = %d, want 200 (%s)", recorder.Code, recorder.Body.String())
	}
	if cache := recorder.Header().Get("Cache-Control"); !strings.Contains(cache, "no-store") {
		testInstance.Fatalf("Cache-Control = %q, want no-store", cache)
	}
	if len(beats.externalDeadlines) != 1 || !beats.externalDeadlines[0] {
		testInstance.Fatalf("store context deadlines = %v, want one call with a deadline", beats.externalDeadlines)
	}
	var decoded struct {
		Targets []map[string]any `json:"targets"`
	}
	if decodeErr := json.Unmarshal(recorder.Body.Bytes(), &decoded); decodeErr != nil {
		testInstance.Fatalf("decode: %v", decodeErr)
	}
	if len(decoded.Targets) != 2 {
		testInstance.Fatalf("targets = %d, want 2", len(decoded.Targets))
	}
	wantKeys := []string{"body_match", "display_label", "expected_statuses", "id", "label", "send_access_token", "timeout_seconds", "url"}
	for index, target := range decoded.Targets {
		gotKeys := make([]string, 0, len(target))
		for key := range target {
			gotKeys = append(gotKeys, key)
		}
		sort.Strings(gotKeys)
		if !reflect.DeepEqual(gotKeys, wantKeys) {
			testInstance.Fatalf("target %d keys = %v, want %v", index, gotKeys, wantKeys)
		}
	}
	if decoded.Targets[0]["id"] != "probe-4" || decoded.Targets[1]["id"] != "probe-9" {
		testInstance.Fatalf("ids = %v, %v", decoded.Targets[0]["id"], decoded.Targets[1]["id"])
	}
	if decoded.Targets[0]["label"] != "urls4irl/site" || decoded.Targets[0]["body_match"] != "ok" {
		testInstance.Fatalf("first target = %v", decoded.Targets[0])
	}
	if decoded.Targets[1]["body_match"] != nil {
		testInstance.Fatalf("body_match = %v, want null", decoded.Targets[1]["body_match"])
	}
}

// TestWatchdogTargetDisplayLabel: label stays app_id/name; display_label carries the stored check
// label when set and is always present (JSON null when unset).
func TestWatchdogTargetDisplayLabel(testInstance *testing.T) {
	label := "Outside view of the site"
	beats := &fakeHeartbeats{
		externalResult: []heartbeat.ExternalProbe{
			{CheckID: 9, AppID: "app", Name: "site", URL: "https://x.example/", TimeoutSeconds: 5, Label: &label},
			{CheckID: 10, AppID: "app", Name: "other", URL: "https://y.example/", TimeoutSeconds: 5},
		},
	}

	recorder := getWatchdogTargets(watchdogTestToken, beats, "Bearer "+watchdogTestToken)

	body := recorder.Body.String()
	if !strings.Contains(body, `"label":"app/site","display_label":"`+label+`","url"`) {
		testInstance.Fatalf("targets body = %s, want label app/site then display_label", body)
	}
	if !strings.Contains(body, `"label":"app/other","display_label":null,"url"`) {
		testInstance.Fatalf("targets body = %s, want display_label null for an unlabelled check", body)
	}
}

func TestWatchdogTargetsIDsMatchReportPatternAndNilStatusesAreEmpty(testInstance *testing.T) {
	beats := &fakeHeartbeats{externalResult: []heartbeat.ExternalProbe{
		{CheckID: 123456789, AppID: "a", Name: "b", URL: "https://x.example/", TimeoutSeconds: 5},
	}}
	recorder := getWatchdogTargets(watchdogTestToken, beats, "Bearer "+watchdogTestToken)
	var decoded struct {
		Targets []struct {
			ID               string `json:"id"`
			ExpectedStatuses []int  `json:"expected_statuses"`
		} `json:"targets"`
	}
	if decodeErr := json.Unmarshal(recorder.Body.Bytes(), &decoded); decodeErr != nil || len(decoded.Targets) != 1 {
		testInstance.Fatalf("decode: %v body %s", decodeErr, recorder.Body.String())
	}
	if !regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,62}$`).MatchString(decoded.Targets[0].ID) {
		testInstance.Fatalf("id %q does not match the report id pattern", decoded.Targets[0].ID)
	}
	if !strings.Contains(recorder.Body.String(), `"expected_statuses":[]`) {
		testInstance.Fatalf("nil statuses not rendered as []: %s", recorder.Body.String())
	}
}

func TestWatchdogTargetsEmptyListIsNotNull(testInstance *testing.T) {
	for _, list := range [][]heartbeat.ExternalProbe{nil, {}} {
		recorder := getWatchdogTargets(watchdogTestToken, &fakeHeartbeats{externalResult: list}, "Bearer "+watchdogTestToken)
		assertResponse(testInstance, recorder, http.StatusOK, `{"targets":[]}`+"\n")
	}
}

func TestWatchdogTargetsRejectsBadTokens(testInstance *testing.T) {
	testCases := []struct {
		name          string
		authorization string
		wantBody      string
	}{
		{name: "missing", wantBody: `{"error":"watchdog token required"}`},
		{name: "wrong", authorization: "Bearer wrong-token", wantBody: `{"error":"invalid watchdog token"}`},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			recorder := getWatchdogTargets(watchdogTestToken, &fakeHeartbeats{}, testCase.authorization)
			assertResponse(subTest, recorder, http.StatusUnauthorized, testCase.wantBody+"\n")
			if challenge := recorder.Header().Get("WWW-Authenticate"); challenge != "Bearer" {
				subTest.Fatalf("WWW-Authenticate = %q, want Bearer", challenge)
			}
		})
	}
}

func TestWatchdogTargetsUnavailable(testInstance *testing.T) {
	const want = `{"error":"watchdog reports unavailable"}` + "\n"
	testInstance.Run("token unset even with a matching header", func(subTest *testing.T) {
		recorder := getWatchdogTargets("", &fakeHeartbeats{}, "Bearer "+watchdogTestToken)
		assertResponse(subTest, recorder, http.StatusServiceUnavailable, want)
	})
	testInstance.Run("heartbeats nil", func(subTest *testing.T) {
		recorder := getWatchdogTargets(watchdogTestToken, nil, "Bearer "+watchdogTestToken)
		if recorder.Code != http.StatusServiceUnavailable {
			subTest.Fatalf("status = %d, want 503", recorder.Code)
		}
	})
}

func TestWatchdogTargetsStoreErrorDoesNotLeak(testInstance *testing.T) {
	var logs bytes.Buffer
	beats := &fakeHeartbeats{err: errors.New("pq: secret-detail")}
	recorder := serveWatchdog(nil, watchdogTestToken, beats, jsonLogger(&logs), watchdogRequest{
		method: http.MethodGet, path: watchdogTargetsPath, authorization: "Bearer " + watchdogTestToken,
	})
	assertResponse(testInstance, recorder, http.StatusInternalServerError, `{"error":"internal error"}`+"\n")
	if strings.Contains(recorder.Body.String(), "secret-detail") {
		testInstance.Fatalf("store error leaked into body: %s", recorder.Body.String())
	}
	if !strings.Contains(logs.String(), "secret-detail") || !strings.Contains(logs.String(), watchdogTargetsPath) {
		testInstance.Fatalf("log missing path/error: %s", logs.String())
	}
}

func TestWatchdogTargetsPostIsMethodNotAllowed(testInstance *testing.T) {
	recorder := serveWatchdog(nil, watchdogTestToken, &fakeHeartbeats{}, nil, watchdogRequest{
		method: http.MethodPost, path: watchdogTargetsPath, authorization: "Bearer " + watchdogTestToken,
	})
	if recorder.Code != http.StatusMethodNotAllowed {
		testInstance.Fatalf("status = %d, want 405", recorder.Code)
	}
}
