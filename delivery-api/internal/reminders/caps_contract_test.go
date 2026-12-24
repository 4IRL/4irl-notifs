package reminders

import (
	"errors"
	"fmt"
	"testing"
	"time"
)

// Contract cases for the per-app state caps enforced inside ApplyBatch.

// capsSetup stores a catalog with the given caps; type t1 expires 3600 s after
// its latest stage, the minimum, so tests can build already-expired items.
func capsSetup(testInstance *testing.T, harness Harness, items, groups, persons int, at time.Duration) {
	testInstance.Helper()
	putCatalog(testInstance, harness, contractApp, contractCatalog(testInstance, func(edit *Catalog) {
		edit.Caps.Items, edit.Caps.Groups, edit.Caps.Persons = items, groups, persons
		edit.Types[0].ExpiresAfterSeconds = 3600
	}), at)
}

// expiredCapsItem has computed expires_at one second before contractNow.
func expiredCapsItem(key, group string) Item {
	return storeBatchItem(key, group, func(item *Item) {
		item.Stages = []Stage{{Name: "due", At: contractNow.Add(-3601 * time.Second)}}
	})
}

func capsItems(group string, prefix string, count int) []Item {
	items := make([]Item, count)
	for index := range items {
		items[index] = storeBatchItem(fmt.Sprintf("%s%d", prefix, index), group, nil)
	}
	return items
}

func expiredCapsItems(group string, prefix string, count int) []Item {
	items := make([]Item, count)
	for index := range items {
		items[index] = expiredCapsItem(fmt.Sprintf("%s%d", prefix, index), group)
	}
	return items
}

func mustCapError(testInstance *testing.T, err error, kind string, count, limit int, what string) {
	testInstance.Helper()
	var capErr *CapError
	if !errors.As(err, &capErr) {
		testInstance.Fatalf("%s: err = %v, want *CapError", what, err)
	}
	if capErr.Kind != kind || capErr.Count != count || capErr.Limit != limit {
		testInstance.Fatalf("%s: cap error = %+v, want kind %s count %d limit %d", what, *capErr, kind, count, limit)
	}
}

func applyAt(harness Harness, batch Batch, at time.Duration) error {
	_, err := harness.Store.ApplyBatch(contractCtx, contractApp, batch, contractNow.Add(at))
	return err
}

func contractCapsAtLimit(testInstance *testing.T, harness Harness) {
	capsSetup(testInstance, harness, 2, 2, 2, 0)
	applyOK(testInstance, harness, contractApp, Batch{
		UpsertGroups: []Group{storeBatchGroup("g1", testHash(1), testHash(2)), storeBatchGroup("g2")},
		UpsertItems:  capsItems("g1", "i", 2),
	}, 0)

	err := applyAt(harness, Batch{UpsertItems: capsItems("g1", "i", 3)}, time.Minute)
	mustCapError(testInstance, err, CapKindItems, 3, 2, "items cap+1")
	mustNoItem(testInstance, harness, contractApp, "i2")

	err = applyAt(harness, Batch{UpsertGroups: []Group{storeBatchGroup("g3")}}, time.Minute)
	mustCapError(testInstance, err, CapKindGroups, 3, 2, "groups cap+1")
	mustNoGroup(testInstance, harness, contractApp, "g3")

	err = applyAt(harness, Batch{UpsertPreferences: []Preference{{PersonHash: testHash(3), Enabled: true}}}, time.Minute)
	mustCapError(testInstance, err, CapKindPersons, 3, 2, "persons cap+1")
	mustNoPreference(testInstance, harness, contractApp, testHash(3))
}

