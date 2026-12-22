//go:build integration

package appteardown

import (
	"context"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/pgtest"
)

func execSQL(ctx context.Context, testInstance *testing.T, pool *pgxpool.Pool, sql string, args ...any) {
	testInstance.Helper()
	if _, err := pool.Exec(ctx, sql, args...); err != nil {
		testInstance.Fatalf("exec %q: %v", sql, err)
	}
}

func insertDestination(ctx context.Context, testInstance *testing.T, pool *pgxpool.Pool, name, ownerApp string) int64 {
	testInstance.Helper()
	var id int64
	var err error
	if ownerApp == "" {
		err = pool.QueryRow(ctx,
			`INSERT INTO destinations (name, type, sealed_secrets) VALUES ($1, 'webhook', '\x00') RETURNING id`,
			name).Scan(&id)
	} else {
		err = pool.QueryRow(ctx,
			`INSERT INTO destinations (name, type, sealed_secrets, owner_kind, owner_app_id)
VALUES ($1, 'webhook', '\x00', 'app', $2) RETURNING id`, name, ownerApp).Scan(&id)
	}
	if err != nil {
		testInstance.Fatalf("insert destination %s: %v", name, err)
	}
	return id
}

func insertRoute(ctx context.Context, testInstance *testing.T, pool *pgxpool.Pool, pattern, channel, ownerApp string) int64 {
	testInstance.Helper()
	var id int64
	var err error
	if ownerApp == "" {
		err = pool.QueryRow(ctx,
			`INSERT INTO routes (app_pattern, channel_pattern) VALUES ($1, $2) RETURNING id`, pattern, channel).Scan(&id)
	} else {
		err = pool.QueryRow(ctx,
			`INSERT INTO routes (app_pattern, channel_pattern, owner_kind, owner_app_id)
VALUES ($1, $2, 'app', $3) RETURNING id`, pattern, channel, ownerApp).Scan(&id)
	}
	if err != nil {
		testInstance.Fatalf("insert route: %v", err)
	}
	return id
}

func insertCheck(ctx context.Context, testInstance *testing.T, pool *pgxpool.Pool, appID, name, ownerApp string) int64 {
	testInstance.Helper()
	var id int64
	var err error
	if ownerApp == "" {
		err = pool.QueryRow(ctx,
			`INSERT INTO heartbeat_checks (app_id, name, period_seconds, grace_seconds, anchor_at)
VALUES ($1, $2, 300, 300, now()) RETURNING id`, appID, name).Scan(&id)
	} else {
		err = pool.QueryRow(ctx,
			`INSERT INTO heartbeat_checks (app_id, name, period_seconds, grace_seconds, anchor_at, owner_kind, owner_app_id)
VALUES ($1, $2, 300, 300, now(), 'app', $3) RETURNING id`, appID, name, ownerApp).Scan(&id)
	}
	if err != nil {
		testInstance.Fatalf("insert check: %v", err)
	}
	return id
}

func count(ctx context.Context, testInstance *testing.T, pool *pgxpool.Pool, query string, args ...any) int {
	testInstance.Helper()
	var total int
	if err := pool.QueryRow(ctx, query, args...).Scan(&total); err != nil {
		testInstance.Fatalf("count %q: %v", query, err)
	}
	return total
}

