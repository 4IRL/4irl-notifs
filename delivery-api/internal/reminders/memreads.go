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
