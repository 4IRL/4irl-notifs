package reminders

import (
	"context"
	"errors"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/pgutil"
)

// loadAppItemsSQL reads an app's live items. It filters on the app_id prefix of
// the primary key, so it never scans another app's rows.
const loadAppItemsSQL = `SELECT item_key, group_key, type_id, label, COALESCE(url, ''), COALESCE(actor_person_hash, ''),
	stage_epoch, expires_at, created_at, updated_at
FROM reminder_items WHERE app_id = $1 AND expires_at > $2 ORDER BY item_key`

// forEachRow runs query on querier and calls scan once per row.
func forEachRow(ctx context.Context, querier pgutil.Querier, query string, args []any, scan func(pgx.Rows) error) error {
	rows, err := querier.Query(ctx, query, args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		if err = scan(rows); err != nil {
			return err
		}
	}
	return rows.Err()
}

// ListCatalogApps implements Store.
func (store *PGStore) ListCatalogApps(ctx context.Context) ([]string, error) {
	apps, err := queryStrings(ctx, store.pool, `SELECT app_id FROM reminder_catalogs ORDER BY app_id`)
	if err != nil {
		return nil, pgutil.WrapDBError("list reminder catalog apps", err)
	}
	return apps, nil
}

// GetAppSettings implements Store.
func (store *PGStore) GetAppSettings(ctx context.Context, appID string) (AppSettings, error) {
	var settings AppSettings
	err := store.pool.QueryRow(ctx,
		`SELECT paused, send_cap_override FROM reminder_app_settings WHERE app_id = $1`, appID).
		Scan(&settings.Paused, &settings.SendCapOverride)
	if errors.Is(err, pgx.ErrNoRows) {
		return AppSettings{}, nil
	}
	if err != nil {
		return AppSettings{}, pgutil.WrapDBError("get reminder app settings", err)
	}
	return settings, nil
}

// LoadAppState implements Store.
func (store *PGStore) LoadAppState(ctx context.Context, appID string, now time.Time) (AppState, error) {
	now = normalizeTime(now)
	var state AppState
	err := pgutil.WithTx(ctx, store.pool, snapshotReadOptions, func(tx pgx.Tx) error {
		groups, loadErr := loadAppGroups(ctx, tx, appID)
		if loadErr != nil {
			return loadErr
		}
		items, loadErr := loadAppItems(ctx, tx, appID, now)
		if loadErr != nil {
			return loadErr
		}
		preferences, loadErr := loadAppPreferences(ctx, tx, appID)
		if loadErr != nil {
			return loadErr
		}
		state = AppState{Groups: groups, Items: items, Preferences: preferences}
		return nil
	})
	if err != nil {
		return AppState{}, pgutil.WrapDBError("load reminder app state", err)
	}
	return state, nil
}

func loadAppGroups(ctx context.Context, querier pgutil.Querier, appID string) ([]Group, error) {
	groups := []Group{}
	byKey := map[string]int{}
	err := forEachRow(ctx, querier,
		`SELECT group_key, label, COALESCE(time_zone, '') FROM reminder_groups WHERE app_id = $1 ORDER BY group_key`,
		[]any{appID}, func(rows pgx.Rows) error {
			group := Group{Members: []string{}, Destinations: []GroupDestination{}}
			if err := rows.Scan(&group.Key, &group.Label, &group.TimeZone); err != nil {
				return err
			}
			byKey[group.Key] = len(groups)
			groups = append(groups, group)
			return nil
		})
	if err != nil {
		return nil, err
	}
	err = forEachRow(ctx, querier,
		`SELECT group_key, person_hash FROM reminder_group_members WHERE app_id = $1`,
		[]any{appID}, func(rows pgx.Rows) error {
			var groupKey, personHash string
			if err := rows.Scan(&groupKey, &personHash); err != nil {
				return err
			}
			if index, found := byKey[groupKey]; found {
				groups[index].Members = append(groups[index].Members, personHash)
			}
			return nil
		})
	if err != nil {
		return nil, err
	}
	err = forEachRow(ctx, querier,
		`SELECT group_key, destination_id, slot_minute, enabled_types FROM reminder_group_destinations WHERE app_id = $1`,
		[]any{appID}, func(rows pgx.Rows) error {
			var groupKey string
			var destination GroupDestination
			if err := rows.Scan(&groupKey, &destination.DestinationID, &destination.SlotMinute,
				&destination.EnabledTypes); err != nil {
				return err
			}
			if index, found := byKey[groupKey]; found {
				groups[index].Destinations = append(groups[index].Destinations, destination)
			}
			return nil
		})
	if err != nil {
		return nil, err
	}
	for index := range groups {
		groups[index] = canonicalGroup(groups[index])
	}
	return groups, nil
}

