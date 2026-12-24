//go:build integration

package apprename

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/personal"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/pgtest"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
)

const (
	oldApp        = "apps_birthdays"
	newApp        = "apps_dates"
	bystanderApp  = "other_app"
	raceBudget    = 60 * time.Second
	blockedWindow = 400 * time.Millisecond
)

// snapshotTables is every table a rename can touch or must leave alone, so a snapshot string is the whole
// relevant state.
var snapshotTables = []string{
	"app_registrars", "app_bindings", "app_keys", "app_registration_requests", "app_publishers",
	"personal_destinations", "personal_destination_opt_ins", "heartbeat_checks", "destination_shared_apps",
	"messages", "message_deliveries", "delivery_attempts", "destinations", "routes", "route_destinations",
	"heartbeat_check_destinations", "app_publisher_mints", "app_reset_attempts", "app_broadcasts",
}

// allSnapshotTables is snapshotTables plus every reminder table.
func allSnapshotTables() []string {
	return append(slices.Clone(snapshotTables), reminderTables...)
}

// tableDump renders one table as sorted row text.
func tableDump(ctx context.Context, testInstance *testing.T, pool *pgxpool.Pool, table string) string {
	testInstance.Helper()
	rows, queryErr := pool.Query(ctx, `SELECT t::text FROM `+table+` t ORDER BY 1`)
	if queryErr != nil {
		testInstance.Fatalf("dump %s: %v", table, queryErr)
	}
	lines, collectErr := pgx.CollectRows(rows, pgx.RowTo[string])
	if collectErr != nil {
		testInstance.Fatalf("dump %s: %v", table, collectErr)
	}
	return strings.Join(lines, "\n")
}

func execSQL(ctx context.Context, testInstance *testing.T, pool *pgxpool.Pool, sql string, args ...any) {
	testInstance.Helper()
	if _, err := pool.Exec(ctx, sql, args...); err != nil {
		testInstance.Fatalf("exec %q: %v", sql, err)
	}
}

func queryID(ctx context.Context, testInstance *testing.T, pool *pgxpool.Pool, sql string, args ...any) int64 {
	testInstance.Helper()
	var id int64
	if err := pool.QueryRow(ctx, sql, args...).Scan(&id); err != nil {
		testInstance.Fatalf("query %q: %v", sql, err)
	}
	return id
}

// snapshot renders every snapshot table as sorted row text, one string for the whole state.
func snapshot(ctx context.Context, testInstance *testing.T, pool *pgxpool.Pool) string {
	testInstance.Helper()
	var builder strings.Builder
	for _, table := range allSnapshotTables() {
		builder.WriteString("## " + table + "\n" + tableDump(ctx, testInstance, pool, table) + "\n")
	}
	return builder.String()
}

func insertMessage(ctx context.Context, testInstance *testing.T, pool *pgxpool.Pool, appID, key, state string) {
	testInstance.Helper()
	var messageID string
	if err := pool.QueryRow(ctx,
		`INSERT INTO messages (app_id, channel, idempotency_key, payload) VALUES ($1, 'alerts', $2, '{}') RETURNING id`,
		appID, key).Scan(&messageID); err != nil {
		testInstance.Fatalf("insert message %s: %v", key, err)
	}
	switch state {
	case "delivered":
		execSQL(ctx, testInstance, pool,
			`INSERT INTO message_deliveries (message_id, destination_name, destination_type, state, delivered_at)
VALUES ($1, 'hook', 'webhook', 'delivered', now())`, messageID)
	case "dead":
		execSQL(ctx, testInstance, pool,
			`INSERT INTO message_deliveries (message_id, destination_name, destination_type, state, dead_reason)
VALUES ($1, 'hook', 'webhook', 'dead', 'terminal_status')`, messageID)
	case "pending", "scheduled":
		execSQL(ctx, testInstance, pool,
			`INSERT INTO message_deliveries (message_id, destination_name, destination_type, state)
VALUES ($1, 'hook', 'webhook', $2)`, messageID, state)
	case "parked":
		execSQL(ctx, testInstance, pool,
			`INSERT INTO message_deliveries
  (message_id, destination_name, destination_type, state, parked_at, parked_until)
VALUES ($1, 'hook', 'webhook', 'parked', now(), now() + interval '7 days')`, messageID)
	case "held":
		execSQL(ctx, testInstance, pool, `UPDATE messages SET held_at = now() WHERE id = $1`, messageID)
	case "":
	default:
		testInstance.Fatalf("unknown seed state %q", state)
	}
}

func insertBinding(ctx context.Context, testInstance *testing.T, pool *pgxpool.Pool, appID string, repositoryID int64, registrarID *int64) {
	testInstance.Helper()
	if registrarID != nil {
		execSQL(ctx, testInstance, pool,
			`INSERT INTO app_bindings (app_id, github_repository, github_repository_id, github_owner_id,
  workflow_path, git_ref, environment, approved_at, registrar_id)
VALUES ($1, 'o/r', $2, 7, '.github/workflows/deploy.yml', 'refs/heads/main', 'prod', now(), $3)`,
			appID, repositoryID, *registrarID)
		return
	}
	execSQL(ctx, testInstance, pool,
		`INSERT INTO app_bindings (app_id, github_repository, github_repository_id, github_owner_id,
  workflow_path, git_ref, environment, approved_at, acknowledged_at)
VALUES ($1, 'o/r', $2, 7, '.github/workflows/deploy.yml', 'refs/heads/main', NULL, now(), now())`,
		appID, repositoryID)
}

func insertKey(ctx context.Context, testInstance *testing.T, pool *pgxpool.Pool, appID, seed, state string) {
	testInstance.Helper()
	switch state {
	case "revoked":
		execSQL(ctx, testInstance, pool,
			`INSERT INTO app_keys (app_id, key_hash, key_hint, revoked_at, revoked_reason)
VALUES ($1, sha256(convert_to($2, 'UTF8')), 'dak_abcd', now(), 'operator')`, appID, seed)
	case "superseded":
		execSQL(ctx, testInstance, pool,
			`INSERT INTO app_keys (app_id, key_hash, key_hint, superseded_at)
VALUES ($1, sha256(convert_to($2, 'UTF8')), 'dak_abcd', now())`, appID, seed)
	default:
		execSQL(ctx, testInstance, pool,
			`INSERT INTO app_keys (app_id, key_hash, key_hint) VALUES ($1, sha256(convert_to($2, 'UTF8')), 'dak_abcd')`,
			appID, seed)
	}
}

