package reminders

import (
	"slices"
	"testing"
	"time"
)

// Contract cases for the keyset-paged admin reads and the state counts.

// pageKeys is the key fixture: mixed case and punctuation, listed here in the
// byte order every store must return ("B" < "a" < "a-b" < "a_b" < "c").
var pageKeys = []string{"B", "a", "a-b", "a_b", "c"}

func mustEqualStrings(testInstance *testing.T, got, want []string, what string) {
	testInstance.Helper()
	if !slices.Equal(got, want) {
		testInstance.Fatalf("%s: got %q, want %q", what, got, want)
	}
}

func seedPageGroups(testInstance *testing.T, harness Harness) {
	testInstance.Helper()
	destination := harness.SeedAppDestination(contractApp)
	groups := make([]Group, 0, len(pageKeys))
	// Insert out of order so the read order cannot be insertion order.
	for _, key := range []string{"c", "a_b", "B", "a", "a-b"} {
		group := Group{Key: key, Label: "Group " + key, TimeZone: "Europe/Paris", Members: []string{testHash(2), testHash(1)}}
		if key == "a" {
			group.Destinations = []GroupDestination{{DestinationID: destination, SlotMinute: 540, EnabledTypes: []string{"t2", "t1"}}}
		}
		groups = append(groups, group)
	}
	mustNoError(testInstance, harness.Store.UpsertGroups(contractCtx, contractApp, groups, microNow(0)), "upsert groups")
	mustNoError(testInstance, harness.Store.UpsertGroups(contractCtx, contractOtherApp,
		[]Group{{Key: "A_other", Label: "Other", Members: []string{testHash(9)}}}, microNow(0)), "upsert other group")
}

func contractListGroupsPage(testInstance *testing.T, harness Harness) {
	empty, err := harness.Store.ListGroupsPage(contractCtx, contractApp, "", 10)
	mustNoError(testInstance, err, "empty app")
	if empty == nil || len(empty) != 0 {
		testInstance.Fatalf("empty app = %#v, want empty non-nil", empty)
	}
	seedPageGroups(testInstance, harness)

	var walked []string
	after := ""
	pages := 0
	for {
		page, pageErr := harness.Store.ListGroupsPage(contractCtx, contractApp, after, 2)
		mustNoError(testInstance, pageErr, "groups page")
		if len(page) == 0 {
			break
		}
		pages++
		for _, group := range page {
			walked = append(walked, group.Key)
			wantMembers := sortedStrings([]string{testHash(1), testHash(2)})
			if !slices.Equal(group.Members, wantMembers) || group.TimeZone != "Europe/Paris" || group.Label != "Group "+group.Key {
				testInstance.Fatalf("group %s = %+v", group.Key, group)
			}
			if group.Destinations == nil {
				testInstance.Fatalf("group %s destinations nil", group.Key)
			}
			wantDestinations := 0
			if group.Key == "a" {
				wantDestinations = 1
			}
			mustEqualInt(testInstance, len(group.Destinations), wantDestinations, "destinations of "+group.Key)
		}
		after = page[len(page)-1].Key
	}
	mustEqualStrings(testInstance, walked, pageKeys, "walked group keys")
	mustEqualInt(testInstance, pages, 3, "page count")

	past, err := harness.Store.ListGroupsPage(contractCtx, contractApp, "c", 5)
	mustNoError(testInstance, err, "page past the last key")
	mustEqualInt(testInstance, len(past), 0, "past last key")
	none, err := harness.Store.ListGroupsPage(contractCtx, contractApp, "", 0)
	mustNoError(testInstance, err, "limit 0")
	mustEqualInt(testInstance, len(none), 0, "limit 0")
}

func seedPageItems(testInstance *testing.T, harness Harness) {
	testInstance.Helper()
	mustNoError(testInstance, harness.Store.UpsertGroups(contractCtx, contractApp, []Group{
		{Key: "zoned", Label: "Zoned", TimeZone: "Europe/Paris"},
		{Key: "plain", Label: "Plain"},
	}, microNow(0)), "upsert groups")
	mustNoError(testInstance, harness.Store.UpsertGroups(contractCtx, contractOtherApp,
		[]Group{{Key: "zoned", Label: "Zoned other", TimeZone: "Asia/Tokyo"}}, microNow(0)), "upsert other group")
	for _, key := range []string{"c", "a_b", "B", "a", "a-b"} {
		group := "zoned"
		if key == "c" {
			group = "plain"
		}
		putItem(testInstance, harness, contractApp, itemWith(key, group, func(item *Item) {
			item.Audience = []string{testHash(2), testHash(1)}
			item.URL = "https://example.test/" + key
		}), 0)
	}
	// Expired but not purged, and a live control: the page must hide only the first.
	putItem(testInstance, harness, contractApp, itemWith("a0_expired", "zoned", func(item *Item) {
		item.ExpiresAt = contractNow.Add(2 * time.Hour)
	}), 0)
	putItem(testInstance, harness, contractOtherApp, itemWith("other_item", "zoned", nil), 0)
}

