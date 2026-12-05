//go:build integration

package migrations_test

import (
	"context"
	"errors"
	"log/slog"
	"testing"

	"github.com/jackc/pgx/v5/pgconn"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/migrate"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/pgtest"
	"github.com/4IRL/4irl-notifs/delivery-api/migrations"
)

const (
	externalProbesVersion = 20

	insertExternalProbeSQL = `INSERT INTO heartbeat_check_probes
(check_id, url, expected_statuses, timeout_seconds, interval_seconds, next_probe_at, external, sealed_access_headers)
VALUES ($1, 'https://example.com/health', ARRAY[200], 5, 60, now(), $2, $3)`

	externalNoAccessConstraint = "heartbeat_check_probes_external_no_access_check"
)

// expectExclusivityViolation fails unless err is the external/access-token CHECK violation, by
// SQLSTATE and constraint name, so a different CHECK failing cannot satisfy it.
func expectExclusivityViolation(testInstance *testing.T, statement string, err error) {
	testInstance.Helper()
	expectSQLState(testInstance, statement, err, sqlStateCheckViolation)
	var pgErr *pgconn.PgError
	if !errors.As(err, &pgErr) || pgErr.ConstraintName != externalNoAccessConstraint {
		testInstance.Fatalf("%s: constraint = %v, want %s", statement, err, externalNoAccessConstraint)
	}
}

// TestExternalProbesApplyOverExistingProbes loads the 0019 schema with a probe row, applies 0020
// and checks the existing row reads back external=false.
func TestExternalProbesApplyOverExistingProbes(testInstance *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), registryTestBudget)
	defer cancel()
	pool := pgtest.IsolatedPoolUpTo(ctx, testInstance, externalProbesVersion-1)

	var checkID int64
	if scanErr := pool.QueryRow(ctx, insertPushCheckSQL, "legacy_probe").Scan(&checkID); scanErr != nil {
		testInstance.Fatalf("seed check: %v", scanErr)
	}
	if _, execErr := pool.Exec(ctx,
		`INSERT INTO heartbeat_check_probes (check_id, url, expected_statuses, timeout_seconds, interval_seconds, next_probe_at)
VALUES ($1, 'https://example.com/health', ARRAY[200], 5, 60, now())`, checkID); execErr != nil {
		testInstance.Fatalf("seed probe in the 0019 schema: %v", execErr)
	}

	loaded, loadErr := migrate.Load(migrations.FS)
	if loadErr != nil {
		testInstance.Fatalf("load migrations: %v", loadErr)
	}
	if _, runErr := migrate.Run(ctx, migrate.NewPGStore(pool), loaded, slog.New(slog.DiscardHandler)); runErr != nil {
		testInstance.Fatalf("apply 0020 over existing rows: %v", runErr)
	}

	var external bool
	if scanErr := pool.QueryRow(ctx, `SELECT external FROM heartbeat_check_probes WHERE check_id = $1`, checkID).Scan(&external); scanErr != nil {
		testInstance.Fatalf("read external: %v", scanErr)
	}
	if external {
		testInstance.Fatal("existing probe row external = true after 0020, want false")
	}
}

func TestExternalProbesDefaultAndAccessExclusivity(testInstance *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), registryTestBudget)
	defer cancel()
	pool := pgtest.IsolatedPool(ctx, testInstance)

	seed := func(name string) int64 {
		var checkID int64
		if scanErr := pool.QueryRow(ctx, insertPushCheckSQL, name).Scan(&checkID); scanErr != nil {
			testInstance.Fatalf("seed check %s: %v", name, scanErr)
		}
		return checkID
	}

	defaultID := seed("default_external")
	if _, execErr := pool.Exec(ctx,
		`INSERT INTO heartbeat_check_probes (check_id, url, expected_statuses, timeout_seconds, interval_seconds, next_probe_at)
VALUES ($1, 'https://example.com/health', ARRAY[200], 5, 60, now())`, defaultID); execErr != nil {
		testInstance.Fatalf("insert probe without external: %v", execErr)
	}
	var external bool
	if scanErr := pool.QueryRow(ctx, `SELECT external FROM heartbeat_check_probes WHERE check_id = $1`, defaultID).Scan(&external); scanErr != nil {
		testInstance.Fatalf("read external: %v", scanErr)
	}
	if external {
		testInstance.Fatal("external defaults to true, want false")
	}

	sealed := []byte{1, 2, 3}
	// external with no sealed bytes, and sealed bytes with external off, are both accepted.
	_, execErr := pool.Exec(ctx, insertExternalProbeSQL, seed("external_plain"), true, nil)
	expectSQLState(testInstance, "external without sealed bytes", execErr, "")
	_, execErr = pool.Exec(ctx, insertExternalProbeSQL, seed("sealed_internal"), false, sealed)
	expectSQLState(testInstance, "sealed bytes without external", execErr, "")

	// external with sealed bytes violates the CHECK, on insert and on update.
	_, execErr = pool.Exec(ctx, insertExternalProbeSQL, seed("external_sealed"), true, sealed)
	expectExclusivityViolation(testInstance, "external with sealed bytes", execErr)

	sealedID := seed("sealed_then_external")
	if _, insertErr := pool.Exec(ctx, insertExternalProbeSQL, sealedID, false, sealed); insertErr != nil {
		testInstance.Fatalf("insert sealed probe: %v", insertErr)
	}
	_, execErr = pool.Exec(ctx, `UPDATE heartbeat_check_probes SET external = true WHERE check_id = $1`, sealedID)
	expectExclusivityViolation(testInstance, "turn external on with sealed bytes", execErr)
}
