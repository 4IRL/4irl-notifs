package reminders

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/personhash"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/pgutil"
)

// lockCatalog loads the app's catalog row FOR UPDATE inside tx, serialising
// batches, snapshot opens and commits and catalog puts for the app. A missing
// catalog maps to ErrNoCatalog.
func lockCatalog(ctx context.Context, tx pgx.Tx, appID string) (StoredCatalog, error) {
	stored, err := loadCatalog(ctx, tx, appID, true)
	if errors.Is(err, ErrCatalogNotFound) {
		return StoredCatalog{}, ErrNoCatalog
	}
	if err != nil {
		return StoredCatalog{}, pgutil.WrapDBError("lock reminder catalog", err)
	}
	return stored, nil
}

// ApplyBatch implements Store. One transaction; the catalog row lock serialises
// batches, commits and catalog puts for the app.
func (store *PGStore) ApplyBatch(ctx context.Context, appID string, batch Batch, now time.Time) (BatchResult, error) {
	if err := validateAppID(appID); err != nil {
		return BatchResult{}, err
	}
	now = normalizeTime(now)
	var result BatchResult
	err := pgutil.WithTx(ctx, store.pool, pgx.TxOptions{}, func(tx pgx.Tx) error {
		stored, err := lockCatalog(ctx, tx, appID)
		if err != nil {
			return err
		}
		stamp := batch.SnapshotID
		if stamp != "" {
			if err = ValidateSnapshotID("snapshot_id", stamp); err != nil {
				return err
			}
			snapshot, snapErr := loadSnapshot(ctx, tx, appID, stamp)
			if snapErr != nil {
				return snapErr
			}
			if err = snapshotState(snapshot, now); err != nil {
				return err
			}
		}
		prepared, err := prepareBatch(appID, batch, stored.Catalog)
		if err != nil {
			return err
		}
		if stamp != "" {
			if err = checkStampedChunkGroups(ctx, tx, appID, stamp, prepared); err != nil {
				return err
			}
		}
		// Before-counts are read after the catalog lock, so a concurrent batch
		// cannot slip between the count and the writes.
		before, err := countState(ctx, tx, appID, now, stamp)
		if err != nil {
			return pgutil.WrapDBError("count reminder state", err)
		}
		result, err = applyBatchWrites(ctx, tx, appID, prepared, now)
		if err != nil {
			return err
		}
		if err = stampUpsertedRows(ctx, tx, appID, stamp, prepared); err != nil {
			return pgutil.WrapDBError("stamp reminder rows", err)
		}
		after, err := countState(ctx, tx, appID, now, stamp)
		if err != nil {
			return pgutil.WrapDBError("count reminder state", err)
		}
		return checkCaps(before, after, stored.Catalog.Caps)
	})
	if err != nil {
		return BatchResult{}, err
	}
	return result, nil
}

// checkStampedChunkGroups reads which of the chunk's item groups are already
// stamped with the snapshot and applies the "group in snapshot" rule.
func checkStampedChunkGroups(ctx context.Context, tx pgx.Tx, appID, stamp string, prepared Batch) error {
	groupKeys := make([]string, 0, len(prepared.UpsertItems))
	for _, item := range prepared.UpsertItems {
		groupKeys = append(groupKeys, item.GroupKey)
	}
	stamped, err := queryStrings(ctx, tx,
		`SELECT group_key FROM reminder_groups WHERE app_id = $1 AND snapshot_id = $2 AND group_key = ANY($3::text[])`,
		appID, stamp, groupKeys)
	if err != nil {
		return pgutil.WrapDBError("read stamped reminder groups", err)
	}
	stampedSet := make(map[string]struct{}, len(stamped))
	for _, groupKey := range stamped {
		stampedSet[groupKey] = struct{}{}
	}
	return checkChunkGroups(prepared, stampedSet)
}

