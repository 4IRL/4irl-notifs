package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/heartbeat"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
)

const adminRemindersCatalogJSON = `{"version":1,"slot_minutes":15,"caps":{"sends_per_tick":40},"types":[
{"id":"t1","kind":"ping","stages":["due"],"templates":{"title":"{label} is due","body":"Due in {group}"}}]}`

var adminRemindersNow = time.Date(2026, time.December, 27, 18, 0, 0, 0, time.UTC)

// fakeAdminReminders wraps a MemStore, counts store reads and writes the routes make, and serves the
// sent_fallback counts from a list of (person, claimed_at) rows with the since filter applied.
type fakeAdminReminders struct {
	*reminders.MemStore
	calls     atomic.Int64
	fallbacks []fallbackRow
	// failMethod names the one store method that returns errFakeAdminStore (empty: none fail).
	failMethod string
}

var errFakeAdminStore = errors.New("store unavailable")

func (fake *fakeAdminReminders) fails(method string) bool { return fake.failMethod == method }

func (fake *fakeAdminReminders) ListGroupsPage(ctx context.Context, appID, afterKey string, limit int) ([]reminders.Group, error) {
	if fake.fails("ListGroupsPage") {
		return nil, errFakeAdminStore
	}
	return fake.MemStore.ListGroupsPage(ctx, appID, afterKey, limit)
}

func (fake *fakeAdminReminders) ListItemsPage(ctx context.Context, appID, afterKey string, limit int, now time.Time) ([]reminders.ListedItem, error) {
	if fake.fails("ListItemsPage") {
		return nil, errFakeAdminStore
	}
	return fake.MemStore.ListItemsPage(ctx, appID, afterKey, limit, now)
}

func (fake *fakeAdminReminders) ListPreferencesPage(ctx context.Context, appID, afterHash string, limit int) ([]reminders.Preference, error) {
	if fake.fails("ListPreferencesPage") {
		return nil, errFakeAdminStore
	}
	return fake.MemStore.ListPreferencesPage(ctx, appID, afterHash, limit)
}

func (fake *fakeAdminReminders) ListFires(ctx context.Context, appID string, query reminders.FireQuery) ([]reminders.Fire, error) {
	if fake.fails("ListFires") {
		return nil, errFakeAdminStore
	}
	return fake.MemStore.ListFires(ctx, appID, query)
}

type fallbackRow struct {
	person    string
	claimedAt time.Time
}

func (fake *fakeAdminReminders) GetCatalog(ctx context.Context, appID string) (reminders.StoredCatalog, error) {
	fake.calls.Add(1)
	if fake.fails("GetCatalog") {
		return reminders.StoredCatalog{}, errFakeAdminStore
	}
	return fake.MemStore.GetCatalog(ctx, appID)
}

func (fake *fakeAdminReminders) GetAppSettings(ctx context.Context, appID string) (reminders.AppSettings, error) {
	fake.calls.Add(1)
	if fake.fails("GetAppSettings") {
		return reminders.AppSettings{}, errFakeAdminStore
	}
	return fake.MemStore.GetAppSettings(ctx, appID)
}

func (fake *fakeAdminReminders) UpdateAppSettings(ctx context.Context, appID string, patch reminders.AppSettingsPatch, now time.Time) (reminders.AppSettings, error) {
	fake.calls.Add(1)
	if fake.fails("UpdateAppSettings") {
		return reminders.AppSettings{}, errFakeAdminStore
	}
	return fake.MemStore.UpdateAppSettings(ctx, appID, patch, now)
}

func (fake *fakeAdminReminders) CountAppState(ctx context.Context, appID string, now time.Time) (reminders.AppStateCounts, error) {
	fake.calls.Add(1)
	if fake.fails("CountAppState") {
		return reminders.AppStateCounts{}, errFakeAdminStore
	}
	return fake.MemStore.CountAppState(ctx, appID, now)
}

func (fake *fakeAdminReminders) CountSentFallbacks(_ context.Context, _ string, since time.Time) (map[string]int, error) {
	fake.calls.Add(1)
	if fake.fails("CountSentFallbacks") {
		return nil, errFakeAdminStore
	}
	counts := map[string]int{}
	for _, row := range fake.fallbacks {
		if !row.claimedAt.Before(since) {
			counts[row.person]++
		}
	}
	return counts, nil
}