func insertPersonalDestination(ctx context.Context, testInstance *testing.T, pool *pgxpool.Pool, registeredBy, label string) int64 {
	testInstance.Helper()
	return queryID(ctx, testInstance, pool,
		`INSERT INTO personal_destinations (person_hash, registered_by_app_id, label, type, sealed_secrets)
VALUES ('aaaaaaaaaaaaaaaa', $1, $2, 'discord', '\x01') RETURNING id`, registeredBy, label)
}

func insertOwnedDestination(ctx context.Context, testInstance *testing.T, pool *pgxpool.Pool, name, ownerApp string) int64 {
	testInstance.Helper()
	if ownerApp == "" {
		return queryID(ctx, testInstance, pool,
			`INSERT INTO destinations (name, type, sealed_secrets) VALUES ($1, 'webhook', '\x00') RETURNING id`, name)
	}
	return queryID(ctx, testInstance, pool,
		`INSERT INTO destinations (name, type, sealed_secrets, owner_kind, owner_app_id)
VALUES ($1, 'webhook', '\x00', 'app', $2) RETURNING id`, name, ownerApp)
}

// seedBystander adds another app's rows in every moved table; a rename must never touch them.
func seedBystander(ctx context.Context, testInstance *testing.T, pool *pgxpool.Pool) int64 {
	testInstance.Helper()
	insertBinding(ctx, testInstance, pool, bystanderApp, 900, nil)
	insertKey(ctx, testInstance, pool, bystanderApp, "bystander-key", "")
	execSQL(ctx, testInstance, pool,
		`INSERT INTO app_registration_requests (app_id, github_repository, github_repository_id, github_owner_id,
  workflow_path, git_ref, github_run_id) VALUES ($1, 'o/other', 901, 7, 'wf.yml', 'refs/heads/main', 'run-b')`,
		bystanderApp)
	personalID := insertPersonalDestination(ctx, testInstance, pool, bystanderApp, "bystander")
	execSQL(ctx, testInstance, pool,
		`INSERT INTO personal_destination_opt_ins (app_id, personal_destination_id) VALUES ($1, $2)`,
		bystanderApp, personalID)
	execSQL(ctx, testInstance, pool,
		`INSERT INTO heartbeat_checks (app_id, name, period_seconds, grace_seconds, anchor_at)
VALUES ($1, 'nightly', 300, 300, now())`, bystanderApp)
	shareable := insertOwnedDestination(ctx, testInstance, pool, bystanderApp+"_hook", bystanderApp)
	execSQL(ctx, testInstance, pool,
		`INSERT INTO destination_shared_apps (destination_id, app_id) VALUES ($1, 'third_app')`, shareable)
	insertMessage(ctx, testInstance, pool, bystanderApp, "b1", "delivered")
	execSQL(ctx, testInstance, pool,
		`INSERT INTO app_publishers (app_id, publisher_user_id, topic_pattern, sealed_token)
VALUES ($1, 'user', 'topic-*', '\x01')`, bystanderApp)
	return personalID
}

// seedLive seeds the live shape under oldApp: a registrar binding (prefix "apps_"), 4 keys (one revoked, one
// superseded), 2 personal destinations registered by it and opted in, 1 opt-in on a destination another app
// registered, 1 app-owned and 1 operator-owned heartbeat check, 1 share grant on an operator destination,
// messages with delivered and dead deliveries, 1 registration request and 1 publisher; plus a bystander app.
func seedLive(ctx context.Context, testInstance *testing.T, pool *pgxpool.Pool) {
	testInstance.Helper()
	registrarID := queryID(ctx, testInstance, pool,
		`INSERT INTO app_registrars (prefix, github_repository, github_repository_id, github_owner_id,
  workflow_path, git_ref, environment, approved_at)
VALUES ('apps_', 'o/r', 100, 7, '.github/workflows/deploy.yml', 'refs/heads/main', 'prod', now()) RETURNING id`)
	insertBinding(ctx, testInstance, pool, oldApp, 100, &registrarID)
	execSQL(ctx, testInstance, pool, `UPDATE app_bindings SET acknowledged_at = now() WHERE app_id = $1`, oldApp)
	insertKey(ctx, testInstance, pool, oldApp, "k1", "")
	insertKey(ctx, testInstance, pool, oldApp, "k2", "")
	insertKey(ctx, testInstance, pool, oldApp, "k3", "revoked")
	insertKey(ctx, testInstance, pool, oldApp, "k4", "superseded")
	bystanderPersonal := seedBystander(ctx, testInstance, pool)
	for _, label := range []string{"alice", "bob"} {
		personalID := insertPersonalDestination(ctx, testInstance, pool, oldApp, label)
		execSQL(ctx, testInstance, pool,
			`INSERT INTO personal_destination_opt_ins (app_id, personal_destination_id) VALUES ($1, $2)`,
			oldApp, personalID)
	}
	execSQL(ctx, testInstance, pool,
		`INSERT INTO personal_destination_opt_ins (app_id, personal_destination_id) VALUES ($1, $2)`,
		oldApp, bystanderPersonal)
	execSQL(ctx, testInstance, pool,
		`INSERT INTO heartbeat_checks (app_id, name, period_seconds, grace_seconds, anchor_at, owner_kind, owner_app_id)
VALUES ($1, 'app_check', 300, 300, now(), 'app', $1)`, oldApp)
	execSQL(ctx, testInstance, pool,
		`INSERT INTO heartbeat_checks (app_id, name, period_seconds, grace_seconds, anchor_at)
VALUES ($1, 'operator_check', 300, 300, now())`, oldApp)
	operatorDestination := insertOwnedDestination(ctx, testInstance, pool, "ops_hook", "")
	execSQL(ctx, testInstance, pool,
		`INSERT INTO destination_shared_apps (destination_id, app_id) VALUES ($1, $2)`, operatorDestination, oldApp)
	insertMessage(ctx, testInstance, pool, oldApp, "m1", "delivered")
	insertMessage(ctx, testInstance, pool, oldApp, "m2", "dead")
	insertMessage(ctx, testInstance, pool, oldApp, "m3", "")
	execSQL(ctx, testInstance, pool,
		`INSERT INTO app_registration_requests (app_id, github_repository, github_repository_id, github_owner_id,
  workflow_path, git_ref, github_run_id) VALUES ($1, 'o/r', 100, 7, 'wf.yml', 'refs/heads/main', 'run-a')`, oldApp)
	execSQL(ctx, testInstance, pool,
		`INSERT INTO app_publishers (app_id, publisher_user_id, topic_pattern, sealed_token)
VALUES ($1, 'user', 'topic-*', '\x01')`, oldApp)
	execSQL(ctx, testInstance, pool,
		`INSERT INTO delivery_attempts (delivery_id, attempt_number, outcome, latency_ms, started_at)
SELECT d.id, 1, 'terminal', 0, now() FROM message_deliveries d JOIN messages m ON m.id = d.message_id
WHERE m.app_id = $1 AND d.state = 'dead'`, oldApp)
	execSQL(ctx, testInstance, pool,
		`INSERT INTO heartbeat_check_destinations (check_id, destination_id)
SELECT c.id, d.id FROM heartbeat_checks c, destinations d WHERE c.name = 'app_check' AND d.name = 'ops_hook'`)
}