func contractListItemsPage(testInstance *testing.T, harness Harness) {
	now := contractNow.Add(3 * time.Hour)
	empty, err := harness.Store.ListItemsPage(contractCtx, contractApp, "", 10, now)
	mustNoError(testInstance, err, "empty app")
	if empty == nil || len(empty) != 0 {
		testInstance.Fatalf("empty app = %#v, want empty non-nil", empty)
	}
	seedPageItems(testInstance, harness)

	var walked []string
	after := ""
	for {
		page, pageErr := harness.Store.ListItemsPage(contractCtx, contractApp, after, 2, now)
		mustNoError(testInstance, pageErr, "items page")
		if len(page) == 0 {
			break
		}
		for _, item := range page {
			walked = append(walked, item.Key)
			wantZone := "Europe/Paris"
			if item.GroupKey == "plain" {
				wantZone = ""
			}
			if item.Zone != wantZone {
				testInstance.Fatalf("item %s zone = %q, want %q", item.Key, item.Zone, wantZone)
			}
			if len(item.Stages) != 2 || item.Stages[0].Name != "start" || item.Stages[1].Name != "due" {
				testInstance.Fatalf("item %s stages = %+v, want start then due", item.Key, item.Stages)
			}
			if !slices.Equal(item.Audience, sortedStrings([]string{testHash(1), testHash(2)})) ||
				item.URL != "https://example.test/"+item.Key || item.StageEpoch != 0 || item.TypeID != "chore" {
				testInstance.Fatalf("item %s = %+v", item.Key, item.StoredItem)
			}
		}
		after = page[len(page)-1].Key
	}
	mustEqualStrings(testInstance, walked, pageKeys, "walked item keys (expired item and other app excluded)")

	// An item that expires exactly at now is not live.
	atBoundary, err := harness.Store.ListItemsPage(contractCtx, contractApp, "", 10, contractNow.Add(2*time.Hour))
	mustNoError(testInstance, err, "boundary page")
	for _, item := range atBoundary {
		if item.Key == "a0_expired" {
			testInstance.Fatalf("item expiring exactly at now was listed")
		}
	}
	mustEqualInt(testInstance, len(atBoundary), len(pageKeys), "live count at the expiry instant")
	before, err := harness.Store.ListItemsPage(contractCtx, contractApp, "", 10, contractNow)
	mustNoError(testInstance, err, "page before expiry")
	mustEqualInt(testInstance, len(before), len(pageKeys)+1, "items live before the expiry")
}

func contractListPreferencesPage(testInstance *testing.T, harness Harness) {
	batchSetup(testInstance, harness)
	empty, err := harness.Store.ListPreferencesPage(contractCtx, contractApp, "", 10)
	mustNoError(testInstance, err, "empty app")
	if empty == nil || len(empty) != 0 {
		testInstance.Fatalf("empty app = %#v, want empty non-nil", empty)
	}
	hashes := make([]string, 0, 5)
	preferences := make([]Preference, 0, 5)
	for index := 1; index <= 5; index++ {
		hashes = append(hashes, testHash(index))
		preference := Preference{PersonHash: testHash(index), Enabled: true}
		if index == 1 {
			preference = fullPreference(testHash(1))
		}
		preferences = append(preferences, preference)
	}
	slices.Sort(hashes)
	applyOK(testInstance, harness, contractApp, Batch{UpsertPreferences: preferences}, 0)
	putCatalog(testInstance, harness, contractOtherApp, contractCatalog(testInstance, nil), 0)
	applyOK(testInstance, harness, contractOtherApp, Batch{UpsertPreferences: []Preference{{PersonHash: testHash(9), Enabled: true}}}, 0)

	var walked []string
	after := ""
	for {
		page, pageErr := harness.Store.ListPreferencesPage(contractCtx, contractApp, after, 2)
		mustNoError(testInstance, pageErr, "preferences page")
		if len(page) == 0 {
			break
		}
		for _, preference := range page {
			walked = append(walked, preference.PersonHash)
			if preference.PersonHash == testHash(1) {
				want := canonicalPreference(fullPreference(testHash(1)))
				if len(preference.Types) != len(want.Types) || len(preference.Items) != len(want.Items) ||
					len(preference.Groups) != len(want.Groups) || preference.TimeZone != "Europe/Paris" {
					testInstance.Fatalf("full preference = %+v, want %+v", preference, want)
				}
			}
		}
		after = page[len(page)-1].PersonHash
	}
	mustEqualStrings(testInstance, walked, hashes, "walked person hashes")
}