func loadAppItems(ctx context.Context, querier pgutil.Querier, appID string, now time.Time) ([]StoredItem, error) {
	items := []StoredItem{}
	byKey := map[string]int{}
	err := forEachRow(ctx, querier, loadAppItemsSQL, []any{appID, now}, func(rows pgx.Rows) error {
		var stored StoredItem
		stored.Stages = []Stage{}
		stored.Audience = []string{}
		if err := rows.Scan(&stored.Key, &stored.GroupKey, &stored.TypeID, &stored.Label, &stored.URL,
			&stored.ActorPersonHash, &stored.StageEpoch, &stored.ExpiresAt, &stored.CreatedAt,
			&stored.UpdatedAt); err != nil {
			return err
		}
		stored.ExpiresAt = normalizeTime(stored.ExpiresAt)
		stored.CreatedAt = normalizeTime(stored.CreatedAt)
		stored.UpdatedAt = normalizeTime(stored.UpdatedAt)
		byKey[stored.Key] = len(items)
		items = append(items, stored)
		return nil
	})
	if err != nil {
		return nil, err
	}
	err = forEachRow(ctx, querier,
		`SELECT s.item_key, s.stage, s.stage_at
FROM reminder_item_stages s
JOIN reminder_items i ON i.app_id = s.app_id AND i.item_key = s.item_key
WHERE s.app_id = $1 AND i.expires_at > $2 ORDER BY s.item_key, s.position`,
		[]any{appID, now}, func(rows pgx.Rows) error {
			var itemKey string
			var stage Stage
			if err := rows.Scan(&itemKey, &stage.Name, &stage.At); err != nil {
				return err
			}
			stage.At = normalizeTime(stage.At)
			if index, found := byKey[itemKey]; found {
				items[index].Stages = append(items[index].Stages, stage)
			}
			return nil
		})
	if err != nil {
		return nil, err
	}
	err = forEachRow(ctx, querier,
		`SELECT a.item_key, a.person_hash
FROM reminder_item_audience a
JOIN reminder_items i ON i.app_id = a.app_id AND i.item_key = a.item_key
WHERE a.app_id = $1 AND i.expires_at > $2`,
		[]any{appID, now}, func(rows pgx.Rows) error {
			var itemKey, personHash string
			if err := rows.Scan(&itemKey, &personHash); err != nil {
				return err
			}
			if index, found := byKey[itemKey]; found {
				items[index].Audience = append(items[index].Audience, personHash)
			}
			return nil
		})
	if err != nil {
		return nil, err
	}
	for index := range items {
		slices.Sort(items[index].Audience)
	}
	return items, nil
}

func loadAppPreferences(ctx context.Context, querier pgutil.Querier, appID string) (map[string]Preference, error) {
	preferences := map[string]Preference{}
	err := forEachRow(ctx, querier,
		`SELECT person_hash, enabled, COALESCE(time_zone, ''), slot_minute, weekday
FROM reminder_preferences WHERE app_id = $1`,
		[]any{appID}, func(rows pgx.Rows) error {
			var preference Preference
			if err := rows.Scan(&preference.PersonHash, &preference.Enabled, &preference.TimeZone,
				&preference.SlotMinute, &preference.Weekday); err != nil {
				return err
			}
			preferences[preference.PersonHash] = preference
			return nil
		})
	if err != nil {
		return nil, err
	}
	err = forEachRow(ctx, querier,
		`SELECT person_hash, group_key, opted_in FROM reminder_preference_groups WHERE app_id = $1`,
		[]any{appID}, func(rows pgx.Rows) error {
			var personHash string
			var group PreferenceGroup
			if err := rows.Scan(&personHash, &group.GroupKey, &group.OptedIn); err != nil {
				return err
			}
			if preference, found := preferences[personHash]; found {
				preference.Groups = append(preference.Groups, group)
				preferences[personHash] = preference
			}
			return nil
		})
	if err != nil {
		return nil, err
	}
	err = forEachRow(ctx, querier,
		`SELECT person_hash, type_id, enabled, COALESCE(routing, ''), personal_destination_id, COALESCE(cadence, ''),
	cadence_days FROM reminder_preference_types WHERE app_id = $1`,
		[]any{appID}, func(rows pgx.Rows) error {
			var personHash string
			var prefType PreferenceType
			if err := rows.Scan(&personHash, &prefType.TypeID, &prefType.Enabled, &prefType.Routing,
				&prefType.PersonalDestinationID, &prefType.Cadence, &prefType.CadenceDays); err != nil {
				return err
			}
			if preference, found := preferences[personHash]; found {
				preference.Types = append(preference.Types, prefType)
				preferences[personHash] = preference
			}
			return nil
		})
	if err != nil {
		return nil, err
	}
	err = forEachRow(ctx, querier,
		`SELECT person_hash, item_key, muted, enabled, COALESCE(cadence, ''), cadence_days
FROM reminder_preference_items WHERE app_id = $1`,
		[]any{appID}, func(rows pgx.Rows) error {
			var personHash string
			var prefItem PreferenceItem
			if err := rows.Scan(&personHash, &prefItem.ItemKey, &prefItem.Muted, &prefItem.Enabled,
				&prefItem.Cadence, &prefItem.CadenceDays); err != nil {
				return err
			}
			if preference, found := preferences[personHash]; found {
				preference.Items = append(preference.Items, prefItem)
				preferences[personHash] = preference
			}
			return nil
		})
	if err != nil {
		return nil, err
	}
	for personHash, preference := range preferences {
		preferences[personHash] = canonicalPreference(preference)
	}
	return preferences, nil
}
