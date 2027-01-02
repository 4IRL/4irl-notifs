package reminders

import (
	"reflect"
	"slices"
	"testing"
	"time"
)

// Contract cases for Store.ApplyBatch, GetPreference and the raw-read hooks.

func batchSetup(testInstance *testing.T, harness Harness) {
	testInstance.Helper()
	putCatalog(testInstance, harness, contractApp, contractCatalog(testInstance, nil), 0)
}

func storeBatchGroup(key string, members ...string) Group {
	return Group{Key: key, Label: "Group " + key, Members: members}
}

// storeBatchItem is a catalog-valid item (type t1, stage due).
func storeBatchItem(key, group string, change func(*Item)) Item {
	item := Item{
		Key: key, GroupKey: group, TypeID: "t1", Label: "Item " + key,
		Stages: []Stage{{Name: "due", At: contractNow.Add(time.Hour)}},
	}
	if change != nil {
		change(&item)
	}
	return item
}

func applyOK(testInstance *testing.T, harness Harness, app string, batch Batch, at time.Duration) BatchResult {
	testInstance.Helper()
	result, err := harness.Store.ApplyBatch(contractCtx, app, batch, contractNow.Add(at))
	mustNoError(testInstance, err, "apply batch")
	return result
}

func mustNoGroup(testInstance *testing.T, harness Harness, app, key string) {
	testInstance.Helper()
	_, err := harness.Store.GetGroup(contractCtx, app, key)
	mustIs(testInstance, err, ErrGroupNotFound, "group "+key)
}

func mustNoItem(testInstance *testing.T, harness Harness, app, key string) {
	testInstance.Helper()
	_, err := harness.Store.GetItem(contractCtx, app, key)
	mustIs(testInstance, err, ErrItemNotFound, "item "+key)
}

func mustNoPreference(testInstance *testing.T, harness Harness, app, hash string) {
	testInstance.Helper()
	_, err := harness.Store.GetPreference(contractCtx, app, hash)
	mustIs(testInstance, err, ErrPreferenceNotFound, "preference "+hash)
}

func mustPreference(testInstance *testing.T, harness Harness, app, hash string) Preference {
	testInstance.Helper()
	preference, err := harness.Store.GetPreference(contractCtx, app, hash)
	mustNoError(testInstance, err, "get preference")
	return preference
}

func mustEqualCounts(testInstance *testing.T, got, want BatchResult) {
	testInstance.Helper()
	if got != want {
		testInstance.Fatalf("counts = %+v, want %+v", got, want)
	}
}

// fullPreference exercises every field, with children deliberately unsorted.
func fullPreference(person string) Preference {
	slot, weekday, days := 30, 3, 3
	disabled := false
	return Preference{
		PersonHash: person, Enabled: true, TimeZone: "Europe/Paris", SlotMinute: &slot, Weekday: &weekday,
		Groups: []PreferenceGroup{{GroupKey: "gb", OptedIn: false}, {GroupKey: "ga", OptedIn: true}},
		Types: []PreferenceType{
			{TypeID: "t2", Enabled: &disabled, Routing: "both", PersonalDestinationIDs: []int64{7, 2}},
			{TypeID: "t1", Cadence: "every_n_days", CadenceDays: &days},
		},
		Items: []PreferenceItem{
			{ItemKey: "ib", Muted: true},
			{ItemKey: "ia", Enabled: &disabled, Cadence: "weekly"},
		},
	}
}

func contractBatchRequiresCatalog(testInstance *testing.T, harness Harness) {
	for name, batch := range map[string]Batch{
		"empty":    {},
		"group":    {UpsertGroups: []Group{storeBatchGroup("g")}},
		"deletion": {DeleteGroups: []string{"g"}},
	} {
		_, err := harness.Store.ApplyBatch(contractCtx, contractApp, batch, contractNow)
		mustIs(testInstance, err, ErrNoCatalog, name+" without a catalog")
	}
	mustNoGroup(testInstance, harness, contractApp, "g")
}