// seedPlain seeds a non-registrar binding with one key and one message under oldApp.
func seedPlain(ctx context.Context, testInstance *testing.T, pool *pgxpool.Pool) {
	testInstance.Helper()
	insertBinding(ctx, testInstance, pool, oldApp, 100, nil)
	insertKey(ctx, testInstance, pool, oldApp, "k1", "")
	insertMessage(ctx, testInstance, pool, oldApp, "m1", "delivered")
	seedBystander(ctx, testInstance, pool)
}

var liveMoved = Moved{
	Bindings: 1, Keys: 4, RegistrationRequests: 1, PersonalDestinations: 2, PersonalOptIns: 3,
	HeartbeatChecks: 2, SharedDestinations: 1, Messages: 3,
}

func newPool(testInstance *testing.T) (context.Context, *pgxpool.Pool, *PGStore) {
	testInstance.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), raceBudget)
	testInstance.Cleanup(cancel)
	pool := pgtest.IsolatedPool(ctx, testInstance)
	return ctx, pool, NewPGStore(pool)
}

func TestRenameRoundTripRestoresTheOriginalState(testInstance *testing.T) {
	ctx, pool, store := newPool(testInstance)
	seedLive(ctx, testInstance, pool)
	original := snapshot(ctx, testInstance, pool)
	dumpsBefore := map[string]string{}
	for _, table := range allSnapshotTables() {
		dumpsBefore[table] = tableDump(ctx, testInstance, pool, table)
	}

	dryRun, dryErr := store.Rename(ctx, oldApp, newApp, true)
	if dryErr != nil {
		testInstance.Fatalf("dry run: %v", dryErr)
	}
	if dryRun.Moved != liveMoved || dryRun.Repeat {
		testInstance.Fatalf("dry run = %+v, want moved %+v", dryRun, liveMoved)
	}
	if got := snapshot(ctx, testInstance, pool); got != original {
		testInstance.Fatalf("a dry run changed the state:\n%s", got)
	}

	realResult, renameErr := store.Rename(ctx, oldApp, newApp, false)
	if renameErr != nil {
		testInstance.Fatalf("rename: %v", renameErr)
	}
	if realResult.Moved != dryRun.Moved {
		testInstance.Fatalf("real moved = %+v, dry run moved = %+v, want equal", realResult.Moved, dryRun.Moved)
	}
	leftover, countErr := store.CountOldRows(ctx, oldApp)
	if countErr != nil || leftover != (Moved{}) {
		testInstance.Fatalf("CountOldRows after rename = %+v, %v, want zero", leftover, countErr)
	}
	// Every moved table equals its before-dump with the id replaced (so every other column, key id and
	// timestamp is identical); every other table, bystander rows and app_publishers included, is byte-equal.
	movedTables := []string{
		"app_bindings", "app_keys", "app_registration_requests", "personal_destinations",
		"personal_destination_opt_ins", "heartbeat_checks", "destination_shared_apps", "messages",
	}
	for _, table := range allSnapshotTables() {
		got := tableDump(ctx, testInstance, pool, table)
		want := dumpsBefore[table]
		if slices.Contains(movedTables, table) {
			want = strings.ReplaceAll(want, oldApp, newApp)
		}
		gotLines, wantLines := strings.Split(got, "\n"), strings.Split(want, "\n")
		slices.Sort(gotLines)
		slices.Sort(wantLines)
		if !slices.Equal(gotLines, wantLines) {
			testInstance.Fatalf("after the forward rename %s = %q, want %q", table, got, want)
		}
	}
	if got := queryID(ctx, testInstance, pool, `SELECT count(*) FROM app_publishers WHERE app_id = $1`, oldApp); got != 1 {
		testInstance.Fatalf("old publisher rows = %d, want 1 (never moved)", got)
	}
	if got := queryID(ctx, testInstance, pool, `SELECT count(*) FROM app_publishers WHERE app_id = $1`, newApp); got != 0 {
		testInstance.Fatalf("new publisher rows = %d, want 0", got)
	}
	personalStore := personal.NewPGStore(pool, nil)
	optedInID := queryID(ctx, testInstance, pool,
		`SELECT id FROM personal_destinations WHERE registered_by_app_id = $1 AND label = 'alice'`, newApp)
	for appID, want := range map[string]bool{newApp: true, oldApp: false} {
		got, optErr := personalStore.IsOptedIn(ctx, appID, optedInID)
		if optErr != nil || got != want {
			testInstance.Fatalf("IsOptedIn(%s) = %v, %v, want %v", appID, got, optErr, want)
		}
	}
	var registrarID *int64
	var acknowledged *time.Time
	if err := pool.QueryRow(ctx, `SELECT registrar_id, acknowledged_at FROM app_bindings WHERE app_id = $1`, newApp).
		Scan(&registrarID, &acknowledged); err != nil || registrarID == nil || acknowledged == nil {
		testInstance.Fatalf("binding columns = %v, %v, %v, want registrar and acknowledged_at kept", registrarID, acknowledged, err)
	}
	if got := queryID(ctx, testInstance, pool,
		`SELECT count(*) FROM heartbeat_checks WHERE app_id = $1 AND owner_app_id IS NULL`, newApp); got != 1 {
		testInstance.Fatalf("operator-owned checks on new id = %d, want 1", got)
	}
	if got := queryID(ctx, testInstance, pool,
		`SELECT count(*) FROM heartbeat_checks WHERE app_id = $1 AND owner_app_id = $1`, newApp); got != 1 {
		testInstance.Fatalf("app-owned checks on new id = %d, want 1", got)
	}
	if got := queryID(ctx, testInstance, pool,
		`SELECT count(*) FROM app_keys WHERE app_id = $1 AND (revoked_at IS NOT NULL OR superseded_at IS NOT NULL)`,
		newApp); got != 2 {
		testInstance.Fatalf("revoked or superseded keys on new id = %d, want 2", got)
	}
	if got := queryID(ctx, testInstance, pool, `SELECT count(*) FROM messages WHERE app_id = $1`, bystanderApp); got != 1 {
		testInstance.Fatalf("bystander messages = %d, want 1", got)
	}

	reverse, reverseErr := store.Rename(ctx, newApp, oldApp, false)
	if reverseErr != nil || reverse.Moved != liveMoved {
		testInstance.Fatalf("reverse = %+v, %v, want moved %+v", reverse, reverseErr, liveMoved)
	}
	if got := snapshot(ctx, testInstance, pool); got != original {
		testInstance.Fatalf("forward then reverse rename did not restore the original state:\n%s", got)
	}
}

