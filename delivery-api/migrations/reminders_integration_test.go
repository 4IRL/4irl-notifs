//go:build integration

package migrations_test

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/migrate"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/pgtest"
	"github.com/4IRL/4irl-notifs/delivery-api/migrations"
)

const (
	remindersVersion     = 25
	sqlStateNotNull      = "23502"
	remindersApp         = "owner_app"
	remindersOtherApp    = "other_app"
	remindersPersonHash  = "abcdefghijklmnop"
	remindersPersonHash2 = "bcdefghijklmnopa"
	remindersGroup       = "grp"
)

// remindersColumns is the Schema section of the reminders plan: "name:type" per column, a trailing "?"
// marks a nullable column. Type codes: t text, j jsonb, b boolean, i integer, bi bigint, si smallint,
// ts timestamptz, a array.
var remindersColumns = map[string]string{
	"reminder_catalogs":           "app_id:t catalog:j created_at:ts updated_at:ts",
	"reminder_app_settings":       "app_id:t paused:b send_cap_override:i? updated_at:ts",
	"reminder_groups":             "app_id:t group_key:t label:t time_zone:t? snapshot_id:t? created_at:ts updated_at:ts url:t?",
	"reminder_group_members":      "app_id:t group_key:t person_hash:t",
	"reminder_group_destinations": "app_id:t group_key:t destination_id:bi slot_minute:i enabled_types:a",
	"reminder_items":              "app_id:t item_key:t group_key:t type_id:t label:t url:t? actor_person_hash:t? stage_epoch:i expires_at:ts snapshot_id:t? created_at:ts updated_at:ts",
	"reminder_item_stages":        "app_id:t item_key:t stage:t position:si stage_at:ts",
	"reminder_item_audience":      "app_id:t item_key:t person_hash:t",
	"reminder_snapshots":          "app_id:t snapshot_id:t created_at:ts expires_at:ts committed_at:ts?",
	"reminder_preferences":        "app_id:t person_hash:t enabled:b time_zone:t? slot_minute:i? weekday:si? snapshot_id:t? updated_at:ts",
	"reminder_preference_groups":  "app_id:t person_hash:t group_key:t opted_in:b",
	"reminder_preference_types":   "app_id:t person_hash:t type_id:t enabled:b? routing:t? personal_destination_ids:a? cadence:t? cadence_days:i?",
	"reminder_preference_items":   "app_id:t person_hash:t item_key:t muted:b enabled:b? cadence:t? cadence_days:i?",
	"reminder_fires":              "id:bi app_id:t target_kind:t target_ref:t type_id:t item_key:t? group_key:t? period_key:t period_tuple:t status:t outcome:t? reason:t? slot_at:ts zone:t? attempts:i utc_keyed:b claimed_at:ts created_at:ts",
	"reminder_digest_cursors":     "app_id:t target_kind:t target_ref:t group_key:t type_id:t last_digest_at:ts created_at:ts",
}

var remindersTypeNames = map[string]string{
	"t": "text", "j": "jsonb", "b": "boolean", "i": "integer", "bi": "bigint", "si": "smallint",
	"ts": "timestamp with time zone", "a": "ARRAY",
}

// expectConstraint fails unless err is a Postgres error with the given SQLSTATE and, when constraint is
// not empty, that ConstraintName.
func expectConstraint(testInstance *testing.T, label string, err error, wantState string, constraint string) {
	testInstance.Helper()
	expectSQLState(testInstance, label, err, wantState)
	if constraint == "" {
		return
	}
	var pgErr *pgconn.PgError
	if !errors.As(err, &pgErr) || pgErr.ConstraintName != constraint {
		testInstance.Fatalf("%s: constraint = %v, want %s", label, err, constraint)
	}
}

func remindersPool(testInstance *testing.T) (context.Context, *pgxpool.Pool) {
	testInstance.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), registryTestBudget)
	testInstance.Cleanup(cancel)
	return ctx, pgtest.IsolatedPool(ctx, testInstance)
}

func remindersExec(ctx context.Context, pool *pgxpool.Pool, statement string, args ...any) error {
	_, execErr := pool.Exec(ctx, statement, args...)
	return execErr
}

func remindersMust(ctx context.Context, testInstance *testing.T, pool *pgxpool.Pool, statement string, args ...any) {
	testInstance.Helper()
	if execErr := remindersExec(ctx, pool, statement, args...); execErr != nil {
		testInstance.Fatalf("%s: %v", statement, execErr)
	}
}

func remindersCount(ctx context.Context, testInstance *testing.T, pool *pgxpool.Pool, table string) int {
	testInstance.Helper()
	var count int
	if scanErr := pool.QueryRow(ctx, "SELECT count(*) FROM "+table).Scan(&count); scanErr != nil {
		testInstance.Fatalf("count %s: %v", table, scanErr)
	}
	return count
}

