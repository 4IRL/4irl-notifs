package readiness

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
)

type fakePendingCounter struct {
	mutex     sync.Mutex
	calls     int
	summaries []registry.PendingHealthSummary
	more      int
	err       error
	limits    []int
	onCall    func(ctx context.Context) error
}

func (fake *fakePendingCounter) PendingHealthSummaries(
	ctx context.Context, limit int,
) ([]registry.PendingHealthSummary, int, error) {
	fake.mutex.Lock()
	fake.calls++
	fake.limits = append(fake.limits, limit)
	summaries, more, err, onCall := fake.summaries, fake.more, fake.err, fake.onCall
	fake.mutex.Unlock()
	if onCall != nil {
		if hookErr := onCall(ctx); hookErr != nil {
			return nil, 0, hookErr
		}
	}
	return summaries, more, err
}

func (fake *fakePendingCounter) set(summaries []registry.PendingHealthSummary, more int, err error) {
	fake.mutex.Lock()
	defer fake.mutex.Unlock()
	fake.summaries, fake.more, fake.err = summaries, more, err
}

func (fake *fakePendingCounter) callCount() int {
	fake.mutex.Lock()
	defer fake.mutex.Unlock()
	return fake.calls
}

type pendingHarness struct {
	cache   *PendingHealthCache
	clock   *fakeClock
	counter *fakePendingCounter
	logs    *bytes.Buffer
}

func newPendingHarness() *pendingHarness {
	harness := &pendingHarness{
		clock:   &fakeClock{current: time.Date(2026, 12, 2, 17, 0, 0, 0, time.UTC)},
		counter: &fakePendingCounter{},
		logs:    &bytes.Buffer{},
	}
	harness.cache = NewPendingHealthCache(PendingHealthConfig{
		Counter: harness.counter,
		Now:     harness.clock.Now,
		Logger:  slog.New(slog.NewTextHandler(&lockedWriter{buffer: harness.logs}, nil)),
	})
	return harness
}

func sampleSummaries(now time.Time) []registry.PendingHealthSummary {
	owner := "minecrafting-backups"
	return []registry.PendingHealthSummary{
		{DestinationID: 42, Name: "ops", OwnerAppID: &owner, Enabled: true, WaitingCount: 3, OldestWaitingAt: now.Add(-90 * time.Minute)},
		{DestinationID: 57, Name: "operator", Enabled: false, WaitingCount: 1, OldestWaitingAt: now.Add(-15 * time.Minute)},
	}
}

func TestPendingHealthFirstSuccess(testInstance *testing.T) {
	harness := newPendingHarness()
	harness.counter.set(sampleSummaries(harness.clock.Now()), 2, nil)
	snapshot := harness.cache.PendingHealthSnapshot(context.Background())
	if !snapshot.Available || snapshot.Stale || len(snapshot.Destinations) != 2 || snapshot.More != 2 {
		testInstance.Fatalf("snapshot = %+v", snapshot)
	}
	if snapshot.Destinations[0].ID != 42 || snapshot.Destinations[0].OwnerAppID == nil || snapshot.Destinations[1].OwnerAppID != nil {
		testInstance.Fatalf("destinations = %+v", snapshot.Destinations)
	}
	if !snapshot.AsOf.Equal(harness.clock.Now()) {
		testInstance.Fatalf("as_of = %v", snapshot.AsOf)
	}
	if harness.counter.limits[0] != PendingHealthLimit {
		testInstance.Fatalf("limit = %d, want %d", harness.counter.limits[0], PendingHealthLimit)
	}
}

func TestPendingHealthEmptyIsAvailableWithNonNilSlice(testInstance *testing.T) {
	harness := newPendingHarness()
	snapshot := harness.cache.PendingHealthSnapshot(context.Background())
	if !snapshot.Available || snapshot.Destinations == nil || len(snapshot.Destinations) != 0 {
		testInstance.Fatalf("snapshot = %+v", snapshot)
	}
}

func TestPendingHealthFirstFailureIsUnavailableAndRetryWaitsOneTTL(testInstance *testing.T) {
	harness := newPendingHarness()
	harness.counter.set(nil, 0, errors.New("db down"))
	if snapshot := harness.cache.PendingHealthSnapshot(context.Background()); snapshot.Available {
		testInstance.Fatalf("snapshot = %+v, want unavailable", snapshot)
	}
	if !strings.Contains(harness.logs.String(), "db down") || !strings.Contains(harness.logs.String(), "duration_ms") {
		testInstance.Fatalf("log = %q", harness.logs.String())
	}
	harness.clock.Advance(PendingHealthCacheTTL - time.Second)
	harness.cache.PendingHealthSnapshot(context.Background())
	if harness.counter.callCount() != 1 {
		testInstance.Fatalf("calls = %d, want 1 within the TTL", harness.counter.callCount())
	}
	harness.clock.Advance(2 * time.Second)
	harness.cache.PendingHealthSnapshot(context.Background())
	if harness.counter.callCount() != 2 {
		testInstance.Fatalf("calls = %d, want 2 after the TTL", harness.counter.callCount())
	}
}

