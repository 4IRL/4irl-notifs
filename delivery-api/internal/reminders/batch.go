package reminders

import (
	"reflect"
	"slices"
	"strings"
	"time"
)

// itemsCeilingFactor multiplies Caps.Items into the hard ceiling on stored item
// rows (expired ones included).
const itemsCeilingFactor = 2

// stateCounts are one app's counts for the cap checks. Items counts rows with
// expires_at > now, ItemsTotal the ceiling's row count, Groups the groups and
// Persons the distinct person hashes over group members and preferences.
type stateCounts struct {
	Items      int
	ItemsTotal int
	Groups     int
	Persons    int
}

// checkCaps compares the after-counts with the catalog caps. A kind is refused
// only when it is over its limit AND grew, so an update at the cap succeeds and
// a lowered cap never evicts. Order: items, items_total, groups, persons.
func checkCaps(before, after stateCounts, caps CatalogCaps) error {
	checks := []struct {
		kind          string
		before, after int
		limit         int
	}{
		{CapKindItems, before.Items, after.Items, caps.Items},
		{CapKindItemsTotal, before.ItemsTotal, after.ItemsTotal, itemsCeilingFactor * caps.Items},
		{CapKindGroups, before.Groups, after.Groups, caps.Groups},
		{CapKindPersons, before.Persons, after.Persons, caps.Persons},
	}
	for _, check := range checks {
		if check.after > check.limit && check.after > check.before {
			return &CapError{Kind: check.kind, Count: check.after, Limit: check.limit}
		}
	}
	return nil
}

// checkChunkGroups enforces that every item of a snapshot chunk belongs to a
// group stamped with the same snapshot: one upserted by this chunk or already
// in stamped (the keys of stored groups carrying the chunk's stamp). A group
// that does not exist is simply not stamped.
func checkChunkGroups(batch Batch, stamped map[string]struct{}) error {
	inChunk := make(map[string]struct{}, len(batch.UpsertGroups))
	for _, group := range batch.UpsertGroups {
		inChunk[group.Key] = struct{}{}
	}
	for index, item := range batch.UpsertItems {
		_, inThisChunk := inChunk[item.GroupKey]
		_, inEarlierChunk := stamped[item.GroupKey]
		if !inThisChunk && !inEarlierChunk {
			return invalid(indexPath("items.upsert", index)+".group_key", "group not in snapshot")
		}
	}
	return nil
}

// snapshotState maps a stored snapshot row to the refusal a chunk or commit
// gets: committed first (even past expiry), then expired, else nil.
func snapshotState(snapshot Snapshot, now time.Time) error {
	if snapshot.CommittedAt != nil {
		return ErrSnapshotCommitted
	}
	if !now.Before(snapshot.ExpiresAt) {
		return ErrSnapshotExpired
	}
	return nil
}

// prepareBatch validates a whole batch against the catalog (nothing is written
// by either store before this passes) and returns a copy whose items carry the
// hub-computed expires_at. The caller's batch is never modified.
func prepareBatch(appID string, batch Batch, catalog Catalog) (Batch, error) {
	if err := validateBatch(appID, batch, catalog); err != nil {
		return Batch{}, err
	}
	prepared := batch
	prepared.UpsertItems = make([]Item, len(batch.UpsertItems))
	for index, item := range batch.UpsertItems {
		catalogType, known := catalog.TypeByID(item.TypeID)
		if !known {
			// validateBatch refused unknown types; fail closed if that ever drifts.
			return Batch{}, invalid(indexPath("items.upsert", index)+".type_id", "unknown type")
		}
		item.ExpiresAt = computeExpiresAt(item, catalogType)
		prepared.UpsertItems[index] = item
	}
	return prepared, nil
}

// canonicalPreference returns a deep copy with children sorted by key and
// never-nil slices, so equal preferences compare equal and reads never alias.
func canonicalPreference(preference Preference) Preference {
	canonical := preference
	canonical.SlotMinute = copyPointer(preference.SlotMinute)
	canonical.Weekday = copyPointer(preference.Weekday)
	canonical.Groups = slices.Clone(preference.Groups)
	if canonical.Groups == nil {
		canonical.Groups = []PreferenceGroup{}
	}
	slices.SortFunc(canonical.Groups, func(left, right PreferenceGroup) int {
		return strings.Compare(left.GroupKey, right.GroupKey)
	})
	canonical.Types = make([]PreferenceType, len(preference.Types))
	for index, prefType := range preference.Types {
		prefType.Enabled = copyPointer(prefType.Enabled)
		prefType.PersonalDestinationIDs = canonicalDestinationIDs(prefType)
		prefType.LegacyPersonalDestinationID = nil
		prefType.CadenceDays = copyPointer(prefType.CadenceDays)
		canonical.Types[index] = prefType
	}
	slices.SortFunc(canonical.Types, func(left, right PreferenceType) int {
		return strings.Compare(left.TypeID, right.TypeID)
	})
	canonical.Items = make([]PreferenceItem, len(preference.Items))
	for index, prefItem := range preference.Items {
		prefItem.Enabled = copyPointer(prefItem.Enabled)
		prefItem.CadenceDays = copyPointer(prefItem.CadenceDays)
		canonical.Items[index] = prefItem
	}
	slices.SortFunc(canonical.Items, func(left, right PreferenceItem) int {
		return strings.Compare(left.ItemKey, right.ItemKey)
	})
	return canonical
}

// canonicalDestinationIDs returns a sorted copy of the type's ids, folding the
// old single id in when no list was sent; empty becomes nil.
func canonicalDestinationIDs(prefType PreferenceType) []int64 {
	ids := slices.Clone(prefType.PersonalDestinationIDs)
	if ids == nil && prefType.LegacyPersonalDestinationID != nil {
		ids = []int64{*prefType.LegacyPersonalDestinationID}
	}
	if len(ids) == 0 {
		return nil
	}
	slices.Sort(ids)
	return ids
}

func copyPointer[T any](value *T) *T {
	if value == nil {
		return nil
	}
	copied := *value
	return &copied
}

// preferencesEqual compares two canonical preferences by value.
func preferencesEqual(left, right Preference) bool {
	return reflect.DeepEqual(left, right)
}

func sortedPreferences(preferences []Preference) []Preference {
	ordered := slices.Clone(preferences)
	slices.SortFunc(ordered, func(left, right Preference) int {
		return strings.Compare(left.PersonHash, right.PersonHash)
	})
	return ordered
}