// stampUpsertedRows sets snapshot_id on every row the chunk upserted. It
// touches nothing else, so updated_at and stage_epoch stay put (a snapshot stamp is not a content change). An
// empty stamp is a no-op.
func stampUpsertedRows(ctx context.Context, tx pgx.Tx, appID, stamp string, prepared Batch) error {
	if stamp == "" {
		return nil
	}
	groupKeys := make([]string, len(prepared.UpsertGroups))
	for index, group := range prepared.UpsertGroups {
		groupKeys[index] = group.Key
	}
	itemKeys := make([]string, len(prepared.UpsertItems))
	for index, item := range prepared.UpsertItems {
		itemKeys[index] = item.Key
	}
	personHashes := make([]string, len(prepared.UpsertPreferences))
	for index, preference := range prepared.UpsertPreferences {
		personHashes[index] = preference.PersonHash
	}
	statements := []struct {
		query string
		keys  []string
	}{
		{`UPDATE reminder_groups SET snapshot_id = $2 WHERE app_id = $1 AND group_key = ANY($3::text[])`, groupKeys},
		{`UPDATE reminder_items SET snapshot_id = $2 WHERE app_id = $1 AND item_key = ANY($3::text[])`, itemKeys},
		{`UPDATE reminder_preferences SET snapshot_id = $2 WHERE app_id = $1 AND person_hash = ANY($3::text[])`, personHashes},
	}
	for _, statement := range statements {
		if len(statement.keys) == 0 {
			continue
		}
		if _, err := tx.Exec(ctx, statement.query, appID, stamp, statement.keys); err != nil {
			return err
		}
	}
	return nil
}

// loadSnapshot reads one snapshot row; a missing one is ErrSnapshotNotFound.
func loadSnapshot(ctx context.Context, querier pgutil.Querier, appID, snapshotID string) (Snapshot, error) {
	snapshot := Snapshot{ID: snapshotID}
	err := querier.QueryRow(ctx,
		`SELECT created_at, expires_at, committed_at FROM reminder_snapshots WHERE app_id = $1 AND snapshot_id = $2`,
		appID, snapshotID).Scan(&snapshot.CreatedAt, &snapshot.ExpiresAt, &snapshot.CommittedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return Snapshot{}, ErrSnapshotNotFound
	}
	if err != nil {
		return Snapshot{}, pgutil.WrapDBError("load reminder snapshot", err)
	}
	snapshot.CreatedAt = normalizeTime(snapshot.CreatedAt)
	snapshot.ExpiresAt = normalizeTime(snapshot.ExpiresAt)
	if snapshot.CommittedAt != nil {
		committedAt := normalizeTime(*snapshot.CommittedAt)
		snapshot.CommittedAt = &committedAt
	}
	return snapshot, nil
}

// OpenSnapshot implements Store. Every time comparison and stamp uses now.
func (store *PGStore) OpenSnapshot(ctx context.Context, appID, snapshotID string, now time.Time) (Snapshot, error) {
	if err := validateAppID(appID); err != nil {
		return Snapshot{}, err
	}
	if err := ValidateSnapshotID("snapshot_id", snapshotID); err != nil {
		return Snapshot{}, err
	}
	now = normalizeTime(now)
	var snapshot Snapshot
	err := pgutil.WithTx(ctx, store.pool, pgx.TxOptions{}, func(tx pgx.Tx) error {
		if _, err := lockCatalog(ctx, tx, appID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx,
			`DELETE FROM reminder_snapshots WHERE app_id = $1 AND expires_at <= $2`, appID, now); err != nil {
			return pgutil.WrapDBError("purge reminder snapshots", err)
		}
		var open int
		if err := tx.QueryRow(ctx,
			`SELECT count(*) FROM reminder_snapshots WHERE app_id = $1 AND committed_at IS NULL AND expires_at > $2`,
			appID, now).Scan(&open); err != nil {
			return pgutil.WrapDBError("count open reminder snapshots", err)
		}
		if open >= MaxOpenSnapshots {
			return ErrTooManySnapshots
		}
		snapshot = Snapshot{ID: snapshotID, CreatedAt: now, ExpiresAt: now.Add(SnapshotTTL)}
		tag, err := tx.Exec(ctx,
			`INSERT INTO reminder_snapshots (app_id, snapshot_id, created_at, expires_at) VALUES ($1, $2, $3, $4)
ON CONFLICT (app_id, snapshot_id) DO NOTHING`, appID, snapshotID, snapshot.CreatedAt, snapshot.ExpiresAt)
		if err != nil {
			return pgutil.WrapDBError("open reminder snapshot", err)
		}
		if tag.RowsAffected() != 1 {
			return errDuplicateSnapshot
		}
		return nil
	})
	if err != nil {
		return Snapshot{}, err
	}
	return snapshot, nil
}

