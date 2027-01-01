package reminders

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/pgutil"
)

// Constraint names PGStore maps from SQLSTATE 23503 (any other 23503 is wrapped).
const (
	itemGroupConstraint        = "reminder_items_group_fk"
	groupDestinationConstraint = "reminder_group_destinations_destination_fk"
	sqlStateForeignKey         = "23503"
)

// fireColumns is the column list every ledger read returns, in scanFire order.
// Nullable columns are coalesced so Go sees "" for "none".
const fireColumns = `id, app_id, target_kind, target_ref, type_id, COALESCE(item_key, ''), COALESCE(group_key, ''),
	period_key, period_tuple, status, COALESCE(outcome, ''), COALESCE(reason, ''), slot_at, COALESCE(zone, ''),
	attempts, utc_keyed, claimed_at, created_at`

// fireKeyWhere filters on the same COALESCE expressions as reminder_fires_key_idx.
const fireKeyWhere = `app_id = $1 AND target_kind = $2 AND target_ref = $3 AND type_id = $4
	AND COALESCE(item_key, '') = $5 AND COALESCE(group_key, '') = $6`

const latestFireSQL = `SELECT ` + fireColumns + ` FROM reminder_fires WHERE ` + fireKeyWhere +
	` ORDER BY created_at DESC, id DESC LIMIT 1`

const latestSentFireSQL = `SELECT ` + fireColumns + ` FROM reminder_fires WHERE ` + fireKeyWhere +
	` AND status = 'sent' ORDER BY created_at DESC, id DESC LIMIT 1`

// snapshotReadOptions gives a multi-statement read one consistent snapshot, so a
// concurrent upsert cannot be seen half-applied.
var snapshotReadOptions = pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly}

// PGStore is the Postgres Store. Every mutating method runs in one transaction.
type PGStore struct {
	pool *pgxpool.Pool
}

var _ Store = (*PGStore)(nil)

// NewPGStore returns a PGStore on pool.
func NewPGStore(pool *pgxpool.Pool) *PGStore {
	return &PGStore{pool: pool}
}

// mapWriteError turns the named foreign-key violations into the store sentinels
// and wraps everything else.
func mapWriteError(operation string, err error) error {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == sqlStateForeignKey {
		switch pgErr.ConstraintName {
		case itemGroupConstraint:
			return ErrUnknownGroup
		case groupDestinationConstraint:
			return ErrUnknownDestination
		}
	}
	return pgutil.WrapDBError(operation, err)
}

// storableKeys drops keys that could never have been stored (invalid UTF-8,
// NUL, control characters, bad length), so a delete or read of one is a plain
// miss, as on the fake, instead of a driver error.
func storableKeys(keys []string) []string {
	kept := make([]string, 0, len(keys))
	for _, key := range keys {
		if ValidateKey("key", key) == nil {
			kept = append(kept, key)
		}
	}
	return kept
}

func sortedGroups(groups []Group) []Group {
	ordered := slices.Clone(groups)
	slices.SortFunc(ordered, func(left, right Group) int { return strings.Compare(left.Key, right.Key) })
	return ordered
}

func sortedItems(items []Item) []Item {
	ordered := slices.Clone(items)
	slices.SortFunc(ordered, func(left, right Item) int { return strings.Compare(left.Key, right.Key) })
	return ordered
}

// errDeletedDuringUpsert reports a row removed between the insert conflict and
// the lock; the caller may simply retry the push.
func errDeletedDuringUpsert(what string) error {
	return fmt.Errorf("reminders: %s deleted during upsert, retry", what)
}

func nonNil(values []string) []string {
	if values == nil {
		return []string{}
	}
	return values
}

// UpsertGroups implements Store.
func (store *PGStore) UpsertGroups(ctx context.Context, appID string, groups []Group, now time.Time) error {
	if err := validateGroups(appID, groups); err != nil {
		return err
	}
	now = normalizeTime(now)
	return pgutil.WithTx(ctx, store.pool, pgx.TxOptions{}, func(tx pgx.Tx) error {
		// Sorted by key so concurrent pushes lock rows in one order (no deadlock).
		for _, group := range sortedGroups(groups) {
			if err := upsertGroup(ctx, tx, appID, canonicalGroup(group), now); err != nil {
				return mapWriteError("upsert reminder group", err)
			}
		}
		return nil
	})
}

