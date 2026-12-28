//go:build integration

package reminders

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/pgtest"
)

const pgTestBudget = 2 * time.Minute

func newPGHarness(testInstance *testing.T) Harness {
	testInstance.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), pgTestBudget)
	testInstance.Cleanup(cancel)
	pool := pgtest.IsolatedPool(ctx, testInstance)
	var sequence atomic.Int64
	return Harness{
		Store: NewPGStore(pool),
		SeedAppDestination: func(appID string) int64 {
			var destinationID int64
			name := fmt.Sprintf("%s_%d", appID, sequence.Add(1))
			err := pool.QueryRow(ctx,
				`INSERT INTO destinations (name, type, sealed_secrets, owner_kind, owner_app_id)
VALUES ($1, 'webhook', '\x00', 'app', $2) RETURNING id`, name, appID).Scan(&destinationID)
			if err != nil {
				testInstance.Fatalf("seed destination %s: %v", name, err)
			}
			return destinationID
		},
		GroupTimes: func(appID, groupKey string) (time.Time, time.Time, error) {
			var createdAt, updatedAt time.Time
			err := pool.QueryRow(ctx,
				`SELECT created_at, updated_at FROM reminder_groups WHERE app_id = $1 AND group_key = $2`,
				appID, groupKey).Scan(&createdAt, &updatedAt)
			if errors.Is(err, pgx.ErrNoRows) {
				return time.Time{}, time.Time{}, ErrGroupNotFound
			}
			return normalizeTime(createdAt), normalizeTime(updatedAt), err
		},
		ItemTimes: func(appID, itemKey string) (time.Time, time.Time, error) {
			var createdAt, updatedAt time.Time
			err := pool.QueryRow(ctx,
				`SELECT created_at, updated_at FROM reminder_items WHERE app_id = $1 AND item_key = $2`,
				appID, itemKey).Scan(&createdAt, &updatedAt)
			if errors.Is(err, pgx.ErrNoRows) {
				return time.Time{}, time.Time{}, ErrItemNotFound
			}
			return normalizeTime(createdAt), normalizeTime(updatedAt), err
		},
		PreferenceUpdatedAt: func(appID, personHash string) (time.Time, error) {
			var updatedAt time.Time
			err := pool.QueryRow(ctx,
				`SELECT updated_at FROM reminder_preferences WHERE app_id = $1 AND person_hash = $2`,
				appID, personHash).Scan(&updatedAt)
			if errors.Is(err, pgx.ErrNoRows) {
				return time.Time{}, ErrPreferenceNotFound
			}
			return normalizeTime(updatedAt), err
		},
		SeedAppSettings: func(appID string, settings AppSettings) error {
			_, err := pool.Exec(ctx,
				`INSERT INTO reminder_app_settings (app_id, paused, send_cap_override) VALUES ($1, $2, $3)
ON CONFLICT (app_id) DO UPDATE SET paused = EXCLUDED.paused, send_cap_override = EXCLUDED.send_cap_override`,
				appID, settings.Paused, settings.SendCapOverride)
			return err
		},
		RowSnapshotID: func(appID, kind, key string) (string, bool, error) {
			queries := map[string]string{
				"group":      `SELECT COALESCE(snapshot_id, '') FROM reminder_groups WHERE app_id = $1 AND group_key = $2`,
				"item":       `SELECT COALESCE(snapshot_id, '') FROM reminder_items WHERE app_id = $1 AND item_key = $2`,
				"preference": `SELECT COALESCE(snapshot_id, '') FROM reminder_preferences WHERE app_id = $1 AND person_hash = $2`,
			}
			query, known := queries[kind]
			if !known {
				return "", false, fmt.Errorf("unknown row kind %q", kind)
			}
			var snapshotID string
			err := pool.QueryRow(ctx, query, appID, key).Scan(&snapshotID)
			if errors.Is(err, pgx.ErrNoRows) {
				return "", false, nil
			}
			return snapshotID, err == nil, err
		},
	}
}

func newPGStoreAndPool(testInstance *testing.T) (*PGStore, *pgxpool.Pool) {
	testInstance.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), pgTestBudget)
	testInstance.Cleanup(cancel)
	pool := pgtest.IsolatedPool(ctx, testInstance)
	return NewPGStore(pool), pool
}

func TestPGStoreContract(testInstance *testing.T) {
	RunStoreContract(testInstance, newPGHarness)
}

