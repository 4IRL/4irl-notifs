//go:build integration

package migrations_test

import (
	"context"
	"testing"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/pgtest"
)

const (
	appKeysForeignKeyName = "app_keys_app_id_fkey"
	selectKeyIDsSQL       = `SELECT id FROM app_keys WHERE app_id = $1 ORDER BY id`
)

func TestAppKeysFKCascadesOnUpdateAndDelete(testInstance *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), registryTestBudget)
	defer cancel()
	pool := pgtest.IsolatedPool(ctx, testInstance)

	var updateType, deleteType string
	constraintErr := pool.QueryRow(ctx, `SELECT confupdtype::text, confdeltype::text FROM pg_constraint
WHERE conrelid = 'app_keys'::regclass AND contype = 'f' AND conname = $1`, appKeysForeignKeyName).Scan(&updateType, &deleteType)
	if constraintErr != nil {
		testInstance.Fatalf("look up constraint %s (wrong name?): %v", appKeysForeignKeyName, constraintErr)
	}
	if updateType != "c" || deleteType != "c" {
		testInstance.Fatalf("confupdtype=%q confdeltype=%q, want both c (cascade)", updateType, deleteType)
	}

	mustExec(ctx, testInstance, pool, insertBindingSQL, "old_app", "o/r", int64(1), int64(2), testWorkflow, "refs/heads/main", &productionEnv)
	mustExec(ctx, testInstance, pool, insertKeySQL, "old_app", testHash, nil, nil)
	mustExec(ctx, testInstance, pool, insertKeySQL, "old_app", []byte("fedcba9876543210fedcba9876543210"), &oneHourAgo, "operator")
	mustExec(ctx, testInstance, pool, `UPDATE app_keys SET superseded_at = now() WHERE key_hash = $1`, testHash)

	readIDs := func(appID string) []int64 {
		testInstance.Helper()
		rows, queryErr := pool.Query(ctx, selectKeyIDsSQL, appID)
		if queryErr != nil {
			testInstance.Fatalf("select keys for %s: %v", appID, queryErr)
		}
		defer rows.Close()
		var keyIDs []int64
		for rows.Next() {
			var keyID int64
			if scanErr := rows.Scan(&keyID); scanErr != nil {
				testInstance.Fatalf("scan: %v", scanErr)
			}
			keyIDs = append(keyIDs, keyID)
		}
		return keyIDs
	}

	before := readIDs("old_app")
	if len(before) != 2 {
		testInstance.Fatalf("seeded %d keys, want 2", len(before))
	}

	testInstance.Run("updating the binding id carries every key along with the same ids", func(subTest *testing.T) {
		mustExec(ctx, subTest, pool, `UPDATE app_bindings SET app_id = 'new_app' WHERE app_id = 'old_app'`)
		if leftover := readIDs("old_app"); len(leftover) != 0 {
			subTest.Fatalf("old id still has %d keys", len(leftover))
		}
		after := readIDs("new_app")
		if len(after) != len(before) {
			subTest.Fatalf("new id has %d keys, want %d", len(after), len(before))
		}
		for index := range before {
			if after[index] != before[index] {
				subTest.Errorf("key id %d != %d", after[index], before[index])
			}
		}
	})

	testInstance.Run("a key for an app with no binding is still rejected", func(subTest *testing.T) {
		_, insertErr := pool.Exec(ctx, insertKeySQL, "no_binding", []byte("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"), nil, nil)
		expectSQLState(subTest, "insert key without binding", insertErr, sqlStateForeignKeyViolation)
		_, updateErr := pool.Exec(ctx, `UPDATE app_keys SET app_id = 'no_binding' WHERE app_id = 'new_app'`)
		expectSQLState(subTest, "repoint key to missing binding", updateErr, sqlStateForeignKeyViolation)
	})

	testInstance.Run("deleting the binding still deletes its keys", func(subTest *testing.T) {
		mustExec(ctx, subTest, pool, `DELETE FROM app_bindings WHERE app_id = 'new_app'`)
		if remaining := readIDs("new_app"); len(remaining) != 0 {
			subTest.Fatalf("%d keys survived the binding delete", len(remaining))
		}
	})
}
