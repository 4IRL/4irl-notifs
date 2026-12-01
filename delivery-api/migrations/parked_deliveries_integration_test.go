//go:build integration

package migrations_test

import (
	"context"
	"errors"
	"log/slog"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/migrate"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/pgtest"
	"github.com/4IRL/4irl-notifs/delivery-api/migrations"
)

const (
	parkedDeliveriesVersion = 18

	insertParkedTestMessageSQL = "INSERT INTO messages (app_id, channel, idempotency_key, to_destination, payload) " +
		"VALUES ('urls4irl', 'alerts', $1, 'x', '{}'::jsonb) RETURNING id"
	insertParkedTestDeliverySQL = "INSERT INTO message_deliveries (message_id, destination_id, destination_name, destination_type, state, dead_reason, attempt_count, created_at) " +
		"VALUES ($1, $2, $3, 'webhook', 'pending', NULL, $4, now() - $5::interval) RETURNING id"

	neverRegisteredAttemptError = "destination never registered within 7 days"
)

func TestParkedDeliveriesStateAndReasonChecks(testInstance *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), registryTestBudget)
	defer cancel()
	pool := pgtest.IsolatedPool(ctx, testInstance)

	var messageID string
	if scanErr := pool.QueryRow(ctx, insertParkedTestMessageSQL, "parked-checks").Scan(&messageID); scanErr != nil {
		testInstance.Fatalf("seed message: %v", scanErr)
	}

	const insertState = "INSERT INTO message_deliveries (message_id, destination_name, destination_type, state, dead_reason, parked_until, parked_at) " +
		"VALUES ($1, $2, 'webhook', $3, $4, $5, $6)"
	type checkCase struct {
		label       string
		name        string
		state       string
		deadReason  any
		parkedUntil bool
		parkedAt    bool
		wantState   string
		// wantConstraint is the CHECK that must fire for a negative row.
		wantConstraint string
	}
	testCases := []checkCase{
		{label: "scheduled", name: "d1", state: "scheduled"},
		{label: "cancelled", name: "d2", state: "cancelled"},
		{label: "parked with both clocks", name: "d3", state: "parked", parkedUntil: true, parkedAt: true},
		{label: "parked without parked_until", name: "d4", state: "parked", parkedAt: true, wantState: sqlStateCheckViolation, wantConstraint: "message_deliveries_parked_until_check"},
		{label: "parked without parked_at", name: "d5", state: "parked", parkedUntil: true, wantState: sqlStateCheckViolation, wantConstraint: "message_deliveries_parked_until_check"},
		{label: "never registered", name: "d6", state: "dead", deadReason: "destination_never_registered"},
		{label: "unknown state", name: "d7", state: "sleeping", wantState: sqlStateCheckViolation, wantConstraint: "message_deliveries_state_check"},
		{label: "unknown reason", name: "d8", state: "dead", deadReason: "made_up", wantState: sqlStateCheckViolation, wantConstraint: "message_deliveries_dead_reason_check"},
	}
	for _, legacyReason := range []string{
		"terminal_status", "gone", "budget_exhausted", "destination_disabled", "destination_deleted",
		"blocked_address", "unsupported_type", "no_publisher", "opted_out",
	} {
		testCases = append(testCases, checkCase{label: "legacy reason " + legacyReason, name: "legacy_" + legacyReason, state: "dead", deadReason: legacyReason})
	}
	for _, testCase := range testCases {
		var parkedUntil, parkedAt any
		if testCase.parkedUntil {
			parkedUntil = time.Now()
		}
		if testCase.parkedAt {
			parkedAt = time.Now()
		}
		_, execErr := pool.Exec(ctx, insertState, messageID, testCase.name, testCase.state, testCase.deadReason, parkedUntil, parkedAt)
		expectSQLState(testInstance, testCase.label, execErr, testCase.wantState)
		if testCase.wantConstraint != "" {
			var pgErr *pgconn.PgError
			if !errors.As(execErr, &pgErr) || pgErr.ConstraintName != testCase.wantConstraint {
				testInstance.Errorf("%s: error = %v, want constraint %s", testCase.label, execErr, testCase.wantConstraint)
			}
		}
	}
}