// CommitSnapshot implements Store. The catalog row lock serialises it with
// chunks, so a chunk is wholly before or wholly after the commit.
func (store *PGStore) CommitSnapshot(ctx context.Context, appID, snapshotID string, now time.Time) (SnapshotCommit, error) {
	if err := validateAppID(appID); err != nil {
		return SnapshotCommit{}, err
	}
	if err := ValidateSnapshotID("snapshot_id", snapshotID); err != nil {
		return SnapshotCommit{}, err
	}
	now = normalizeTime(now)
	commit := SnapshotCommit{SnapshotID: snapshotID}
	err := pgutil.WithTx(ctx, store.pool, pgx.TxOptions{}, func(tx pgx.Tx) error {
		if _, err := lockCatalog(ctx, tx, appID); err != nil {
			return err
		}
		snapshot, err := loadSnapshot(ctx, tx, appID, snapshotID)
		if err != nil {
			return err
		}
		if err = snapshotState(snapshot, now); err != nil {
			return err
		}
		var inconsistent bool
		if err = tx.QueryRow(ctx,
			`SELECT EXISTS (SELECT 1 FROM reminder_items item
JOIN reminder_groups grp ON grp.app_id = item.app_id AND grp.group_key = item.group_key
WHERE item.app_id = $1 AND item.snapshot_id = $2 AND grp.snapshot_id IS DISTINCT FROM $2)`,
			appID, snapshotID).Scan(&inconsistent); err != nil {
			return pgutil.WrapDBError("check reminder snapshot consistency", err)
		}
		if inconsistent {
			return ErrSnapshotInconsistent
		}
		for _, deletion := range []struct {
			query   string
			deleted *int
		}{
			{`DELETE FROM reminder_items WHERE app_id = $1 AND snapshot_id IS DISTINCT FROM $2`, &commit.DeletedItems},
			{`DELETE FROM reminder_groups WHERE app_id = $1 AND snapshot_id IS DISTINCT FROM $2`, &commit.DeletedGroups},
			{`DELETE FROM reminder_preferences WHERE app_id = $1 AND snapshot_id IS DISTINCT FROM $2`, &commit.DeletedPreferences},
		} {
			tag, execErr := tx.Exec(ctx, deletion.query, appID, snapshotID)
			if execErr != nil {
				return pgutil.WrapDBError("delete unsnapshotted reminder rows", execErr)
			}
			*deletion.deleted = int(tag.RowsAffected())
		}
		if _, err = tx.Exec(ctx,
			`UPDATE reminder_snapshots SET committed_at = $3 WHERE app_id = $1 AND snapshot_id = $2`,
			appID, snapshotID, now); err != nil {
			return pgutil.WrapDBError("commit reminder snapshot", err)
		}
		return nil
	})
	if err != nil {
		return SnapshotCommit{}, err
	}
	return commit, nil
}

