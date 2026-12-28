package reminders

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/pgutil"
)

// rekeyAttempts bounds the retries when a concurrent claim inserts the new key
// between the existence check and the update.
const rekeyAttempts = 3

// errRekeyRetry is returned inside the rekey transaction when the update lost a
// race on the unique (app_id, period_key); the next attempt sees the new row.
var errRekeyRetry = errors.New("reminders: rekey raced a concurrent insert")

// listUTCKeyedFiresSQL and listAgedOpenFiresSQL only match failed/claimed rows,
// so they read from the partial reminder_fires_open_slot_idx.
const listUTCKeyedFiresSQL = `SELECT ` + fireColumns + ` FROM reminder_fires
WHERE app_id = $1 AND status = 'failed' AND utc_keyed AND slot_at >= $2
ORDER BY slot_at, id`

const listAgedOpenFiresSQL = `SELECT ` + fireColumns + ` FROM reminder_fires
WHERE app_id = $1 AND status IN ('failed', 'claimed') AND slot_at < $2
  AND (status = 'failed' OR claimed_at < $3)
  AND (slot_at, id) > ($4, $5)
ORDER BY slot_at, id
LIMIT $6`

func scanFires(ctx context.Context, querier pgutil.Querier, operation, query string, args ...any) ([]Fire, error) {
	fires := []Fire{}
	err := forEachRow(ctx, querier, query, args, func(rows pgx.Rows) error {
		fire, scanErr := scanFire(rows)
		if scanErr != nil {
			return scanErr
		}
		fires = append(fires, fire)
		return nil
	})
	if err != nil {
		return nil, pgutil.WrapDBError(operation, err)
	}
	return fires, nil
}

// FiresByPeriodKeys implements Store.
func (store *PGStore) FiresByPeriodKeys(ctx context.Context, appID string, periodKeys []string) (map[string]Fire, error) {
	byKey := map[string]Fire{}
	if len(periodKeys) == 0 {
		return byKey, nil
	}
	fires, err := scanFires(ctx, store.pool, "fires by period keys",
		`SELECT `+fireColumns+` FROM reminder_fires WHERE app_id = $1 AND period_key = ANY($2)`, appID, periodKeys)
	if err != nil {
		return nil, err
	}
	for _, fire := range fires {
		byKey[fire.PeriodKey] = fire
	}
	return byKey, nil
}

// ListUTCKeyedFires implements Store.
func (store *PGStore) ListUTCKeyedFires(ctx context.Context, appID string, since time.Time) ([]Fire, error) {
	return scanFires(ctx, store.pool, "list utc-keyed reminder fires", listUTCKeyedFiresSQL,
		appID, normalizeTime(since))
}

// ListAgedOpenFires implements Store.
func (store *PGStore) ListAgedOpenFires(ctx context.Context, appID string, slotBefore, claimedBefore time.Time,
	after AgedCursor, limit int) ([]Fire, error) {
	if limit <= 0 {
		return []Fire{}, nil
	}
	cursorSlot := time.Time{}
	if !after.SlotAt.IsZero() {
		cursorSlot = normalizeTime(after.SlotAt)
	}
	return scanFires(ctx, store.pool, "list aged open reminder fires", listAgedOpenFiresSQL,
		appID, normalizeTime(slotBefore), normalizeTime(claimedBefore), cursorSlot, after.ID, limit)
}

// listFiresSQL builds the keyset-paged ledger read for query. Reason and person
// filters and the (created_at, id) bound apply in SQL before the limit, and the
// order matches reminder_fires_app_created_idx (app_id, created_at DESC, id DESC).
func listFiresSQL(appID string, query FireQuery) (string, []any) {
	sql := `SELECT ` + fireColumns + ` FROM reminder_fires WHERE app_id = $1`
	args := []any{appID}
	if query.Reason != "" {
		args = append(args, string(query.Reason))
		sql += fmt.Sprintf(` AND reason = $%d`, len(args))
	}
	if query.PersonHash != "" {
		args = append(args, query.PersonHash)
		sql += fmt.Sprintf(` AND target_kind = 'person' AND target_ref = $%d`, len(args))
	}
	if query.Before != nil {
		args = append(args, normalizeTime(query.Before.CreatedAt), query.Before.ID)
		sql += fmt.Sprintf(` AND (created_at, id) < ($%d, $%d)`, len(args)-1, len(args))
	}
	args = append(args, query.Limit)
	sql += fmt.Sprintf(` ORDER BY created_at DESC, id DESC LIMIT $%d`, len(args))
	return sql, args
}

