package appteardown

import (
	"context"
	"slices"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/appid"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/pgutil"
)

// Deleted counts the rows DeleteOwnedObjects removed, by kind.
type Deleted struct {
	Checks       int64 `json:"checks"`
	Routes       int64 `json:"routes"`
	Destinations int64 `json:"destinations"`
	// OrphanedRoutes and OrphanedChecks count the surviving routes and checks (any owner) that lost their
	// last destination link: a link to one of the app's destinations, or a link from one of the app's own
	// checks or routes to another app's shared destination. They survive, but deliver nowhere until the
	// operator re-links them. A route or check hit by both link deletions is counted once.
	OrphanedRoutes int64 `json:"orphaned_routes"`
	OrphanedChecks int64 `json:"orphaned_checks"`
	// HeldMessages counts the app's held messages (held_at IS NOT NULL) the cascade deleted.
	HeldMessages int64 `json:"held_messages"`
	// PersonalOptIns counts the app's personal destination opt-ins removed. PersonalDestinations counts
	// the personal destinations deleted: the ones only this app used plus any rows orphaned earlier by a
	// previously torn-down registrar that this teardown left with no opt-in.
	PersonalOptIns       int64 `json:"personal_opt_ins"`
	PersonalDestinations int64 `json:"personal_destinations"`
	// DeadLetteredParked counts the app's parked deliveries failed as destination_deleted before their
	// destinations were deleted.
	DeadLetteredParked int64 `json:"dead_lettered_parked"`
	// RemovedShares counts the destination_shared_apps rows naming the app as a grantee that were deleted.
	// Shares on the app's own destinations go with those rows (cascade) and are not counted.
	RemovedShares int64 `json:"removed_shares"`
	// ReminderRows counts the rows deleted across every reminder table for the app.
	ReminderRows int64 `json:"reminder_rows"`
}

// Literals mirrored from the message package (appteardown does not import it): the dead reason and the
// terminal attempt text of a destination_deleted dead-letter.
const (
	deadReasonDestinationDeleted  = "destination_deleted"
	attemptTextDestinationDeleted = "destination no longer exists"
)

// deadLetterParkedDeliveries dead-letters every parked delivery targeting one of the app's destinations as
// destination_deleted, with one terminal attempt row each (attempt_number is the post-update attempt_count),
// in the caller's transaction, and returns how many it failed. The destinations are already locked.
func deadLetterParkedDeliveries(ctx context.Context, tx pgx.Tx, appID string) (int64, error) {
	var count int64
	scanErr := tx.QueryRow(ctx,
		`WITH dead AS (
  UPDATE message_deliveries
  SET state = 'dead', dead_reason = $2, updated_at = now(), attempt_count = attempt_count + 1
  WHERE state = 'parked' AND destination_id IN
    (SELECT id FROM destinations WHERE owner_kind = 'app' AND owner_app_id = $1)
  RETURNING id, attempt_count),
attempts AS (
  INSERT INTO delivery_attempts
    (delivery_id, attempt_number, outcome, status_code, latency_ms, error, response_snippet, started_at)
  SELECT id, attempt_count, 'terminal', NULL, 0, $3, NULL, now() FROM dead
  RETURNING 1)
SELECT count(*) FROM dead`,
		appID, deadReasonDestinationDeleted, attemptTextDestinationDeleted).Scan(&count)
	if scanErr != nil {
		return 0, pgutil.WrapDBError("dead-letter app parked deliveries", scanErr)
	}
	return count, nil
}

// PGStore deletes the delivery objects an app owns.
type PGStore struct {
	pool *pgxpool.Pool
}

// NewPGStore builds a store over pool.
func NewPGStore(pool *pgxpool.Pool) *PGStore {
	return &PGStore{pool: pool}
}

