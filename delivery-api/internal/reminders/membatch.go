package reminders

import (
	"context"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/personhash"
)

// ApplyBatch implements Store. Everything is validated and resolved before the
// first mutation, so a failure leaves the store untouched.
func (store *MemStore) ApplyBatch(_ context.Context, appID string, batch Batch, now time.Time) (BatchResult, error) {
	if err := validateAppID(appID); err != nil {
		return BatchResult{}, err
	}
	now = normalizeTime(now)
	store.mutex.Lock()
	defer store.mutex.Unlock()

	stored, found := store.catalogs[appID]
	if !found {
		return BatchResult{}, ErrNoCatalog
	}
	stamp := batch.SnapshotID
	if stamp != "" {
		if err := ValidateSnapshotID("snapshot_id", stamp); err != nil {
			return BatchResult{}, err
		}
		snapshot, known := store.snapshots[appID][stamp]
		if !known {
			return BatchResult{}, ErrSnapshotNotFound
		}
		if err := snapshotState(snapshot, now); err != nil {
			return BatchResult{}, err
		}
	}
	prepared, err := prepareBatch(appID, batch, stored.Catalog)
	if err != nil {
		return BatchResult{}, err
	}
	if stamp != "" {
		stampedGroups := map[string]struct{}{}
		for groupKey, group := range store.groups[appID] {
			if group.snapshotID == stamp {
				stampedGroups[groupKey] = struct{}{}
			}
		}
		if err = checkChunkGroups(prepared, stampedGroups); err != nil {
			return BatchResult{}, err
		}
	}

	// Resolve references in the same order the Postgres store hits them.
	upsertedGroups := make(map[string]struct{}, len(prepared.UpsertGroups))
	for _, group := range prepared.UpsertGroups {
		for _, destination := range group.Destinations {
			if _, owned := store.appDestinations[appID][destination.DestinationID]; !owned {
				return BatchResult{}, ErrUnknownDestination
			}
		}
		upsertedGroups[group.Key] = struct{}{}
	}
	for _, item := range prepared.UpsertItems {
		_, exists := store.groups[appID][item.GroupKey]
		if _, created := upsertedGroups[item.GroupKey]; !exists && !created {
			return BatchResult{}, ErrUnknownGroup
		}
	}

	before := store.countStateLocked(appID, now, stamp)
	backup := store.backupAppLocked(appID)
	result := store.applyWritesLocked(appID, prepared, now)
	store.stampLocked(appID, prepared, stamp)
	if err = checkCaps(before, store.countStateLocked(appID, now, stamp), stored.Catalog.Caps); err != nil {
		store.restoreAppLocked(appID, backup)
		return BatchResult{}, err
	}
	return result, nil
}

// appState is a copy of one app's mutable reminder state, kept so a cap
// refusal can roll the writes back.
type appState struct {
	groups      map[string]*storedGroup
	items       map[string]*StoredItem
	preferences map[string]*storedPreference
}

// backupAppLocked copies the row structs shallowly. That is safe only because
// the put*Locked writers replace a row's value wholesale with freshly allocated
// slices and deletes only remove map keys; an in-place slice mutation would
// corrupt the rollback.
func (store *MemStore) backupAppLocked(appID string) appState {
	backup := appState{
		groups:      make(map[string]*storedGroup, len(store.groups[appID])),
		items:       make(map[string]*StoredItem, len(store.items[appID])),
		preferences: make(map[string]*storedPreference, len(store.preferences[appID])),
	}
	for key, stored := range store.groups[appID] {
		copied := *stored
		backup.groups[key] = &copied
	}
	for key, stored := range store.items[appID] {
		copied := *stored
		backup.items[key] = &copied
	}
	for key, stored := range store.preferences[appID] {
		copied := *stored
		backup.preferences[key] = &copied
	}
	return backup
}

func (store *MemStore) restoreAppLocked(appID string, backup appState) {
	store.groups[appID] = backup.groups
	store.items[appID] = backup.items
	store.preferences[appID] = backup.preferences
}