func remindersInsertGroup(ctx context.Context, pool *pgxpool.Pool, appID string, groupKey string) error {
	return remindersExec(ctx, pool,
		`INSERT INTO reminder_groups (app_id, group_key, label) VALUES ($1, $2, 'label')`, appID, groupKey)
}

func remindersInsertItem(ctx context.Context, pool *pgxpool.Pool, itemKey string, groupKey any, url any) error {
	return remindersExec(ctx, pool,
		`INSERT INTO reminder_items (app_id, item_key, group_key, type_id, label, url, expires_at)
VALUES ($1, $2, $3, 'type1', 'label', $4, now())`, remindersApp, itemKey, groupKey, url)
}

func remindersPeriodKey(sequence int) string {
	return fmt.Sprintf("rem1:%064x", sequence)
}

func remindersInsertFire(
	ctx context.Context, pool *pgxpool.Pool, appID string, kind string, ref string, periodKey string,
	status string, outcome any, reason any,
) error {
	return remindersExec(ctx, pool,
		`INSERT INTO reminder_fires (app_id, target_kind, target_ref, type_id, period_key, period_tuple,
  status, outcome, reason, slot_at, claimed_at)
VALUES ($1, $2, $3, 'type1', $4, 'tuple', $5, $6, $7, now(), now())`,
		appID, kind, ref, periodKey, status, outcome, reason)
}

func TestRemindersColumns(testInstance *testing.T) {
	ctx, pool := remindersPool(testInstance)

	for table, spec := range remindersColumns {
		want := map[string]string{}
		for _, field := range strings.Fields(spec) {
			name, kind, _ := strings.Cut(field, ":")
			nullable := "NO"
			if strings.HasSuffix(kind, "?") {
				nullable = "YES"
				kind = strings.TrimSuffix(kind, "?")
			}
			want[name] = remindersTypeNames[kind] + "/" + nullable
		}
		rows, queryErr := pool.Query(ctx,
			`SELECT column_name, data_type, is_nullable FROM information_schema.columns
WHERE table_schema = current_schema() AND table_name = $1`, table)
		if queryErr != nil {
			testInstance.Fatalf("%s: read columns: %v", table, queryErr)
		}
		got := map[string]string{}
		for rows.Next() {
			var name, dataType, isNullable string
			if scanErr := rows.Scan(&name, &dataType, &isNullable); scanErr != nil {
				rows.Close()
				testInstance.Fatalf("%s: scan: %v", table, scanErr)
			}
			got[name] = dataType + "/" + isNullable
		}
		rows.Close()
		if len(got) != len(want) {
			testInstance.Errorf("%s: %d columns, want %d (got %v)", table, len(got), len(want), got)
		}
		for name, wantShape := range want {
			if got[name] != wantShape {
				testInstance.Errorf("%s.%s = %q, want %q", table, name, got[name], wantShape)
			}
		}
	}
	if len(remindersColumns) != 15 {
		testInstance.Fatalf("schema table list has %d tables, want 15", len(remindersColumns))
	}
	// A table added to 0025 but missing from the list above must fail here.
	var tableCount int
	if scanErr := pool.QueryRow(ctx,
		`SELECT count(*) FROM information_schema.tables
WHERE table_schema = current_schema() AND table_name LIKE 'reminder\_%'`,
	).Scan(&tableCount); scanErr != nil || tableCount != len(remindersColumns) {
		testInstance.Fatalf("reminder tables in schema = %d (%v), list has %d", tableCount, scanErr, len(remindersColumns))
	}
}

func TestRemindersIndexes(testInstance *testing.T) {
	ctx, pool := remindersPool(testInstance)

	indexDef := func(name string) string {
		var definition string
		if scanErr := pool.QueryRow(ctx,
			`SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = $1`, name,
		).Scan(&definition); scanErr != nil {
			testInstance.Fatalf("index %s: %v", name, scanErr)
		}
		return definition
	}
	for _, name := range []string{
		"reminder_group_members_person_idx", "reminder_items_group_idx", "reminder_items_expires_idx",
		"reminder_item_stages_at_idx", "reminder_snapshots_expires_idx", "reminder_fires_key_idx",
		"reminder_fires_claimed_idx", "reminder_fires_app_claimed_idx", "reminder_fires_created_idx",
		"reminder_fires_app_created_idx", "reminder_fires_open_slot_idx",
	} {
		indexDef(name)
	}
	keyDef := indexDef("reminder_fires_key_idx")
	for _, expression := range []string{"COALESCE(item_key", "COALESCE(group_key"} {
		if !strings.Contains(keyDef, expression) {
			testInstance.Fatalf("key index %q lacks %s", keyDef, expression)
		}
	}
	if claimedDef := indexDef("reminder_fires_claimed_idx"); !strings.Contains(claimedDef, "WHERE") || !strings.Contains(claimedDef, "claimed") {
		testInstance.Fatalf("claimed index %q is not partial on status = 'claimed'", claimedDef)
	}
	if !strings.Contains(keyDef, "created_at DESC, id DESC)") {
		testInstance.Fatalf("key index %q must end with created_at DESC, id DESC to serve the newest-first lookup", keyDef)
	}
	openDef := indexDef("reminder_fires_open_slot_idx")
	if !strings.Contains(openDef, "(app_id, slot_at, id)") || !strings.Contains(openDef, "WHERE") ||
		!strings.Contains(openDef, "failed") || !strings.Contains(openDef, "claimed") {
		testInstance.Fatalf("open-slot index %q must be (app_id, slot_at, id) partial on failed and claimed", openDef)
	}
	appCreated := indexDef("reminder_fires_app_created_idx")
	if !strings.Contains(appCreated, "(app_id, created_at DESC, id DESC)") {
		testInstance.Fatalf("app-created index = %q, want app_id, created_at DESC, id DESC in order", appCreated)
	}
}