func TestRenameMovesANonRegistrarBinding(testInstance *testing.T) {
	ctx, pool, store := newPool(testInstance)
	seedPlain(ctx, testInstance, pool)
	result, err := store.Rename(ctx, oldApp, "renamed_plain", false)
	if err != nil || result.Moved.Bindings != 1 || result.Moved.Keys != 1 || result.Moved.Messages != 1 {
		testInstance.Fatalf("rename = %+v, %v", result, err)
	}
	if got := queryID(ctx, testInstance, pool, `SELECT count(*) FROM app_keys WHERE app_id = 'renamed_plain'`); got != 1 {
		testInstance.Fatalf("keys on new id = %d, want 1", got)
	}
}

func TestRenameRejectsInvalidIDs(testInstance *testing.T) {
	ctx, _, store := newPool(testInstance)
	testCases := []struct {
		name     string
		from, to string
		want     error
	}{
		{"invalid old", "Bad-ID", newApp, ErrInvalidAppID},
		{"empty new", oldApp, "", ErrInvalidNewAppID},
		{"invalid new", oldApp, "Bad-ID", ErrInvalidNewAppID},
		{"same", oldApp, oldApp, ErrSameAppID},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			if _, err := store.Rename(ctx, testCase.from, testCase.to, false); !errors.Is(err, testCase.want) {
				subTest.Fatalf("err = %v, want %v", err, testCase.want)
			}
		})
	}
	if _, err := store.CountOldRows(ctx, "Bad-ID"); !errors.Is(err, ErrInvalidAppID) {
		testInstance.Fatalf("CountOldRows invalid = %v, want ErrInvalidAppID", err)
	}
}

func TestRenameRefusesWhenTheNewIDIsInUse(testInstance *testing.T) {
	testCases := []struct {
		name string
		seed string
	}{
		{"binding", ``},
		{"registration request", `INSERT INTO app_registration_requests (app_id, github_repository, github_repository_id,
  github_owner_id, workflow_path, git_ref, github_run_id) VALUES ($1, 'o/n', 300, 7, 'wf.yml', 'refs/heads/main', 'run-n')`},
		{"personal destination", `INSERT INTO personal_destinations (person_hash, registered_by_app_id, label, type, sealed_secrets)
VALUES ('bbbbbbbbbbbbbbbb', $1, 'x', 'discord', '\x01')`},
		{"opt-in", `INSERT INTO personal_destination_opt_ins (app_id, personal_destination_id)
SELECT $1, id FROM personal_destinations WHERE registered_by_app_id = 'other_app' LIMIT 1`},
		{"heartbeat check", `INSERT INTO heartbeat_checks (app_id, name, period_seconds, grace_seconds, anchor_at)
VALUES ($1, 'c', 300, 300, now())`},
		{"shared destination", `INSERT INTO destination_shared_apps (destination_id, app_id)
SELECT id, $1 FROM destinations WHERE name = 'ops_hook'`},
		{"message", `INSERT INTO messages (app_id, channel, idempotency_key, payload) VALUES ($1, 'alerts', 'n1', '{}')`},
		{"owned destination", `INSERT INTO destinations (name, type, sealed_secrets, owner_kind, owner_app_id)
VALUES ($1 || '_hook', 'webhook', '\x00', 'app', $1)`},
		{"owned route", `INSERT INTO routes (app_pattern, channel_pattern, owner_kind, owner_app_id)
VALUES ($1, '*', 'app', $1)`},
		{"operator route naming the new id", `INSERT INTO routes (app_pattern, channel_pattern) VALUES ($1, 'alerts')`},
		{"reminder rows", `INSERT INTO reminder_catalogs (app_id, catalog) VALUES ($1, '{}')`},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			ctx, pool, store := newPool(subTest)
			seedLive(ctx, subTest, pool)
			if testCase.name == "binding" {
				insertBinding(ctx, subTest, pool, newApp, 700, nil)
			} else {
				execSQL(ctx, subTest, pool, testCase.seed, newApp)
			}
			before := snapshot(ctx, subTest, pool)
			for _, dryRun := range []bool{false, true} {
				if _, err := store.Rename(ctx, oldApp, newApp, dryRun); !errors.Is(err, ErrTargetInUse) {
					subTest.Fatalf("Rename(dryRun=%v) = %v, want ErrTargetInUse", dryRun, err)
				}
			}
			if got := snapshot(ctx, subTest, pool); got != before {
				subTest.Fatalf("a refused rename changed the state:\n%s", got)
			}
		})
	}
}

