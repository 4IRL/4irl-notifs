package httpapi

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
)

const (
	listApp      = "chores4irl"
	listOtherApp = "other_app"
	listBase     = "/v1/admin/reminders/apps/" + listApp

	hashLetters = "abcdefghijklmnopqrstuvwxyz234567"
)

// listHash returns a valid person hash for n (n < 1024).
func listHash(number int) string {
	return "aaaaaaaaaaaaaa" + string(hashLetters[number/32]) + string(hashLetters[number%32])
}

func listPeriodKey(number int) string { return fmt.Sprintf("rem1:%064x", number) }

// fakeDestinationMap resolves destinations from a map and counts calls.
type fakeDestinationMap struct {
	known map[int64]registry.AppDestination
	err   error
	calls atomic.Int64
}

func (fake *fakeDestinationMap) AppDestinationsByID(_ context.Context, _ string, ids []int64) (map[int64]registry.AppDestination, error) {
	fake.calls.Add(1)
	if fake.err != nil {
		return nil, fake.err
	}
	found := map[int64]registry.AppDestination{}
	for _, id := range ids {
		if destination, ok := fake.known[id]; ok {
			found[id] = destination
		}
	}
	return found, nil
}

func newListHarness(testInstance *testing.T) *adminRemindersHarness {
	testInstance.Helper()
	harness := newAdminRemindersHarness(testInstance, true)
	harness.config.ReminderAppLookup = fakeReminderAppLookup{known: map[string]bool{listApp: true, listOtherApp: true}}
	return harness
}

func mustOK(testInstance *testing.T, err error, what string) {
	testInstance.Helper()
	if err != nil {
		testInstance.Fatalf("%s: %v", what, err)
	}
}

func seedListGroups(testInstance *testing.T, harness *adminRemindersHarness, appID string, count int) {
	testInstance.Helper()
	groups := make([]reminders.Group, 0, count)
	for index := range count {
		groups = append(groups, reminders.Group{Key: fmt.Sprintf("g%03d", index), Label: "Group", Members: []string{listHash(1)}})
	}
	mustOK(testInstance, harness.store.UpsertGroups(context.Background(), appID, groups, adminRemindersNow), "upsert groups")
}

func seedListItems(testInstance *testing.T, harness *adminRemindersHarness, appID string, count int) {
	testInstance.Helper()
	seedListGroups(testInstance, harness, appID, 1)
	items := make([]reminders.Item, 0, count)
	for index := range count {
		items = append(items, reminders.Item{
			Key: fmt.Sprintf("i%03d", index), GroupKey: "g000", TypeID: "t1", Label: "Item",
			Stages:    []reminders.Stage{{Name: "due", At: adminRemindersNow.Add(time.Hour)}},
			ExpiresAt: adminRemindersNow.Add(48 * time.Hour),
		})
	}
	mustOK(testInstance, harness.store.UpsertItems(context.Background(), appID, items, adminRemindersNow), "upsert items")
}

func seedListPreferences(testInstance *testing.T, harness *adminRemindersHarness, appID string, count int) {
	testInstance.Helper()
	preferences := make([]reminders.Preference, 0, count)
	for index := range count {
		preferences = append(preferences, reminders.Preference{PersonHash: listHash(index), Enabled: true})
	}
	_, err := harness.store.ApplyBatch(context.Background(), appID, reminders.Batch{UpsertPreferences: preferences}, adminRemindersNow)
	mustOK(testInstance, err, "apply preferences")
}

// seedListFire inserts one ledger row created at created and completes it as requested (empty status
// leaves it claimed).
func seedListFire(
	testInstance *testing.T, harness *adminRemindersHarness, number int, key reminders.FireKey, created time.Time,
	status reminders.Status, outcome reminders.Outcome, reason reminders.Reason,
) reminders.Fire {
	testInstance.Helper()
	key.AppID = listApp
	if key.TypeID == "" {
		key.TypeID = "t1"
	}
	claim, err := harness.store.ClaimFire(context.Background(), reminders.FireClaim{
		Key: key, PeriodKey: listPeriodKey(number), PeriodTuple: fmt.Sprintf("tuple-%d", number),
		SlotAt: created, Zone: "Europe/Paris", ReclaimBefore: created,
	}, created)
	mustOK(testInstance, err, "claim fire")
	if status == "" {
		return claim.Fire
	}
	fire, err := harness.store.CompleteFire(context.Background(), reminders.FireCompletion{
		ID: claim.Fire.ID, ClaimedAt: claim.Fire.ClaimedAt, Status: status, Outcome: outcome, Reason: reason,
	}, created)
	mustOK(testInstance, err, "complete fire")
	return fire
}

func personKey(number int) reminders.FireKey {
	return reminders.FireKey{Target: reminders.Target{Kind: reminders.TargetPerson, Ref: listHash(number)}, ItemKey: "i000", GroupKey: "g000"}
}