func TestRemindersLedgerConstraints(testInstance *testing.T) {
	ctx, pool := remindersPool(testInstance)
	sequence := 0
	next := func() string {
		sequence++
		return remindersPeriodKey(sequence)
	}

	expectConstraint(testInstance, "valid person claimed",
		remindersInsertFire(ctx, pool, remindersApp, "person", remindersPersonHash, next(), "claimed", nil, nil), "", "")
	expectConstraint(testInstance, "valid group_destination sent",
		remindersInsertFire(ctx, pool, remindersApp, "group_destination", "42", next(), "sent", "sent_fallback", nil), "", "")
	expectConstraint(testInstance, "valid failed",
		remindersInsertFire(ctx, pool, remindersApp, "person", remindersPersonHash, next(), "failed", "failed", "send_failed"), "", "")
	expectConstraint(testInstance, "valid skipped",
		remindersInsertFire(ctx, pool, remindersApp, "person", remindersPersonHash, next(), "skipped", "skipped", "paused"), "", "")

	for _, badRef := range []struct{ kind, ref string }{
		{"person", "short"}, {"person", "42"}, {"person", "ABCDEFGHIJKLMNOP"},
		{"group_destination", remindersPersonHash}, {"group_destination", "0"}, {"group_destination", "007"},
	} {
		expectConstraint(testInstance, "bad ref "+badRef.kind+" "+badRef.ref,
			remindersInsertFire(ctx, pool, remindersApp, badRef.kind, badRef.ref, next(), "claimed", nil, nil),
			sqlStateCheckViolation, "reminder_fires_target_ref_check")
	}
	expectConstraint(testInstance, "bad target kind",
		remindersInsertFire(ctx, pool, remindersApp, "nobody", remindersPersonHash, next(), "claimed", nil, nil),
		sqlStateCheckViolation, "")

	for _, mismatch := range []struct {
		status  string
		outcome any
		reason  any
	}{
		{"claimed", "sent", nil},
		{"sent", nil, nil},
		{"sent", "failed", nil},
		{"failed", "sent", "send_failed"},
		{"failed", nil, "send_failed"},
		{"skipped", "failed", "paused"},
	} {
		expectConstraint(testInstance, fmt.Sprintf("outcome mismatch %v", mismatch),
			remindersInsertFire(ctx, pool, remindersApp, "person", remindersPersonHash, next(),
				mismatch.status, mismatch.outcome, mismatch.reason),
			sqlStateCheckViolation, "reminder_fires_outcome_check")
	}
	expectConstraint(testInstance, "sent row with a reason",
		remindersInsertFire(ctx, pool, remindersApp, "person", remindersPersonHash, next(), "sent", "sent", "send_failed"),
		sqlStateCheckViolation, "reminder_fires_reason_check")
	expectConstraint(testInstance, "claimed row with a reason",
		remindersInsertFire(ctx, pool, remindersApp, "person", remindersPersonHash, next(), "claimed", nil, "x"),
		sqlStateCheckViolation, "reminder_fires_reason_check")
	expectConstraint(testInstance, "failed row without a reason",
		remindersInsertFire(ctx, pool, remindersApp, "person", remindersPersonHash, next(), "failed", "failed", nil),
		sqlStateCheckViolation, "reminder_fires_reason_check")

	for _, badKey := range []string{"", "rem1:abc", "rem2:" + strings.Repeat("0", 64), "rem1:" + strings.Repeat("G", 64)} {
		expectConstraint(testInstance, "bad period key "+badKey,
			remindersInsertFire(ctx, pool, remindersApp, "person", remindersPersonHash, badKey, "claimed", nil, nil),
			sqlStateCheckViolation, "reminder_fires_period_key_check")
	}

	shared := remindersPeriodKey(9000)
	expectConstraint(testInstance, "first period key",
		remindersInsertFire(ctx, pool, remindersApp, "person", remindersPersonHash, shared, "claimed", nil, nil), "", "")
	expectConstraint(testInstance, "same period key, same app",
		remindersInsertFire(ctx, pool, remindersApp, "person", remindersPersonHash, shared, "claimed", nil, nil),
		sqlStateUniqueViolation, "reminder_fires_app_id_period_key_key")
	expectConstraint(testInstance, "same period key, other app",
		remindersInsertFire(ctx, pool, remindersOtherApp, "person", remindersPersonHash, shared, "claimed", nil, nil), "", "")

	expectConstraint(testInstance, "cursor bad person ref",
		remindersExec(ctx, pool, `INSERT INTO reminder_digest_cursors
(app_id, target_kind, target_ref, group_key, type_id, last_digest_at, created_at)
VALUES ($1, 'person', 'nope', 'g', 't', now(), now())`, remindersApp),
		sqlStateCheckViolation, "reminder_digest_cursors_target_ref_check")

	expectConstraint(testInstance, "empty group key",
		remindersInsertGroup(ctx, pool, remindersApp, ""), sqlStateCheckViolation, "reminder_groups_group_key_check")
}