type fakeReminderAppLookup struct {
	known map[string]bool
	err   error
}

func (fake fakeReminderAppLookup) Exists(_ context.Context, appID string) (bool, error) {
	return fake.known[appID], fake.err
}

type fakeReminderDestinations struct{}

func (fakeReminderDestinations) AppDestinationsByID(context.Context, string, []int64) (map[int64]registry.AppDestination, error) {
	return map[int64]registry.AppDestination{}, nil
}

type adminRemindersHarness struct {
	store  *fakeAdminReminders
	config ServerConfig
}

func newAdminRemindersHarness(testInstance *testing.T, withCatalog bool) *adminRemindersHarness {
	testInstance.Helper()
	store := &fakeAdminReminders{MemStore: reminders.NewMemStore()}
	if withCatalog {
		catalog, err := reminders.ParseCatalog([]byte(adminRemindersCatalogJSON))
		if err != nil {
			testInstance.Fatalf("parse catalog: %v", err)
		}
		if _, err = store.PutCatalog(context.Background(), "chores4irl", catalog, adminRemindersNow); err != nil {
			testInstance.Fatalf("put catalog: %v", err)
		}
	}
	return &adminRemindersHarness{
		store: store,
		config: ServerConfig{
			AdminReminders:       store,
			ReminderAppLookup:    fakeReminderAppLookup{known: map[string]bool{"chores4irl": true}},
			ReminderDestinations: fakeReminderDestinations{},
			Now:                  func() time.Time { return adminRemindersNow },
		},
	}
}

func (harness *adminRemindersHarness) do(method, path, body string) *httptest.ResponseRecorder {
	var request *http.Request
	if body == "" {
		request = httptest.NewRequest(method, path, nil)
	} else {
		request = httptest.NewRequest(method, path, strings.NewReader(body))
	}
	recorder := httptest.NewRecorder()
	NewServer(harness.config).Handler().ServeHTTP(recorder, request)
	return recorder
}

func decodeAdminSummary(testInstance *testing.T, recorder *httptest.ResponseRecorder) map[string]any {
	testInstance.Helper()
	if recorder.Code != http.StatusOK {
		testInstance.Fatalf("status = %d; body = %s", recorder.Code, recorder.Body.String())
	}
	var decoded map[string]any
	if err := json.Unmarshal(recorder.Body.Bytes(), &decoded); err != nil {
		testInstance.Fatalf("decode %q: %v", recorder.Body.String(), err)
	}
	return decoded
}

func TestAdminRemindersDarkWhenAnyCollaboratorNil(testInstance *testing.T) {
	routes := []struct{ method, path, body string }{
		{http.MethodGet, "/v1/admin/reminders/apps/chores4irl", ""},
		{http.MethodPatch, "/v1/admin/reminders/apps/chores4irl/settings", `{"paused":true}`},
		{http.MethodGet, "/v1/admin/reminders/apps/chores4irl/groups", ""},
		{http.MethodGet, "/v1/admin/reminders/apps/chores4irl/items", ""},
		{http.MethodGet, "/v1/admin/reminders/apps/chores4irl/preferences", ""},
		{http.MethodGet, "/v1/admin/reminders/apps/chores4irl/fires", ""},
	}
	clears := map[string]func(*ServerConfig){
		"AdminReminders":       func(config *ServerConfig) { config.AdminReminders = nil },
		"ReminderAppLookup":    func(config *ServerConfig) { config.ReminderAppLookup = nil },
		"ReminderDestinations": func(config *ServerConfig) { config.ReminderDestinations = nil },
	}
	for name, clear := range clears {
		for _, route := range routes {
			testInstance.Run(name+" "+route.method, func(testInstance *testing.T) {
				harness := newAdminRemindersHarness(testInstance, true)
				clear(&harness.config)
				recorder := harness.do(route.method, route.path, route.body)
				assertResponse(testInstance, recorder, http.StatusServiceUnavailable, `{"error":"reminders unavailable"}`+"\n")
				if got := recorder.Header().Get("Cache-Control"); got != "no-store" {
					testInstance.Errorf("Cache-Control = %q, want no-store", got)
				}
			})
		}
	}
}