// countStateLocked mirrors the Postgres countState: an empty stamp counts the
// whole app, a stamp restricts every count to rows stamped with it except the
// ceiling total, which also counts rows still live at now (so a snapshot cannot hide live rows from the ceiling).
func (store *MemStore) countStateLocked(appID string, now time.Time, stamp string) stateCounts {
	var counts stateCounts
	for _, item := range store.items[appID] {
		inScope := stamp == "" || item.snapshotID == stamp
		live := item.ExpiresAt.After(now)
		if inScope && live {
			counts.Items++
		}
		if inScope || live {
			counts.ItemsTotal++
		}
	}
	persons := map[string]struct{}{}
	for _, stored := range store.groups[appID] {
		if stamp != "" && stored.snapshotID != stamp {
			continue
		}
		counts.Groups++
		for _, member := range stored.group.Members {
			persons[member] = struct{}{}
		}
	}
	for personHash, stored := range store.preferences[appID] {
		if stamp == "" || stored.snapshotID == stamp {
			persons[personHash] = struct{}{}
		}
	}
	counts.Persons = len(persons)
	return counts
}

// stampLocked stamps every row the chunk upserted; an empty stamp is a no-op.
// It replaces nothing but the stamp, so updated_at and stage_epoch stay put.
func (store *MemStore) stampLocked(appID string, prepared Batch, stamp string) {
	if stamp == "" {
		return
	}
	for _, group := range prepared.UpsertGroups {
		store.groups[appID][group.Key].snapshotID = stamp
	}
	for _, item := range prepared.UpsertItems {
		store.items[appID][item.Key].snapshotID = stamp
	}
	for _, preference := range prepared.UpsertPreferences {
		store.preferences[appID][preference.PersonHash].snapshotID = stamp
	}
}

// OpenSnapshot implements Store.
func (store *MemStore) OpenSnapshot(_ context.Context, appID, snapshotID string, now time.Time) (Snapshot, error) {
	if err := validateAppID(appID); err != nil {
		return Snapshot{}, err
	}
	if err := ValidateSnapshotID("snapshot_id", snapshotID); err != nil {
		return Snapshot{}, err
	}
	now = normalizeTime(now)
	store.mutex.Lock()
	defer store.mutex.Unlock()
	if _, found := store.catalogs[appID]; !found {
		return Snapshot{}, ErrNoCatalog
	}
	// Refusals are decided before anything is purged, matching Postgres, where a
	// refused open rolls its purge back.
	open := 0
	for id, snapshot := range store.snapshots[appID] {
		live := snapshot.ExpiresAt.After(now)
		if live && snapshot.CommittedAt == nil {
			open++
		}
		if live && id == snapshotID {
			return Snapshot{}, errDuplicateSnapshot
		}
	}
	if open >= MaxOpenSnapshots {
		return Snapshot{}, ErrTooManySnapshots
	}
	for id, snapshot := range store.snapshots[appID] {
		if !snapshot.ExpiresAt.After(now) {
			delete(store.snapshots[appID], id)
		}
	}
	snapshot := Snapshot{ID: snapshotID, CreatedAt: now, ExpiresAt: now.Add(SnapshotTTL)}
	if store.snapshots[appID] == nil {
		store.snapshots[appID] = map[string]Snapshot{}
	}
	store.snapshots[appID][snapshotID] = snapshot
	return snapshot, nil
}