func TestRemindersCadencePairCheck(testInstance *testing.T) {
	ctx, pool := remindersPool(testInstance)
	remindersMust(ctx, testInstance, pool,
		`INSERT INTO reminder_preferences (app_id, person_hash) VALUES ($1, $2)`, remindersApp, remindersPersonHash)

	insertType := func(typeID string, cadence any, days any) error {
		return remindersExec(ctx, pool,
			`INSERT INTO reminder_preference_types (app_id, person_hash, type_id, cadence, cadence_days)
VALUES ($1, $2, $3, $4, $5)`, remindersApp, remindersPersonHash, typeID, cadence, days)
	}
	expectSQLState(testInstance, "no cadence", insertType("a", nil, nil), "")
	expectSQLState(testInstance, "daily without days", insertType("b", "daily", nil), "")
	expectSQLState(testInstance, "every_n_days with days", insertType("c", "every_n_days", 3), "")
	const typesPair = "reminder_preference_types_cadence_pair_check"
	expectConstraint(testInstance, "every_n_days without days", insertType("d", "every_n_days", nil), sqlStateCheckViolation, typesPair)
	expectConstraint(testInstance, "daily with days", insertType("e", "daily", 3), sqlStateCheckViolation, typesPair)
	expectConstraint(testInstance, "days with null cadence", insertType("f", nil, 3), sqlStateCheckViolation, typesPair)
	expectConstraint(testInstance, "days out of range", insertType("g", "every_n_days", 367), sqlStateCheckViolation,
		"reminder_preference_types_cadence_days_check")
	expectConstraint(testInstance, "unknown cadence", insertType("h", "monthly", nil), sqlStateCheckViolation,
		"reminder_preference_types_cadence_check")

	insertItem := func(itemKey string, cadence any, days any) error {
		return remindersExec(ctx, pool,
			`INSERT INTO reminder_preference_items (app_id, person_hash, item_key, cadence, cadence_days)
VALUES ($1, $2, $3, $4, $5)`, remindersApp, remindersPersonHash, itemKey, cadence, days)
	}
	expectSQLState(testInstance, "item every_n_days with days", insertItem("a", "every_n_days", 2), "")
	expectConstraint(testInstance, "item every_n_days without days", insertItem("b", "every_n_days", nil),
		sqlStateCheckViolation, "reminder_preference_items_cadence_pair_check")
	expectConstraint(testInstance, "item days with null cadence", insertItem("c", nil, 2),
		sqlStateCheckViolation, "reminder_preference_items_cadence_pair_check")
}

func TestRemindersGroupDestinationOwnership(testInstance *testing.T) {
	ctx, pool := remindersPool(testInstance)

	insertDestinationRow := func(name string, ownerKind string, ownerApp any) int64 {
		var destinationID int64
		if scanErr := pool.QueryRow(ctx,
			`INSERT INTO destinations (name, type, sealed_secrets, owner_kind, owner_app_id)
VALUES ($1, 'webhook', '\x01', $2, $3) RETURNING id`, name, ownerKind, ownerApp,
		).Scan(&destinationID); scanErr != nil {
			testInstance.Fatalf("seed destination %s: %v", name, scanErr)
		}
		return destinationID
	}
	operatorID := insertDestinationRow("op_dest", "operator", nil)
	otherID := insertDestinationRow("other_app_dest", "app", remindersOtherApp)
	sharedID := insertDestinationRow("other_app_shared", "app", remindersOtherApp)
	ownID := insertDestinationRow("owner_app_dest", "app", remindersApp)
	remindersMust(ctx, testInstance, pool,
		`INSERT INTO destination_shared_apps (destination_id, app_id) VALUES ($1, $2)`, sharedID, remindersApp)
	if groupErr := remindersInsertGroup(ctx, pool, remindersApp, remindersGroup); groupErr != nil {
		testInstance.Fatalf("seed group: %v", groupErr)
	}

	link := func(destinationID int64) error {
		return remindersExec(ctx, pool,
			`INSERT INTO reminder_group_destinations (app_id, group_key, destination_id, slot_minute)
VALUES ($1, $2, $3, 540)`, remindersApp, remindersGroup, destinationID)
	}
	for _, refused := range []struct {
		label         string
		destinationID int64
	}{{"operator", operatorID}, {"other app", otherID}, {"shared", sharedID}} {
		expectConstraint(testInstance, refused.label+" destination", link(refused.destinationID),
			sqlStateForeignKeyViolation, "reminder_group_destinations_destination_fk")
	}
	expectConstraint(testInstance, "missing destination", link(999999999),
		sqlStateForeignKeyViolation, "reminder_group_destinations_destination_fk")
	expectConstraint(testInstance, "own destination", link(ownID), "", "")
	expectConstraint(testInstance, "bad slot",
		remindersExec(ctx, pool, `UPDATE reminder_group_destinations SET slot_minute = 1440`), sqlStateCheckViolation, "")

	expectConstraint(testInstance, "delete referenced destination",
		remindersExec(ctx, pool, `DELETE FROM destinations WHERE id = $1`, ownID),
		sqlStateForeignKeyViolation, "reminder_group_destinations_destination_fk")
}

