package httpapi

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/heartbeat"
)

// fakeAccessHosts is a scripted AccessHosts recording the raw values it receives.
type fakeAccessHosts struct {
	registerResult heartbeat.AccessHostSummary
	registerErr    error
	listResult     []heartbeat.AccessHostSummary
	listErr        error
	removeResult   int
	removeErr      error
	setHosts       []string
	setErr         error

	registered []string
	removed    []string
	setCalls   int
}

func (fake *fakeAccessHosts) RegisterAccessHost(_ context.Context, raw string) (heartbeat.AccessHostSummary, error) {
	fake.registered = append(fake.registered, raw)
	return fake.registerResult, fake.registerErr
}

func (fake *fakeAccessHosts) ListAccessHosts(context.Context) ([]heartbeat.AccessHostSummary, error) {
	return fake.listResult, fake.listErr
}

func (fake *fakeAccessHosts) RemoveAccessHost(_ context.Context, raw string) (int, error) {
	fake.removed = append(fake.removed, raw)
	return fake.removeResult, fake.removeErr
}

func (fake *fakeAccessHosts) AccessHostSet(context.Context) (heartbeat.AccessHostSet, error) {
	fake.setCalls++
	if fake.setErr != nil {
		return nil, fake.setErr
	}
	return heartbeat.NewAccessHostSet(fake.setHosts), nil
}

func serveAccessHosts(fake AccessHosts, logger *slog.Logger, method, path, body string) *httptest.ResponseRecorder {
	server := NewServer(ServerConfig{AccessHosts: fake, Logger: logger})
	request := httptest.NewRequest(method, path, strings.NewReader(body))
	recorder := httptest.NewRecorder()
	server.Handler().ServeHTTP(recorder, request)
	return recorder
}

func TestAccessHostsRegister(testInstance *testing.T) {
	fake := &fakeAccessHosts{registerResult: heartbeat.AccessHostSummary{Host: "app.example.com", ExternalCheckCount: 2}}
	recorder := serveAccessHosts(fake, nil, http.MethodPost, "/v1/admin/access-hosts", `{"host":"App.Example.com"}`)
	assertResponse(testInstance, recorder, http.StatusCreated, `{"host":"app.example.com","external_check_count":2}`+"\n")
	if got := recorder.Header().Get("Cache-Control"); got != "no-store" {
		testInstance.Fatalf("Cache-Control = %q, want no-store", got)
	}
	if len(fake.registered) != 1 || fake.registered[0] != "App.Example.com" {
		testInstance.Fatalf("service received %v", fake.registered)
	}
}

func TestAccessHostsRegisterErrors(testInstance *testing.T) {
	testCases := []struct {
		name       string
		body       string
		err        error
		wantStatus int
		wantBody   string
	}{
		{name: "validation message passes through", body: `{"host":"a:1"}`, err: &heartbeat.ValidationError{Message: "host must not include a port"},
			wantStatus: http.StatusBadRequest, wantBody: `{"error":"host must not include a port"}` + "\n"},
		{name: "wildcard", body: `{"host":"*.a.com"}`, err: &heartbeat.ValidationError{Message: "wildcard hosts are not allowed"},
			wantStatus: http.StatusBadRequest, wantBody: `{"error":"wildcard hosts are not allowed"}` + "\n"},
		{name: "unknown field", body: `{"host":"a.com","extra":1}`,
			wantStatus: http.StatusBadRequest, wantBody: `{"error":"` + errMsgInvalidJSONBody + `"}` + "\n"},
		{name: "missing body", body: ``,
			wantStatus: http.StatusBadRequest, wantBody: `{"error":"` + errMsgInvalidJSONBody + `"}` + "\n"},
		{name: "duplicate", body: `{"host":"a.com"}`, err: heartbeat.ErrAccessHostExists,
			wantStatus: http.StatusConflict, wantBody: `{"error":"access host already registered"}` + "\n"},
		{name: "unavailable", body: `{"host":"a.com"}`, err: heartbeat.ErrAccessHostsUnavailable,
			wantStatus: http.StatusServiceUnavailable, wantBody: `{"error":"access hosts unavailable"}` + "\n"},
		{name: "canceled", body: `{"host":"a.com"}`, err: context.Canceled,
			wantStatus: http.StatusInternalServerError, wantBody: `{"error":"internal error"}` + "\n"},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(testInstance *testing.T) {
			fake := &fakeAccessHosts{registerErr: testCase.err}
			recorder := serveAccessHosts(fake, nil, http.MethodPost, "/v1/admin/access-hosts", testCase.body)
			assertResponse(testInstance, recorder, testCase.wantStatus, testCase.wantBody)
		})
	}
}

