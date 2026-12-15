package httpapi

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/heartbeat"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/watchdogreport"
)

var _ WatchdogReports = (*watchdogreport.PGStore)(nil)

const (
	watchdogTestToken = "watchdog-test-token-0123456789abcdef0123456789"
	watchdogRunAt     = "2026-11-29T18:35:00Z"
	validWatchdogBody = `{"run_at":"` + watchdogRunAt + `","targets":[` +
		`{"id":"delivery-api","ok":true,"detail":null,"http_status":200,"duration_ms":142}]}`
)

var watchdogNow = time.Date(2026, 11, 29, 18, 35, 3, 0, time.UTC)

// fakeWatchdogReports is a scripted WatchdogReports that records every call.
type fakeWatchdogReports struct {
	stored     bool
	saveErr    error
	latest     watchdogreport.Report
	found      bool
	latestErr  error
	saveCalls  []watchdogreport.Submission
	latestCall int
}

func (fake *fakeWatchdogReports) Save(_ context.Context, submission watchdogreport.Submission) (bool, error) {
	fake.saveCalls = append(fake.saveCalls, submission)
	return fake.stored, fake.saveErr
}

func (fake *fakeWatchdogReports) Latest(context.Context) (watchdogreport.Report, bool, error) {
	fake.latestCall++
	return fake.latest, fake.found, fake.latestErr
}

// watchdogRequest describes one request to serveWatchdog.
type watchdogRequest struct {
	method        string
	path          string
	body          string
	authorization string
	accessHosts   AccessHosts
}

// serveWatchdog builds a Server on a fixed clock and sends one request. A nil store stays an untyped nil.
func serveWatchdog(
	store WatchdogReports, token string, beats Heartbeats, logger *slog.Logger, request watchdogRequest,
) *httptest.ResponseRecorder {
	server := NewServer(ServerConfig{
		WatchdogReports:     store,
		WatchdogReportToken: token,
		Heartbeats:          beats,
		AccessHosts:         request.accessHosts,
		Logger:              logger,
		Now:                 func() time.Time { return watchdogNow },
	})
	httpRequest := httptest.NewRequest(request.method, request.path, strings.NewReader(request.body))
	if request.authorization != "" {
		httpRequest.Header.Set("Authorization", request.authorization)
	}
	recorder := httptest.NewRecorder()
	server.Handler().ServeHTTP(recorder, httpRequest)
	return recorder
}

func postWatchdog(store WatchdogReports, token string, beats Heartbeats, body string) *httptest.ResponseRecorder {
	return serveWatchdog(store, token, beats, nil, watchdogRequest{
		method: http.MethodPost, path: "/v1/watchdog/report", body: body, authorization: "Bearer " + watchdogTestToken,
	})
}

func sha256Hex(value string) string {
	digest := sha256.Sum256([]byte(value))
	return hex.EncodeToString(digest[:])
}

func jsonLogger(buffer *bytes.Buffer) *slog.Logger {
	return slog.New(slog.NewJSONHandler(buffer, &slog.HandlerOptions{Level: slog.LevelDebug}))
}

func TestWatchdogReportUnavailableWhenStoreOrTokenUnset(testInstance *testing.T) {
	const want = `{"error":"watchdog reports unavailable"}` + "\n"
	testInstance.Run("store nil", func(subTest *testing.T) {
		recorder := postWatchdog(nil, watchdogTestToken, nil, validWatchdogBody)
		assertResponse(subTest, recorder, http.StatusServiceUnavailable, want)
	})
	testInstance.Run("token unset even with a matching header", func(subTest *testing.T) {
		store := &fakeWatchdogReports{stored: true}
		recorder := postWatchdog(store, "", nil, validWatchdogBody)
		assertResponse(subTest, recorder, http.StatusServiceUnavailable, want)
		if len(store.saveCalls) != 0 {
			subTest.Fatalf("saved %d reports with no token configured", len(store.saveCalls))
		}
	})
	testInstance.Run("admin read with store nil", func(subTest *testing.T) {
		recorder := serveWatchdog(nil, "", nil, nil, watchdogRequest{method: http.MethodGet, path: "/v1/admin/watchdog"})
		assertResponse(subTest, recorder, http.StatusServiceUnavailable, want)
	})
}