func TestRemindersCascades(testInstance *testing.T) {
	ctx, pool := remindersPool(testInstance)

	var ownID int64
	if scanErr := pool.QueryRow(ctx,
		`INSERT INTO destinations (name, type, sealed_secrets, owner_kind, owner_app_id)
VALUES ('owner_app_dest', 'webhook', '\x01', 'app', $1) RETURNING id`, remindersApp,
	).Scan(&ownID); scanErr != nil {
		testInstance.Fatalf("seed destination: %v", scanErr)
	}
	seed := func(groupKey string, itemKey string) {
		testInstance.Helper()
		if groupErr := remindersInsertGroup(ctx, pool, remindersApp, groupKey); groupErr != nil {
			testInstance.Fatalf("seed group: %v", groupErr)
		}
		remindersMust(ctx, testInstance, pool,
			`INSERT INTO reminder_group_members (app_id, group_key, person_hash) VALUES ($1, $2, $3)`,
			remindersApp, groupKey, remindersPersonHash)
		if itemErr := remindersInsertItem(ctx, pool, itemKey, groupKey, nil); itemErr != nil {
			testInstance.Fatalf("seed item: %v", itemErr)
		}
		remindersMust(ctx, testInstance, pool,
			`INSERT INTO reminder_item_stages (app_id, item_key, stage, position, stage_at) VALUES ($1, $2, 's', 0, now())`,
			remindersApp, itemKey)
		remindersMust(ctx, testInstance, pool,
			`INSERT INTO reminder_item_audience (app_id, item_key, person_hash) VALUES ($1, $2, $3)`,
			remindersApp, itemKey, remindersPersonHash)
	}
	seed("g1", "item1")
	remindersMust(ctx, testInstance, pool,
		`INSERT INTO reminder_group_destinations (app_id, group_key, destination_id, slot_minute) VALUES ($1, 'g1', $2, 0)`,
		remindersApp, ownID)

	// Deleting an item cascades to its stages and audience only.
	remindersMust(ctx, testInstance, pool, `DELETE FROM reminder_items WHERE item_key = 'item1'`)
	for _, table := range []string{"reminder_item_stages", "reminder_item_audience"} {
		if count := remindersCount(ctx, testInstance, pool, table); count != 0 {
			testInstance.Fatalf("%s has %d rows after the item delete, want 0", table, count)
		}
	}
	for _, table := range []string{"reminder_groups", "reminder_group_members", "reminder_group_destinations"} {
		if count := remindersCount(ctx, testInstance, pool, table); count != 1 {
			testInstance.Fatalf("%s count = %d after the item delete, want 1", table, count)
		}
	}

	// Deleting a group cascades to members, destinations, items and (through them) stages and audience.
	if itemErr := remindersInsertItem(ctx, pool, "item2", "g1", nil); itemErr != nil {
		testInstance.Fatalf("seed item2: %v", itemErr)
	}
	remindersMust(ctx, testInstance, pool,
		`INSERT INTO reminder_item_stages (app_id, item_key, stage, position, stage_at) VALUES ($1, 'item2', 's', 0, now())`,
		remindersApp)
	remindersMust(ctx, testInstance, pool,
		`INSERT INTO reminder_item_audience (app_id, item_key, person_hash) VALUES ($1, 'item2', $2)`,
		remindersApp, remindersPersonHash)
	remindersMust(ctx, testInstance, pool, `DELETE FROM reminder_groups WHERE group_key = 'g1'`)
	for _, table := range []string{
		"reminder_group_members", "reminder_group_destinations", "reminder_items", "reminder_item_stages",
		"reminder_item_audience",
	} {
		if count := remindersCount(ctx, testInstance, pool, table); count != 0 {
			testInstance.Fatalf("%s has %d rows after the group delete, want 0", table, count)
		}
	}
}

