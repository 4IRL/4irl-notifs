// Package broadcastlimit is the per-app cap on app broadcasts: a Postgres-backed count of accepted
// broadcasts per app in a rolling window. Reserve records a broadcast in one short transaction;
// Release gives one slot back when a request is refused after reserving.
package broadcastlimit

import "time"

const (
	// Limit is the most broadcasts one app may send per Window.
	Limit = 10
	// Window is the rolling window the cap counts over.
	Window = time.Hour
	// LockPrefix prefixes the app id in the per-app advisory lock key.
	LockPrefix = "broadcast_limit:"
	// ReserveTimeout bounds the whole reservation (begin, lock, prune, count, insert, commit).
	ReserveTimeout = 3 * time.Second
	// ReleaseTimeout bounds the whole release (begin, lock, delete, commit).
	ReleaseTimeout = 3 * time.Second
)

// RateLimitedError is returned by Reserve when the cap is reached. Nothing was recorded.
type RateLimitedError struct {
	// RetryAfter is the wait until a broadcast could be admitted, in whole seconds, at least 1s.
	RetryAfter time.Duration
}

// Error implements error.
func (*RateLimitedError) Error() string { return "broadcast rate limit exceeded" }