func seedListFires(testInstance *testing.T, harness *adminRemindersHarness, count int) {
	testInstance.Helper()
	for index := range count {
		seedListFire(testInstance, harness, index+1, personKey(index%5), adminRemindersNow.Add(time.Duration(index)*time.Second),
			reminders.StatusSent, reminders.OutcomeSent, "")
	}
}

type listPage struct {
	rows []map[string]any
	next *string
	raw  string
}

func getListPage(testInstance *testing.T, harness *adminRemindersHarness, route, query string) listPage {
	testInstance.Helper()
	path := listBase + "/" + route
	if query != "" {
		path += "?" + query
	}
	recorder := harness.do(http.MethodGet, path, "")
	if recorder.Code != http.StatusOK {
		testInstance.Fatalf("GET %s = %d %s", path, recorder.Code, recorder.Body.String())
	}
	var decoded map[string]json.RawMessage
	mustOK(testInstance, json.Unmarshal(recorder.Body.Bytes(), &decoded), "decode page")
	if len(decoded) != 2 {
		testInstance.Fatalf("page keys = %v, want %s and next_cursor", decoded, route)
	}
	if string(decoded[route]) == "null" {
		testInstance.Fatalf("%s array is null", route)
	}
	page := listPage{raw: recorder.Body.String()}
	mustOK(testInstance, json.Unmarshal(decoded[route], &page.rows), "decode rows")
	mustOK(testInstance, json.Unmarshal(decoded["next_cursor"], &page.next), "decode next_cursor")
	return page
}

func nextQuery(page listPage, extra string) string {
	query := "cursor=" + url.QueryEscape(*page.next)
	if extra != "" {
		query += "&" + extra
	}
	return query
}

var listRoutes = []struct {
	route      string
	seed       func(*testing.T, *adminRemindersHarness, int)
	idField    string
	defaultLen int
	maxLen     int
}{
	{"groups", func(t *testing.T, h *adminRemindersHarness, n int) { seedListGroups(t, h, listApp, n) }, "group_key", 25, 100},
	{"items", func(t *testing.T, h *adminRemindersHarness, n int) { seedListItems(t, h, listApp, n) }, "item_id", 25, 100},
	{"preferences", func(t *testing.T, h *adminRemindersHarness, n int) { seedListPreferences(t, h, listApp, n) }, "person_hash", 25, 100},
	{"fires", seedListFires, "type", 50, 200},
}

func TestAdminRemindersListsAppChecks(testInstance *testing.T) {
	for _, route := range listRoutes {
		testInstance.Run(route.route, func(testInstance *testing.T) {
			harness := newListHarness(testInstance)
			assertResponse(testInstance, harness.do(http.MethodGet, "/v1/admin/reminders/apps/Bad%20App/"+route.route, ""),
				http.StatusBadRequest, `{"error":"invalid app_id"}`+"\n")
			assertResponse(testInstance, harness.do(http.MethodGet, "/v1/admin/reminders/apps/nope_app/"+route.route, ""),
				http.StatusNotFound, `{"error":"unknown app","code":"unknown_app"}`+"\n")
			harness.config.ReminderAppLookup = fakeReminderAppLookup{err: errors.New("boom")}
			assertResponse(testInstance, harness.do(http.MethodGet, listBase+"/"+route.route, ""),
				http.StatusServiceUnavailable, `{"error":"app lookup unavailable"}`+"\n")
		})
	}
}

func TestAdminRemindersListLimits(testInstance *testing.T) {
	for _, route := range listRoutes {
		testInstance.Run(route.route, func(testInstance *testing.T) {
			harness := newListHarness(testInstance)
			route.seed(testInstance, harness, route.maxLen+10)

			page := getListPage(testInstance, harness, route.route, "")
			if len(page.rows) != route.defaultLen || page.next == nil {
				testInstance.Errorf("default page = %d rows, next %v; want %d and a cursor", len(page.rows), page.next, route.defaultLen)
			}
			page = getListPage(testInstance, harness, route.route, "limit=500")
			if len(page.rows) != route.maxLen {
				testInstance.Errorf("limit=500 = %d rows, want clamp to %d", len(page.rows), route.maxLen)
			}
			page = getListPage(testInstance, harness, route.route, "limit=3")
			if len(page.rows) != 3 {
				testInstance.Errorf("limit=3 = %d rows", len(page.rows))
			}
			for _, bad := range []string{"limit=abc", "limit=0", "limit=-1", "limit=", "limit=1.5"} {
				assertResponse(testInstance, harness.do(http.MethodGet, listBase+"/"+route.route+"?"+bad, ""),
					http.StatusBadRequest, `{"error":"invalid limit"}`+"\n")
			}
			// A literal beyond int64 still clamps.
			page = getListPage(testInstance, harness, route.route, "limit=99999999999999999999999")
			if len(page.rows) != route.maxLen {
				testInstance.Errorf("huge limit = %d rows, want %d", len(page.rows), route.maxLen)
			}
		})
	}
}