// countState counts one app's rows for the cap checks, comparing expiry with
// the now argument (never NOW()). A non-empty stamp restricts to rows stamped
// with that snapshot, except the ceiling total, which counts stamped rows plus
// other rows still live at now (so a snapshot cannot hide live rows from the
// ceiling); the empty stamp counts the whole app. Only snapshot chunks pass a
// stamp.
func countState(ctx context.Context, querier pgutil.Querier, appID string, now time.Time, stamp string) (stateCounts, error) {
	var counts stateCounts
	err := querier.QueryRow(ctx,
		`SELECT count(*) FILTER (WHERE expires_at > $2 AND ($3::text = '' OR snapshot_id = $3)),
	count(*) FILTER (WHERE $3::text = '' OR snapshot_id = $3 OR expires_at > $2)
FROM reminder_items WHERE app_id = $1`, appID, now, stamp).Scan(&counts.Items, &counts.ItemsTotal)
	if err != nil {
		return stateCounts{}, err
	}
	err = querier.QueryRow(ctx,
		`SELECT count(*) FROM reminder_groups WHERE app_id = $1 AND ($2::text = '' OR snapshot_id = $2)`,
		appID, stamp).Scan(&counts.Groups)
	if err != nil {
		return stateCounts{}, err
	}
	err = querier.QueryRow(ctx,
		`SELECT count(*) FROM (
	SELECT member.person_hash FROM reminder_group_members member
	JOIN reminder_groups grp ON grp.app_id = member.app_id AND grp.group_key = member.group_key
	WHERE member.app_id = $1 AND ($2::text = '' OR grp.snapshot_id = $2)
	UNION
	SELECT person_hash FROM reminder_preferences WHERE app_id = $1 AND ($2::text = '' OR snapshot_id = $2)
) persons`, appID, stamp).Scan(&counts.Persons)
	if err != nil {
		return stateCounts{}, err
	}
	return counts, nil
}

// applyBatchWrites writes a validated batch in the Contract order: group
// upserts, item upserts, preference upserts, item deletes, group deletes,
// preference deletes. Upserts are sorted by key so concurrent writers lock rows
// in one order.
func applyBatchWrites(ctx context.Context, tx pgx.Tx, appID string, batch Batch, now time.Time) (BatchResult, error) {
	var result BatchResult
	for _, group := range sortedGroups(batch.UpsertGroups) {
		if err := upsertGroup(ctx, tx, appID, canonicalGroup(group), now); err != nil {
			return BatchResult{}, mapWriteError("upsert reminder group", err)
		}
	}
	result.Groups.Upserted = len(batch.UpsertGroups)
	for _, item := range sortedItems(batch.UpsertItems) {
		if err := upsertItem(ctx, tx, appID, canonicalItem(item), now); err != nil {
			return BatchResult{}, mapWriteError("upsert reminder item", err)
		}
	}
	result.Items.Upserted = len(batch.UpsertItems)
	for _, preference := range sortedPreferences(batch.UpsertPreferences) {
		if err := upsertPreference(ctx, tx, appID, canonicalPreference(preference), now); err != nil {
			return BatchResult{}, mapWriteError("upsert reminder preference", err)
		}
	}
	result.Preferences.Upserted = len(batch.UpsertPreferences)

	var err error
	if result.Items.Deleted, err = deleteItemRows(ctx, tx, appID, batch.DeleteItems); err != nil {
		return BatchResult{}, pgutil.WrapDBError("delete reminder items", err)
	}
	if result.Groups.Deleted, err = deleteGroupRows(ctx, tx, appID, batch.DeleteGroups); err != nil {
		return BatchResult{}, pgutil.WrapDBError("delete reminder groups", err)
	}
	if result.Preferences.Deleted, err = deletePreferenceRows(ctx, tx, appID, batch.DeletePreferences); err != nil {
		return BatchResult{}, pgutil.WrapDBError("delete reminder preferences", err)
	}
	return result, nil
}