// DeleteOwnedObjects removes, in one transaction, every check, route and destination owned by appID
// (owner_kind = 'app' AND owner_app_id = appID). Operator-owned and other apps' rows are untouched.
//
// Order matters: destination_id is ON DELETE RESTRICT on both link tables and on
// reminder_group_destinations, so the checks and routes go first, then every link row that still points at
// one of the app's destinations (including links from an operator-owned route or check), then the app's
// reminder rows, then the destinations themselves.
//
// Concurrency: the transaction runs at READ COMMITTED. If an admin inserts a new link to one of the app's
// destinations (or a concurrent reminder group-destination insert references one) between those deletes
// and the destination delete, the RESTRICT foreign key (23503) fails the transaction: nothing is deleted,
// the caller sees a 503, and repeating the call is safe.
//
// Held messages: the app's rows with held_at IS NOT NULL are deleted first, on the same transaction handle
// as every other delete here (a single pgutil.WithTx call, no separate pool call), so a later error in the
// transaction rolls the held delete back too. Only held_at IS NOT NULL rows are removed: cancelled-held
// rows (held_at cleared) and release-failed rows of the app are deliberately left and age out through the
// normal retention sweep; they are inert since nothing releases them. A new hold after teardown is not
// accepted, because Deprovision unbinds the app and its keys are gone before this runs, so requireAppKey
// rejects the key with 401. The only window is while the upstream phase runs; a hold created then is
// removed here, and a repeated teardown clears anything later.
//
// An invalid app id is rejected before the database is touched (second line of defense; the handler
// validates first).
func (store *PGStore) DeleteOwnedObjects(ctx context.Context, appID string) (Deleted, error) {
	if validateErr := appid.ValidateAppID(appID); validateErr != nil {
		return Deleted{}, validateErr
	}
	var deleted Deleted
	txErr := pgutil.WithTx(ctx, store.pool, pgx.TxOptions{}, func(tx pgx.Tx) error {
		result, deleteErr := deleteOwnedObjectsTx(ctx, tx, appID)
		if deleteErr != nil {
			return deleteErr
		}
		deleted = result
		return nil
	})
	if txErr != nil {
		return Deleted{}, txErr
	}
	return deleted, nil
}

// deleteOwnedObjectsTx is the body of DeleteOwnedObjects inside the caller's transaction (split out so an
// integration test can hold a teardown open; see export_integration.go).
func deleteOwnedObjectsTx(ctx context.Context, tx pgx.Tx, appID string) (Deleted, error) {
	// Lock order: the app-level advisory lock first (the same lock AddSharedApp takes, keyed on this app), so
	// an AddSharedApp(D, appID) either commits before this teardown (its share is deleted below) or waits and
	// then fails its in-transaction app lookup because the app is already unbound. Then the destination rows.
	if lockErr := pgutil.LockSharedApp(ctx, tx, appID); lockErr != nil {
		return Deleted{}, lockErr
	}
	// Every destination the app owns OR that is shared with it, ordered by id and locked before any delete,
	// so a concurrent ParkDelivery (FOR SHARE on its destination) or a share-aware link create (FOR SHARE in
	// ResolveUsableDestinationIDs) either commits first (seen by the deletes and counts below) or finds the
	// destination gone or the share gone. No delivery lock is ever taken ahead of a destination lock.
	if _, lockErr := tx.Exec(ctx,
		`SELECT id FROM destinations
WHERE (owner_kind = 'app' AND owner_app_id = $1)
   OR id IN (SELECT destination_id FROM destination_shared_apps WHERE app_id = $1)
ORDER BY id FOR UPDATE`,
		appID); lockErr != nil {
		return Deleted{}, pgutil.WrapDBError("lock app destinations", lockErr)
	}
	heldTag, execErr := tx.Exec(ctx,
		`DELETE FROM messages WHERE app_id = $1 AND held_at IS NOT NULL`, appID)
	if execErr != nil {
		return Deleted{}, pgutil.WrapDBError("delete app held messages", execErr)
	}
	checkTag, execErr := tx.Exec(ctx,
		`DELETE FROM heartbeat_checks WHERE owner_kind = 'app' AND owner_app_id = $1`, appID)
	if execErr != nil {
		return Deleted{}, pgutil.WrapDBError("delete app checks", execErr)
	}
	routeTag, execErr := tx.Exec(ctx,
		`DELETE FROM routes WHERE owner_kind = 'app' AND owner_app_id = $1`, appID)
	if execErr != nil {
		return Deleted{}, pgutil.WrapDBError("delete app routes", execErr)
	}
	orphanedRoutes, orphanErr := deleteLinksCountOrphans(ctx, tx, linkTable{
		links: "route_destinations", linkColumn: "route_id", owners: "routes", appColumn: "app_pattern",
	}, appID)
	if orphanErr != nil {
		return Deleted{}, pgutil.WrapDBError("delete route links to app destinations", orphanErr)
	}
	orphanedChecks, orphanErr := deleteLinksCountOrphans(ctx, tx, linkTable{
		links: "heartbeat_check_destinations", linkColumn: "check_id", owners: "heartbeat_checks", appColumn: "app_id",
	}, appID)
	if orphanErr != nil {
		return Deleted{}, pgutil.WrapDBError("delete check links to app destinations", orphanErr)
	}
	deadLetteredParked, parkedErr := deadLetterParkedDeliveries(ctx, tx, appID)
	if parkedErr != nil {
		return Deleted{}, parkedErr
	}
	shareTag, execErr := tx.Exec(ctx, `DELETE FROM destination_shared_apps WHERE app_id = $1`, appID)
	if execErr != nil {
		return Deleted{}, pgutil.WrapDBError("delete app shares", execErr)
	}
	reminderRows, reminderErr := deleteReminderRows(ctx, tx, appID)
	if reminderErr != nil {
		return Deleted{}, reminderErr
	}
	destinationTag, execErr := tx.Exec(ctx,
		`DELETE FROM destinations WHERE owner_kind = 'app' AND owner_app_id = $1`, appID)
	if execErr != nil {
		return Deleted{}, pgutil.WrapDBError("delete app destinations", execErr)
	}
	personalOptIns, personalDestinations, personalErr := deletePersonalObjects(ctx, tx, appID)
	if personalErr != nil {
		return Deleted{}, personalErr
	}
	return Deleted{
		Checks: checkTag.RowsAffected(), Routes: routeTag.RowsAffected(), Destinations: destinationTag.RowsAffected(),
		OrphanedRoutes: orphanedRoutes, OrphanedChecks: orphanedChecks,
		HeldMessages:         heldTag.RowsAffected(),
		PersonalOptIns:       personalOptIns,
		PersonalDestinations: personalDestinations,
		DeadLetteredParked:   deadLetteredParked,
		RemovedShares:        shareTag.RowsAffected(),
		ReminderRows:         reminderRows,
	}, nil
}

