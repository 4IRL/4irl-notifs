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

// listItemsPageSQL reads one page of live items with the owning group's zone.
// Key order is byte order (COLLATE "C"), matching MemStore's Go string order.
const listItemsPageSQL = `SELECT i.item_key, i.group_key, i.type_id, i.label, COALESCE(i.url, ''),
	COALESCE(i.actor_person_hash, ''), i.stage_epoch, i.expires_at, i.created_at, i.updated_at,
	COALESCE(g.time_zone, '')
FROM reminder_items i
LEFT JOIN reminder_groups g ON g.app_id = i.app_id AND g.group_key = i.group_key
WHERE i.app_id = $1 AND i.expires_at > $2 AND i.item_key COLLATE "C" > $3
ORDER BY i.item_key COLLATE "C" LIMIT $4`

// pageScope selects the rows a loader reads: all of them (the zero value) or
// one keyset page of at most limit rows strictly after the key.
type pageScope struct {
	paged bool
	after string
	limit int
}

// childFilter returns the extra WHERE clause and the args that restrict a child
// table read to the page's parent keys. An unpaged scope reads the whole app.
func (scope pageScope) childFilter(column, appID string, keys []string) (string, []any) {
	if !scope.paged {
		return "", []any{appID}
	}
	return " AND " + column + " = ANY($2)", []any{appID, keys}
}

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

// ListGroupsPage implements Store.
func (store *PGStore) ListGroupsPage(ctx context.Context, appID, afterKey string, limit int) ([]Group, error) {
	if limit <= 0 {
		return []Group{}, nil
	}
	var groups []Group
	err := pgutil.WithTx(ctx, store.pool, snapshotReadOptions, func(tx pgx.Tx) error {
		var loadErr error
		groups, loadErr = loadGroups(ctx, tx, appID, pageScope{paged: true, after: afterKey, limit: limit})
		return loadErr
	})
	if err != nil {
		return nil, pgutil.WrapDBError("list reminder groups page", err)
	}
	return groups, nil
}

// ListItemsPage implements Store.
func (store *PGStore) ListItemsPage(ctx context.Context, appID, afterKey string, limit int, now time.Time) ([]ListedItem, error) {
	if limit <= 0 {
		return []ListedItem{}, nil
	}
	now = normalizeTime(now)
	listed := []ListedItem{}
	err := pgutil.WithTx(ctx, store.pool, snapshotReadOptions, func(tx pgx.Tx) error {
		err := forEachRow(ctx, tx, listItemsPageSQL, []any{appID, now, afterKey, limit}, func(rows pgx.Rows) error {
			var item ListedItem
			item.Stages = []Stage{}
			item.Audience = []string{}
			if err := scanItemRow(rows, &item.StoredItem, &item.Zone); err != nil {
				return err
			}
			listed = append(listed, item)
			return nil
		})
		if err != nil || len(listed) == 0 {
			return err
		}
		byKey := make(map[string]*StoredItem, len(listed))
		keys := make([]string, len(listed))
		for index := range listed {
			byKey[listed[index].Key] = &listed[index].StoredItem
			keys[index] = listed[index].Key
		}
		return loadItemChildren(ctx, tx, itemChildren{
			appID: appID, now: now, byKey: byKey, scope: pageScope{paged: true}, keys: keys,
		})
	})
	if err != nil {
		return nil, pgutil.WrapDBError("list reminder items page", err)
	}
	return listed, nil
}

// ListPreferencesPage implements Store.
func (store *PGStore) ListPreferencesPage(ctx context.Context, appID, afterHash string, limit int) ([]Preference, error) {
	if limit <= 0 {
		return []Preference{}, nil
	}
	page := []Preference{}
	err := pgutil.WithTx(ctx, store.pool, snapshotReadOptions, func(tx pgx.Tx) error {
		byHash, order, loadErr := loadPreferences(ctx, tx, appID, pageScope{paged: true, after: afterHash, limit: limit})
		if loadErr != nil {
			return loadErr
		}
		for _, personHash := range order {
			page = append(page, byHash[personHash])
		}
		return nil
	})
	if err != nil {
		return nil, pgutil.WrapDBError("list reminder preferences page", err)
	}
	return page, nil
}

// CountAppState implements Store. One statement, so one snapshot.
func (store *PGStore) CountAppState(ctx context.Context, appID string, now time.Time) (AppStateCounts, error) {
	var counts AppStateCounts
	err := store.pool.QueryRow(ctx,
		`SELECT (SELECT count(*) FROM reminder_groups WHERE app_id = $1),
	(SELECT count(*) FROM reminder_items WHERE app_id = $1 AND expires_at > $2),
	(SELECT count(*) FROM reminder_preferences WHERE app_id = $1)`,
		appID, normalizeTime(now)).Scan(&counts.Groups, &counts.Items, &counts.Preferences)
	if err != nil {
		return AppStateCounts{}, pgutil.WrapDBError("count reminder app state", err)
	}
	return counts, nil
}

