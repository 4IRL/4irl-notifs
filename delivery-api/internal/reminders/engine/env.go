package engine

import (
	"fmt"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/envint"
)

const (
	// EnabledEnvVar switches the reminders loop on. Unset, empty, 0 and false mean off.
	EnabledEnvVar = "DELIVERY_REMINDERS_ENABLED"
	// TickEnvVar is the test-stack-only loop tick in seconds (1-60, empty means Tick).
	TickEnvVar = "DELIVERY_REMINDERS_TICK_SECONDS"
	// maxTickSeconds is the upper bound of TickEnvVar, the production tick.
	maxTickSeconds = int(Tick / time.Second)
)

// EnabledFromEnv reads DELIVERY_REMINDERS_ENABLED through getenv. It fails
// closed: empty (unset), "0" and "false" mean off, "1" and "true" mean on, and
// anything else is an error. The error text never echoes the value.
func EnabledFromEnv(getenv func(string) string) (bool, error) {
	switch getenv(EnabledEnvVar) {
	case "", "0", "false":
		return false, nil
	case "1", "true":
		return true, nil
	default:
		return false, fmt.Errorf("invalid %s", EnabledEnvVar)
	}
}

// TickFromEnv reads DELIVERY_REMINDERS_TICK_SECONDS through getenv. Empty gives
// Tick; anything else must be an integer from 1 to 60. The error text never
// echoes the value.
func TickFromEnv(getenv func(string) string) (time.Duration, error) {
	seconds, err := envint.Bounded(getenv, TickEnvVar, maxTickSeconds, maxTickSeconds)
	if err != nil {
		return 0, err
	}
	return time.Duration(seconds) * time.Second, nil
}