func TestAdminRemindersListWalks(testInstance *testing.T) {
	for _, route := range listRoutes {
		testInstance.Run(route.route, func(testInstance *testing.T) {
			harness := newListHarness(testInstance)
			route.seed(testInstance, harness, 7)

			total := 0
			pages := 0
			var keys []string
			query := "limit=3"
			for {
				page := getListPage(testInstance, harness, route.route, query)
				pages++
				total += len(page.rows)
				for _, row := range page.rows {
					if route.route == "fires" {
						keys = append(keys, fmt.Sprint(row["slot_at"]))
					} else {
						keys = append(keys, fmt.Sprint(row[route.idField]))
					}
				}
				if page.next == nil {
					break
				}
				if len(page.rows) != 3 {
					testInstance.Fatalf("a short page %d still has a cursor", len(page.rows))
				}
				query = nextQuery(page, "limit=3")
				if pages > 10 {
					testInstance.Fatal("walk did not end")
				}
			}
			if total != 7 || pages != 3 {
				testInstance.Errorf("walk = %d rows in %d pages, want 7 in 3", total, pages)
			}
			seen := map[string]bool{}
			for _, key := range keys {
				if seen[key] {
					testInstance.Errorf("row %q listed twice", key)
				}
				seen[key] = true
			}
			if route.route == "fires" {
				if !slices.IsSortedFunc(keys, func(left, right string) int { return strings.Compare(right, left) }) {
					testInstance.Errorf("fires not newest first: %v", keys)
				}
			} else if !slices.IsSorted(keys) {
				testInstance.Errorf("%s not ascending: %v", route.route, keys)
			}
		})
	}
}

func TestAdminRemindersFiresWalkSurvivesReclaim(testInstance *testing.T) {
	harness := newListHarness(testInstance)
	var failedID int64
	for index := range 5 {
		fire := seedListFire(testInstance, harness, index+1, personKey(index), adminRemindersNow.Add(time.Duration(index)*time.Second),
			reminders.StatusFailed, reminders.OutcomeFailed, reminders.ReasonSendFailed)
		if index == 1 {
			failedID = fire.ID
		}
	}
	first := getListPage(testInstance, harness, "fires", "limit=2")
	// Re-claim a row that has not been listed yet: it keeps its id and created_at, so the walk is unchanged.
	_, err := harness.store.ClaimFire(context.Background(), reminders.FireClaim{
		Key:       reminders.FireKey{AppID: listApp, Target: reminders.Target{Kind: reminders.TargetPerson, Ref: listHash(1)}, TypeID: "t1", ItemKey: "i000", GroupKey: "g000"},
		PeriodKey: listPeriodKey(2), PeriodTuple: "tuple-2", SlotAt: adminRemindersNow.Add(time.Hour), Zone: "Europe/Paris",
		ReclaimBefore: adminRemindersNow.Add(time.Hour),
	}, adminRemindersNow.Add(time.Hour))
	mustOK(testInstance, err, "reclaim")
	rest := getListPage(testInstance, harness, "fires", nextQuery(first, "limit=10"))
	if len(first.rows)+len(rest.rows) != 5 || rest.next != nil {
		testInstance.Fatalf("walk = %d + %d rows, next %v; failed id %d", len(first.rows), len(rest.rows), rest.next, failedID)
	}
	claimed := 0
	for _, row := range rest.rows {
		if row["status"] == "claimed" {
			claimed++
		}
	}
	if claimed != 1 {
		testInstance.Errorf("claimed rows after reclaim = %d, want 1", claimed)
	}
}

func forgeCursor(payload string) string {
	encoded := []byte(payload)
	checksum := adminCursorChecksum(encoded)
	return base64.RawURLEncoding.EncodeToString(encoded) + "." + base64.RawURLEncoding.EncodeToString(checksum)
}

