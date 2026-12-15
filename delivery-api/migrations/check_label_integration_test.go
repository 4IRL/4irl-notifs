//go:build integration

package migrations_test

import (
	"context"
	"errors"
	"log/slog"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgconn"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/migrate"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/pgtest"
	"github.com/4IRL/4irl-notifs/delivery-api/migrations"
)

const (
	checkLabelVersion    = 21
	checkLabelConstraint = "heartbeat_checks_label_check"
)

// TestCheckLabelAppliesOverExistingChecks loads the 0020 schema with a push and a probe check,
// applies 0021 and checks both read label NULL with their other columns unchanged.
func TestCheckLabelAppliesOverExistingChecks(testInstance *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), registryTestBudget)
	defer cancel()
	pool := pgtest.IsolatedPoolUpTo(ctx, testInstance, checkLabelVersion-1)

	var pushID, probeID int64
	if scanErr := pool.QueryRow(ctx, insertPushCheckSQL, "legacy_push").Scan(&pushID); scanErr != nil {
		testInstance.Fatalf("seed push check: %v", scanErr)
	}
	if scanErr := pool.QueryRow(ctx, insertPushCheckSQL, "legacy_probe").Scan(&probeID); scanErr != nil {
		testInstance.Fatalf("seed probe check: %v", scanErr)
	}
	if _, execErr := pool.Exec(ctx,
		`INSERT INTO heartbeat_check_probes (check_id, url, expected_statuses, timeout_seconds, interval_seconds, next_probe_at)
VALUES ($1, 'https://example.com/health', ARRAY[200], 5, 60, now())`, probeID); execErr != nil {
		testInstance.Fatalf("seed probe in the 0020 schema: %v", execErr)
	}

	type snapshot struct {
		appID, name   string
		period, grace int
		state         string
	}
	read := func(checkID int64) snapshot {
		var got snapshot
		if scanErr := pool.QueryRow(ctx,
			`SELECT app_id, name, period_seconds, grace_seconds, state FROM heartbeat_checks WHERE id = $1`, checkID,
		).Scan(&got.appID, &got.name, &got.period, &got.grace, &got.state); scanErr != nil {
			testInstance.Fatalf("read check %d: %v", checkID, scanErr)
		}
		return got
	}
	pushBefore, probeBefore := read(pushID), read(probeID)

	loaded, loadErr := migrate.Load(migrations.FS)
	if loadErr != nil {
		testInstance.Fatalf("load migrations: %v", loadErr)
	}
	if _, runErr := migrate.Run(ctx, migrate.NewPGStore(pool), loaded, slog.New(slog.DiscardHandler)); runErr != nil {
		testInstance.Fatalf("apply 0021 over existing rows: %v", runErr)
	}

	for _, checkID := range []int64{pushID, probeID} {
		var isNull bool
		if scanErr := pool.QueryRow(ctx, `SELECT label IS NULL FROM heartbeat_checks WHERE id = $1`, checkID).Scan(&isNull); scanErr != nil {
			testInstance.Fatalf("read label: %v", scanErr)
		}
		if !isNull {
			testInstance.Fatalf("check %d label is not NULL after 0021", checkID)
		}
	}
	if read(pushID) != pushBefore || read(probeID) != probeBefore {
		testInstance.Fatal("existing check columns changed across 0021")
	}
}

func TestCheckLabelConstraint(testInstance *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), registryTestBudget)
	defer cancel()
	pool := pgtest.IsolatedPool(ctx, testInstance)

	var checkID int64
	if scanErr := pool.QueryRow(ctx, insertPushCheckSQL, "label_target").Scan(&checkID); scanErr != nil {
		testInstance.Fatalf("seed check: %v", scanErr)
	}
	setLabel := func(label any) error {
		_, execErr := pool.Exec(ctx, `UPDATE heartbeat_checks SET label = $2 WHERE id = $1`, checkID, label)
		return execErr
	}

	rejected := []struct {
		name  string
		label string
	}{
		{"empty", ""},
		{"leading space", " x"},
		{"trailing space", "x "},
		{"81 code points", strings.Repeat("é", 81)},
	}
	for _, testCase := range rejected {
		execErr := setLabel(testCase.label)
		expectSQLState(testInstance, testCase.name, execErr, sqlStateCheckViolation)
		var pgErr *pgconn.PgError
		if !errors.As(execErr, &pgErr) || pgErr.ConstraintName != checkLabelConstraint {
			testInstance.Fatalf("%s: constraint = %v, want %s", testCase.name, execErr, checkLabelConstraint)
		}
	}

	expectSQLState(testInstance, "NULL label", setLabel(nil), "")
	expectSQLState(testInstance, "80 multi-byte code points", setLabel(strings.Repeat("é", 80)), "")
}