func contractCapsUpdateAtLimit(testInstance *testing.T, harness Harness) {
	capsSetup(testInstance, harness, 2, 1, 1, 0)
	applyOK(testInstance, harness, contractApp, Batch{
		UpsertGroups:      []Group{storeBatchGroup("g", testHash(1))},
		UpsertItems:       capsItems("g", "i", 2),
		UpsertPreferences: []Preference{{PersonHash: testHash(1), Enabled: true}},
	}, 0)
	applyOK(testInstance, harness, contractApp, Batch{
		UpsertGroups:      []Group{{Key: "g", Label: "Renamed", Members: []string{testHash(1)}}},
		UpsertItems:       []Item{storeBatchItem("i0", "g", func(item *Item) { item.Label = "Changed" })},
		UpsertPreferences: []Preference{{PersonHash: testHash(1), Enabled: false}},
	}, time.Minute)
	if got := getItem(testInstance, harness, contractApp, "i0").Label; got != "Changed" {
		testInstance.Fatalf("label = %q, want the update applied at the cap", got)
	}
	group, err := harness.Store.GetGroup(contractCtx, contractApp, "g")
	mustNoError(testInstance, err, "get group")
	if group.Label != "Renamed" {
		testInstance.Fatalf("group label = %q, want Renamed", group.Label)
	}
	if mustPreference(testInstance, harness, contractApp, testHash(1)).Enabled {
		testInstance.Fatal("preference still enabled, want the update applied at the cap")
	}
}

func contractCapsMixedBatch(testInstance *testing.T, harness Harness) {
	capsSetup(testInstance, harness, 2, 5, 5, 0)
	applyOK(testInstance, harness, contractApp, Batch{
		UpsertGroups: []Group{storeBatchGroup("g")}, UpsertItems: capsItems("g", "i", 2),
	}, 0)
	err := applyAt(harness, Batch{
		UpsertGroups:      []Group{storeBatchGroup("before"), storeBatchGroup("g")},
		UpsertItems:       []Item{storeBatchItem("new", "before", nil), storeBatchItem("i0", "g", func(item *Item) { item.Label = "X" })},
		UpsertPreferences: []Preference{{PersonHash: testHash(4), Enabled: true}},
	}, time.Minute)
	mustCapError(testInstance, err, CapKindItems, 3, 2, "mixed batch")
	mustNoGroup(testInstance, harness, contractApp, "before")
	mustNoItem(testInstance, harness, contractApp, "new")
	mustNoPreference(testInstance, harness, contractApp, testHash(4))
	if got := getItem(testInstance, harness, contractApp, "i0").Label; got != "Item i0" {
		testInstance.Fatalf("label = %q, want the update rolled back", got)
	}
}

func contractCapsLoweredNeverEvicts(testInstance *testing.T, harness Harness) {
	capsSetup(testInstance, harness, 3, 3, 3, 0)
	applyOK(testInstance, harness, contractApp, Batch{
		UpsertGroups: []Group{storeBatchGroup("a", testHash(1)), storeBatchGroup("b", testHash(2)), storeBatchGroup("c", testHash(3))},
		UpsertItems:  capsItems("a", "i", 3),
	}, 0)
	capsSetup(testInstance, harness, 1, 1, 1, time.Minute)
	for index := range 3 {
		getItem(testInstance, harness, contractApp, fmt.Sprintf("i%d", index))
	}

	applyOK(testInstance, harness, contractApp, Batch{
		UpsertItems: []Item{storeBatchItem("i0", "a", func(item *Item) { item.Label = "Changed" })},
	}, 2*time.Minute)
	err := applyAt(harness, Batch{UpsertItems: capsItems("a", "n", 1)}, 3*time.Minute)
	mustCapError(testInstance, err, CapKindItems, 4, 1, "growth over a lowered items cap")
	err = applyAt(harness, Batch{UpsertGroups: []Group{storeBatchGroup("d")}}, 3*time.Minute)
	mustCapError(testInstance, err, CapKindGroups, 4, 1, "growth over a lowered groups cap")
	err = applyAt(harness, Batch{UpsertPreferences: []Preference{{PersonHash: testHash(4), Enabled: true}}}, 3*time.Minute)
	mustCapError(testInstance, err, CapKindPersons, 4, 1, "growth over a lowered persons cap")

	// Shrinking is always allowed, even while still over the cap.
	applyOK(testInstance, harness, contractApp, Batch{DeleteItems: []string{"i1"}, DeleteGroups: []string{"c"}}, 4*time.Minute)
	mustNoItem(testInstance, harness, contractApp, "i1")
	mustNoGroup(testInstance, harness, contractApp, "c")
}