// runConcurrently starts workers goroutines at once and returns their outcomes.
func runConcurrently(testInstance *testing.T, workers int, claim func() (ClaimResult, error)) map[ClaimOutcome]int {
	testInstance.Helper()
	start := make(chan struct{})
	outcomes := make(chan ClaimOutcome, workers)
	var group sync.WaitGroup
	for range workers {
		group.Add(1)
		go func() {
			defer group.Done()
			<-start
			result, err := claim()
			if err != nil {
				testInstance.Errorf("claim: %v", err)
				return
			}
			outcomes <- result.Outcome
		}()
	}
	close(start)
	group.Wait()
	close(outcomes)
	counts := map[ClaimOutcome]int{}
	for outcome := range outcomes {
		counts[outcome]++
	}
	return counts
}

func TestPGStoreConcurrentNewClaim(testInstance *testing.T) {
	store, pool := newPGStoreAndPool(testInstance)
	claim := claimFor(personKey(contractApp, "g", ""), 1)
	const workers = 8
	counts := runConcurrently(testInstance, workers, func() (ClaimResult, error) {
		return store.ClaimFire(contractCtx, claim, contractNow)
	})
	if counts[ClaimNew] != 1 || counts[ClaimNew]+counts[ClaimHeld]+counts[ClaimClosed] != workers {
		testInstance.Fatalf("outcomes = %v, want exactly one new and no other winner", counts)
	}
	var rows int
	if err := pool.QueryRow(contractCtx, `SELECT count(*) FROM reminder_fires`).Scan(&rows); err != nil {
		testInstance.Fatalf("count: %v", err)
	}
	if rows != 1 {
		testInstance.Fatalf("rows = %d, want 1", rows)
	}
}

// Two batches that each fit under the items cap alone but not together: the
// catalog-row lock serialises them, so exactly one succeeds and the other is
// refused with a CapError.
func TestPGStoreConcurrentBatchesRespectCaps(testInstance *testing.T) {
	store, pool := newPGStoreAndPool(testInstance)
	catalog := contractCatalog(testInstance, func(edit *Catalog) { edit.Caps.Items = 1 })
	_, err := store.PutCatalog(contractCtx, contractApp, catalog, contractNow)
	mustNoError(testInstance, err, "put catalog")
	_, err = store.ApplyBatch(contractCtx, contractApp, Batch{UpsertGroups: []Group{storeBatchGroup("g")}}, contractNow)
	mustNoError(testInstance, err, "seed group")

	const workers = 6
	start := make(chan struct{})
	errs := make(chan error, workers)
	var group sync.WaitGroup
	for index := range workers {
		group.Add(1)
		go func() {
			defer group.Done()
			<-start
			_, applyErr := store.ApplyBatch(contractCtx, contractApp,
				Batch{UpsertItems: []Item{storeBatchItem(fmt.Sprintf("i%d", index), "g", nil)}}, contractNow)
			errs <- applyErr
		}()
	}
	close(start)
	group.Wait()
	close(errs)
	succeeded, refused := 0, 0
	for applyErr := range errs {
		var capErr *CapError
		switch {
		case applyErr == nil:
			succeeded++
		case errors.As(applyErr, &capErr) && capErr.Kind == CapKindItems:
			refused++
		default:
			testInstance.Errorf("unexpected error: %v", applyErr)
		}
	}
	if succeeded != 1 || refused != workers-1 {
		testInstance.Fatalf("succeeded=%d refused=%d, want exactly one success and %d cap refusals", succeeded, refused, workers-1)
	}
	var rows int
	if err = pool.QueryRow(contractCtx, `SELECT count(*) FROM reminder_items WHERE app_id = $1`, contractApp).Scan(&rows); err != nil {
		testInstance.Fatalf("count: %v", err)
	}
	if rows != 1 {
		testInstance.Fatalf("stored items = %d, want 1 (refused batches rolled back)", rows)
	}
}

