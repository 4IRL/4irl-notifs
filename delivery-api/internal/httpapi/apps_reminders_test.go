package httpapi

import (
	"bytes"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/appidentity"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
)

// The in-memory store must satisfy the consumer-side interface (the PG store is asserted in apps_reminders.go).
var _ AppReminders = (*reminders.MemStore)(nil)

const (
	catalogPath      = "/v1/apps/" + keyApp + "/reminders/catalog"
	otherCatalogPath = "/v1/apps/" + otherApp + "/reminders/catalog"

	errBodyRemindersOff = `{"error":"reminders unavailable"}` + "\n"
	errBodyInternal     = `{"error":"internal error"}` + "\n"
	errBodyMalformed    = `{"error":"$: malformed JSON","code":"invalid_catalog"}` + "\n"
)

// remindersRig is a Server over one AppReminders (nil for dark) whose key resolves to keyApp.
type remindersRig struct {
	server *Server
	logs   *bytes.Buffer
}

func newRemindersRig(store AppReminders) *remindersRig {
	return newRemindersRigWithClock(store, nil)
}

// newRemindersRigWithClock is newRemindersRig with ServerConfig.Now reading *clock (nil keeps the real clock),
// so a test advances time by assigning to *clock between calls.
func newRemindersRigWithClock(store AppReminders, clock *time.Time) *remindersRig {
	logs := &bytes.Buffer{}
	var now func() time.Time
	if clock != nil {
		now = func() time.Time { return *clock }
	}
	return &remindersRig{
		logs: logs,
		server: NewServer(ServerConfig{
			Now:          now,
			AppReminders: store,
			AppIdentity:  &fakeAppIdentity{resolved: appidentity.ResolvedKey{ID: 4, AppID: keyApp, Hint: "dak_abcd"}},
			Logger:       slog.New(slog.NewTextHandler(logs, nil)),
		}),
	}
}

func (rig *remindersRig) do(method, path, body, authorization string) *httptest.ResponseRecorder {
	request := httptest.NewRequest(method, path, strings.NewReader(body))
	if authorization != "" {
		request.Header.Set(authorizationHeader, authorization)
	}
	return rig.serve(request)
}

func (rig *remindersRig) serve(request *http.Request) *httptest.ResponseRecorder {
	recorder := httptest.NewRecorder()
	rig.server.Handler().ServeHTTP(recorder, request)
	return recorder
}

func (rig *remindersRig) put(body string) *httptest.ResponseRecorder {
	return rig.do(http.MethodPut, catalogPath, body, bearerKey)
}

func (rig *remindersRig) get() *httptest.ResponseRecorder {
	return rig.do(http.MethodGet, catalogPath, "", bearerKey)
}

func TestReminderCatalogDark(testInstance *testing.T) {
	rig := newRemindersRig(nil)
	for _, authorization := range []string{"", "Bearer dak_nope", bearerKey} {
		for _, method := range []string{http.MethodGet, http.MethodPut} {
			recorder := rig.do(method, catalogPath, minimalCatalogJSON, authorization)
			assertResponse(testInstance, recorder, http.StatusServiceUnavailable, errBodyRemindersOff)
			if recorder.Header().Get("Cache-Control") != "no-store" {
				testInstance.Fatalf("%s dark response is cacheable", method)
			}
		}
	}
}

func TestReminderCatalogAbsentIsNull(testInstance *testing.T) {
	rig := newRemindersRig(reminders.NewMemStore())
	assertResponse(testInstance, rig.get(), http.StatusOK, `{"catalog":null}`+"\n")
}