func TestDeleteOwnedObjectsRemovesOnlyTheAppsRows(testInstance *testing.T) {
	ctx := context.Background()
	pool := pgtest.IsolatedPool(ctx, testInstance)
	store := NewPGStore(pool)

	// The app being removed: a destination, a route, a check, and links between them.
	appDestination := insertDestination(ctx, testInstance, pool, "urls4irl_hook", "urls4irl")
	appRoute := insertRoute(ctx, testInstance, pool, "urls4irl", "*", "urls4irl")
	appCheck := insertCheck(ctx, testInstance, pool, "urls4irl", "nightly", "urls4irl")
	execSQL(ctx, testInstance, pool, `INSERT INTO route_destinations VALUES ($1, $2)`, appRoute, appDestination)
	execSQL(ctx, testInstance, pool, `INSERT INTO heartbeat_check_destinations VALUES ($1, $2)`, appCheck, appDestination)

	// An operator route and check linked to the app's destination: they survive, minus the link.
	operatorRoute := insertRoute(ctx, testInstance, pool, "urls4irl", "alerts", "")
	operatorCheck := insertCheck(ctx, testInstance, pool, "urls4irl", "operator_check", "")
	execSQL(ctx, testInstance, pool, `INSERT INTO route_destinations VALUES ($1, $2)`, operatorRoute, appDestination)
	execSQL(ctx, testInstance, pool, `INSERT INTO heartbeat_check_destinations VALUES ($1, $2)`, operatorCheck, appDestination)

	// Another app's and the operator's objects, untouched.
	otherDestination := insertDestination(ctx, testInstance, pool, "chores4irl_hook", "chores4irl")
	otherRoute := insertRoute(ctx, testInstance, pool, "chores4irl", "*", "chores4irl")
	otherCheck := insertCheck(ctx, testInstance, pool, "chores4irl", "nightly", "chores4irl")
	operatorDestination := insertDestination(ctx, testInstance, pool, "ops_hook", "")
	execSQL(ctx, testInstance, pool, `INSERT INTO route_destinations VALUES ($1, $2)`, otherRoute, otherDestination)
	execSQL(ctx, testInstance, pool, `INSERT INTO route_destinations VALUES ($1, $2)`, operatorRoute, operatorDestination)

	// A delivery to the app's destination: the log row survives with destination_id NULL.
	var messageID string
	if err := pool.QueryRow(ctx,
		`INSERT INTO messages (app_id, channel, idempotency_key, payload) VALUES ('urls4irl', 'alerts', 'k1', '{}') RETURNING id`,
	).Scan(&messageID); err != nil {
		testInstance.Fatalf("insert message: %v", err)
	}
	execSQL(ctx, testInstance, pool,
		`INSERT INTO message_deliveries (message_id, destination_id, destination_name, destination_type)
VALUES ($1, $2, 'urls4irl_hook', 'webhook')`, messageID, appDestination)

	deleted, err := store.DeleteOwnedObjects(ctx, "urls4irl")
	if err != nil {
		testInstance.Fatalf("DeleteOwnedObjects: %v", err)
	}
	// The operator check lost its only link (orphaned); the operator route keeps its other link.
	if deleted != (Deleted{Checks: 1, Routes: 1, Destinations: 1, OrphanedRoutes: 0, OrphanedChecks: 1}) {
		testInstance.Fatalf("deleted = %+v, want 1/1/1 with 0 orphaned routes and 1 orphaned check", deleted)
	}

	if got := count(ctx, testInstance, pool, `SELECT count(*) FROM destinations WHERE owner_app_id = 'urls4irl'`); got != 0 {
		testInstance.Fatalf("app destinations left = %d", got)
	}
	if got := count(ctx, testInstance, pool, `SELECT count(*) FROM routes WHERE id = $1`, operatorRoute); got != 1 {
		testInstance.Fatalf("operator route survived = %d, want 1", got)
	}
	if got := count(ctx, testInstance, pool, `SELECT count(*) FROM heartbeat_checks WHERE id = $1`, operatorCheck); got != 1 {
		testInstance.Fatalf("operator check survived = %d, want 1", got)
	}
	if got := count(ctx, testInstance, pool,
		`SELECT count(*) FROM route_destinations WHERE route_id = $1`, operatorRoute); got != 1 {
		testInstance.Fatalf("operator route links = %d, want only its link to the operator destination", got)
	}
	if got := count(ctx, testInstance, pool,
		`SELECT count(*) FROM heartbeat_check_destinations WHERE check_id = $1`, operatorCheck); got != 0 {
		testInstance.Fatalf("operator check links = %d, want the app-destination link removed", got)
	}
	survivors := []struct {
		table string
		id    int64
	}{
		{"destinations", otherDestination}, {"routes", otherRoute},
		{"heartbeat_checks", otherCheck}, {"destinations", operatorDestination},
	}
	for _, survivor := range survivors {
		if got := count(ctx, testInstance, pool, `SELECT count(*) FROM `+survivor.table+` WHERE id = $1`, survivor.id); got != 1 {
			testInstance.Fatalf("%s id %d should survive, count = %d", survivor.table, survivor.id, got)
		}
	}
	if got := count(ctx, testInstance, pool,
		`SELECT count(*) FROM message_deliveries WHERE destination_id IS NULL AND destination_name = 'urls4irl_hook'`); got != 1 {
		testInstance.Fatalf("delivery rows with NULL destination_id = %d, want 1", got)
	}

	// Repeating is a no-op, not an error.
	again, repeatErr := store.DeleteOwnedObjects(ctx, "urls4irl")
	if repeatErr != nil || again != (Deleted{}) {
		testInstance.Fatalf("repeat = %+v, %v, want zero counts", again, repeatErr)
	}
}

