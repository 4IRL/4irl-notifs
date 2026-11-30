//go:build integration

package broadcastlimit

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/pgtest"
)

const broadcastTestBudget = 30 * time.Second

func newBroadcastStore(testInstance *testing.T) (context.Context, *PGStore, *pgxpool.Pool) {
	testInstance.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), broadcastTestBudget)
	testInstance.Cleanup(cancel)
	pool := pgtest.IsolatedPool(ctx, testInstance)
	return ctx, NewPGStore(pool), pool
}

func countRows(ctx context.Context, testInstance *testing.T, pool *pgxpool.Pool, appID string) int {
	testInstance.Helper()
	var count int
	if scanErr := pool.QueryRow(ctx, `SELECT count(*) FROM app_broadcasts WHERE app_id = $1`, appID).Scan(&count); scanErr != nil {
		testInstance.Fatalf("count rows: %v", scanErr)
	}
	return count
}

// seed inserts rows broadcast ageSeconds ago.
func seed(ctx context.Context, testInstance *testing.T, pool *pgxpool.Pool, appID string, rows int, ageSeconds float64) {
	testInstance.Helper()
	if _, insertErr := pool.Exec(ctx,
		`INSERT INTO app_broadcasts (app_id, broadcast_at)
SELECT $1, clock_timestamp() - $2::float8 * interval '1 second' FROM generate_series(1, $3)`,
		appID, ageSeconds, rows); insertErr != nil {
		testInstance.Fatalf("seed: %v", insertErr)
	}
}

func asRateLimited(testInstance *testing.T, err error) *RateLimitedError {
	testInstance.Helper()
	var rateLimited *RateLimitedError
	if !errors.As(err, &rateLimited) {
		testInstance.Fatalf("err = %v, want *RateLimitedError", err)
	}
	return rateLimited
}

func fillToLimit(ctx context.Context, testInstance *testing.T, store *PGStore, appID string) {
	testInstance.Helper()
	for attempt := 1; attempt <= Limit; attempt++ {
		if reserveErr := store.Reserve(ctx, appID); reserveErr != nil {
			testInstance.Fatalf("attempt %d: %v", attempt, reserveErr)
		}
	}
}

func TestReserveAdmitsTenAndRefusesTheEleventhWithoutRecording(testInstance *testing.T) {
	ctx, store, pool := newBroadcastStore(testInstance)
	fillToLimit(ctx, testInstance, store, "urls4irl")
	rateLimited := asRateLimited(testInstance, store.Reserve(ctx, "urls4irl"))
	if rateLimited.RetryAfter < time.Second {
		testInstance.Fatalf("RetryAfter = %v, want >= 1s", rateLimited.RetryAfter)
	}
	if got := countRows(ctx, testInstance, pool, "urls4irl"); got != Limit {
		testInstance.Fatalf("rows = %d, want %d (a refusal records nothing)", got, Limit)
	}
}

func TestReserveCapIsIsolatedPerApp(testInstance *testing.T) {
	ctx, store, _ := newBroadcastStore(testInstance)
	fillToLimit(ctx, testInstance, store, "urls4irl")
	if otherErr := store.Reserve(ctx, "otherapp"); otherErr != nil {
		testInstance.Fatalf("a different app was refused: %v", otherErr)
	}
}

func TestReserveRetryAfterFollowsTheOldestRow(testInstance *testing.T) {
	ctx, store, pool := newBroadcastStore(testInstance)
	seed(ctx, testInstance, pool, "urls4irl", Limit-1, 300)
	seed(ctx, testInstance, pool, "urls4irl", 1, 3000) // oldest: ages out in ~600s
	rateLimited := asRateLimited(testInstance, store.Reserve(ctx, "urls4irl"))
	if rateLimited.RetryAfter < 599*time.Second || rateLimited.RetryAfter > 601*time.Second {
		testInstance.Fatalf("RetryAfter = %v, want ~600s", rateLimited.RetryAfter)
	}
}