func TestRenameRefusesWhenTheOldIDOwnsObjects(testInstance *testing.T) {
	testCases := []struct {
		name string
		seed string
	}{
		{"owned destination", `INSERT INTO destinations (name, type, sealed_secrets, owner_kind, owner_app_id)
VALUES ($1 || '_hook', 'webhook', '\x00', 'app', $1)`},
		{"owned route", `INSERT INTO routes (app_pattern, channel_pattern, owner_kind, owner_app_id)
VALUES ($1, '*', 'app', $1)`},
		{"operator route naming the old id", `INSERT INTO routes (app_pattern, channel_pattern) VALUES ($1, 'alerts')`},
		{"reminder rows", `INSERT INTO reminder_catalogs (app_id, catalog) VALUES ($1, '{}')`},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			ctx, pool, store := newPool(subTest)
			seedLive(ctx, subTest, pool)
			execSQL(ctx, subTest, pool, testCase.seed, oldApp)
			before := snapshot(ctx, subTest, pool)
			for _, dryRun := range []bool{false, true} {
				if _, err := store.Rename(ctx, oldApp, newApp, dryRun); !errors.Is(err, ErrOwnedObjects) {
					subTest.Fatalf("Rename(dryRun=%v) = %v, want ErrOwnedObjects", dryRun, err)
				}
			}
			if got := snapshot(ctx, subTest, pool); got != before {
				subTest.Fatalf("a refused rename changed the state:\n%s", got)
			}
		})
	}
}

func TestRenamePendingDeliveriesAndHeldMessagesBlockARealRunOnly(testInstance *testing.T) {
	for _, state := range []string{"pending", "scheduled", "parked", "held"} {
		testInstance.Run(state, func(subTest *testing.T) {
			ctx, pool, store := newPool(subTest)
			seedLive(ctx, subTest, pool)
			insertMessage(ctx, subTest, pool, oldApp, "waiting", state)
			before := snapshot(ctx, subTest, pool)
			if _, err := store.Rename(ctx, oldApp, newApp, false); !errors.Is(err, ErrPendingDeliveries) {
				subTest.Fatalf("real run = %v, want ErrPendingDeliveries", err)
			}
			if got := snapshot(ctx, subTest, pool); got != before {
				subTest.Fatalf("a refused rename changed the state:\n%s", got)
			}
			dry, dryErr := store.Rename(ctx, oldApp, newApp, true)
			if dryErr != nil {
				subTest.Fatalf("dry run = %v, want nil", dryErr)
			}
			wantPending, wantHeld := int64(1), int64(0)
			if state == "held" {
				wantPending, wantHeld = 0, 1
			}
			if dry.PendingDeliveries != wantPending || dry.HeldMessages != wantHeld {
				subTest.Fatalf("dry run pending/held = %d/%d, want %d/%d",
					dry.PendingDeliveries, dry.HeldMessages, wantPending, wantHeld)
			}
			if got := snapshot(ctx, subTest, pool); got != before {
				subTest.Fatalf("a dry run changed the state:\n%s", got)
			}
		})
	}
}

func TestRenameRefusesARegistrarPrefixMismatch(testInstance *testing.T) {
	ctx, pool, store := newPool(testInstance)
	seedLive(ctx, testInstance, pool)
	before := snapshot(ctx, testInstance, pool)
	for _, target := range []string{"zzz_dates", "apps_"} {
		for _, dryRun := range []bool{false, true} {
			if _, err := store.Rename(ctx, oldApp, target, dryRun); !errors.Is(err, ErrRegistrarPrefixMismatch) {
				testInstance.Fatalf("Rename(%s, dryRun=%v) = %v, want ErrRegistrarPrefixMismatch", target, dryRun, err)
			}
		}
	}
	if got := snapshot(ctx, testInstance, pool); got != before {
		testInstance.Fatalf("a refused rename changed the state:\n%s", got)
	}
}

// insertForeignRegistrar adds a second, approved registrar owning prefix "other_".
func insertForeignRegistrar(ctx context.Context, testInstance *testing.T, pool *pgxpool.Pool) {
	testInstance.Helper()
	execSQL(ctx, testInstance, pool,
		`INSERT INTO app_registrars (prefix, github_repository, github_repository_id, github_owner_id,
  workflow_path, git_ref, environment, approved_at)
VALUES ('other_', 'o/other', 200, 8, '.github/workflows/deploy.yml', 'refs/heads/main', 'prod', now())`)
}

func TestRenameRefusesReservedAndForeignNamespaces(testInstance *testing.T) {
	cases := []struct {
		name             string
		seed             func(context.Context, *testing.T, *pgxpool.Pool)
		target           string
		addAppsRegistrar bool
	}{
		{"platform prefix", seedLive, "platform_dates", false},
		{"platform prefix under the own registrar", seedLive, "platform_", false},
		{"everyone id", seedLive, "everyone", false},
		{"everyone prefix", seedLive, "everyone_dates", false},
		{"foreign registrar prefix", seedLive, "other_dates", false},
		{"plain binding into a registrar prefix", seedPlain, "apps_dates", true},
		{"plain binding into the platform prefix", seedPlain, "platform_dates", false},
		{"plain binding into everyone", seedPlain, "everyone", false},
	}
	for _, testCase := range cases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			ctx, pool, store := newPool(subTest)
			testCase.seed(ctx, subTest, pool)
			if testCase.addAppsRegistrar {
				execSQL(ctx, subTest, pool,
					`INSERT INTO app_registrars (prefix, github_repository, github_repository_id, github_owner_id,
  workflow_path, git_ref, environment, approved_at)
VALUES ('apps_', 'o/r', 100, 7, '.github/workflows/deploy.yml', 'refs/heads/main', 'prod', now())`)
			}
			insertForeignRegistrar(ctx, subTest, pool)
			before := snapshot(ctx, subTest, pool)
			for _, dryRun := range []bool{false, true} {
				if _, err := store.Rename(ctx, oldApp, testCase.target, dryRun); !errors.Is(err, ErrReservedAppID) {
					subTest.Fatalf("Rename(%s, dryRun=%v) = %v, want ErrReservedAppID", testCase.target, dryRun, err)
				}
			}
			if got := snapshot(ctx, subTest, pool); got != before {
				subTest.Fatalf("a refused rename changed the state:\n%s", got)
			}
		})
	}
}