func upsertPreference(ctx context.Context, tx pgx.Tx, appID string, incoming Preference, now time.Time) error {
	tag, err := tx.Exec(ctx,
		`INSERT INTO reminder_preferences (app_id, person_hash, enabled, time_zone, slot_minute, weekday, updated_at)
VALUES ($1, $2, $3, NULLIF($4, ''), $5, $6, $7) ON CONFLICT (app_id, person_hash) DO NOTHING`,
		appID, incoming.PersonHash, incoming.Enabled, incoming.TimeZone, incoming.SlotMinute, incoming.Weekday, now)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 1 {
		return insertPreferenceChildren(ctx, tx, appID, incoming)
	}
	existing, err := loadPreference(ctx, tx, appID, incoming.PersonHash, true)
	if errors.Is(err, ErrPreferenceNotFound) {
		return errDeletedDuringUpsert("preference")
	}
	if err != nil {
		return err
	}
	if preferencesEqual(existing, incoming) {
		return nil
	}
	if _, err = tx.Exec(ctx,
		`UPDATE reminder_preferences SET enabled = $3, time_zone = NULLIF($4, ''), slot_minute = $5, weekday = $6,
	updated_at = $7 WHERE app_id = $1 AND person_hash = $2`,
		appID, incoming.PersonHash, incoming.Enabled, incoming.TimeZone, incoming.SlotMinute, incoming.Weekday,
		now); err != nil {
		return err
	}
	for _, table := range []string{"reminder_preference_groups", "reminder_preference_types", "reminder_preference_items"} {
		if _, err = tx.Exec(ctx, `DELETE FROM `+table+` WHERE app_id = $1 AND person_hash = $2`,
			appID, incoming.PersonHash); err != nil {
			return err
		}
	}
	return insertPreferenceChildren(ctx, tx, appID, incoming)
}

func insertPreferenceChildren(ctx context.Context, tx pgx.Tx, appID string, preference Preference) error {
	for _, group := range preference.Groups {
		if _, err := tx.Exec(ctx,
			`INSERT INTO reminder_preference_groups (app_id, person_hash, group_key, opted_in) VALUES ($1, $2, $3, $4)`,
			appID, preference.PersonHash, group.GroupKey, group.OptedIn); err != nil {
			return err
		}
	}
	for _, prefType := range preference.Types {
		if _, err := tx.Exec(ctx,
			`INSERT INTO reminder_preference_types (app_id, person_hash, type_id, enabled, routing,
	personal_destination_ids, cadence, cadence_days)
VALUES ($1, $2, $3, $4, NULLIF($5, ''), $6, NULLIF($7, ''), $8)`,
			appID, preference.PersonHash, prefType.TypeID, prefType.Enabled, prefType.Routing,
			prefType.PersonalDestinationIDs, prefType.Cadence, prefType.CadenceDays); err != nil {
			return err
		}
	}
	for _, prefItem := range preference.Items {
		if _, err := tx.Exec(ctx,
			`INSERT INTO reminder_preference_items (app_id, person_hash, item_key, muted, enabled, cadence, cadence_days)
VALUES ($1, $2, $3, $4, $5, NULLIF($6, ''), $7)`,
			appID, preference.PersonHash, prefItem.ItemKey, prefItem.Muted, prefItem.Enabled, prefItem.Cadence,
			prefItem.CadenceDays); err != nil {
			return err
		}
	}
	return nil
}

// loadPreference reads a preference with its children in canonical form. A
// missing preference is ErrPreferenceNotFound.
func loadPreference(ctx context.Context, querier pgutil.Querier, appID, personHash string, lock bool) (Preference, error) {
	query := `SELECT enabled, COALESCE(time_zone, ''), slot_minute, weekday FROM reminder_preferences
WHERE app_id = $1 AND person_hash = $2`
	if lock {
		query += ` FOR UPDATE`
	}
	preference := Preference{PersonHash: personHash}
	if err := querier.QueryRow(ctx, query, appID, personHash).Scan(
		&preference.Enabled, &preference.TimeZone, &preference.SlotMinute, &preference.Weekday); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return Preference{}, ErrPreferenceNotFound
		}
		return Preference{}, err
	}
	groups, err := loadPreferenceGroups(ctx, querier, appID, personHash)
	if err != nil {
		return Preference{}, err
	}
	preference.Groups = groups
	types, err := loadPreferenceTypes(ctx, querier, appID, personHash)
	if err != nil {
		return Preference{}, err
	}
	preference.Types = types
	items, err := loadPreferenceItems(ctx, querier, appID, personHash)
	if err != nil {
		return Preference{}, err
	}
	preference.Items = items
	return canonicalPreference(preference), nil
}

