package reminders

import (
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"
)

func int64Ptr(value int64) *int64 { return &value }

func preferenceBatch(preference Preference) Batch {
	return Batch{UpsertPreferences: []Preference{preference}}
}

const destinationsField = "preferences.upsert[0].types[0].personal_destination_ids"

// destinationBatch is a one-preference batch with one "chore" type built from the given destination fields.
func destinationBatch(prefType PreferenceType) Batch {
	prefType.TypeID = "chore"
	return preferenceBatch(Preference{PersonHash: testHash(1), Types: []PreferenceType{prefType}})
}

func TestValidateBatchExtraRules(testInstance *testing.T) {
	hash := testHash(1)
	dupStageItem := batchItem("i", "g")
	dupStageItem.Stages = []Stage{
		{Name: "due", At: time.Date(2026, 1, 2, 0, 0, 0, 0, time.UTC)},
		{Name: "due", At: time.Date(2026, 1, 3, 0, 0, 0, 0, time.UTC)},
	}
	zeroAtItem := batchItem("i", "g")
	zeroAtItem.Stages = []Stage{{Name: "due"}}
	cases := []struct {
		name      string
		batch     Batch
		wantField string
	}{
		// Reused validators keep their own non-indexed tail; pinned here.
		{"duplicate stage name", Batch{UpsertItems: []Item{dupStageItem}}, "items.upsert[0].stages.name"},
		{"unset stage at", Batch{UpsertItems: []Item{zeroAtItem}}, "items.upsert[0].stages.at"},
		{"bad time zone", preferenceBatch(Preference{PersonHash: hash, TimeZone: "Nope/Zone"}), "preferences.upsert[0].time_zone"},
		{"slot negative", preferenceBatch(Preference{PersonHash: hash, SlotMinute: intPtr(-15)}), "preferences.upsert[0].slot_minute"},
		{"slot 1440", preferenceBatch(Preference{PersonHash: hash, SlotMinute: intPtr(1440)}), "preferences.upsert[0].slot_minute"},
		{"weekday 1 ok", preferenceBatch(Preference{PersonHash: hash, Weekday: intPtr(1)}), ""},
		{"weekday 7 ok", preferenceBatch(Preference{PersonHash: hash, Weekday: intPtr(7)}), ""},
		{"duplicate preference upsert", Batch{UpsertPreferences: []Preference{{PersonHash: hash}, {PersonHash: hash}}}, "preferences.upsert[1].person_hash"},
		{"malformed preference delete hash", Batch{DeletePreferences: []string{"x"}}, "preferences.delete[0]"},
		{"empty delete key", Batch{DeleteGroups: []string{""}}, "groups.delete[0]"},
		{"empty child group key", preferenceBatch(Preference{PersonHash: hash, Groups: []PreferenceGroup{{}}}), "preferences.upsert[0].groups[0].group_key"},
		{"empty child item key", preferenceBatch(Preference{PersonHash: hash, Items: []PreferenceItem{{}}}), "preferences.upsert[0].items[0].item_key"},
		{"empty child type id", preferenceBatch(Preference{PersonHash: hash, Types: []PreferenceType{{}}}), "preferences.upsert[0].types[0].type_id"},
		{"unknown type cadence", preferenceBatch(Preference{PersonHash: hash, Types: []PreferenceType{{TypeID: "chore", Cadence: "monthly"}}}), "preferences.upsert[0].types[0].cadence"},
		{"unknown item cadence", preferenceBatch(Preference{PersonHash: hash, Items: []PreferenceItem{{ItemKey: "i", Cadence: "monthly"}}}), "preferences.upsert[0].items[0].cadence"},
		{"weekly with days", preferenceBatch(Preference{PersonHash: hash, Types: []PreferenceType{{TypeID: "chore", Cadence: CatalogEveryWeekly, CadenceDays: intPtr(2)}}}), "preferences.upsert[0].types[0].cadence_days"},
		{"once with days", preferenceBatch(Preference{PersonHash: hash, Items: []PreferenceItem{{ItemKey: "i", Cadence: CatalogEveryOnce, CadenceDays: intPtr(2)}}}), "preferences.upsert[0].items[0].cadence_days"},
		{"type days without cadence", preferenceBatch(Preference{PersonHash: hash, Types: []PreferenceType{{TypeID: "chore", CadenceDays: intPtr(2)}}}), "preferences.upsert[0].types[0].cadence_days"},
		{"type every_n_days 366 ok", preferenceBatch(Preference{PersonHash: hash, Types: []PreferenceType{{TypeID: "chore", Cadence: CatalogEveryNDays, CadenceDays: intPtr(366)}}}), ""},
		{"type every_n_days 367", preferenceBatch(Preference{PersonHash: hash, Types: []PreferenceType{{TypeID: "chore", Cadence: CatalogEveryNDays, CadenceDays: intPtr(367)}}}), "preferences.upsert[0].types[0].cadence_days"},
		{"negative personal destination", preferenceBatch(Preference{PersonHash: hash, Types: []PreferenceType{{TypeID: "chore", LegacyPersonalDestinationID: int64Ptr(-1)}}}), "preferences.upsert[0].types[0].personal_destination_id"},
		{"personal destination 1 ok", preferenceBatch(Preference{PersonHash: hash, Types: []PreferenceType{{TypeID: "chore", Routing: CatalogRoutingBoth, LegacyPersonalDestinationID: int64Ptr(1)}}}), ""},
		{"destination list zero", destinationBatch(PreferenceType{PersonalDestinationIDs: []int64{0}}), destinationsField},
		{"destination list negative", destinationBatch(PreferenceType{PersonalDestinationIDs: []int64{-1}}), destinationsField},
		{"destination list duplicate", destinationBatch(PreferenceType{PersonalDestinationIDs: []int64{3, 3}}), destinationsField},
		{"destination list 51", destinationBatch(PreferenceType{PersonalDestinationIDs: rangeIDs(51)}), destinationsField},
		{"destination list 50 ok", destinationBatch(PreferenceType{PersonalDestinationIDs: rangeIDs(50)}), ""},
		{"destination list unsorted ok", destinationBatch(PreferenceType{PersonalDestinationIDs: []int64{7, 2}}), ""},
		{"destination list empty ok", destinationBatch(PreferenceType{PersonalDestinationIDs: []int64{}}), ""},
		{"old zero", destinationBatch(PreferenceType{LegacyPersonalDestinationID: int64Ptr(0)}), "preferences.upsert[0].types[0].personal_destination_id"},
		{"old 5 with [6]", destinationBatch(PreferenceType{LegacyPersonalDestinationID: int64Ptr(5), PersonalDestinationIDs: []int64{6}}), destinationsField},
		{"old 5 with [5, 6]", destinationBatch(PreferenceType{LegacyPersonalDestinationID: int64Ptr(5), PersonalDestinationIDs: []int64{5, 6}}), destinationsField},
		{"old 5 with []", destinationBatch(PreferenceType{LegacyPersonalDestinationID: int64Ptr(5), PersonalDestinationIDs: []int64{}}), destinationsField},
		{"old 5 with [5] ok", destinationBatch(PreferenceType{LegacyPersonalDestinationID: int64Ptr(5), PersonalDestinationIDs: []int64{5}}), ""},
		{"old 5 alone ok", destinationBatch(PreferenceType{LegacyPersonalDestinationID: int64Ptr(5)}), ""},
		{"routing personal ok", preferenceBatch(Preference{PersonHash: hash, Types: []PreferenceType{{TypeID: "chore", Routing: CatalogRoutingPersonal}}}), ""},
	}
	for _, testCase := range cases {
		testInstance.Run(testCase.name, func(testInstance *testing.T) {
			err := validateBatch("app_one", testCase.batch, batchCatalog())
			if got := fieldOf(err); got != testCase.wantField {
				testInstance.Fatalf("field = %q (err %v), want %q", got, err, testCase.wantField)
			}
			if testCase.wantField == "" && err != nil {
				testInstance.Fatalf("unexpected error %v", err)
			}
		})
	}
}