func upsertGroup(ctx context.Context, tx pgx.Tx, appID string, incoming Group, now time.Time) error {
	tag, err := tx.Exec(ctx,
		`INSERT INTO reminder_groups (app_id, group_key, label, time_zone, url, created_at, updated_at)
VALUES ($1, $2, $3, NULLIF($4, ''), NULLIF($5, ''), $6, $6) ON CONFLICT (app_id, group_key) DO NOTHING`,
		appID, incoming.Key, incoming.Label, incoming.TimeZone, incoming.URL, now)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 1 {
		return insertGroupChildren(ctx, tx, appID, incoming)
	}
	existing, err := loadGroup(ctx, tx, appID, incoming.Key, true)
	if errors.Is(err, ErrGroupNotFound) {
		return errDeletedDuringUpsert("group")
	}
	if err != nil {
		return err
	}
	if groupsEqual(existing, incoming) {
		return nil
	}
	if _, err = tx.Exec(ctx,
		`UPDATE reminder_groups SET label = $3, time_zone = NULLIF($4, ''), url = NULLIF($5, ''), updated_at = $6
WHERE app_id = $1 AND group_key = $2`,
		appID, incoming.Key, incoming.Label, incoming.TimeZone, incoming.URL, now); err != nil {
		return err
	}
	if _, err = tx.Exec(ctx, `DELETE FROM reminder_group_members WHERE app_id = $1 AND group_key = $2`,
		appID, incoming.Key); err != nil {
		return err
	}
	if _, err = tx.Exec(ctx, `DELETE FROM reminder_group_destinations WHERE app_id = $1 AND group_key = $2`,
		appID, incoming.Key); err != nil {
		return err
	}
	return insertGroupChildren(ctx, tx, appID, incoming)
}

func insertGroupChildren(ctx context.Context, tx pgx.Tx, appID string, group Group) error {
	if len(group.Members) > 0 {
		if _, err := tx.Exec(ctx,
			`INSERT INTO reminder_group_members (app_id, group_key, person_hash)
SELECT $1, $2, unnest($3::text[])`, appID, group.Key, group.Members); err != nil {
			return err
		}
	}
	for _, destination := range group.Destinations {
		if _, err := tx.Exec(ctx,
			`INSERT INTO reminder_group_destinations (app_id, group_key, destination_id, slot_minute, enabled_types)
VALUES ($1, $2, $3, $4, $5)`,
			appID, group.Key, destination.DestinationID, destination.SlotMinute,
			nonNil(destination.EnabledTypes)); err != nil {
			return err
		}
	}
	return nil
}

// loadGroup reads a group with its children in canonical form. A missing group
// is ErrGroupNotFound.
func loadGroup(ctx context.Context, querier pgutil.Querier, appID, groupKey string, lock bool) (Group, error) {
	query := `SELECT label, COALESCE(time_zone, ''), COALESCE(url, '') FROM reminder_groups WHERE app_id = $1 AND group_key = $2`
	if lock {
		query += ` FOR UPDATE`
	}
	group := Group{Key: groupKey}
	if err := querier.QueryRow(ctx, query, appID, groupKey).Scan(&group.Label, &group.TimeZone, &group.URL); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return Group{}, ErrGroupNotFound
		}
		return Group{}, err
	}
	members, err := queryStrings(ctx, querier,
		`SELECT person_hash FROM reminder_group_members WHERE app_id = $1 AND group_key = $2`, appID, groupKey)
	if err != nil {
		return Group{}, err
	}
	group.Members = members
	rows, err := querier.Query(ctx,
		`SELECT destination_id, slot_minute, enabled_types FROM reminder_group_destinations
WHERE app_id = $1 AND group_key = $2`, appID, groupKey)
	if err != nil {
		return Group{}, err
	}
	defer rows.Close()
	group.Destinations = []GroupDestination{}
	for rows.Next() {
		var destination GroupDestination
		if err = rows.Scan(&destination.DestinationID, &destination.SlotMinute, &destination.EnabledTypes); err != nil {
			return Group{}, err
		}
		group.Destinations = append(group.Destinations, destination)
	}
	if err = rows.Err(); err != nil {
		return Group{}, err
	}
	return canonicalGroup(group), nil
}