func TestAdminRemindersAppChecks(testInstance *testing.T) {
	testCases := []struct {
		name       string
		path       string
		lookupErr  error
		wantStatus int
		wantBody   string
	}{
		{"malformed app id", "/v1/admin/reminders/apps/Bad%20App", nil, http.StatusBadRequest, `{"error":"invalid app_id"}` + "\n"},
		{"unknown app", "/v1/admin/reminders/apps/other_app", nil, http.StatusNotFound, `{"error":"unknown app","code":"unknown_app"}` + "\n"},
		{"lookup error", "/v1/admin/reminders/apps/chores4irl", errors.New("boom"), http.StatusServiceUnavailable, `{"error":"app lookup unavailable"}` + "\n"},
	}
	for _, testCase := range testCases {
		for _, method := range []string{http.MethodGet, http.MethodPatch} {
			testInstance.Run(testCase.name+" "+method, func(testInstance *testing.T) {
				harness := newAdminRemindersHarness(testInstance, true)
				harness.config.ReminderAppLookup = fakeReminderAppLookup{known: map[string]bool{"chores4irl": true}, err: testCase.lookupErr}
				path, body := testCase.path, ""
				if method == http.MethodPatch {
					path, body = path+"/settings", `{"paused":true}`
				}
				assertResponse(testInstance, harness.do(method, path, body), testCase.wantStatus, testCase.wantBody)
				if calls := harness.store.calls.Load(); calls != 0 {
					testInstance.Errorf("store touched %d times", calls)
				}
			})
		}
	}
}

func TestAdminRemindersSummaryCapSource(testInstance *testing.T) {
	testCases := []struct {
		name        string
		withCatalog bool
		override    *int
		wantSource  string
		wantCap     float64
		wantBounds  bool
	}{
		{"catalog", true, nil, "catalog", 40, true},
		{"override", true, ptrInt(7), "override", 7, true},
		{"default", false, nil, "default", 100, false},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(testInstance *testing.T) {
			harness := newAdminRemindersHarness(testInstance, testCase.withCatalog)
			if testCase.override != nil {
				_, err := harness.store.MemStore.UpdateAppSettings(context.Background(), "chores4irl",
					reminders.AppSettingsPatch{SetCapOverride: true, CapOverride: testCase.override}, adminRemindersNow)
				if err != nil {
					testInstance.Fatal(err)
				}
			}
			summary := decodeAdminSummary(testInstance, harness.do(http.MethodGet, "/v1/admin/reminders/apps/chores4irl", ""))
			if summary["catalog_exists"] != testCase.withCatalog {
				testInstance.Errorf("catalog_exists = %v", summary["catalog_exists"])
			}
			settings, ok := summary["settings"].(map[string]any)
			if !ok {
				testInstance.Fatalf("settings = %v", summary["settings"])
			}
			if settings["cap_source"] != testCase.wantSource || settings["effective_cap"] != testCase.wantCap {
				testInstance.Errorf("settings = %v", settings)
			}
			bounds := settings["cap_bounds"]
			if testCase.wantBounds {
				if bounds == nil || bounds.(map[string]any)["min"] != float64(1) || bounds.(map[string]any)["max"] != float64(1000) {
					testInstance.Errorf("cap_bounds = %v", bounds)
				}
			} else if bounds != nil {
				testInstance.Errorf("cap_bounds = %v, want null", bounds)
			}
		})
	}
}

func ptrInt(value int) *int { return &value }

func TestAdminRemindersSummaryLoop(testInstance *testing.T) {
	testCases := []struct {
		name        string
		loop        func() CheckerFreshness
		wantEnabled bool
		wantRunNull bool
		wantStale   bool
	}{
		{"flag off", func() CheckerFreshness { return nil }, false, true, false},
		{"never ticked", func() CheckerFreshness {
			return heartbeat.NewFreshness(func() time.Time { return adminRemindersNow }, 180*time.Second)
		}, true, true, true},
		{"fresh", func() CheckerFreshness { return freshAt(10 * time.Second) }, true, false, false},
		{"exactly 180 s", func() CheckerFreshness { return freshAt(180 * time.Second) }, true, false, false},
		{"181 s", func() CheckerFreshness { return freshAt(181 * time.Second) }, true, false, true},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(testInstance *testing.T) {
			harness := newAdminRemindersHarness(testInstance, true)
			harness.config.RemindersLoop = testCase.loop()
			summary := decodeAdminSummary(testInstance, harness.do(http.MethodGet, "/v1/admin/reminders/apps/chores4irl", ""))
			loop := summary["loop"].(map[string]any)
			if loop["enabled"] != testCase.wantEnabled || loop["stale"] != testCase.wantStale {
				testInstance.Errorf("loop = %v", loop)
			}
			if (loop["last_run_at"] == nil) != testCase.wantRunNull {
				testInstance.Errorf("last_run_at = %v", loop["last_run_at"])
			}
		})
	}
}