func contractBatchCatalogRules(testInstance *testing.T, harness Harness) {
	batchSetup(testInstance, harness)
	destination := harness.SeedAppDestination(contractApp)
	badDestination := func(change func(*GroupDestination)) Batch {
		dest := GroupDestination{DestinationID: destination, SlotMinute: 15}
		change(&dest)
		return Batch{UpsertGroups: []Group{{Key: "bad", Label: "Bad", Destinations: []GroupDestination{dest}}}}
	}
	slot := 7
	cases := []struct {
		name  string
		batch Batch
	}{
		{"unknown item type", Batch{UpsertItems: []Item{storeBatchItem("i", "ok", func(item *Item) { item.TypeID = "nope" })}}},
		{"stage not in type", Batch{UpsertItems: []Item{storeBatchItem("i", "ok", func(item *Item) { item.Stages[0].Name = "overdue" })}}},
		{"unaligned destination slot", badDestination(func(dest *GroupDestination) { dest.SlotMinute = 7 })},
		{"unknown enabled type", badDestination(func(dest *GroupDestination) { dest.EnabledTypes = []string{"nope"} })},
		{"preference unknown type", Batch{UpsertPreferences: []Preference{{PersonHash: testHash(1), Enabled: true, Types: []PreferenceType{{TypeID: "nope"}}}}}},
		{"preference unaligned slot", Batch{UpsertPreferences: []Preference{{PersonHash: testHash(1), Enabled: true, SlotMinute: &slot}}}},
		{"key upserted and deleted", Batch{UpsertGroups: []Group{storeBatchGroup("dup")}, DeleteGroups: []string{"dup"}}},
		{"duplicate group", Batch{UpsertGroups: []Group{storeBatchGroup("dup"), storeBatchGroup("dup")}}},
		{"item into group deleted in batch", Batch{
			UpsertItems: []Item{storeBatchItem("i", "gone", nil)}, DeleteGroups: []string{"gone"},
		}},
	}
	for _, tc := range cases {
		batch := tc.batch
		batch.UpsertGroups = append([]Group{storeBatchGroup("ok")}, batch.UpsertGroups...)
		_, err := harness.Store.ApplyBatch(contractCtx, contractApp, batch, contractNow)
		if err == nil {
			testInstance.Fatalf("%s: batch applied", tc.name)
		}
		mustValidationError(testInstance, err, tc.name)
		mustNoGroup(testInstance, harness, contractApp, "ok")
		mustNoGroup(testInstance, harness, contractApp, "bad")
	}
}

func contractBatchExpiresAt(testInstance *testing.T, harness Harness) {
	putCatalog(testInstance, harness, contractApp, contractCatalog(testInstance, func(edit *Catalog) {
		edit.Types[0].Stages = []string{"start", "due"}
		edit.Types[0].ExpiresAfterSeconds = 7200
	}), 0)
	item := func(dueAt time.Duration) Item {
		return storeBatchItem("i", "g", func(item *Item) {
			// The latest instant is deliberately not the last stage by position.
			item.Stages = []Stage{{Name: "due", At: contractNow.Add(dueAt)}, {Name: "start", At: contractNow.Add(time.Hour)}}
			item.ExpiresAt = contractNow.Add(1000 * time.Hour) // ignored: the hub computes it
		})
	}
	push := func(dueAt, at time.Duration) {
		testInstance.Helper()
		applyOK(testInstance, harness, contractApp,
			Batch{UpsertGroups: []Group{storeBatchGroup("g")}, UpsertItems: []Item{item(dueAt)}}, at)
	}

	push(3*time.Hour, 0)
	stored := getItem(testInstance, harness, contractApp, "i")
	mustEqualTime(testInstance, stored.ExpiresAt, microNow(5*time.Hour), "expires_at on insert")
	mustEqualInt(testInstance, stored.StageEpoch, 0, "epoch on insert")

	push(3*time.Hour, time.Minute)
	mustEqualInt(testInstance, getItem(testInstance, harness, contractApp, "i").StageEpoch, 0, "epoch after identical re-push")

	push(4*time.Hour, 2*time.Minute)
	stored = getItem(testInstance, harness, contractApp, "i")
	mustEqualTime(testInstance, stored.ExpiresAt, microNow(6*time.Hour), "expires_at after moving the latest stage later")
	mustEqualInt(testInstance, stored.StageEpoch, 1, "epoch after a moved stage")

	putCatalog(testInstance, harness, contractApp, contractCatalog(testInstance, func(edit *Catalog) {
		edit.Types[0].Stages = []string{"start", "due"}
		edit.Types[0].ExpiresAfterSeconds = 3600
	}), time.Hour)
	mustEqualTime(testInstance, getItem(testInstance, harness, contractApp, "i").ExpiresAt, microNow(6*time.Hour),
		"a catalog edit alone leaves expires_at")
	push(4*time.Hour, 3*time.Minute)
	stored = getItem(testInstance, harness, contractApp, "i")
	mustEqualTime(testInstance, stored.ExpiresAt, microNow(5*time.Hour), "expires_at after the next upsert")
	mustEqualInt(testInstance, stored.StageEpoch, 1, "epoch unchanged by the expiry-only change")
}

