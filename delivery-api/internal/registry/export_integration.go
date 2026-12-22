//go:build integration

package registry

import (
	"context"

	"github.com/jackc/pgx/v5"
)

// RemoveSharedAppInTx runs the real unshare lock, count and delete inside the caller's transaction, so a
// race test can hold the unshare open. It is absent from the production build.
func RemoveSharedAppInTx(ctx context.Context, tx pgx.Tx, name, appID string) error {
	_, removeErr := removeSharedAppTx(ctx, tx, name, appID)
	return removeErr
}