func contractCapsExpiredItemsFree(testInstance *testing.T, harness Harness) {
	capsSetup(testInstance, harness, 3, 5, 5, 0)
	applyOK(testInstance, harness, contractApp, Batch{
		UpsertGroups: []Group{storeBatchGroup("g")},
		UpsertItems:  append(expiredCapsItems("g", "old", 3), capsItems("g", "live", 3)...),
	}, 0)
	err := applyAt(harness, Batch{UpsertItems: capsItems("g", "extra", 1)}, time.Minute)
	mustCapError(testInstance, err, CapKindItems, 4, 3, "live items still capped")
}

func contractCapsPersonsUnion(testInstance *testing.T, harness Harness) {
	capsSetup(testInstance, harness, 5, 5, 2, 0)
	applyOK(testInstance, harness, contractApp, Batch{
		UpsertGroups:      []Group{storeBatchGroup("g", testHash(1), testHash(2)), storeBatchGroup("h", testHash(1))},
		UpsertPreferences: []Preference{{PersonHash: testHash(1), Enabled: true}, {PersonHash: testHash(2), Enabled: true}},
	}, 0)
	err := applyAt(harness, Batch{UpsertPreferences: []Preference{{PersonHash: testHash(3), Enabled: true}}}, time.Minute)
	mustCapError(testInstance, err, CapKindPersons, 3, 2, "third distinct person")
	err = applyAt(harness, Batch{UpsertGroups: []Group{storeBatchGroup("h", testHash(1), testHash(3))}}, time.Minute)
	mustCapError(testInstance, err, CapKindPersons, 3, 2, "third person as a member")
	// Swapping a member for another with the preference gone is net zero.
	applyOK(testInstance, harness, contractApp, Batch{
		UpsertGroups:      []Group{storeBatchGroup("g", testHash(1), testHash(3))},
		DeletePreferences: []string{testHash(2)},
	}, 2*time.Minute)
}

func contractCapsNetZeroSwap(testInstance *testing.T, harness Harness) {
	capsSetup(testInstance, harness, 2, 2, 5, 0)
	applyOK(testInstance, harness, contractApp, Batch{
		UpsertGroups: []Group{storeBatchGroup("a"), storeBatchGroup("b")}, UpsertItems: capsItems("a", "i", 2),
	}, 0)
	applyOK(testInstance, harness, contractApp, Batch{
		UpsertGroups: []Group{storeBatchGroup("c")}, UpsertItems: capsItems("c", "n", 1),
		DeleteItems: []string{"i0"}, DeleteGroups: []string{"b"},
	}, time.Minute)
	getItem(testInstance, harness, contractApp, "n0")
	mustNoItem(testInstance, harness, contractApp, "i0")
	mustNoGroup(testInstance, harness, contractApp, "b")
	if _, err := harness.Store.GetGroup(contractCtx, contractApp, "c"); err != nil {
		testInstance.Fatalf("group c: %v", err)
	}
}

func contractCapsExpiredUpsertAtLimit(testInstance *testing.T, harness Harness) {
	capsSetup(testInstance, harness, 2, 5, 5, 0)
	applyOK(testInstance, harness, contractApp, Batch{
		UpsertGroups: []Group{storeBatchGroup("g")}, UpsertItems: capsItems("g", "i", 2),
	}, 0)
	applyOK(testInstance, harness, contractApp, Batch{UpsertItems: []Item{expiredCapsItem("old", "g")}}, time.Minute)
	getItem(testInstance, harness, contractApp, "old")
}

