package reminders

import (
	"reflect"
	"slices"
	"testing"
	"time"
)

// Contract cases for the loop's per-app reads: ListCatalogApps, GetAppSettings
// and LoadAppState.

func contractListCatalogApps(testInstance *testing.T, harness Harness) {
	apps, err := harness.Store.ListCatalogApps(contractCtx)
	mustNoError(testInstance, err, "list catalog apps (empty)")
	if apps == nil || len(apps) != 0 {
		testInstance.Fatalf("empty store: apps = %#v, want empty non-nil", apps)
	}
	catalog := contractCatalog(testInstance, nil)
	putCatalog(testInstance, harness, "zeta_app", catalog, 0)
	putCatalog(testInstance, harness, contractOtherApp, catalog, 0)
	putCatalog(testInstance, harness, contractApp, catalog, 0)
	// An app with state but no catalog is not listed.
	putGroup(testInstance, harness, "no_catalog_app", "g1", testHash(1))
	apps, err = harness.Store.ListCatalogApps(contractCtx)
	mustNoError(testInstance, err, "list catalog apps")
	want := []string{contractApp, contractOtherApp, "zeta_app"}
	if !slices.Equal(apps, want) {
		testInstance.Fatalf("apps = %v, want %v", apps, want)
	}
}

func contractAppSettings(testInstance *testing.T, harness Harness) {
	missing, err := harness.Store.GetAppSettings(contractCtx, contractApp)
	mustNoError(testInstance, err, "get settings (missing)")
	if missing.Paused || missing.SendCapOverride != nil {
		testInstance.Fatalf("missing row = %+v, want {false, nil}", missing)
	}
	capValue := 7
	mustNoError(testInstance, harness.SeedAppSettings(contractApp, AppSettings{Paused: true, SendCapOverride: &capValue}), "seed settings")
	got, err := harness.Store.GetAppSettings(contractCtx, contractApp)
	mustNoError(testInstance, err, "get settings")
	if !got.Paused || got.SendCapOverride == nil || *got.SendCapOverride != 7 {
		testInstance.Fatalf("settings = %+v, want paused with cap 7", got)
	}
	// A caller's edit never reaches the store.
	*got.SendCapOverride = 99
	again, err := harness.Store.GetAppSettings(contractCtx, contractApp)
	mustNoError(testInstance, err, "get settings again")
	if *again.SendCapOverride != 7 {
		testInstance.Fatalf("a caller's edit reached the store: %+v", again)
	}
	// A row with no override reads back nil, and another app is untouched.
	mustNoError(testInstance, harness.SeedAppSettings("app_three", AppSettings{Paused: false}), "seed no-override settings")
	third, err := harness.Store.GetAppSettings(contractCtx, "app_three")
	mustNoError(testInstance, err, "get settings app three")
	if third.Paused || third.SendCapOverride != nil {
		testInstance.Fatalf("app three = %+v, want {false, nil}", third)
	}
	other, err := harness.Store.GetAppSettings(contractCtx, contractOtherApp)
	mustNoError(testInstance, err, "get settings other app")
	if other.Paused || other.SendCapOverride != nil {
		testInstance.Fatalf("other app = %+v, want {false, nil}", other)
	}
}