func TestWatchdogReportRejectsBadTokens(testInstance *testing.T) {
	testCases := []struct {
		name          string
		authorization string
		wantBody      string
	}{
		{name: "no header", wantBody: `{"error":"watchdog token required"}`},
		{name: "basic scheme", authorization: "Basic " + watchdogTestToken, wantBody: `{"error":"watchdog token required"}`},
		{name: "bare token", authorization: watchdogTestToken, wantBody: `{"error":"watchdog token required"}`},
		{name: "bearer with no value", authorization: "Bearer", wantBody: `{"error":"watchdog token required"}`},
		{name: "wrong token", authorization: "Bearer wrong-token", wantBody: `{"error":"invalid watchdog token"}`},
		{name: "longer wrong token", authorization: "Bearer " + watchdogTestToken + "x", wantBody: `{"error":"invalid watchdog token"}`},
		{name: "empty bearer", authorization: "Bearer ", wantBody: `{"error":"invalid watchdog token"}`},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			store := &fakeWatchdogReports{stored: true}
			beats := &fakeHeartbeats{}
			recorder := serveWatchdog(store, watchdogTestToken, beats, nil, watchdogRequest{
				method: http.MethodPost, path: "/v1/watchdog/report", body: validWatchdogBody, authorization: testCase.authorization,
			})
			assertResponse(subTest, recorder, http.StatusUnauthorized, testCase.wantBody+"\n")
			if challenge := recorder.Header().Get("WWW-Authenticate"); challenge != "Bearer" {
				subTest.Fatalf("WWW-Authenticate = %q, want Bearer", challenge)
			}
			if len(store.saveCalls) != 0 || len(beats.pingCalls) != 0 {
				subTest.Fatalf("saved %d, pinged %d for a rejected token", len(store.saveCalls), len(beats.pingCalls))
			}
		})
	}
}

func TestWatchdogReportAcceptsLowercaseBearerScheme(testInstance *testing.T) {
	store := &fakeWatchdogReports{stored: true}
	recorder := serveWatchdog(store, watchdogTestToken, nil, nil, watchdogRequest{
		method: http.MethodPost, path: "/v1/watchdog/report", body: validWatchdogBody, authorization: "bearer " + watchdogTestToken,
	})
	assertResponse(testInstance, recorder, http.StatusOK, `{"stored":true}`+"\n")
}

