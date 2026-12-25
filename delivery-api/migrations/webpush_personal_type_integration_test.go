//go:build integration

package migrations_test

import (
	"context"
	"log/slog"
	"testing"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/migrate"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/pgtest"
	"github.com/4IRL/4irl-notifs/delivery-api/migrations"
)

const webpushPersonalTypeVersion = 27

// TestWebpushTypeKeepsExistingRows seeds a discord personal destination and a
// webhook delivery in the 0026 schema, applies 0027, and checks both survive.
func TestWebpushTypeKeepsExistingRows(testInstance *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), registryTestBudget)
	defer cancel()
	pool := pgtest.IsolatedPoolUpTo(ctx, testInstance, webpushPersonalTypeVersion-1)

	var personalID int64
	if err := pool.QueryRow(ctx, insertPersonalDestinationSQL,
		validPersonHash, "urls4irl", "Old Discord", "discord", placeholderSealedSecrets, true, nil).Scan(&personalID); err != nil {
		testInstance.Fatalf("insert personal destination in the 0026 schema: %v", err)
	}
	messageID := mustInsertMessage(ctx, testInstance, pool, "pre-webpush")
	var deliveryID int64
	if err := pool.QueryRow(ctx, insertDeliverySQL, messageID, nil, "old_webhook", "pending", nil).Scan(&deliveryID); err != nil {
		testInstance.Fatalf("insert delivery in the 0026 schema: %v", err)
	}

	loaded, loadErr := migrate.Load(migrations.FS)
	if loadErr != nil {
		testInstance.Fatalf("load migrations: %v", loadErr)
	}
	if _, runErr := migrate.Run(ctx, migrate.NewPGStore(pool), loaded, slog.New(slog.DiscardHandler)); runErr != nil {
		testInstance.Fatalf("apply 0027 over existing rows: %v", runErr)
	}

	var kind string
	if err := pool.QueryRow(ctx, "SELECT type FROM personal_destinations WHERE id = $1", personalID).Scan(&kind); err != nil || kind != "discord" {
		testInstance.Fatalf("personal destination after 0027 = %q, %v; want discord", kind, err)
	}
	var destinationType string
	if err := pool.QueryRow(ctx, "SELECT destination_type FROM message_deliveries WHERE id = $1", deliveryID).Scan(&destinationType); err != nil {
		testInstance.Fatalf("read delivery after 0027: %v", err)
	}
	if destinationType != "webhook" {
		testInstance.Fatalf("delivery destination_type after 0027 = %q, want webhook (the value insertDeliverySQL inserts)", destinationType)
	}
}

func TestWebpushTypeConstraints(testInstance *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), registryTestBudget)
	defer cancel()
	pool := pgtest.IsolatedPool(ctx, testInstance)

	testInstance.Run("personal webpush inserts", func(subTest *testing.T) {
		var personalID int64
		err := pool.QueryRow(ctx, insertPersonalDestinationSQL,
			validPersonHash, "urls4irl", "iPhone", "webpush", placeholderSealedSecrets, true, nil).Scan(&personalID)
		expectSQLState(subTest, "insert webpush personal destination", err, "")
	})
	testInstance.Run("personal sms rejected", func(subTest *testing.T) {
		var personalID int64
		err := pool.QueryRow(ctx, insertPersonalDestinationSQL,
			validPersonHash, "urls4irl", "Phone", "sms", placeholderSealedSecrets, true, nil).Scan(&personalID)
		expectSQLState(subTest, "insert sms personal destination", err, sqlStateCheckViolation)
	})
	testInstance.Run("delivery destination types", func(subTest *testing.T) {
		const insertTypedDeliverySQL = `INSERT INTO message_deliveries (message_id, destination_name, destination_type)
VALUES ($1, 'dest_' || $2::text, $2)`
		messageID := mustInsertMessage(ctx, subTest, pool, "webpush-types")
		for destinationType, wantState := range map[string]string{
			"webpush": "", "ntfy": "", "discord": "", "webhook": "", "sms": sqlStateCheckViolation,
		} {
			_, err := pool.Exec(ctx, insertTypedDeliverySQL, messageID, destinationType)
			expectSQLState(subTest, "insert "+destinationType+" delivery", err, wantState)
		}
	})
}
