package reminders

import (
	"errors"
	"strings"
	"testing"
	"time"
)

func batchCatalog() Catalog {
	return Catalog{
		Version: CatalogVersion, SlotMinutes: 15,
		Caps: CatalogCaps{Items: 10, Groups: 10, Persons: 10, SendsPerTick: 10},
		Types: []CatalogType{{
			ID: "chore", Kind: CatalogKindPing, Stages: []string{"due", "overdue"},
			ExpiresAfterSeconds: 3600,
		}},
	}
}

func intPtr(value int) *int { return &value }

func batchGroup(key string) Group {
	return Group{Key: key, Label: "Home", Destinations: []GroupDestination{{DestinationID: 1, SlotMinute: 15, EnabledTypes: []string{"chore"}}}}
}

func batchItem(key, groupKey string) Item {
	item := validItem()
	item.Key, item.GroupKey = key, groupKey
	item.ExpiresAt = time.Time{}
	return item
}

func batchPreference(hash string) Preference {
	return Preference{PersonHash: hash, Enabled: true}
}

func fieldOf(err error) string {
	var validationErr *ValidationError
	if errors.As(err, &validationErr) {
		return validationErr.Field
	}
	return ""
}

func TestValidateBatch(testInstance *testing.T) {
	zero := 0
	days := 5
	hash := testHash(1)
	cases := []struct {
		name      string
		batch     Batch
		wantField string // empty means valid
	}{
		{"empty ok", Batch{}, ""},
		{"valid mixed", Batch{
			UpsertGroups:      []Group{batchGroup("g")},
			UpsertItems:       []Item{batchItem("i", "g")},
			UpsertPreferences: []Preference{batchPreference(hash)},
		}, ""},
		{"unknown item type", Batch{UpsertItems: []Item{func() Item { item := batchItem("i", "g"); item.TypeID = "nope"; return item }()}}, "items.upsert[0].type_id"},
		{"stage outside type", Batch{UpsertItems: []Item{func() Item { item := batchItem("i", "g"); item.Stages[0].Name = "later"; return item }()}}, "items.upsert[0].stages[0].name"},
		{"unknown enabled type", Batch{UpsertGroups: []Group{func() Group {
			group := batchGroup("g")
			group.Destinations[0].EnabledTypes = []string{"nope"}
			return group
		}()}}, "groups.upsert[0].destinations[0].enabled_types[0]"},
		{"group slot unaligned", Batch{UpsertGroups: []Group{func() Group { group := batchGroup("g"); group.Destinations[0].SlotMinute = 10; return group }()}}, "groups.upsert[0].destinations[0].slot_minute"},
		{"group slot zero ok", Batch{UpsertGroups: []Group{func() Group { group := batchGroup("g"); group.Destinations[0].SlotMinute = 0; return group }()}}, ""},
		{"group slot largest aligned ok", Batch{UpsertGroups: []Group{func() Group { group := batchGroup("g"); group.Destinations[0].SlotMinute = 1425; return group }()}}, ""},
		{"preference unknown type", Batch{UpsertPreferences: []Preference{{PersonHash: hash, Types: []PreferenceType{{TypeID: "nope"}}}}}, "preferences.upsert[0].types[0].type_id"},
		{"preference slot unaligned", Batch{UpsertPreferences: []Preference{{PersonHash: hash, SlotMinute: intPtr(7)}}}, "preferences.upsert[0].slot_minute"},
		{"preference slot aligned", Batch{UpsertPreferences: []Preference{{PersonHash: hash, SlotMinute: intPtr(1425)}}}, ""},
		{"weekday 8", Batch{UpsertPreferences: []Preference{{PersonHash: hash, Weekday: intPtr(8)}}}, "preferences.upsert[0].weekday"},
		{"weekday 0", Batch{UpsertPreferences: []Preference{{PersonHash: hash, Weekday: &zero}}}, "preferences.upsert[0].weekday"},
		{"every_n_days without days", Batch{UpsertPreferences: []Preference{{PersonHash: hash, Types: []PreferenceType{{TypeID: "chore", Cadence: CatalogEveryNDays}}}}}, "preferences.upsert[0].types[0].cadence_days"},
		{"days with daily", Batch{UpsertPreferences: []Preference{{PersonHash: hash, Types: []PreferenceType{{TypeID: "chore", Cadence: CatalogEveryDaily, CadenceDays: &days}}}}}, "preferences.upsert[0].types[0].cadence_days"},
		{"days without cadence", Batch{UpsertPreferences: []Preference{{PersonHash: hash, Items: []PreferenceItem{{ItemKey: "i", CadenceDays: &days}}}}}, "preferences.upsert[0].items[0].cadence_days"},
		{"preference_explicit_zero_refused personal_destination_id", Batch{UpsertPreferences: []Preference{{PersonHash: hash, Types: []PreferenceType{{TypeID: "chore", LegacyPersonalDestinationID: func() *int64 { zeroID := int64(0); return &zeroID }()}}}}}, "preferences.upsert[0].types[0].personal_destination_id"},
		{"preference_explicit_zero_refused type cadence_days", Batch{UpsertPreferences: []Preference{{PersonHash: hash, Types: []PreferenceType{{TypeID: "chore", CadenceDays: &zero}}}}}, "preferences.upsert[0].types[0].cadence_days"},
		{"preference_explicit_zero_refused type every_n_days zero", Batch{UpsertPreferences: []Preference{{PersonHash: hash, Types: []PreferenceType{{TypeID: "chore", Cadence: CatalogEveryNDays, CadenceDays: &zero}}}}}, "preferences.upsert[0].types[0].cadence_days"},
		{"preference_explicit_zero_refused item cadence_days", Batch{UpsertPreferences: []Preference{{PersonHash: hash, Items: []PreferenceItem{{ItemKey: "i", CadenceDays: &zero}}}}}, "preferences.upsert[0].items[0].cadence_days"},
		{"preference_explicit_zero_refused item every_n_days zero", Batch{UpsertPreferences: []Preference{{PersonHash: hash, Items: []PreferenceItem{{ItemKey: "i", Cadence: CatalogEveryNDays, CadenceDays: &zero}}}}}, "preferences.upsert[0].items[0].cadence_days"},
		{"cadence_days 1 ok", Batch{UpsertPreferences: []Preference{{PersonHash: hash, Items: []PreferenceItem{{ItemKey: "i", Cadence: CatalogEveryNDays, CadenceDays: intPtr(1)}}}}}, ""},
		{"cadence_days 366 ok", Batch{UpsertPreferences: []Preference{{PersonHash: hash, Items: []PreferenceItem{{ItemKey: "i", Cadence: CatalogEveryNDays, CadenceDays: intPtr(366)}}}}}, ""},
		{"cadence_days 367", Batch{UpsertPreferences: []Preference{{PersonHash: hash, Items: []PreferenceItem{{ItemKey: "i", Cadence: CatalogEveryNDays, CadenceDays: intPtr(367)}}}}}, "preferences.upsert[0].items[0].cadence_days"},
		{"bad routing", Batch{UpsertPreferences: []Preference{{PersonHash: hash, Types: []PreferenceType{{TypeID: "chore", Routing: "pigeon"}}}}}, "preferences.upsert[0].types[0].routing"},
		{"duplicate preference child type", Batch{UpsertPreferences: []Preference{{PersonHash: hash, Types: []PreferenceType{{TypeID: "chore"}, {TypeID: "chore"}}}}}, "preferences.upsert[0].types[1].type_id"},
		{"duplicate preference child group", Batch{UpsertPreferences: []Preference{{PersonHash: hash, Groups: []PreferenceGroup{{GroupKey: "g"}, {GroupKey: "g"}}}}}, "preferences.upsert[0].groups[1].group_key"},
		{"duplicate preference child item", Batch{UpsertPreferences: []Preference{{PersonHash: hash, Items: []PreferenceItem{{ItemKey: "i"}, {ItemKey: "i"}}}}}, "preferences.upsert[0].items[1].item_key"},
		{"bad preference hash", Batch{UpsertPreferences: []Preference{{PersonHash: "x"}}}, "preferences.upsert[0].person_hash"},
		{"group in upsert and delete", Batch{UpsertGroups: []Group{batchGroup("g")}, DeleteGroups: []string{"g"}}, "groups.upsert[0].key"},
		{"item in upsert and delete", Batch{UpsertItems: []Item{batchItem("i", "g")}, DeleteItems: []string{"i"}}, "items.upsert[0].key"},
		{"preference in upsert and delete", Batch{UpsertPreferences: []Preference{batchPreference(hash)}, DeletePreferences: []string{hash}}, "preferences.upsert[0].person_hash"},
		{"duplicate group upsert", Batch{UpsertGroups: []Group{batchGroup("g"), batchGroup("g")}}, "groups.upsert[1].key"},
		{"duplicate item upsert", Batch{UpsertItems: []Item{batchItem("i", "g"), batchItem("i", "g")}}, "items.upsert[1].key"},
		{"duplicate group delete", Batch{DeleteGroups: []string{"g", "g"}}, "groups.delete[1]"},
		{"duplicate item delete", Batch{DeleteItems: []string{"i", "i"}}, "items.delete[1]"},
		{"duplicate preference delete", Batch{DeletePreferences: []string{hash, hash}}, "preferences.delete[1]"},
		{"item into deleted group", Batch{UpsertItems: []Item{batchItem("i", "g")}, DeleteGroups: []string{"g"}}, "items.upsert[0].group_key"},
		{"snapshot bad id", Batch{SnapshotID: "ABC"}, "snapshot_id"},
		{"snapshot ok", Batch{SnapshotID: strings.Repeat("a", 32)}, ""},
		{"snapshot with group delete", Batch{SnapshotID: strings.Repeat("a", 32), DeleteGroups: []string{"g"}}, "groups.delete"},
		{"snapshot with item delete", Batch{SnapshotID: strings.Repeat("a", 32), DeleteItems: []string{"i"}}, "items.delete"},
		{"snapshot with preference delete", Batch{SnapshotID: strings.Repeat("a", 32), DeletePreferences: []string{hash}}, "preferences.delete"},
		{"reused validator path is indexed", Batch{UpsertItems: []Item{batchItem("ok", "g"), batchItem("a", "g"), batchItem("b", "g"), func() Item { item := batchItem("i", ""); return item }()}}, "items.upsert[3].group_key"},
		{"reused group validator path is indexed", Batch{UpsertGroups: []Group{func() Group { group := batchGroup("g"); group.Label = ""; return group }()}}, "groups.upsert[0].label"},
	}
	for _, testCase := range cases {
		testInstance.Run(testCase.name, func(testInstance *testing.T) {
			err := validateBatch("app_one", testCase.batch, batchCatalog())
			if testCase.wantField == "" {
				if err != nil {
					testInstance.Fatalf("unexpected error %v", err)
				}
				return
			}
			var validationErr *ValidationError
			if !errors.As(err, &validationErr) {
				testInstance.Fatalf("err = %v, want *ValidationError at %q", err, testCase.wantField)
			}
			if validationErr.Field != testCase.wantField {
				testInstance.Fatalf("field = %q, want %q", validationErr.Field, testCase.wantField)
			}
		})
	}
}

