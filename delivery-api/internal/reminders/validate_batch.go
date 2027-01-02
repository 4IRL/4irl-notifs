package reminders

import (
	"errors"
	"slices"
	"strings"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/personhash"
)

// Batch validation: field rules reused from the per-element validators plus the
// catalog rules and the batch-level rules. Every problem text is fixed; no
// field or problem ever carries input from the batch. Field paths are built
// from indexes (items.upsert[3].stages[1].name).

const (
	minWeekday = 1
	maxWeekday = 7
)

// rewriteField turns a reused validator's own-prefixed field ("item.group_key")
// into the indexed wire path ("items.upsert[3].group_key").
func rewriteField(err error, ownPrefix, wirePath string) error {
	var validationErr *ValidationError
	if !errors.As(err, &validationErr) {
		return err
	}
	rest := strings.TrimPrefix(validationErr.Field, ownPrefix)
	return &ValidationError{Field: wirePath + "." + rest, Problem: validationErr.Problem}
}

// checkKeyList validates a delete list and rejects duplicates inside it.
func checkKeyList(field string, keys []string) (map[string]struct{}, error) {
	seen := make(map[string]struct{}, len(keys))
	for index, key := range keys {
		path := indexPath(field, index)
		if err := ValidateKey(path, key); err != nil {
			return nil, err
		}
		if _, dup := seen[key]; dup {
			return nil, invalid(path, "duplicate key in batch")
		}
		seen[key] = struct{}{}
	}
	return seen, nil
}

func slotAligned(slotMinute, slotMinutes int) bool {
	return slotMinutes > 0 && slotMinute%slotMinutes == 0
}

// validateBatch checks a whole batch against the app's catalog before any write.
func validateBatch(appID string, batch Batch, catalog Catalog) error {
	if err := validateAppID(appID); err != nil {
		return err
	}
	if batch.SnapshotID != "" {
		if err := ValidateSnapshotID("snapshot_id", batch.SnapshotID); err != nil {
			return err
		}
		if len(batch.DeleteGroups) > 0 {
			return invalid("groups.delete", "not allowed in a snapshot batch")
		}
		if len(batch.DeleteItems) > 0 {
			return invalid("items.delete", "not allowed in a snapshot batch")
		}
		if len(batch.DeletePreferences) > 0 {
			return invalid("preferences.delete", "not allowed in a snapshot batch")
		}
	}
	deletedGroups, err := validateGroupBatch(batch, catalog)
	if err != nil {
		return err
	}
	if err := validateItemBatch(batch, catalog, deletedGroups); err != nil {
		return err
	}
	return validatePreferenceBatch(batch, catalog)
}

func validateGroupBatch(batch Batch, catalog Catalog) (map[string]struct{}, error) {
	deleted, err := checkKeyList("groups.delete", batch.DeleteGroups)
	if err != nil {
		return nil, err
	}
	seen := make(map[string]struct{}, len(batch.UpsertGroups))
	for index, group := range batch.UpsertGroups {
		path := indexPath("groups.upsert", index)
		if err := validateGroupFields(group); err != nil {
			return nil, rewriteField(err, "group.", path)
		}
		if _, dup := seen[group.Key]; dup {
			return nil, invalid(path+".key", "duplicate key in batch")
		}
		seen[group.Key] = struct{}{}
		if _, both := deleted[group.Key]; both {
			return nil, invalid(path+".key", "key is also deleted in this batch")
		}
		for destIndex, destination := range group.Destinations {
			destPath := indexPath(path+".destinations", destIndex)
			if !slotAligned(destination.SlotMinute, catalog.SlotMinutes) {
				return nil, invalid(destPath+".slot_minute", "must be a multiple of the catalog slot size")
			}
			for typeIndex, typeID := range destination.EnabledTypes {
				if _, known := catalog.TypeByID(typeID); !known {
					return nil, invalid(indexPath(destPath+".enabled_types", typeIndex), "unknown type")
				}
			}
		}
	}
	return deleted, nil
}