func TestReserveRetryAfterRoundsUpAFractionalWait(testInstance *testing.T) {
	ctx, store, pool := newBroadcastStore(testInstance)
	fillToLimit(ctx, testInstance, store, "urls4irl")
	// The oldest row ages out in ~600.5s: ceil gives 601s, a floor would give 600s.
	if _, updateErr := pool.Exec(ctx,
		`UPDATE app_broadcasts SET broadcast_at = clock_timestamp() - interval '2999.5 seconds'
WHERE ctid = (SELECT ctid FROM app_broadcasts WHERE app_id = 'urls4irl' ORDER BY broadcast_at LIMIT 1)`); updateErr != nil {
		testInstance.Fatalf("backdate: %v", updateErr)
	}
	rateLimited := asRateLimited(testInstance, store.Reserve(ctx, "urls4irl"))
	if rateLimited.RetryAfter != 601*time.Second {
		testInstance.Fatalf("RetryAfter = %v, want 601s", rateLimited.RetryAfter)
	}
}

func TestReservePrunesOldRowsAndRoundsRetryAfterUpToOneSecond(testInstance *testing.T) {
	ctx, store, pool := newBroadcastStore(testInstance)
	seed(ctx, testInstance, pool, "urls4irl", 15, 2*3600) // all outside the window
	fillToLimit(ctx, testInstance, store, "urls4irl")
	if got := countRows(ctx, testInstance, pool, "urls4irl"); got != Limit {
		testInstance.Fatalf("rows = %d, want %d (old rows pruned)", got, Limit)
	}
	// The oldest in-window row ages out in 0.5s: RetryAfter must round up to exactly 1s.
	if _, updateErr := pool.Exec(ctx,
		`UPDATE app_broadcasts SET broadcast_at = now() - interval '59 minutes 59.5 seconds'
WHERE ctid = (SELECT ctid FROM app_broadcasts WHERE app_id = 'urls4irl' ORDER BY broadcast_at LIMIT 1)`); updateErr != nil {
		testInstance.Fatalf("backdate: %v", updateErr)
	}
	reserveErr := store.Reserve(ctx, "urls4irl")
	if reserveErr == nil {
		// The row aged out before Reserve ran (a loaded host); the 1s floor cannot be observed.
		testInstance.Skip("oldest row expired before Reserve ran")
	}
	rateLimited := asRateLimited(testInstance, reserveErr)
	if rateLimited.RetryAfter != time.Second {
		testInstance.Fatalf("RetryAfter = %v, want 1s", rateLimited.RetryAfter)
	}
}

// newPooledBroadcastStore returns a store over a pool of maxConns connections (the VPS runs 4), so a
// burst of concurrent callers queues on the pool instead of exhausting the server's connection slots.
func newPooledBroadcastStore(testInstance *testing.T, maxConns int32) (context.Context, *PGStore, *pgxpool.Pool) {
	testInstance.Helper()
	ctx, _, pool := newBroadcastStore(testInstance)
	config := pool.Config().Copy()
	config.MaxConns = maxConns
	limited, poolErr := pgxpool.NewWithConfig(ctx, config)
	if poolErr != nil {
		testInstance.Fatalf("limited pool: %v", poolErr)
	}
	testInstance.Cleanup(limited.Close)
	return ctx, NewPGStore(limited), pool
}

func TestReserveConcurrentCallsAdmitExactlyLimit(testInstance *testing.T) {
	ctx, store, pool := newPooledBroadcastStore(testInstance, 4)
	var waitGroup sync.WaitGroup
	var mutex sync.Mutex
	admitted := 0
	start := make(chan struct{})
	for index := range Limit + 8 {
		waitGroup.Add(1)
		go func() {
			defer waitGroup.Done()
			<-start
			reserveErr := store.Reserve(ctx, "urls4irl")
			var rateLimited *RateLimitedError
			mutex.Lock()
			defer mutex.Unlock()
			if reserveErr == nil {
				admitted++
			} else if !errors.As(reserveErr, &rateLimited) {
				testInstance.Errorf("caller %d: unexpected error: %v", index, reserveErr)
			}
		}()
	}
	close(start)
	waitGroup.Wait()
	if admitted != Limit {
		testInstance.Fatalf("admitted = %d, want %d", admitted, Limit)
	}
	if got := countRows(ctx, testInstance, pool, "urls4irl"); got != Limit {
		testInstance.Fatalf("rows = %d, want %d", got, Limit)
	}
}

