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
	destinationManifestFormVersion    = 22
	destinationManifestFormConstraint = "destinations_manifest_form_check"
)

// TestDestinationManifestFormAppliesOverExistingRows loads the 0021 schema with an app-owned declared
// row and an operator row, applies 0022 and checks both read manifest_form NULL, otherwise unchanged.
func TestDestinationManifestFormAppliesOverExistingRows(testInstance *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), registryTestBudget)
	defer cancel()
	pool := pgtest.IsolatedPoolUpTo(ctx, testInstance, destinationManifestFormVersion-1)

	if _, execErr := pool.Exec(ctx,
		`INSERT INTO destinations (name, type, owner_kind, owner_app_id, manifest_declared, sealed_secrets)
VALUES ('someapp_declared', 'ntfy', 'app', 'someapp', true, $1)`, placeholderSealedSecrets); execErr != nil {
		testInstance.Fatalf("seed app row: %v", execErr)
	}
	if _, execErr := pool.Exec(ctx,
		`INSERT INTO destinations (name, type, sealed_secrets) VALUES ('operator_row', 'ntfy', $1)`,
		placeholderSealedSecrets); execErr != nil {
		testInstance.Fatalf("seed operator row: %v", execErr)
	}

	type snapshot struct {
		ownerKind string
		declared  bool
		enabled   bool
	}
	read := func(name string) snapshot {
		var got snapshot
		if scanErr := pool.QueryRow(ctx,
			`SELECT owner_kind, manifest_declared, enabled FROM destinations WHERE name = $1`, name,
		).Scan(&got.ownerKind, &got.declared, &got.enabled); scanErr != nil {
			testInstance.Fatalf("read %s: %v", name, scanErr)
		}
		return got
	}
	appBefore, operatorBefore := read("someapp_declared"), read("operator_row")

	loaded, loadErr := migrate.Load(migrations.FS)
	if loadErr != nil {
		testInstance.Fatalf("load migrations: %v", loadErr)
	}
	if _, runErr := migrate.Run(ctx, migrate.NewPGStore(pool), loaded, slog.New(slog.DiscardHandler)); runErr != nil {
		testInstance.Fatalf("apply 0022 over existing rows: %v", runErr)
	}

	for _, name := range []string{"someapp_declared", "operator_row"} {
		var isNull bool
		if scanErr := pool.QueryRow(ctx, `SELECT manifest_form IS NULL FROM destinations WHERE name = $1`, name).Scan(&isNull); scanErr != nil {
			testInstance.Fatalf("read manifest_form: %v", scanErr)
		}
		if !isNull {
			testInstance.Fatalf("%s manifest_form is not NULL after 0022", name)
		}
	}
	if read("someapp_declared") != appBefore || read("operator_row") != operatorBefore {
		testInstance.Fatal("existing destination columns changed across 0022")
	}
}

func TestDestinationManifestFormConstraint(testInstance *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), registryTestBudget)
	defer cancel()
	pool := pgtest.IsolatedPool(ctx, testInstance)

	if _, execErr := pool.Exec(ctx,
		`INSERT INTO destinations (name, type, sealed_secrets) VALUES ('form_target', 'ntfy', $1)`,
		placeholderSealedSecrets); execErr != nil {
		testInstance.Fatalf("seed destination: %v", execErr)
	}
	setForm := func(form any) error {
		_, execErr := pool.Exec(ctx, `UPDATE destinations SET manifest_form = $1 WHERE name = 'form_target'`, form)
		return execErr
	}

	for _, rejected := range []string{"Env", "", "other"} {
		execErr := setForm(rejected)
		expectSQLState(testInstance, "form "+rejected, execErr, sqlStateCheckViolation)
		var pgErr *pgconn.PgError
		if !errors.As(execErr, &pgErr) || pgErr.ConstraintName != destinationManifestFormConstraint {
			testInstance.Fatalf("form %q: constraint = %v, want %s", rejected, execErr, destinationManifestFormConstraint)
		}
	}
	expectSQLState(testInstance, "env", setForm("env"), "")
	expectSQLState(testInstance, "runtime", setForm("runtime"), "")
	expectSQLState(testInstance, "NULL", setForm(nil), "")
}