func contractBatchOrderAndSameBatchGroup(testInstance *testing.T, harness Harness) {
	batchSetup(testInstance, harness)
	// The item names a group created in the same batch.
	result := applyOK(testInstance, harness, contractApp, Batch{
		UpsertItems:  []Item{storeBatchItem("i", "g", func(item *Item) { item.Audience = nil })},
		UpsertGroups: []Group{storeBatchGroup("g", testHash(1))},
	}, 0)
	mustEqualCounts(testInstance, result, BatchResult{Groups: BatchCounts{Upserted: 1}, Items: BatchCounts{Upserted: 1}})
	stored := getItem(testInstance, harness, contractApp, "i")
	if stored.GroupKey != "g" || len(stored.Audience) != 0 || stored.Audience == nil {
		testInstance.Fatalf("stored item = %+v, want group g and an empty, non-nil audience", stored)
	}

	// An unknown group fails and the rest of the batch is not written.
	_, err := harness.Store.ApplyBatch(contractCtx, contractApp, Batch{
		UpsertGroups:      []Group{storeBatchGroup("fresh")},
		UpsertItems:       []Item{storeBatchItem("orphan", "missing", nil)},
		UpsertPreferences: []Preference{{PersonHash: testHash(2), Enabled: true}},
	}, contractNow)
	mustIs(testInstance, err, ErrUnknownGroup, "item in an unknown group")
	mustNoGroup(testInstance, harness, contractApp, "fresh")
	mustNoItem(testInstance, harness, contractApp, "orphan")
	mustNoPreference(testInstance, harness, contractApp, testHash(2))

	// Item deletes run before group deletes, and groups are deleted after the
	// items that moved out of them were upserted elsewhere.
	result = applyOK(testInstance, harness, contractApp, Batch{
		UpsertGroups: []Group{storeBatchGroup("h")},
		UpsertItems:  []Item{storeBatchItem("i", "h", nil)},
		DeleteGroups: []string{"g"},
	}, time.Minute)
	mustEqualCounts(testInstance, result, BatchResult{Groups: BatchCounts{Upserted: 1, Deleted: 1}, Items: BatchCounts{Upserted: 1}})
	mustNoGroup(testInstance, harness, contractApp, "g")
	if moved := getItem(testInstance, harness, contractApp, "i"); moved.GroupKey != "h" {
		testInstance.Fatalf("item group = %q, want h (it left g before g was deleted)", moved.GroupKey)
	}
}