func freshAt(age time.Duration) CheckerFreshness {
	freshness := heartbeat.NewFreshness(func() time.Time { return adminRemindersNow }, 180*time.Second)
	freshness.Record(adminRemindersNow.Add(-age))
	return freshness
}

func TestAdminRemindersSummaryFallbacksWindow(testInstance *testing.T) {
	harness := newAdminRemindersHarness(testInstance, true)
	harness.store.fallbacks = []fallbackRow{
		{"personxxxxxxxxxx", adminRemindersNow.Add(-reminders.FallbackWindow)},
		{"personxxxxxxxxxx", adminRemindersNow.Add(-time.Hour)},
		{"personyyyyyyyyyy", adminRemindersNow.Add(-reminders.FallbackWindow - time.Second)},
	}
	summary := decodeAdminSummary(testInstance, harness.do(http.MethodGet, "/v1/admin/reminders/apps/chores4irl", ""))
	fallbacks := summary["fallbacks"].(map[string]any)
	byPerson := fallbacks["by_person"].(map[string]any)
	if fallbacks["window_days"] != float64(7) || len(byPerson) != 1 || byPerson["personxxxxxxxxxx"] != float64(2) {
		testInstance.Errorf("fallbacks = %v", fallbacks)
	}
}

func TestAdminRemindersPatch(testInstance *testing.T) {
	const path = "/v1/admin/reminders/apps/chores4irl/settings"
	testCases := []struct {
		name        string
		withCatalog bool
		body        string
		wantStatus  int
		wantBody    string
	}{
		{"unknown key", true, `{"nope":1}`, 400, `{"error":"invalid JSON body"}`},
		{"empty object", true, `{}`, 400, `{"error":"at least one of paused, cap_override is required"}`},
		{"paused null", true, `{"paused":null}`, 400, `{"error":"invalid paused"}`},
		{"paused string", true, `{"paused":"yes"}`, 400, `{"error":"invalid paused"}`},
		{"cap string", true, `{"cap_override":"5"}`, 400, `{"error":"invalid cap_override"}`},
		{"cap fraction", true, `{"cap_override":1.5}`, 400, `{"error":"invalid cap_override"}`},
		{"cap exponent", true, `{"cap_override":1e2}`, 400, `{"error":"invalid cap_override"}`},
		{"cap leading zero", true, `{"cap_override":01}`, 400, `{"error":"invalid JSON body"}`},
		{"cap negative", true, `{"cap_override":-1}`, 422, `{"error":"cap_override out of range","code":"cap_out_of_range"}`},
		{"cap boolean", true, `{"cap_override":true}`, 400, `{"error":"invalid cap_override"}`},
		{"cap min", true, `{"cap_override":1}`, 200, ""},
		{"cap max", true, `{"cap_override":1000}`, 200, ""},
		{"cap zero", true, `{"cap_override":0}`, 422, `{"error":"cap_override out of range","code":"cap_out_of_range"}`},
		{"cap max plus one", true, `{"cap_override":1001}`, 422, `{"error":"cap_override out of range","code":"cap_out_of_range"}`},
		{"cap huge", true, `{"cap_override":99999999999999999999}`, 422, `{"error":"cap_override out of range","code":"cap_out_of_range"}`},
		{"no catalog value", false, `{"cap_override":5}`, 422, `{"error":"app has no reminders catalog","code":"no_catalog"}`},
		{"no catalog out of range", false, `{"cap_override":0}`, 422, `{"error":"app has no reminders catalog","code":"no_catalog"}`},
		{"no catalog pause", false, `{"paused":true}`, 200, ""},
		{"no catalog null", false, `{"cap_override":null}`, 200, ""},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(testInstance *testing.T) {
			harness := newAdminRemindersHarness(testInstance, testCase.withCatalog)
			recorder := harness.do(http.MethodPatch, path, testCase.body)
			if testCase.wantStatus == 200 {
				if recorder.Code != 200 {
					testInstance.Fatalf("status = %d; body = %s", recorder.Code, recorder.Body.String())
				}
				return
			}
			assertResponse(testInstance, recorder, testCase.wantStatus, testCase.wantBody+"\n")
		})
	}
}

