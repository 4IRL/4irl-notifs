//go:build integration

package apprename

import (
	"context"

	"github.com/jackc/pgx/v5"
)

// RenameInTx runs the real rename body inside the caller's transaction, so a race test can hold a rename
// open. It is absent from the production build.
func RenameInTx(ctx context.Context, tx pgx.Tx, fromAppID, toAppID string, dryRun bool) (StoreResult, error) {
	return renameTx(ctx, tx, fromAppID, toAppID, dryRun)
}
