package broadcastlimit

import (
	"testing"
	"time"
)

func TestBroadcastTuningConstantsArePinned(testInstance *testing.T) {
	// The literals pin the documented values so a change must be deliberate.
	if Limit != 10 || Window != time.Hour || LockPrefix != "broadcast_limit:" ||
		ReserveTimeout != 3*time.Second || ReleaseTimeout != 3*time.Second {
		testInstance.Fatalf("limits: limit=%d window=%v prefix=%q reserve=%v release=%v",
			Limit, Window, LockPrefix, ReserveTimeout, ReleaseTimeout)
	}
}

func TestNewPGStoreUsesTheTimeouts(testInstance *testing.T) {
	store := NewPGStore(nil)
	if store.reserveTimeout != ReserveTimeout || store.releaseTimeout != ReleaseTimeout {
		testInstance.Fatalf("timeouts = %v %v", store.reserveTimeout, store.releaseTimeout)
	}
}