func loadPreferenceGroups(ctx context.Context, querier pgutil.Querier, appID, personHash string) ([]PreferenceGroup, error) {
	rows, err := querier.Query(ctx,
		`SELECT group_key, opted_in FROM reminder_preference_groups WHERE app_id = $1 AND person_hash = $2`,
		appID, personHash)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	groups := []PreferenceGroup{}
	for rows.Next() {
		var group PreferenceGroup
		if err = rows.Scan(&group.GroupKey, &group.OptedIn); err != nil {
			return nil, err
		}
		groups = append(groups, group)
	}
	return groups, rows.Err()
}

func loadPreferenceTypes(ctx context.Context, querier pgutil.Querier, appID, personHash string) ([]PreferenceType, error) {
	rows, err := querier.Query(ctx,
		`SELECT type_id, enabled, COALESCE(routing, ''), personal_destination_ids, COALESCE(cadence, ''), cadence_days
FROM reminder_preference_types WHERE app_id = $1 AND person_hash = $2`, appID, personHash)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	types := []PreferenceType{}
	for rows.Next() {
		var prefType PreferenceType
		if err = rows.Scan(&prefType.TypeID, &prefType.Enabled, &prefType.Routing, &prefType.PersonalDestinationIDs,
			&prefType.Cadence, &prefType.CadenceDays); err != nil {
			return nil, err
		}
		types = append(types, prefType)
	}
	return types, rows.Err()
}

func loadPreferenceItems(ctx context.Context, querier pgutil.Querier, appID, personHash string) ([]PreferenceItem, error) {
	rows, err := querier.Query(ctx,
		`SELECT item_key, muted, enabled, COALESCE(cadence, ''), cadence_days
FROM reminder_preference_items WHERE app_id = $1 AND person_hash = $2`, appID, personHash)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := []PreferenceItem{}
	for rows.Next() {
		var prefItem PreferenceItem
		if err = rows.Scan(&prefItem.ItemKey, &prefItem.Muted, &prefItem.Enabled, &prefItem.Cadence,
			&prefItem.CadenceDays); err != nil {
			return nil, err
		}
		items = append(items, prefItem)
	}
	return items, rows.Err()
}

// deletePreferenceRows deletes the listed preferences (cascading to children) on
// querier and returns how many existed.
func deletePreferenceRows(ctx context.Context, querier pgutil.Querier, appID string, personHashes []string) (int, error) {
	if len(personHashes) == 0 {
		return 0, nil
	}
	tag, err := querier.Exec(ctx,
		`DELETE FROM reminder_preferences WHERE app_id = $1 AND person_hash = ANY($2::text[])`, appID, personHashes)
	if err != nil {
		return 0, err
	}
	return int(tag.RowsAffected()), nil
}

// GetPreference implements Store.
func (store *PGStore) GetPreference(ctx context.Context, appID, personHash string) (Preference, error) {
	if validateAppID(appID) != nil || !personhash.IsHash(personHash) {
		return Preference{}, ErrPreferenceNotFound
	}
	var preference Preference
	err := pgutil.WithTx(ctx, store.pool, snapshotReadOptions, func(tx pgx.Tx) error {
		var loadErr error
		preference, loadErr = loadPreference(ctx, tx, appID, personHash, false)
		return loadErr
	})
	if err != nil && !errors.Is(err, ErrPreferenceNotFound) {
		return Preference{}, pgutil.WrapDBError("get reminder preference", err)
	}
	return preference, err
}
