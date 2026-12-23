package apprename

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/appid"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/pgutil"
)

// Moved counts the rows of each moved table. As a rename result it is the rows moved; from CountOldRows it is
// the rows still on the old id.
type Moved struct {
	Bindings             int64 `json:"bindings"`
	Keys                 int64 `json:"keys"`
	RegistrationRequests int64 `json:"registration_requests"`
	PersonalDestinations int64 `json:"personal_destinations"`
	PersonalOptIns       int64 `json:"personal_opt_ins"`
	HeartbeatChecks      int64 `json:"heartbeat_checks"`
	SharedDestinations   int64 `json:"shared_destinations"`
	Messages             int64 `json:"messages"`
}

// StoreResult is the outcome of one Rename call.
type StoreResult struct {
	Moved Moved
	// PendingDeliveries counts the old id's pending, scheduled and parked deliveries; HeldMessages its
	// still-held messages. Both are reported on a dry run and block a real run.
	PendingDeliveries int64
	HeldMessages      int64
	// Repeat is true when the old id has no rows and the new id has some: the rename already happened.
	Repeat bool
}

// Terminal delivery states mirrored from the message package (apprename does not import it). The pending
// guard counts every delivery NOT in a terminal state (pending, scheduled, parked and any future state), so
// an added state fails closed. The integration test pins the full state list.
const (
	stateDelivered = "delivered"
	stateDead      = "dead"
	stateCancelled = "cancelled"
)

// errDryRunRollback ends a dry-run transaction without committing; Rename turns it into a normal result.
var errDryRunRollback = errors.New("apprename: dry run rollback")

// reminderTables lists every reminder table (each has an app_id column). The reminders engine's data is not
// moved by a rename, so a rename refuses when the old id has rows in any of them (fail closed) and when the
// new id already has some. The integration test checks this list against information_schema so a new
// reminder table cannot be missed.
var reminderTables = []string{
	"reminder_catalogs",
	"reminder_app_settings",
	"reminder_groups",
	"reminder_group_members",
	"reminder_group_destinations",
	"reminder_items",
	"reminder_item_stages",
	"reminder_item_audience",
	"reminder_snapshots",
	"reminder_preferences",
	"reminder_preference_groups",
	"reminder_preference_types",
	"reminder_preference_items",
	"reminder_fires",
	"reminder_digest_cursors",
}

// queryRower is the read half of a pool or a transaction.
type queryRower interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

// PGStore renames an app id in the database.
type PGStore struct {
	pool *pgxpool.Pool
}

// NewPGStore builds a store over pool.
func NewPGStore(pool *pgxpool.Pool) *PGStore {
	return &PGStore{pool: pool}
}

func validateIDs(fromAppID, toAppID string) error {
	if validateErr := appid.ValidateAppID(fromAppID); validateErr != nil {
		return fmt.Errorf("%w: %v", ErrInvalidAppID, validateErr)
	}
	if validateErr := appid.ValidateAppID(toAppID); validateErr != nil {
		return fmt.Errorf("%w: %v", ErrInvalidNewAppID, validateErr)
	}
	if fromAppID == toAppID {
		return ErrSameAppID
	}
	return nil
}

// Rename moves every movable row of fromAppID to toAppID in one transaction. A dry run does the same work and
// the same checks except the pending/held guard, then rolls back, so its counts equal the real run's. Both ids
// are re-validated before the database is touched.
func (store *PGStore) Rename(ctx context.Context, fromAppID, toAppID string, dryRun bool) (StoreResult, error) {
	if validateErr := validateIDs(fromAppID, toAppID); validateErr != nil {
		return StoreResult{}, validateErr
	}
	var result StoreResult
	txErr := pgutil.WithTx(ctx, store.pool, pgx.TxOptions{}, func(tx pgx.Tx) error {
		txResult, renameErr := renameTx(ctx, tx, fromAppID, toAppID, dryRun)
		if renameErr != nil {
			return renameErr
		}
		result = txResult
		if dryRun {
			return errDryRunRollback
		}
		return nil
	})
	if txErr != nil && !errors.Is(txErr, errDryRunRollback) {
		return StoreResult{}, txErr
	}
	return result, nil
}