func queryStrings(ctx context.Context, querier pgutil.Querier, query string, args ...any) ([]string, error) {
	rows, err := querier.Query(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	values := []string{}
	for rows.Next() {
		var value string
		if err = rows.Scan(&value); err != nil {
			return nil, err
		}
		values = append(values, value)
	}
	if err = rows.Err(); err != nil {
		return nil, err
	}
	slices.Sort(values)
	return values, nil
}

// DeleteGroups implements Store.
func (store *PGStore) DeleteGroups(ctx context.Context, appID string, groupKeys []string) (int, error) {
	if err := validateAppID(appID); err != nil {
		return 0, err
	}
	deleted, err := deleteGroupRows(ctx, store.pool, appID, storableKeys(groupKeys))
	if err != nil {
		return 0, pgutil.WrapDBError("delete reminder groups", err)
	}
	return deleted, nil
}

// deleteGroupRows deletes the listed groups (cascading) on querier and returns
// how many existed. keys must already be storable.
func deleteGroupRows(ctx context.Context, querier pgutil.Querier, appID string, keys []string) (int, error) {
	if len(keys) == 0 {
		return 0, nil
	}
	tag, err := querier.Exec(ctx,
		`DELETE FROM reminder_groups WHERE app_id = $1 AND group_key = ANY($2::text[])`, appID, keys)
	if err != nil {
		return 0, err
	}
	return int(tag.RowsAffected()), nil
}

// GetGroup implements Store.
func (store *PGStore) GetGroup(ctx context.Context, appID, groupKey string) (Group, error) {
	if validateAppID(appID) != nil || ValidateKey("group_key", groupKey) != nil {
		return Group{}, ErrGroupNotFound
	}
	var group Group
	err := pgutil.WithTx(ctx, store.pool, snapshotReadOptions, func(tx pgx.Tx) error {
		var loadErr error
		group, loadErr = loadGroup(ctx, tx, appID, groupKey, false)
		return loadErr
	})
	if err != nil && !errors.Is(err, ErrGroupNotFound) {
		return Group{}, pgutil.WrapDBError("get reminder group", err)
	}
	return group, err
}

// UpsertItems implements Store.
func (store *PGStore) UpsertItems(ctx context.Context, appID string, items []Item, now time.Time) error {
	if err := validateItems(appID, items); err != nil {
		return err
	}
	now = normalizeTime(now)
	return pgutil.WithTx(ctx, store.pool, pgx.TxOptions{}, func(tx pgx.Tx) error {
		for _, item := range sortedItems(items) {
			if err := upsertItem(ctx, tx, appID, canonicalItem(item), now); err != nil {
				return mapWriteError("upsert reminder item", err)
			}
		}
		return nil
	})
}

func upsertItem(ctx context.Context, tx pgx.Tx, appID string, incoming Item, now time.Time) error {
	tag, err := tx.Exec(ctx,
		`INSERT INTO reminder_items (app_id, item_key, group_key, type_id, label, url, actor_person_hash,
	stage_epoch, expires_at, created_at, updated_at)
VALUES ($1, $2, $3, $4, $5, NULLIF($6, ''), NULLIF($7, ''), 0, $8, $9, $9)
ON CONFLICT (app_id, item_key) DO NOTHING`,
		appID, incoming.Key, incoming.GroupKey, incoming.TypeID, incoming.Label, incoming.URL,
		incoming.ActorPersonHash, incoming.ExpiresAt, now)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 1 {
		return insertItemChildren(ctx, tx, appID, incoming)
	}
	existing, err := loadItem(ctx, tx, appID, incoming.Key, true)
	if errors.Is(err, ErrItemNotFound) {
		return errDeletedDuringUpsert("item")
	}
	if err != nil {
		return err
	}
	epoch, different := compareItems(existing.Item, incoming)
	if _, err = tx.Exec(ctx,
		`UPDATE reminder_items SET group_key = $3, type_id = $4, label = $5, url = NULLIF($6, ''),
	actor_person_hash = NULLIF($7, ''), stage_epoch = stage_epoch + $8, expires_at = $9,
	updated_at = CASE WHEN $10 THEN $11 ELSE updated_at END
WHERE app_id = $1 AND item_key = $2`,
		appID, incoming.Key, incoming.GroupKey, incoming.TypeID, incoming.Label, incoming.URL,
		incoming.ActorPersonHash, epoch, incoming.ExpiresAt, different, now); err != nil {
		return err
	}
	// Stages are always rewritten (a pure re-order rewrites position silently);
	// delete first so the (app, item, position) unique constraint never trips.
	if _, err = tx.Exec(ctx, `DELETE FROM reminder_item_stages WHERE app_id = $1 AND item_key = $2`,
		appID, incoming.Key); err != nil {
		return err
	}
	if _, err = tx.Exec(ctx, `DELETE FROM reminder_item_audience WHERE app_id = $1 AND item_key = $2`,
		appID, incoming.Key); err != nil {
		return err
	}
	return insertItemChildren(ctx, tx, appID, incoming)
}

func insertItemChildren(ctx context.Context, tx pgx.Tx, appID string, item Item) error {
	for position, stage := range item.Stages {
		if _, err := tx.Exec(ctx,
			`INSERT INTO reminder_item_stages (app_id, item_key, stage, position, stage_at)
VALUES ($1, $2, $3, $4, $5)`, appID, item.Key, stage.Name, position, stage.At); err != nil {
			return err
		}
	}
	if len(item.Audience) > 0 {
		if _, err := tx.Exec(ctx,
			`INSERT INTO reminder_item_audience (app_id, item_key, person_hash)
SELECT $1, $2, unnest($3::text[])`, appID, item.Key, item.Audience); err != nil {
			return err
		}
	}
	return nil
}

// loadItem reads an item with its stages and audience. A missing item is
// ErrItemNotFound.
func loadItem(ctx context.Context, querier pgutil.Querier, appID, itemKey string, lock bool) (StoredItem, error) {
	query := `SELECT group_key, type_id, label, COALESCE(url, ''), COALESCE(actor_person_hash, ''),
	stage_epoch, expires_at, created_at, updated_at
FROM reminder_items WHERE app_id = $1 AND item_key = $2`
	if lock {
		query += ` FOR UPDATE`
	}
	stored := StoredItem{Item: Item{Key: itemKey}}
	if err := querier.QueryRow(ctx, query, appID, itemKey).Scan(
		&stored.GroupKey, &stored.TypeID, &stored.Label, &stored.URL, &stored.ActorPersonHash,
		&stored.StageEpoch, &stored.ExpiresAt, &stored.CreatedAt, &stored.UpdatedAt); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return StoredItem{}, ErrItemNotFound
		}
		return StoredItem{}, err
	}
	stored.ExpiresAt = normalizeTime(stored.ExpiresAt)
	stored.CreatedAt = normalizeTime(stored.CreatedAt)
	stored.UpdatedAt = normalizeTime(stored.UpdatedAt)

	rows, err := querier.Query(ctx,
		`SELECT stage, stage_at FROM reminder_item_stages WHERE app_id = $1 AND item_key = $2 ORDER BY position`,
		appID, itemKey)
	if err != nil {
		return StoredItem{}, err
	}
	defer rows.Close()
	stored.Stages = []Stage{}
	for rows.Next() {
		var stage Stage
		if err = rows.Scan(&stage.Name, &stage.At); err != nil {
			return StoredItem{}, err
		}
		stage.At = normalizeTime(stage.At)
		stored.Stages = append(stored.Stages, stage)
	}
	if err = rows.Err(); err != nil {
		return StoredItem{}, err
	}
	rows.Close()
	audience, err := queryStrings(ctx, querier,
		`SELECT person_hash FROM reminder_item_audience WHERE app_id = $1 AND item_key = $2`, appID, itemKey)
	if err != nil {
		return StoredItem{}, err
	}
	stored.Audience = audience
	return stored, nil
}