func TestWatchdogReportBodyErrors(testInstance *testing.T) {
	oversized := `{"run_at":"` + watchdogRunAt + `","targets":[{"id":"a","ok":true,"detail":"` + strings.Repeat("x", 17<<10) + `"}]}`
	target := func(fields string) string {
		return `{"run_at":"` + watchdogRunAt + `","targets":[{` + fields + `}]}`
	}
	testCases := []struct {
		name       string
		body       string
		wantStatus int
		wantBody   string
	}{
		{name: "oversized", body: oversized, wantStatus: http.StatusRequestEntityTooLarge, wantBody: `{"error":"request body too large"}`},
		{name: "unknown field", body: `{"run_at":"` + watchdogRunAt + `","targets":[],"extra":1}`, wantStatus: http.StatusBadRequest, wantBody: `{"error":"invalid JSON body"}`},
		{name: "unknown target field", body: target(`"id":"a","ok":true,"extra":1`), wantStatus: http.StatusBadRequest, wantBody: `{"error":"invalid JSON body"}`},
		{name: "not json", body: `nope`, wantStatus: http.StatusBadRequest, wantBody: `{"error":"invalid JSON body"}`},
		{name: "missing run_at", body: `{"targets":[{"id":"a","ok":true}]}`, wantStatus: http.StatusBadRequest, wantBody: `{"error":"run_at is required"}`},
		{name: "bad run_at", body: `{"run_at":"yesterday","targets":[{"id":"a","ok":true}]}`, wantStatus: http.StatusBadRequest, wantBody: `{"error":"run_at must be an RFC3339 timestamp"}`},
		{name: "run_at in the future", body: `{"run_at":"2026-11-29T18:41:00Z","targets":[{"id":"a","ok":true}]}`, wantStatus: http.StatusBadRequest, wantBody: `{"error":"run_at is too far in the future"}`},
		{name: "run_at year 0000", body: `{"run_at":"0000-01-01T00:00:00Z","targets":[{"id":"a","ok":true}]}`, wantStatus: http.StatusBadRequest, wantBody: `{"error":"run_at is too far in the past"}`},
		{name: "17 targets", body: `{"run_at":"` + watchdogRunAt + `","targets":[` + strings.Repeat(`{"id":"a","ok":true},`, 16) + `{"id":"a","ok":true}]}`, wantStatus: http.StatusBadRequest, wantBody: `{"error":"targets must have 1 to 16 entries"}`},
		{name: "detail 501 multi-byte runes", body: target(`"id":"a","ok":true,"detail":"` + strings.Repeat("é", 501) + `"`), wantStatus: http.StatusBadRequest, wantBody: `{"error":"detail must be at most 500 characters"}`},
		{name: "http_status 600", body: target(`"id":"a","ok":true,"http_status":600`), wantStatus: http.StatusBadRequest, wantBody: `{"error":"http_status must be 100 to 599"}`},
		{name: "duration_ms 600001", body: target(`"id":"a","ok":true,"duration_ms":600001`), wantStatus: http.StatusBadRequest, wantBody: `{"error":"duration_ms must be 0 to 600000"}`},
		{name: "no targets", body: `{"run_at":"` + watchdogRunAt + `","targets":[]}`, wantStatus: http.StatusBadRequest, wantBody: `{"error":"targets must have 1 to 16 entries"}`},
		{name: "bad id", body: target(`"id":"Bad_ID","ok":true`), wantStatus: http.StatusBadRequest, wantBody: `{"error":"target id is invalid"}`},
		{
			name:       "duplicate id",
			body:       `{"run_at":"` + watchdogRunAt + `","targets":[{"id":"a","ok":true},{"id":"a","ok":false}]}`,
			wantStatus: http.StatusBadRequest, wantBody: `{"error":"target id \"a\" is duplicated"}`,
		},
		{name: "detail too long", body: target(`"id":"a","ok":true,"detail":"` + strings.Repeat("x", 501) + `"`), wantStatus: http.StatusBadRequest, wantBody: `{"error":"detail must be at most 500 characters"}`},
		{name: "detail with NUL", body: target(`"id":"a","ok":true,"detail":"a\u0000b"`), wantStatus: http.StatusBadRequest, wantBody: `{"error":"detail must not contain NUL"}`},
		{name: "bad http_status", body: target(`"id":"a","ok":true,"http_status":99`), wantStatus: http.StatusBadRequest, wantBody: `{"error":"http_status must be 100 to 599"}`},
		{name: "bad duration_ms", body: target(`"id":"a","ok":true,"duration_ms":-1`), wantStatus: http.StatusBadRequest, wantBody: `{"error":"duration_ms must be 0 to 600000"}`},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			store := &fakeWatchdogReports{stored: true}
			beats := &fakeHeartbeats{}
			recorder := postWatchdog(store, watchdogTestToken, beats, testCase.body)
			assertResponse(subTest, recorder, testCase.wantStatus, testCase.wantBody+"\n")
			if len(store.saveCalls) != 0 || len(beats.pingCalls) != 0 {
				subTest.Fatalf("saved %d, pinged %d after a %d", len(store.saveCalls), len(beats.pingCalls), testCase.wantStatus)
			}
		})
	}
}

func TestWatchdogReportMissingOK(testInstance *testing.T) {
	store := &fakeWatchdogReports{stored: true}
	beats := &fakeHeartbeats{}
	body := `{"run_at":"` + watchdogRunAt + `","targets":[{"id":"delivery-api","detail":null,"http_status":200,"duration_ms":1}]}`
	recorder := postWatchdog(store, watchdogTestToken, beats, body)
	assertResponse(testInstance, recorder, http.StatusBadRequest, `{"error":"ok is required"}`+"\n")
	if len(store.saveCalls) != 0 || len(beats.pingCalls) != 0 {
		testInstance.Fatalf("saved %d, pinged %d for a target with no ok", len(store.saveCalls), len(beats.pingCalls))
	}
}