func TestValidateBatchRejectsBadAppID(testInstance *testing.T) {
	err := validateBatch("Not A Valid App", Batch{}, batchCatalog())
	if fieldOf(err) != "app_id" {
		testInstance.Fatalf("err = %v, want app_id refusal", err)
	}
	if err := validateBatch("other_app", Batch{}, batchCatalog()); err != nil {
		testInstance.Fatalf("valid app id refused: %v", err)
	}
}

func TestValidateBatchZeroCatalogSlotFailsClosed(testInstance *testing.T) {
	batch := Batch{UpsertGroups: []Group{batchGroup("g")}}
	err := validateBatch("app_one", batch, Catalog{Types: batchCatalog().Types})
	if fieldOf(err) != "groups.upsert[0].destinations[0].slot_minute" {
		testInstance.Fatalf("err = %v, want slot_minute refusal", err)
	}
}

// An item with both an unset expires_at and a stage fault reports the stage
// fault: validateItem runs the field rules first, then the expires_at check.
func TestValidateItemFaultOrdering(testInstance *testing.T) {
	item := validItem()
	item.ExpiresAt = time.Time{}
	item.Stages = nil
	if got := fieldOf(validateItem(item)); got != "item.stages" {
		testInstance.Fatalf("winning field = %q, want item.stages", got)
	}
}

func TestExportedKeyChecksRejectUnsafeText(testInstance *testing.T) {
	for _, key := range []string{"a\x00b", "\xff"} {
		assertValidation(testInstance, ValidateKey("group_key", key), true, "ValidateKey unsafe")
	}
}

func TestCapErrorText(testInstance *testing.T) {
	wrapped := fmt.Errorf("ctx: %w", &CapError{Kind: CapKindGroups, Count: 3, Limit: 2})
	var capErr *CapError
	if !errors.As(wrapped, &capErr) || !strings.Contains(capErr.Error(), CapKindGroups) {
		testInstance.Fatalf("CapError text or errors.As failed: %v", wrapped)
	}
}

func TestProblemFieldsCarryNoInput(testInstance *testing.T) {
	const marker = "SECRETMARKER"
	err := validateBatch("app_one", Batch{UpsertGroups: []Group{batchGroup(marker)}, DeleteGroups: []string{marker}}, batchCatalog())
	if err == nil || strings.Contains(fieldOf(err), marker) {
		testInstance.Fatalf("field carries input: %v", err)
	}
}
