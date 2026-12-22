package registry

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/pgutil"
)

// appLookupTimeout bounds the app lookup run inside AddSharedApp's transaction, which holds two locks.
const appLookupTimeout = 3 * time.Second

// lockedDestination is the identity of a destination row locked FOR UPDATE for a share change.
type lockedDestination struct {
	id         int64
	ownerKind  string
	ownerAppID *string
}

// lockDestinationForShares row-locks the named destination FOR UPDATE (after any advisory lock the caller
// took) and returns its identity, or ErrDestinationNotFound. The share list is read by a separate statement
// after the lock is held, so it reflects every share change that committed while this one waited.
func lockDestinationForShares(ctx context.Context, tx pgx.Tx, name string) (lockedDestination, error) {
	var locked lockedDestination
	scanErr := tx.QueryRow(ctx,
		`SELECT id, owner_kind, owner_app_id FROM destinations WHERE name = $1 FOR UPDATE`, name).
		Scan(&locked.id, &locked.ownerKind, &locked.ownerAppID)
	if scanErr != nil {
		if errors.Is(scanErr, pgx.ErrNoRows) {
			return lockedDestination{}, ErrDestinationNotFound
		}
		return lockedDestination{}, pgutil.WrapDBError("lock destination", scanErr)
	}
	return locked, nil
}