// CountOldRows counts the old id's rows per moved table with no locks, no guards and no writes, so it works
// even when the new id also has rows.
func (store *PGStore) CountOldRows(ctx context.Context, fromAppID string) (Moved, error) {
	if validateErr := appid.ValidateAppID(fromAppID); validateErr != nil {
		return Moved{}, fmt.Errorf("%w: %v", ErrInvalidAppID, validateErr)
	}
	return countMoved(ctx, store.pool, fromAppID)
}

// countOne runs a single-integer query.
func countOne(ctx context.Context, queryer queryRower, operation, sql string, args ...any) (int64, error) {
	var total int64
	if scanErr := queryer.QueryRow(ctx, sql, args...).Scan(&total); scanErr != nil {
		return 0, pgutil.WrapDBError(operation, scanErr)
	}
	return total, nil
}

// countMoved counts an app id's rows in every moved table (keys from app_keys).
func countMoved(ctx context.Context, queryer queryRower, appID string) (Moved, error) {
	var moved Moved
	counts := []struct {
		operation string
		sql       string
		target    *int64
	}{
		{"count bindings", `SELECT count(*) FROM app_bindings WHERE app_id = $1`, &moved.Bindings},
		{"count keys", `SELECT count(*) FROM app_keys WHERE app_id = $1`, &moved.Keys},
		{"count registration requests", `SELECT count(*) FROM app_registration_requests WHERE app_id = $1`,
			&moved.RegistrationRequests},
		{"count personal destinations", `SELECT count(*) FROM personal_destinations WHERE registered_by_app_id = $1`,
			&moved.PersonalDestinations},
		{"count personal opt-ins", `SELECT count(*) FROM personal_destination_opt_ins WHERE app_id = $1`,
			&moved.PersonalOptIns},
		{"count heartbeat checks", `SELECT count(*) FROM heartbeat_checks WHERE app_id = $1`, &moved.HeartbeatChecks},
		{"count shared destinations", `SELECT count(*) FROM destination_shared_apps WHERE app_id = $1`,
			&moved.SharedDestinations},
		{"count messages", `SELECT count(*) FROM messages WHERE app_id = $1`, &moved.Messages},
	}
	for _, count := range counts {
		total, countErr := countOne(ctx, queryer, count.operation, count.sql, appID)
		if countErr != nil {
			return Moved{}, countErr
		}
		*count.target = total
	}
	return moved, nil
}

// countOwned counts the destinations and routes an app id owns plus the routes naming it in app_pattern.
func countOwned(ctx context.Context, queryer queryRower, appID string) (int64, error) {
	return countOne(ctx, queryer, "count owned objects",
		`SELECT (SELECT count(*) FROM destinations WHERE owner_kind = 'app' AND owner_app_id = $1)
     + (SELECT count(*) FROM routes WHERE (owner_kind = 'app' AND owner_app_id = $1) OR app_pattern = $1)`, appID)
}

// countReminderRows counts an app id's rows across every reminder table.
func countReminderRows(ctx context.Context, queryer queryRower, appID string) (int64, error) {
	var total int64
	for _, table := range reminderTables {
		tableTotal, countErr := countOne(ctx, queryer, "count reminder rows in "+table,
			`SELECT count(*) FROM `+table+` WHERE app_id = $1`, appID)
		if countErr != nil {
			return 0, countErr
		}
		total += tableTotal
	}
	return total, nil
}

// lockRows takes the row locks in the contract's order, after the advisory locks.
func lockRows(ctx context.Context, tx pgx.Tx, fromAppID, toAppID string) error {
	if _, lockErr := tx.Exec(ctx,
		`SELECT app_id FROM app_bindings WHERE app_id IN ($1, $2) ORDER BY app_id FOR UPDATE`,
		fromAppID, toAppID); lockErr != nil {
		return pgutil.WrapDBError("lock app bindings", lockErr)
	}
	if _, lockErr := tx.Exec(ctx,
		`SELECT id FROM destinations
WHERE id IN (SELECT destination_id FROM destination_shared_apps WHERE app_id = $1)
ORDER BY id FOR UPDATE`, fromAppID); lockErr != nil {
		return pgutil.WrapDBError("lock shared destinations", lockErr)
	}
	if _, lockErr := tx.Exec(ctx,
		`SELECT id FROM personal_destinations pd
WHERE pd.registered_by_app_id = $1
   OR EXISTS (SELECT 1 FROM personal_destination_opt_ins oi
              WHERE oi.personal_destination_id = pd.id AND oi.app_id = $1)
ORDER BY pd.id FOR UPDATE`, fromAppID); lockErr != nil {
		return pgutil.WrapDBError("lock personal destinations", lockErr)
	}
	return nil
}