// ListFires implements Store.
func (store *PGStore) ListFires(ctx context.Context, appID string, query FireQuery) ([]Fire, error) {
	if query.Limit <= 0 {
		return []Fire{}, nil
	}
	sql, args := listFiresSQL(appID, query)
	return scanFires(ctx, store.pool, "list reminder fires", sql, args...)
}

// CountTickSends implements Store.
func (store *PGStore) CountTickSends(ctx context.Context, appID string, since time.Time) (int, error) {
	var count int
	err := store.pool.QueryRow(ctx,
		`SELECT count(*) FROM reminder_fires WHERE app_id = $1 AND claimed_at >= $2 AND status IN ('claimed', 'sent')`,
		appID, normalizeTime(since)).Scan(&count)
	if err != nil {
		return 0, pgutil.WrapDBError("count reminder tick sends", err)
	}
	return count, nil
}

// CountSentFallbacks implements Store.
func (store *PGStore) CountSentFallbacks(ctx context.Context, appID string, since time.Time) (map[string]int, error) {
	rows, err := store.pool.Query(ctx,
		`SELECT target_ref, count(*) FROM reminder_fires
		 WHERE app_id = $1 AND target_kind = 'person' AND outcome = 'sent_fallback' AND claimed_at >= $2
		 GROUP BY target_ref`,
		appID, normalizeTime(since))
	if err != nil {
		return nil, pgutil.WrapDBError("count reminder sent fallbacks", err)
	}
	defer rows.Close()
	counts := map[string]int{}
	for rows.Next() {
		var personHash string
		var count int
		if err := rows.Scan(&personHash, &count); err != nil {
			return nil, pgutil.WrapDBError("scan reminder sent fallbacks", err)
		}
		counts[personHash] = count
	}
	if err := rows.Err(); err != nil {
		return nil, pgutil.WrapDBError("read reminder sent fallbacks", err)
	}
	return counts, nil
}

// RekeyUTCFire implements Store.
func (store *PGStore) RekeyUTCFire(ctx context.Context, rekey FireRekey, _ time.Time) (RekeyOutcome, error) {
	if err := validateRekey(rekey); err != nil {
		return 0, err
	}
	for range rekeyAttempts {
		outcome, err := store.rekeyOnce(ctx, rekey)
		if errors.Is(err, errRekeyRetry) {
			continue
		}
		return outcome, err
	}
	return 0, pgutil.WrapDBError("rekey reminder fire", errRekeyRetry)
}

func (store *PGStore) rekeyOnce(ctx context.Context, rekey FireRekey) (RekeyOutcome, error) {
	var outcome RekeyOutcome
	err := pgutil.WithTx(ctx, store.pool, pgx.TxOptions{}, func(tx pgx.Tx) error {
		current, err := scanFire(tx.QueryRow(ctx,
			`SELECT `+fireColumns+` FROM reminder_fires WHERE id = $1 FOR UPDATE`, rekey.ID))
		if errors.Is(err, pgx.ErrNoRows) {
			outcome = RekeyGone
			return nil
		}
		if err != nil {
			return pgutil.WrapDBError("lock reminder fire", err)
		}
		if current.Status != StatusFailed || !current.UTCKeyed || current.PeriodKey != rekey.OldPeriodKey {
			outcome = RekeyGone
			return nil
		}
		var existingID int64
		err = tx.QueryRow(ctx,
			`SELECT id FROM reminder_fires WHERE app_id = $1 AND period_key = $2 FOR UPDATE`,
			current.Key.AppID, rekey.NewPeriodKey).Scan(&existingID)
		switch {
		case err == nil:
			if _, err = tx.Exec(ctx, `DELETE FROM reminder_fires WHERE id = $1`, current.ID); err != nil {
				return pgutil.WrapDBError("delete merged reminder fire", err)
			}
			outcome = RekeyMerged
			return nil
		case !errors.Is(err, pgx.ErrNoRows):
			return pgutil.WrapDBError("check rekeyed reminder fire", err)
		}
		_, err = tx.Exec(ctx,
			`UPDATE reminder_fires SET period_key = $2, period_tuple = $3, zone = NULLIF($4, ''), utc_keyed = false
WHERE id = $1`, current.ID, rekey.NewPeriodKey, rekey.NewPeriodTuple, rekey.Zone)
		if pgutil.ErrorCode(err) == pgutil.SQLStateUniqueViolation {
			return errRekeyRetry
		}
		if err != nil {
			return pgutil.WrapDBError("rekey reminder fire", err)
		}
		outcome = RekeyRewritten
		return nil
	})
	if err != nil {
		return 0, err
	}
	return outcome, nil
}