func TestDeleteOwnedObjectsRemovesOnlyTheAppsHeldMessages(testInstance *testing.T) {
	ctx := context.Background()
	pool := pgtest.IsolatedPool(ctx, testInstance)
	store := NewPGStore(pool)

	// Held message of the torn-down app: removed and counted.
	execSQL(ctx, testInstance, pool,
		`INSERT INTO messages (app_id, channel, idempotency_key, payload, held_at) VALUES ('urls4irl', 'alerts', 'held1', '{}', now())`)
	// Another app's held message survives.
	execSQL(ctx, testInstance, pool,
		`INSERT INTO messages (app_id, channel, idempotency_key, payload, held_at) VALUES ('chores4irl', 'alerts', 'held2', '{}', now())`)
	// A released (non-held) message of the torn-down app is not touched.
	execSQL(ctx, testInstance, pool,
		`INSERT INTO messages (app_id, channel, idempotency_key, payload, released_at) VALUES ('urls4irl', 'alerts', 'released1', '{}', now())`)
	// A cancelled-held row (held_at cleared) is deliberately left to retention, so the count excludes it.
	execSQL(ctx, testInstance, pool,
		`INSERT INTO messages (app_id, channel, idempotency_key, payload, cancelled_at, held_cancelled_at)
VALUES ('urls4irl', 'alerts', 'cancelled1', '{}', now(), now())`)

	// A release-failed row is likewise left to retention.
	execSQL(ctx, testInstance, pool,
		`INSERT INTO messages (app_id, channel, idempotency_key, payload, release_failed_at, release_failed_reason)
VALUES ('urls4irl', 'alerts', 'failed1', '{}', now(), 'release_invalid')`)

	deleted, err := store.DeleteOwnedObjects(ctx, "urls4irl")
	if err != nil {
		testInstance.Fatalf("DeleteOwnedObjects: %v", err)
	}
	if deleted.HeldMessages != 1 {
		testInstance.Fatalf("HeldMessages = %d, want 1 (cancelled-held rows are not counted)", deleted.HeldMessages)
	}
	if got := count(ctx, testInstance, pool, `SELECT count(*) FROM messages WHERE app_id = 'urls4irl' AND held_at IS NOT NULL`); got != 0 {
		testInstance.Fatalf("torn-down app held messages left = %d", got)
	}
	if got := count(ctx, testInstance, pool, `SELECT count(*) FROM messages WHERE app_id = 'chores4irl' AND held_at IS NOT NULL`); got != 1 {
		testInstance.Fatalf("other app held messages = %d, want 1", got)
	}
	if got := count(ctx, testInstance, pool, `SELECT count(*) FROM messages WHERE app_id = 'urls4irl'`); got != 3 {
		testInstance.Fatalf("torn-down app remaining messages = %d, want the released, cancelled-held and release-failed rows", got)
	}

	again, repeatErr := store.DeleteOwnedObjects(ctx, "urls4irl")
	if repeatErr != nil || again != (Deleted{}) || again.HeldMessages != 0 {
		testInstance.Fatalf("repeat = %+v, %v, want zero counts", again, repeatErr)
	}
}

func TestDeleteOwnedObjectsRejectsInvalidAppIDs(testInstance *testing.T) {
	ctx := context.Background()
	store := NewPGStore(pgtest.IsolatedPool(ctx, testInstance))

	for _, appID := range []string{"", "Bad-App", "_platform", "x y"} {
		if _, err := store.DeleteOwnedObjects(ctx, appID); err == nil {
			testInstance.Fatalf("app %q: want an error", appID)
		}
	}
}

func TestDeleteOwnedObjectsCountsAnOwnerHitByBothLinkDeletionsOnce(testInstance *testing.T) {
	ctx := context.Background()
	pool := pgtest.IsolatedPool(ctx, testInstance)
	store := NewPGStore(pool)

	// One operator check links a destination owned by urls4irl and one shared with urls4irl: deleting the
	// owned destination and unlinking the shared one both touch it.
	owned := insertDestination(ctx, testInstance, pool, "urls4irl_hook", "urls4irl")
	foreign := insertDestination(ctx, testInstance, pool, "chores4irl_hook", "chores4irl")
	execSQL(ctx, testInstance, pool, `INSERT INTO destination_shared_apps VALUES ($1, 'urls4irl')`, foreign)
	check := insertCheck(ctx, testInstance, pool, "urls4irl", "nightly", "")
	execSQL(ctx, testInstance, pool, `INSERT INTO heartbeat_check_destinations VALUES ($1, $2)`, check, owned)
	execSQL(ctx, testInstance, pool, `INSERT INTO heartbeat_check_destinations VALUES ($1, $2)`, check, foreign)

	deleted, err := store.DeleteOwnedObjects(ctx, "urls4irl")
	if err != nil {
		testInstance.Fatalf("DeleteOwnedObjects: %v", err)
	}
	if deleted.Destinations != 1 || deleted.RemovedShares != 1 || deleted.OrphanedChecks != 1 {
		testInstance.Fatalf("deleted = %+v, want 1 destination, 1 removed share and the check orphaned once", deleted)
	}
	if got := count(ctx, testInstance, pool,
		`SELECT count(*) FROM heartbeat_check_destinations WHERE check_id = $1`, check); got != 0 {
		testInstance.Fatalf("check links left = %d, want 0", got)
	}
}