func contractBatchAllOrNothing(testInstance *testing.T, harness Harness) {
	batchSetup(testInstance, harness)
	applyOK(testInstance, harness, contractApp, Batch{
		UpsertGroups: []Group{storeBatchGroup("a", testHash(1))}, UpsertItems: []Item{storeBatchItem("ia", "a", nil)},
	}, 0)
	changedGroup := Group{Key: "a", Label: "Changed", Members: []string{testHash(2)}}

	// A validation failure in the last preference writes nothing.
	_, err := harness.Store.ApplyBatch(contractCtx, contractApp, Batch{
		UpsertGroups:      []Group{changedGroup, storeBatchGroup("b")},
		UpsertItems:       []Item{storeBatchItem("ia", "a", func(item *Item) { item.Label = "Changed" }), storeBatchItem("ib", "b", nil)},
		UpsertPreferences: []Preference{{PersonHash: testHash(1), Enabled: true}, {PersonHash: testHash(2), Enabled: true, Types: []PreferenceType{{TypeID: "nope"}}}},
		DeleteItems:       []string{"ia-not-there"},
	}, contractNow.Add(time.Minute))
	mustValidationError(testInstance, err, "last preference has an unknown type")

	// An unowned destination discovered at write time rolls the earlier writes back.
	_, err = harness.Store.ApplyBatch(contractCtx, contractApp, Batch{
		UpsertGroups: []Group{
			changedGroup,
			{Key: "c", Label: "C", Destinations: []GroupDestination{{DestinationID: 987654321, SlotMinute: 15}}},
		},
		UpsertPreferences: []Preference{{PersonHash: testHash(3), Enabled: true}},
	}, contractNow.Add(2*time.Minute))
	mustIs(testInstance, err, ErrUnknownDestination, "unowned destination")

	// An unknown group on a later item rolls the group and preference writes back.
	_, err = harness.Store.ApplyBatch(contractCtx, contractApp, Batch{
		UpsertGroups:      []Group{changedGroup},
		UpsertItems:       []Item{storeBatchItem("ia", "a", func(item *Item) { item.Label = "Changed" }), storeBatchItem("ix", "nowhere", nil)},
		UpsertPreferences: []Preference{{PersonHash: testHash(3), Enabled: true}},
	}, contractNow.Add(3*time.Minute))
	mustIs(testInstance, err, ErrUnknownGroup, "unknown group on a later item")

	group, err := harness.Store.GetGroup(contractCtx, contractApp, "a")
	mustNoError(testInstance, err, "group a survives")
	if group.Label != "Group a" || len(group.Members) != 1 || group.Members[0] != testHash(1) {
		testInstance.Fatalf("group a = %+v, want it unchanged", group)
	}
	if stored := getItem(testInstance, harness, contractApp, "ia"); stored.Label != "Item ia" {
		testInstance.Fatalf("item ia label = %q, want it unchanged", stored.Label)
	}
	for _, key := range []string{"b", "c"} {
		mustNoGroup(testInstance, harness, contractApp, key)
	}
	for _, key := range []string{"ib", "ix"} {
		mustNoItem(testInstance, harness, contractApp, key)
	}
	for _, hash := range []string{testHash(1), testHash(2), testHash(3)} {
		mustNoPreference(testInstance, harness, contractApp, hash)
	}
}

func contractBatchDeletesAndPersonRemoval(testInstance *testing.T, harness Harness) {
	batchSetup(testInstance, harness)
	person1, person2 := testHash(1), testHash(2)
	applyOK(testInstance, harness, contractApp, Batch{
		UpsertGroups: []Group{storeBatchGroup("g1", person1, person2), storeBatchGroup("g2", person1)},
		UpsertItems: []Item{
			storeBatchItem("i1", "g1", nil), storeBatchItem("i2", "g1", nil),
			storeBatchItem("i3", "g2", nil), storeBatchItem("i4", "g2", nil),
		},
		UpsertPreferences: []Preference{fullPreference(person1), fullPreference(person2)},
	}, 0)

	result := applyOK(testInstance, harness, contractApp, Batch{
		// Dropping person2 from g1 by re-upserting removes only that membership.
		UpsertGroups: []Group{storeBatchGroup("g1", person1)},
		// i1 exists, "never-there" does not, and i3/i4 go with g2's cascade.
		DeleteItems:       []string{"i1", "never-there"},
		DeleteGroups:      []string{"g2", "no-such-group"},
		DeletePreferences: []string{person2, testHash(9)},
	}, time.Minute)
	mustEqualCounts(testInstance, result, BatchResult{
		Groups:      BatchCounts{Upserted: 1, Deleted: 1},
		Items:       BatchCounts{Deleted: 1},
		Preferences: BatchCounts{Deleted: 1},
	})

	group, err := harness.Store.GetGroup(contractCtx, contractApp, "g1")
	mustNoError(testInstance, err, "g1 survives")
	if !reflect.DeepEqual(group.Members, []string{person1}) {
		testInstance.Fatalf("g1 members = %v, want only %s", group.Members, person1)
	}
	mustNoGroup(testInstance, harness, contractApp, "g2")
	getItem(testInstance, harness, contractApp, "i2")
	for _, key := range []string{"i1", "i3", "i4"} {
		mustNoItem(testInstance, harness, contractApp, key)
	}
	mustNoPreference(testInstance, harness, contractApp, person2)
	if kept := mustPreference(testInstance, harness, contractApp, person1); len(kept.Types) != 2 || len(kept.Items) != 2 || len(kept.Groups) != 2 {
		testInstance.Fatalf("person1's preference lost children: %+v", kept)
	}

	// A group delete removes its members and destinations too: re-creating g2 starts empty.
	applyOK(testInstance, harness, contractApp, Batch{UpsertGroups: []Group{storeBatchGroup("g2")}}, 90*time.Second)
	if reborn, err := harness.Store.GetGroup(contractCtx, contractApp, "g2"); err != nil || len(reborn.Members) != 0 {
		testInstance.Fatalf("re-created g2 = %+v, err %v, want no members", reborn, err)
	}

	// A preference delete removes its children: re-creating it starts empty.
	applyOK(testInstance, harness, contractApp, Batch{DeletePreferences: []string{person1}}, 2*time.Minute)
	applyOK(testInstance, harness, contractApp, Batch{
		UpsertPreferences: []Preference{{PersonHash: person1, Enabled: true}},
	}, 3*time.Minute)
	if again := mustPreference(testInstance, harness, contractApp, person1); len(again.Types)+len(again.Items)+len(again.Groups) != 0 {
		testInstance.Fatalf("re-created preference kept old children: %+v", again)
	}
}

