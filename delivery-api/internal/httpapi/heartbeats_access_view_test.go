package httpapi

import (
	"bytes"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/heartbeat"
)

const (
	allowlistedFieldTrue  = `"access_host_allowlisted":true`
	allowlistedFieldFalse = `"access_host_allowlisted":false`
)

// serveAdminHeartbeatsWithHosts is serveHeartbeats plus an AccessHosts dependency.
func serveAdminHeartbeatsWithHosts(
	fake Heartbeats, hosts AccessHosts, logger *slog.Logger, method, path, body string,
) *httptest.ResponseRecorder {
	server := NewServer(ServerConfig{
		Heartbeats:  fake,
		AccessHosts: hosts,
		AppIdentity: permissiveAppKeys(path, body),
		Logger:      logger,
		Now:         func() time.Time { return sampleNow },
	})
	request := httptest.NewRequest(method, path, strings.NewReader(body))
	authorizeAsApp(request)
	recorder := httptest.NewRecorder()
	server.Handler().ServeHTTP(recorder, request)
	return recorder
}

func probeCheckOn(rawURL string, external bool, hasToken bool) heartbeat.StoredCheck {
	check := sampleProbeCheck()
	check.Probe.Config.URL = rawURL
	check.Probe.Config.External = external
	check.Probe.HasAccessToken = hasToken
	return check
}

func TestAdminCheckViewAccessHostAllowlistedIsHostLevel(testInstance *testing.T) {
	testCases := []struct {
		name  string
		check heartbeat.StoredCheck
		want  bool
	}{
		{name: "external check", check: probeCheckOn("https://app.example.com/h", true, false), want: true},
		{name: "non-external check", check: probeCheckOn("https://app.example.com/h", false, false), want: true},
		{name: "own-token check", check: probeCheckOn("https://app.example.com/h", false, true), want: true},
		{name: "subdomain", check: probeCheckOn("https://sub.app.example.com/h", true, false), want: false},
		{name: "push check without probe", check: sampleCheck(), want: false},
	}
	hosts := &fakeAccessHosts{setHosts: []string{"app.example.com"}}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			recorder := serveAdminHeartbeatsWithHosts(
				&fakeHeartbeats{getResult: testCase.check}, hosts, nil, http.MethodGet, "/v1/admin/heartbeats/7", "")
			want := allowlistedFieldFalse
			if testCase.want {
				want = allowlistedFieldTrue
			}
			if recorder.Code != http.StatusOK || !strings.Contains(recorder.Body.String(), want) {
				subTest.Fatalf("status %d body %s, want %s", recorder.Code, recorder.Body.String(), want)
			}
		})
	}
}

func TestAdminCheckRoutesReportAccessHostAllowlisted(testInstance *testing.T) {
	routes := []heartbeatRoute{
		{name: "list", method: http.MethodGet, path: "/v1/admin/heartbeats"},
		{name: "create", method: http.MethodPost, path: "/v1/admin/heartbeats", body: validCreateCheckBody},
		{name: "get", method: http.MethodGet, path: "/v1/admin/heartbeats/7"},
		{name: "patch", method: http.MethodPatch, path: "/v1/admin/heartbeats/7", body: `{}`},
		{name: "pause", method: http.MethodPost, path: "/v1/admin/heartbeats/7/pause"},
		{name: "resume", method: http.MethodPost, path: "/v1/admin/heartbeats/7/resume"},
	}
	for _, route := range routes {
		for _, registered := range []bool{true, false} {
			testInstance.Run(fmt.Sprintf("%s registered=%v", route.name, registered), func(subTest *testing.T) {
				hosts := &fakeAccessHosts{}
				want := allowlistedFieldFalse
				if registered {
					hosts.setHosts = []string{"app.example.com"}
					want = allowlistedFieldTrue
				}
				fake := allResults(probeCheckOn("https://app.example.com/h", true, false))
				recorder := serveAdminHeartbeatsWithHosts(fake, hosts, nil, route.method, route.path, route.body)
				if recorder.Code >= http.StatusBadRequest || !strings.Contains(recorder.Body.String(), want) {
					subTest.Fatalf("registered=%v status %d body %s, want %s", registered, recorder.Code, recorder.Body.String(), want)
				}
				if hosts.setCalls != 1 {
					subTest.Fatalf("allowlist loads = %d, want 1", hosts.setCalls)
				}
			})
		}
	}
}

func TestAdminCheckListLoadsTheAllowlistOnce(testInstance *testing.T) {
	hosts := &fakeAccessHosts{setHosts: []string{"app.example.com"}}
	fake := &fakeHeartbeats{listResult: []heartbeat.StoredCheck{
		probeCheckOn("https://app.example.com/a", true, false),
		probeCheckOn("https://app.example.com/b", true, false),
		probeCheckOn("https://other.example.com/", true, false),
	}}
	recorder := serveAdminHeartbeatsWithHosts(fake, hosts, nil, http.MethodGet, "/v1/admin/heartbeats", "")
	if recorder.Code != http.StatusOK || hosts.setCalls != 1 {
		testInstance.Fatalf("status %d, allowlist loads = %d, want 200 and 1", recorder.Code, hosts.setCalls)
	}
	if strings.Count(recorder.Body.String(), allowlistedFieldTrue) != 2 || strings.Count(recorder.Body.String(), allowlistedFieldFalse) != 1 {
		testInstance.Fatalf("body = %s, want two true and one false", recorder.Body.String())
	}
}

func TestAdminCheckAllowlistReadErrorReportsFalse(testInstance *testing.T) {
	var logs bytes.Buffer
	hosts := &fakeAccessHosts{setHosts: []string{"app.example.com"}, setErr: errors.New("pq: allow-secret")}
	fake := allResults(probeCheckOn("https://app.example.com/h", true, false))
	recorder := serveAdminHeartbeatsWithHosts(fake, hosts, jsonLogger(&logs), http.MethodGet, "/v1/admin/heartbeats/7", "")
	if recorder.Code != http.StatusOK || !strings.Contains(recorder.Body.String(), allowlistedFieldFalse) {
		testInstance.Fatalf("status %d body %s, want 200 with false", recorder.Code, recorder.Body.String())
	}
	if !strings.Contains(logs.String(), "access host allowlist read failed") {
		testInstance.Fatalf("log missing line: %s", logs.String())
	}
}
