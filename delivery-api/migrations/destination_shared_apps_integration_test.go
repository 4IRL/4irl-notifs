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
	destinationSharedAppsVersion    = 24
	destinationSharedAppsConstraint = "destination_shared_apps_app_id_format_check"
)

// TestDestinationSharedAppsAppliesOverExistingDestinations loads the 0023 schema with an operator and an
// app-owned destination, applies 0024 and checks both rows are unchanged and the share table is empty.
func TestDestinationSharedAppsAppliesOverExistingDestinations(testInstance *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), registryTestBudget)
	defer cancel()
	pool := pgtest.IsolatedPoolUpTo(ctx, testInstance, destinationSharedAppsVersion-1)

	for _, statement := range []string{
		`INSERT INTO destinations (name, type, sealed_secrets) VALUES ('op_row', 'webhook', '\x01')`,
		`INSERT INTO destinations (name, type, sealed_secrets, owner_kind, owner_app_id) VALUES ('urls4irl_row', 'webhook', '\x02', 'app', 'urls4irl')`,
	} {
		if _, execErr := pool.Exec(ctx, statement); execErr != nil {
			testInstance.Fatalf("seed destination in the 0023 schema: %v", execErr)
		}
	}
	readRows := func() string {
		var summary string
		if scanErr := pool.QueryRow(ctx,
			`SELECT string_agg(name || ':' || owner_kind || ':' || coalesce(owner_app_id, ''), ',' ORDER BY name) FROM destinations`,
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
		testInstance.Fatalf("apply 0024 over existing rows: %v", runErr)
	}

	if after := readRows(); after != before {
		testInstance.Fatalf("destinations changed across 0024: %q -> %q", before, after)
	}
	var count int
	if scanErr := pool.QueryRow(ctx, `SELECT count(*) FROM destination_shared_apps`).Scan(&count); scanErr != nil {
		testInstance.Fatalf("count destination_shared_apps: %v", scanErr)
	}
	if count != 0 {
		testInstance.Fatalf("destination_shared_apps has %d rows after 0024, want 0", count)
	}
}

func TestDestinationSharedAppsConstraintAndCascade(testInstance *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), registryTestBudget)
	defer cancel()
	pool := pgtest.IsolatedPool(ctx, testInstance)

	var destinationID int64
	if scanErr := pool.QueryRow(ctx,
		`INSERT INTO destinations (name, type, sealed_secrets, owner_kind, owner_app_id)
VALUES ('owner_app_dest', 'webhook', '\x01', 'app', 'owner_app') RETURNING id`,
	).Scan(&destinationID); scanErr != nil {
		testInstance.Fatalf("seed destination: %v", scanErr)
	}
	insert := func(appID string) error {
		_, execErr := pool.Exec(ctx,
			`INSERT INTO destination_shared_apps (destination_id, app_id) VALUES ($1, $2)`, destinationID, appID)
		return execErr
	}

	for _, badAppID := range []string{"", "Upper", "has-dash", "star*", "_lead", "chores4irl*"} {
		execErr := insert(badAppID)
		expectSQLState(testInstance, "bad app id "+badAppID, execErr, sqlStateCheckViolation)
		var pgErr *pgconn.PgError
		if !errors.As(execErr, &pgErr) || pgErr.ConstraintName != destinationSharedAppsConstraint {
			testInstance.Fatalf("%q: constraint = %v, want %s", badAppID, execErr, destinationSharedAppsConstraint)
		}
	}
	expectSQLState(testInstance, "valid app id", insert("chores4irl"), "")
	expectSQLState(testInstance, "second valid app id", insert("chores4irlbackup"), "")

	if _, execErr := pool.Exec(ctx, `DELETE FROM destinations WHERE id = $1`, destinationID); execErr != nil {
		testInstance.Fatalf("delete destination: %v", execErr)
	}
	var count int
	if scanErr := pool.QueryRow(ctx, `SELECT count(*) FROM destination_shared_apps`).Scan(&count); scanErr != nil {
		testInstance.Fatalf("count shares: %v", scanErr)
	}
	if count != 0 {
		testInstance.Fatalf("%d share rows survive the destination delete, want 0", count)
	}
}
