package httpapi

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/personhash"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
)

const (
	statePath     = "/v1/apps/" + keyApp + "/reminders/state"
	snapshotsPath = "/v1/apps/" + keyApp + "/reminders/snapshots"

	testSnapshotID = "0123456789abcdef0123456789abcdef"

	// stateCapsInsert replaces the slot_minutes member of minimalCatalogJSON with tiny caps (items 2, groups 2, persons 3).
	stateCapsInsert = `"slot_minutes":15,"caps":{"items":2,"groups":2,"persons":3},`

	testGroupJSON = `{"key":"g1","label":"G"}`
)

var (
	testPersonHash      = personhash.Hash("a@example.com")
	testOtherPersonHash = personhash.Hash("b@example.com")
	hexSnapshotPattern  = regexp.MustCompile(`^[0-9a-f]{32}$`)
	stateNow            = time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
)

func stateCatalogJSON() string {
	return strings.Replace(minimalCatalogJSON, `"slot_minutes":15,`, stateCapsInsert, 1)
}

func testItemJSON(key, groupKey string) string {
	return `{"key":"` + key + `","group_key":"` + groupKey + `","type_id":"chore_due","label":"L",` +
		`"stages":[{"name":"due","at":"2026-12-24T10:00:00Z"}]}`
}

// stateRig is a rig over a MemStore with a stored catalog and a mutable clock.
func stateRig(testInstance *testing.T) (*remindersRig, *reminders.MemStore, *time.Time) {
	testInstance.Helper()
	store := reminders.NewMemStore()
	clock := stateNow
	rig := newRemindersRigWithClock(store, &clock)
	if recorder := rig.put(stateCatalogJSON()); recorder.Code != http.StatusOK {
		testInstance.Fatalf("catalog put = %d %s", recorder.Code, recorder.Body.String())
	}
	return rig, store, &clock
}

func (rig *remindersRig) post(path, body string) *httptest.ResponseRecorder {
	return rig.do(http.MethodPost, path, body, bearerKey)
}

func (rig *remindersRig) getPath(path string) *httptest.ResponseRecorder {
	return rig.do(http.MethodGet, path, "", bearerKey)
}

func commitPath(snapshotID string) string { return snapshotsPath + "/" + snapshotID + "/commit" }