func TestWatchdogReportStoresAndSetsSensitiveHeaders(testInstance *testing.T) {
	store := &fakeWatchdogReports{stored: true}
	recorder := postWatchdog(store, watchdogTestToken, nil, validWatchdogBody)
	assertResponse(testInstance, recorder, http.StatusOK, `{"stored":true}`+"\n")
	if cacheControl := recorder.Header().Get("Cache-Control"); cacheControl != "no-store" {
		testInstance.Fatalf("Cache-Control = %q, want no-store", cacheControl)
	}
	if nosniff := recorder.Header().Get("X-Content-Type-Options"); nosniff != "nosniff" {
		testInstance.Fatalf("X-Content-Type-Options = %q, want nosniff", nosniff)
	}
	if len(store.saveCalls) != 1 {
		testInstance.Fatalf("save calls = %d, want 1", len(store.saveCalls))
	}
	saved := store.saveCalls[0]
	wantRunAt := time.Date(2026, 11, 29, 18, 35, 0, 0, time.UTC)
	if !saved.RunAt.Equal(wantRunAt) || len(saved.Targets) != 1 || saved.Targets[0].ID != "delivery-api" || !saved.Targets[0].OK {
		testInstance.Fatalf("saved submission = %+v", saved)
	}
	if saved.Targets[0].HTTPStatus == nil || *saved.Targets[0].HTTPStatus != 200 {
		testInstance.Fatalf("saved http_status = %v, want 200", saved.Targets[0].HTTPStatus)
	}
}

func TestWatchdogReportAcceptsDetailOf500MultiByteRunes(testInstance *testing.T) {
	store := &fakeWatchdogReports{stored: true}
	body := `{"run_at":"` + watchdogRunAt + `","targets":[{"id":"a","ok":false,"detail":"` + strings.Repeat("é", 500) + `"}]}`
	recorder := postWatchdog(store, watchdogTestToken, nil, body)
	assertResponse(testInstance, recorder, http.StatusOK, `{"stored":true}`+"\n")
}

func TestWatchdogReportErrorResponsesAreSensitive(testInstance *testing.T) {
	testCases := []struct {
		name          string
		store         WatchdogReports
		token         string
		authorization string
		body          string
	}{
		{name: "store nil", store: nil, token: watchdogTestToken, authorization: "Bearer " + watchdogTestToken, body: validWatchdogBody},
		{name: "token unset", store: &fakeWatchdogReports{}, token: "", authorization: "Bearer " + watchdogTestToken, body: validWatchdogBody},
		{name: "unauthorized", store: &fakeWatchdogReports{}, token: watchdogTestToken, body: validWatchdogBody},
		{name: "bad body", store: &fakeWatchdogReports{}, token: watchdogTestToken, authorization: "Bearer " + watchdogTestToken, body: `nope`},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			recorder := serveWatchdog(testCase.store, testCase.token, nil, nil, watchdogRequest{
				method: http.MethodPost, path: "/v1/watchdog/report", body: testCase.body, authorization: testCase.authorization,
			})
			if recorder.Code < 400 {
				subTest.Fatalf("status = %d, want an error", recorder.Code)
			}
			if cacheControl := recorder.Header().Get("Cache-Control"); cacheControl != "no-store" {
				subTest.Fatalf("Cache-Control = %q, want no-store", cacheControl)
			}
			if nosniff := recorder.Header().Get("X-Content-Type-Options"); nosniff != "nosniff" {
				subTest.Fatalf("X-Content-Type-Options = %q, want nosniff", nosniff)
			}
		})
	}
}

// ctxRecordingHeartbeats records the context its Ping receives.
type ctxRecordingHeartbeats struct {
	fakeHeartbeats
	pingCtx context.Context
}

func (recording *ctxRecordingHeartbeats) Ping(ctx context.Context, appID string, name string) (heartbeat.StoredCheck, error) {
	recording.pingCtx = ctx
	return recording.fakeHeartbeats.Ping(ctx, appID, name)
}

func TestWatchdogReportPingHasADeadlineAndSurvivesRequestCancellation(testInstance *testing.T) {
	recording := &ctxRecordingHeartbeats{}
	server := NewServer(ServerConfig{
		WatchdogReports:     &fakeWatchdogReports{stored: true},
		WatchdogReportToken: watchdogTestToken,
		Heartbeats:          recording,
		Now:                 func() time.Time { return watchdogNow },
	})
	requestCtx, cancelRequest := context.WithCancel(context.Background())
	cancelRequest()
	request := httptest.NewRequest(http.MethodPost, "/v1/watchdog/report", strings.NewReader(validWatchdogBody)).WithContext(requestCtx)
	request.Header.Set("Authorization", "Bearer "+watchdogTestToken)
	recorder := httptest.NewRecorder()
	server.Handler().ServeHTTP(recorder, request)
	assertResponse(testInstance, recorder, http.StatusOK, `{"stored":true}`+"\n")
	if recording.pingCtx == nil {
		testInstance.Fatal("heartbeat was not pinged")
	}
	deadline, hasDeadline := recording.pingCtx.Deadline()
	if !hasDeadline || time.Until(deadline) > watchdogPingTimeout {
		testInstance.Fatalf("ping deadline = %v (set %v), want one within %v", deadline, hasDeadline, watchdogPingTimeout)
	}
}

