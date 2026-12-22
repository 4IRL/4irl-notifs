//go:build integration

package appteardown

import (
	"context"

	"github.com/jackc/pgx/v5"
)

// DeleteOwnedObjectsInTx runs the real teardown body inside the caller's transaction, so a race test can
// hold a teardown open. It is absent from the production build.
func DeleteOwnedObjectsInTx(ctx context.Context, tx pgx.Tx, appID string) (Deleted, error) {
	return deleteOwnedObjectsTx(ctx, tx, appID)
}
