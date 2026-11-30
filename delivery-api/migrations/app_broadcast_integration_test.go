//go:build integration

package migrations_test

import (
	"context"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/migrate"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/pgtest"
	"github.com/4IRL/4irl-notifs/delivery-api/migrations"
)

const (
	appBroadcastVersion = 16

	insertBroadcastMessageSQL = "INSERT INTO messages (app_id, channel, idempotency_key, to_destination, to_recipient, to_broadcast, " +
		"to_recipient_via, to_personal_destination_ids, held_at, payload) " +
		"VALUES ('urls4irl', 'alerts', $1, $2, $3, $4, $5, $6, $7, '{}'::jsonb) RETURNING id"
)

func TestAppBroadcastTargetConstraints(testInstance *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), registryTestBudget)
	defer cancel()
	pool := pgtest.IsolatedPool(ctx, testInstance)

	text := func(value string) *string { return &value }
	heldAt := time.Now()
	testCases := []struct {
		label       string
		destination *string
		recipient   *string
		broadcast   bool
		via         *string
		ids         []int64
		heldAt      *time.Time
		wantState   string
	}{
		{label: "broadcast alone inserts", broadcast: true},
		{label: "broadcast with destination rejected", broadcast: true, destination: text("ops_webhook"), wantState: sqlStateCheckViolation},
		{label: "broadcast with recipient rejected", broadcast: true, recipient: text("abcdefghijklmnop"), wantState: sqlStateCheckViolation},
		{label: "broadcast with via rejected", broadcast: true, via: text("ntfy"), wantState: sqlStateCheckViolation},
		{label: "broadcast with ids rejected", broadcast: true, ids: []int64{1}, wantState: sqlStateCheckViolation},
		{label: "broadcast held rejected", broadcast: true, heldAt: &heldAt, wantState: sqlStateCheckViolation},
		{label: "destination with recipient still rejected", destination: text("ops_webhook"), recipient: text("abcdefghijklmnop"), wantState: sqlStateCheckViolation},
		{label: "untargeted inserts"},
	}
	for index, testCase := range testCases {
		testInstance.Run(testCase.label, func(subTest *testing.T) {
			var messageID string
			insertErr := pool.QueryRow(ctx, insertBroadcastMessageSQL,
				"broadcast-"+string(rune('a'+index)), testCase.destination, testCase.recipient, testCase.broadcast,
				testCase.via, testCase.ids, testCase.heldAt).Scan(&messageID)
			expectSQLState(subTest, "insert broadcast message", insertErr, testCase.wantState)
		})
	}
}

func TestAppBroadcastKeepsExistingRowsFalse(testInstance *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), registryTestBudget)
	defer cancel()
	pool := pgtest.IsolatedPoolUpTo(ctx, testInstance, appBroadcastVersion-1)

	messageID, insertErr := insertMessage(ctx, pool, "pre-broadcast", nil, nil)
	if insertErr != nil {
		testInstance.Fatalf("insert message in the 0015 schema: %v", insertErr)
	}

	loaded, loadErr := migrate.Load(migrations.FS)
	if loadErr != nil {
		testInstance.Fatalf("load migrations: %v", loadErr)
	}
	if _, runErr := migrate.Run(ctx, migrate.NewPGStore(pool), loaded, slog.New(slog.DiscardHandler)); runErr != nil {
		testInstance.Fatalf("apply 0016 over existing rows: %v", runErr)
	}

	var broadcast bool
	if readErr := pool.QueryRow(ctx, "SELECT to_broadcast FROM messages WHERE id = $1", messageID).Scan(&broadcast); readErr != nil {
		testInstance.Fatalf("read existing message: %v", readErr)
	}
	if broadcast {
		testInstance.Fatalf("existing row to_broadcast = true, want false")
	}

	var targetChecks int
	if countErr := pool.QueryRow(ctx,
		`SELECT count(*) FROM pg_constraint
		  WHERE conrelid = 'messages'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%num_nonnulls%'`,
	).Scan(&targetChecks); countErr != nil {
		testInstance.Fatalf("count num_nonnulls checks: %v", countErr)
	}
	if targetChecks != 1 {
		testInstance.Fatalf("messages has %d CHECKs mentioning num_nonnulls, want 1", targetChecks)
	}
}

func TestAppBroadcastsTable(testInstance *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), registryTestBudget)
	defer cancel()
	pool := pgtest.IsolatedPool(ctx, testInstance)

	if _, insertErr := pool.Exec(ctx, "INSERT INTO app_broadcasts (app_id) VALUES ('urls4irl')"); insertErr != nil {
		testInstance.Fatalf("insert valid broadcast row: %v", insertErr)
	}
	_, badErr := pool.Exec(ctx, "INSERT INTO app_broadcasts (app_id) VALUES ('Bad App!')")
	expectSQLState(testInstance, "insert bad app_id", badErr, sqlStateCheckViolation)

	var definition string
	if readErr := pool.QueryRow(ctx,
		`SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'app_broadcasts_app_id_broadcast_at_idx'`,
	).Scan(&definition); readErr != nil {
		testInstance.Fatalf("read index: %v", readErr)
	}
	if !strings.Contains(definition, "(app_id, broadcast_at)") {
		testInstance.Errorf("index definition %q does not cover (app_id, broadcast_at)", definition)
	}
}