func TestWatchdogReportAcceptsOKFalse(testInstance *testing.T) {
	store := &fakeWatchdogReports{stored: true}
	body := `{"run_at":"` + watchdogRunAt + `","targets":[{"id":"ntfy","ok":false,"detail":"timeout"}]}`
	recorder := postWatchdog(store, watchdogTestToken, nil, body)
	assertResponse(testInstance, recorder, http.StatusOK, `{"stored":true}`+"\n")
	if len(store.saveCalls) != 1 || store.saveCalls[0].Targets[0].OK {
		testInstance.Fatalf("saved = %+v, want one target with ok=false", store.saveCalls)
	}
}

func TestWatchdogReportPassesStoredFalseThroughWithoutPing(testInstance *testing.T) {
	store := &fakeWatchdogReports{stored: false}
	beats := &fakeHeartbeats{}
	recorder := postWatchdog(store, watchdogTestToken, beats, validWatchdogBody)
	assertResponse(testInstance, recorder, http.StatusOK, `{"stored":false}`+"\n")
	if len(beats.pingCalls) != 0 {
		testInstance.Fatalf("pinged %d times for stored:false, want 0", len(beats.pingCalls))
	}
}

func TestWatchdogReportSaveErrorIsGeneric500WithoutPing(testInstance *testing.T) {
	store := &fakeWatchdogReports{saveErr: errors.New("db exploded: SECRET-DSN")}
	beats := &fakeHeartbeats{}
	var logs bytes.Buffer
	recorder := serveWatchdog(store, watchdogTestToken, beats, jsonLogger(&logs), watchdogRequest{
		method: http.MethodPost, path: "/v1/watchdog/report", body: validWatchdogBody, authorization: "Bearer " + watchdogTestToken,
	})
	assertResponse(testInstance, recorder, http.StatusInternalServerError, `{"error":"internal error"}`+"\n")
	if len(beats.pingCalls) != 0 {
		testInstance.Fatalf("pinged %d times after a save error, want 0", len(beats.pingCalls))
	}
	if !strings.Contains(logs.String(), "db exploded") {
		testInstance.Fatalf("save error not logged: %s", logs.String())
	}
}

func TestWatchdogReportPingsTheHeartbeatOnceWhenStored(testInstance *testing.T) {
	store := &fakeWatchdogReports{stored: true}
	beats := &fakeHeartbeats{}
	recorder := postWatchdog(store, watchdogTestToken, beats, validWatchdogBody)
	assertResponse(testInstance, recorder, http.StatusOK, `{"stored":true}`+"\n")
	if len(beats.pingCalls) != 1 || beats.pingCalls[0] != (pingCall{appID: "notifs_ops", name: "watchdog_report"}) {
		testInstance.Fatalf("ping calls = %+v, want one notifs_ops/watchdog_report", beats.pingCalls)
	}
}

func TestWatchdogReportPingOutcomeNeverChangesTheResponse(testInstance *testing.T) {
	testCases := []struct {
		name    string
		beats   Heartbeats
		wantLog string
	}{
		{name: "ping error", beats: &fakeHeartbeats{err: errors.New("ping exploded")}, wantLog: "ping exploded"},
		{name: "check not found", beats: &fakeHeartbeats{err: heartbeat.ErrCheckNotFound}, wantLog: "watchdog report heartbeat check missing"},
		{name: "deadline exceeded", beats: &fakeHeartbeats{err: context.DeadlineExceeded}, wantLog: "ping failed"},
		{name: "nil heartbeats", beats: nil, wantLog: "skipped"},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			var logs bytes.Buffer
			recorder := serveWatchdog(&fakeWatchdogReports{stored: true}, watchdogTestToken, testCase.beats, jsonLogger(&logs), watchdogRequest{
				method: http.MethodPost, path: "/v1/watchdog/report", body: validWatchdogBody, authorization: "Bearer " + watchdogTestToken,
			})
			assertResponse(subTest, recorder, http.StatusOK, `{"stored":true}`+"\n")
			if !strings.Contains(logs.String(), testCase.wantLog) {
				subTest.Fatalf("log %q lacks %q", logs.String(), testCase.wantLog)
			}
		})
	}
}

