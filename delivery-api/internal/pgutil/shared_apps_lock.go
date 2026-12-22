package pgutil

import (
	"context"

	"github.com/jackc/pgx/v5"
)

// LockSharedApp takes the transaction-scoped advisory lock keyed on an app id being shared with (or torn
// down). AddSharedApp and app teardown both take it FIRST, then any destination row locks, so the two never
// deadlock and a share for app X can never commit after X's teardown deleted X's shares.
func LockSharedApp(ctx context.Context, tx pgx.Tx, appID string) error {
	if _, execErr := tx.Exec(ctx,
		`SELECT pg_advisory_xact_lock(hashtextextended('destination_shared_apps:' || $1, 0))`, appID); execErr != nil {
		return WrapDBError("lock shared app", execErr)
	}
	return nil
}
