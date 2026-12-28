// Package remindertest is the cross-package test seam for the reminders loop:
// the engine unit tests, the real-Postgres engine tests and the flag-off proof
// tick share it. It is test support only; no production code imports it.
package remindertest

import (
	"context"
	"errors"
	"slices"
	"sync"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/pgutil"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
)

// Store wraps a reminders.Store and overrides only GetAppSettings (answered from
// a settable per-app map) and ListCatalogApps (optionally narrowed to an
// allow-list). Every other method, including ones added later, is the embedded
// store's own.
type Store struct {
	reminders.Store

	mutex    sync.Mutex
	settings map[string]reminders.AppSettings
	allowed  []string
}

var _ reminders.Store = (*Store)(nil)

// NewStore wraps inner.
func NewStore(inner reminders.Store) *Store {
	return &Store{Store: inner, settings: map[string]reminders.AppSettings{}}
}

// SetAppSettings sets what GetAppSettings returns for appID.
func (store *Store) SetAppSettings(appID string, settings reminders.AppSettings) {
	store.mutex.Lock()
	defer store.mutex.Unlock()
	store.settings[appID] = copySettings(settings)
}

// SetAppAllowList limits ListCatalogApps to the given app ids. A nil list (the
// default) delegates unchanged; an empty non-nil list allows no app.
func (store *Store) SetAppAllowList(appIDs []string) {
	store.mutex.Lock()
	defer store.mutex.Unlock()
	if appIDs == nil {
		store.allowed = nil
		return
	}
	store.allowed = slices.Clone(appIDs)
}

// GetAppSettings implements reminders.Store from the settable map; an app that
// was never set is not paused and has no override.
func (store *Store) GetAppSettings(_ context.Context, appID string) (reminders.AppSettings, error) {
	store.mutex.Lock()
	defer store.mutex.Unlock()
	return copySettings(store.settings[appID]), nil
}

// UpdateAppSettings implements reminders.Store on the same map GetAppSettings
// reads, so a write through the wrapper is visible on the next read.
func (store *Store) UpdateAppSettings(_ context.Context, appID string, patch reminders.AppSettingsPatch, _ time.Time) (reminders.AppSettings, error) {
	if patch.Paused == nil && !patch.SetCapOverride {
		return reminders.AppSettings{}, errors.New("remindertest: empty settings patch")
	}
	store.mutex.Lock()
	defer store.mutex.Unlock()
	merged := copySettings(store.settings[appID])
	if patch.Paused != nil {
		merged.Paused = *patch.Paused
	}
	if patch.SetCapOverride {
		merged.SendCapOverride = nil
		if patch.CapOverride != nil {
			override := *patch.CapOverride
			merged.SendCapOverride = &override
		}
	}
	store.settings[appID] = copySettings(merged)
	return merged, nil
}

// ListCatalogApps implements reminders.Store: the embedded store's list, kept
// to the allow-list when one is set.
func (store *Store) ListCatalogApps(ctx context.Context) ([]string, error) {
	apps, err := store.Store.ListCatalogApps(ctx)
	if err != nil {
		return nil, err
	}
	store.mutex.Lock()
	defer store.mutex.Unlock()
	if store.allowed == nil {
		return apps, nil
	}
	kept := []string{}
	for _, appID := range apps {
		if slices.Contains(store.allowed, appID) {
			kept = append(kept, appID)
		}
	}
	return kept, nil
}

func copySettings(settings reminders.AppSettings) reminders.AppSettings {
	if settings.SendCapOverride != nil {
		override := *settings.SendCapOverride
		settings.SendCapOverride = &override
	}
	return settings
}

// SeedAppSettings writes appID's row in reminder_app_settings (insert or
// replace). For Postgres-backed tests only; the settings write path itself
// belongs to a later phase.
func SeedAppSettings(ctx context.Context, querier pgutil.Querier, appID string, settings reminders.AppSettings) error {
	_, err := querier.Exec(ctx,
		`INSERT INTO reminder_app_settings (app_id, paused, send_cap_override) VALUES ($1, $2, $3)
ON CONFLICT (app_id) DO UPDATE SET paused = EXCLUDED.paused, send_cap_override = EXCLUDED.send_cap_override`,
		appID, settings.Paused, settings.SendCapOverride)
	return err
}