// CommitSnapshot implements Store.
func (store *MemStore) CommitSnapshot(_ context.Context, appID, snapshotID string, now time.Time) (SnapshotCommit, error) {
	if err := validateAppID(appID); err != nil {
		return SnapshotCommit{}, err
	}
	if err := ValidateSnapshotID("snapshot_id", snapshotID); err != nil {
		return SnapshotCommit{}, err
	}
	now = normalizeTime(now)
	store.mutex.Lock()
	defer store.mutex.Unlock()
	if _, found := store.catalogs[appID]; !found {
		return SnapshotCommit{}, ErrNoCatalog
	}
	snapshot, found := store.snapshots[appID][snapshotID]
	if !found {
		return SnapshotCommit{}, ErrSnapshotNotFound
	}
	if err := snapshotState(snapshot, now); err != nil {
		return SnapshotCommit{}, err
	}
	for _, item := range store.items[appID] {
		group, hasGroup := store.groups[appID][item.GroupKey]
		if item.snapshotID == snapshotID && hasGroup && group.snapshotID != snapshotID {
			return SnapshotCommit{}, ErrSnapshotInconsistent
		}
	}
	commit := SnapshotCommit{SnapshotID: snapshotID}
	for itemKey, item := range store.items[appID] {
		if item.snapshotID != snapshotID {
			delete(store.items[appID], itemKey)
			commit.DeletedItems++
		}
	}
	for groupKey, group := range store.groups[appID] {
		if group.snapshotID != snapshotID {
			delete(store.groups[appID], groupKey)
			commit.DeletedGroups++
		}
	}
	for personHash, preference := range store.preferences[appID] {
		if preference.snapshotID != snapshotID {
			delete(store.preferences[appID], personHash)
			commit.DeletedPreferences++
		}
	}
	committedAt := now
	snapshot.CommittedAt = &committedAt
	store.snapshots[appID][snapshotID] = snapshot
	return commit, nil
}

// applyWritesLocked writes a validated batch in the Contract order.
func (store *MemStore) applyWritesLocked(appID string, prepared Batch, now time.Time) BatchResult {
	var result BatchResult
	for _, group := range prepared.UpsertGroups {
		store.putGroupLocked(appID, group, now)
	}
	result.Groups.Upserted = len(prepared.UpsertGroups)
	for _, item := range prepared.UpsertItems {
		store.putItemLocked(appID, item, now)
	}
	result.Items.Upserted = len(prepared.UpsertItems)
	for _, preference := range prepared.UpsertPreferences {
		store.putPreferenceLocked(appID, preference, now)
	}
	result.Preferences.Upserted = len(prepared.UpsertPreferences)

	for _, itemKey := range prepared.DeleteItems {
		if _, exists := store.items[appID][itemKey]; exists {
			delete(store.items[appID], itemKey)
			result.Items.Deleted++
		}
	}
	for _, groupKey := range prepared.DeleteGroups {
		if _, exists := store.groups[appID][groupKey]; !exists {
			continue
		}
		delete(store.groups[appID], groupKey)
		result.Groups.Deleted++
		for itemKey, item := range store.items[appID] {
			if item.GroupKey == groupKey {
				delete(store.items[appID], itemKey)
			}
		}
	}
	for _, personHash := range prepared.DeletePreferences {
		if _, exists := store.preferences[appID][personHash]; exists {
			delete(store.preferences[appID], personHash)
			result.Preferences.Deleted++
		}
	}
	return result
}

// putPreferenceLocked writes one already-validated preference; the caller holds
// the mutex. updated_at moves only on a real difference.
func (store *MemStore) putPreferenceLocked(appID string, preference Preference, now time.Time) {
	if store.preferences[appID] == nil {
		store.preferences[appID] = map[string]*storedPreference{}
	}
	incoming := canonicalPreference(preference)
	existing, found := store.preferences[appID][preference.PersonHash]
	switch {
	case !found:
		store.preferences[appID][preference.PersonHash] = &storedPreference{preference: incoming, updatedAt: now}
	case !preferencesEqual(existing.preference, incoming):
		existing.preference = incoming
		existing.updatedAt = now
	}
}

// GetPreference implements Store.
func (store *MemStore) GetPreference(_ context.Context, appID, personHash string) (Preference, error) {
	store.mutex.Lock()
	defer store.mutex.Unlock()
	stored, found := store.preferences[appID][personHash]
	if !found || !personhash.IsHash(personHash) {
		return Preference{}, ErrPreferenceNotFound
	}
	return canonicalPreference(stored.preference), nil
}