func TestValidateBatchDoesNotRequireExpiresAt(testInstance *testing.T) {
	item := batchItem("i", "g")
	if err := validateBatch("app_one", Batch{UpsertItems: []Item{item}}, batchCatalog()); err != nil {
		testInstance.Fatalf("batch item without expires_at refused: %v", err)
	}
	if err := validateItem(item); fieldOf(err) != "item.expires_at" {
		testInstance.Fatalf("validateItem must still require expires_at, got %v", err)
	}
}

func TestValidateBatchProblemsCarryNoInput(testInstance *testing.T) {
	const marker = "SECRETMARKER"
	hash := testHash(1)
	badItem := func(mutate func(*Item)) Item {
		item := batchItem(marker, marker)
		mutate(&item)
		return item
	}
	batches := []Batch{
		{UpsertItems: []Item{badItem(func(item *Item) { item.TypeID = marker })}},
		{UpsertItems: []Item{badItem(func(item *Item) { item.Stages[0].Name = marker })}},
		{UpsertItems: []Item{batchItem(marker, "g"), batchItem(marker, "g")}},
		{UpsertGroups: []Group{batchGroup(marker), batchGroup(marker)}},
		{UpsertGroups: []Group{batchGroup(marker)}, DeleteGroups: []string{marker}},
		{DeleteItems: []string{marker, marker}},
		{UpsertItems: []Item{batchItem("i", marker)}, DeleteGroups: []string{marker}},
		{UpsertPreferences: []Preference{{PersonHash: hash, Types: []PreferenceType{{TypeID: marker}}}}},
		{UpsertPreferences: []Preference{{PersonHash: hash, Types: []PreferenceType{{TypeID: "chore", Routing: marker}}}}},
		{UpsertPreferences: []Preference{{PersonHash: hash, Items: []PreferenceItem{{ItemKey: marker}, {ItemKey: marker}}}}},
		{SnapshotID: marker},
	}
	for index, batch := range batches {
		err := validateBatch("app_one", batch, batchCatalog())
		if err == nil {
			testInstance.Errorf("batch %d: want an error", index)
			continue
		}
		if strings.Contains(err.Error(), marker) {
			testInstance.Errorf("batch %d: error carries input: %v", index, err)
		}
	}
}