// reminderTables lists every reminder table, children before parents, so each delete is valid under the
// foreign keys (all deletes are by app_id; the cascade FKs would also cover the children, but the explicit
// order keeps the per-table counts honest). appteardown imports no store packages, so the list is local;
// the integration test checks it against information_schema so a new reminder table cannot be missed.
var reminderTables = []string{
	"reminder_group_destinations",
	"reminder_group_members",
	"reminder_item_stages",
	"reminder_item_audience",
	"reminder_items",
	"reminder_groups",
	"reminder_preference_items",
	"reminder_preference_types",
	"reminder_preference_groups",
	"reminder_preferences",
	"reminder_snapshots",
	"reminder_fires",
	"reminder_digest_cursors",
	"reminder_app_settings",
	"reminder_catalogs",
}

// deleteReminderRows deletes the app's rows from every reminder table in the caller's transaction and
// returns the total. It must run before the app-owned destinations are deleted (RESTRICT FK from
// reminder_group_destinations).
func deleteReminderRows(ctx context.Context, tx pgx.Tx, appID string) (int64, error) {
	var total int64
	for _, table := range reminderTables {
		tag, execErr := tx.Exec(ctx, `DELETE FROM `+table+` WHERE app_id = $1`, appID)
		if execErr != nil {
			return 0, pgutil.WrapDBError("delete app reminder rows from "+table, execErr)
		}
		total += tag.RowsAffected()
	}
	return total, nil
}