func TestAdminRemindersBadCursors(testInstance *testing.T) {
	for _, route := range listRoutes {
		testInstance.Run(route.route, func(testInstance *testing.T) {
			harness := newListHarness(testInstance)
			route.seed(testInstance, harness, 5)
			good := getListPage(testInstance, harness, route.route, "limit=2")
			if good.next == nil {
				testInstance.Fatal("no cursor to tamper with")
			}
			flipped := []byte(*good.next)
			flipped[len(flipped)-1] ^= 0x01
			if flipped[len(flipped)-1] == '.' {
				flipped[len(flipped)-1] = 'A'
			}
			payloadOf := func(kind, app string, version int) string {
				if kind == "fires" {
					return fmt.Sprintf(`{"v":%d,"app":%q,"kind":%q,"at":1,"id":1}`, version, app, kind)
				}
				return fmt.Sprintf(`{"v":%d,"app":%q,"kind":%q,"key":"a"}`, version, app, kind)
			}
			otherKind := "groups"
			if route.route == "groups" {
				otherKind = "items"
			}
			wrongShape := map[string]string{
				"key and at set": `{"v":1,"app":"` + listApp + `","kind":"` + route.route + `","key":"a","at":1}`,
				"key and id set": `{"v":1,"app":"` + listApp + `","kind":"` + route.route + `","key":"a","id":1}`,
				"empty key":      `{"v":1,"app":"` + listApp + `","kind":"` + route.route + `"}`,
			}
			if route.route == "fires" {
				wrongShape = map[string]string{
					"at zero":     `{"v":1,"app":"` + listApp + `","kind":"fires","id":1}`,
					"id zero":     `{"v":1,"app":"` + listApp + `","kind":"fires","at":1}`,
					"key set too": `{"v":1,"app":"` + listApp + `","kind":"fires","at":1,"id":1,"key":"a"}`,
				}
			}
			cases := map[string]string{
				"garbage":       "not-a-cursor",
				"empty":         "",
				"flipped byte":  string(flipped),
				"wrong version": forgeCursor(payloadOf(route.route, listApp, 2)),
				"other app":     forgeCursor(payloadOf(route.route, listOtherApp, 1)),
				"other route":   forgeCursor(payloadOf(otherKind, listApp, 1)),
				"unknown field": forgeCursor(`{"v":1,"app":"chores4irl","kind":"` + route.route + `","key":"a","x":1}`),
				"trailing data": forgeCursor(payloadOf(route.route, listApp, 1) + `{}`),
				"three parts":   *good.next + ".AAAA",
				"bad base64":    "!!!." + strings.SplitN(*good.next, ".", 2)[1],
			}
			for name, payload := range wrongShape {
				cases[name] = forgeCursor(payload)
			}
			for name, cursor := range cases {
				recorder := harness.do(http.MethodGet, listBase+"/"+route.route+"?cursor="+url.QueryEscape(cursor), "")
				if recorder.Code != http.StatusBadRequest || recorder.Body.String() != `{"error":"invalid cursor"}`+"\n" {
					testInstance.Errorf("%s: %d %s", name, recorder.Code, recorder.Body.String())
				}
			}
			// The same cursor is refused on another app's route.
			other := harness.do(http.MethodGet, "/v1/admin/reminders/apps/"+listOtherApp+"/"+route.route+"?cursor="+url.QueryEscape(*good.next), "")
			if other.Code != http.StatusBadRequest {
				testInstance.Errorf("foreign app cursor = %d", other.Code)
			}
		})
	}
}

func TestAdminRemindersCursorRoundTrip(testInstance *testing.T) {
	encoded := encodeAdminCursor(adminCursor{App: listApp, Kind: adminCursorKindFires, At: 1234567, ID: 9})
	decoded, err := decodeAdminCursor(encoded, listApp, adminCursorKindFires)
	if err != nil || decoded.At != 1234567 || decoded.ID != 9 || decoded.Version != 1 {
		testInstance.Fatalf("decode = %+v, %v", decoded, err)
	}
	if _, err = decodeAdminCursor(encoded, listApp, adminCursorKindGroups); !errors.Is(err, errInvalidAdminCursor) {
		testInstance.Errorf("foreign kind err = %v", err)
	}
}

