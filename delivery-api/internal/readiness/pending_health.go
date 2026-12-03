package readiness

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/httpapi"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
)

const (
	// PendingHealthCacheTTL is how long a refresh attempt is reused before the next one.
	PendingHealthCacheTTL = 30 * time.Second
	// PendingHealthLimit caps the destination list in a snapshot.
	PendingHealthLimit = 20
	// pendingHealthRefreshTimeout bounds one refresh. It runs concurrently with
	// the held refresh, so it must not exceed heldRefreshTimeout.
	pendingHealthRefreshTimeout = heldRefreshTimeout
)

// PendingHealthCounter lists pending (no URL) health destinations that have parked deliveries.
type PendingHealthCounter interface {
	PendingHealthSummaries(ctx context.Context, limit int) ([]registry.PendingHealthSummary, int, error)
}

// PendingHealthConfig configures a PendingHealthCache.
type PendingHealthConfig struct {
	Counter PendingHealthCounter
	Now     func() time.Time
	Logger  *slog.Logger
}

// PendingHealthCache is a TTL-cached, fail-soft httpapi.PendingHealthReporter.
type PendingHealthCache struct {
	counter PendingHealthCounter
	now     func() time.Time
	logger  *slog.Logger

	mutex       sync.Mutex
	hasAttempt  bool
	lastAttempt time.Time
	hasGood     bool
	good        httpapi.PendingHealthSnapshot
	stale       bool
}

var _ httpapi.PendingHealthReporter = (*PendingHealthCache)(nil)

// NewPendingHealthCache returns a PendingHealthCache. It panics on a nil Counter.
func NewPendingHealthCache(config PendingHealthConfig) *PendingHealthCache {
	if config.Counter == nil {
		panic("readiness.NewPendingHealthCache: nil counter")
	}
	nowFunc := config.Now
	if nowFunc == nil {
		nowFunc = time.Now
	}
	logger := config.Logger
	if logger == nil {
		logger = slog.Default()
	}
	return &PendingHealthCache{counter: config.Counter, now: nowFunc, logger: logger}
}

// PendingHealthSnapshot serves the cached snapshot within the TTL, otherwise
// refreshes synchronously (single-flight under the mutex).
func (cache *PendingHealthCache) PendingHealthSnapshot(ctx context.Context) httpapi.PendingHealthSnapshot {
	cache.mutex.Lock()
	defer cache.mutex.Unlock()

	if cache.hasAttempt && cache.now().Sub(cache.lastAttempt) < PendingHealthCacheTTL {
		return cache.current()
	}

	started := cache.now()
	refreshCtx, cancel := context.WithTimeout(ctx, pendingHealthRefreshTimeout)
	summaries, more, refreshErr := cache.counter.PendingHealthSummaries(refreshCtx, PendingHealthLimit)
	cancel()

	if refreshErr != nil {
		if ctx.Err() != nil {
			// The caller went away: not a refresh failure.
			return cache.current()
		}
		cache.lastAttempt = cache.now()
		cache.hasAttempt = true
		logText := "pending health refresh failed; pending health unavailable"
		if cache.hasGood {
			cache.stale = true
			logText = "pending health refresh failed; serving last good value"
		}
		cache.logger.Warn(logText, "error", refreshErr, "duration_ms", cache.now().Sub(started).Milliseconds())
		return cache.current()
	}

	snapshot := httpapi.PendingHealthSnapshot{
		Available:    true,
		AsOf:         cache.now(),
		Destinations: make([]httpapi.PendingHealthDestination, 0, len(summaries)),
		More:         more,
	}
	for _, summary := range summaries {
		snapshot.Destinations = append(snapshot.Destinations, httpapi.PendingHealthDestination{
			ID:              summary.DestinationID,
			Name:            summary.Name,
			OwnerAppID:      summary.OwnerAppID,
			Enabled:         summary.Enabled,
			WaitingCount:    summary.WaitingCount,
			OldestWaitingAt: summary.OldestWaitingAt,
		})
	}
	cache.lastAttempt = cache.now()
	cache.hasAttempt = true
	cache.hasGood = true
	cache.stale = false
	cache.good = snapshot
	return cache.current()
}

// current returns a copy of the cached snapshot (caller holds the mutex).
func (cache *PendingHealthCache) current() httpapi.PendingHealthSnapshot {
	if !cache.hasGood {
		return httpapi.PendingHealthSnapshot{Available: false}
	}
	snapshot := cache.good
	snapshot.Stale = cache.stale
	snapshot.Destinations = append([]httpapi.PendingHealthDestination{}, cache.good.Destinations...)
	return snapshot
}