// TestPGCommitSnapshotWaitsForCatalogLock proves the commit takes the app's
// catalog-row lock: while another transaction holds it, the commit cannot finish.
func TestPGCommitSnapshotWaitsForCatalogLock(testInstance *testing.T) {
	store, pool := newPGStoreAndPool(testInstance)
	_, err := store.PutCatalog(contractCtx, contractApp, contractCatalog(testInstance, nil), contractNow)
	mustNoError(testInstance, err, "put catalog")
	_, err = store.OpenSnapshot(contractCtx, contractApp, snapID(1), contractNow)
	mustNoError(testInstance, err, "open snapshot")

	holder, err := pool.Begin(contractCtx)
	mustNoError(testInstance, err, "begin lock holder")
	released := false
	defer func() {
		if !released {
			_ = holder.Rollback(contractCtx)
		}
	}()
	_, err = holder.Exec(contractCtx, `SELECT 1 FROM reminder_catalogs WHERE app_id = $1 FOR UPDATE`, contractApp)
	mustNoError(testInstance, err, "lock catalog row")

	done := make(chan error, 1)
	go func() {
		_, commitErr := store.CommitSnapshot(contractCtx, contractApp, snapID(1), contractNow.Add(time.Minute))
		done <- commitErr
	}()
	// Wait until Postgres reports a backend blocked on a lock, so the check
	// below cannot pass before the commit has even reached the catalog row.
	lockWaitDeadline := time.Now().Add(pgTestBudget)
	for {
		select {
		case commitErr := <-done:
			testInstance.Fatalf("commit finished while the catalog row was locked: %v", commitErr)
		default:
		}
		var blockedBackends int
		err = pool.QueryRow(contractCtx,
			`SELECT count(*) FROM pg_stat_activity
			 WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock'`).
			Scan(&blockedBackends)
		mustNoError(testInstance, err, "poll lock waiters")
		if blockedBackends > 0 {
			break
		}
		if time.Now().After(lockWaitDeadline) {
			testInstance.Fatal("commit never blocked on the catalog row lock")
		}
		time.Sleep(10 * time.Millisecond)
	}
	select {
	case commitErr := <-done:
		testInstance.Fatalf("commit finished while the catalog row was locked: %v", commitErr)
	default:
	}
	mustNoError(testInstance, holder.Commit(contractCtx), "release lock")
	released = true
	select {
	case commitErr := <-done:
		mustNoError(testInstance, commitErr, "commit after release")
	case <-time.After(pgTestBudget):
		testInstance.Fatal("commit did not finish after the lock was released")
	}
	var committed bool
	err = pool.QueryRow(contractCtx,
		`SELECT committed_at IS NOT NULL FROM reminder_snapshots WHERE app_id = $1 AND snapshot_id = $2`,
		contractApp, snapID(1)).Scan(&committed)
	mustNoError(testInstance, err, "read snapshot")
	if !committed {
		testInstance.Fatal("snapshot not committed")
	}
}

// TestPGSnapshotCommitVersusChunkSmoke is a smoke test, not the lock proof:
// a concurrent chunk and commit end in one of the two serial orders.
func TestPGSnapshotCommitVersusChunkSmoke(testInstance *testing.T) {
	store, pool := newPGStoreAndPool(testInstance)
	_, err := store.PutCatalog(contractCtx, contractApp, contractCatalog(testInstance, nil), contractNow)
	mustNoError(testInstance, err, "put catalog")
	const rounds = 20
	for round := 1; round <= rounds; round++ {
		snapshotID := snapID(round)
		groupKey := fmt.Sprintf("g%d", round)
		_, err = store.OpenSnapshot(contractCtx, contractApp, snapshotID, contractNow.Add(time.Duration(round)*time.Second))
		mustNoError(testInstance, err, "open snapshot")

		start := make(chan struct{})
		var chunkErr, commitErr error
		var waitGroup sync.WaitGroup
		waitGroup.Add(2)
		go func() {
			defer waitGroup.Done()
			<-start
			_, chunkErr = store.ApplyBatch(contractCtx, contractApp,
				Batch{SnapshotID: snapshotID, UpsertGroups: []Group{storeBatchGroup(groupKey)}}, contractNow.Add(time.Minute))
		}()
		go func() {
			defer waitGroup.Done()
			<-start
			_, commitErr = store.CommitSnapshot(contractCtx, contractApp, snapshotID, contractNow.Add(time.Minute))
		}()
		close(start)
		waitGroup.Wait()
		mustNoError(testInstance, commitErr, "commit")
		var stampedGroupCount int
		err = pool.QueryRow(contractCtx, `SELECT count(*) FROM reminder_groups WHERE app_id = $1 AND group_key = $2 AND snapshot_id = $3`,
			contractApp, groupKey, snapshotID).Scan(&stampedGroupCount)
		mustNoError(testInstance, err, "count stamped groups")
		switch {
		case chunkErr == nil && stampedGroupCount == 1:
		case errors.Is(chunkErr, ErrSnapshotCommitted) && stampedGroupCount == 0:
		default:
			testInstance.Fatalf("round %d: chunk err = %v with %d stamped groups, want one serial order", round, chunkErr, stampedGroupCount)
		}
	}
}

