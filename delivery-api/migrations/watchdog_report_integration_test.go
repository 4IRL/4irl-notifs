//go:build integration

package migrations_test

import (
	"context"
	"errors"
	"testing"

	"github.com/jackc/pgx/v5/pgconn"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/pgtest"
)

func expectConstraintName(testInstance *testing.T, statement string, err error, wantName string) {
	testInstance.Helper()
	var pgErr *pgconn.PgError
	if !errors.As(err, &pgErr) {
		testInstance.Fatalf("%s: error = %v, want a PgError", statement, err)
	}
	if pgErr.ConstraintName != wantName {
		testInstance.Fatalf("%s: constraint = %q, want %q", statement, pgErr.ConstraintName, wantName)
	}
}

func TestWatchdogReportTable(testInstance *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), registryTestBudget)
	defer cancel()
	pool := pgtest.IsolatedPool(ctx, testInstance)

	var exists bool
	if readErr := pool.QueryRow(ctx, `SELECT to_regclass('watchdog_report') IS NOT NULL`).Scan(&exists); readErr != nil {
		testInstance.Fatalf("check table: %v", readErr)
	}
	if !exists {
		testInstance.Fatalf("watchdog_report table does not exist")
	}

	const insertSQL = `INSERT INTO watchdog_report (singleton, run_at, reported_at, targets) VALUES ($1, now(), now(), $2::jsonb)`

	_, secondErr := pool.Exec(ctx, insertSQL, false, `[]`)
	expectSQLState(testInstance, "insert singleton=false", secondErr, sqlStateCheckViolation)
	expectConstraintName(testInstance, "insert singleton=false", secondErr, "watchdog_report_singleton")

	_, objectErr := pool.Exec(ctx, insertSQL, true, `{}`)
	expectSQLState(testInstance, "insert non-array targets", objectErr, sqlStateCheckViolation)
	expectConstraintName(testInstance, "insert non-array targets", objectErr, "watchdog_report_targets_array")

	_, validErr := pool.Exec(ctx, insertSQL, true, `[]`)
	expectSQLState(testInstance, "insert valid row", validErr, "")

	_, duplicateErr := pool.Exec(ctx, insertSQL, true, `[]`)
	expectSQLState(testInstance, "insert second singleton=true", duplicateErr, "23505")
}
