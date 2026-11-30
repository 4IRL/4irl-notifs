package broadcastlimit

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/pgutil"
)

// The wait is the seconds until the oldest in-window row ages out, rounded up.
const (
	pruneSQL = `DELETE FROM app_broadcasts WHERE app_id = $1 AND broadcast_at < clock_timestamp() - $2::float8 * interval '1 second'`

	usageSQL = `SELECT count(*), COALESCE(ceil(extract(epoch FROM (min(broadcast_at) + $2::float8 * interval '1 second' - clock_timestamp())))::bigint, 0)
FROM app_broadcasts WHERE app_id = $1`

	releaseSQL = `DELETE FROM app_broadcasts WHERE ctid = (SELECT ctid FROM app_broadcasts WHERE app_id = $1 ORDER BY broadcast_at DESC LIMIT 1)`
)

// PGStore is the Postgres-backed broadcast counter. It is covered by the integration tests.
type PGStore struct {
	pool           *pgxpool.Pool
	reserveTimeout time.Duration
	releaseTimeout time.Duration
}

// NewPGStore returns a PGStore over pool.
func NewPGStore(pool *pgxpool.Pool) *PGStore {
	return &PGStore{pool: pool, reserveTimeout: ReserveTimeout, releaseTimeout: ReleaseTimeout}
}

// begin opens a transaction bounded by timeout and takes the app's advisory lock. The returned finish
// func rolls back unless commit succeeded, and releases the context.
func (store *PGStore) begin(
	ctx context.Context, timeout time.Duration, appID, what string,
) (txCtx context.Context, tx pgx.Tx, finish func(committed bool), err error) {
	txCtx, cancel := context.WithTimeout(ctx, timeout)
	pgTx, beginErr := store.pool.Begin(txCtx)
	if beginErr != nil {
		cancel()
		return nil, nil, nil, pgutil.WrapDBError("begin broadcast "+what, beginErr)
	}
	finish = func(committed bool) {
		defer cancel()
		if committed {
			return
		}
		rollbackCtx, cancelRollback := context.WithTimeout(context.WithoutCancel(ctx), timeout)
		defer cancelRollback()
		_ = pgTx.Rollback(rollbackCtx)
	}
	// Blocking lock: concurrent calls for one app serialize for milliseconds; it is released at
	// commit or rollback.
	if _, lockErr := pgTx.Exec(txCtx,
		`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, LockPrefix+appID); lockErr != nil {
		finish(false)
		return nil, nil, nil, pgutil.WrapDBError("take broadcast lock", lockErr)
	}
	return txCtx, pgTx, finish, nil
}

// Reserve checks the cap and records one broadcast for appID in a single short transaction. It returns
// *RateLimitedError (recording nothing) when the cap is reached, and any other error (wrapped) when the
// store could not answer; callers must treat that as a refusal.
func (store *PGStore) Reserve(ctx context.Context, appID string) error {
	reserveCtx, tx, finish, beginErr := store.begin(ctx, store.reserveTimeout, appID, "reservation")
	if beginErr != nil {
		return beginErr
	}
	committed := false
	defer func() { finish(committed) }()

	windowSeconds := Window.Seconds()
	if _, pruneErr := tx.Exec(reserveCtx, pruneSQL, appID, windowSeconds); pruneErr != nil {
		return pgutil.WrapDBError("prune broadcasts", pruneErr)
	}
	var used, waitSeconds int64
	if countErr := tx.QueryRow(reserveCtx, usageSQL, appID, windowSeconds).Scan(&used, &waitSeconds); countErr != nil {
		return pgutil.WrapDBError("count broadcasts", countErr)
	}
	if used >= Limit {
		return &RateLimitedError{RetryAfter: time.Duration(max(waitSeconds, 1)) * time.Second}
	}
	if _, insertErr := tx.Exec(reserveCtx, `INSERT INTO app_broadcasts (app_id, broadcast_at) VALUES ($1, clock_timestamp())`, appID); insertErr != nil {
		return pgutil.WrapDBError("record broadcast", insertErr)
	}
	if commitErr := tx.Commit(reserveCtx); commitErr != nil {
		return pgutil.WrapDBError("commit broadcast reservation", commitErr)
	}
	committed = true
	return nil
}

// Release refunds one slot: it deletes the app's newest row, so the RetryAfter derived from the oldest
// row is unchanged. Deleting no row (already pruned or swept) is not an error. Release is called
// when a request failed, so callers must pass a context that outlives that request
// (context.WithoutCancel); a canceled ctx makes Begin fail and leaks the slot for the window.
func (store *PGStore) Release(ctx context.Context, appID string) error {
	releaseCtx, tx, finish, beginErr := store.begin(ctx, store.releaseTimeout, appID, "release")
	if beginErr != nil {
		return beginErr
	}
	committed := false
	defer func() { finish(committed) }()

	if _, deleteErr := tx.Exec(releaseCtx, releaseSQL, appID); deleteErr != nil {
		return pgutil.WrapDBError("release broadcast", deleteErr)
	}
	if commitErr := tx.Commit(releaseCtx); commitErr != nil {
		return pgutil.WrapDBError("commit broadcast release", commitErr)
	}
	committed = true
	return nil
}

// DeleteExpiredBroadcasts deletes broadcast rows older than window and returns how many. It refuses a
// window that is not positive, which would delete in-window rows and reopen the cap.
func (store *PGStore) DeleteExpiredBroadcasts(ctx context.Context, now time.Time, window time.Duration) (int64, error) {
	if window <= 0 {
		return 0, errors.New("delete old broadcasts: window must be positive")
	}
	tag, execErr := store.pool.Exec(ctx, `DELETE FROM app_broadcasts WHERE broadcast_at < $1`, now.Add(-window))
	if execErr != nil {
		return 0, pgutil.WrapDBError("delete old broadcasts", execErr)
	}
	return tag.RowsAffected(), nil
}