func openSnapshot(testInstance *testing.T, rig *remindersRig) string {
	testInstance.Helper()
	recorder := rig.post(snapshotsPath, "")
	if recorder.Code != http.StatusCreated {
		testInstance.Fatalf("open = %d %s", recorder.Code, recorder.Body.String())
	}
	var body struct {
		SnapshotID string `json:"snapshot_id"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &body); err != nil {
		testInstance.Fatal(err)
	}
	return body.SnapshotID
}

func errBody(message, code string) string {
	return `{"error":"` + message + `","code":"` + code + `"}` + "\n"
}

func TestReminderStateRoutesDark(testInstance *testing.T) {
	rig := newRemindersRig(nil)
	requests := []struct{ method, path string }{
		{http.MethodPost, statePath},
		{http.MethodGet, "/v1/apps/" + keyApp + "/reminders/groups/g1"},
		{http.MethodGet, "/v1/apps/" + keyApp + "/reminders/items/i1"},
		{http.MethodGet, "/v1/apps/" + keyApp + "/reminders/preferences/" + testPersonHash},
		{http.MethodPost, snapshotsPath},
		{http.MethodPost, commitPath(testSnapshotID)},
	}
	for _, authorization := range []string{"", "Bearer dak_nope", bearerKey} {
		for _, request := range requests {
			recorder := rig.do(request.method, request.path, "{}", authorization)
			assertResponse(testInstance, recorder, http.StatusServiceUnavailable, errBodyRemindersOff)
		}
	}
}

func TestReminderStateLifecycle(testInstance *testing.T) {
	rig, _, _ := stateRig(testInstance)
	body := `{"groups":{"upsert":[{"key":"g1","label":"G","members":["` + testPersonHash + `"],` +
		`"destinations":[{"destination_id":7,"slot_minute":30,"enabled_types":["chore_due"]}]}]},` +
		`"items":{"upsert":[` + testItemJSON("i1", "g1") + `]},` +
		`"preferences":{"upsert":[{"person_hash":"` + testPersonHash + `","slot_minute":0}]}}`
	recorder := rig.post(statePath, body)
	// destination 7 is not owned by the app in a MemStore, so the batch is refused with nothing written.
	assertResponse(testInstance, recorder, http.StatusBadRequest, errBody("unknown destination", "invalid_reminder_state"))

	body = strings.Replace(body, `"destinations":[{"destination_id":7,"slot_minute":30,"enabled_types":["chore_due"]}]`, `"destinations":[]`, 1)
	recorder = rig.post(statePath, body)
	want := `{"applied":{"groups":{"upserted":1,"deleted":0},"items":{"upserted":1,"deleted":0},"preferences":{"upserted":1,"deleted":0}}}` + "\n"
	assertResponse(testInstance, recorder, http.StatusOK, want)
	if recorder.Header().Get("Cache-Control") != "no-store" {
		testInstance.Fatal("state response is cacheable")
	}

	item := rig.getPath("/v1/apps/" + keyApp + "/reminders/items/i1").Body.String()
	for _, fragment := range []string{`"stage_epoch":0`, `"expires_at":"2026-12-31T10:00:00Z"`, `"at":"2026-12-24T10:00:00Z"`, `"audience":[]`} {
		if !strings.Contains(item, fragment) {
			testInstance.Fatalf("item %s lacks %s", item, fragment)
		}
	}
	group := rig.getPath("/v1/apps/" + keyApp + "/reminders/groups/g1").Body.String()
	if !strings.Contains(group, `"members":["`+testPersonHash+`"]`) || !strings.Contains(group, `"destinations":[]`) {
		testInstance.Fatalf("group = %s", group)
	}

	changed := strings.Replace(testItemJSON("i1", "g1"), "2026-12-24T10:00:00Z", "2026-12-24T11:00:00Z", 1)
	rig.post(statePath, `{"items":{"upsert":[`+changed+`]}}`)
	if item := rig.getPath("/v1/apps/" + keyApp + "/reminders/items/i1").Body.String(); !strings.Contains(item, `"stage_epoch":1`) {
		testInstance.Fatalf("stage change did not bump the epoch: %s", item)
	}

	deleted := rig.post(statePath, `{"items":{"delete":["i1","missing"]},"groups":{"delete":["g1"]}}`)
	if !strings.Contains(deleted.Body.String(), `"items":{"upserted":0,"deleted":1}`) {
		testInstance.Fatalf("delete counts = %s", deleted.Body.String())
	}
	assertResponse(testInstance, rig.getPath("/v1/apps/"+keyApp+"/reminders/items/i1"), http.StatusNotFound, errBody("not found", "not_found"))
}

func TestReminderStatePreferenceEnabledDefaultsTrue(testInstance *testing.T) {
	cases := []struct {
		name    string
		enabled string
		want    string
	}{
		{"omitted", ``, `"enabled":true`},
		{"null", `,"enabled":null`, `"enabled":true`},
		{"true", `,"enabled":true`, `"enabled":true`},
		{"false", `,"enabled":false`, `"enabled":false`},
	}
	for _, testCase := range cases {
		testInstance.Run(testCase.name, func(testInstance *testing.T) {
			rig, _, _ := stateRig(testInstance)
			body := `{"preferences":{"upsert":[{"person_hash":"` + testPersonHash + `"` + testCase.enabled + `}]}}`
			if recorder := rig.post(statePath, body); recorder.Code != http.StatusOK {
				testInstance.Fatalf("post = %d %s", recorder.Code, recorder.Body.String())
			}
			got := rig.getPath("/v1/apps/" + keyApp + "/reminders/preferences/" + testPersonHash).Body.String()
			if !strings.Contains(got, testCase.want) {
				testInstance.Fatalf("preference = %s, want %s", got, testCase.want)
			}
			if strings.Contains(got, `"slot_minute"`) || strings.Contains(got, `"weekday"`) {
				testInstance.Fatalf("omitted slot_minute/weekday came back: %s", got)
			}
		})
	}
}

func TestReminderStatePreferenceExplicitZeroSlotKept(testInstance *testing.T) {
	rig, _, _ := stateRig(testInstance)
	rig.post(statePath, `{"preferences":{"upsert":[{"person_hash":"`+testPersonHash+`","slot_minute":0}]}}`)
	got := rig.getPath("/v1/apps/" + keyApp + "/reminders/preferences/" + testPersonHash).Body.String()
	if !strings.Contains(got, `"slot_minute":0`) {
		testInstance.Fatalf("explicit 0 slot lost: %s", got)
	}
	zero := `{"preferences":{"upsert":[{"person_hash":"` + testPersonHash + `","types":[{"type_id":"chore_due","personal_destination_id":0}]}]}}`
	recorder := rig.post(statePath, zero)
	if recorder.Code != http.StatusBadRequest || !strings.Contains(recorder.Body.String(), "personal_destination_id") {
		testInstance.Fatalf("zero personal_destination_id = %d %s", recorder.Code, recorder.Body.String())
	}
	zeroDays := `{"preferences":{"upsert":[{"person_hash":"` + testPersonHash + `","types":[{"type_id":"chore_due","cadence":"every_n_days","cadence_days":0}]}]}}`
	recorder = rig.post(statePath, zeroDays)
	if recorder.Code != http.StatusBadRequest || !strings.Contains(recorder.Body.String(), "cadence_days") {
		testInstance.Fatalf("zero cadence_days = %d %s", recorder.Code, recorder.Body.String())
	}
}

func TestReminderStateErrorTable(testInstance *testing.T) {
	cases := []struct {
		name   string
		err    error
		status int
		body   string
	}{
		{"validation", &reminders.ValidationError{Field: "items.upsert[3].label", Problem: "must be 1-200 characters"}, 400, errBody("items.upsert[3].label: must be 1-200 characters", "invalid_reminder_state")},
		{"unknown group", reminders.ErrUnknownGroup, 400, errBody("unknown group", "invalid_reminder_state")},
		{"unknown destination", reminders.ErrUnknownDestination, 400, errBody("unknown destination", "invalid_reminder_state")},
		{"group not found", reminders.ErrGroupNotFound, 404, errBody("not found", "not_found")},
		{"no catalog", reminders.ErrNoCatalog, 409, errBody("no catalog", "no_catalog")},
		{"snapshot not found", reminders.ErrSnapshotNotFound, 404, errBody("snapshot not found", "snapshot_not_found")},
		{"snapshot committed", reminders.ErrSnapshotCommitted, 409, errBody("snapshot already committed", "snapshot_committed")},
		{"snapshot inconsistent", reminders.ErrSnapshotInconsistent, 409, errBody("snapshot inconsistent", "snapshot_inconsistent")},
		{"snapshot expired", reminders.ErrSnapshotExpired, 410, errBody("snapshot expired", "snapshot_expired")},
		{"too many snapshots", reminders.ErrTooManySnapshots, 429, errBody("too many open snapshots", "too_many_snapshots")},
		{"cap items", &reminders.CapError{Kind: reminders.CapKindItems, Count: 3, Limit: 2}, 429, errBody("items cap exceeded", "over_cap")},
		{"cap items total", &reminders.CapError{Kind: reminders.CapKindItemsTotal, Count: 5, Limit: 4}, 429, errBody("items hard ceiling exceeded", "over_cap")},
		{"cap groups", &reminders.CapError{Kind: reminders.CapKindGroups, Count: 3, Limit: 2}, 429, errBody("groups cap exceeded", "over_cap")},
		{"cap persons", &reminders.CapError{Kind: reminders.CapKindPersons, Count: 4, Limit: 3}, 429, errBody("persons cap exceeded", "over_cap")},
		{"cap unknown kind", &reminders.CapError{Kind: "weird", Count: 1, Limit: 0}, 500, errBodyInternal},
		{"other error", errors.New("db is down"), 500, errBodyInternal},
	}
	for _, testCase := range cases {
		testInstance.Run(testCase.name, func(testInstance *testing.T) {
			fake := &fakeReminders{stateErr: testCase.err}
			rig := newRemindersRig(fake)
			recorder := rig.post(statePath, `{}`)
			assertResponse(testInstance, recorder, testCase.status, testCase.body)
			if recorder.Header().Get("Retry-After") != "" {
				testInstance.Fatal("a state error response carries Retry-After")
			}
			if testCase.status == http.StatusInternalServerError {
				logs := rig.logs.String()
				if !strings.Contains(logs, "level=ERROR") || !strings.Contains(logs, "path="+statePath) {
					testInstance.Fatalf("500 not logged at ERROR with the path: %s", logs)
				}
			} else if strings.Contains(rig.logs.String(), "level=ERROR") {
				testInstance.Fatalf("a %d wrote an ERROR log: %s", testCase.status, rig.logs.String())
			}
		})
	}
}

func TestReminderStateCapLogs(testInstance *testing.T) {
	fake := &fakeReminders{stateErr: &reminders.CapError{Kind: reminders.CapKindGroups, Count: 3, Limit: 2}}
	rig := newRemindersRig(fake)
	rig.post(statePath, `{}`)
	logs := rig.logs.String()
	for _, fragment := range []string{"app_id=" + keyApp, "kind=groups", "count=3", "limit=2"} {
		if !strings.Contains(logs, fragment) {
			testInstance.Fatalf("cap log lacks %s: %s", fragment, logs)
		}
	}
}

func TestReminderStateStoreRules(testInstance *testing.T) {
	testInstance.Run("no catalog", func(testInstance *testing.T) {
		rig := newRemindersRig(reminders.NewMemStore())
		assertResponse(testInstance, rig.post(statePath, `{}`), http.StatusConflict, errBody("no catalog", "no_catalog"))
	})
	testInstance.Run("unknown type", func(testInstance *testing.T) {
		rig, _, _ := stateRig(testInstance)
		rig.post(statePath, `{"groups":{"upsert":[`+testGroupJSON+`]}}`)
		bad := strings.Replace(testItemJSON("i1", "g1"), "chore_due", "nope", 1)
		recorder := rig.post(statePath, `{"items":{"upsert":[`+bad+`]}}`)
		if recorder.Code != http.StatusBadRequest || !strings.Contains(recorder.Body.String(), "items.upsert[0].type_id") {
			testInstance.Fatalf("unknown type = %d %s", recorder.Code, recorder.Body.String())
		}
	})
	testInstance.Run("unknown group", func(testInstance *testing.T) {
		rig, _, _ := stateRig(testInstance)
		recorder := rig.post(statePath, `{"items":{"upsert":[`+testItemJSON("i1", "nogroup")+`]}}`)
		assertResponse(testInstance, recorder, http.StatusBadRequest, errBody("unknown group", "invalid_reminder_state"))
	})
	testInstance.Run("cap plus one", func(testInstance *testing.T) {
		rig, store, _ := stateRig(testInstance)
		rig.post(statePath, `{"groups":{"upsert":[`+testGroupJSON+`]}}`)
		two := `{"items":{"upsert":[` + testItemJSON("i1", "g1") + `,` + testItemJSON("i2", "g1") + `]}}`
		if recorder := rig.post(statePath, two); recorder.Code != http.StatusOK {
			testInstance.Fatalf("at cap = %d %s", recorder.Code, recorder.Body.String())
		}
		recorder := rig.post(statePath, `{"items":{"upsert":[`+testItemJSON("i3", "g1")+`]}}`)
		assertResponse(testInstance, recorder, http.StatusTooManyRequests, errBody("items cap exceeded", "over_cap"))
		if _, err := store.GetItem(testInstance.Context(), keyApp, "i3"); !errors.Is(err, reminders.ErrItemNotFound) {
			testInstance.Fatalf("capped item was written: %v", err)
		}
		logs := rig.logs.String()
		for _, fragment := range []string{"app_id=" + keyApp, "kind=items", "count=3", "limit=2"} {
			if !strings.Contains(logs, fragment) {
				testInstance.Fatalf("cap log lacks %s: %s", fragment, logs)
			}
		}
	})
}

func TestReminderStateBodyCap(testInstance *testing.T) {
	valid := `{"groups":{"upsert":[` + testGroupJSON + `]}}`
	padded := valid + strings.Repeat(" ", maxReminderStateBodyBytes-len(valid))
	rig, _, _ := stateRig(testInstance)
	if recorder := rig.post(statePath, padded); recorder.Code != http.StatusOK {
		testInstance.Fatalf("exactly 256 KiB = %d %s", recorder.Code, recorder.Body.String())
	}
	fake := &fakeReminders{}
	fakeRig := newRemindersRig(fake)
	assertResponse(testInstance, fakeRig.post(statePath, padded+" "), http.StatusRequestEntityTooLarge, `{"error":"request body too large"}`+"\n")
	if fake.totalCalls() != 0 {
		testInstance.Fatal("store called for an oversized body")
	}
}

func TestReminderStateMalformedBodies(testInstance *testing.T) {
	cases := []struct{ name, body string }{
		{"empty", ``},
		{"not json", `{"groups":`},
		{"unknown key", `{"zzsecret":1}`},
		{"unknown nested key", `{"groups":{"upsert":[{"key":"g","label":"G","zzsecret":1}]}}`},
		{"client expires_at", `{"items":{"upsert":[{"key":"i","expires_at":"2026-12-24T10:00:00Z"}]}}`},
		{"wrong type", `{"groups":{"upsert":"x"}}`},
		{"trailing data", `{} {}`},
		{"null body", `null`},
		{"array body", `[]`},
		{"wrong scalar type", `{"preferences":{"upsert":[{"person_hash":"x","enabled":"yes"}]}}`},
		{"stage at number", `{"items":{"upsert":[{"key":"i","stages":[{"name":"due","at":5}]}]}}`},
		{"bad stage at", `{"items":{"upsert":[{"key":"i","stages":[{"name":"due","at":"yesterday"}]}]}}`},
	}
	for _, testCase := range cases {
		testInstance.Run(testCase.name, func(testInstance *testing.T) {
			fake := &fakeReminders{}
			rig := newRemindersRig(fake)
			recorder := rig.post(statePath, testCase.body)
			if recorder.Code != http.StatusBadRequest || !strings.Contains(recorder.Body.String(), `"code":"invalid_reminder_state"`) {
				testInstance.Fatalf("status = %d body = %s", recorder.Code, recorder.Body.String())
			}
			if strings.Contains(recorder.Body.String(), "zzsecret") || strings.Contains(recorder.Body.String(), "yesterday") {
				testInstance.Fatalf("response echoes input: %s", recorder.Body.String())
			}
			if fake.totalCalls() != 0 {
				testInstance.Fatal("store called for a handler-level error")
			}
		})
	}
	testInstance.Run("before catalog check", func(testInstance *testing.T) {
		rig := newRemindersRig(reminders.NewMemStore())
		if recorder := rig.post(statePath, `{"zzsecret":1}`); recorder.Code != http.StatusBadRequest {
			testInstance.Fatalf("status = %d", recorder.Code)
		}
	})
}

func TestReminderStateGetPathKeys(testInstance *testing.T) {
	fake := &fakeReminders{}
	rig := newRemindersRig(fake)
	base := "/v1/apps/" + keyApp + "/reminders/"
	invalid := []string{
		base + "groups/" + strings.Repeat("a", 129),
		base + "groups/%00",
		base + "items/%FF",
		base + "items/" + strings.Repeat("a", 129),
		base + "preferences/not-a-hash",
		base + "preferences/%00",
		commitPath("ABCDEF"),
	}
	for _, path := range invalid {
		method := http.MethodGet
		if strings.HasSuffix(path, "/commit") {
			method = http.MethodPost
		}
		recorder := rig.do(method, path, "", bearerKey)
		if recorder.Code != http.StatusBadRequest || !strings.Contains(recorder.Body.String(), `"code":"invalid_reminder_state"`) {
			testInstance.Fatalf("%s = %d %s", path, recorder.Code, recorder.Body.String())
		}
	}
	if fake.totalCalls() != 0 {
		testInstance.Fatal("store called for an invalid path key")
	}
	for _, path := range []string{base + "groups/", base + "items/", base + "preferences/"} {
		if recorder := rig.getPath(path); recorder.Code != http.StatusNotFound {
			testInstance.Fatalf("empty segment %s = %d, want mux 404", path, recorder.Code)
		}
	}
	if fake.totalCalls() != 0 {
		testInstance.Fatal("an empty key segment reached the handler")
	}
}

func TestReminderStateSlashKeyRoundTrip(testInstance *testing.T) {
	rig, _, _ := stateRig(testInstance)
	if recorder := rig.post(statePath, `{"groups":{"upsert":[{"key":"a/b","label":"G"}]}}`); recorder.Code != http.StatusOK {
		testInstance.Fatalf("post = %d %s", recorder.Code, recorder.Body.String())
	}
	recorder := rig.getPath("/v1/apps/" + keyApp + "/reminders/groups/a%2Fb")
	if recorder.Code != http.StatusOK || !strings.Contains(recorder.Body.String(), `"key":"a/b"`) {
		testInstance.Fatalf("get = %d %s", recorder.Code, recorder.Body.String())
	}
}

func TestReminderStateStageTimeNormalizedToUTC(testInstance *testing.T) {
	rig, _, _ := stateRig(testInstance)
	item := strings.Replace(testItemJSON("tz", "g1"), "2026-12-24T10:00:00Z", "2026-12-24T12:00:00+02:00", 1)
	if recorder := rig.post(statePath, `{"groups":{"upsert":[`+testGroupJSON+`]},"items":{"upsert":[`+item+`]}}`); recorder.Code != http.StatusOK {
		testInstance.Fatalf("post = %d %s", recorder.Code, recorder.Body.String())
	}
	body := rig.getPath("/v1/apps/" + keyApp + "/reminders/items/tz").Body.String()
	if !strings.Contains(body, `"at":"2026-12-24T10:00:00Z"`) {
		testInstance.Fatalf("stage time not normalized to UTC: %s", body)
	}
}

func TestReminderStateItemSlashKeyAndEmptySnapshotCommit(testInstance *testing.T) {
	rig, _, _ := stateRig(testInstance)
	seed := `{"groups":{"upsert":[` + testGroupJSON + `]},"items":{"upsert":[` + testItemJSON("a/b", "g1") + `]},` +
		`"preferences":{"upsert":[{"person_hash":"` + testPersonHash + `"}]}}`
	if recorder := rig.post(statePath, seed); recorder.Code != http.StatusOK {
		testInstance.Fatalf("seed = %d %s", recorder.Code, recorder.Body.String())
	}
	if recorder := rig.getPath("/v1/apps/" + keyApp + "/reminders/items/a%2Fb"); recorder.Code != http.StatusOK ||
		!strings.Contains(recorder.Body.String(), `"key":"a/b"`) {
		testInstance.Fatalf("item get = %d %s", recorder.Code, recorder.Body.String())
	}
	// A snapshot with no chunks is a resync to empty: the whole mirror is deleted.
	snapshotID := openSnapshot(testInstance, rig)
	want := `{"snapshot_id":"` + snapshotID + `","deleted":{"groups":1,"items":1,"preferences":1}}` + "\n"
	assertResponse(testInstance, rig.post(commitPath(snapshotID), ""), http.StatusOK, want)
	assertResponse(testInstance, rig.getPath("/v1/apps/"+keyApp+"/reminders/groups/g1"), http.StatusNotFound, errBody("not found", "not_found"))
	assertResponse(testInstance, rig.getPath("/v1/apps/"+keyApp+"/reminders/preferences/"+testPersonHash), http.StatusNotFound, errBody("not found", "not_found"))
}

func TestReminderStateResponseWireMapping(testInstance *testing.T) {
	rig, store, _ := stateRig(testInstance)
	store.AddAppDestination(keyApp, 7)
	item := `{"key":"i1","group_key":"g1","type_id":"chore_due","label":"L","url":"https://example.com/i1",` +
		`"actor_person_hash":"` + testOtherPersonHash + `","audience":["` + testPersonHash + `"],` +
		`"stages":[{"name":"due","at":"2026-12-24T10:00:00Z"}]}`
	preference := `{"person_hash":"` + testPersonHash + `","time_zone":"Europe/Paris","slot_minute":30,"weekday":2,` +
		`"groups":[{"group_key":"g1","opted_in":true}],` +
		`"types":[{"type_id":"chore_due","enabled":false,"routing":"personal","personal_destination_id":5,"cadence":"every_n_days","cadence_days":3}],` +
		`"items":[{"item_key":"i1","muted":true,"enabled":true,"cadence":"every_n_days","cadence_days":4}]}`
	body := `{"groups":{"upsert":[{"key":"g1","label":"G","time_zone":"Europe/Paris","url":"https://example.com/g1","members":["` + testPersonHash + `"],` +
		`"destinations":[{"destination_id":7,"slot_minute":45,"enabled_types":["chore_due"]}]}]},` +
		`"items":{"upsert":[` + item + `]},"preferences":{"upsert":[` + preference + `]}}`
	if recorder := rig.post(statePath, body); recorder.Code != http.StatusOK {
		testInstance.Fatalf("post = %d %s", recorder.Code, recorder.Body.String())
	}
	cases := []struct {
		name      string
		path      string
		fragments []string
	}{
		{"preference", "preferences/" + testPersonHash, []string{
			`"time_zone":"Europe/Paris"`, `"slot_minute":30`, `"weekday":2`, `"enabled":true`,
			`"groups":[{"group_key":"g1","opted_in":true}]`,
			`"types":[{"type_id":"chore_due","enabled":false,"routing":"personal","personal_destination_id":5,"personal_destination_ids":[5],"cadence":"every_n_days","cadence_days":3}]`,
			`"items":[{"item_key":"i1","muted":true,"enabled":true,"cadence":"every_n_days","cadence_days":4}]`,
		}},
		{"item", "items/i1", []string{
			`"url":"https://example.com/i1"`, `"actor_person_hash":"` + testOtherPersonHash + `"`,
			`"audience":["` + testPersonHash + `"]`, `"group_key":"g1"`, `"type_id":"chore_due"`,
			`"stages":[{"name":"due","at":"2026-12-24T10:00:00Z"}]`,
		}},
		{"group", "groups/g1", []string{
			`"time_zone":"Europe/Paris"`, `"url":"https://example.com/g1"`, `"members":["` + testPersonHash + `"]`,
			`"destinations":[{"destination_id":7,"slot_minute":45,"enabled_types":["chore_due"]}]`,
		}},
	}
	for _, testCase := range cases {
		got := rig.getPath("/v1/apps/" + keyApp + "/reminders/" + testCase.path).Body.String()
		for _, fragment := range testCase.fragments {
			if !strings.Contains(got, fragment) {
				testInstance.Errorf("%s response %s lacks %s", testCase.name, got, fragment)
			}
		}
	}
}

func TestReminderStatePreferenceDestinationListWire(testInstance *testing.T) {
	preferenceBody := func(typeFields string) string {
		return `{"preferences":{"upsert":[{"person_hash":"` + testPersonHash + `","types":[{"type_id":"chore_due"` + typeFields + `}]}]}}`
	}
	readTypes := func(rig *remindersRig) string {
		got := rig.getPath("/v1/apps/" + keyApp + "/reminders/preferences/" + testPersonHash).Body.String()
		start := strings.Index(got, `"types":[`)
		end := strings.Index(got, `,"items"`)
		if start < 0 || end < start {
			testInstance.Fatalf("read body = %s", got)
		}
		return got[start:end]
	}
	cases := []struct{ name, sent, want string }{
		{"no ids", ``, `"types":[{"type_id":"chore_due"}]`},
		{"empty list", `,"personal_destination_ids":[]`, `"types":[{"type_id":"chore_due"}]`},
		{"one id", `,"personal_destination_ids":[5]`, `"types":[{"type_id":"chore_due","personal_destination_id":5,"personal_destination_ids":[5]}]`},
		{"two ids", `,"personal_destination_ids":[5,6]`, `"types":[{"type_id":"chore_due","personal_destination_ids":[5,6]}]`},
		{"old id only", `,"personal_destination_id":5`, `"types":[{"type_id":"chore_due","personal_destination_id":5,"personal_destination_ids":[5]}]`},
	}
	for _, testCase := range cases {
		testInstance.Run(testCase.name, func(testInstance *testing.T) {
			rig, _, _ := stateRig(testInstance)
			if recorder := rig.post(statePath, preferenceBody(testCase.sent)); recorder.Code != http.StatusOK {
				testInstance.Fatalf("post = %d %s", recorder.Code, recorder.Body.String())
			}
			first := readTypes(rig)
			if first != testCase.want {
				testInstance.Fatalf("read = %s, want %s", first, testCase.want)
			}
			// What was read can be pushed back unchanged and stores the same value.
			echoed := first[len(`"types":`):]
			echo := `{"preferences":{"upsert":[{"person_hash":"` + testPersonHash + `","types":` + echoed + `}]}}`
			if recorder := rig.post(statePath, echo); recorder.Code != http.StatusOK {
				testInstance.Fatalf("echo post = %d %s", recorder.Code, recorder.Body.String())
			}
			if second := readTypes(rig); second != first {
				testInstance.Fatalf("after echo = %s, want %s", second, first)
			}
		})
	}
}

// overCapIDs is 51 distinct positive ids, one more than the per-type cap.
func overCapIDs() string {
	ids := make([]string, 0, reminders.MaxPersonalDestinationsPerType+1)
	for id := 1; id <= reminders.MaxPersonalDestinationsPerType+1; id++ {
		ids = append(ids, strconv.Itoa(id))
	}
	return strings.Join(ids, ",")
}

func TestReminderStatePreferenceDestinationListRefusals(testInstance *testing.T) {
	for name, fields := range map[string]string{
		"empty list with old id": `,"personal_destination_id":5,"personal_destination_ids":[]`,
		"disagreeing":            `,"personal_destination_id":5,"personal_destination_ids":[6]`,
		"duplicate":              `,"personal_destination_ids":[5,5]`,
		"non positive":           `,"personal_destination_ids":[0]`,
		"over the cap":           `,"personal_destination_ids":[` + overCapIDs() + `]`,
		"unknown key":            `,"personal_destination_idz":[5]`,
	} {
		testInstance.Run(name, func(testInstance *testing.T) {
			rig, _, _ := stateRig(testInstance)
			body := `{"preferences":{"upsert":[{"person_hash":"` + testPersonHash + `","types":[{"type_id":"chore_due"` + fields + `}]}]}}`
			recorder := rig.post(statePath, body)
			if recorder.Code != http.StatusBadRequest || !strings.Contains(recorder.Body.String(), "invalid_reminder_state") {
				testInstance.Fatalf("post = %d %s", recorder.Code, recorder.Body.String())
			}
		})
	}
}

func TestReminderStateGroupDestinationSlotRequired(testInstance *testing.T) {
	destinationBody := func(slot string) string {
		return `{"groups":{"upsert":[{"key":"g1","label":"G","destinations":[{"destination_id":7` + slot + `,"enabled_types":["chore_due"]}]}]}}`
	}
	for name, slot := range map[string]string{"omitted": ``, "null": `,"slot_minute":null`} {
		testInstance.Run(name, func(testInstance *testing.T) {
			fake := &fakeReminders{}
			rig := newRemindersRig(fake)
			recorder := rig.post(statePath, destinationBody(slot))
			assertResponse(testInstance, recorder, http.StatusBadRequest,
				errBody("groups.upsert[0].destinations[0].slot_minute: is required", "invalid_reminder_state"))
			if fake.totalCalls() != 0 {
				testInstance.Fatal("store called for a destination without slot_minute")
			}
		})
	}
	testInstance.Run("explicit zero", func(testInstance *testing.T) {
		rig, store, _ := stateRig(testInstance)
		store.AddAppDestination(keyApp, 7)
		recorder := rig.post(statePath, destinationBody(`,"slot_minute":0`))
		if recorder.Code != http.StatusOK {
			testInstance.Fatalf("post = %d %s", recorder.Code, recorder.Body.String())
		}
		got := rig.getPath("/v1/apps/" + keyApp + "/reminders/groups/g1").Body.String()
		if !strings.Contains(got, `"destination_id":7,"slot_minute":0`) {
			testInstance.Fatalf("group = %s", got)
		}
	})
}

func TestReminderStateGetMissing(testInstance *testing.T) {
	rig, _, _ := stateRig(testInstance)
	for _, path := range []string{"groups/g1", "items/i1", "preferences/" + testOtherPersonHash} {
		assertResponse(testInstance, rig.getPath("/v1/apps/"+keyApp+"/reminders/"+path), http.StatusNotFound, errBody("not found", "not_found"))
	}
}

func TestReminderSnapshotOpenAndBodies(testInstance *testing.T) {
	rig, _, clock := stateRig(testInstance)
	recorder := rig.post(snapshotsPath, "{}")
	if recorder.Code != http.StatusCreated {
		testInstance.Fatalf("open = %d %s", recorder.Code, recorder.Body.String())
	}
	var opened struct {
		SnapshotID string `json:"snapshot_id"`
		ExpiresAt  string `json:"expires_at"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &opened); err != nil {
		testInstance.Fatal(err)
	}
	if !hexSnapshotPattern.MatchString(opened.SnapshotID) {
		testInstance.Fatalf("snapshot id = %q", opened.SnapshotID)
	}
	if want := clock.Add(time.Hour).Format(time.RFC3339Nano); opened.ExpiresAt != want {
		testInstance.Fatalf("expires_at = %s, want %s", opened.ExpiresAt, want)
	}
	if recorder := rig.post(snapshotsPath, `{"a":1}`); recorder.Code != http.StatusBadRequest {
		testInstance.Fatalf("non-empty object body = %d", recorder.Code)
	}
	fake := &fakeReminders{}
	fakeRig := newRemindersRig(fake)
	padded := "{}" + strings.Repeat(" ", maxReminderSnapshotBodyBytes-2)
	if recorder := fakeRig.post(snapshotsPath, padded); recorder.Code != http.StatusCreated {
		testInstance.Fatalf("exactly 1 KiB = %d", recorder.Code)
	}
	calls := fake.totalCalls()
	assertResponse(testInstance, fakeRig.post(snapshotsPath, padded+" "), http.StatusRequestEntityTooLarge, `{"error":"request body too large"}`+"\n")
	assertResponse(testInstance, fakeRig.post(commitPath(testSnapshotID), padded+" "), http.StatusRequestEntityTooLarge, `{"error":"request body too large"}`+"\n")
	if fake.totalCalls() != calls {
		testInstance.Fatal("store called for an oversized snapshot body")
	}
}

func TestReminderSnapshotNoCatalog(testInstance *testing.T) {
	rig := newRemindersRig(reminders.NewMemStore())
	assertResponse(testInstance, rig.post(snapshotsPath, ""), http.StatusConflict, errBody("no catalog", "no_catalog"))
	assertResponse(testInstance, rig.post(commitPath(testSnapshotID), ""), http.StatusConflict, errBody("no catalog", "no_catalog"))
}

func TestReminderSnapshotResyncAndCommitLog(testInstance *testing.T) {
	rig, store, _ := stateRig(testInstance)
	rig.post(statePath, `{"groups":{"upsert":[{"key":"old","label":"Old"}]}}`)
	snapshotID := openSnapshot(testInstance, rig)
	chunk := `{"snapshot_id":"` + snapshotID + `","groups":{"upsert":[` + testGroupJSON + `]},"items":{"upsert":[` + testItemJSON("i1", "g1") + `]}}`
	if recorder := rig.post(statePath, chunk); recorder.Code != http.StatusOK {
		testInstance.Fatalf("chunk = %d %s", recorder.Code, recorder.Body.String())
	}
	deleteInSnapshot := `{"snapshot_id":"` + snapshotID + `","groups":{"delete":["g1"]}}`
	if recorder := rig.post(statePath, deleteInSnapshot); recorder.Code != http.StatusBadRequest {
		testInstance.Fatalf("delete in snapshot = %d", recorder.Code)
	}
	orphan := `{"snapshot_id":"` + snapshotID + `","items":{"upsert":[` + testItemJSON("i2", "old") + `]}}`
	if recorder := rig.post(statePath, orphan); recorder.Code != http.StatusBadRequest || !strings.Contains(recorder.Body.String(), "group not in snapshot") {
		testInstance.Fatalf("group not in snapshot = %d %s", recorder.Code, recorder.Body.String())
	}

	recorder := rig.post(commitPath(snapshotID), "")
	want := `{"snapshot_id":"` + snapshotID + `","deleted":{"groups":1,"items":0,"preferences":0}}` + "\n"
	assertResponse(testInstance, recorder, http.StatusOK, want)
	if _, err := store.GetGroup(testInstance.Context(), keyApp, "old"); !errors.Is(err, reminders.ErrGroupNotFound) {
		testInstance.Fatalf("unstamped group survived the commit: %v", err)
	}
	logs := rig.logs.String()
	for _, fragment := range []string{"app_id=" + keyApp, "snapshot_id=" + snapshotID, "deleted_groups=1", "deleted_items=0", "duration="} {
		if !strings.Contains(logs, fragment) {
			testInstance.Fatalf("commit log lacks %s: %s", fragment, logs)
		}
	}
	assertResponse(testInstance, rig.post(commitPath(snapshotID), ""), http.StatusConflict, errBody("snapshot already committed", "snapshot_committed"))
	if recorder := rig.post(statePath, chunk); recorder.Code != http.StatusConflict {
		testInstance.Fatalf("chunk after commit = %d", recorder.Code)
	}
}

func TestReminderSnapshotInconsistentCommitLogged(testInstance *testing.T) {
	fake := &fakeReminders{stateErr: reminders.ErrSnapshotInconsistent}
	rig := newRemindersRig(fake)
	assertResponse(testInstance, rig.post(commitPath(testSnapshotID), ""), http.StatusConflict, errBody("snapshot inconsistent", "snapshot_inconsistent"))
	logs := rig.logs.String()
	for _, fragment := range []string{"app_id=" + keyApp, "snapshot_id=" + testSnapshotID, "deleted_groups=0", "duration="} {
		if !strings.Contains(logs, fragment) {
			testInstance.Fatalf("refusal log lacks %s: %s", fragment, logs)
		}
	}
}

func TestReminderSnapshotTTL(testInstance *testing.T) {
	rig, _, clock := stateRig(testInstance)
	snapshotID := openSnapshot(testInstance, rig)
	chunk := `{"snapshot_id":"` + snapshotID + `","groups":{"upsert":[` + testGroupJSON + `]}}`
	// Precedence: a body error against an expired snapshot is the 410, not the body's 400.
	badBody := `{"snapshot_id":"` + snapshotID + `","groups":{"upsert":[{"key":"g1","label":""}]}}`

	*clock = stateNow.Add(time.Hour - time.Nanosecond)
	if recorder := rig.post(statePath, chunk); recorder.Code != http.StatusOK {
		testInstance.Fatalf("just before expiry = %d %s", recorder.Code, recorder.Body.String())
	}
	*clock = stateNow.Add(time.Hour)
	for attempt := 0; attempt < 2; attempt++ {
		assertResponse(testInstance, rig.post(commitPath(snapshotID), ""), http.StatusGone, errBody("snapshot expired", "snapshot_expired"))
		assertResponse(testInstance, rig.post(statePath, chunk), http.StatusGone, errBody("snapshot expired", "snapshot_expired"))
	}
	assertResponse(testInstance, rig.post(statePath, badBody), http.StatusGone, errBody("snapshot expired", "snapshot_expired"))
	// A non-expired snapshot with a body error is the body's 400.
	*clock = stateNow
	live := openSnapshot(testInstance, rig)
	liveBad := strings.Replace(badBody, snapshotID, live, 1)
	if recorder := rig.post(statePath, liveBad); recorder.Code != http.StatusBadRequest {
		testInstance.Fatalf("body error on a live snapshot = %d", recorder.Code)
	}
}

func TestReminderSnapshotCommittedPastTTLThenPurged(testInstance *testing.T) {
	rig, _, clock := stateRig(testInstance)
	snapshotID := openSnapshot(testInstance, rig)
	if recorder := rig.post(commitPath(snapshotID), ""); recorder.Code != http.StatusOK {
		testInstance.Fatalf("commit = %d", recorder.Code)
	}
	*clock = stateNow.Add(2 * time.Hour)
	assertResponse(testInstance, rig.post(commitPath(snapshotID), ""), http.StatusConflict, errBody("snapshot already committed", "snapshot_committed"))
	chunk := `{"snapshot_id":"` + snapshotID + `"}`
	assertResponse(testInstance, rig.post(statePath, chunk), http.StatusConflict, errBody("snapshot already committed", "snapshot_committed"))
	openSnapshot(testInstance, rig)
	assertResponse(testInstance, rig.post(commitPath(snapshotID), ""), http.StatusNotFound, errBody("snapshot not found", "snapshot_not_found"))
	assertResponse(testInstance, rig.post(statePath, chunk), http.StatusNotFound, errBody("snapshot not found", "snapshot_not_found"))
}

func TestReminderSnapshotTooManyOpen(testInstance *testing.T) {
	rig, _, clock := stateRig(testInstance)
	for open := 0; open < reminders.MaxOpenSnapshots; open++ {
		openSnapshot(testInstance, rig)
	}
	recorder := rig.post(snapshotsPath, "")
	assertResponse(testInstance, recorder, http.StatusTooManyRequests, errBody("too many open snapshots", "too_many_snapshots"))
	if recorder.Header().Get("Retry-After") != "" {
		testInstance.Fatal("429 carries Retry-After")
	}
	logs := rig.logs.String()
	for _, fragment := range []string{"level=WARN", "app_id=" + keyApp, "kind=snapshots", "limit=" + strconv.Itoa(reminders.MaxOpenSnapshots)} {
		if !strings.Contains(logs, fragment) {
			testInstance.Fatalf("429 log lacks %s: %s", fragment, logs)
		}
	}
	*clock = stateNow.Add(time.Hour)
	openSnapshot(testInstance, rig)
}

func TestReminderStateSentinelNeverLogged(testInstance *testing.T) {
	fake := &fakeReminders{stateErr: errors.New("boom")}
	rig := newRemindersRig(fake)
	rig.post(statePath, `{"groups":{"upsert":[{"key":"SENTINEL-body-value","label":"G"}]}}`)
	if strings.Contains(rig.logs.String(), "SENTINEL-body-value") {
		testInstance.Fatalf("request body reached the logs: %s", rig.logs.String())
	}
}

func TestReminderStateWireConversion(testInstance *testing.T) {
	fake := &fakeReminders{}
	rig := newRemindersRig(fake)
	body := `{"preferences":{"upsert":[{"person_hash":"` + testPersonHash + `","enabled":null,"weekday":null,` +
		`"types":[{"type_id":"t","enabled":false,"cadence_days":0}],"items":[{"item_key":"i","muted":true}]}]}}`
	if recorder := rig.post(statePath, body); recorder.Code != http.StatusOK {
		testInstance.Fatalf("post = %d %s", recorder.Code, recorder.Body.String())
	}
	preference := fake.lastBatch.UpsertPreferences[0]
	if !preference.Enabled || preference.Weekday != nil || preference.SlotMinute != nil {
		testInstance.Fatalf("preference = %+v", preference)
	}
	prefType := preference.Types[0]
	if prefType.Enabled == nil || *prefType.Enabled || prefType.CadenceDays == nil || *prefType.CadenceDays != 0 {
		testInstance.Fatalf("type = %+v, want explicit false and explicit 0 kept", prefType)
	}
	if !preference.Items[0].Muted {
		testInstance.Fatal("muted lost")
	}
}