func TestAdminRemindersFiresFilters(testInstance *testing.T) {
	harness := newListHarness(testInstance)
	for index := range 6 {
		seedListFire(testInstance, harness, index+1, personKey(index%2), adminRemindersNow.Add(time.Duration(index)*time.Second),
			reminders.StatusSkipped, reminders.OutcomeSkipped, map[bool]reminders.Reason{true: reminders.ReasonMuted, false: reminders.ReasonEmpty}[index < 4])
	}
	// The filters narrow before paging: limit 1 still pages through only the matching rows.
	seen := 0
	query := "reason=muted&limit=1"
	for pages := 0; pages < 10; pages++ {
		page := getListPage(testInstance, harness, "fires", query)
		for _, row := range page.rows {
			seen++
			if row["reason"] != "muted" {
				testInstance.Errorf("row reason = %v", row["reason"])
			}
		}
		if page.next == nil {
			break
		}
		query = nextQuery(page, "reason=muted&limit=1")
	}
	if seen != 4 {
		testInstance.Errorf("muted rows = %d, want 4", seen)
	}
	page := getListPage(testInstance, harness, "fires", "person="+listHash(0)+"&reason=muted")
	if len(page.rows) != 2 {
		testInstance.Errorf("person+reason rows = %d, want 2", len(page.rows))
	}
	for _, row := range page.rows {
		if row["person_hash"] != listHash(0) {
			testInstance.Errorf("person_hash = %v", row["person_hash"])
		}
	}
	// A cursor made for one filter keeps working with the same filter; filters are not in the cursor.
	for _, reason := range []string{"bogus", "cadence_wait", ""} {
		assertResponse(testInstance, harness.do(http.MethodGet, listBase+"/fires?reason="+reason, ""),
			http.StatusUnprocessableEntity, `{"error":"unknown reason","code":"unknown_reason"}`+"\n")
	}
	for _, person := range []string{"short", strings.ToUpper(listHash(0)), listHash(0) + "a", "aaaaaaaaaaaaaa1a", ""} {
		assertResponse(testInstance, harness.do(http.MethodGet, listBase+"/fires?person="+person, ""),
			http.StatusBadRequest, `{"error":"invalid person"}`+"\n")
	}
	empty := getListPage(testInstance, harness, "fires", "person="+listHash(30))
	if len(empty.rows) != 0 || empty.next != nil || !strings.Contains(empty.raw, `"fires":[]`) {
		testInstance.Errorf("no-match person = %s", empty.raw)
	}
	// A person filter matches person rows only, never a group-destination row.
	seedListFire(testInstance, harness, 50, reminders.FireKey{Target: reminders.Target{Kind: reminders.TargetGroupDestination, Ref: "7"}, GroupKey: "g000"},
		adminRemindersNow.Add(time.Hour), reminders.StatusSkipped, reminders.OutcomeSkipped, reminders.ReasonMuted)
	if got := getListPage(testInstance, harness, "fires", "person="+listHash(0)+"&reason=muted&limit=200"); len(got.rows) != 2 {
		testInstance.Errorf("person filter returned %d rows after a group row", len(got.rows))
	}
}

func TestAdminRemindersEmptyApp(testInstance *testing.T) {
	for _, route := range listRoutes {
		testInstance.Run(route.route, func(testInstance *testing.T) {
			harness := newListHarness(testInstance)
			recorder := harness.do(http.MethodGet, listBase+"/"+route.route, "")
			var decoded map[string]json.RawMessage
			mustOK(testInstance, json.Unmarshal(recorder.Body.Bytes(), &decoded), "decode")
			if recorder.Code != http.StatusOK || len(decoded) != 2 || string(decoded[route.route]) != "[]" || string(decoded["next_cursor"]) != "null" {
				testInstance.Errorf("empty app = %d %s", recorder.Code, recorder.Body.String())
			}
		})
	}
}

func TestAdminRemindersFiresExposeEveryReason(testInstance *testing.T) {
	harness := newListHarness(testInstance)
	number := 0
	want := map[string]string{}
	for _, reason := range reminders.KnownReasons() {
		number++
		status, outcome := reminders.StatusSkipped, reminders.OutcomeSkipped
		if reminders.IsReclaimableReason(reason) {
			status, outcome = reminders.StatusFailed, reminders.OutcomeFailed
		}
		seedListFire(testInstance, harness, number, personKey(number), adminRemindersNow.Add(time.Duration(number)*time.Second), status, outcome, reason)
		want[string(reason)] = string(status)
	}
	number++
	seedListFire(testInstance, harness, number, personKey(number), adminRemindersNow.Add(time.Duration(number)*time.Second), "", "", "")
	number++
	seedListFire(testInstance, harness, number, personKey(number), adminRemindersNow.Add(time.Duration(number)*time.Second),
		reminders.StatusSent, reminders.OutcomeSentFallback, "")

	page := getListPage(testInstance, harness, "fires", "limit=200")
	if len(page.rows) != number {
		testInstance.Fatalf("rows = %d, want %d", len(page.rows), number)
	}
	gotReasons := map[string]string{}
	var sawClaimed, sawFallback bool
	for _, row := range page.rows {
		reason, _ := row["reason"].(string)
		switch {
		case row["status"] == "claimed":
			sawClaimed = row["outcome"] == nil && row["reason"] == nil
		case row["outcome"] == "sent_fallback":
			sawFallback = row["status"] == "sent" && row["reason"] == nil
		default:
			gotReasons[reason] = fmt.Sprint(row["status"])
		}
		if reason == "cadence_wait" {
			testInstance.Error("cadence_wait must never appear")
		}
	}
	if !sawClaimed || !sawFallback {
		testInstance.Errorf("claimed row seen %v, sent_fallback row seen %v", sawClaimed, sawFallback)
	}
	if !maps.Equal(gotReasons, want) {
		testInstance.Errorf("reasons = %v, want %v", gotReasons, want)
	}
}

