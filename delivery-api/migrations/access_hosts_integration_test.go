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
	accessHostsVersion    = 22
	accessHostsConstraint = "access_hosts_host_check"
)

// TestAccessHostsAppliesOverExistingChecks loads the 0021 schema with a push check and an external probe
// check, applies 0023 and checks both rows are unchanged and the new table is empty.
func TestAccessHostsAppliesOverExistingChecks(testInstance *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), registryTestBudget)
	defer cancel()
	pool := pgtest.IsolatedPoolUpTo(ctx, testInstance, accessHostsVersion-1)

	var pushID, probeID int64
	if scanErr := pool.QueryRow(ctx, insertPushCheckSQL, "legacy_push").Scan(&pushID); scanErr != nil {
		testInstance.Fatalf("seed push check: %v", scanErr)
	}
	if scanErr := pool.QueryRow(ctx, insertPushCheckSQL, "legacy_external").Scan(&probeID); scanErr != nil {
		testInstance.Fatalf("seed probe check: %v", scanErr)
	}
	if _, execErr := pool.Exec(ctx,
		`INSERT INTO heartbeat_check_probes (check_id, url, expected_statuses, timeout_seconds, interval_seconds, next_probe_at, external)
VALUES ($1, 'https://example.com/health', ARRAY[200], 5, 60, now(), true)`, probeID); execErr != nil {
		testInstance.Fatalf("seed external probe in the 0021 schema: %v", execErr)
	}

	type snapshot struct {
		appID, name   string
		period, grace int
		state         string
		url           *string
		external      *bool
	}
	read := func(checkID int64) snapshot {
		var got snapshot
		if scanErr := pool.QueryRow(ctx,
			`SELECT c.app_id, c.name, c.period_seconds, c.grace_seconds, c.state, p.url, p.external
FROM heartbeat_checks c LEFT JOIN heartbeat_check_probes p ON p.check_id = c.id WHERE c.id = $1`, checkID,
		).Scan(&got.appID, &got.name, &got.period, &got.grace, &got.state, &got.url, &got.external); scanErr != nil {
			testInstance.Fatalf("read check %d: %v", checkID, scanErr)
		}
		return got
	}
	equal := func(left, right snapshot) bool {
		return left.appID == right.appID && left.name == right.name && left.period == right.period &&
			left.grace == right.grace && left.state == right.state &&
			(left.url == nil) == (right.url == nil) && (left.external == nil) == (right.external == nil) &&
			(left.url == nil || *left.url == *right.url) && (left.external == nil || *left.external == *right.external)
	}
	pushBefore, probeBefore := read(pushID), read(probeID)

	loaded, loadErr := migrate.Load(migrations.FS)
	if loadErr != nil {
		testInstance.Fatalf("load migrations: %v", loadErr)
	}
	if _, runErr := migrate.Run(ctx, migrate.NewPGStore(pool), loaded, slog.New(slog.DiscardHandler)); runErr != nil {
		testInstance.Fatalf("apply 0023 over existing rows: %v", runErr)
	}

	if !equal(read(pushID), pushBefore) || !equal(read(probeID), probeBefore) {
		testInstance.Fatal("existing check rows changed across 0023")
	}
	var count int
	if scanErr := pool.QueryRow(ctx, `SELECT count(*) FROM access_hosts`).Scan(&count); scanErr != nil {
		testInstance.Fatalf("count access_hosts: %v", scanErr)
	}
	if count != 0 {
		testInstance.Fatalf("access_hosts has %d rows after 0023, want 0", count)
	}
}

func TestAccessHostsConstraint(testInstance *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), registryTestBudget)
	defer cancel()
	pool := pgtest.IsolatedPool(ctx, testInstance)

	insert := func(host string) error {
		_, execErr := pool.Exec(ctx, `INSERT INTO access_hosts (host, created_at) VALUES ($1, now())`, host)
		return execErr
	}

	rejected := []struct {
		name string
		host string
	}{
		{"uppercase", "App.Example.com"},
		{"trailing dot", "app.example.com."},
		{"single label", "intranet"},
		{"port", "app.example.com:443"},
		{"underscore", "my_app.example.com"},
		{"leading hyphen label", "-app.example.com"},
		{"empty label", "app..example.com"},
		{"254 chars", strings.Repeat("a.", 125) + "bcde"},
		{"trailing hyphen label", "app-.example.com"},
	}
	for _, testCase := range rejected {
		execErr := insert(testCase.host)
		expectSQLState(testInstance, testCase.name, execErr, sqlStateCheckViolation)
		var pgErr *pgconn.PgError
		if !errors.As(execErr, &pgErr) || pgErr.ConstraintName != accessHostsConstraint {
			testInstance.Fatalf("%s: constraint = %v, want %s", testCase.name, execErr, accessHostsConstraint)
		}
	}

	expectSQLState(testInstance, "valid host", insert("app.example.com"), "")
	expectSQLState(testInstance, "valid hyphenated host", insert("my-app.sub.example.co.uk"), "")
	expectSQLState(testInstance, "253 chars", insert(strings.Repeat("a.", 125)+"bcd"), "")
	expectSQLState(testInstance, "shortest valid host", insert("a.b"), "")
}