func TestAdminRemindersPatchMergeAndIdempotent(testInstance *testing.T) {
	const path = "/v1/admin/reminders/apps/chores4irl/settings"
	harness := newAdminRemindersHarness(testInstance, true)

	first := harness.do(http.MethodPatch, path, `{"paused":true}`)
	assertResponse(testInstance, first, 200,
		`{"settings":{"paused":true,"cap_override":null,"effective_cap":40,"cap_source":"catalog","cap_bounds":{"min":1,"max":1000}}}`+"\n")

	capOnly := harness.do(http.MethodPatch, path, `{"cap_override":9}`)
	assertResponse(testInstance, capOnly, 200,
		`{"settings":{"paused":true,"cap_override":9,"effective_cap":9,"cap_source":"override","cap_bounds":{"min":1,"max":1000}}}`+"\n")

	pauseOnly := harness.do(http.MethodPatch, path, `{"paused":false}`)
	assertResponse(testInstance, pauseOnly, 200,
		`{"settings":{"paused":false,"cap_override":9,"effective_cap":9,"cap_source":"override","cap_bounds":{"min":1,"max":1000}}}`+"\n")

	repeat := harness.do(http.MethodPatch, path, `{"paused":false}`)
	if repeat.Body.String() != pauseOnly.Body.String() {
		testInstance.Errorf("repeat body = %s, want %s", repeat.Body.String(), pauseOnly.Body.String())
	}

	cleared := harness.do(http.MethodPatch, path, `{"cap_override":null}`)
	assertResponse(testInstance, cleared, 200,
		`{"settings":{"paused":false,"cap_override":null,"effective_cap":40,"cap_source":"catalog","cap_bounds":{"min":1,"max":1000}}}`+"\n")

	combined := harness.do(http.MethodPatch, path, `{"paused":true,"cap_override":5}`)
	assertResponse(testInstance, combined, 200,
		`{"settings":{"paused":true,"cap_override":5,"effective_cap":5,"cap_source":"override","cap_bounds":{"min":1,"max":1000}}}`+"\n")
}

func TestAdminRemindersNeedNoAuthorization(testInstance *testing.T) {
	harness := newAdminRemindersHarness(testInstance, true)
	for _, route := range []struct{ method, path, body string }{
		{http.MethodGet, "/v1/admin/reminders/apps/chores4irl", ""},
		{http.MethodPatch, "/v1/admin/reminders/apps/chores4irl/settings", `{"paused":true}`},
	} {
		recorder := harness.do(route.method, route.path, route.body)
		if recorder.Code != http.StatusOK {
			testInstance.Errorf("%s %s = %d without Authorization", route.method, route.path, recorder.Code)
		}
	}
}

func TestAdminRemindersStoreFailuresAnswer500(testInstance *testing.T) {
	const base = "/v1/admin/reminders/apps/chores4irl"
	testCases := []struct{ name, failMethod, method, path, body string }{
		{"summary catalog", "GetCatalog", http.MethodGet, base, ""},
		{"summary settings", "GetAppSettings", http.MethodGet, base, ""},
		{"summary counts", "CountAppState", http.MethodGet, base, ""},
		{"summary fallbacks", "CountSentFallbacks", http.MethodGet, base, ""},
		{"patch update", "UpdateAppSettings", http.MethodPatch, base + "/settings", `{"paused":true}`},
		{"patch catalog load", "GetCatalog", http.MethodPatch, base + "/settings", `{"cap_override":5}`},
		{"patch response catalog load", "GetCatalog", http.MethodPatch, base + "/settings", `{"paused":true}`},
		{"groups", "ListGroupsPage", http.MethodGet, base + "/groups", ""},
		{"items", "ListItemsPage", http.MethodGet, base + "/items", ""},
		{"preferences", "ListPreferencesPage", http.MethodGet, base + "/preferences", ""},
		{"fires", "ListFires", http.MethodGet, base + "/fires", ""},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(testInstance *testing.T) {
			harness := newAdminRemindersHarness(testInstance, true)
			harness.store.failMethod = testCase.failMethod
			recorder := harness.do(testCase.method, testCase.path, testCase.body)
			assertResponse(testInstance, recorder, http.StatusInternalServerError, `{"error":"internal error"}`+"\n")
		})
	}
}