func TestAdminRemindersGroupDestinations(testInstance *testing.T) {
	harness := newListHarness(testInstance)
	harness.store.AddAppDestination(listApp, 1)
	harness.store.AddAppDestination(listApp, 2)
	harness.store.AddAppDestination(listApp, 3)
	destinations := &fakeDestinationMap{known: map[int64]registry.AppDestination{
		1: {Name: "family-discord", State: "active"},
		3: {Name: "pending-hook", State: "pending"},
	}}
	harness.config.ReminderDestinations = destinations
	groups := []reminders.Group{
		{Key: "g000", Label: "One", TimeZone: "Europe/Paris", Members: []string{listHash(1)}, Destinations: []reminders.GroupDestination{
			{DestinationID: 1, SlotMinute: 540}, {DestinationID: 2, SlotMinute: 600},
		}},
		{Key: "g001", Label: "Two", Destinations: []reminders.GroupDestination{{DestinationID: 3}, {DestinationID: 1}}},
		{Key: "g002", Label: "Three"},
	}
	mustOK(testInstance, harness.store.UpsertGroups(context.Background(), listApp, groups, adminRemindersNow), "upsert")

	page := getListPage(testInstance, harness, "groups", "")
	if calls := destinations.calls.Load(); calls != 1 {
		testInstance.Errorf("AppDestinationsByID calls = %d, want 1 per page", calls)
	}
	first := page.rows[0]["destinations"].([]any)
	wantFirst := []any{
		map[string]any{"destination_id": float64(1), "name": "family-discord", "status": "active"},
		map[string]any{"destination_id": float64(2), "name": nil, "status": "missing"},
	}
	if fmt.Sprint(first) != fmt.Sprint(wantFirst) {
		testInstance.Errorf("destinations = %v, want %v", first, wantFirst)
	}
	if page.rows[1]["destinations"].([]any)[1].(map[string]any)["status"] != "pending" {
		testInstance.Errorf("pending destination = %v", page.rows[1]["destinations"])
	}
	if page.rows[0]["zone"] != "Europe/Paris" || page.rows[1]["zone"] != nil {
		testInstance.Errorf("zones = %v, %v", page.rows[0]["zone"], page.rows[1]["zone"])
	}

	destinations.err = errors.New("registry down")
	assertResponse(testInstance, harness.do(http.MethodGet, listBase+"/groups", ""),
		http.StatusInternalServerError, `{"error":"internal error"}`+"\n")
}

func TestAdminRemindersRowSchemas(testInstance *testing.T) {
	harness := newListHarness(testInstance)
	seedListItems(testInstance, harness, listApp, 1)
	preferences := []reminders.Preference{
		{PersonHash: listHash(1), Enabled: true},
		{PersonHash: listHash(2), TimeZone: "Europe/Paris", Types: []reminders.PreferenceType{{TypeID: "t1", Routing: "both"}},
			Items: []reminders.PreferenceItem{{ItemKey: "i000", Muted: true}, {ItemKey: "i001"}}},
	}
	_, err := harness.store.ApplyBatch(context.Background(), listApp, reminders.Batch{UpsertPreferences: preferences}, adminRemindersNow)
	mustOK(testInstance, err, "apply preferences")
	seedListFire(testInstance, harness, 1, personKey(1), adminRemindersNow, reminders.StatusSent, reminders.OutcomeSent, "")
	seedListFire(testInstance, harness, 2, reminders.FireKey{Target: reminders.Target{Kind: reminders.TargetGroupDestination, Ref: "7"}, GroupKey: "g000"},
		adminRemindersNow.Add(time.Second), reminders.StatusSkipped, reminders.OutcomeSkipped, reminders.ReasonDisabled)

	keysOf := func(row map[string]any) []string {
		keys := make([]string, 0, len(row))
		for key := range row {
			keys = append(keys, key)
		}
		slices.Sort(keys)
		return keys
	}
	assertKeys := func(what string, row map[string]any, want ...string) {
		testInstance.Helper()
		slices.Sort(want)
		if !slices.Equal(keysOf(row), want) {
			testInstance.Errorf("%s keys = %v, want %v", what, keysOf(row), want)
		}
	}

	group := getListPage(testInstance, harness, "groups", "").rows[0]
	assertKeys("group", group, "group_key", "label", "zone", "members", "destinations", "url")
	item := getListPage(testInstance, harness, "items", "").rows[0]
	assertKeys("item", item, "item_id", "type", "group_key", "label", "url", "actor", "audience", "zone", "stage_epoch", "expires_at", "stages")
	if item["url"] != nil || item["actor"] != nil || item["zone"] != nil {
		testInstance.Errorf("unset item fields = %v %v %v, want null", item["url"], item["actor"], item["zone"])
	}
	assertKeys("stage", item["stages"].([]any)[0].(map[string]any), "stage", "at")

	prefs := getListPage(testInstance, harness, "preferences", "").rows
	for _, row := range prefs {
		assertKeys("preference", row, "person_hash", "zone", "enabled", "types", "muted_items", "enabled_items")
	}
	plain := prefs[0]
	if plain["zone"] != nil || len(plain["types"].([]any)) != 0 || len(plain["muted_items"].([]any)) != 0 || len(plain["enabled_items"].([]any)) != 0 {
		testInstance.Errorf("plain preference = %v", plain)
	}
	typed := prefs[1]
	typeRow := typed["types"].([]any)[0].(map[string]any)
	assertKeys("preference type", typeRow, "type", "enabled", "routing", "personal_destination_id", "personal_destination_ids")
	if typeRow["enabled"] != nil || typeRow["routing"] != "both" || typeRow["personal_destination_id"] != nil ||
		fmt.Sprint(typeRow["personal_destination_ids"]) != "[]" {
		testInstance.Errorf("typed preference = %v", typeRow)
	}
	if fmt.Sprint(typed["muted_items"]) != "[i000]" {
		testInstance.Errorf("muted_items = %v", typed["muted_items"])
	}
	// Empty routing is null.
	_, err = harness.store.ApplyBatch(context.Background(), listApp, reminders.Batch{UpsertPreferences: []reminders.Preference{
		{PersonHash: listHash(3), Types: []reminders.PreferenceType{{TypeID: "t1"}}},
	}}, adminRemindersNow)
	mustOK(testInstance, err, "apply empty routing")
	for _, row := range getListPage(testInstance, harness, "preferences", "").rows {
		if row["person_hash"] == listHash(3) && row["types"].([]any)[0].(map[string]any)["routing"] != nil {
			testInstance.Errorf("empty routing = %v, want null", row["types"])
		}
	}

	fires := getListPage(testInstance, harness, "fires", "").rows
	for _, row := range fires {
		assertKeys("fire", row, "status", "outcome", "reason", "person_hash", "destination_id", "group_key", "type", "item", "slot_at", "zone")
	}
	groupFire, personFire := fires[0], fires[1]
	if groupFire["destination_id"] != float64(7) || groupFire["person_hash"] != nil || groupFire["item"] != nil {
		testInstance.Errorf("group fire = %v", groupFire)
	}
	if personFire["person_hash"] != listHash(1) || personFire["destination_id"] != nil || personFire["item"] != "i000" {
		testInstance.Errorf("person fire = %v", personFire)
	}
}