func TestPGStoreConcurrentReclaim(testInstance *testing.T) {
	store, _ := newPGStoreAndPool(testInstance)
	claim := claimFor(personKey(contractApp, "g", ""), 2)
	first, err := store.ClaimFire(contractCtx, claim, contractNow.Add(-time.Hour))
	mustNoError(testInstance, err, "first claim")
	_, err = store.CompleteFire(contractCtx, completion(first.Fire, StatusFailed, OutcomeFailed, ReasonSendFailed), contractNow.Add(-time.Hour))
	mustNoError(testInstance, err, "fail the claim")

	// claimFor sets ReclaimBefore to contractNow-1m, so the winner's fresh claim
	// (claimed_at = contractNow) is never reclaimable and the losers are held.
	const workers = 8
	counts := runConcurrently(testInstance, workers, func() (ClaimResult, error) {
		return store.ClaimFire(contractCtx, claim, contractNow)
	})
	if counts[ClaimReclaimed] != 1 || counts[ClaimReclaimed]+counts[ClaimHeld] != workers {
		testInstance.Fatalf("outcomes = %v, want exactly one reclaimed and the rest held", counts)
	}
}

func TestPGStoreLatestFiresUsesKeyIndex(testInstance *testing.T) {
	_, pool := newPGStoreAndPool(testInstance)
	// An empty table has no statistics, so the planner may prefer another index
	// on cost ties; give it a realistic spread of keys within one app first.
	_, err := pool.Exec(contractCtx,
		`INSERT INTO reminder_fires (app_id, target_kind, target_ref, type_id, item_key, group_key, period_key,
	period_tuple, status, slot_at, claimed_at, created_at)
SELECT 'app_one', 'person', 'ddajelyohopj5bff', 'type_' || (n % 50), 'item_' || n, 'group_' || (n % 20),
	'rem1:' || lpad(to_hex(n), 64, '0'), 'tuple', 'claimed', now(), now(), now() - make_interval(secs => n)
FROM generate_series(1, 5000) AS n`)
	mustNoError(testInstance, err, "seed fires")
	_, err = pool.Exec(contractCtx, `ANALYZE reminder_fires`)
	mustNoError(testInstance, err, "analyze")
	for _, key := range []FireKey{
		personKey(contractApp, "", ""),
		personKey(contractApp, "g", "i"),
	} {
		for _, query := range []string{latestFireSQL, latestSentFireSQL} {
			plan := explain(testInstance, pool, query, key)
			if !strings.Contains(plan, "reminder_fires_key_idx") {
				testInstance.Fatalf("plan for key %+v does not use reminder_fires_key_idx:\n%s", key, plan)
			}
		}
	}
}

func TestPGStoreListFiresUsesAppCreatedIndex(testInstance *testing.T) {
	_, pool := newPGStoreAndPool(testInstance)
	// Spread rows over several apps so the app-prefixed index is the cheap choice.
	_, err := pool.Exec(contractCtx,
		`INSERT INTO reminder_fires (app_id, target_kind, target_ref, type_id, item_key, group_key, period_key,
	period_tuple, status, slot_at, claimed_at, created_at)
SELECT 'app_' || (n % 100), 'person', 'ddajelyohopj5bff', 'type_' || (n % 50), 'item_' || n, 'group_' || (n % 20),
	'rem1:' || lpad(to_hex(n), 64, '0'), 'tuple', 'claimed', now(), now(), now() - make_interval(secs => n)
FROM generate_series(1, 5000) AS n`)
	mustNoError(testInstance, err, "seed fires")
	_, err = pool.Exec(contractCtx, `ANALYZE reminder_fires`)
	mustNoError(testInstance, err, "analyze")
	sql, args := listFiresSQL("app_1", FireQuery{Limit: 50})
	tx, err := pool.Begin(contractCtx)
	mustNoError(testInstance, err, "begin")
	defer func() { _ = tx.Rollback(contractCtx) }()
	_, err = tx.Exec(contractCtx, `SET LOCAL enable_seqscan = off`)
	mustNoError(testInstance, err, "set")
	rows, err := tx.Query(contractCtx, `EXPLAIN `+sql, args...)
	mustNoError(testInstance, err, "explain")
	defer rows.Close()
	var plan strings.Builder
	for rows.Next() {
		var line string
		mustNoError(testInstance, rows.Scan(&line), "scan plan")
		plan.WriteString(line + "\n")
	}
	mustNoError(testInstance, rows.Err(), "plan rows")
	if !strings.Contains(plan.String(), "reminder_fires_app_created_idx") {
		testInstance.Fatalf("ListFires plan does not use reminder_fires_app_created_idx:\n%s", plan.String())
	}
}