// The expired row is excluded from the live count before and after the batch.
func contractCapsExpiredExcludedBothCounts(testInstance *testing.T, harness Harness) {
	capsSetup(testInstance, harness, 2, 5, 5, 0)
	applyOK(testInstance, harness, contractApp, Batch{
		UpsertGroups: []Group{storeBatchGroup("g")},
		UpsertItems: []Item{
			storeBatchItem("soon", "g", nil), // stage +1h, expires +2h
			storeBatchItem("late", "g", func(item *Item) { item.Stages[0].At = contractNow.Add(10 * time.Hour) }),
		},
	}, 0)
	// At +3h "soon" is expired: three rows, two live, so adding one live item fits.
	applyOK(testInstance, harness, contractApp, Batch{
		UpsertItems: []Item{storeBatchItem("third", "g", func(item *Item) { item.Stages[0].At = contractNow.Add(12 * time.Hour) })},
	}, 3*time.Hour)
	getItem(testInstance, harness, contractApp, "third")
}

func contractCapsHardItemCeiling(testInstance *testing.T, harness Harness) {
	capsSetup(testInstance, harness, 2, 5, 5, 0)
	applyOK(testInstance, harness, contractApp, Batch{
		UpsertGroups: []Group{storeBatchGroup("g")}, UpsertItems: expiredCapsItems("g", "e", 4),
	}, 0)
	expired := getItem(testInstance, harness, contractApp, "e3")
	if expired.ExpiresAt.After(contractNow) {
		testInstance.Fatalf("expires_at = %v, want at or before now", expired.ExpiresAt)
	}

	err := applyAt(harness, Batch{UpsertItems: expiredCapsItems("g", "e", 5)}, time.Minute)
	mustCapError(testInstance, err, CapKindItemsTotal, 5, 4, "one row over the ceiling")
	mustNoItem(testInstance, harness, contractApp, "e4")

	// Updates and shrinking batches at the ceiling succeed.
	applyOK(testInstance, harness, contractApp, Batch{
		UpsertItems: []Item{expiredCapsItem("e0", "g")}, DeleteItems: []string{"e1"},
	}, 2*time.Minute)
	applyOK(testInstance, harness, contractApp, Batch{UpsertItems: []Item{expiredCapsItem("e5", "g")}}, 3*time.Minute)
}

func contractCapsCeilingKindPrecedence(testInstance *testing.T, harness Harness) {
	capsSetup(testInstance, harness, 1, 1, 5, 0)
	// Live items cap (1) and ceiling (2) both broken: items wins.
	err := applyAt(harness, Batch{
		UpsertGroups: []Group{storeBatchGroup("g")}, UpsertItems: capsItems("g", "i", 3),
	}, 0)
	mustCapError(testInstance, err, CapKindItems, 3, 1, "items before items_total")

	// Ceiling and groups cap both broken: items_total wins.
	err = applyAt(harness, Batch{
		UpsertGroups: []Group{storeBatchGroup("g1"), storeBatchGroup("g2")}, UpsertItems: expiredCapsItems("g1", "e", 3),
	}, 0)
	mustCapError(testInstance, err, CapKindItemsTotal, 3, 2, "items_total before groups")
	mustNoGroup(testInstance, harness, contractApp, "g1")
}

func contractCapsHardCeilingNeverEvicts(testInstance *testing.T, harness Harness) {
	capsSetup(testInstance, harness, 3, 5, 5, 0)
	applyOK(testInstance, harness, contractApp, Batch{
		UpsertGroups: []Group{storeBatchGroup("g")}, UpsertItems: expiredCapsItems("g", "e", 6),
	}, 0)
	capsSetup(testInstance, harness, 1, 5, 5, time.Minute)
	for index := range 6 {
		getItem(testInstance, harness, contractApp, fmt.Sprintf("e%d", index))
	}
	applyOK(testInstance, harness, contractApp, Batch{
		UpsertItems: []Item{expiredCapsItem("e0", "g")},
	}, 2*time.Minute)
	err := applyAt(harness, Batch{UpsertItems: expiredCapsItems("g", "n", 1)}, 3*time.Minute)
	mustCapError(testInstance, err, CapKindItemsTotal, 7, 2, "growth over the lowered ceiling")
	applyOK(testInstance, harness, contractApp, Batch{DeleteItems: []string{"e1", "e2"}}, 4*time.Minute)
	mustNoItem(testInstance, harness, contractApp, "e1")
	mustNoItem(testInstance, harness, contractApp, "e2")
}