func TestAccessHostsList(testInstance *testing.T) {
	fake := &fakeAccessHosts{listResult: []heartbeat.AccessHostSummary{{Host: "a.example.com", ExternalCheckCount: 1}, {Host: "b.example.com"}}}
	recorder := serveAccessHosts(fake, nil, http.MethodGet, "/v1/admin/access-hosts", "")
	assertResponse(testInstance, recorder, http.StatusOK,
		`{"hosts":[{"host":"a.example.com","external_check_count":1},{"host":"b.example.com","external_check_count":0}]}`+"\n")

	for _, empty := range [][]heartbeat.AccessHostSummary{nil, {}} {
		recorder = serveAccessHosts(&fakeAccessHosts{listResult: empty}, nil, http.MethodGet, "/v1/admin/access-hosts", "")
		assertResponse(testInstance, recorder, http.StatusOK, `{"hosts":[]}`+"\n")
	}
}

func TestAccessHostsRemove(testInstance *testing.T) {
	fake := &fakeAccessHosts{removeResult: 3}
	recorder := serveAccessHosts(fake, nil, http.MethodDelete, "/v1/admin/access-hosts/App.Example.com.", "")
	assertResponse(testInstance, recorder, http.StatusOK, `{"removed":true,"affected_external_checks":3}`+"\n")
	if len(fake.removed) != 1 || fake.removed[0] != "App.Example.com." {
		testInstance.Fatalf("service received %v, want the raw path value", fake.removed)
	}
}

func TestAccessHostsRemoveNotFound(testInstance *testing.T) {
	// The service answers ErrAccessHostNotFound for an absent host and for any
	// invalid form; the route must pass every shape through and answer 404.
	for _, path := range []string{
		"/v1/admin/access-hosts/absent.example.com",
		"/v1/admin/access-hosts/a.example:8443",
		"/v1/admin/access-hosts/a%2Fb",
		"/v1/admin/access-hosts/.example",
	} {
		testInstance.Run(path, func(testInstance *testing.T) {
			fake := &fakeAccessHosts{removeErr: heartbeat.ErrAccessHostNotFound}
			recorder := serveAccessHosts(fake, nil, http.MethodDelete, path, "")
			assertResponse(testInstance, recorder, http.StatusNotFound, `{"error":"access host not found"}`+"\n")
			if len(fake.removed) != 1 {
				testInstance.Fatalf("service calls = %v, want exactly one", fake.removed)
			}
		})
	}
}

func TestAccessHostsRemoveValidationErrorIsNotFound(testInstance *testing.T) {
	fake := &fakeAccessHosts{removeErr: &heartbeat.ValidationError{Message: "host must not include a port"}}
	recorder := serveAccessHosts(fake, nil, http.MethodDelete, "/v1/admin/access-hosts/a.example:8443", "")
	assertResponse(testInstance, recorder, http.StatusNotFound, `{"error":"access host not found"}`+"\n")
}

func TestAccessHostsRemoveNoAffectedChecks(testInstance *testing.T) {
	recorder := serveAccessHosts(&fakeAccessHosts{}, nil, http.MethodDelete, "/v1/admin/access-hosts/a.example.com", "")
	assertResponse(testInstance, recorder, http.StatusOK, `{"removed":true,"affected_external_checks":0}`+"\n")
	if got := recorder.Header().Get("Cache-Control"); got != "no-store" {
		testInstance.Fatalf("Cache-Control = %q, want no-store", got)
	}
}