func TestReminderCatalogPutCanonicalIdempotent(testInstance *testing.T) {
	store := reminders.NewMemStore()
	rig := newRemindersRig(store)
	first := rig.put(minimalCatalogJSON)
	if first.Code != http.StatusOK {
		testInstance.Fatalf("put status = %d body = %s", first.Code, first.Body.String())
	}
	if !strings.Contains(first.Body.String(), `"caps":{"items":2000,"groups":200,"persons":500,"sends_per_tick":100}`) ||
		!strings.Contains(first.Body.String(), `"expires_after_seconds":604800`) {
		testInstance.Fatalf("defaults not filled: %s", first.Body.String())
	}
	if got := rig.get().Body.String(); got != first.Body.String() {
		testInstance.Fatalf("get = %s, want %s", got, first.Body.String())
	}
	stored, err := store.GetCatalog(testInstance.Context(), keyApp)
	if err != nil {
		testInstance.Fatal(err)
	}
	var envelope struct {
		Catalog json.RawMessage `json:"catalog"`
	}
	if err := json.Unmarshal(first.Body.Bytes(), &envelope); err != nil {
		testInstance.Fatal(err)
	}
	second := rig.put(string(envelope.Catalog))
	if second.Body.String() != first.Body.String() {
		testInstance.Fatalf("repeat put = %s, want %s", second.Body.String(), first.Body.String())
	}
	again, err := store.GetCatalog(testInstance.Context(), keyApp)
	if err != nil {
		testInstance.Fatal(err)
	}
	if !again.UpdatedAt.Equal(stored.UpdatedAt) {
		testInstance.Fatalf("updated_at moved on an identical put: %v -> %v", stored.UpdatedAt, again.UpdatedAt)
	}
}

func TestReminderCatalogPutKeepsOrphanedState(testInstance *testing.T) {
	store := reminders.NewMemStore()
	ctx := testInstance.Context()
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	if err := store.UpsertGroups(ctx, keyApp, []reminders.Group{{Key: "g1", Label: "G", TimeZone: "UTC"}}, now); err != nil {
		testInstance.Fatal(err)
	}
	item := reminders.Item{
		Key: "i1", GroupKey: "g1", TypeID: "dropped_type", Label: "L", ExpiresAt: now.Add(time.Hour),
		Stages: []reminders.Stage{{Name: "due", At: now}},
	}
	if err := store.UpsertItems(ctx, keyApp, []reminders.Item{item}, now); err != nil {
		testInstance.Fatal(err)
	}
	rig := newRemindersRig(store)
	if recorder := rig.put(minimalCatalogJSON); recorder.Code != http.StatusOK {
		testInstance.Fatalf("put status = %d body = %s", recorder.Code, recorder.Body.String())
	}
	if _, err := store.GetItem(ctx, keyApp, "i1"); err != nil {
		testInstance.Fatalf("item gone after catalog put: %v", err)
	}
}

func TestReminderCatalogAuth(testInstance *testing.T) {
	fake := &fakeReminders{}
	rig := newRemindersRig(fake)
	for _, method := range []string{http.MethodGet, http.MethodPut} {
		assertUnauthorized(testInstance, rig.do(method, catalogPath, minimalCatalogJSON, ""), "app key required")
		assertUnauthorized(testInstance, rig.do(method, catalogPath, minimalCatalogJSON, "Basic abc"), "app key required")
		other := rig.do(method, otherCatalogPath, minimalCatalogJSON, bearerKey)
		assertResponse(testInstance, other, http.StatusForbidden, `{"error":"app_id does not match app key"}`+"\n")
	}
	if fake.totalCalls() != 0 {
		testInstance.Fatalf("store called %d times for refused requests", fake.totalCalls())
	}
}

func TestReminderCatalogInvalidBodies(testInstance *testing.T) {
	cases := []struct {
		name  string
		body  string
		field string
		code  string
	}{
		{"unknown nested key", `{"version":1,"slot_minutes":15,"caps":{"zzsecret":1},"types":[]}`, "caps: unknown key", ""},
		{"case variant key", `{"Version":1,"slot_minutes":15,"types":[]}`, "$: unknown key", ""},
		{"duplicate key", `{"version":1,"version":1,"slot_minutes":15,"types":[]}`, "$: duplicate key", ""},
		{"null caps", `{"version":1,"slot_minutes":15,"caps":null,"types":[]}`, "caps: must not be null", ""},
		{"malformed", `{"version":`, "$: malformed JSON", ""},
		{"trailing data", minimalCatalogJSON + ` {}`, "$: trailing data", ""},
		{"bad slot", strings.Replace(minimalCatalogJSON, `"slot_minutes":15`, `"slot_minutes":7`, 1), "slot_minutes: ", ""},
	}
	for _, testCase := range cases {
		testInstance.Run(testCase.name, func(testInstance *testing.T) {
			fake := &fakeReminders{}
			rig := newRemindersRig(fake)
			recorder := rig.put(testCase.body)
			if recorder.Code != http.StatusBadRequest {
				testInstance.Fatalf("status = %d body = %s", recorder.Code, recorder.Body.String())
			}
			var got struct {
				Error string `json:"error"`
				Code  string `json:"code"`
			}
			if err := json.Unmarshal(recorder.Body.Bytes(), &got); err != nil {
				testInstance.Fatal(err)
			}
			if got.Code != "invalid_catalog" || !strings.HasPrefix(got.Error, testCase.field) {
				testInstance.Fatalf("got %+v, want code invalid_catalog and prefix %q", got, testCase.field)
			}
			if strings.Contains(recorder.Body.String(), "zzsecret") {
				testInstance.Fatalf("response echoes a key name: %s", recorder.Body.String())
			}
			if fake.totalCalls() != 0 {
				testInstance.Fatal("store called for an invalid body")
			}
		})
	}
}