// DeleteItems implements Store.
func (store *PGStore) DeleteItems(ctx context.Context, appID string, itemKeys []string) (int, error) {
	if err := validateAppID(appID); err != nil {
		return 0, err
	}
	deleted, err := deleteItemRows(ctx, store.pool, appID, storableKeys(itemKeys))
	if err != nil {
		return 0, pgutil.WrapDBError("delete reminder items", err)
	}
	return deleted, nil
}

// deleteItemRows deletes the listed items (cascading) on querier and returns how
// many existed. keys must already be storable.
func deleteItemRows(ctx context.Context, querier pgutil.Querier, appID string, keys []string) (int, error) {
	if len(keys) == 0 {
		return 0, nil
	}
	tag, err := querier.Exec(ctx,
		`DELETE FROM reminder_items WHERE app_id = $1 AND item_key = ANY($2::text[])`, appID, keys)
	if err != nil {
		return 0, err
	}
	return int(tag.RowsAffected()), nil
}

// GetItem implements Store.
func (store *PGStore) GetItem(ctx context.Context, appID, itemKey string) (StoredItem, error) {
	if validateAppID(appID) != nil || ValidateKey("item_key", itemKey) != nil {
		return StoredItem{}, ErrItemNotFound
	}
	var stored StoredItem
	err := pgutil.WithTx(ctx, store.pool, snapshotReadOptions, func(tx pgx.Tx) error {
		var loadErr error
		stored, loadErr = loadItem(ctx, tx, appID, itemKey, false)
		return loadErr
	})
	if err != nil && !errors.Is(err, ErrItemNotFound) {
		return StoredItem{}, pgutil.WrapDBError("get reminder item", err)
	}
	return stored, err
}

