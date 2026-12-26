package engine

import (
	"context"
	"fmt"
	"log/slog"
	"time"
)

// Run is the reminders loop, shaped like heartbeat.RunChecker: one tick at
// once, then one per Interval until ctx ends. An invalid config logs an ERROR
// and returns. A panic in a tick is recovered and logged with its value; the
// loop carries on, and the freshness mark is not recorded for that tick.
func Run(ctx context.Context, config Config) {
	engine, err := New(config)
	if err != nil {
		logger := config.Logger
		if logger == nil {
			logger = slog.Default()
		}
		logger.Error("reminders loop not started: invalid configuration", "error", err.Error())
		return
	}
	logger := engine.config.Logger

	run := func() {
		defer func() {
			if recovered := recover(); recovered != nil {
				logger.Error("reminders tick panicked", "step", "panic", "panic", fmt.Sprint(recovered))
			}
		}()
		// Tick logs its own failures and records freshness when it completes.
		_, _ = engine.Tick(ctx)
	}

	if ctx.Err() != nil {
		return
	}
	run()
	ticker := time.NewTicker(engine.config.Interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			run()
		}
	}
}
