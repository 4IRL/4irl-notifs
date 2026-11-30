package message

import "context"

// BroadcastLimiter is the per-app broadcast cap. Reserve records one broadcast and returns a
// *broadcastlimit.RateLimitedError over the cap, or any other error when the store cannot answer
// (callers refuse). Release gives one slot back when a request is refused after reserving. It is
// satisfied by *broadcastlimit.PGStore.
type BroadcastLimiter interface {
	Reserve(ctx context.Context, appID string) error
	Release(ctx context.Context, appID string) error
}
