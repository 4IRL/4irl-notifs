package reminders

import (
	"context"
	"fmt"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/pgutil"
)

// purgeExpiredItemsSQL deletes one batch of expired items; stages and audience
// go with them through the foreign-key cascades.
const purgeExpiredItemsSQL = `DELETE FROM reminder_items WHERE (app_id, item_key) IN (
	SELECT app_id, item_key FROM reminder_items WHERE expires_at <= $1 LIMIT $2)`

// purgeAgedFiresSQL deletes one batch of old ledger rows. It picks candidates
// first (created_at < cutoff, bounded by the batch size) and then probes
// reminder_fires_key_idx per candidate: a row is kept when no newer row exists
// for its key (the latest row), or when it is a sent row with no newer sent row
// (the latest real send). The newer-row order is (created_at, id), as
// latestFireSQL and latestSentFireSQL order.
const purgeAgedFiresSQL = `DELETE FROM reminder_fires WHERE id IN (
	SELECT candidate.id FROM reminder_fires candidate
	WHERE candidate.created_at < $1
	AND EXISTS (` + newerFireSQL + `)
	AND (candidate.status <> 'sent' OR EXISTS (` + newerFireSQL + ` AND newer.status = 'sent'))
	LIMIT $2)`

const newerFireSQL = `SELECT 1 FROM reminder_fires newer
		WHERE newer.app_id = candidate.app_id AND newer.target_kind = candidate.target_kind
		AND newer.target_ref = candidate.target_ref AND newer.type_id = candidate.type_id
		AND COALESCE(newer.item_key, '') = COALESCE(candidate.item_key, '')
		AND COALESCE(newer.group_key, '') = COALESCE(candidate.group_key, '')
		AND (newer.created_at > candidate.created_at
			OR (newer.created_at = candidate.created_at AND newer.id > candidate.id))`

// PurgeExpiredItems implements Store.
func (store *PGStore) PurgeExpiredItems(ctx context.Context, now time.Time) (int64, error) {
	return store.purgeInBatches(ctx, "purge expired reminder items", purgeExpiredItemsSQL, normalizeTime(now))
}

// PurgeAgedFires implements Store.
func (store *PGStore) PurgeAgedFires(ctx context.Context, cutoff time.Time) (int64, error) {
	return store.purgeInBatches(ctx, "purge aged reminder fires", purgeAgedFiresSQL, normalizeTime(cutoff))
}

// purgeInBatches runs sql (args: bound, batch size) until a batch comes back
// short, ctx is done (returns the total so far and ctx.Err()), or
// maxPurgeBatches batches ran (the next sweep continues).
func (store *PGStore) purgeInBatches(ctx context.Context, operation, sql string, bound time.Time) (int64, error) {
	batchSize := purgeBatchSize
	var total int64
	for range maxPurgeBatches {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return total, fmt.Errorf("%s: %w", operation, ctxErr)
		}
		tag, err := store.pool.Exec(ctx, sql, bound, batchSize)
		if err != nil {
			return total, pgutil.WrapDBError(operation, err)
		}
		total += tag.RowsAffected()
		if tag.RowsAffected() < int64(batchSize) {
			return total, nil
		}
	}
	return total, nil
}