func TestRenameUnknownIDIsNotFound(testInstance *testing.T) {
	ctx, pool, store := newPool(testInstance)
	seedLive(ctx, testInstance, pool)
	before := snapshot(ctx, testInstance, pool)
	for _, dryRun := range []bool{false, true} {
		if _, err := store.Rename(ctx, "ghost_app", newApp, dryRun); !errors.Is(err, ErrNotFound) {
			testInstance.Fatalf("Rename(dryRun=%v) = %v, want ErrNotFound", dryRun, err)
		}
	}
	if counts, err := store.CountOldRows(ctx, "ghost_app"); err != nil || counts != (Moved{}) {
		testInstance.Fatalf("CountOldRows(unknown) = %+v, %v, want zero", counts, err)
	}
	if got := snapshot(ctx, testInstance, pool); got != before {
		testInstance.Fatalf("a refused rename changed the state:\n%s", got)
	}
}

// Precedence: reminder rows on the old id refuse before the not-found/repeat decision, an old id that still
// owns objects is not a repeat, and a taken new id is reported before a registrar prefix mismatch.
func TestRenameGuardPrecedence(testInstance *testing.T) {
	testInstance.Run("old id with only reminder rows is owned objects, not not-found", func(subTest *testing.T) {
		ctx, pool, store := newPool(subTest)
		execSQL(ctx, subTest, pool, `INSERT INTO reminder_catalogs (app_id, catalog) VALUES ($1, '{}')`, oldApp)
		if _, err := store.Rename(ctx, oldApp, newApp, false); !errors.Is(err, ErrOwnedObjects) {
			subTest.Fatalf("Rename = %v, want ErrOwnedObjects", err)
		}
	})
	testInstance.Run("old id owning objects with the new id populated is not a repeat", func(subTest *testing.T) {
		ctx, pool, store := newPool(subTest)
		insertBinding(ctx, subTest, pool, newApp, 700, nil)
		insertOwnedDestination(ctx, subTest, pool, oldApp+"_hook", oldApp)
		if _, err := store.Rename(ctx, oldApp, newApp, false); !errors.Is(err, ErrOwnedObjects) {
			subTest.Fatalf("Rename = %v, want ErrOwnedObjects", err)
		}
	})
	testInstance.Run("target in use wins over a registrar prefix mismatch", func(subTest *testing.T) {
		ctx, pool, store := newPool(subTest)
		seedLive(ctx, subTest, pool)
		insertBinding(ctx, subTest, pool, "zzz_dates", 700, nil)
		if _, err := store.Rename(ctx, oldApp, "zzz_dates", false); !errors.Is(err, ErrTargetInUse) {
			subTest.Fatalf("Rename = %v, want ErrTargetInUse", err)
		}
	})
}

// The pending guard counts every non-terminal delivery state, so it fails closed on a state added later. This
// pins the schema's state list: a new state must be reviewed here against the guard. The query is scoped to this
// test's own table, since parallel packages create the same constraint in their own schemas.
func TestDeliveryStateListIsPinned(testInstance *testing.T) {
	ctx, pool, _ := newPool(testInstance)
	var definition string
	if err := pool.QueryRow(ctx,
		`SELECT pg_get_constraintdef(oid) FROM pg_constraint
		 WHERE conname = 'message_deliveries_state_check' AND conrelid = 'message_deliveries'::regclass`).
		Scan(&definition); err != nil {
		testInstance.Fatalf("load constraint: %v", err)
	}
	for _, state := range []string{"pending", "delivered", "dead", "scheduled", "cancelled", "parked"} {
		definition = strings.Replace(definition, "'"+state+"'", "", 1)
	}
	if strings.Contains(definition, "'") {
		testInstance.Fatalf("message_deliveries_state_check lists a state the rename guard has not reviewed: %s", definition)
	}
}

// CountOldRows takes no lock: it returns while a rename holds every advisory and row lock.
func TestCountOldRowsDoesNotBlockOnAnOpenRename(testInstance *testing.T) {
	ctx, pool, store := newPool(testInstance)
	seedLive(ctx, testInstance, pool)
	holdRename(ctx, testInstance, pool, oldApp, newApp)
	countCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	counts, err := store.CountOldRows(countCtx, oldApp)
	if err != nil || counts != liveMoved {
		testInstance.Fatalf("CountOldRows during an open rename = %+v, %v, want %+v", counts, err, liveMoved)
	}
}

func TestRenameRepeatReportsRepeatWithZeroCounts(testInstance *testing.T) {
	ctx, pool, store := newPool(testInstance)
	seedLive(ctx, testInstance, pool)
	if _, err := store.Rename(ctx, oldApp, newApp, false); err != nil {
		testInstance.Fatalf("rename: %v", err)
	}
	renamed := snapshot(ctx, testInstance, pool)
	for _, dryRun := range []bool{false, true} {
		again, err := store.Rename(ctx, oldApp, newApp, dryRun)
		if err != nil || !again.Repeat || again.Moved != (Moved{}) {
			testInstance.Fatalf("repeat(dryRun=%v) = %+v, %v, want Repeat with zero counts", dryRun, again, err)
		}
	}
	if got := snapshot(ctx, testInstance, pool); got != renamed {
		testInstance.Fatalf("a repeat changed the state:\n%s", got)
	}
}