func TestDeleteOwnedObjectsUnlinksAGranteeCheckFromAGrantedDestination(testInstance *testing.T) {
	ctx := context.Background()
	pool := pgtest.IsolatedPool(ctx, testInstance)
	store := NewPGStore(pool)

	// An operator check with app_id = urls4irl whose only destination is chores4irl's, shared with
	// urls4irl: the grantee's teardown drops the grant and the check's link, and counts the check.
	foreign := insertDestination(ctx, testInstance, pool, "chores4irl_hook", "chores4irl")
	execSQL(ctx, testInstance, pool, `INSERT INTO destination_shared_apps VALUES ($1, 'urls4irl')`, foreign)
	granteeCheck := insertCheck(ctx, testInstance, pool, "urls4irl", "nightly", "")
	execSQL(ctx, testInstance, pool, `INSERT INTO heartbeat_check_destinations VALUES ($1, $2)`, granteeCheck, foreign)
	ownerCheck := insertCheck(ctx, testInstance, pool, "chores4irl", "nightly", "chores4irl")
	execSQL(ctx, testInstance, pool, `INSERT INTO heartbeat_check_destinations VALUES ($1, $2)`, ownerCheck, foreign)

	deleted, err := store.DeleteOwnedObjects(ctx, "urls4irl")
	if err != nil {
		testInstance.Fatalf("DeleteOwnedObjects: %v", err)
	}
	if want := (Deleted{RemovedShares: 1, OrphanedChecks: 1}); deleted != want {
		testInstance.Fatalf("deleted = %+v, want %+v", deleted, want)
	}
	if got := count(ctx, testInstance, pool,
		`SELECT count(*) FROM heartbeat_check_destinations WHERE check_id = $1`, ownerCheck); got != 1 {
		testInstance.Fatalf("owner check links = %d, want 1 (untouched)", got)
	}
}

func TestDeleteOwnedObjectsCountsAnotherAppsCheckLeftWithNoDestination(testInstance *testing.T) {
	ctx := context.Background()
	pool := pgtest.IsolatedPool(ctx, testInstance)
	store := NewPGStore(pool)

	owned := insertDestination(ctx, testInstance, pool, "urls4irl_hook", "urls4irl")
	otherCheck := insertCheck(ctx, testInstance, pool, "chores4irl", "nightly", "chores4irl")
	execSQL(ctx, testInstance, pool, `INSERT INTO heartbeat_check_destinations VALUES ($1, $2)`, otherCheck, owned)

	deleted, err := store.DeleteOwnedObjects(ctx, "urls4irl")
	if err != nil {
		testInstance.Fatalf("DeleteOwnedObjects: %v", err)
	}
	if deleted.Destinations != 1 || deleted.OrphanedChecks != 1 {
		testInstance.Fatalf("deleted = %+v, want 1 destination and 1 orphaned check", deleted)
	}
}

func TestDeleteOwnedObjectsRemovedSharesEqualsTheGranteeRows(testInstance *testing.T) {
	ctx := context.Background()
	pool := pgtest.IsolatedPool(ctx, testInstance)
	store := NewPGStore(pool)

	first := insertDestination(ctx, testInstance, pool, "chores4irl_one", "chores4irl")
	second := insertDestination(ctx, testInstance, pool, "chores4irl_two", "chores4irl")
	for _, destination := range []int64{first, second} {
		execSQL(ctx, testInstance, pool, `INSERT INTO destination_shared_apps VALUES ($1, 'urls4irl')`, destination)
		execSQL(ctx, testInstance, pool, `INSERT INTO destination_shared_apps VALUES ($1, 'other_app')`, destination)
	}

	deleted, err := store.DeleteOwnedObjects(ctx, "urls4irl")
	if err != nil {
		testInstance.Fatalf("DeleteOwnedObjects: %v", err)
	}
	if deleted.RemovedShares != 2 {
		testInstance.Fatalf("RemovedShares = %d, want 2", deleted.RemovedShares)
	}
	if got := count(ctx, testInstance, pool, `SELECT count(*) FROM destination_shared_apps`); got != 2 {
		testInstance.Fatalf("remaining grants = %d, want the other app's 2", got)
	}
}