// deletePersonalObjects removes the app's personal destination footprint inside the teardown transaction.
// Lock-first (the plan's Reap serialisation rule): the rows holding the app's opt-ins, the rows the app
// registered and every registrar-removed row are locked FOR UPDATE in ascending id order before any opt-in
// is deleted, so a concurrent opt-in PUT (which holds FOR SHARE on its row) either commits first and is seen
// by the re-checks below, or finds the row gone. Then: delete the app's opt-ins; delete the rows it
// registered that now have no opt-ins; mark the rest it registered registrar-removed; finally delete every
// registrar-removed row with no opt-ins (rows orphaned earlier whose last opt-in was this app's). Each
// delete is its own statement, so it re-checks "no opt-ins" against the then-current state.
func deletePersonalObjects(ctx context.Context, tx pgx.Tx, appID string) (optIns int64, destinations int64, err error) {
	if _, lockErr := tx.Exec(ctx,
		`SELECT id FROM personal_destinations pd
WHERE pd.registered_by_app_id = $1 OR pd.registrar_removed_at IS NOT NULL
   OR EXISTS (SELECT 1 FROM personal_destination_opt_ins oi
              WHERE oi.personal_destination_id = pd.id AND oi.app_id = $1)
ORDER BY pd.id FOR UPDATE`, appID); lockErr != nil {
		return 0, 0, pgutil.WrapDBError("lock app personal destinations", lockErr)
	}
	optInTag, execErr := tx.Exec(ctx, `DELETE FROM personal_destination_opt_ins WHERE app_id = $1`, appID)
	if execErr != nil {
		return 0, 0, pgutil.WrapDBError("delete app personal opt-ins", execErr)
	}
	ownedTag, execErr := tx.Exec(ctx,
		`DELETE FROM personal_destinations pd WHERE pd.registered_by_app_id = $1
  AND NOT EXISTS (SELECT 1 FROM personal_destination_opt_ins oi WHERE oi.personal_destination_id = pd.id)`, appID)
	if execErr != nil {
		return 0, 0, pgutil.WrapDBError("delete app personal destinations", execErr)
	}
	// The rows are already locked in id order above, so this UPDATE acquires no new lock.
	if _, execErr = tx.Exec(ctx,
		`UPDATE personal_destinations SET registrar_removed_at = now()
WHERE registered_by_app_id = $1 AND registrar_removed_at IS NULL`, appID); execErr != nil {
		return 0, 0, pgutil.WrapDBError("mark personal destinations registrar-removed", execErr)
	}
	orphanTag, execErr := tx.Exec(ctx,
		`DELETE FROM personal_destinations pd WHERE pd.registrar_removed_at IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM personal_destination_opt_ins oi WHERE oi.personal_destination_id = pd.id)`)
	if execErr != nil {
		return 0, 0, pgutil.WrapDBError("delete orphaned personal destinations", execErr)
	}
	return optInTag.RowsAffected(), ownedTag.RowsAffected() + orphanTag.RowsAffected(), nil
}

// linkTable names a link table, its owner-id column, the owner table and the owner table's app column (the
// app id a check or route acts for). The values are package-local constants, never caller input, so they are
// safe to splice into SQL.
type linkTable struct {
	links      string
	linkColumn string
	owners     string
	appColumn  string
}

// deleteLinksCountOrphans runs both link deletions first, collecting the affected route or check ids from
// each: links pointing at one of appID's destinations (from any owner), and links from the surviving checks
// or routes acting for appID to another app's destination (usable only through a share). One count over the
// union of those ids then reports every surviving owner (any owner_kind) left with no link at all, so an
// owner hit by both deletions is counted once.
func deleteLinksCountOrphans(ctx context.Context, tx pgx.Tx, table linkTable, appID string) (int64, error) {
	towardApp, deleteErr := deleteLinksReturningOwners(ctx, tx,
		`DELETE FROM `+table.links+` WHERE destination_id IN
  (SELECT id FROM destinations WHERE owner_kind = 'app' AND owner_app_id = $1)
  RETURNING `+table.linkColumn, appID)
	if deleteErr != nil {
		return 0, deleteErr
	}
	fromApp, deleteErr := deleteLinksReturningOwners(ctx, tx,
		`DELETE FROM `+table.links+` AS link WHERE link.`+table.linkColumn+` IN
  (SELECT id FROM `+table.owners+` WHERE `+table.appColumn+` = $1)
  AND link.destination_id IN
  (SELECT id FROM destinations WHERE owner_kind = 'app' AND owner_app_id <> $1)
  RETURNING link.`+table.linkColumn, appID)
	if deleteErr != nil {
		return 0, deleteErr
	}
	affectedIDs := slices.Concat(towardApp, fromApp)
	if len(affectedIDs) == 0 {
		return 0, nil
	}
	var orphaned int64
	scanErr := tx.QueryRow(ctx,
		`SELECT count(*) FROM `+table.owners+` AS owner
WHERE owner.id = ANY($1)
  AND NOT EXISTS (SELECT 1 FROM `+table.links+` AS link WHERE link.`+table.linkColumn+` = owner.id)`,
		affectedIDs).Scan(&orphaned)
	return orphaned, scanErr
}

// deleteLinksReturningOwners runs a link DELETE ... RETURNING <owner id> and collects the ids.
func deleteLinksReturningOwners(ctx context.Context, tx pgx.Tx, statement, appID string) ([]int64, error) {
	rows, queryErr := tx.Query(ctx, statement, appID)
	if queryErr != nil {
		return nil, queryErr
	}
	return pgx.CollectRows(rows, pgx.RowTo[int64])
}