func TestPendingHealthFailureAfterSuccessServesStaleWithOriginalAsOf(testInstance *testing.T) {
	harness := newPendingHarness()
	harness.counter.set(sampleSummaries(harness.clock.Now()), 0, nil)
	first := harness.cache.PendingHealthSnapshot(context.Background())
	harness.counter.set(nil, 0, errors.New("boom"))
	harness.clock.Advance(PendingHealthCacheTTL + time.Second)
	stale := harness.cache.PendingHealthSnapshot(context.Background())
	if !stale.Available || !stale.Stale || !stale.AsOf.Equal(first.AsOf) || len(stale.Destinations) != 2 {
		testInstance.Fatalf("stale = %+v", stale)
	}
	if !strings.Contains(harness.logs.String(), "boom") {
		testInstance.Fatalf("log = %q", harness.logs.String())
	}
	harness.counter.set(nil, 0, nil)
	harness.clock.Advance(PendingHealthCacheTTL + time.Second)
	fresh := harness.cache.PendingHealthSnapshot(context.Background())
	if fresh.Stale || len(fresh.Destinations) != 0 {
		testInstance.Fatalf("fresh = %+v", fresh)
	}
}

func TestPendingHealthCallerCancelIsNotAFailure(testInstance *testing.T) {
	harness := newPendingHarness()
	harness.counter.set(sampleSummaries(harness.clock.Now()), 0, nil)
	harness.cache.PendingHealthSnapshot(context.Background())
	harness.clock.Advance(PendingHealthCacheTTL + time.Second)

	cancelled, cancel := context.WithCancel(context.Background())
	harness.counter.mutex.Lock()
	harness.counter.onCall = func(ctx context.Context) error {
		cancel()
		return ctx.Err()
	}
	harness.counter.mutex.Unlock()
	snapshot := harness.cache.PendingHealthSnapshot(cancelled)
	if !snapshot.Available || snapshot.Stale {
		testInstance.Fatalf("snapshot after cancel = %+v, want available and not stale", snapshot)
	}
	if strings.Contains(harness.logs.String(), "failed") {
		testInstance.Fatalf("cancel logged a failure: %q", harness.logs.String())
	}
	harness.counter.mutex.Lock()
	harness.counter.onCall = nil
	harness.counter.mutex.Unlock()
	before := harness.counter.callCount()
	harness.cache.PendingHealthSnapshot(context.Background())
	if harness.counter.callCount() != before+1 {
		testInstance.Fatalf("next caller did not refresh")
	}
}

func TestPendingHealthCancelBeforeFirstSuccessStaysUnavailableAndRetries(testInstance *testing.T) {
	harness := newPendingHarness()
	cancelled, cancel := context.WithCancel(context.Background())
	harness.counter.onCall = func(ctx context.Context) error {
		cancel()
		return ctx.Err()
	}
	if snapshot := harness.cache.PendingHealthSnapshot(cancelled); snapshot.Available {
		testInstance.Fatalf("snapshot = %+v", snapshot)
	}
	harness.counter.mutex.Lock()
	harness.counter.onCall = nil
	harness.counter.mutex.Unlock()
	if snapshot := harness.cache.PendingHealthSnapshot(context.Background()); !snapshot.Available {
		testInstance.Fatalf("next caller snapshot = %+v, want available", snapshot)
	}
}

func TestPendingHealthSingleFlight(testInstance *testing.T) {
	harness := newPendingHarness()
	harness.counter.set(sampleSummaries(harness.clock.Now()), 0, nil)
	const callers = 20
	var waitGroup sync.WaitGroup
	for range callers {
		waitGroup.Add(1)
		go func() {
			defer waitGroup.Done()
			harness.cache.PendingHealthSnapshot(context.Background())
		}()
	}
	waitGroup.Wait()
	if harness.counter.callCount() != 1 {
		testInstance.Fatalf("store queries = %d, want exactly 1", harness.counter.callCount())
	}
}

func TestPendingHealthSnapshotIsACopy(testInstance *testing.T) {
	harness := newPendingHarness()
	harness.counter.set(sampleSummaries(harness.clock.Now()), 0, nil)
	first := harness.cache.PendingHealthSnapshot(context.Background())
	first.Destinations[0].Name = "mutated"
	second := harness.cache.PendingHealthSnapshot(context.Background())
	if second.Destinations[0].Name != "ops" {
		testInstance.Fatalf("cache aliased the caller's slice: %q", second.Destinations[0].Name)
	}
}

func TestPendingHealthRefreshTimeoutNotLongerThanHeld(testInstance *testing.T) {
	if pendingHealthRefreshTimeout > heldRefreshTimeout {
		testInstance.Fatalf("pending health timeout %v exceeds held %v", pendingHealthRefreshTimeout, heldRefreshTimeout)
	}
}

func TestPendingHealthRefreshContextCarriesDeadline(testInstance *testing.T) {
	harness := newPendingHarness()
	var deadline time.Time
	var hasDeadline bool
	harness.counter.mutex.Lock()
	harness.counter.onCall = func(ctx context.Context) error {
		deadline, hasDeadline = ctx.Deadline()
		return nil
	}
	harness.counter.mutex.Unlock()

	before := time.Now()
	harness.cache.PendingHealthSnapshot(context.Background())
	after := time.Now()

	if !hasDeadline {
		testInstance.Fatal("refresh context has no deadline")
	}
	if deadline.Before(before.Add(pendingHealthRefreshTimeout)) || deadline.After(after.Add(pendingHealthRefreshTimeout)) {
		testInstance.Fatalf("deadline %v not within %v of the call window [%v, %v]", deadline, pendingHealthRefreshTimeout, before, after)
	}
}