func TestWatchdogReportMissingCheckWarnIsLoggedOncePerProcess(testInstance *testing.T) {
	var logs bytes.Buffer
	server := NewServer(ServerConfig{
		WatchdogReports:     &fakeWatchdogReports{stored: true},
		WatchdogReportToken: watchdogTestToken,
		Heartbeats:          &fakeHeartbeats{err: heartbeat.ErrCheckNotFound},
		Logger:              jsonLogger(&logs),
		Now:                 func() time.Time { return watchdogNow },
	})
	for range 3 {
		request := httptest.NewRequest(http.MethodPost, "/v1/watchdog/report", strings.NewReader(validWatchdogBody))
		request.Header.Set("Authorization", "Bearer "+watchdogTestToken)
		recorder := httptest.NewRecorder()
		server.Handler().ServeHTTP(recorder, request)
		if recorder.Code != http.StatusOK {
			testInstance.Fatalf("status = %d, want 200", recorder.Code)
		}
	}
	if count := strings.Count(logs.String(), "watchdog report heartbeat check missing"); count != 1 {
		testInstance.Fatalf("missing-check Warn logged %d times, want 1", count)
	}
}

func TestWatchdogReportUnsetTokenWarnIsLoggedOncePerProcess(testInstance *testing.T) {
	var logs bytes.Buffer
	server := NewServer(ServerConfig{
		WatchdogReports: &fakeWatchdogReports{stored: true},
		Logger:          jsonLogger(&logs),
		Now:             func() time.Time { return watchdogNow },
	})
	for range 2 {
		request := httptest.NewRequest(http.MethodPost, "/v1/watchdog/report", strings.NewReader(validWatchdogBody))
		request.Header.Set("Authorization", "Bearer "+watchdogTestToken)
		recorder := httptest.NewRecorder()
		server.Handler().ServeHTTP(recorder, request)
		if recorder.Code != http.StatusServiceUnavailable {
			testInstance.Fatalf("status = %d, want 503", recorder.Code)
		}
	}
	if count := strings.Count(logs.String(), "watchdog report token not configured"); count != 1 {
		testInstance.Fatalf("unset-token Warn logged %d times, want 1", count)
	}
}

func TestWatchdogReportNeverLogsTheToken(testInstance *testing.T) {
	var logs bytes.Buffer
	store := &fakeWatchdogReports{saveErr: errors.New("boom")}
	beats := &fakeHeartbeats{err: errors.New("ping boom")}
	logger := jsonLogger(&logs)
	for _, authorization := range []string{"", "Bearer " + watchdogTestToken, "Bearer " + watchdogTestToken + "-wrong", "Bearer " + watchdogTestToken[:10]} {
		serveWatchdog(store, watchdogTestToken, beats, logger, watchdogRequest{
			method: http.MethodPost, path: "/v1/watchdog/report", body: validWatchdogBody, authorization: authorization,
		})
	}
	serveWatchdog(store, "", beats, logger, watchdogRequest{
		method: http.MethodPost, path: "/v1/watchdog/report", body: validWatchdogBody, authorization: "Bearer " + watchdogTestToken,
	})
	output := logs.String()
	if strings.Contains(output, watchdogTestToken) {
		testInstance.Fatalf("a log line contains the token: %s", output)
	}
	if digest := sha256Hex(watchdogTestToken); strings.Contains(output, digest) {
		testInstance.Fatalf("a log line contains the token digest: %s", output)
	}
}