func TestAdminRemindersPreferenceDestinationListsAndEnabledItems(testInstance *testing.T) {
	harness := newListHarness(testInstance)
	seedListItems(testInstance, harness, listApp, 4)
	preferences := []reminders.Preference{
		{PersonHash: listHash(1), Types: []reminders.PreferenceType{{TypeID: "t1"}},
			Items: []reminders.PreferenceItem{
				{ItemKey: "i000", Muted: true, Enabled: boolPointer(true)}, {ItemKey: "i001", Enabled: boolPointer(false)}, {ItemKey: "i002"},
				{ItemKey: "i003", Enabled: boolPointer(true)},
			}},
		{PersonHash: listHash(2), Types: []reminders.PreferenceType{{TypeID: "t1", PersonalDestinationIDs: []int64{4}}}},
		{PersonHash: listHash(3), Types: []reminders.PreferenceType{{TypeID: "t1", PersonalDestinationIDs: []int64{3, 9}}}},
	}
	_, err := harness.store.ApplyBatch(context.Background(), listApp, reminders.Batch{UpsertPreferences: preferences}, adminRemindersNow)
	mustOK(testInstance, err, "apply preferences")
	wantIDs := map[string]string{listHash(1): "[]", listHash(2): "[4]", listHash(3): "[3 9]"}
	wantSingle := map[string]any{listHash(1): nil, listHash(2): float64(4), listHash(3): nil}
	rows := getListPage(testInstance, harness, "preferences", "").rows
	if len(rows) != 3 {
		testInstance.Fatalf("rows = %d, want 3", len(rows))
	}
	for _, row := range rows {
		person := row["person_hash"].(string)
		typeRow := row["types"].([]any)[0].(map[string]any)
		if fmt.Sprint(typeRow["personal_destination_ids"]) != wantIDs[person] || typeRow["personal_destination_id"] != wantSingle[person] {
			testInstance.Errorf("person %s type = %v, want ids %s single %v", person, typeRow, wantIDs[person], wantSingle[person])
		}
		wantEnabled, wantMuted := "[]", "[]"
		if person == listHash(1) {
			wantEnabled, wantMuted = "[i000 i003]", "[i000]"
		}
		if fmt.Sprint(row["enabled_items"]) != wantEnabled || fmt.Sprint(row["muted_items"]) != wantMuted {
			testInstance.Errorf("person %s enabled_items = %v muted_items = %v", person, row["enabled_items"], row["muted_items"])
		}
	}
}