func TestRemindersByteLengthChecks(testInstance *testing.T) {
	ctx, pool := remindersPool(testInstance)

	if groupErr := remindersInsertGroup(ctx, pool, remindersApp, remindersGroup); groupErr != nil {
		testInstance.Fatalf("seed group: %v", groupErr)
	}
	boundary := strings.Repeat("a", 128)
	over := strings.Repeat("a", 129)
	multibyte := strings.Repeat("é", 100) // 100 characters, 200 bytes

	expectConstraint(testInstance, "128-byte group key", remindersInsertGroup(ctx, pool, remindersApp, boundary), "", "")
	expectConstraint(testInstance, "129-byte group key", remindersInsertGroup(ctx, pool, remindersApp, over),
		sqlStateCheckViolation, "reminder_groups_group_key_check")
	expectConstraint(testInstance, "multibyte group key", remindersInsertGroup(ctx, pool, remindersApp, multibyte),
		sqlStateCheckViolation, "reminder_groups_group_key_check")

	expectConstraint(testInstance, "128-byte item key", remindersInsertItem(ctx, pool, boundary, remindersGroup, nil), "", "")
	expectConstraint(testInstance, "129-byte item key", remindersInsertItem(ctx, pool, over, remindersGroup, nil),
		sqlStateCheckViolation, "reminder_items_item_key_check")
	expectConstraint(testInstance, "multibyte item key", remindersInsertItem(ctx, pool, multibyte, remindersGroup, nil),
		sqlStateCheckViolation, "reminder_items_item_key_check")

	maxURL := "https://" + strings.Repeat("a", 2048-len("https://"))
	expectConstraint(testInstance, "2048-byte url", remindersInsertItem(ctx, pool, "url_ok", remindersGroup, maxURL), "", "")
	expectConstraint(testInstance, "2049-byte url", remindersInsertItem(ctx, pool, "url_over", remindersGroup, maxURL+"a"),
		sqlStateCheckViolation, "reminder_items_url_check")
	expectConstraint(testInstance, "http url", remindersInsertItem(ctx, pool, "url_http", remindersGroup, "http://x"),
		sqlStateCheckViolation, "reminder_items_url_check")

	insertGroupURL := func(groupKey string, link any) error {
		return remindersExec(ctx, pool,
			`INSERT INTO reminder_groups (app_id, group_key, label, url) VALUES ($1, $2, 'label', $3)`,
			remindersApp, groupKey, link)
	}
	expectConstraint(testInstance, "2048-byte group url", insertGroupURL("gurl_ok", maxURL), "", "")
	expectConstraint(testInstance, "2049-byte group url", insertGroupURL("gurl_over", maxURL+"a"),
		sqlStateCheckViolation, "reminder_groups_url_check")
	expectConstraint(testInstance, "http group url", insertGroupURL("gurl_http", "http://x"),
		sqlStateCheckViolation, "reminder_groups_url_check")
	expectConstraint(testInstance, "null group url", insertGroupURL("gurl_null", nil), "", "")

	insertTuple := func(sequence int, tuple string) error {
		return remindersExec(ctx, pool,
			`INSERT INTO reminder_fires (app_id, target_kind, target_ref, type_id, period_key, period_tuple, status, slot_at, claimed_at)
VALUES ($1, 'person', $2, 't', $3, $4, 'claimed', now(), now())`,
			remindersApp, remindersPersonHash, remindersPeriodKey(sequence), tuple)
	}
	expectConstraint(testInstance, "2048-byte period tuple", insertTuple(1, strings.Repeat("a", 2048)), "", "")
	expectConstraint(testInstance, "2049-byte period tuple", insertTuple(2, strings.Repeat("a", 2049)),
		sqlStateCheckViolation, "reminder_fires_period_tuple_check")
	expectConstraint(testInstance, "1025 two-byte period tuple", insertTuple(3, strings.Repeat("é", 1025)),
		sqlStateCheckViolation, "reminder_fires_period_tuple_check")

	// DD-1: an item always belongs to a group.
	var isNullable string
	if scanErr := pool.QueryRow(ctx,
		`SELECT is_nullable FROM information_schema.columns
WHERE table_schema = current_schema() AND table_name = 'reminder_items' AND column_name = 'group_key'`,
	).Scan(&isNullable); scanErr != nil {
		testInstance.Fatalf("read group_key nullability: %v", scanErr)
	}
	if isNullable != "NO" {
		testInstance.Fatalf("reminder_items.group_key is_nullable = %s, want NO", isNullable)
	}
	expectConstraint(testInstance, "item with NULL group key",
		remindersInsertItem(ctx, pool, "no_group", nil, nil), sqlStateNotNull, "")
}

