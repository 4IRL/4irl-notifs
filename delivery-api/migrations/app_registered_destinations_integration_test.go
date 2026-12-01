//go:build integration

package migrations_test

import (
	"bytes"
	"context"
	"log/slog"
	"testing"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/migrate"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/pgtest"
	"github.com/4IRL/4irl-notifs/delivery-api/migrations"
)

const (
	appRegisteredDestinationsVersion = 17

	goneDisableReason = "destination reported gone (410 or equivalent)"
)

func TestAppRegisteredDestinationsBackfill(testInstance *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), registryTestBudget)
	defer cancel()
	pool := pgtest.IsolatedPoolUpTo(ctx, testInstance, appRegisteredDestinationsVersion-1)

	seedStatements := []string{
		`INSERT INTO destinations (name, type, sealed_secrets) VALUES ('op_enabled', 'webhook', '\x01')`,
		`INSERT INTO destinations (name, type, sealed_secrets, owner_kind, owner_app_id) VALUES ('urls4irl_hook', 'webhook', '\x02', 'app', 'urls4irl')`,
		`INSERT INTO destinations (name, type, sealed_secrets, owner_kind, owner_app_id, enabled, disabled_reason)
		 VALUES ('urls4irl_gone', 'webhook', '\x03', 'app', 'urls4irl', false, '` + goneDisableReason + `')`,
		`INSERT INTO destinations (name, type, sealed_secrets, enabled, disabled_reason) VALUES ('op_off', 'webhook', '\x04', false, 'manual')`,
	}
	for _, statement := range seedStatements {
		if _, seedErr := pool.Exec(ctx, statement); seedErr != nil {
			testInstance.Fatalf("seed %q: %v", statement, seedErr)
		}
	}

	loaded, loadErr := migrate.Load(migrations.FS)
	if loadErr != nil {
		testInstance.Fatalf("load migrations: %v", loadErr)
	}
	if _, runErr := migrate.Run(ctx, migrate.NewPGStore(pool), loaded, slog.New(slog.DiscardHandler)); runErr != nil {
		testInstance.Fatalf("apply 0017 over existing rows: %v", runErr)
	}

	wantRows := []struct {
		name             string
		kind             string
		sealed           []byte
		filledBy         string
		manifestDeclared bool
		disabledBy       *string
	}{
		{name: "op_enabled", kind: "health", sealed: []byte{1}, filledBy: "operator"},
		{name: "urls4irl_hook", kind: "business", sealed: []byte{2}, filledBy: "app", manifestDeclared: true},
		{name: "urls4irl_gone", kind: "business", sealed: []byte{3}, filledBy: "app", manifestDeclared: true, disabledBy: textPtr("system")},
		{name: "op_off", kind: "health", sealed: []byte{4}, filledBy: "operator", disabledBy: textPtr("operator")},
	}
	for _, want := range wantRows {
		var (
			kind, filledBy, lastChangedBy string
			sealed                        []byte
			manifestDeclared              bool
			disabledBy                    *string
			changedAtMatchesCreated       bool
		)
		readErr := pool.QueryRow(ctx,
			`SELECT kind, sealed_secrets, filled_by, manifest_declared, disabled_by, last_changed_by, last_changed_at = created_at
			   FROM destinations WHERE name = $1`, want.name,
		).Scan(&kind, &sealed, &filledBy, &manifestDeclared, &disabledBy, &lastChangedBy, &changedAtMatchesCreated)
		if readErr != nil {
			testInstance.Fatalf("read %s: %v", want.name, readErr)
		}
		if kind != want.kind || !bytes.Equal(sealed, want.sealed) || filledBy != want.filledBy ||
			manifestDeclared != want.manifestDeclared || lastChangedBy != "operator" || !changedAtMatchesCreated {
			testInstance.Errorf("%s: kind=%s sealed=%v filled_by=%s manifest_declared=%v last_changed_by=%s at=created:%v",
				want.name, kind, sealed, filledBy, manifestDeclared, lastChangedBy, changedAtMatchesCreated)
		}
		if (disabledBy == nil) != (want.disabledBy == nil) || (disabledBy != nil && *disabledBy != *want.disabledBy) {
			testInstance.Errorf("%s: disabled_by = %v, want %v", want.name, disabledBy, want.disabledBy)
		}
	}
}

func textPtr(value string) *string { return &value }

func TestAppRegisteredDestinationsConstraints(testInstance *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), registryTestBudget)
	defer cancel()
	pool := pgtest.IsolatedPool(ctx, testInstance)

	testCases := []struct {
		label     string
		statement string
		wantState string
	}{
		{label: "pending webhook inserts", statement: `INSERT INTO destinations (name, type, sealed_secrets, filled_by) VALUES ('p_webhook', 'webhook', NULL, NULL)`},
		{label: "pending discord inserts", statement: `INSERT INTO destinations (name, type, sealed_secrets, filled_by) VALUES ('p_discord', 'discord', NULL, NULL)`},
		{label: "disabled without disabled_by", statement: `INSERT INTO destinations (name, type, sealed_secrets, enabled) VALUES ('c1', 'webhook', '\x01', false)`, wantState: sqlStateCheckViolation},
		{label: "enabled with disabled_by", statement: `INSERT INTO destinations (name, type, sealed_secrets, disabled_by) VALUES ('c2', 'webhook', '\x01', 'operator')`, wantState: sqlStateCheckViolation},
		{label: "pending ntfy", statement: `INSERT INTO destinations (name, type, sealed_secrets, filled_by) VALUES ('c3', 'ntfy', NULL, NULL)`, wantState: sqlStateCheckViolation},
		{label: "null secrets with filled_by", statement: `INSERT INTO destinations (name, type, sealed_secrets, filled_by) VALUES ('c4', 'webhook', NULL, 'app')`, wantState: sqlStateCheckViolation},
		{label: "secrets with null filled_by", statement: `INSERT INTO destinations (name, type, sealed_secrets, filled_by) VALUES ('c5', 'webhook', '\x01', NULL)`, wantState: sqlStateCheckViolation},
		{label: "kind other", statement: `INSERT INTO destinations (name, type, sealed_secrets, kind) VALUES ('c6', 'webhook', '\x01', 'other')`, wantState: sqlStateCheckViolation},
		{label: "last_changed_by system", statement: `INSERT INTO destinations (name, type, sealed_secrets, last_changed_by) VALUES ('c7', 'webhook', '\x01', 'system')`, wantState: sqlStateCheckViolation},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.label, func(subTest *testing.T) {
			_, execErr := pool.Exec(ctx, testCase.statement)
			expectSQLState(subTest, testCase.label, execErr, testCase.wantState)
		})
	}
}