func scanFire(row pgutil.RowScanner) (Fire, error) {
	var fire Fire
	var targetKind, status, outcome, reason string
	if err := row.Scan(&fire.ID, &fire.Key.AppID, &targetKind, &fire.Key.Target.Ref, &fire.Key.TypeID,
		&fire.Key.ItemKey, &fire.Key.GroupKey, &fire.PeriodKey, &fire.PeriodTuple, &status, &outcome, &reason,
		&fire.SlotAt, &fire.Zone, &fire.Attempts, &fire.UTCKeyed, &fire.ClaimedAt, &fire.CreatedAt); err != nil {
		return Fire{}, err
	}
	fire.Key.Target.Kind = TargetKind(targetKind)
	fire.Status = Status(status)
	fire.Outcome = Outcome(outcome)
	fire.Reason = Reason(reason)
	fire.SlotAt = normalizeTime(fire.SlotAt)
	fire.ClaimedAt = normalizeTime(fire.ClaimedAt)
	fire.CreatedAt = normalizeTime(fire.CreatedAt)
	return fire, nil
}

// ClaimFire implements Store. The insert uses ON CONFLICT DO NOTHING, so of two
// concurrent first claims exactly one inserts; the other blocks on the unique
// index until that commit, then reads the row under FOR UPDATE.
func (store *PGStore) ClaimFire(ctx context.Context, claim FireClaim, now time.Time) (ClaimResult, error) {
	if err := validateClaim(claim); err != nil {
		return ClaimResult{}, err
	}
	now = normalizeTime(now)
	reclaimBefore := normalizeTime(claim.ReclaimBefore)
	var result ClaimResult
	err := pgutil.WithTx(ctx, store.pool, pgx.TxOptions{}, func(tx pgx.Tx) error {
		inserted, err := scanFire(tx.QueryRow(ctx,
			`INSERT INTO reminder_fires (app_id, target_kind, target_ref, type_id, item_key, group_key, period_key,
	period_tuple, status, slot_at, zone, utc_keyed, claimed_at, created_at)
VALUES ($1, $2, $3, $4, NULLIF($5, ''), NULLIF($6, ''), $7, $8, 'claimed', $9, NULLIF($10, ''), $11, $12, $12)
ON CONFLICT (app_id, period_key) DO NOTHING
RETURNING `+fireColumns,
			claim.Key.AppID, string(claim.Key.Target.Kind), claim.Key.Target.Ref, claim.Key.TypeID,
			claim.Key.ItemKey, claim.Key.GroupKey, claim.PeriodKey, claim.PeriodTuple, normalizeTime(claim.SlotAt),
			claim.Zone, claim.UTCKeyed, now))
		if err == nil {
			result = ClaimResult{Fire: inserted, Outcome: ClaimNew}
			return nil
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return pgutil.WrapDBError("claim reminder fire", err)
		}
		existing, err := scanFire(tx.QueryRow(ctx,
			`SELECT `+fireColumns+` FROM reminder_fires WHERE app_id = $1 AND period_key = $2 FOR UPDATE`,
			claim.Key.AppID, claim.PeriodKey))
		if err != nil {
			return pgutil.WrapDBError("lock reminder fire", err)
		}
		if existing.Key != claim.Key {
			return ErrPeriodKeyConflict
		}
		reclaimable := existing.Status == StatusFailed ||
			(existing.Status == StatusClaimed && existing.ClaimedAt.Before(reclaimBefore))
		switch {
		case reclaimable:
			reclaimed, updateErr := scanFire(tx.QueryRow(ctx,
				`UPDATE reminder_fires SET status = 'claimed', outcome = NULL, reason = NULL, claimed_at = $2,
	slot_at = $3, zone = NULLIF($4, ''), period_tuple = $5, utc_keyed = $6
WHERE id = $1 RETURNING `+fireColumns,
				existing.ID, now, normalizeTime(claim.SlotAt), claim.Zone, claim.PeriodTuple, claim.UTCKeyed))
			if updateErr != nil {
				return pgutil.WrapDBError("reclaim reminder fire", updateErr)
			}
			result = ClaimResult{Fire: reclaimed, Outcome: ClaimReclaimed}
		case existing.Status == StatusClaimed:
			result = ClaimResult{Fire: existing, Outcome: ClaimHeld}
		default:
			result = ClaimResult{Fire: existing, Outcome: ClaimClosed}
		}
		return nil
	})
	if err != nil {
		return ClaimResult{}, err
	}
	return result, nil
}