func validateItemBatch(batch Batch, catalog Catalog, deletedGroups map[string]struct{}) error {
	deleted, err := checkKeyList("items.delete", batch.DeleteItems)
	if err != nil {
		return err
	}
	seen := make(map[string]struct{}, len(batch.UpsertItems))
	for index, item := range batch.UpsertItems {
		path := indexPath("items.upsert", index)
		if err := validateItemFields(item); err != nil {
			return rewriteField(err, "item.", path)
		}
		if _, dup := seen[item.Key]; dup {
			return invalid(path+".key", "duplicate key in batch")
		}
		seen[item.Key] = struct{}{}
		if _, both := deleted[item.Key]; both {
			return invalid(path+".key", "key is also deleted in this batch")
		}
		if _, gone := deletedGroups[item.GroupKey]; gone {
			return invalid(path+".group_key", "group is deleted in this batch")
		}
		catalogType, known := catalog.TypeByID(item.TypeID)
		if !known {
			return invalid(path+".type_id", "unknown type")
		}
		for stageIndex, stage := range item.Stages {
			if !slices.Contains(catalogType.Stages, stage.Name) {
				return invalid(indexPath(path+".stages", stageIndex)+".name", "not a stage of this type")
			}
		}
	}
	return nil
}

func validatePreferenceBatch(batch Batch, catalog Catalog) error {
	deleted := make(map[string]struct{}, len(batch.DeletePreferences))
	for index, hash := range batch.DeletePreferences {
		path := indexPath("preferences.delete", index)
		if !personhash.IsHash(hash) {
			return invalid(path, "malformed person hash")
		}
		if _, dup := deleted[hash]; dup {
			return invalid(path, "duplicate key in batch")
		}
		deleted[hash] = struct{}{}
	}
	seen := make(map[string]struct{}, len(batch.UpsertPreferences))
	for index, preference := range batch.UpsertPreferences {
		path := indexPath("preferences.upsert", index)
		if !personhash.IsHash(preference.PersonHash) {
			return invalid(path+".person_hash", "malformed person hash")
		}
		if _, dup := seen[preference.PersonHash]; dup {
			return invalid(path+".person_hash", "duplicate key in batch")
		}
		seen[preference.PersonHash] = struct{}{}
		if _, both := deleted[preference.PersonHash]; both {
			return invalid(path+".person_hash", "key is also deleted in this batch")
		}
		if err := validatePreference(preference, path, catalog); err != nil {
			return err
		}
	}
	return nil
}

func validatePreference(preference Preference, path string, catalog Catalog) error {
	if err := validateZone(path+".time_zone", preference.TimeZone); err != nil {
		return err
	}
	if preference.SlotMinute != nil {
		slot := *preference.SlotMinute
		if slot < 0 || slot > maxSlotMinute {
			return invalid(path+".slot_minute", "must be 0-%d", maxSlotMinute)
		}
		if !slotAligned(slot, catalog.SlotMinutes) {
			return invalid(path+".slot_minute", "must be a multiple of the catalog slot size")
		}
	}
	if preference.Weekday != nil && (*preference.Weekday < minWeekday || *preference.Weekday > maxWeekday) {
		return invalid(path+".weekday", "must be %d-%d", minWeekday, maxWeekday)
	}
	groupKeys := make(map[string]struct{}, len(preference.Groups))
	for index, group := range preference.Groups {
		groupPath := indexPath(path+".groups", index)
		if err := ValidateKey(groupPath+".group_key", group.GroupKey); err != nil {
			return err
		}
		if _, dup := groupKeys[group.GroupKey]; dup {
			return invalid(groupPath+".group_key", "contains a duplicate")
		}
		groupKeys[group.GroupKey] = struct{}{}
	}
	typeIDs := make(map[string]struct{}, len(preference.Types))
	for index, prefType := range preference.Types {
		typePath := indexPath(path+".types", index)
		if err := ValidateKey(typePath+".type_id", prefType.TypeID); err != nil {
			return err
		}
		if _, dup := typeIDs[prefType.TypeID]; dup {
			return invalid(typePath+".type_id", "contains a duplicate")
		}
		typeIDs[prefType.TypeID] = struct{}{}
		if _, known := catalog.TypeByID(prefType.TypeID); !known {
			return invalid(typePath+".type_id", "unknown type")
		}
		switch prefType.Routing {
		case "", CatalogRoutingNtfy, CatalogRoutingPersonal, CatalogRoutingBoth:
		default:
			return invalid(typePath+".routing", problemBadValue)
		}
		if err := validatePersonalDestinations(typePath, prefType); err != nil {
			return err
		}
		if err := validateCadencePair(typePath, prefType.Cadence, prefType.CadenceDays); err != nil {
			return err
		}
	}
	itemKeys := make(map[string]struct{}, len(preference.Items))
	for index, prefItem := range preference.Items {
		itemPath := indexPath(path+".items", index)
		if err := ValidateKey(itemPath+".item_key", prefItem.ItemKey); err != nil {
			return err
		}
		if _, dup := itemKeys[prefItem.ItemKey]; dup {
			return invalid(itemPath+".item_key", "contains a duplicate")
		}
		itemKeys[prefItem.ItemKey] = struct{}{}
		if err := validateCadencePair(itemPath, prefItem.Cadence, prefItem.CadenceDays); err != nil {
			return err
		}
	}
	return nil
}

