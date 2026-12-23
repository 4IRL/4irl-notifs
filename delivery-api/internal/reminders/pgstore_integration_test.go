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