// CompleteFire implements Store.
func (store *PGStore) CompleteFire(ctx context.Context, completion FireCompletion, now time.Time) (Fire, error) {
	if err := validateCompletion(completion); err != nil {
		return Fire{}, err
	}
	now = normalizeTime(now)
	claimedAt := normalizeTime(completion.ClaimedAt)
	var completed Fire
	err := pgutil.WithTx(ctx, store.pool, pgx.TxOptions{}, func(tx pgx.Tx) error {
		current, err := scanFire(tx.QueryRow(ctx,
			`SELECT `+fireColumns+` FROM reminder_fires WHERE id = $1 FOR UPDATE`, completion.ID))
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrFireNotFound
		}
		if err != nil {
			return pgutil.WrapDBError("lock reminder fire", err)
		}
		if current.Status != StatusClaimed || !current.ClaimedAt.Equal(claimedAt) {
			return ErrClaimLost
		}
		if completion.CursorAt != nil && (current.Key.GroupKey == "" || current.Key.ItemKey != "") {
			return invalid("cursor_at", "only a group-level fire (group key, no item key) may advance the cursor")
		}
		completed, err = scanFire(tx.QueryRow(ctx,
			`UPDATE reminder_fires SET status = $2, outcome = $3, reason = NULLIF($4, ''),
	attempts = attempts + $5
WHERE id = $1 AND status = 'claimed' AND claimed_at = $6 RETURNING `+fireColumns,
			completion.ID, string(completion.Status), string(completion.Outcome), string(completion.Reason),
			attemptIncrement(completion), claimedAt))
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrClaimLost
		}
		if err != nil {
			return pgutil.WrapDBError("complete reminder fire", err)
		}
		if completion.CursorAt == nil {
			return nil
		}
		if _, err = tx.Exec(ctx,
			`INSERT INTO reminder_digest_cursors (app_id, target_kind, target_ref, group_key, type_id,
	last_digest_at, created_at)
VALUES ($1, $2, $3, $4, $5, $6, $7)
ON CONFLICT (app_id, target_kind, target_ref, group_key, type_id)
DO UPDATE SET last_digest_at = GREATEST(reminder_digest_cursors.last_digest_at, EXCLUDED.last_digest_at)`,
			current.Key.AppID, string(current.Key.Target.Kind), current.Key.Target.Ref, current.Key.GroupKey,
			current.Key.TypeID, normalizeTime(*completion.CursorAt), now); err != nil {
			return pgutil.WrapDBError("advance digest cursor", err)
		}
		return nil
	})
	if err != nil {
		return Fire{}, err
	}
	return completed, nil
}