func loadAppGroups(ctx context.Context, querier pgutil.Querier, appID string) ([]Group, error) {
	return loadGroups(ctx, querier, appID, pageScope{})
}

// loadGroups reads the app's groups (or one page of them) with members and
// destinations: one query per table, however many groups.
func loadGroups(ctx context.Context, querier pgutil.Querier, appID string, scope pageScope) ([]Group, error) {
	groups := []Group{}
	byKey := map[string]int{}
	headSQL := `SELECT group_key, label, COALESCE(time_zone, ''), COALESCE(url, '') FROM reminder_groups WHERE app_id = $1 ORDER BY group_key`
	headArgs := []any{appID}
	if scope.paged {
		headSQL = `SELECT group_key, label, COALESCE(time_zone, ''), COALESCE(url, '') FROM reminder_groups
WHERE app_id = $1 AND group_key COLLATE "C" > $2 ORDER BY group_key COLLATE "C" LIMIT $3`
		headArgs = []any{appID, scope.after, scope.limit}
	}
	err := forEachRow(ctx, querier, headSQL, headArgs, func(rows pgx.Rows) error {
		group := Group{Members: []string{}, Destinations: []GroupDestination{}}
		if err := rows.Scan(&group.Key, &group.Label, &group.TimeZone, &group.URL); err != nil {
			return err
		}
		byKey[group.Key] = len(groups)
		groups = append(groups, group)
		return nil
	})
	if err != nil {
		return nil, err
	}
	if scope.paged && len(groups) == 0 {
		return groups, nil
	}
	keys := make([]string, len(groups))
	for index := range groups {
		keys[index] = groups[index].Key
	}
	filter, args := scope.childFilter("group_key", appID, keys)
	err = forEachRow(ctx, querier,
		`SELECT group_key, person_hash FROM reminder_group_members WHERE app_id = $1`+filter,
		args, func(rows pgx.Rows) error {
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
		`SELECT group_key, destination_id, slot_minute, enabled_types FROM reminder_group_destinations WHERE app_id = $1`+filter,
		args, func(rows pgx.Rows) error {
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

// scanItemRow scans the shared item columns, then any extra destinations, and
// normalizes the row's instants.
func scanItemRow(rows pgx.Rows, stored *StoredItem, extra ...any) error {
	dest := []any{&stored.Key, &stored.GroupKey, &stored.TypeID, &stored.Label, &stored.URL,
		&stored.ActorPersonHash, &stored.StageEpoch, &stored.ExpiresAt, &stored.CreatedAt, &stored.UpdatedAt}
	if err := rows.Scan(append(dest, extra...)...); err != nil {
		return err
	}
	stored.ExpiresAt = normalizeTime(stored.ExpiresAt)
	stored.CreatedAt = normalizeTime(stored.CreatedAt)
	stored.UpdatedAt = normalizeTime(stored.UpdatedAt)
	return nil
}

func loadAppItems(ctx context.Context, querier pgutil.Querier, appID string, now time.Time) ([]StoredItem, error) {
	items := []StoredItem{}
	err := forEachRow(ctx, querier, loadAppItemsSQL, []any{appID, now}, func(rows pgx.Rows) error {
		var stored StoredItem
		stored.Stages = []Stage{}
		stored.Audience = []string{}
		if err := scanItemRow(rows, &stored); err != nil {
			return err
		}
		items = append(items, stored)
		return nil
	})
	if err != nil {
		return nil, err
	}
	byKey := make(map[string]*StoredItem, len(items))
	for index := range items {
		byKey[items[index].Key] = &items[index]
	}
	err = loadItemChildren(ctx, querier, itemChildren{appID: appID, now: now, byKey: byKey})
	if err != nil {
		return nil, err
	}
	return items, nil
}

// itemChildren names the items whose stages and audience loadItemChildren reads.
// A zero scope reads every live item of the app; a paged scope reads only keys.
type itemChildren struct {
	appID string
	now   time.Time
	byKey map[string]*StoredItem
	scope pageScope
	keys  []string
}

// loadItemChildren fills the stages and sorted audience of the live items in
// byKey: one query per child table.
func loadItemChildren(ctx context.Context, querier pgutil.Querier, children itemChildren) error {
	filter := ""
	args := []any{children.appID, children.now}
	if children.scope.paged {
		filter = " AND s.item_key = ANY($3)"
		args = append(args, children.keys)
	}
	err := forEachRow(ctx, querier,
		`SELECT s.item_key, s.stage, s.stage_at
FROM reminder_item_stages s
JOIN reminder_items i ON i.app_id = s.app_id AND i.item_key = s.item_key
WHERE s.app_id = $1 AND i.expires_at > $2`+filter+` ORDER BY s.item_key, s.position`,
		args, func(rows pgx.Rows) error {
			var itemKey string
			var stage Stage
			if err := rows.Scan(&itemKey, &stage.Name, &stage.At); err != nil {
				return err
			}
			stage.At = normalizeTime(stage.At)
			if item, found := children.byKey[itemKey]; found {
				item.Stages = append(item.Stages, stage)
			}
			return nil
		})
	if err != nil {
		return err
	}
	if children.scope.paged {
		filter = " AND a.item_key = ANY($3)"
	}
	// args is shared: the same positional args serve both tables.
	err = forEachRow(ctx, querier,
		`SELECT a.item_key, a.person_hash
FROM reminder_item_audience a
JOIN reminder_items i ON i.app_id = a.app_id AND i.item_key = a.item_key
WHERE a.app_id = $1 AND i.expires_at > $2`+filter,
		args, func(rows pgx.Rows) error {
			var itemKey, personHash string
			if err := rows.Scan(&itemKey, &personHash); err != nil {
				return err
			}
			if item, found := children.byKey[itemKey]; found {
				item.Audience = append(item.Audience, personHash)
			}
			return nil
		})
	if err != nil {
		return err
	}
	for _, item := range children.byKey {
		slices.Sort(item.Audience)
	}
	return nil
}

func loadAppPreferences(ctx context.Context, querier pgutil.Querier, appID string) (map[string]Preference, error) {
	preferences, _, err := loadPreferences(ctx, querier, appID, pageScope{})
	return preferences, err
}

// loadPreferences reads the app's preferences (or one page of them) with groups,
// types and item overrides, one query per table. The second result is the head
// order (person hash, byte order when paged).
func loadPreferences(ctx context.Context, querier pgutil.Querier, appID string, scope pageScope) (map[string]Preference, []string, error) {
	preferences := map[string]Preference{}
	order := []string{}
	headSQL := `SELECT person_hash, enabled, COALESCE(time_zone, ''), slot_minute, weekday
FROM reminder_preferences WHERE app_id = $1`
	headArgs := []any{appID}
	if scope.paged {
		headSQL += ` AND person_hash COLLATE "C" > $2 ORDER BY person_hash COLLATE "C" LIMIT $3`
		headArgs = []any{appID, scope.after, scope.limit}
	}
	err := forEachRow(ctx, querier, headSQL, headArgs, func(rows pgx.Rows) error {
		var preference Preference
		if err := rows.Scan(&preference.PersonHash, &preference.Enabled, &preference.TimeZone,
			&preference.SlotMinute, &preference.Weekday); err != nil {
			return err
		}
		preferences[preference.PersonHash] = preference
		order = append(order, preference.PersonHash)
		return nil
	})
	if err != nil {
		return nil, nil, err
	}
	if scope.paged && len(order) == 0 {
		return preferences, order, nil
	}
	filter, args := scope.childFilter("person_hash", appID, order)
	err = forEachRow(ctx, querier,
		`SELECT person_hash, group_key, opted_in FROM reminder_preference_groups WHERE app_id = $1`+filter,
		args, func(rows pgx.Rows) error {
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
		return nil, nil, err
	}
	err = forEachRow(ctx, querier,
		`SELECT person_hash, type_id, enabled, COALESCE(routing, ''), personal_destination_ids, COALESCE(cadence, ''),
	cadence_days FROM reminder_preference_types WHERE app_id = $1`+filter,
		args, func(rows pgx.Rows) error {
			var personHash string
			var prefType PreferenceType
			if err := rows.Scan(&personHash, &prefType.TypeID, &prefType.Enabled, &prefType.Routing,
				&prefType.PersonalDestinationIDs, &prefType.Cadence, &prefType.CadenceDays); err != nil {
				return err
			}
			if preference, found := preferences[personHash]; found {
				preference.Types = append(preference.Types, prefType)
				preferences[personHash] = preference
			}
			return nil
		})
	if err != nil {
		return nil, nil, err
	}
	err = forEachRow(ctx, querier,
		`SELECT person_hash, item_key, muted, enabled, COALESCE(cadence, ''), cadence_days
FROM reminder_preference_items WHERE app_id = $1`+filter,
		args, func(rows pgx.Rows) error {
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
		return nil, nil, err
	}
	for personHash, preference := range preferences {
		preferences[personHash] = canonicalPreference(preference)
	}
	return preferences, order, nil
}