// checkRegistrarPrefix refuses when fromAppID's binding has a registrar and toAppID lacks its prefix.
func checkRegistrarPrefix(ctx context.Context, tx pgx.Tx, fromAppID, toAppID string) error {
	var prefix string
	scanErr := tx.QueryRow(ctx,
		`SELECT r.prefix FROM app_bindings b JOIN app_registrars r ON r.id = b.registrar_id WHERE b.app_id = $1`,
		fromAppID).Scan(&prefix)
	if errors.Is(scanErr, pgx.ErrNoRows) {
		return nil
	}
	if scanErr != nil {
		return pgutil.WrapDBError("load registrar prefix", scanErr)
	}
	if !strings.HasPrefix(toAppID, prefix) || len(toAppID) == len(prefix) {
		return ErrRegistrarPrefixMismatch
	}
	return nil
}

// reservedPlatformPrefix and reservedEveryoneStem mirror appidentity.ValidatePrefix and the 0014 CHECK: no registrar
// may own them, so no renamed app may land in them either.
const (
	reservedPlatformPrefix = "platform_"
	reservedEveryoneStem   = "everyone"
)

// checkReservedAppID refuses a toAppID inside a namespace the old id's registrar does not own: the reserved
// platform_ and everyone / everyone_ names, and any prefix of a registrar other than the one bound to fromAppID.
func checkReservedAppID(ctx context.Context, tx pgx.Tx, fromAppID, toAppID string) error {
	if strings.HasPrefix(toAppID, reservedPlatformPrefix) ||
		toAppID == reservedEveryoneStem || strings.HasPrefix(toAppID, reservedEveryoneStem+"_") {
		return ErrReservedAppID
	}
	rows, queryErr := tx.Query(ctx,
		`SELECT r.prefix FROM app_registrars r
WHERE NOT EXISTS (SELECT 1 FROM app_bindings b WHERE b.app_id = $1 AND b.registrar_id = r.id)
ORDER BY r.prefix`, fromAppID)
	if queryErr != nil {
		return pgutil.WrapDBError("load registrar prefixes", queryErr)
	}
	defer rows.Close()
	for rows.Next() {
		var prefix string
		if scanErr := rows.Scan(&prefix); scanErr != nil {
			return pgutil.WrapDBError("scan registrar prefix", scanErr)
		}
		if strings.HasPrefix(toAppID, prefix) {
			return ErrReservedAppID
		}
	}
	if rowsErr := rows.Err(); rowsErr != nil {
		return pgutil.WrapDBError("load registrar prefixes", rowsErr)
	}
	return nil
}