func TestAccessHostsDeadlineExceededIs500(testInstance *testing.T) {
	fake := &fakeAccessHosts{listErr: context.DeadlineExceeded}
	recorder := serveAccessHosts(fake, nil, http.MethodGet, "/v1/admin/access-hosts", "")
	assertResponse(testInstance, recorder, http.StatusInternalServerError, `{"error":"internal error"}`+"\n")
}

func TestAccessHostsDecodeFailureSkipsService(testInstance *testing.T) {
	for _, body := range []string{`{"host":"a.com","extra":1}`, ``} {
		fake := &fakeAccessHosts{}
		serveAccessHosts(fake, nil, http.MethodPost, "/v1/admin/access-hosts", body)
		if len(fake.registered) != 0 {
			testInstance.Fatalf("service called for body %q: %v", body, fake.registered)
		}
	}
}

func TestAccessHostsRemoveEmptySegment(testInstance *testing.T) {
	fake := &fakeAccessHosts{}
	recorder := serveAccessHosts(fake, nil, http.MethodDelete, "/v1/admin/access-hosts/", "")
	if recorder.Code != http.StatusNotFound {
		testInstance.Fatalf("status = %d, want 404; body = %s", recorder.Code, recorder.Body.String())
	}
	if len(fake.removed) != 0 {
		testInstance.Fatalf("service was called: %v", fake.removed)
	}
}

func TestAccessHostsUnavailableWhenNil(testInstance *testing.T) {
	for _, route := range []struct{ method, path, body string }{
		{http.MethodPost, "/v1/admin/access-hosts", `{"host":"a.example.com"}`},
		{http.MethodGet, "/v1/admin/access-hosts", ""},
		{http.MethodDelete, "/v1/admin/access-hosts/a.example.com", ""},
	} {
		testInstance.Run(route.method, func(testInstance *testing.T) {
			recorder := serveAccessHosts(nil, nil, route.method, route.path, route.body)
			assertResponse(testInstance, recorder, http.StatusServiceUnavailable, `{"error":"access hosts unavailable"}`+"\n")
			if got := recorder.Header().Get("Cache-Control"); got != "no-store" {
				testInstance.Fatalf("Cache-Control = %q, want no-store", got)
			}
		})
	}
}

func TestAccessHostsStoreErrorDoesNotLeak(testInstance *testing.T) {
	const secretText = "pq: password authentication failed for user hunter2"
	for _, route := range []struct{ method, path, body string }{
		{http.MethodPost, "/v1/admin/access-hosts", `{"host":"a.example.com"}`},
		{http.MethodGet, "/v1/admin/access-hosts", ""},
		{http.MethodDelete, "/v1/admin/access-hosts/a.example.com", ""},
	} {
		var logBuffer bytes.Buffer
		logger := slog.New(slog.NewTextHandler(&logBuffer, nil))
		failure := errors.New(secretText)
		fake := &fakeAccessHosts{registerErr: failure, listErr: failure, removeErr: failure}
		recorder := serveAccessHosts(fake, logger, route.method, route.path, route.body)
		assertResponse(testInstance, recorder, http.StatusInternalServerError, `{"error":"internal error"}`+"\n")
		if strings.Contains(recorder.Body.String(), "hunter2") {
			testInstance.Fatalf("%s leaked the store error", route.method)
		}
		if !strings.Contains(logBuffer.String(), "access host service error") {
			testInstance.Fatalf("%s store error was not logged: %s", route.method, logBuffer.String())
		}
	}
}

func TestLoadAccessHostSetNilIsEmpty(testInstance *testing.T) {
	server := NewServer(ServerConfig{})
	set, err := server.loadAccessHostSet(context.Background())
	if err != nil || set.Matches("https://a.example.com/") {
		testInstance.Fatalf("set = %v, err = %v, want empty and nil", set, err)
	}
}