func TestParkedDeliveriesConversion(testInstance *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), registryTestBudget)
	defer cancel()
	pool := pgtest.IsolatedPoolUpTo(ctx, testInstance, parkedDeliveriesVersion-1)

	destinationIDs := map[string]int64{}
	destinationStatements := []struct{ name, statement string }{
		{"pending_enabled", `INSERT INTO destinations (name, type, sealed_secrets, filled_by) VALUES ('pending_enabled', 'webhook', NULL, NULL) RETURNING id`},
		{"filled", `INSERT INTO destinations (name, type, sealed_secrets) VALUES ('filled', 'webhook', '\x01') RETURNING id`},
		{"pending_disabled", `INSERT INTO destinations (name, type, sealed_secrets, filled_by, enabled, disabled_by, disabled_reason)
		 VALUES ('pending_disabled', 'webhook', NULL, NULL, false, 'operator', 'off') RETURNING id`},
	}
	for _, destination := range destinationStatements {
		var destinationID int64
		if scanErr := pool.QueryRow(ctx, destination.statement).Scan(&destinationID); scanErr != nil {
			testInstance.Fatalf("seed destination %s: %v", destination.name, scanErr)
		}
		destinationIDs[destination.name] = destinationID
	}

	var messageID string
	if scanErr := pool.QueryRow(ctx, insertParkedTestMessageSQL, "parked-conversion").Scan(&messageID); scanErr != nil {
		testInstance.Fatalf("seed message: %v", scanErr)
	}

	pendingEnabledID := destinationIDs["pending_enabled"]
	seeds := []struct {
		label         string
		destinationID *int64
		attemptCount  int
		budgetCount   int
		age           string
		// laterState, when set, replaces the inserted pending state before the migration runs.
		laterState string
	}{
		{label: "recent", destinationID: &pendingEnabledID, age: "1 day"},
		{label: "expired", destinationID: &pendingEnabledID, attemptCount: 2, budgetCount: 2, age: "8 days"},
		{label: "boundary_just_under_7d", destinationID: &pendingEnabledID, age: "6 days 23 hours"},
		{label: "filled", destinationID: ptrTo(destinationIDs["filled"]), age: "1 day"},
		{label: "filled_old", destinationID: ptrTo(destinationIDs["filled"]), age: "8 days"},
		{label: "disabled", destinationID: ptrTo(destinationIDs["pending_disabled"]), age: "1 day"},
		{label: "null_destination_pending", destinationID: nil, age: "1 day"},
		{label: "null_destination", destinationID: nil, age: "1 day", laterState: "scheduled"},
		// A scheduled row on the pending destination must stay untouched.
		{label: "scheduled_on_pending", destinationID: &pendingEnabledID, age: "1 day", laterState: "scheduled"},
		// Terminal rows on the pending destination must stay untouched.
		{label: "delivered_on_pending", destinationID: &pendingEnabledID, age: "8 days", laterState: "delivered"},
	}
	deliveryIDs := map[string]int64{}
	for _, seed := range seeds {
		var deliveryID int64
		if scanErr := pool.QueryRow(ctx, insertParkedTestDeliverySQL, messageID, seed.destinationID, seed.label, seed.attemptCount, seed.age).Scan(&deliveryID); scanErr != nil {
			testInstance.Fatalf("seed delivery %s: %v", seed.label, scanErr)
		}
		deliveryIDs[seed.label] = deliveryID
		if seed.laterState != "" {
			if _, stateErr := pool.Exec(ctx, `UPDATE message_deliveries SET state = $2 WHERE id = $1`, deliveryID, seed.laterState); stateErr != nil {
				testInstance.Fatalf("mark %s %s: %v", seed.label, seed.laterState, stateErr)
			}
		}
		if seed.budgetCount != 0 {
			if _, budgetErr := pool.Exec(ctx, `UPDATE message_deliveries SET budget_attempts = $2 WHERE id = $1`, deliveryID, seed.budgetCount); budgetErr != nil {
				testInstance.Fatalf("set budget_attempts %s: %v", seed.label, budgetErr)
			}
		}
	}
	// Age every row's updated_at so the migration's now() stamp is detectable.
	if _, agedErr := pool.Exec(ctx, `UPDATE message_deliveries SET updated_at = now() - interval '30 days'`); agedErr != nil {
		testInstance.Fatalf("age updated_at: %v", agedErr)
	}

	loaded, loadErr := migrate.Load(migrations.FS)
	if loadErr != nil {
		testInstance.Fatalf("load migrations: %v", loadErr)
	}
	if _, runErr := migrate.Run(ctx, migrate.NewPGStore(pool), loaded, slog.New(slog.DiscardHandler)); runErr != nil {
		testInstance.Fatalf("apply 0018 over existing rows: %v", runErr)
	}

	wantRows := []struct {
		label        string
		state        string
		deadReason   string
		attemptCount int
		budgetCount  int
		parked       bool
	}{
		{label: "recent", state: "parked", parked: true},
		{label: "expired", state: "dead", deadReason: "destination_never_registered", attemptCount: 3, budgetCount: 2, parked: true},
		{label: "boundary_just_under_7d", state: "parked", parked: true},
		{label: "filled", state: "pending"},
		{label: "filled_old", state: "pending"},
		{label: "disabled", state: "pending"},
		{label: "null_destination_pending", state: "pending"},
		{label: "null_destination", state: "scheduled"},
		{label: "scheduled_on_pending", state: "scheduled"},
		{label: "delivered_on_pending", state: "delivered"},
	}
	for _, want := range wantRows {
		var (
			state, deadReason         string
			attemptCount, budgetCount int
			untilIsCreatedPlus7d      *bool
			atIsCreated               *bool
			parkedUntilSet, parkedSet bool
			updatedAtTouched          bool
		)
		readErr := pool.QueryRow(ctx,
			`SELECT state, COALESCE(dead_reason, ''), attempt_count, budget_attempts,
			        parked_until = created_at + interval '7 days', parked_at = created_at,
			        parked_until IS NOT NULL, parked_at IS NOT NULL,
			        updated_at > now() - interval '1 day'
			   FROM message_deliveries WHERE id = $1`, deliveryIDs[want.label],
		).Scan(&state, &deadReason, &attemptCount, &budgetCount, &untilIsCreatedPlus7d, &atIsCreated, &parkedUntilSet, &parkedSet, &updatedAtTouched)
		if readErr != nil {
			testInstance.Fatalf("read %s: %v", want.label, readErr)
		}
		if state != want.state || deadReason != want.deadReason || attemptCount != want.attemptCount || budgetCount != want.budgetCount {
			testInstance.Errorf("%s: state=%s dead_reason=%q attempt_count=%d budget_attempts=%d, want %s %q %d %d",
				want.label, state, deadReason, attemptCount, budgetCount, want.state, want.deadReason, want.attemptCount, want.budgetCount)
		}
		if wantTouched := want.parked; updatedAtTouched != wantTouched {
			testInstance.Errorf("%s: updated_at refreshed = %v, want %v", want.label, updatedAtTouched, wantTouched)
		}
		if want.parked != parkedUntilSet || (want.parked && (untilIsCreatedPlus7d == nil || !*untilIsCreatedPlus7d)) {
			testInstance.Errorf("%s: parked_until set=%v equals created_at+7d=%v, want set=%v", want.label, parkedUntilSet, untilIsCreatedPlus7d, want.parked)
		}
		wantParkedAt := want.state == "parked"
		if parkedSet != wantParkedAt || (wantParkedAt && (atIsCreated == nil || !*atIsCreated)) {
			testInstance.Errorf("%s: parked_at set=%v equals created_at=%v, want set=%v", want.label, parkedSet, atIsCreated, wantParkedAt)
		}
	}

	var attemptRows, attemptNumber int
	var outcome, attemptError string
	var statusCode *int
	var latency int
	countErr := pool.QueryRow(ctx,
		`SELECT count(*) FROM delivery_attempts`).Scan(&attemptRows)
	if countErr != nil || attemptRows != 1 {
		testInstance.Fatalf("delivery_attempts rows = %d (err %v), want exactly 1", attemptRows, countErr)
	}
	readErr := pool.QueryRow(ctx,
		`SELECT attempt_number, outcome, status_code, latency_ms, error FROM delivery_attempts WHERE delivery_id = $1`,
		deliveryIDs["expired"],
	).Scan(&attemptNumber, &outcome, &statusCode, &latency, &attemptError)
	if readErr != nil {
		testInstance.Fatalf("read terminal attempt: %v", readErr)
	}
	if attemptNumber != 3 || outcome != "terminal" || statusCode != nil || latency != 0 || attemptError != neverRegisteredAttemptError {
		testInstance.Errorf("terminal attempt = #%d %s status=%v latency=%d %q", attemptNumber, outcome, statusCode, latency, attemptError)
	}

	for _, indexName := range []string{"message_deliveries_parked_destination_idx", "message_deliveries_parked_until_idx"} {
		var indexCount int
		indexErr := pool.QueryRow(ctx,
			`SELECT count(*) FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'message_deliveries' AND indexname = $1`, indexName,
		).Scan(&indexCount)
		if indexErr != nil || indexCount != 1 {
			testInstance.Errorf("index %s: count = %d (err %v), want 1", indexName, indexCount, indexErr)
		}
	}
}

func ptrTo(value int64) *int64 { return &value }