// renameTx is the body of Rename inside the caller's transaction (split out so an integration test can hold a
// rename open; see export_integration.go). The checks run in the Contract's order; the guards fail closed.
func renameTx(ctx context.Context, tx pgx.Tx, fromAppID, toAppID string, dryRun bool) (StoreResult, error) {
	if validateErr := validateIDs(fromAppID, toAppID); validateErr != nil {
		return StoreResult{}, validateErr
	}
	// Advisory locks for both ids in sorted order, so two opposite renames serialise instead of deadlocking
	// and a concurrent AddSharedApp (keyed on one id) either commits first or waits and re-checks.
	lockFirst, lockSecond := fromAppID, toAppID
	if lockSecond < lockFirst {
		lockFirst, lockSecond = lockSecond, lockFirst
	}
	for _, lockID := range []string{lockFirst, lockSecond} {
		if lockErr := pgutil.LockSharedApp(ctx, tx, lockID); lockErr != nil {
			return StoreResult{}, lockErr
		}
	}
	if lockErr := lockRows(ctx, tx, fromAppID, toAppID); lockErr != nil {
		return StoreResult{}, lockErr
	}

	oldRows, countErr := countMoved(ctx, tx, fromAppID)
	if countErr != nil {
		return StoreResult{}, countErr
	}
	newRows, countErr := countMoved(ctx, tx, toAppID)
	if countErr != nil {
		return StoreResult{}, countErr
	}
	oldOwned, countErr := countOwned(ctx, tx, fromAppID)
	if countErr != nil {
		return StoreResult{}, countErr
	}
	newOwned, countErr := countOwned(ctx, tx, toAppID)
	if countErr != nil {
		return StoreResult{}, countErr
	}
	oldReminders, countErr := countReminderRows(ctx, tx, fromAppID)
	if countErr != nil {
		return StoreResult{}, countErr
	}
	newReminders, countErr := countReminderRows(ctx, tx, toAppID)
	if countErr != nil {
		return StoreResult{}, countErr
	}

	// Reminder data is not moved: leaving it behind would orphan it, so refuse (fail closed).
	if oldReminders > 0 {
		return StoreResult{}, ErrOwnedObjects
	}
	if oldRows == (Moved{}) {
		if newRows != (Moved{}) {
			if oldOwned > 0 {
				return StoreResult{}, ErrOwnedObjects
			}
			return StoreResult{Repeat: true}, nil
		}
		return StoreResult{}, ErrNotFound
	}
	if oldOwned > 0 {
		return StoreResult{}, ErrOwnedObjects
	}
	if newRows != (Moved{}) || newOwned > 0 || newReminders > 0 {
		return StoreResult{}, ErrTargetInUse
	}
	if reservedErr := checkReservedAppID(ctx, tx, fromAppID, toAppID); reservedErr != nil {
		return StoreResult{}, reservedErr
	}
	if prefixErr := checkRegistrarPrefix(ctx, tx, fromAppID, toAppID); prefixErr != nil {
		return StoreResult{}, prefixErr
	}

	pending, countErr := countOne(ctx, tx, "count pending deliveries",
		`SELECT count(*) FROM message_deliveries d JOIN messages m ON m.id = d.message_id
WHERE m.app_id = $1 AND d.state NOT IN ($2, $3, $4)`, fromAppID, stateDelivered, stateDead, stateCancelled)
	if countErr != nil {
		return StoreResult{}, countErr
	}
	held, countErr := countOne(ctx, tx, "count held messages",
		`SELECT count(*) FROM messages m WHERE m.app_id = $1 AND m.held_at IS NOT NULL`, fromAppID)
	if countErr != nil {
		return StoreResult{}, countErr
	}
	if !dryRun && (pending > 0 || held > 0) {
		return StoreResult{}, ErrPendingDeliveries
	}

	moved, updateErr := applyUpdates(ctx, tx, fromAppID, toAppID)
	if updateErr != nil {
		return StoreResult{}, updateErr
	}
	// keys follow the binding through the ON UPDATE CASCADE foreign key, so their count is the pre-count.
	moved.Keys = oldRows.Keys
	return StoreResult{Moved: moved, PendingDeliveries: pending, HeldMessages: held}, nil
}

// applyUpdates runs the Contract's updates in table order and returns RowsAffected per table (Keys unset).
// The heartbeat update is one statement because of the owner_app_id = app_id CHECK.
func applyUpdates(ctx context.Context, tx pgx.Tx, fromAppID, toAppID string) (Moved, error) {
	var moved Moved
	updates := []struct {
		operation string
		sql       string
		target    *int64
	}{
		{"move bindings", `UPDATE app_bindings SET app_id = $2 WHERE app_id = $1`, &moved.Bindings},
		{"move registration requests", `UPDATE app_registration_requests SET app_id = $2 WHERE app_id = $1`,
			&moved.RegistrationRequests},
		{"move personal destinations",
			`UPDATE personal_destinations SET registered_by_app_id = $2 WHERE registered_by_app_id = $1`,
			&moved.PersonalDestinations},
		{"move personal opt-ins", `UPDATE personal_destination_opt_ins SET app_id = $2 WHERE app_id = $1`,
			&moved.PersonalOptIns},
		{"move heartbeat checks",
			`UPDATE heartbeat_checks SET app_id = $2,
  owner_app_id = CASE WHEN owner_app_id IS NULL THEN NULL ELSE $2 END WHERE app_id = $1`,
			&moved.HeartbeatChecks},
		{"move shared destinations", `UPDATE destination_shared_apps SET app_id = $2 WHERE app_id = $1`,
			&moved.SharedDestinations},
		{"move messages", `UPDATE messages SET app_id = $2 WHERE app_id = $1`, &moved.Messages},
	}
	for _, update := range updates {
		tag, execErr := tx.Exec(ctx, update.sql, fromAppID, toAppID)
		if execErr != nil {
			return Moved{}, pgutil.WrapDBError(update.operation, execErr)
		}
		*update.target = tag.RowsAffected()
	}
	return moved, nil
}