func attemptIncrement(completion FireCompletion) int {
	if completion.Status == StatusFailed && completion.Reason == ReasonSendFailed {
		return 1
	}
	return 0
}

// LatestFires implements Store.
func (store *PGStore) LatestFires(ctx context.Context, key FireKey) (LatestFires, error) {
	if err := validateFireKey(key); err != nil {
		return LatestFires{}, err
	}
	var result LatestFires
	err := pgutil.WithTx(ctx, store.pool, snapshotReadOptions, func(tx pgx.Tx) error {
		for _, lookup := range []struct {
			query  string
			target **Fire
		}{{latestFireSQL, &result.Latest}, {latestSentFireSQL, &result.LatestSent}} {
			fire, err := scanFire(tx.QueryRow(ctx, lookup.query, key.AppID, string(key.Target.Kind),
				key.Target.Ref, key.TypeID, key.ItemKey, key.GroupKey))
			if errors.Is(err, pgx.ErrNoRows) {
				continue
			}
			if err != nil {
				return pgutil.WrapDBError("latest reminder fires", err)
			}
			*lookup.target = &fire
		}
		return nil
	})
	if err != nil {
		return LatestFires{}, err
	}
	return result, nil
}

const cursorColumns = `app_id, target_kind, target_ref, group_key, type_id, last_digest_at, created_at`

func scanCursor(row pgutil.RowScanner) (DigestCursor, error) {
	var cursor DigestCursor
	var targetKind string
	if err := row.Scan(&cursor.Key.AppID, &targetKind, &cursor.Key.Target.Ref, &cursor.Key.GroupKey,
		&cursor.Key.TypeID, &cursor.LastDigestAt, &cursor.CreatedAt); err != nil {
		return DigestCursor{}, err
	}
	cursor.Key.Target.Kind = TargetKind(targetKind)
	cursor.LastDigestAt = normalizeTime(cursor.LastDigestAt)
	cursor.CreatedAt = normalizeTime(cursor.CreatedAt)
	return cursor, nil
}

const cursorWhere = `app_id = $1 AND target_kind = $2 AND target_ref = $3 AND group_key = $4 AND type_id = $5`

// EnsureDigestCursor implements Store.
func (store *PGStore) EnsureDigestCursor(ctx context.Context, key CursorKey, now time.Time) (DigestCursor, error) {
	if err := validateCursorKey(key); err != nil {
		return DigestCursor{}, err
	}
	now = normalizeTime(now)
	var cursor DigestCursor
	err := pgutil.WithTx(ctx, store.pool, pgx.TxOptions{}, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx,
			`INSERT INTO reminder_digest_cursors (`+cursorColumns+`) VALUES ($1, $2, $3, $4, $5, $6, $6)
ON CONFLICT (app_id, target_kind, target_ref, group_key, type_id) DO NOTHING`,
			key.AppID, string(key.Target.Kind), key.Target.Ref, key.GroupKey, key.TypeID, now); err != nil {
			return pgutil.WrapDBError("ensure digest cursor", err)
		}
		var err error
		cursor, err = scanCursor(tx.QueryRow(ctx,
			`SELECT `+cursorColumns+` FROM reminder_digest_cursors WHERE `+cursorWhere,
			key.AppID, string(key.Target.Kind), key.Target.Ref, key.GroupKey, key.TypeID))
		if err != nil {
			return pgutil.WrapDBError("read digest cursor", err)
		}
		return nil
	})
	if err != nil {
		return DigestCursor{}, err
	}
	return cursor, nil
}