func contractPreferencesRoundTrip(testInstance *testing.T, harness Harness) {
	batchSetup(testInstance, harness)
	person := testHash(1)
	mustNoPreference(testInstance, harness, contractApp, person)
	mustNoPreference(testInstance, harness, contractApp, "not-a-hash")
	mustNoPreference(testInstance, harness, "Bad App", person)
	_, applyErr := harness.Store.ApplyBatch(contractCtx, "Bad App", Batch{}, contractNow)
	mustValidationError(testInstance, applyErr, "invalid app id")

	want := fullPreference(person)
	applyOK(testInstance, harness, contractApp, Batch{UpsertPreferences: []Preference{want}}, 0)
	got := mustPreference(testInstance, harness, contractApp, person)
	if !got.Enabled || got.TimeZone != "Europe/Paris" || got.SlotMinute == nil || *got.SlotMinute != 30 ||
		got.Weekday == nil || *got.Weekday != 3 {
		testInstance.Fatalf("scalar fields = %+v", got)
	}
	if len(got.Groups) != 2 || got.Groups[0] != (PreferenceGroup{GroupKey: "ga", OptedIn: true}) ||
		got.Groups[1] != (PreferenceGroup{GroupKey: "gb", OptedIn: false}) {
		testInstance.Fatalf("groups = %+v, want sorted by key", got.Groups)
	}
	typeOne, typeTwo := got.Types[0], got.Types[1]
	if typeOne.TypeID != "t1" || typeOne.Enabled != nil || typeOne.Cadence != "every_n_days" ||
		typeOne.CadenceDays == nil || *typeOne.CadenceDays != 3 || typeOne.PersonalDestinationIDs != nil || typeOne.Routing != "" {
		testInstance.Fatalf("type t1 = %+v", typeOne)
	}
	if typeTwo.TypeID != "t2" || typeTwo.Enabled == nil || *typeTwo.Enabled || typeTwo.Routing != "both" ||
		!slices.Equal(typeTwo.PersonalDestinationIDs, []int64{2, 7}) || typeTwo.CadenceDays != nil {
		testInstance.Fatalf("type t2 = %+v", typeTwo)
	}
	itemOne, itemTwo := got.Items[0], got.Items[1]
	if itemOne.ItemKey != "ia" || itemOne.Muted || itemOne.Enabled == nil || *itemOne.Enabled || itemOne.Cadence != "weekly" {
		testInstance.Fatalf("item ia = %+v", itemOne)
	}
	if itemTwo.ItemKey != "ib" || !itemTwo.Muted || itemTwo.Enabled != nil || itemTwo.Cadence != "" || itemTwo.CadenceDays != nil {
		testInstance.Fatalf("item ib = %+v", itemTwo)
	}

	// Reads are copies.
	*got.SlotMinute = 45
	got.Types[1].PersonalDestinationIDs[0] = 99
	got.Groups[0].OptedIn = false
	again := mustPreference(testInstance, harness, contractApp, person)
	if *again.SlotMinute != 30 || !slices.Equal(again.Types[1].PersonalDestinationIDs, []int64{2, 7}) || !again.Groups[0].OptedIn {
		testInstance.Fatalf("a caller's edit reached the store: %+v", again)
	}

	// Enabled is a plain bool: an explicit false is stored as false.
	disabled := Preference{PersonHash: person, Enabled: false}
	applyOK(testInstance, harness, contractApp, Batch{UpsertPreferences: []Preference{disabled}}, time.Minute)
	replaced := mustPreference(testInstance, harness, contractApp, person)
	if replaced.Enabled || replaced.SlotMinute != nil || replaced.Weekday != nil || replaced.TimeZone != "" ||
		len(replaced.Groups)+len(replaced.Types)+len(replaced.Items) != 0 {
		testInstance.Fatalf("wholesale replace left state behind: %+v", replaced)
	}
	if replaced.Groups == nil || replaced.Types == nil || replaced.Items == nil {
		testInstance.Fatalf("children must be non-nil: %+v", replaced)
	}

	// Unknown type and bad pairing are refused before any write.
	_, err := harness.Store.ApplyBatch(contractCtx, contractApp, Batch{UpsertPreferences: []Preference{
		{PersonHash: testHash(2), Enabled: true, Types: []PreferenceType{{TypeID: "t1", Cadence: "every_n_days"}}},
	}}, contractNow)
	mustValidationError(testInstance, err, "every_n_days without cadence_days")
	zero := 0
	_, err = harness.Store.ApplyBatch(contractCtx, contractApp, Batch{UpsertPreferences: []Preference{
		{PersonHash: testHash(2), Enabled: true, Items: []PreferenceItem{{ItemKey: "x", Cadence: "every_n_days", CadenceDays: &zero}}},
	}}, contractNow)
	mustValidationError(testInstance, err, "present-but-zero cadence_days")
	mustNoPreference(testInstance, harness, contractApp, testHash(2))
}