func TestPGStoreLoadAppItemsUsesAppScopedIndex(testInstance *testing.T) {
	_, pool := newPGStoreAndPool(testInstance)
	// Spread items over many apps so the planner has statistics that make an
	// app_id-scoped index the cheap choice.
	_, err := pool.Exec(contractCtx,
		`INSERT INTO reminder_groups (app_id, group_key, label)
SELECT 'app_' || a, 'group', 'Group' FROM generate_series(1, 50) AS a`)
	mustNoError(testInstance, err, "seed groups")
	_, err = pool.Exec(contractCtx,
		`INSERT INTO reminder_items (app_id, item_key, group_key, type_id, label, expires_at)
SELECT 'app_' || (n % 50 + 1), 'item_' || n, 'group', 'chore', 'Item', now() + make_interval(secs => n)
FROM generate_series(1, 5000) AS n`)
	mustNoError(testInstance, err, "seed items")
	_, err = pool.Exec(contractCtx, `ANALYZE reminder_items`)
	mustNoError(testInstance, err, "analyze")

	tx, err := pool.Begin(contractCtx)
	mustNoError(testInstance, err, "begin")
	defer func() { _ = tx.Rollback(contractCtx) }()
	_, err = tx.Exec(contractCtx, `SET LOCAL enable_seqscan = off`)
	mustNoError(testInstance, err, "disable seqscan")
	rows, err := tx.Query(contractCtx, `EXPLAIN `+loadAppItemsSQL, "app_1", time.Now())
	mustNoError(testInstance, err, "explain")
	defer rows.Close()
	var plan strings.Builder
	for rows.Next() {
		var line string
		mustNoError(testInstance, rows.Scan(&line), "scan plan")
		plan.WriteString(line + "\n")
	}
	mustNoError(testInstance, rows.Err(), "plan rows")
	text := plan.String()
	if !strings.Contains(text, "reminder_items_pkey") && !strings.Contains(text, "reminder_items_group_idx") {
		testInstance.Fatalf("item read does not use an app_id-scoped index:\n%s", text)
	}
	if strings.Contains(text, "reminder_items_expires_idx") || strings.Contains(text, "Seq Scan") {
		testInstance.Fatalf("item read scans beyond the app:\n%s", text)
	}
}

// explain runs EXPLAIN on one transaction (so SET LOCAL and the EXPLAIN share a
// connection) with sequential scans disabled, and returns the plan text.
func explain(testInstance *testing.T, pool *pgxpool.Pool, query string, key FireKey) string {
	testInstance.Helper()
	tx, err := pool.Begin(contractCtx)
	if err != nil {
		testInstance.Fatalf("begin: %v", err)
	}
	defer func() { _ = tx.Rollback(contractCtx) }()
	if _, err = tx.Exec(contractCtx, `SET LOCAL enable_seqscan = off`); err != nil {
		testInstance.Fatalf("set: %v", err)
	}
	rows, err := tx.Query(contractCtx, `EXPLAIN `+query, key.AppID, string(key.Target.Kind), key.Target.Ref,
		key.TypeID, key.ItemKey, key.GroupKey)
	if err != nil {
		testInstance.Fatalf("explain: %v", err)
	}
	defer rows.Close()
	var plan strings.Builder
	for rows.Next() {
		var line string
		if err = rows.Scan(&line); err != nil {
			testInstance.Fatalf("scan plan: %v", err)
		}
		plan.WriteString(line + "\n")
	}
	if err = rows.Err(); err != nil {
		testInstance.Fatalf("plan rows: %v", err)
	}
	return plan.String()
}