func TestReminderCatalogBodyCap(testInstance *testing.T) {
	pad := func(body string, size int) string { return body + strings.Repeat(" ", size-len(body)) }

	fake := &fakeReminders{}
	rig := newRemindersRig(fake)
	atCap := rig.put(pad(`{"version":2}`, maxCatalogBodyBytes))
	if atCap.Code != http.StatusBadRequest {
		testInstance.Fatalf("at-cap invalid body: status = %d, want 400", atCap.Code)
	}
	over := rig.put(pad(`{"version":2}`, maxCatalogBodyBytes+1))
	assertResponse(testInstance, over, http.StatusRequestEntityTooLarge, `{"error":"request body too large"}`+"\n")
	if fake.totalCalls() != 0 {
		testInstance.Fatal("store called for an invalid or oversized body")
	}

	ok := rig.put(pad(minimalCatalogJSON, maxAdminBodyBytes+1))
	if ok.Code != http.StatusOK {
		testInstance.Fatalf("64 KiB + 1 valid body: status = %d body = %s", ok.Code, ok.Body.String())
	}
}

// errReader is a request body whose Read fails.
type errReader struct{}

func (errReader) Read([]byte) (int, error) { return 0, errors.New("connection reset") }
func (errReader) Close() error             { return nil }

func TestReminderCatalogBodyReadError(testInstance *testing.T) {
	fake := &fakeReminders{}
	rig := newRemindersRig(fake)
	request := httptest.NewRequest(http.MethodPut, catalogPath, nil)
	request.Body = errReader{}
	request.Header.Set(authorizationHeader, bearerKey)
	assertResponse(testInstance, rig.serve(request), http.StatusBadRequest, errBodyMalformed)
	if fake.totalCalls() != 0 {
		testInstance.Fatal("store called after a body read error")
	}
}

func TestReminderCatalogStoreValidationError(testInstance *testing.T) {
	fake := &fakeReminders{putErr: &reminders.ValidationError{Field: "types[0].id", Problem: "must be unique"}}
	rig := newRemindersRig(fake)
	assertResponse(testInstance, rig.put(minimalCatalogJSON), http.StatusBadRequest,
		`{"error":"types[0].id: must be unique","code":"invalid_catalog"}`+"\n")
	if fake.lastPut.SlotMinutes != 15 || len(fake.lastPut.Types) != 1 {
		testInstance.Fatalf("store received %+v, want the parsed catalog", fake.lastPut)
	}
}

func TestReminderCatalogStoreErrors(testInstance *testing.T) {
	fake := &fakeReminders{putErr: errors.New("db down"), getErr: errors.New("db down")}
	rig := newRemindersRig(fake)
	assertResponse(testInstance, rig.put(minimalCatalogJSON), http.StatusInternalServerError, errBodyInternal)
	assertResponse(testInstance, rig.get(), http.StatusInternalServerError, errBodyInternal)
	logged := rig.logs.String()
	if !strings.Contains(logged, catalogPath) || strings.Contains(logged, "chore_due") || strings.Contains(logged, "slot_minutes") {
		testInstance.Fatalf("log line must name the path and carry no body content: %s", logged)
	}
}