func TestDuplicateKeyProblemsCarryNoKey(testInstance *testing.T) {
	const marker = "SECRETMARKER"
	group := batchGroup(marker)
	err := validateGroups("app_one", []Group{group, group})
	if err == nil || strings.Contains(err.Error(), marker) {
		testInstance.Errorf("group duplicate: %v", err)
	}
	item := validItem()
	item.Key = marker
	err = validateItems("app_one", []Item{item, item})
	if err == nil || strings.Contains(err.Error(), marker) {
		testInstance.Errorf("item duplicate: %v", err)
	}
}

func TestComputeExpiresAtUsesLatestStage(testInstance *testing.T) {
	late := time.Date(2026, 3, 1, 12, 0, 0, 123456789, time.UTC)
	early := time.Date(2026, 3, 1, 8, 0, 0, 0, time.UTC)
	item := Item{Stages: []Stage{{Name: "overdue", At: late}, {Name: "due", At: early}}}
	got := computeExpiresAt(item, CatalogType{ExpiresAfterSeconds: 3600})
	want := time.Date(2026, 3, 1, 13, 0, 0, 123456000, time.UTC)
	if !got.Equal(want) {
		testInstance.Fatalf("expires_at = %v, want %v", got, want)
	}
}

func TestCatalogTypeByID(testInstance *testing.T) {
	catalog := batchCatalog()
	if got, ok := catalog.TypeByID("chore"); !ok || got.ID != "chore" {
		testInstance.Fatalf("TypeByID(chore) = %v, %v", got, ok)
	}
	if _, ok := catalog.TypeByID("nope"); ok {
		testInstance.Fatal("TypeByID(nope) found")
	}
}

func TestExportedKeyChecks(testInstance *testing.T) {
	for _, key := range []string{"", strings.Repeat("k", 129)} {
		assertValidation(testInstance, ValidateKey("group_key", key), true, "ValidateKey")
	}
	assertValidation(testInstance, ValidateKey("group_key", "ok"), false, "ValidateKey ok")
	for _, id := range []string{"", strings.Repeat("a", 31), strings.Repeat("a", 33), strings.Repeat("A", 32), strings.Repeat("g", 32)} {
		assertValidation(testInstance, ValidateSnapshotID("snapshot_id", id), true, "ValidateSnapshotID")
	}
	assertValidation(testInstance, ValidateSnapshotID("snapshot_id", strings.Repeat("0f", 16)), false, "ValidateSnapshotID ok")
}

func TestCapErrorAs(testInstance *testing.T) {
	wrapped := errors.Join(errors.New("ctx"), &CapError{Kind: CapKindItems, Count: 3, Limit: 2})
	var capErr *CapError
	if !errors.As(wrapped, &capErr) || capErr.Kind != CapKindItems {
		testInstance.Fatalf("errors.As failed: %v", wrapped)
	}
}