func contractLoadAppState(testInstance *testing.T, harness Harness) {
	batchSetup(testInstance, harness)
	putCatalog(testInstance, harness, contractOtherApp, contractCatalog(testInstance, nil), 0)
	destination := harness.SeedAppDestination(contractApp)
	actor := testHash(3)

	mustNoError(testInstance, harness.Store.UpsertGroups(contractCtx, contractApp, []Group{
		{Key: "gb", Label: "Group gb", Members: []string{testHash(2), testHash(1)}},
		{
			Key: "ga", Label: "Group ga", TimeZone: "Europe/Paris", Members: []string{testHash(1)},
			Destinations: []GroupDestination{{DestinationID: destination, SlotMinute: 540, EnabledTypes: []string{"t2", "t1"}}},
		},
	}, microNow(0)), "upsert groups")

	live := itemWith("live", "ga", func(item *Item) {
		item.URL = "https://example.test/live"
		item.ActorPersonHash = actor
		item.Audience = []string{testHash(2), testHash(1)}
		// Stored position order, not chronological order.
		item.Stages = []Stage{
			{Name: "due", At: contractNow.Add(2 * time.Hour)},
			{Name: "start", At: contractNow.Add(time.Hour)},
		}
	})
	expired := itemWith("expired", "ga", func(item *Item) { item.ExpiresAt = contractNow.Add(2 * time.Hour) })
	boundary := itemWith("boundary", "ga", func(item *Item) { item.ExpiresAt = contractNow.Add(3 * time.Hour) })
	putItem(testInstance, harness, contractApp, live, 0)
	putItem(testInstance, harness, contractApp, expired, 0)
	putItem(testInstance, harness, contractApp, boundary, 0)
	// A stage move bumps the epoch, so the read must carry it.
	moved := live
	moved.Stages = []Stage{
		{Name: "due", At: contractNow.Add(2 * time.Hour)},
		{Name: "start", At: contractNow.Add(90 * time.Minute)},
	}
	putItem(testInstance, harness, contractApp, moved, time.Minute)

	preference := fullPreference(testHash(1))
	applyOK(testInstance, harness, contractApp, Batch{UpsertPreferences: []Preference{preference}}, 0)

	// Another app's state must never appear.
	mustNoError(testInstance, harness.Store.UpsertGroups(contractCtx, contractOtherApp,
		[]Group{{Key: "gother", Label: "Other", Members: []string{testHash(9)}}}, microNow(0)), "upsert other group")
	putItem(testInstance, harness, contractOtherApp, itemWith("other_item", "gother", nil), 0)
	applyOK(testInstance, harness, contractOtherApp, Batch{UpsertPreferences: []Preference{{PersonHash: testHash(9), Enabled: true}}}, 0)

	// now is after "expired" and exactly at "boundary" (expires_at > now is live only).
	state, err := harness.Store.LoadAppState(contractCtx, contractApp, contractNow.Add(3*time.Hour))
	mustNoError(testInstance, err, "load app state")

	mustEqualInt(testInstance, len(state.Groups), 2, "group count")
	if state.Groups[0].Key != "ga" || state.Groups[1].Key != "gb" {
		testInstance.Fatalf("groups = %+v, want sorted ga, gb", state.Groups)
	}
	groupA := state.Groups[0]
	wantDestinations := []GroupDestination{{DestinationID: destination, SlotMinute: 540, EnabledTypes: []string{"t1", "t2"}}}
	if groupA.TimeZone != "Europe/Paris" || groupA.Label != "Group ga" ||
		!slices.Equal(groupA.Members, []string{testHash(1)}) || !reflect.DeepEqual(groupA.Destinations, wantDestinations) {
		testInstance.Fatalf("group ga = %+v", groupA)
	}
	groupB := state.Groups[1]
	if !slices.Equal(groupB.Members, sortedStrings([]string{testHash(1), testHash(2)})) || groupB.Destinations == nil ||
		len(groupB.Destinations) != 0 || groupB.TimeZone != "" {
		testInstance.Fatalf("group gb = %+v, want sorted members and empty non-nil destinations", groupB)
	}

	if len(state.Items) != 1 || state.Items[0].Key != "live" {
		testInstance.Fatalf("items = %+v, want only the unexpired item", state.Items)
	}
	item := state.Items[0]
	if item.GroupKey != "ga" || item.TypeID != "chore" || item.Label != "Item live" ||
		item.URL != "https://example.test/live" || item.ActorPersonHash != actor || item.StageEpoch != 1 {
		testInstance.Fatalf("item scalars = %+v", item)
	}
	wantStages := []Stage{
		{Name: "due", At: contractNow.Add(2 * time.Hour).Truncate(time.Microsecond)},
		{Name: "start", At: contractNow.Add(90 * time.Minute).Truncate(time.Microsecond)},
	}
	if len(item.Stages) != 2 {
		testInstance.Fatalf("stages = %+v", item.Stages)
	}
	for index, want := range wantStages {
		if item.Stages[index].Name != want.Name {
			testInstance.Fatalf("stage %d = %q, want %q (position order)", index, item.Stages[index].Name, want.Name)
		}
		mustEqualTime(testInstance, item.Stages[index].At, want.At, "stage "+want.Name)
	}
	if !slices.Equal(item.Audience, sortedStrings([]string{testHash(1), testHash(2)})) {
		testInstance.Fatalf("audience = %v, want sorted", item.Audience)
	}
	mustEqualTime(testInstance, item.ExpiresAt, microNow(48*time.Hour), "expires_at")
	mustEqualTime(testInstance, item.CreatedAt, microNow(0), "created_at")
	mustEqualTime(testInstance, item.UpdatedAt, microNow(time.Minute), "updated_at")

	if len(state.Preferences) != 1 {
		testInstance.Fatalf("preferences = %+v, want only this app's", state.Preferences)
	}
	stored := mustPreference(testInstance, harness, contractApp, testHash(1))
	if !reflect.DeepEqual(state.Preferences[testHash(1)], stored) {
		testInstance.Fatalf("preference = %+v, want %+v", state.Preferences[testHash(1)], stored)
	}

	// An app with no state gets empty non-nil collections.
	empty, err := harness.Store.LoadAppState(contractCtx, "empty_app", contractNow)
	mustNoError(testInstance, err, "load empty app state")
	if empty.Groups == nil || empty.Items == nil || empty.Preferences == nil ||
		len(empty.Groups)+len(empty.Items)+len(empty.Preferences) != 0 {
		testInstance.Fatalf("empty app state = %#v", empty)
	}

	// Reads are copies.
	state.Items[0].Audience[0] = "tampered"
	state.Groups[0].Members[0] = "tampered"
	again, err := harness.Store.LoadAppState(contractCtx, contractApp, contractNow.Add(3*time.Hour))
	mustNoError(testInstance, err, "load app state again")
	if again.Items[0].Audience[0] == "tampered" || again.Groups[0].Members[0] == "tampered" {
		testInstance.Fatal("a caller's edit reached the store")
	}
}