func contractCountAppState(testInstance *testing.T, harness Harness) {
	now := contractNow.Add(3 * time.Hour)
	zero, err := harness.Store.CountAppState(contractCtx, contractApp, now)
	mustNoError(testInstance, err, "count empty app")
	if zero != (AppStateCounts{}) {
		testInstance.Fatalf("empty app counts = %+v, want zeros", zero)
	}
	batchSetup(testInstance, harness)
	seedPageItems(testInstance, harness)
	applyOK(testInstance, harness, contractApp, Batch{UpsertPreferences: []Preference{
		{PersonHash: testHash(1), Enabled: true}, {PersonHash: testHash(2), Enabled: true}}}, 0)
	putCatalog(testInstance, harness, contractOtherApp, contractCatalog(testInstance, nil), 0)
	applyOK(testInstance, harness, contractOtherApp, Batch{UpsertPreferences: []Preference{{PersonHash: testHash(9), Enabled: true}}}, 0)

	counts, err := harness.Store.CountAppState(contractCtx, contractApp, now)
	mustNoError(testInstance, err, "count app state")
	want := AppStateCounts{Groups: 2, Items: len(pageKeys), Preferences: 2}
	if counts != want {
		testInstance.Fatalf("counts = %+v, want %+v (expired item excluded)", counts, want)
	}
	before, err := harness.Store.CountAppState(contractCtx, contractApp, contractNow)
	mustNoError(testInstance, err, "count before expiry")
	mustEqualInt(testInstance, before.Items, len(pageKeys)+1, "items live before the expiry")
}

// seedLedgerPage seeds five person rows for contractApp and returns them in
// insertion (oldest first) order. Rows 3 and 4 share one created_at, so the
// id tiebreak is exercised.
func seedLedgerPage(testInstance *testing.T, harness Harness) []Fire {
	testInstance.Helper()
	type seed struct {
		person string
		item   string
		offset time.Duration
		status Status
	}
	seeds := []seed{
		{testHash(1), "i1", 0, StatusFailed},
		{testHash(2), "i2", time.Minute, StatusSent},
		{testHash(1), "i3", 2 * time.Minute, StatusSkipped},
		{testHash(1), "i4", 2 * time.Minute, StatusFailed},
		{testHash(2), "i5", 3 * time.Minute, StatusSkipped},
	}
	fires := make([]Fire, 0, len(seeds))
	for index, one := range seeds {
		key := personKey(contractApp, "g", one.item)
		key.Target = Target{Kind: TargetPerson, Ref: one.person}
		fires = append(fires, seedFire(testInstance, harness, key, index+1, contractNow, contractNow.Add(one.offset), false, one.status))
	}
	return fires
}

func walkFires(testInstance *testing.T, harness Harness, query FireQuery) []Fire {
	testInstance.Helper()
	var walked []Fire
	for {
		page, err := harness.Store.ListFires(contractCtx, contractApp, query)
		mustNoError(testInstance, err, "list fires")
		if page == nil {
			testInstance.Fatal("ListFires returned nil")
		}
		if len(page) == 0 {
			return walked
		}
		walked = append(walked, page...)
		last := page[len(page)-1]
		query.Before = &FirePosition{CreatedAt: last.CreatedAt, ID: last.ID}
	}
}