func TestReserveFailsWithANonRateLimitErrorWhenTheTableIsMissing(testInstance *testing.T) {
	ctx, store, pool := newBroadcastStore(testInstance)
	if _, dropErr := pool.Exec(ctx, `DROP TABLE app_broadcasts`); dropErr != nil {
		testInstance.Fatalf("drop: %v", dropErr)
	}
	reserveErr := store.Reserve(ctx, "urls4irl")
	var rateLimited *RateLimitedError
	if reserveErr == nil || errors.As(reserveErr, &rateLimited) {
		testInstance.Fatalf("err = %v, want a non-rate-limit error", reserveErr)
	}
}

func TestReserveFailsWithANonRateLimitErrorWhenTheContextIsCanceled(testInstance *testing.T) {
	ctx, store, pool := newBroadcastStore(testInstance)
	canceled, cancel := context.WithCancel(ctx)
	cancel()
	reserveErr := store.Reserve(canceled, "urls4irl")
	var rateLimited *RateLimitedError
	if reserveErr == nil || errors.As(reserveErr, &rateLimited) {
		testInstance.Fatalf("err = %v, want a non-rate-limit error", reserveErr)
	}
	if got := countRows(ctx, testInstance, pool, "urls4irl"); got != 0 {
		testInstance.Fatalf("rows = %d, want 0", got)
	}
}

func TestReserveReturnsPromptlyWhenThePoolIsExhausted(testInstance *testing.T) {
	ctx, _, pool := newBroadcastStore(testInstance)
	config := pool.Config().Copy()
	config.MaxConns = 1
	capped, poolErr := pgxpool.NewWithConfig(ctx, config)
	if poolErr != nil {
		testInstance.Fatalf("capped pool: %v", poolErr)
	}
	testInstance.Cleanup(capped.Close)
	held, acquireErr := capped.Acquire(ctx)
	if acquireErr != nil {
		testInstance.Fatalf("Acquire: %v", acquireErr)
	}
	defer held.Release()
	store := NewPGStore(capped)
	store.reserveTimeout = 50 * time.Millisecond
	store.releaseTimeout = 50 * time.Millisecond

	started := time.Now()
	reserveErr := store.Reserve(ctx, "urls4irl")
	releaseErr := store.Release(ctx, "urls4irl")

	var rateLimited *RateLimitedError
	if reserveErr == nil || errors.As(reserveErr, &rateLimited) || releaseErr == nil || time.Since(started) > 5*time.Second {
		testInstance.Fatalf("reserve=%v release=%v after %v, want prompt non-rate-limit errors", reserveErr, releaseErr, time.Since(started))
	}
	if got := countRows(ctx, testInstance, pool, "urls4irl"); got != 0 {
		testInstance.Fatalf("rows = %d, want 0", got)
	}
}

func TestReleaseFreesExactlyOneSlot(testInstance *testing.T) {
	ctx, store, pool := newBroadcastStore(testInstance)
	fillToLimit(ctx, testInstance, store, "urls4irl")
	asRateLimited(testInstance, store.Reserve(ctx, "urls4irl"))
	seed(ctx, testInstance, pool, "otherapp", 3, 10)

	if releaseErr := store.Release(ctx, "urls4irl"); releaseErr != nil {
		testInstance.Fatalf("Release: %v", releaseErr)
	}
	if got := countRows(ctx, testInstance, pool, "urls4irl"); got != Limit-1 {
		testInstance.Fatalf("rows = %d, want %d", got, Limit-1)
	}
	if got := countRows(ctx, testInstance, pool, "otherapp"); got != 3 {
		testInstance.Fatalf("other app rows = %d, want 3 untouched", got)
	}
	if reserveErr := store.Reserve(ctx, "urls4irl"); reserveErr != nil {
		testInstance.Fatalf("reserve after release: %v", reserveErr)
	}
	asRateLimited(testInstance, store.Reserve(ctx, "urls4irl"))
}

