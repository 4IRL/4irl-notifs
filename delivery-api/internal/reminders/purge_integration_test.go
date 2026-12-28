//go:build integration

package reminders

import (
	"strings"
	"testing"
	"time"
)

func TestPGStorePurgeExpiredItemsCascades(testInstance *testing.T) {
	store, pool := newPGStoreAndPool(testInstance)
	harness := Harness{Store: store}
	putGroup(testInstance, harness, contractApp, "g", testHash(1), testHash(2))
	expiry := contractNow.Add(3 * time.Hour)
	putItem(testInstance, harness, contractApp, itemWith("expired", "g", func(item *Item) {
		item.ExpiresAt = expiry
		item.Audience = []string{testHash(1)}
	}), 0)
	putItem(testInstance, harness, contractApp, itemWith("live", "g", func(item *Item) {
		item.Audience = []string{testHash(2)}
	}), 0)

	deleted, err := store.PurgeExpiredItems(contractCtx, expiry)
	mustNoError(testInstance, err, "purge")
	mustEqualInt(testInstance, int(deleted), 1, "deleted items")

	for _, table := range []string{"reminder_item_stages", "reminder_item_audience"} {
		var orphans, kept int
		err = pool.QueryRow(contractCtx,
			`SELECT count(*) FROM `+table+` WHERE item_key = 'expired'`).Scan(&orphans)
		mustNoError(testInstance, err, "count orphans in "+table)
		mustEqualInt(testInstance, orphans, 0, "orphan rows in "+table)
		err = pool.QueryRow(contractCtx,
			`SELECT count(*) FROM `+table+` WHERE item_key = 'live'`).Scan(&kept)
		mustNoError(testInstance, err, "count kept rows in "+table)
		if kept == 0 {
			testInstance.Fatalf("the live item lost its rows in %s", table)
		}
	}
}

func TestPGStorePurgeAgedFiresUsesKeyIndex(testInstance *testing.T) {
	_, pool := newPGStoreAndPool(testInstance)
	// Give the planner statistics and a realistic spread of keys: many keys, a few
	// rows each, most of them old.
	_, err := pool.Exec(contractCtx,
		`INSERT INTO reminder_fires (app_id, target_kind, target_ref, type_id, item_key, group_key, period_key,
	period_tuple, status, slot_at, claimed_at, created_at)
SELECT 'app_' || (n % 10), 'person', 'ddajelyohopj5bff', 'type_' || (n % 50), 'item_' || (n % 500), 'group_' || (n % 20),
	'rem1:' || lpad(to_hex(n), 64, '0'), 'tuple', 'claimed', now(), now(), now() - make_interval(days => 40 + (n % 30), secs => n)
FROM generate_series(1, 5000) AS n`)
	mustNoError(testInstance, err, "seed fires")
	_, err = pool.Exec(contractCtx, `ANALYZE reminder_fires`)
	mustNoError(testInstance, err, "analyze")

	tx, err := pool.Begin(contractCtx)
	mustNoError(testInstance, err, "begin")
	defer func() { _ = tx.Rollback(contractCtx) }()
	_, err = tx.Exec(contractCtx, `SET LOCAL enable_seqscan = off`)
	mustNoError(testInstance, err, "set")
	rows, err := tx.Query(contractCtx, `EXPLAIN `+purgeAgedFiresSQL, time.Now().Add(-35*purgeDay), 500)
	mustNoError(testInstance, err, "explain")
	defer rows.Close()
	var plan strings.Builder
	for rows.Next() {
		var line string
		mustNoError(testInstance, rows.Scan(&line), "scan plan")
		plan.WriteString(line + "\n")
	}
	mustNoError(testInstance, rows.Err(), "plan rows")
	if !strings.Contains(plan.String(), "reminder_fires_key_idx") {
		testInstance.Fatalf("the keep-rule probes do not use reminder_fires_key_idx:\n%s", plan.String())
	}
}