func TestCountOldRowsReportsTheOldIDEvenWhenTheNewIDHasRows(testInstance *testing.T) {
	ctx, pool, store := newPool(testInstance)
	seedLive(ctx, testInstance, pool)
	insertBinding(ctx, testInstance, pool, newApp, 700, nil)
	before := snapshot(ctx, testInstance, pool)
	if _, err := store.Rename(ctx, oldApp, newApp, false); !errors.Is(err, ErrTargetInUse) {
		testInstance.Fatalf("Rename = %v, want ErrTargetInUse", err)
	}
	counts, err := store.CountOldRows(ctx, oldApp)
	if err != nil || counts != liveMoved {
		testInstance.Fatalf("CountOldRows = %+v, %v, want %+v", counts, err, liveMoved)
	}
	if got := snapshot(ctx, testInstance, pool); got != before {
		testInstance.Fatalf("CountOldRows changed the state:\n%s", got)
	}
}

// Every reminder table (a table with an app_id column named reminder_*) must be in reminderTables, or a
// rename could leave a new table's rows behind.
func TestReminderTablesListCoversEveryReminderTable(testInstance *testing.T) {
	ctx, pool, _ := newPool(testInstance)
	rows, queryErr := pool.Query(ctx,
		`SELECT table_name FROM information_schema.columns
WHERE table_schema = current_schema() AND column_name = 'app_id' AND table_name LIKE 'reminder\_%'
ORDER BY table_name`)
	if queryErr != nil {
		testInstance.Fatalf("query: %v", queryErr)
	}
	found, collectErr := pgx.CollectRows(rows, pgx.RowTo[string])
	if collectErr != nil {
		testInstance.Fatalf("collect: %v", collectErr)
	}
	listed := slices.Clone(reminderTables)
	slices.Sort(listed)
	if !slices.Equal(found, listed) {
		testInstance.Fatalf("reminder tables in schema = %v, in reminderTables = %v", found, listed)
	}
}

// holdRename opens a transaction, runs RenameInTx in it and returns the open transaction.
func holdRename(ctx context.Context, testInstance *testing.T, pool *pgxpool.Pool, from, to string) pgx.Tx {
	testInstance.Helper()
	tx, beginErr := pool.Begin(ctx)
	if beginErr != nil {
		testInstance.Fatalf("begin: %v", beginErr)
	}
	testInstance.Cleanup(func() { _ = tx.Rollback(context.Background()) })
	if _, renameErr := RenameInTx(ctx, tx, from, to, false); renameErr != nil {
		testInstance.Fatalf("hold %s->%s: %v", from, to, renameErr)
	}
	return tx
}

type renameOutcome struct {
	result StoreResult
	err    error
}

// startBlocked runs work in a goroutine and waits until Postgres reports a session waiting on an advisory
// lock (so the work has provably reached the lock the open holder transaction owns), then asserts the work
// has still not finished. Polling pg_locks replaces a fixed sleep, which could pass before the goroutine ran.
func startBlocked[T any](ctx context.Context, testInstance *testing.T, pool *pgxpool.Pool, work func() T) <-chan T {
	testInstance.Helper()
	done := make(chan T, 1)
	go func() { done <- work() }()
	deadline := time.Now().Add(raceBudget / 2)
	for {
		var waiters int
		if err := pool.QueryRow(ctx,
			`SELECT count(*) FROM pg_locks l, unnest($1::text[]) AS app(id),
  LATERAL (SELECT hashtextextended('destination_shared_apps:' || app.id, 0) AS key) k
WHERE l.locktype = 'advisory' AND NOT l.granted AND l.objsubid = 1
  AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
  AND l.classid = ((k.key >> 32) & 4294967295)::oid AND l.objid = (k.key & 4294967295)::oid`,
			[]string{oldApp, newApp}).Scan(&waiters); err != nil {
			testInstance.Fatalf("poll pg_locks: %v", err)
		}
		if waiters > 0 {
			break
		}
		select {
		case <-done:
			testInstance.Fatalf("operation finished while the conflicting transaction was open")
		case <-time.After(10 * time.Millisecond):
		}
		if time.Now().After(deadline) {
			testInstance.Fatalf("operation never waited on the advisory lock")
		}
	}
	select {
	case <-done:
		testInstance.Fatalf("operation finished while the conflicting transaction was open")
	case <-time.After(blockedWindow):
	}
	return done
}

func await[T any](testInstance *testing.T, done <-chan T) T {
	testInstance.Helper()
	select {
	case value := <-done:
		return value
	case <-time.After(raceBudget):
		testInstance.Fatalf("operation never finished")
		var zero T
		return zero
	}
}