func TestReminderCatalogMaximalRoundTrip(testInstance *testing.T) {
	stages := make([]string, 0, reminders.MaxCatalogStages)
	for index := 0; index < reminders.MaxCatalogStages; index++ {
		stages = append(stages, "s"+strings.Repeat("a", 61)+string(rune('a'+index)))
	}
	title := strings.Repeat("\U0001F600", reminders.MaxCatalogTitleRunes)
	body := strings.Repeat("\U0001F600", reminders.MaxCatalogBodyRunes)
	var types []map[string]any
	for index := 0; index < reminders.MaxCatalogTypes; index++ {
		typeID := "t" + strings.Repeat("b", 60) + string(rune('a'+index/26)) + string(rune('a'+index%26))
		types = append(types, map[string]any{
			"id": typeID, "kind": "ping", "stages": stages,
			"defaults": map[string]any{
				"enabled": true, "routing": "personal",
				"cadence": map[string]any{"every": "every_n_days", "days": 366},
			},
			"expires_after_seconds": 31536000,
			"templates":             map[string]any{"title": title, "body": body},
		})
	}
	raw, err := json.Marshal(map[string]any{"version": 1, "slot_minutes": 5, "types": types})
	if err != nil {
		testInstance.Fatal(err)
	}
	if len(raw) <= maxAdminBodyBytes {
		testInstance.Fatalf("maximal body is %d bytes, want more than the admin cap %d", len(raw), maxAdminBodyBytes)
	}
	rig := newRemindersRig(reminders.NewMemStore())
	put := rig.put(string(raw))
	if put.Code != http.StatusOK {
		testInstance.Fatalf("maximal put status = %d", put.Code)
	}
	got := rig.get()
	var envelope struct {
		Catalog json.RawMessage `json:"catalog"`
	}
	if err := json.Unmarshal(got.Body.Bytes(), &envelope); err != nil {
		testInstance.Fatal(err)
	}
	if len(envelope.Catalog) > maxCatalogBodyBytes {
		testInstance.Fatalf("GET output is %d bytes, over the PUT cap", len(envelope.Catalog))
	}
	if again := rig.put(string(envelope.Catalog)); again.Code != http.StatusOK {
		testInstance.Fatalf("GET output refused by PUT: status = %d", again.Code)
	}
}

func TestReminderCatalogHTMLLiteralAndLineSeparators(testInstance *testing.T) {
	rig := newRemindersRig(reminders.NewMemStore())
	withHTML := strings.Replace(minimalCatalogJSON, `Due in {group}`, `a<b>&c {group}`, 1)
	recorder := rig.put(withHTML)
	if recorder.Code != http.StatusOK || !strings.Contains(recorder.Body.String(), `a<b>&c {group}`) {
		testInstance.Fatalf("html characters not literal: %d %s", recorder.Code, recorder.Body.String())
	}
	if !strings.Contains(rig.get().Body.String(), `a<b>&c {group}`) {
		testInstance.Fatal("GET escaped html characters")
	}
	for _, separator := range []string{"\u2028", "\u2029"} {
		body := strings.Replace(minimalCatalogJSON, `Due in {group}`, "x"+separator+"y {group}", 1)
		refused := rig.put(body)
		if refused.Code != http.StatusBadRequest || !strings.Contains(refused.Body.String(), `"code":"invalid_catalog"`) {
			testInstance.Fatalf("separator %q: %d %s", separator, refused.Code, refused.Body.String())
		}
	}
}

func TestReminderCatalogHeadersAndMethods(testInstance *testing.T) {
	rig := newRemindersRig(reminders.NewMemStore())
	if recorder := rig.get(); recorder.Header().Get("Cache-Control") != "no-store" {
		testInstance.Fatal("GET is cacheable")
	}
	if recorder := rig.put(minimalCatalogJSON); recorder.Header().Get("Cache-Control") != "no-store" {
		testInstance.Fatal("PUT is cacheable")
	}
	for _, method := range []string{http.MethodPost, http.MethodDelete} {
		if recorder := rig.do(method, catalogPath, "", bearerKey); recorder.Code != http.StatusMethodNotAllowed {
			testInstance.Fatalf("%s status = %d, want 405", method, recorder.Code)
		}
	}
}
