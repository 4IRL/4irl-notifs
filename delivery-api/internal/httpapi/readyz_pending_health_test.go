package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

type scriptedPendingReporter struct {
	snapshot PendingHealthSnapshot
	calls    atomic.Int32
	onCall   func()
}

func (reporter *scriptedPendingReporter) PendingHealthSnapshot(context.Context) PendingHealthSnapshot {
	reporter.calls.Add(1)
	if reporter.onCall != nil {
		reporter.onCall()
	}
	return reporter.snapshot
}

var pendingTestNow = time.Date(2026, time.December, 2, 17, 0, 0, 0, time.UTC)

// servePendingReadyz serves GET /readyz and returns the code, status and the raw
// held and pending_health JSON ("" when absent).
func servePendingReadyz(
	testInstance *testing.T, config ServerConfig,
) (code int, status string, held string, pending string) {
	testInstance.Helper()
	config.Now = func() time.Time { return pendingTestNow }
	recorder := httptest.NewRecorder()
	NewServer(config).Handler().ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/readyz", nil))
	var body struct {
		Status        string          `json:"status"`
		Held          json.RawMessage `json:"held"`
		PendingHealth json.RawMessage `json:"pending_health"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &body); err != nil {
		testInstance.Fatalf("decode body %q: %v", recorder.Body.String(), err)
	}
	return recorder.Code, body.Status, string(body.Held), string(body.PendingHealth)
}

func goldenSnapshot() PendingHealthSnapshot {
	owner := "minecrafting-backups"
	return PendingHealthSnapshot{
		Available: true,
		AsOf:      pendingTestNow,
		Destinations: []PendingHealthDestination{
			{ID: 42, Name: "minecrafting_backups_ops", OwnerAppID: &owner, Enabled: true, WaitingCount: 3,
				OldestWaitingAt: time.Date(2026, 12, 2, 15, 30, 0, 0, time.UTC)},
			{ID: 57, Name: "operator_health", OwnerAppID: nil, Enabled: false, WaitingCount: 1,
				OldestWaitingAt: time.Date(2026, 12, 2, 16, 45, 0, 0, time.UTC)},
		},
		More: 1,
	}
}

func TestReadyzPendingHealthMatchesGoldenFixture(testInstance *testing.T) {
	golden, readErr := os.ReadFile("testdata/readyz_pending_health.golden.json")
	if readErr != nil {
		testInstance.Fatalf("read golden fixture: %v", readErr)
	}
	want := strings.TrimSuffix(string(golden), "\n")
	_, _, _, pending := servePendingReadyz(testInstance, ServerConfig{
		Readiness:     readinessFor(false),
		PendingHealth: &scriptedPendingReporter{snapshot: goldenSnapshot()},
	})
	if pending != want {
		testInstance.Fatalf("pending_health differs from the golden fixture (edit the fixture by hand if the shape change is intended)\n got: %s\nwant: %s", pending, want)
	}
}

func TestReadyzPendingHealthForms(testInstance *testing.T) {
	future := pendingTestNow.Add(time.Hour)
	testCases := []struct {
		name     string
		snapshot PendingHealthSnapshot
		want     string
	}{
		{"unavailable", PendingHealthSnapshot{Available: false, More: 9}, `{"available":false}`},
		{
			"empty",
			PendingHealthSnapshot{Available: true, AsOf: pendingTestNow},
			`{"available":true,"stale":false,"as_of":"2026-12-02T17:00:00Z","destinations":[],"destinations_more":0}`,
		},
		{
			"stale with future oldest clamps age",
			PendingHealthSnapshot{Available: true, Stale: true, AsOf: pendingTestNow, Destinations: []PendingHealthDestination{
				{ID: 1, Name: "d", Enabled: true, WaitingCount: 1, OldestWaitingAt: future},
			}},
			`{"available":true,"stale":true,"as_of":"2026-12-02T17:00:00Z","destinations":[{"id":1,"name":"d",` +
				`"owner_app_id":null,"enabled":true,"waiting_count":1,"oldest_waiting_at":"2026-12-02T18:00:00Z","oldest_age_seconds":0}],"destinations_more":0}`,
		},
	}
	for _, mismatch := range []bool{false, true} {
		for _, testCase := range testCases {
			wantCode, wantStatus := http.StatusOK, statusOK
			if mismatch {
				wantCode, wantStatus = http.StatusServiceUnavailable, statusSchemaMismatch
			}
			code, status, _, pending := servePendingReadyz(testInstance, ServerConfig{
				Readiness:     readinessFor(mismatch),
				PendingHealth: &scriptedPendingReporter{snapshot: testCase.snapshot},
			})
			if code != wantCode || status != wantStatus {
				testInstance.Fatalf("%s: code, status = %d, %q, want %d, %q", testCase.name, code, status, wantCode, wantStatus)
			}
			if pending != testCase.want {
				testInstance.Fatalf("%s: pending_health = %s, want %s", testCase.name, pending, testCase.want)
			}
		}
	}
}

func TestReadyzPendingHealthNilReporterOmitsKey(testInstance *testing.T) {
	for _, mismatch := range []bool{false, true} {
		recorder := httptest.NewRecorder()
		NewServer(ServerConfig{Readiness: readinessFor(mismatch), Held: &scriptedHeldReporter{}}).Handler().ServeHTTP(
			recorder, httptest.NewRequest(http.MethodGet, "/readyz", nil))
		if strings.Contains(recorder.Body.String(), "pending_health") {
			testInstance.Fatalf("body has pending_health with a nil reporter: %s", recorder.Body.String())
		}
	}
}

func TestReadyzPendingHealthAbsentOnUnavailable(testInstance *testing.T) {
	reporter := &scriptedPendingReporter{snapshot: goldenSnapshot()}
	recorder := httptest.NewRecorder()
	checker := &fakeReadinessChecker{err: context.DeadlineExceeded}
	NewServer(ServerConfig{Readiness: checker, PendingHealth: reporter}).Handler().ServeHTTP(
		recorder, httptest.NewRequest(http.MethodGet, "/readyz", nil))
	if recorder.Code != http.StatusServiceUnavailable || strings.Contains(recorder.Body.String(), "pending_health") {
		testInstance.Fatalf("code %d body %s", recorder.Code, recorder.Body.String())
	}
}

func TestReadyzPendingHealthNeverChangesStatus(testInstance *testing.T) {
	snapshots := []PendingHealthSnapshot{goldenSnapshot(), {Available: false}}
	for _, snapshot := range snapshots {
		code, status, _, _ := servePendingReadyz(testInstance, ServerConfig{
			Readiness: readinessFor(false), PendingHealth: &scriptedPendingReporter{snapshot: snapshot},
		})
		if code != http.StatusOK || status != statusOK {
			testInstance.Errorf("code, status = %d, %q", code, status)
		}
	}
}

func TestReadyzReportersAreIndependent(testInstance *testing.T) {
	// Held unavailable leaves pending_health intact, and the reverse.
	_, _, held, pending := servePendingReadyz(testInstance, ServerConfig{
		Readiness:     readinessFor(false),
		Held:          &scriptedHeldReporter{snapshot: HeldSnapshot{Available: false}},
		PendingHealth: &scriptedPendingReporter{snapshot: goldenSnapshot()},
	})
	if held != `{"available":false}` || !strings.Contains(pending, `"available":true`) {
		testInstance.Fatalf("held = %s pending = %s", held, pending)
	}
	_, _, held, pending = servePendingReadyz(testInstance, ServerConfig{
		Readiness:     readinessFor(false),
		Held:          &scriptedHeldReporter{snapshot: HeldSnapshot{Available: true, AsOf: pendingTestNow}},
		PendingHealth: &scriptedPendingReporter{snapshot: PendingHealthSnapshot{Available: false}},
	})
	if pending != `{"available":false}` || !strings.Contains(held, `"available":true`) || !strings.Contains(held, `"stale":false`) {
		testInstance.Fatalf("held = %s pending = %s", held, pending)
	}
}

type panickingHeldReporter struct{}

func (panickingHeldReporter) HeldSnapshot(context.Context) HeldSnapshot {
	panic("held reporter boom")
}

type panickingPendingReporter struct{}

func (panickingPendingReporter) PendingHealthSnapshot(context.Context) PendingHealthSnapshot {
	panic("pending reporter boom")
}

func TestReadyzReporterPanicOmitsOnlyThatBlock(testInstance *testing.T) {
	testCases := []struct {
		name        string
		config      ServerConfig
		wantHeld    bool
		wantPending bool
	}{
		{"held panics", ServerConfig{
			Held:          panickingHeldReporter{},
			PendingHealth: &scriptedPendingReporter{snapshot: goldenSnapshot()},
		}, false, true},
		{"pending panics", ServerConfig{
			Held:          &scriptedHeldReporter{snapshot: HeldSnapshot{Available: true, AsOf: pendingTestNow}},
			PendingHealth: panickingPendingReporter{},
		}, true, false},
	}
	for _, testCase := range testCases {
		testCase.config.Readiness = readinessFor(false)
		code, status, held, pending := servePendingReadyz(testInstance, testCase.config)
		if code != http.StatusOK || status != statusOK {
			testInstance.Errorf("%s: code, status = %d, %q", testCase.name, code, status)
		}
		if (held != "") != testCase.wantHeld || (pending != "") != testCase.wantPending {
			testInstance.Errorf("%s: held = %q pending = %q", testCase.name, held, pending)
		}
	}
}

// blockingHeldReporter signals it has started, then waits for release.
type blockingHeldReporter struct {
	started chan<- struct{}
	release <-chan struct{}
}

func (reporter *blockingHeldReporter) HeldSnapshot(context.Context) HeldSnapshot {
	reporter.started <- struct{}{}
	<-reporter.release
	return HeldSnapshot{Available: true, AsOf: pendingTestNow}
}

func TestReadyzFetchesReportersConcurrently(testInstance *testing.T) {
	started := make(chan struct{}, 2)
	release := make(chan struct{})
	held := &blockingHeldReporter{started: started, release: release}
	pending := &scriptedPendingReporter{snapshot: goldenSnapshot(), onCall: func() {
		started <- struct{}{}
		<-release
	}}
	done := make(chan struct{})
	go func() {
		defer close(done)
		servePendingReadyz(testInstance, ServerConfig{Readiness: readinessFor(false), Held: held, PendingHealth: pending})
	}()
	// Both must have started before either is released; a sequential
	// implementation would block here on the second receive.
	for range 2 {
		select {
		case <-started:
		case <-time.After(5 * time.Second):
			close(release)
			testInstance.Fatal("reporters were not started concurrently")
		}
	}
	close(release)
	<-done
	if pending.calls.Load() != 1 {
		testInstance.Fatalf("pending calls = %d", pending.calls.Load())
	}
}