// sharedAppExists reports whether destinationID is already shared with appID.
func sharedAppExists(ctx context.Context, tx pgx.Tx, destinationID int64, appID string) (bool, error) {
	var exists bool
	scanErr := tx.QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM destination_shared_apps WHERE destination_id = $1 AND app_id = $2)`,
		destinationID, appID).Scan(&exists)
	if scanErr != nil {
		return false, pgutil.WrapDBError("check shared app", scanErr)
	}
	return exists, nil
}

// loadDestinationByID reads one destination with its share list inside tx.
func loadDestinationByID(ctx context.Context, tx pgx.Tx, destinationID int64) (StoredDestination, error) {
	destination, scanErr := scanDestination(tx.QueryRow(ctx,
		`SELECT `+destinationColumns+` FROM destinations WHERE id = $1`, destinationID))
	if scanErr != nil {
		return StoredDestination{}, pgutil.WrapDBError("load destination", scanErr)
	}
	return destination, nil
}

// AddSharedApp shares the named app-owned destination with appID. Lock order: the app-level advisory lock
// first (keyed on appID, shared with app teardown), then the destination row FOR UPDATE. Checks run in the
// order the contract states: missing, operator-owned, the owner itself, already shared (a no-op success that
// skips the cap and the app lookup), the cap, then appKnown, which runs inside the transaction once both
// locks are held so a teardown of appID that committed first has already unbound it. Limit: teardown only
// unbinds, so an app that is also listed in the person-service registry still passes appKnown after its teardown
// and can receive a share; the no-share-for-a-torn-down-app guarantee holds for apps absent from that registry.
// The lookup is bounded by appLookupTimeout, and a timeout maps to ErrAppLookupUnavailable.
func (store *PGStore) AddSharedApp(
	ctx context.Context, name, appID string, appKnown func(context.Context) error,
) (StoredDestination, error) {
	var result StoredDestination
	txErr := pgutil.WithTx(ctx, store.pool, pgx.TxOptions{}, func(tx pgx.Tx) error {
		if lockErr := pgutil.LockSharedApp(ctx, tx, appID); lockErr != nil {
			return lockErr
		}
		locked, lockErr := lockDestinationForShares(ctx, tx, name)
		if lockErr != nil {
			return lockErr
		}
		if locked.ownerKind != OwnerApp {
			return ErrOperatorDestinationNotShareable
		}
		if locked.ownerAppID != nil && *locked.ownerAppID == appID {
			return ErrSharedAppIsOwner
		}
		exists, existsErr := sharedAppExists(ctx, tx, locked.id, appID)
		if existsErr != nil {
			return existsErr
		}
		if !exists {
			var shareCount int
			if countErr := tx.QueryRow(ctx,
				`SELECT count(*) FROM destination_shared_apps WHERE destination_id = $1`, locked.id).
				Scan(&shareCount); countErr != nil {
				return pgutil.WrapDBError("count shared apps", countErr)
			}
			if shareCount >= MaxSharedApps {
				return &ValidationError{Message: "too many shared apps"}
			}
			if appKnown == nil {
				return ErrAppLookupUnavailable
			}
			lookupCtx, cancelLookup := context.WithTimeout(ctx, appLookupTimeout)
			knownErr := appKnown(lookupCtx)
			lookupTimedOut := lookupCtx.Err() != nil && ctx.Err() == nil
			cancelLookup()
			if lookupTimedOut {
				return ErrAppLookupUnavailable
			}
			if knownErr != nil {
				return knownErr
			}
			if _, execErr := tx.Exec(ctx,
				`INSERT INTO destination_shared_apps (destination_id, app_id) VALUES ($1, $2)`,
				locked.id, appID); execErr != nil {
				return pgutil.WrapDBError("insert shared app", execErr)
			}
		}
		loaded, loadErr := loadDestinationByID(ctx, tx, locked.id)
		if loadErr != nil {
			return loadErr
		}
		result = loaded
		return nil
	})
	if txErr != nil {
		return StoredDestination{}, txErr
	}
	return result, nil
}

// RemoveSharedApp removes appID from the named destination's share list, in one transaction around
// removeSharedAppTx.
func (store *PGStore) RemoveSharedApp(ctx context.Context, name, appID string) (StoredDestination, error) {
	var result StoredDestination
	txErr := pgutil.WithTx(ctx, store.pool, pgx.TxOptions{}, func(tx pgx.Tx) error {
		loaded, removeErr := removeSharedAppTx(ctx, tx, name, appID)
		if removeErr != nil {
			return removeErr
		}
		result = loaded
		return nil
	})
	if txErr != nil {
		return StoredDestination{}, txErr
	}
	return result, nil
}

// removeSharedAppTx is the lock, count and delete of an unshare. It row-locks the destination FOR UPDATE,
// which conflicts with the FOR SHARE every link write (route or check create or patch) takes in
// ResolveUsableDestinationIDs, so a link either committed before this lock (and is counted) or waits and then
// finds the share gone. It returns *SharedAppInUseError while appID's checks or routes link the destination;
// messages already in flight are not counted.
func removeSharedAppTx(ctx context.Context, tx pgx.Tx, name, appID string) (StoredDestination, error) {
	locked, lockErr := lockDestinationForShares(ctx, tx, name)
	if lockErr != nil {
		return StoredDestination{}, lockErr
	}
	exists, existsErr := sharedAppExists(ctx, tx, locked.id, appID)
	if existsErr != nil {
		return StoredDestination{}, existsErr
	}
	if exists {
		var checks, routes int
		if countErr := tx.QueryRow(ctx,
			`SELECT count(*) FROM heartbeat_check_destinations l
JOIN heartbeat_checks c ON c.id = l.check_id
WHERE l.destination_id = $1 AND c.app_id = $2`, locked.id, appID).Scan(&checks); countErr != nil {
			return StoredDestination{}, pgutil.WrapDBError("count shared app checks", countErr)
		}
		if countErr := tx.QueryRow(ctx,
			`SELECT count(*) FROM route_destinations l
JOIN routes r ON r.id = l.route_id
WHERE l.destination_id = $1 AND r.app_pattern = $2`, locked.id, appID).Scan(&routes); countErr != nil {
			return StoredDestination{}, pgutil.WrapDBError("count shared app routes", countErr)
		}
		if checks > 0 || routes > 0 {
			return StoredDestination{}, &SharedAppInUseError{AppID: appID, Checks: checks, Routes: routes}
		}
		if _, execErr := tx.Exec(ctx,
			`DELETE FROM destination_shared_apps WHERE destination_id = $1 AND app_id = $2`,
			locked.id, appID); execErr != nil {
			return StoredDestination{}, pgutil.WrapDBError("delete shared app", execErr)
		}
	}
	return loadDestinationByID(ctx, tx, locked.id)
}
