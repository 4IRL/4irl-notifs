package reminders

import (
	"context"
	"slices"
	"strings"
	"time"
)

// ListCatalogApps implements Store.
func (store *MemStore) ListCatalogApps(_ context.Context) ([]string, error) {
	store.mutex.Lock()
	defer store.mutex.Unlock()
	apps := make([]string, 0, len(store.catalogs))
	for appID := range store.catalogs {
		apps = append(apps, appID)
	}
	slices.Sort(apps)
	return apps, nil
}

// GetAppSettings implements Store.
func (store *MemStore) GetAppSettings(_ context.Context, appID string) (AppSettings, error) {
	store.mutex.Lock()
	defer store.mutex.Unlock()
	stored := store.settings[appID]
	stored.SendCapOverride = copyPointer(stored.SendCapOverride)
	return stored, nil
}

// sortedKeys returns the keys of byKey in byte order, the Postgres COLLATE "C" order.
func sortedKeys[V any](byKey map[string]V) []string {
	keys := make([]string, 0, len(byKey))
	for key := range byKey {
		keys = append(keys, key)
	}
	slices.Sort(keys)
	return keys
}

// pageAfter returns the keys strictly after afterKey, at most limit of them.
func pageAfter(keys []string, afterKey string, limit int) []string {
	start, _ := slices.BinarySearch(keys, afterKey)
	if start < len(keys) && keys[start] == afterKey {
		start++
	}
	keys = keys[start:]
	if limit < 0 {
		limit = 0
	}
	if len(keys) > limit {
		keys = keys[:limit]
	}
	return keys
}

// ListGroupsPage implements Store.
func (store *MemStore) ListGroupsPage(_ context.Context, appID, afterKey string, limit int) ([]Group, error) {
	store.mutex.Lock()
	defer store.mutex.Unlock()
	page := []Group{}
	for _, key := range pageAfter(sortedKeys(store.groups[appID]), afterKey, limit) {
		page = append(page, canonicalGroup(store.groups[appID][key].group))
	}
	return page, nil
}

// ListItemsPage implements Store.
func (store *MemStore) ListItemsPage(_ context.Context, appID, afterKey string, limit int, now time.Time) ([]ListedItem, error) {
	now = normalizeTime(now)
	store.mutex.Lock()
	defer store.mutex.Unlock()
	live := map[string]*StoredItem{}
	for key, stored := range store.items[appID] {
		if stored.ExpiresAt.After(now) {
			live[key] = stored
		}
	}
	page := []ListedItem{}
	for _, key := range pageAfter(sortedKeys(live), afterKey, limit) {
		listed := ListedItem{StoredItem: copyItem(*live[key])}
		if group, found := store.groups[appID][listed.GroupKey]; found {
			listed.Zone = group.group.TimeZone
		}
		page = append(page, listed)
	}
	return page, nil
}

// ListPreferencesPage implements Store.
func (store *MemStore) ListPreferencesPage(_ context.Context, appID, afterHash string, limit int) ([]Preference, error) {
	store.mutex.Lock()
	defer store.mutex.Unlock()
	page := []Preference{}
	for _, personHash := range pageAfter(sortedKeys(store.preferences[appID]), afterHash, limit) {
		page = append(page, canonicalPreference(store.preferences[appID][personHash].preference))
	}
	return page, nil
}

// CountAppState implements Store.
func (store *MemStore) CountAppState(_ context.Context, appID string, now time.Time) (AppStateCounts, error) {
	now = normalizeTime(now)
	store.mutex.Lock()
	defer store.mutex.Unlock()
	counts := AppStateCounts{Groups: len(store.groups[appID]), Preferences: len(store.preferences[appID])}
	for _, stored := range store.items[appID] {
		if stored.ExpiresAt.After(now) {
			counts.Items++
		}
	}
	return counts, nil
}

// LoadAppState implements Store.
func (store *MemStore) LoadAppState(_ context.Context, appID string, now time.Time) (AppState, error) {
	now = normalizeTime(now)
	store.mutex.Lock()
	defer store.mutex.Unlock()
	state := AppState{
		Groups:      []Group{},
		Items:       []StoredItem{},
		Preferences: map[string]Preference{},
	}
	for _, stored := range store.groups[appID] {
		state.Groups = append(state.Groups, canonicalGroup(stored.group))
	}
	slices.SortFunc(state.Groups, func(left, right Group) int { return strings.Compare(left.Key, right.Key) })
	for _, stored := range store.items[appID] {
		if stored.ExpiresAt.After(now) {
			state.Items = append(state.Items, copyItem(*stored))
		}
	}
	slices.SortFunc(state.Items, func(left, right StoredItem) int { return strings.Compare(left.Key, right.Key) })
	for personHash, stored := range store.preferences[appID] {
		state.Preferences[personHash] = canonicalPreference(stored.preference)
	}
	return state, nil
}