// contractPreferenceDestinationIDs checks the destination list round-trips the same way in every store:
// sorted, the old single id folded to a list of one, empty and absent both nil, and a list-only change
// moves updated_at while an unchanged push does not.
func contractPreferenceDestinationIDs(testInstance *testing.T, harness Harness) {
	batchSetup(testInstance, harness)
	person := testHash(1)
	legacy := int64(5)
	push := func(at time.Duration, prefType PreferenceType) PreferenceType {
		testInstance.Helper()
		prefType.TypeID = "t1"
		applyOK(testInstance, harness, contractApp, Batch{UpsertPreferences: []Preference{
			{PersonHash: person, Enabled: true, Types: []PreferenceType{prefType}},
		}}, at)
		return mustPreference(testInstance, harness, contractApp, person).Types[0]
	}
	updatedAt := func() time.Time {
		testInstance.Helper()
		stamp, err := harness.PreferenceUpdatedAt(contractApp, person)
		mustNoError(testInstance, err, "preference updated_at")
		return stamp
	}
	for name, testCase := range map[string]struct {
		input PreferenceType
		want  []int64
	}{
		"unsorted list":       {PreferenceType{PersonalDestinationIDs: []int64{7, 2}}, []int64{2, 7}},
		"old field alone":     {PreferenceType{LegacyPersonalDestinationID: &legacy}, []int64{5}},
		"old field and list":  {PreferenceType{LegacyPersonalDestinationID: &legacy, PersonalDestinationIDs: []int64{5}}, []int64{5}},
		"empty list is none":  {PreferenceType{PersonalDestinationIDs: []int64{}}, nil},
		"absent list is none": {PreferenceType{}, nil},
		"fifty ids":           {PreferenceType{PersonalDestinationIDs: rangeIDs(50)}, rangeIDs(50)},
	} {
		if got := push(0, testCase.input); !slices.Equal(got.PersonalDestinationIDs, testCase.want) ||
			(testCase.want == nil && got.PersonalDestinationIDs != nil) || got.LegacyPersonalDestinationID != nil {
			testInstance.Fatalf("%s: stored %+v, want ids %v", name, got, testCase.want)
		}
	}

	push(0, PreferenceType{PersonalDestinationIDs: []int64{7, 2}})
	mustEqualTime(testInstance, updatedAt(), microNow(0), "insert")
	push(time.Hour, PreferenceType{PersonalDestinationIDs: []int64{2, 7}})
	mustEqualTime(testInstance, updatedAt(), microNow(0), "same ids in another order are a no-op write")
	push(2*time.Hour, PreferenceType{PersonalDestinationIDs: []int64{2, 7, 9}})
	mustEqualTime(testInstance, updatedAt(), microNow(2*time.Hour), "a list-only change is stored")
}

