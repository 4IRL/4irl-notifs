//go:build integration

// Package pgtest gives integration tests an isolated, fully migrated schema on
// the local delivery-postgres. It is test-only (integration build tag).
package pgtest

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"log/slog"
	"os"
	"slices"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/migrate"
	"github.com/4IRL/4irl-notifs/delivery-api/migrations"
)

const (
	defaultDSN     = "postgres://delivery:delivery-local-dev@127.0.0.1:18300/delivery?sslmode=disable"
	schemaPrefix   = "pgtest_"
	schemaRandSize = 8 // bytes, rendered as 16 hex characters
	cleanupBudget  = 10 * time.Second
	// adminPoolMaxConns bounds the schema create/drop pool: it runs one statement at a time.
	adminPoolMaxConns = 2
	// isolatedPoolMaxConns caps the per-test pool. The local Postgres allows 20 connections (3 reserved) and
	// delivery-api's own pool holds 8, so a pool that grows to one connection per CPU plus tests that fan out
	// 8 goroutines left no headroom ("too many clients already"); extra goroutines queue on the pool instead.
	isolatedPoolMaxConns = 6
)

// DSN returns the local-only delivery-postgres DSN. make
// delivery-integration-test derives NOTIFS_DELIVERY_TEST_DSN from the
// worktree's DELIVERY_PORT.
func DSN() string {
	if value := os.Getenv("NOTIFS_DELIVERY_TEST_DSN"); value != "" {
		return value
	}
	return defaultDSN
}

// IsolatedPool creates a throwaway schema, applies every embedded migration
// into it, and returns a pool whose search_path is that schema. The pool is
// closed and the schema dropped when the test ends.
func IsolatedPool(ctx context.Context, testInstance *testing.T) *pgxpool.Pool {
	testInstance.Helper()
	return newIsolatedPool(ctx, testInstance, 0)
}

// IsolatedPoolUpTo is IsolatedPool but applies only the embedded migrations up
// to and including lastVersion, so a test can load rows in an older schema and
// then run the remaining migrations (migrate.Run skips what is applied).
func IsolatedPoolUpTo(ctx context.Context, testInstance *testing.T, lastVersion int) *pgxpool.Pool {
	testInstance.Helper()
	return newIsolatedPool(ctx, testInstance, lastVersion)
}

// newIsolatedPool builds the schema and pool; lastVersion <= 0 applies every
// embedded migration.
func newIsolatedPool(ctx context.Context, testInstance *testing.T, lastVersion int) *pgxpool.Pool {
	testInstance.Helper()

	adminConfig, parseErr := pgxpool.ParseConfig(DSN())
	if parseErr != nil {
		testInstance.Fatalf("parse test dsn: %v", parseErr)
	}
	// The admin pool only creates and drops the schema; the pgx default (one connection per CPU) would let
	// each test hold many idle connections against the local Postgres' small max_connections.
	isolatedMaxConns := min(adminConfig.MaxConns, isolatedPoolMaxConns)
	adminConfig.MaxConns = adminPoolMaxConns
	adminPool, adminErr := pgxpool.NewWithConfig(ctx, adminConfig)
	if adminErr != nil {
		testInstance.Fatalf("open admin pool: %v", adminErr)
	}
	testInstance.Cleanup(adminPool.Close)
	if pingErr := adminPool.Ping(ctx); pingErr != nil {
		testInstance.Fatalf("ping delivery-postgres (is the stack up and NOTIFS_DELIVERY_TEST_DSN's port right?): %v", pingErr)
	}

	randomBytes := make([]byte, schemaRandSize)
	if _, readErr := rand.Read(randomBytes); readErr != nil {
		testInstance.Fatalf("generate schema name: %v", readErr)
	}
	schemaName := schemaPrefix + hex.EncodeToString(randomBytes)
	quotedSchema := pgx.Identifier{schemaName}.Sanitize()

	if _, createErr := adminPool.Exec(ctx, "CREATE SCHEMA "+quotedSchema); createErr != nil {
		testInstance.Fatalf("create schema %s: %v", schemaName, createErr)
	}

	isolatedConfig := adminConfig.Copy()
	isolatedConfig.MaxConns = isolatedMaxConns
	isolatedConfig.ConnConfig.RuntimeParams["search_path"] = schemaName
	isolatedPool, isolatedErr := pgxpool.NewWithConfig(ctx, isolatedConfig)
	if isolatedErr != nil {
		dropSchema(testInstance, adminPool, quotedSchema)
		testInstance.Fatalf("open isolated pool: %v", isolatedErr)
	}

	// Registered after the admin pool's Close, so (LIFO) it runs first: the
	// isolated pool closes, then the schema is dropped on the admin pool.
	testInstance.Cleanup(func() {
		isolatedPool.Close()
		dropSchema(testInstance, adminPool, quotedSchema)
	})

	loaded, loadErr := migrate.Load(migrations.FS)
	if loadErr != nil {
		testInstance.Fatalf("load embedded migrations: %v", loadErr)
	}
	if lastVersion > 0 {
		loaded = slices.DeleteFunc(loaded, func(migration migrate.Migration) bool {
			return migration.Version > lastVersion
		})
	}
	discard := slog.New(slog.DiscardHandler)
	if _, runErr := migrate.Run(ctx, migrate.NewPGStore(isolatedPool), loaded, discard); runErr != nil {
		testInstance.Fatalf("migrate schema %s: %v", schemaName, runErr)
	}
	return isolatedPool
}

// dropSchema drops the schema on a fresh context so it still runs after the
// test's own context has expired. A failed drop is logged, not fatal, so it
// cannot mask the test's own result.
func dropSchema(testInstance *testing.T, adminPool *pgxpool.Pool, quotedSchema string) {
	cleanupCtx, cancel := context.WithTimeout(context.Background(), cleanupBudget)
	defer cancel()
	if _, dropErr := adminPool.Exec(cleanupCtx, "DROP SCHEMA IF EXISTS "+quotedSchema+" CASCADE"); dropErr != nil {
		testInstance.Logf("drop schema %s: %v", quotedSchema, dropErr)
	}
}