// GetDigestCursor implements Store.
func (store *PGStore) GetDigestCursor(ctx context.Context, key CursorKey) (DigestCursor, error) {
	if err := validateCursorKey(key); err != nil {
		return DigestCursor{}, err
	}
	cursor, err := scanCursor(store.pool.QueryRow(ctx,
		`SELECT `+cursorColumns+` FROM reminder_digest_cursors WHERE `+cursorWhere,
		key.AppID, string(key.Target.Kind), key.Target.Ref, key.GroupKey, key.TypeID))
	if errors.Is(err, pgx.ErrNoRows) {
		return DigestCursor{}, ErrCursorNotFound
	}
	if err != nil {
		return DigestCursor{}, pgutil.WrapDBError("get digest cursor", err)
	}
	return cursor, nil
}

// loadCatalog reads one catalog row; lock adds FOR UPDATE.
func loadCatalog(ctx context.Context, querier pgutil.Querier, appID string, lock bool) (StoredCatalog, error) {
	query := `SELECT catalog, created_at, updated_at FROM reminder_catalogs WHERE app_id = $1`
	if lock {
		query += ` FOR UPDATE`
	}
	var raw []byte
	var stored StoredCatalog
	if err := querier.QueryRow(ctx, query, appID).Scan(&raw, &stored.CreatedAt, &stored.UpdatedAt); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return StoredCatalog{}, ErrCatalogNotFound
		}
		return StoredCatalog{}, err
	}
	if err := json.Unmarshal(raw, &stored.Catalog); err != nil {
		return StoredCatalog{}, fmt.Errorf("decode stored catalog: %w", err)
	}
	stored.CreatedAt = normalizeTime(stored.CreatedAt)
	stored.UpdatedAt = normalizeTime(stored.UpdatedAt)
	return stored, nil
}

// GetCatalog implements Store.
func (store *PGStore) GetCatalog(ctx context.Context, appID string) (StoredCatalog, error) {
	if validateAppID(appID) != nil {
		return StoredCatalog{}, ErrCatalogNotFound
	}
	stored, err := loadCatalog(ctx, store.pool, appID, false)
	if err != nil && !errors.Is(err, ErrCatalogNotFound) {
		return StoredCatalog{}, pgutil.WrapDBError("get reminder catalog", err)
	}
	return stored, err
}

// PutCatalog implements Store.
func (store *PGStore) PutCatalog(ctx context.Context, appID string, catalog Catalog, now time.Time) (StoredCatalog, error) {
	if err := validateCatalogPut(appID, catalog); err != nil {
		return StoredCatalog{}, err
	}
	now = normalizeTime(now)
	document, err := json.Marshal(catalog)
	if err != nil {
		return StoredCatalog{}, fmt.Errorf("encode catalog: %w", err)
	}
	var result StoredCatalog
	err = pgutil.WithTx(ctx, store.pool, pgx.TxOptions{}, func(tx pgx.Tx) error {
		if _, execErr := tx.Exec(ctx,
			`INSERT INTO reminder_catalogs (app_id, catalog, created_at, updated_at)
VALUES ($1, $2, $3, $3) ON CONFLICT (app_id) DO NOTHING`, appID, document, now); execErr != nil {
			return execErr
		}
		stored, loadErr := loadCatalog(ctx, tx, appID, true)
		if loadErr != nil {
			return loadErr
		}
		same, compareErr := catalogsEqual(stored.Catalog, catalog)
		if compareErr != nil {
			return compareErr
		}
		if !same {
			if _, execErr := tx.Exec(ctx,
				`UPDATE reminder_catalogs SET catalog = $2, updated_at = $3 WHERE app_id = $1`,
				appID, document, now); execErr != nil {
				return execErr
			}
			stored.Catalog = copyCatalog(catalog)
			stored.UpdatedAt = now
		}
		result = stored
		return nil
	})
	if err != nil {
		return StoredCatalog{}, pgutil.WrapDBError("put reminder catalog", err)
	}
	return result, nil
}