func TestAdminRemindersItemsHideExpired(testInstance *testing.T) {
	harness := newListHarness(testInstance)
	seedListGroups(testInstance, harness, listApp, 1)
	items := []reminders.Item{
		{Key: "live", GroupKey: "g000", TypeID: "t1", Label: "Live", Stages: []reminders.Stage{{Name: "due", At: adminRemindersNow}}, ExpiresAt: adminRemindersNow.Add(time.Hour)},
		{Key: "gone", GroupKey: "g000", TypeID: "t1", Label: "Gone", Stages: []reminders.Stage{{Name: "due", At: adminRemindersNow}}, ExpiresAt: adminRemindersNow.Add(-time.Hour)},
	}
	mustOK(testInstance, harness.store.UpsertItems(context.Background(), listApp, items, adminRemindersNow.Add(-2*time.Hour)), "upsert")
	rows := getListPage(testInstance, harness, "items", "").rows
	if len(rows) != 1 || rows[0]["item_id"] != "live" {
		testInstance.Errorf("items = %v, want only live", rows)
	}
}

// pageOfBlobs serves a synthetic list of rows of the given encoded sizes through servePage.
func pageOfBlobs(testInstance *testing.T, sizes []int, limit int) (rows int, next bool) {
	testInstance.Helper()
	harness := newListHarness(testInstance)
	server := NewServer(harness.config)
	spec := adminPageSpec[int]{
		kind: adminCursorKindGroups, field: "groups", defaultLimit: 25, maxLimit: 100,
		fetch: func(_ context.Context, _ *adminCursor, fetchLimit int) ([]int, error) {
			return sizes[:min(fetchLimit, len(sizes))], nil
		},
		render: func(_ context.Context, sizesPage []int) ([]any, error) {
			views := make([]any, 0, len(sizesPage))
			for _, size := range sizesPage {
				views = append(views, strings.Repeat("x", size))
			}
			return views, nil
		},
		cursorFor: func(size int) adminCursor {
			return adminCursor{App: listApp, Kind: adminCursorKindGroups, Key: fmt.Sprint(size)}
		},
	}
	request := httptest.NewRequest(http.MethodGet, listBase+"/groups?limit="+fmt.Sprint(limit), nil)
	recorder := httptest.NewRecorder()
	servePage(server, recorder, request, listApp, spec)
	if recorder.Code != http.StatusOK {
		testInstance.Fatalf("status = %d %s", recorder.Code, recorder.Body.String()[:min(80, recorder.Body.Len())])
	}
	var decoded struct {
		Groups []string `json:"groups"`
		Next   *string  `json:"next_cursor"`
	}
	mustOK(testInstance, json.Unmarshal(recorder.Body.Bytes(), &decoded), "decode")
	arrayBytes := 2
	for _, row := range decoded.Groups {
		arrayBytes += len(row) + 3
	}
	const oneRow = 300_000 + 3
	if len(decoded.Groups) > 1 && arrayBytes > AdminPageByteBudget+oneRow {
		testInstance.Errorf("rows array = %d bytes, over budget plus one row", arrayBytes)
	}
	return len(decoded.Groups), decoded.Next != nil
}

func TestAdminRemindersPageByteBudget(testInstance *testing.T) {
	const row = 300_000
	// Three rows fit (900 KB); the fourth would pass 1 MiB, so the page ends early with a cursor.
	count, hasNext := pageOfBlobs(testInstance, []int{row, row, row, row, row}, 10)
	if count != 3 || !hasNext {
		testInstance.Errorf("budget page = %d rows, next %v; want 3 and a cursor", count, hasNext)
	}
	// Rows that all fit and no more rows: no cursor.
	count, hasNext = pageOfBlobs(testInstance, []int{row, row}, 10)
	if count != 2 || hasNext {
		testInstance.Errorf("small page = %d rows, next %v", count, hasNext)
	}
	// A single row over the budget is returned alone, with a cursor when more rows remain.
	count, hasNext = pageOfBlobs(testInstance, []int{2 * AdminPageByteBudget, 10}, 10)
	if count != 1 || !hasNext {
		testInstance.Errorf("oversized page = %d rows, next %v; want 1 and a cursor", count, hasNext)
	}
	// Boundary: two string rows encode to a+b+7 bytes ("[", two quotes each, one comma, "]").
	const first = 500_000
	exactSecond := AdminPageByteBudget - 7 - first
	count, hasNext = pageOfBlobs(testInstance, []int{first, exactSecond}, 10)
	if count != 2 || hasNext {
		testInstance.Errorf("exact-budget page = %d rows, next %v; want 2 and no cursor", count, hasNext)
	}
	count, hasNext = pageOfBlobs(testInstance, []int{first, exactSecond + 1}, 10)
	if count != 1 || !hasNext {
		testInstance.Errorf("one-byte-over page = %d rows, next %v; want 1 and a cursor", count, hasNext)
	}
	// The limit still wins when the budget is not reached.
	count, hasNext = pageOfBlobs(testInstance, []int{10, 10, 10}, 2)
	if count != 2 || !hasNext {
		testInstance.Errorf("limit page = %d rows, next %v", count, hasNext)
	}
}