func TestReleaseDeletesTheNewestRowAndKeepsTheOldest(testInstance *testing.T) {
	ctx, store, pool := newBroadcastStore(testInstance)
	ages := []float64{3000, 2000, 1000}
	for _, age := range ages {
		seed(ctx, testInstance, pool, "urls4irl", 1, age)
	}
	if releaseErr := store.Release(ctx, "urls4irl"); releaseErr != nil {
		testInstance.Fatalf("Release: %v", releaseErr)
	}
	var oldestAge, newestAge float64
	if scanErr := pool.QueryRow(ctx,
		`SELECT extract(epoch FROM (clock_timestamp() - min(broadcast_at))), extract(epoch FROM (clock_timestamp() - max(broadcast_at)))
FROM app_broadcasts WHERE app_id = 'urls4irl'`).Scan(&oldestAge, &newestAge); scanErr != nil {
		testInstance.Fatalf("scan: %v", scanErr)
	}
	if oldestAge < 2990 || oldestAge > 3010 {
		testInstance.Fatalf("oldest age = %v, want ~3000 kept", oldestAge)
	}
	if newestAge < 1990 || newestAge > 2010 {
		testInstance.Fatalf("newest age = %v, want ~2000 (the 1000s row is gone)", newestAge)
	}
}

func TestReleaseWithNoRowIsNotAnErrorAndLeavesOtherAppsAlone(testInstance *testing.T) {
	ctx, store, pool := newBroadcastStore(testInstance)
	seed(ctx, testInstance, pool, "otherapp", 3, 10)
	if releaseErr := store.Release(ctx, "urls4irl"); releaseErr != nil {
		testInstance.Fatalf("Release with no rows: %v", releaseErr)
	}
	if got := countRows(ctx, testInstance, pool, "otherapp"); got != 3 {
		testInstance.Fatalf("other app rows = %d, want 3 untouched", got)
	}
}

func TestReleaseFailsWhenTheTableIsMissing(testInstance *testing.T) {
	ctx, store, pool := newBroadcastStore(testInstance)
	if _, dropErr := pool.Exec(ctx, `DROP TABLE app_broadcasts`); dropErr != nil {
		testInstance.Fatalf("drop: %v", dropErr)
	}
	if releaseErr := store.Release(ctx, "urls4irl"); releaseErr == nil {
		testInstance.Fatal("Release succeeded without the table")
	}
}

func TestDeleteExpiredBroadcastsDeletesOnlyOldRowsAndRefusesANonPositiveWindow(testInstance *testing.T) {
	ctx, store, pool := newBroadcastStore(testInstance)
	seed(ctx, testInstance, pool, "urls4irl", 2, 2*3600)
	seed(ctx, testInstance, pool, "urls4irl", 1, 0)

	for _, window := range []time.Duration{0, -time.Hour} {
		if _, refusedErr := store.DeleteExpiredBroadcasts(ctx, time.Now(), window); refusedErr == nil {
			testInstance.Fatalf("window %v was accepted", window)
		}
	}
	if got := countRows(ctx, testInstance, pool, "urls4irl"); got != 3 {
		testInstance.Fatalf("rows after refused sweeps = %d, want 3", got)
	}
	deleted, deleteErr := store.DeleteExpiredBroadcasts(ctx, time.Now(), Window)
	if deleteErr != nil || deleted != 2 {
		testInstance.Fatalf("deleted=%d err=%v, want 2", deleted, deleteErr)
	}
	if got := countRows(ctx, testInstance, pool, "urls4irl"); got != 1 {
		testInstance.Fatalf("rows left = %d, want 1", got)
	}
}