// validatePersonalDestinations judges the destination list and the old single
// id of one preference type. A non-nil list (even empty) counts as sent; the
// old id must then be exactly that list of one.
func validatePersonalDestinations(typePath string, prefType PreferenceType) error {
	legacy := prefType.LegacyPersonalDestinationID
	if legacy != nil && *legacy <= 0 {
		return invalid(typePath+".personal_destination_id", "must be positive")
	}
	listPath := typePath + ".personal_destination_ids"
	if len(prefType.PersonalDestinationIDs) > MaxPersonalDestinationsPerType {
		return invalid(listPath, "must have at most %d ids", MaxPersonalDestinationsPerType)
	}
	seen := make(map[int64]struct{}, len(prefType.PersonalDestinationIDs))
	for _, destinationID := range prefType.PersonalDestinationIDs {
		if destinationID <= 0 {
			return invalid(listPath, "ids must be positive")
		}
		if _, dup := seen[destinationID]; dup {
			return invalid(listPath, "contains a duplicate")
		}
		seen[destinationID] = struct{}{}
	}
	if legacy != nil && prefType.PersonalDestinationIDs != nil &&
		(len(prefType.PersonalDestinationIDs) != 1 || prefType.PersonalDestinationIDs[0] != *legacy) {
		return invalid(listPath, "must be exactly [personal_destination_id] when both are sent")
	}
	return nil
}

// validateCadencePair mirrors the _cadence_pair_check constraints: every_n_days
// needs cadence_days (1-366) and any other cadence (or none) refuses it.
func validateCadencePair(path, cadence string, days *int) error {
	switch cadence {
	case "", CatalogEveryOnce, CatalogEveryDaily, CatalogEveryWeekly:
		if days != nil {
			return invalid(path+".cadence_days", "only allowed with cadence every_n_days")
		}
	case CatalogEveryNDays:
		if days == nil {
			return invalid(path+".cadence_days", "required with cadence every_n_days")
		}
		if *days < MinCadenceDays || *days > MaxCadenceDays {
			return invalid(path+".cadence_days", "must be %d-%d", MinCadenceDays, MaxCadenceDays)
		}
	default:
		return invalid(path+".cadence", problemBadValue)
	}
	return nil
}

// computeExpiresAt is the latest stage instant plus the type's expiry window.
func computeExpiresAt(item Item, itemType CatalogType) time.Time {
	var latest time.Time
	for _, stage := range item.Stages {
		if stage.At.After(latest) {
			latest = stage.At
		}
	}
	return normalizeTime(latest.Add(time.Duration(itemType.ExpiresAfterSeconds) * time.Second))
}