func contractListFires(testInstance *testing.T, harness Harness) {
	empty := walkFires(testInstance, harness, FireQuery{Limit: 2})
	mustEqualInt(testInstance, len(empty), 0, "empty app")
	seeded := seedLedgerPage(testInstance, harness)
	// Another app's row must never appear.
	otherKey := personKey(contractOtherApp, "g", "other")
	seedFire(testInstance, harness, otherKey, 90, contractNow, contractNow.Add(10*time.Minute), false, StatusSent)

	// Newest first by (created_at, id): rows 5, then the tied 4 and 3 (id desc), 2, 1.
	wantOrder := []int64{seeded[4].ID, seeded[3].ID, seeded[2].ID, seeded[1].ID, seeded[0].ID}
	walked := walkFires(testInstance, harness, FireQuery{Limit: 2})
	mustEqualIDs(testInstance, walked, wantOrder, "two-page walk, limit 2")
	whole, err := harness.Store.ListFires(contractCtx, contractApp, FireQuery{Limit: 50})
	mustNoError(testInstance, err, "single page")
	mustEqualIDs(testInstance, whole, wantOrder, "single page")
	one := walkFires(testInstance, harness, FireQuery{Limit: 1})
	mustEqualIDs(testInstance, one, wantOrder, "limit 1 walk")
	none, err := harness.Store.ListFires(contractCtx, contractApp, FireQuery{Limit: 0})
	mustNoError(testInstance, err, "limit 0")
	mustEqualInt(testInstance, len(none), 0, "limit 0")

	// Reason filter.
	muted := walkFires(testInstance, harness, FireQuery{Limit: 1, Reason: ReasonMuted})
	mustEqualIDs(testInstance, muted, []int64{seeded[4].ID, seeded[2].ID}, "reason muted")
	sendFailed := walkFires(testInstance, harness, FireQuery{Limit: 1, Reason: ReasonSendFailed})
	mustEqualIDs(testInstance, sendFailed, []int64{seeded[3].ID, seeded[0].ID}, "reason send_failed")
	noReason := walkFires(testInstance, harness, FireQuery{Limit: 5, Reason: ReasonOverCap})
	mustEqualInt(testInstance, len(noReason), 0, "reason with no rows")

	// Person filter: person-target rows of that person only, and combined with a reason.
	groupRow := personKey(contractApp, "g", "grp")
	groupRow.Target = Target{Kind: TargetGroupDestination, Ref: "12"}
	groupFire := seedFire(testInstance, harness, groupRow, 91, contractNow, contractNow.Add(30*time.Minute), false, StatusFailed)
	personOne := walkFires(testInstance, harness, FireQuery{Limit: 2, PersonHash: testHash(1)})
	mustEqualIDs(testInstance, personOne, []int64{seeded[3].ID, seeded[2].ID, seeded[0].ID}, "person one")
	both := walkFires(testInstance, harness, FireQuery{Limit: 1, PersonHash: testHash(1), Reason: ReasonMuted})
	mustEqualIDs(testInstance, both, []int64{seeded[2].ID}, "person one and muted")
	for _, fire := range walkFires(testInstance, harness, FireQuery{Limit: 10, PersonHash: testHash(2)}) {
		if fire.ID == groupFire.ID || fire.Key.Target.Ref != testHash(2) {
			testInstance.Fatalf("person filter returned %+v", fire)
		}
	}

	// A microsecond-precision cursor never drops or repeats a row.
	if walked[0].CreatedAt.Nanosecond()%1000 != 0 {
		testInstance.Fatalf("created_at %v is not microsecond precision", walked[0].CreatedAt)
	}
}

func contractListFiresReclaimBetweenPages(testInstance *testing.T, harness Harness) {
	seeded := seedLedgerPage(testInstance, harness)
	query := FireQuery{Limit: 3}
	first, err := harness.Store.ListFires(contractCtx, contractApp, query)
	mustNoError(testInstance, err, "page 1")
	mustEqualIDs(testInstance, first, []int64{seeded[4].ID, seeded[3].ID, seeded[2].ID}, "page 1")

	// Row 1 (failed, on page 2) is re-claimed in place between the reads.
	key := personKey(contractApp, "g", "i1")
	key.Target = Target{Kind: TargetPerson, Ref: testHash(1)}
	claim := claimFor(key, 1)
	claim.SlotAt = contractNow
	claim.Zone = "Pacific/Auckland"
	claim.ReclaimBefore = contractNow.Add(time.Hour)
	result, err := harness.Store.ClaimFire(contractCtx, claim, contractNow.Add(time.Hour))
	mustNoError(testInstance, err, "reclaim")
	if result.Outcome != ClaimReclaimed || result.Fire.ID != seeded[0].ID {
		testInstance.Fatalf("reclaim = %+v, want the same row reclaimed", result)
	}

	last := first[len(first)-1]
	query.Before = &FirePosition{CreatedAt: last.CreatedAt, ID: last.ID}
	second, err := harness.Store.ListFires(contractCtx, contractApp, query)
	mustNoError(testInstance, err, "page 2")
	mustEqualIDs(testInstance, second, []int64{seeded[1].ID, seeded[0].ID}, "page 2")
	seen := map[int64]int{}
	for _, fire := range append(first, second...) {
		seen[fire.ID]++
	}
	for id, count := range seen {
		if count != 1 {
			testInstance.Fatalf("row %d returned %d times", id, count)
		}
	}
	mustEqualInt(testInstance, len(seen), 5, "distinct rows over both pages")
}