func TestWatchdogStatus(testInstance *testing.T) {
	reportedAt := time.Date(2026, 11, 29, 18, 35, 3, 0, time.UTC)
	runAt := time.Date(2026, 11, 29, 18, 35, 0, 0, time.UTC)
	detail := "boom"
	status := 200
	duration := 142
	report := watchdogreport.Report{
		RunAt: runAt, ReportedAt: reportedAt,
		Targets: []watchdogreport.TargetResult{
			{ID: "delivery-api", OK: true, HTTPStatus: &status, DurationMS: &duration},
			{ID: "ntfy", OK: false, Detail: &detail},
		},
	}
	const targetsJSON = `[{"id":"delivery-api","ok":true,"detail":null,"http_status":200,"duration_ms":142},` +
		`{"id":"ntfy","ok":false,"detail":"boom","http_status":null,"duration_ms":null}]`
	testCases := []struct {
		name     string
		store    *fakeWatchdogReports
		wantBody string
	}{
		{
			name:     "never reported",
			store:    &fakeWatchdogReports{},
			wantBody: `{"reported_at":null,"run_at":null,"stale":true,"stale_after_seconds":900,"targets":[]}`,
		},
		{
			name:     "fresh",
			store:    &fakeWatchdogReports{found: true, latest: report},
			wantBody: `{"reported_at":"2026-11-29T18:35:03Z","run_at":"2026-11-29T18:35:00Z","stale":false,"stale_after_seconds":900,"targets":` + targetsJSON + `}`,
		},
		{
			name: "exactly 15 minutes old is not stale yet", store: &fakeWatchdogReports{found: true, latest: withReportedAt(report, watchdogNow.Add(-15*time.Minute))},
			wantBody: `{"reported_at":"2026-11-29T18:20:03Z","run_at":"2026-11-29T18:35:00Z","stale":false,"stale_after_seconds":900,"targets":` + targetsJSON + `}`,
		},
		{
			name: "15 minutes and a second old is stale", store: &fakeWatchdogReports{found: true, latest: withReportedAt(report, watchdogNow.Add(-15*time.Minute-time.Second))},
			wantBody: `{"reported_at":"2026-11-29T18:20:02Z","run_at":"2026-11-29T18:35:00Z","stale":true,"stale_after_seconds":900,"targets":` + targetsJSON + `}`,
		},
		{
			name:     "empty targets from the store render as an empty list",
			store:    &fakeWatchdogReports{found: true, latest: watchdogreport.Report{RunAt: runAt, ReportedAt: reportedAt, Targets: []watchdogreport.TargetResult{}}},
			wantBody: `{"reported_at":"2026-11-29T18:35:03Z","run_at":"2026-11-29T18:35:00Z","stale":false,"stale_after_seconds":900,"targets":[]}`,
		},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			// The admin read needs no token configuration.
			recorder := serveWatchdog(testCase.store, "", nil, nil, watchdogRequest{method: http.MethodGet, path: "/v1/admin/watchdog"})
			assertResponse(subTest, recorder, http.StatusOK, testCase.wantBody+"\n")
			if cacheControl := recorder.Header().Get("Cache-Control"); cacheControl != "no-store" {
				subTest.Fatalf("Cache-Control = %q, want no-store", cacheControl)
			}
		})
	}
}

func withReportedAt(report watchdogreport.Report, reportedAt time.Time) watchdogreport.Report {
	report.ReportedAt = reportedAt
	return report
}

func TestWatchdogStatusStoreErrorIsGeneric500(testInstance *testing.T) {
	var logs bytes.Buffer
	store := &fakeWatchdogReports{latestErr: errors.New("db exploded")}
	recorder := serveWatchdog(store, "", nil, jsonLogger(&logs), watchdogRequest{method: http.MethodGet, path: "/v1/admin/watchdog"})
	assertResponse(testInstance, recorder, http.StatusInternalServerError, `{"error":"internal error"}`+"\n")
	if !strings.Contains(logs.String(), "db exploded") {
		testInstance.Fatalf("store error not logged: %s", logs.String())
	}
}

func TestWatchdogRoutesRejectWrongMethods(testInstance *testing.T) {
	testCases := []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/v1/watchdog/report"},
		{http.MethodPut, "/v1/watchdog/report"},
		{http.MethodPost, "/v1/admin/watchdog"},
		{http.MethodDelete, "/v1/admin/watchdog"},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.method+" "+testCase.path, func(subTest *testing.T) {
			recorder := serveWatchdog(&fakeWatchdogReports{}, watchdogTestToken, nil, nil, watchdogRequest{method: testCase.method, path: testCase.path})
			if recorder.Code != http.StatusMethodNotAllowed {
				subTest.Fatalf("status = %d, want 405", recorder.Code)
			}
		})
	}
}