func rangeIDs(count int) []int64 {
	ids := make([]int64, count)
	for index := range ids {
		ids[index] = int64(index + 1)
	}
	return ids
}

func contractBatchUpdatedAtRules(testInstance *testing.T, harness Harness) {
	batchSetup(testInstance, harness)
	person := testHash(1)
	push := func(at time.Duration, itemLabel string, muted bool) {
		testInstance.Helper()
		preference := fullPreference(person)
		preference.Items[0].Muted = muted
		applyOK(testInstance, harness, contractApp, Batch{
			UpsertGroups:      []Group{storeBatchGroup("g", person)},
			UpsertItems:       []Item{storeBatchItem("i", "g", func(item *Item) { item.Label = itemLabel })},
			UpsertPreferences: []Preference{preference},
		}, at)
	}
	times := func() (itemCreated, itemUpdated, prefUpdated time.Time) {
		testInstance.Helper()
		var err error
		itemCreated, itemUpdated, err = harness.ItemTimes(contractApp, "i")
		mustNoError(testInstance, err, "item times")
		prefUpdated, err = harness.PreferenceUpdatedAt(contractApp, person)
		mustNoError(testInstance, err, "preference updated_at")
		return itemCreated, itemUpdated, prefUpdated
	}

	push(0, "one", true)
	created, itemUpdated, prefUpdated := times()
	mustEqualTime(testInstance, created, microNow(0), "item created_at")
	mustEqualTime(testInstance, itemUpdated, microNow(0), "item updated_at on insert")
	mustEqualTime(testInstance, prefUpdated, microNow(0), "preference updated_at on insert")

	push(time.Hour, "one", true)
	_, itemUpdated, prefUpdated = times()
	mustEqualTime(testInstance, itemUpdated, microNow(0), "identical item re-push leaves updated_at")
	mustEqualTime(testInstance, prefUpdated, microNow(0), "identical preference re-push leaves updated_at")

	push(2*time.Hour, "two", false)
	created, itemUpdated, prefUpdated = times()
	mustEqualTime(testInstance, created, microNow(0), "item created_at never moves")
	mustEqualTime(testInstance, itemUpdated, microNow(2*time.Hour), "a real item change moves updated_at")
	mustEqualTime(testInstance, prefUpdated, microNow(2*time.Hour), "a real preference change moves updated_at")

	// An expiry-only change (from a catalog edit) writes the value but not updated_at.
	putCatalog(testInstance, harness, contractApp, contractCatalog(testInstance, func(edit *Catalog) {
		edit.Types[0].ExpiresAfterSeconds = 7200
	}), 3*time.Hour)
	push(4*time.Hour, "two", false)
	_, itemUpdated, prefUpdated = times()
	mustEqualTime(testInstance, itemUpdated, microNow(2*time.Hour), "expiry-only change leaves updated_at")
	mustEqualTime(testInstance, prefUpdated, microNow(2*time.Hour), "unchanged preference leaves updated_at")
	mustEqualTime(testInstance, getItem(testInstance, harness, contractApp, "i").ExpiresAt, microNow(3*time.Hour),
		"expiry-only change is stored")

	// Raw snapshot stamps: no snapshot is involved, so every row reads unstamped.
	for kind, key := range map[string]string{"group": "g", "item": "i", "preference": person} {
		stamp, found, err := harness.RowSnapshotID(contractApp, kind, key)
		mustNoError(testInstance, err, kind+" stamp")
		if !found || stamp != "" {
			testInstance.Fatalf("%s stamp = %q found=%v, want an unstamped row", kind, stamp, found)
		}
	}
	if _, found, err := harness.RowSnapshotID(contractApp, "item", "missing"); err != nil || found {
		testInstance.Fatalf("missing row: found=%v err=%v", found, err)
	}
}

