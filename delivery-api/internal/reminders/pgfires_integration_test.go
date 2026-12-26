//go:build integration

package reminders

import (
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

func TestPGStoreOpenReadsUseOpenSlotIndex(testInstance *testing.T) {
	_, pool := newPGStoreAndPool(testInstance)
	// Mostly closed rows with a few open ones, spread over several apps, so the
	// partial index is the cheap choice for the open-row reads.
	_, err := pool.Exec(contractCtx,
		`INSERT INTO reminder_fires (app_id, target_kind, target_ref, type_id, item_key, group_key, period_key,
	period_tuple, status, outcome, reason, slot_at, utc_keyed, claimed_at, created_at)
SELECT 'app_' || (n % 10), 'person', 'ddajelyohopj5bff', 'chore', 'item_' || n, 'group_' || (n % 20),
	'rem1:' || lpad(to_hex(n), 64, '0'), 'tuple',
	CASE WHEN n % 250 = 0 THEN 'failed' WHEN n % 500 = 1 THEN 'claimed' WHEN n % 2 = 0 THEN 'sent' ELSE 'skipped' END,
	CASE WHEN n % 250 = 0 THEN 'failed' WHEN n % 500 = 1 THEN NULL WHEN n % 2 = 0 THEN 'sent' ELSE 'skipped' END,
	CASE WHEN n % 250 = 0 THEN 'send_failed' WHEN n % 500 = 1 THEN NULL WHEN n % 2 = 0 THEN NULL ELSE 'muted' END,
	now() - make_interval(secs => n), n % 250 = 0, now() - make_interval(secs => n), now() - make_interval(secs => n)
FROM generate_series(1, 20000) AS n`)
	mustNoError(testInstance, err, "seed fires")
	_, err = pool.Exec(contractCtx, `ANALYZE reminder_fires`)
	mustNoError(testInstance, err, "analyze")

	now := time.Now()
	for name, check := range map[string]struct {
		query string
		args  []any
	}{
		"aged": {listAgedOpenFiresSQL, []any{"app_0", now, now, time.Time{}, int64(0), 200}},
		"utc":  {listUTCKeyedFiresSQL, []any{"app_0", now.Add(-24 * time.Hour)}},
	} {
		plan := explainQuery(testInstance, pool, check.query, check.args...)
		if !strings.Contains(plan, "reminder_fires_open_slot_idx") {
			testInstance.Fatalf("%s plan does not use reminder_fires_open_slot_idx:\n%s", name, plan)
		}
	}
}

func explainQuery(testInstance *testing.T, pool *pgxpool.Pool, query string, args ...any) string {
	testInstance.Helper()
	tx, err := pool.Begin(contractCtx)
	mustNoError(testInstance, err, "begin")
	defer func() { _ = tx.Rollback(contractCtx) }()
	_, err = tx.Exec(contractCtx, `SET LOCAL enable_seqscan = off`)
	mustNoError(testInstance, err, "disable seqscan")
	rows, err := tx.Query(contractCtx, `EXPLAIN `+query, args...)
	mustNoError(testInstance, err, "explain")
	defer rows.Close()
	var plan strings.Builder
	for rows.Next() {
		var line string
		mustNoError(testInstance, rows.Scan(&line), "scan plan")
		plan.WriteString(line + "\n")
	}
	mustNoError(testInstance, rows.Err(), "plan rows")
	return plan.String()
}

func TestPGStoreConcurrentRekeyUTCFire(testInstance *testing.T) {
	store, _ := newPGStoreAndPool(testInstance)
	harness := Harness{Store: store}
	fire := seedFire(testInstance, harness, personKey(contractApp, "g", "a"), 1, contractNow.Add(time.Hour), contractNow, true, StatusFailed)
	rekey := FireRekey{
		ID: fire.ID, OldPeriodKey: contractPeriodKey(1), NewPeriodKey: contractPeriodKey(2),
		NewPeriodTuple: "local-tuple", Zone: "Pacific/Auckland",
	}
	const workers = 8
	start := make(chan struct{})
	outcomes := make(chan RekeyOutcome, workers)
	var group sync.WaitGroup
	for range workers {
		group.Add(1)
		go func() {
			defer group.Done()
			<-start
			outcome, err := store.RekeyUTCFire(contractCtx, rekey, contractNow)
			if err != nil {
				testInstance.Errorf("rekey: %v", err)
				return
			}
			outcomes <- outcome
		}()
	}
	close(start)
	group.Wait()
	close(outcomes)
	counts := map[RekeyOutcome]int{}
	for outcome := range outcomes {
		counts[outcome]++
	}
	if counts[RekeyRewritten] != 1 || counts[RekeyRewritten]+counts[RekeyGone] != workers {
		testInstance.Fatalf("outcomes = %v, want exactly one rewritten and the rest gone", counts)
	}
}
