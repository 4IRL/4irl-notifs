package httpapi

import (
	"context"
	"sync"
	"time"
)

// PendingHealthDestination is one pending (no URL) health destination with
// parked deliveries.
type PendingHealthDestination struct {
	ID              int64
	Name            string
	OwnerAppID      *string
	Enabled         bool
	WaitingCount    int
	OldestWaitingAt time.Time
}

// PendingHealthSnapshot is the pending-health view served on /readyz. When
// Available is false no other field is meaningful.
type PendingHealthSnapshot struct {
	Available    bool
	Stale        bool
	AsOf         time.Time
	Destinations []PendingHealthDestination
	More         int
}

// PendingHealthReporter returns the current pending-health snapshot. It has no
// error return: the reporter fails soft and flags unavailable or stale data.
type PendingHealthReporter interface {
	PendingHealthSnapshot(ctx context.Context) PendingHealthSnapshot
}

// pendingHealthBody is the JSON form of the pending_health block on GET
// /readyz. When Available is false every other field is nil and omitted, so
// the unavailable form is exactly {"available":false}.
type pendingHealthBody struct {
	Available        bool                        `json:"available"`
	Stale            *bool                       `json:"stale,omitempty"`
	AsOf             *string                     `json:"as_of,omitempty"`
	Destinations     *[]pendingHealthDestination `json:"destinations,omitempty"`
	DestinationsMore *int                        `json:"destinations_more,omitempty"`
}

type pendingHealthDestination struct {
	ID               int64   `json:"id"`
	Name             string  `json:"name"`
	OwnerAppID       *string `json:"owner_app_id"`
	Enabled          bool    `json:"enabled"`
	WaitingCount     int     `json:"waiting_count"`
	OldestWaitingAt  string  `json:"oldest_waiting_at"`
	OldestAgeSeconds int64   `json:"oldest_age_seconds"`
}

// fillReporterBlocks sets the held and pending_health blocks. When both
// reporters are set they refresh concurrently and the handler waits for both,
// so worst-case latency is the slower refresh, not their sum (see the
// heldRefreshTimeout budget in internal/readiness). net/http only recovers
// panics on the request goroutine, so each spawned fetch recovers itself: a
// reporter panic is logged and that block is omitted (left nil).
func (server *Server) fillReporterBlocks(ctx context.Context, body *readinessResponseBody) {
	var waitGroup sync.WaitGroup
	if server.held != nil {
		waitGroup.Add(1)
		go func() {
			defer waitGroup.Done()
			defer server.recoverReporterPanic("held")
			body.Held = server.heldStatus(ctx)
		}()
	}
	if server.pendingHealth != nil {
		waitGroup.Add(1)
		go func() {
			defer waitGroup.Done()
			defer server.recoverReporterPanic("pending_health")
			body.PendingHealth = server.pendingHealthStatus(server.pendingHealth.PendingHealthSnapshot(ctx))
		}()
	}
	waitGroup.Wait()
}

// recoverReporterPanic must be deferred directly by the goroutine it guards.
func (server *Server) recoverReporterPanic(blockName string) {
	if recovered := recover(); recovered != nil {
		server.logger.Error("readyz reporter panicked; block omitted", "block", blockName, "panic", recovered)
	}
}

// pendingHealthStatus renders a snapshot. oldest_age_seconds is computed from
// the server clock at serve time and clamped to zero.
func (server *Server) pendingHealthStatus(snapshot PendingHealthSnapshot) *pendingHealthBody {
	if !snapshot.Available {
		return &pendingHealthBody{Available: false}
	}
	now := server.now()
	destinations := make([]pendingHealthDestination, 0, len(snapshot.Destinations))
	for _, destination := range snapshot.Destinations {
		ageSeconds := int64(now.Sub(destination.OldestWaitingAt) / time.Second)
		if ageSeconds < 0 {
			ageSeconds = 0
		}
		destinations = append(destinations, pendingHealthDestination{
			ID:               destination.ID,
			Name:             destination.Name,
			OwnerAppID:       destination.OwnerAppID,
			Enabled:          destination.Enabled,
			WaitingCount:     destination.WaitingCount,
			OldestWaitingAt:  destination.OldestWaitingAt.UTC().Format(time.RFC3339),
			OldestAgeSeconds: ageSeconds,
		})
	}
	stale := snapshot.Stale
	more := snapshot.More
	return &pendingHealthBody{
		Available:        true,
		Stale:            &stale,
		AsOf:             formatUTC(&snapshot.AsOf),
		Destinations:     &destinations,
		DestinationsMore: &more,
	}
}