func TestRemindersSoftReferences(testInstance *testing.T) {
	ctx, pool := remindersPool(testInstance)

	remindersMust(ctx, testInstance, pool,
		`INSERT INTO reminder_preferences (app_id, person_hash) VALUES ($1, $2)`, remindersApp, remindersPersonHash)

	expectConstraint(testInstance, "fire naming a missing group and item",
		remindersExec(ctx, pool,
			`INSERT INTO reminder_fires (app_id, target_kind, target_ref, type_id, item_key, group_key, period_key,
  period_tuple, status, slot_at, claimed_at)
VALUES ($1, 'person', $2, 't', 'no_item', 'no_group', $3, 'tuple', 'claimed', now(), now())`,
			remindersApp, remindersPersonHash, remindersPeriodKey(1)), "", "")
	expectConstraint(testInstance, "fire naming a missing destination",
		remindersInsertFire(ctx, pool, remindersApp, "group_destination", "987654", remindersPeriodKey(2), "claimed", nil, nil), "", "")
	expectConstraint(testInstance, "cursor naming a missing group",
		remindersExec(ctx, pool,
			`INSERT INTO reminder_digest_cursors (app_id, target_kind, target_ref, group_key, type_id, last_digest_at, created_at)
VALUES ($1, 'group_destination', '987654', 'no_group', 't', now(), now())`, remindersApp), "", "")
	expectConstraint(testInstance, "preference naming a missing group",
		remindersExec(ctx, pool,
			`INSERT INTO reminder_preference_groups (app_id, person_hash, group_key, opted_in) VALUES ($1, $2, 'no_group', true)`,
			remindersApp, remindersPersonHash), "", "")
	expectConstraint(testInstance, "preference naming a missing item",
		remindersExec(ctx, pool,
			`INSERT INTO reminder_preference_items (app_id, person_hash, item_key, muted) VALUES ($1, $2, 'no_item', true)`,
			remindersApp, remindersPersonHash), "", "")
	expectConstraint(testInstance, "preference type naming a missing destination",
		remindersExec(ctx, pool,
			`INSERT INTO reminder_preference_types (app_id, person_hash, type_id, personal_destination_ids)
VALUES ($1, $2, 'no_type', ARRAY[987654::bigint])`, remindersApp, remindersPersonHash), "", "")
}

// TestRemindersAppliesOverExistingDestinations loads the 0024 schema with an operator and an app-owned
// destination, applies 0025 and checks both rows are unchanged and the new constraint holds.
func TestRemindersAppliesOverExistingDestinations(testInstance *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), registryTestBudget)
	defer cancel()
	pool := pgtest.IsolatedPoolUpTo(ctx, testInstance, remindersVersion-1)

	for _, statement := range []string{
		`INSERT INTO destinations (name, type, sealed_secrets) VALUES ('op_row', 'webhook', '\x01')`,
		`INSERT INTO destinations (name, type, sealed_secrets, owner_kind, owner_app_id) VALUES ('owner_app_row', 'webhook', '\x02', 'app', 'owner_app')`,
	} {
		remindersMust(ctx, testInstance, pool, statement)
	}
	readRows := func() string {
		var summary string
		if scanErr := pool.QueryRow(ctx,
			`SELECT string_agg(id || ':' || name || ':' || owner_kind || ':' || coalesce(owner_app_id, ''), ',' ORDER BY id) FROM destinations`,
		).Scan(&summary); scanErr != nil {
			testInstance.Fatalf("read destinations: %v", scanErr)
		}
		return summary
	}
	before := readRows()

	loaded, loadErr := migrate.Load(migrations.FS)
	if loadErr != nil {
		testInstance.Fatalf("load migrations: %v", loadErr)
	}
	if _, runErr := migrate.Run(ctx, migrate.NewPGStore(pool), loaded, slog.New(slog.DiscardHandler)); runErr != nil {
		testInstance.Fatalf("apply 0025 over existing rows: %v", runErr)
	}
	if after := readRows(); after != before {
		testInstance.Fatalf("destinations changed across 0025: %q -> %q", before, after)
	}

	var constraintCount int
	if scanErr := pool.QueryRow(ctx,
		`SELECT count(*) FROM pg_constraint WHERE conrelid = 'destinations'::regclass AND conname = 'destinations_id_owner_app_key' AND contype = 'u'`,
	).Scan(&constraintCount); scanErr != nil || constraintCount != 1 {
		testInstance.Fatalf("destinations_id_owner_app_key count = %d (%v), want 1", constraintCount, scanErr)
	}
	if groupErr := remindersInsertGroup(ctx, pool, remindersApp, remindersGroup); groupErr != nil {
		testInstance.Fatalf("seed group: %v", groupErr)
	}
	link := func(name string) error {
		return remindersExec(ctx, pool,
			`INSERT INTO reminder_group_destinations (app_id, group_key, destination_id, slot_minute)
SELECT $1, $2, id, 0 FROM destinations WHERE name = $3`, remindersApp, remindersGroup, name)
	}
	expectConstraint(testInstance, "operator row over existing data", link("op_row"),
		sqlStateForeignKeyViolation, "reminder_group_destinations_destination_fk")
	expectConstraint(testInstance, "own row over existing data", link("owner_app_row"), "", "")
}