func TestOppositeRenamesSerialiseWithoutDeadlock(testInstance *testing.T) {
	testInstance.Run("held rename commits then the reverse runs", func(subTest *testing.T) {
		ctx, pool, store := newPool(subTest)
		seedLive(ctx, subTest, pool)
		original := snapshot(ctx, subTest, pool)
		tx := holdRename(ctx, subTest, pool, oldApp, newApp)
		done := startBlocked(ctx, subTest, pool, func() renameOutcome {
			result, err := store.Rename(ctx, newApp, oldApp, false)
			return renameOutcome{result, err}
		})
		if err := tx.Commit(ctx); err != nil {
			subTest.Fatalf("commit: %v", err)
		}
		reverse := await(subTest, done)
		if reverse.err != nil || reverse.result.Repeat || reverse.result.Moved != liveMoved {
			subTest.Fatalf("reverse = %+v, %v, want a real reverse rename", reverse.result, reverse.err)
		}
		if got := snapshot(ctx, subTest, pool); got != original {
			subTest.Fatalf("final state differs from the original:\n%s", got)
		}
	})

	testInstance.Run("held rename rolls back then the reverse sees the rows on its target", func(subTest *testing.T) {
		ctx, pool, store := newPool(subTest)
		seedLive(ctx, subTest, pool)
		original := snapshot(ctx, subTest, pool)
		tx := holdRename(ctx, subTest, pool, oldApp, newApp)
		done := startBlocked(ctx, subTest, pool, func() renameOutcome {
			result, err := store.Rename(ctx, newApp, oldApp, false)
			return renameOutcome{result, err}
		})
		if err := tx.Rollback(ctx); err != nil {
			subTest.Fatalf("rollback: %v", err)
		}
		// The rolled-back state has every row on oldApp and none on newApp, so newApp->oldApp is the
		// already-renamed shape (old id empty, new id populated): a repeat with zero counts, not an error.
		reverse := await(subTest, done)
		if reverse.err != nil || !reverse.result.Repeat || reverse.result.Moved != (Moved{}) {
			subTest.Fatalf("reverse = %+v, %v, want Repeat with zero counts", reverse.result, reverse.err)
		}
		if got := snapshot(ctx, subTest, pool); got != original {
			subTest.Fatalf("final state differs from the original:\n%s", got)
		}
	})

	testInstance.Run("started together", func(subTest *testing.T) {
		ctx, pool, store := newPool(subTest)
		seedLive(ctx, subTest, pool)
		original := snapshot(ctx, subTest, pool)
		if _, err := store.Rename(ctx, oldApp, newApp, false); err != nil {
			subTest.Fatalf("forward: %v", err)
		}
		renamed := snapshot(ctx, subTest, pool)
		if _, err := store.Rename(ctx, newApp, oldApp, false); err != nil {
			subTest.Fatalf("reverse: %v", err)
		}
		if got := snapshot(ctx, subTest, pool); got != original {
			subTest.Fatalf("round trip differs from the original")
		}
		for attempt := range 5 {
			forwardDone := make(chan renameOutcome, 1)
			reverseDone := make(chan renameOutcome, 1)
			start := make(chan struct{})
			go func() {
				<-start
				result, err := store.Rename(ctx, oldApp, newApp, false)
				forwardDone <- renameOutcome{result, err}
			}()
			go func() {
				<-start
				result, err := store.Rename(ctx, newApp, oldApp, false)
				reverseDone <- renameOutcome{result, err}
			}()
			close(start)
			forward, reverse := await(subTest, forwardDone), await(subTest, reverseDone)
			if forward.err != nil || reverse.err != nil {
				subTest.Fatalf("attempt %d: forward err %v, reverse err %v, want none (no deadlock or serialization error)",
					attempt, forward.err, reverse.err)
			}
			if forward.result.Repeat || forward.result.Moved != liveMoved {
				subTest.Fatalf("attempt %d: forward = %+v, want a real rename of %+v", attempt, forward.result, liveMoved)
			}
			final := snapshot(ctx, subTest, pool)
			switch {
			case !reverse.result.Repeat && final == original:
				// forward then a real reverse.
			case reverse.result.Repeat && final == renamed:
				// the reverse saw the rows on its target first and did nothing; the forward then renamed.
			default:
				subTest.Fatalf("attempt %d: forward %+v reverse %+v left a state that is neither serialized order",
					attempt, forward.result, reverse.result)
			}
			if final == renamed {
				if _, err := store.Rename(ctx, newApp, oldApp, false); err != nil {
					subTest.Fatalf("reset: %v", err)
				}
			}
			if got := snapshot(ctx, subTest, pool); got != original {
				subTest.Fatalf("attempt %d: reset did not restore the original", attempt)
			}
		}
	})
}

// A rename held open serialises against registry.AddSharedApp for the old id (the same advisory lock).
func TestRenameSerialisesWithAddSharedApp(testInstance *testing.T) {
	const sharedDestination = bystanderApp + "_hook"
	grantsOn := func(ctx context.Context, subTest *testing.T, pool *pgxpool.Pool, appID string) int64 {
		subTest.Helper()
		return queryID(ctx, subTest, pool,
			`SELECT count(*) FROM destination_shared_apps s JOIN destinations d ON d.id = s.destination_id
WHERE d.name = $1 AND s.app_id = $2`, sharedDestination, appID)
	}
	for _, commitRename := range []bool{true, false} {
		testInstance.Run(fmt.Sprintf("rename committed=%v", commitRename), func(subTest *testing.T) {
			ctx, pool, store := newPool(subTest)
			seedLive(ctx, subTest, pool)
			registryStore := registry.NewPGStore(pool)
			// Stands in for the real lookup: the app is known while it still has a binding.
			appKnown := func(lookupCtx context.Context) error {
				var bindings int
				if err := pool.QueryRow(lookupCtx,
					`SELECT count(*) FROM app_bindings WHERE app_id = $1`, oldApp).Scan(&bindings); err != nil {
					return err
				}
				if bindings == 0 {
					return registry.ErrUnknownApp
				}
				return nil
			}
			tx := holdRename(ctx, subTest, pool, oldApp, newApp)
			done := startBlocked(ctx, subTest, pool, func() error {
				_, err := registryStore.AddSharedApp(ctx, sharedDestination, oldApp, appKnown)
				return err
			})
			if commitRename {
				if err := tx.Commit(ctx); err != nil {
					subTest.Fatalf("commit: %v", err)
				}
			} else if err := tx.Rollback(ctx); err != nil {
				subTest.Fatalf("rollback: %v", err)
			}
			addErr := await(subTest, done)
			oldGrants, newGrants := grantsOn(ctx, subTest, pool, oldApp), grantsOn(ctx, subTest, pool, newApp)
			if commitRename {
				if !errors.Is(addErr, registry.ErrUnknownApp) || oldGrants != 0 || newGrants != 0 {
					subTest.Fatalf("add after the rename committed = %v, grants old/new %d/%d, want unknown app and 0/0",
						addErr, oldGrants, newGrants)
				}
				if counts, err := store.CountOldRows(ctx, oldApp); err != nil || counts != (Moved{}) {
					subTest.Fatalf("old id rows after commit = %+v, %v", counts, err)
				}
			} else if addErr != nil || oldGrants != 1 || newGrants != 0 {
				subTest.Fatalf("add after the rename rolled back = %v, grants old/new %d/%d, want nil and 1/0",
					addErr, oldGrants, newGrants)
			}
		})
	}
}