func contractBatchAppIsolation(testInstance *testing.T, harness Harness) {
	batchSetup(testInstance, harness)
	putCatalog(testInstance, harness, contractOtherApp, contractCatalog(testInstance, nil), 0)
	person := testHash(1)
	batchFor := func(label string, enabled bool) Batch {
		return Batch{
			UpsertGroups:      []Group{{Key: "g", Label: label, Members: []string{person}}},
			UpsertItems:       []Item{storeBatchItem("i", "g", func(item *Item) { item.Label = label })},
			UpsertPreferences: []Preference{{PersonHash: person, Enabled: enabled, TimeZone: "UTC"}},
		}
	}
	applyOK(testInstance, harness, contractApp, batchFor("A", true), 0)
	applyOK(testInstance, harness, contractOtherApp, batchFor("B", false), time.Minute)

	assertApp := func(app, label string, enabled bool) {
		testInstance.Helper()
		group, err := harness.Store.GetGroup(contractCtx, app, "g")
		mustNoError(testInstance, err, app+" group")
		if group.Label != label {
			testInstance.Fatalf("%s group label = %q, want %q", app, group.Label, label)
		}
		if item := getItem(testInstance, harness, app, "i"); item.Label != label {
			testInstance.Fatalf("%s item label = %q, want %q", app, item.Label, label)
		}
		if pref := mustPreference(testInstance, harness, app, person); pref.Enabled != enabled {
			testInstance.Fatalf("%s preference enabled = %v, want %v", app, pref.Enabled, enabled)
		}
	}
	assertApp(contractApp, "A", true)
	assertApp(contractOtherApp, "B", false)

	result := applyOK(testInstance, harness, contractOtherApp,
		Batch{DeleteItems: []string{"i"}, DeleteGroups: []string{"g"}, DeletePreferences: []string{person}}, 2*time.Minute)
	mustEqualCounts(testInstance, result, BatchResult{
		Groups: BatchCounts{Deleted: 1}, Items: BatchCounts{Deleted: 1}, Preferences: BatchCounts{Deleted: 1},
	})
	assertApp(contractApp, "A", true)
	mustNoGroup(testInstance, harness, contractOtherApp, "g")
	mustNoItem(testInstance, harness, contractOtherApp, "i")
	mustNoPreference(testInstance, harness, contractOtherApp, person)
}

func contractBatchKeepsLedger(testInstance *testing.T, harness Harness) {
	batchSetup(testInstance, harness)
	applyOK(testInstance, harness, contractApp, Batch{
		UpsertGroups: []Group{storeBatchGroup("g", testHash(1))}, UpsertItems: []Item{storeBatchItem("i", "g", nil)},
		UpsertPreferences: []Preference{{PersonHash: testHash(1), Enabled: true}},
	}, 0)
	itemKey := personKey(contractApp, "g", "i")
	groupKey := personKey(contractApp, "g", "")
	for index, key := range []FireKey{itemKey, groupKey} {
		claimed, err := harness.Store.ClaimFire(contractCtx, claimFor(key, index+1), contractNow)
		mustNoError(testInstance, err, "claim")
		sent := completion(claimed.Fire, StatusSent, OutcomeSent, "")
		if key.ItemKey == "" {
			cursorAt := contractNow
			sent.CursorAt = &cursorAt
		}
		_, err = harness.Store.CompleteFire(contractCtx, sent, contractNow)
		mustNoError(testInstance, err, "complete")
	}
	applyOK(testInstance, harness, contractApp, Batch{
		DeleteItems: []string{"i"}, DeleteGroups: []string{"g"}, DeletePreferences: []string{testHash(1)},
	}, time.Minute)
	for _, key := range []FireKey{itemKey, groupKey} {
		latest, err := harness.Store.LatestFires(contractCtx, key)
		mustNoError(testInstance, err, "latest")
		if latest.LatestSent == nil {
			testInstance.Fatalf("ledger row for %+v vanished", key)
		}
	}
	_, err := harness.Store.GetDigestCursor(contractCtx, CursorKey{AppID: contractApp, Target: groupKey.Target, GroupKey: "g", TypeID: "chore"})
	mustNoError(testInstance, err, "cursor survives")
}