// TestReminderGroupsURLAppliesOverExistingGroups loads the 0028 schema with a group, applies 0029 and
// checks the old row reads back with a NULL url.
func TestReminderGroupsURLAppliesOverExistingGroups(testInstance *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), registryTestBudget)
	defer cancel()
	pool := pgtest.IsolatedPoolUpTo(ctx, testInstance, 28)
	remindersMust(ctx, testInstance, pool,
		`INSERT INTO reminder_groups (app_id, group_key, label) VALUES ($1, $2, 'label')`, remindersApp, remindersGroup)

	loaded, loadErr := migrate.Load(migrations.FS)
	if loadErr != nil {
		testInstance.Fatalf("load migrations: %v", loadErr)
	}
	if _, runErr := migrate.Run(ctx, migrate.NewPGStore(pool), loaded, slog.New(slog.DiscardHandler)); runErr != nil {
		testInstance.Fatalf("apply 0029 over existing rows: %v", runErr)
	}
	var link *string
	if scanErr := pool.QueryRow(ctx, `SELECT url FROM reminder_groups WHERE app_id = $1 AND group_key = $2`,
		remindersApp, remindersGroup).Scan(&link); scanErr != nil {
		testInstance.Fatalf("read old group: %v", scanErr)
	}
	if link != nil {
		testInstance.Fatalf("old group url = %q, want NULL", *link)
	}
}

// TestReminderPreferenceDestinationIDsAppliesOverExistingRows loads the 0029 schema with a type row that
// names one destination and one that names none, applies 0030 and checks the first reads back as a list
// of one, the second as NULL, and the list check holds.
func TestReminderPreferenceDestinationIDsAppliesOverExistingRows(testInstance *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), registryTestBudget)
	defer cancel()
	pool := pgtest.IsolatedPoolUpTo(ctx, testInstance, 29)
	remindersMust(ctx, testInstance, pool,
		`INSERT INTO reminder_preferences (app_id, person_hash) VALUES ($1, $2)`, remindersApp, remindersPersonHash)
	remindersMust(ctx, testInstance, pool,
		`INSERT INTO reminder_preference_types (app_id, person_hash, type_id, personal_destination_id) VALUES ($1, $2, 'with_id', 9)`,
		remindersApp, remindersPersonHash)
	remindersMust(ctx, testInstance, pool,
		`INSERT INTO reminder_preference_types (app_id, person_hash, type_id) VALUES ($1, $2, 'no_id')`,
		remindersApp, remindersPersonHash)

	loaded, loadErr := migrate.Load(migrations.FS)
	if loadErr != nil {
		testInstance.Fatalf("load migrations: %v", loadErr)
	}
	if _, runErr := migrate.Run(ctx, migrate.NewPGStore(pool), loaded, slog.New(slog.DiscardHandler)); runErr != nil {
		testInstance.Fatalf("apply 0030 over existing rows: %v", runErr)
	}
	readIDs := func(typeID string) []int64 {
		var ids []int64
		if scanErr := pool.QueryRow(ctx,
			`SELECT personal_destination_ids FROM reminder_preference_types WHERE app_id = $1 AND person_hash = $2 AND type_id = $3`,
			remindersApp, remindersPersonHash, typeID).Scan(&ids); scanErr != nil {
			testInstance.Fatalf("read %s: %v", typeID, scanErr)
		}
		return ids
	}
	if ids := readIDs("with_id"); len(ids) != 1 || ids[0] != 9 {
		testInstance.Fatalf("migrated ids = %v, want [9]", ids)
	}
	if ids := readIDs("no_id"); ids != nil {
		testInstance.Fatalf("null row ids = %v, want nil", ids)
	}
	const idsCheck = "reminder_preference_types_destination_ids_check"
	for label, statement := range map[string]string{
		"empty list":   `INSERT INTO reminder_preference_types (app_id, person_hash, type_id, personal_destination_ids) VALUES ($1, $2, 'bad1', '{}')`,
		"zero id":      `INSERT INTO reminder_preference_types (app_id, person_hash, type_id, personal_destination_ids) VALUES ($1, $2, 'bad2', '{0}')`,
		"over the cap": `INSERT INTO reminder_preference_types (app_id, person_hash, type_id, personal_destination_ids) SELECT $1, $2, 'bad3', array_agg(n::bigint) FROM generate_series(1, 51) AS n`,
		"negative id":  `INSERT INTO reminder_preference_types (app_id, person_hash, type_id, personal_destination_ids) VALUES ($1, $2, 'bad4', '{3,-1}')`,
	} {
		expectConstraint(testInstance, label, remindersExec(ctx, pool, statement, remindersApp, remindersPersonHash),
			sqlStateCheckViolation, idsCheck)
	}
}
