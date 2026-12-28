package dispatch

import (
	"context"
	"errors"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakePurger records the bounds the reminders phases are called with.
type fakePurger struct {
	mutex       sync.Mutex
	itemNows    []time.Time
	fireCutoffs []time.Time
	itemCount   int64
	fireCount   int64
	itemErr     error
	fireErr     error
	itemPanics  bool
	firePanics  bool
	itemCalled  chan struct{}
	fireCalled  chan struct{}
}

func newFakePurger() *fakePurger {
	return &fakePurger{itemCalled: make(chan struct{}, 16), fireCalled: make(chan struct{}, 16)}
}

func (purger *fakePurger) PurgeExpiredItems(_ context.Context, now time.Time) (int64, error) {
	purger.mutex.Lock()
	purger.itemNows = append(purger.itemNows, now)
	count, err, shouldPanic := purger.itemCount, purger.itemErr, purger.itemPanics
	purger.mutex.Unlock()
	select {
	case purger.itemCalled <- struct{}{}:
	default:
	}
	if shouldPanic {
		panic("item purge exploded")
	}
	return count, err
}

func (purger *fakePurger) PurgeAgedFires(_ context.Context, cutoff time.Time) (int64, error) {
	purger.mutex.Lock()
	purger.fireCutoffs = append(purger.fireCutoffs, cutoff)
	count, err, shouldPanic := purger.fireCount, purger.fireErr, purger.firePanics
	purger.mutex.Unlock()
	select {
	case purger.fireCalled <- struct{}{}:
	default:
	}
	if shouldPanic {
		panic("fire purge exploded")
	}
	return count, err
}

func (purger *fakePurger) seen() (itemNows, fireCutoffs []time.Time) {
	purger.mutex.Lock()
	defer purger.mutex.Unlock()
	return append([]time.Time(nil), purger.itemNows...), append([]time.Time(nil), purger.fireCutoffs...)
}

// runReminderSweeper runs one immediate sweep with the given purger and fire
// retention, waits until the sweep is over (the reminders phases come last, so a
// call to PurgeAgedFires ends it, and with a nil purger the held phase does),
// and returns the logs.
func runReminderSweeper(
	t *testing.T, expirer *fakeExpirer, purger *fakePurger, retention, fireRetention time.Duration,
) string {
	t.Helper()
	logs := &lockedBuffer{}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	config := SweeperConfig{
		Expirer: expirer, Retention: retention, HeldTTL: testHeldTTL, Interval: time.Hour,
		Now:    func() time.Time { return testClockStart },
		Logger: slog.New(slog.NewTextHandler(logs, &slog.HandlerOptions{Level: slog.LevelDebug})),
	}
	if purger != nil {
		config.Reminders = purger
		config.ReminderFireRetention = fireRetention
	}
	go func() {
		defer close(done)
		RunSweeper(ctx, config)
	}()
	waitForCall(t, expirer)
	waitForHeldCall(t, expirer)
	if purger != nil && fireRetention > 0 {
		select {
		case <-purger.itemCalled:
		case <-time.After(testWaitTimeout):
			t.Fatal("timed out waiting for PurgeExpiredItems")
		}
		select {
		case <-purger.fireCalled:
		case <-time.After(testWaitTimeout):
			t.Fatal("timed out waiting for PurgeAgedFires")
		}
	}
	cancel()
	select {
	case <-done:
	case <-time.After(testWaitTimeout):
		t.Error("RunSweeper did not return after cancel")
	}
	return logs.String()
}

func TestRunSweeperReminderCutoffs(t *testing.T) {
	const day = 24 * time.Hour
	for _, testCase := range []struct {
		name          string
		retention     time.Duration
		fireRetention time.Duration
	}{
		{name: "30 day message retention gets the 35 day ledger floor", retention: 30 * day, fireRetention: 35 * day},
		{name: "60 day retention keeps 60 days", retention: 60 * day, fireRetention: 60 * day},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			purger := newFakePurger()
			purger.itemCount, purger.fireCount = 4, 9
			logs := runReminderSweeper(t, newFakeExpirer(), purger, testCase.retention, testCase.fireRetention)
			itemNows, fireCutoffs := purger.seen()
			if len(itemNows) != 1 || !itemNows[0].Equal(testClockStart) {
				t.Errorf("item purge bounds = %v, want exactly now", itemNows)
			}
			if want := testClockStart.Add(-testCase.fireRetention); len(fireCutoffs) != 1 || !fireCutoffs[0].Equal(want) {
				t.Errorf("fire purge cutoffs = %v, want %v", fireCutoffs, want)
			}
			for _, want := range []string{"reminder item sweep deleted", "deleted=4", "reminder fire sweep deleted", "deleted=9"} {
				if !strings.Contains(logs, want) {
					t.Errorf("logs lack %q:\n%s", want, logs)
				}
			}
		})
	}
}

func TestRunSweeperMessagePhasesRunWhenReminderPhasesFail(t *testing.T) {
	purger := newFakePurger()
	purger.itemErr = errors.New("purge expired reminder items: database unavailable")
	purger.fireErr = errors.New("purge aged reminder fires: database unavailable")
	logs := runReminderSweeper(t, newFakeExpirer(), purger, time.Hour, time.Hour)
	for _, want := range []string{"reminder item sweep failed", "reminder fire sweep failed"} {
		if !strings.Contains(logs, want) {
			t.Errorf("logs lack %q:\n%s", want, logs)
		}
	}
}

func TestRunSweeperDoesNotLogACanceledReminderPurgeAsAFailure(t *testing.T) {
	purger := newFakePurger()
	purger.itemErr = context.Canceled
	purger.fireErr = context.Canceled
	logs := runReminderSweeper(t, newFakeExpirer(), purger, time.Hour, time.Hour)
	for _, unwanted := range []string{"reminder item sweep failed", "reminder fire sweep failed"} {
		if strings.Contains(logs, unwanted) {
			t.Errorf("logs contain %q for a canceled purge:\n%s", unwanted, logs)
		}
	}
}

func TestRunSweeperMessagePhasesRunWhenReminderPhasesPanic(t *testing.T) {
	purger := newFakePurger()
	purger.itemPanics = true
	purger.firePanics = true
	logs := runReminderSweeper(t, newFakeExpirer(), purger, time.Hour, time.Hour)
	for _, want := range []string{"reminder item sweep panicked", "reminder fire sweep panicked"} {
		if !strings.Contains(logs, want) {
			t.Errorf("logs lack %q:\n%s", want, logs)
		}
	}
}

func TestRunSweeperReminderPhasesRunWhenMessagePhasesFail(t *testing.T) {
	for _, testCase := range []struct {
		name    string
		breakIt func(*fakeExpirer)
	}{
		{name: "errors", breakIt: func(expirer *fakeExpirer) {
			expirer.err = errors.New("database unavailable")
			expirer.heldErr = errors.New("database unavailable")
		}},
		{name: "panics", breakIt: func(expirer *fakeExpirer) {
			expirer.panics = true
			expirer.heldPanics = true
		}},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			expirer := newFakeExpirer()
			testCase.breakIt(expirer)
			purger := newFakePurger()
			runReminderSweeper(t, expirer, purger, time.Hour, time.Hour)
			itemNows, fireCutoffs := purger.seen()
			if len(itemNows) != 1 || len(fireCutoffs) != 1 {
				t.Errorf("reminder phases ran %d and %d times, want 1 each", len(itemNows), len(fireCutoffs))
			}
		})
	}
}

func TestRunSweeperSkipsReminderPhasesOnInvalidFireRetention(t *testing.T) {
	purger := newFakePurger()
	logs := runReminderSweeper(t, newFakeExpirer(), purger, time.Hour, 0)
	itemNows, fireCutoffs := purger.seen()
	if len(itemNows) != 0 || len(fireCutoffs) != 0 {
		t.Errorf("reminder phases ran with a zero retention: %v %v", itemNows, fireCutoffs)
	}
	if !strings.Contains(logs, "level=ERROR") || !strings.Contains(logs, "reminder sweeps disabled") {
		t.Errorf("an invalid fire retention must be logged as an error:\n%s", logs)
	}
}

func TestRunSweeperNilReminderPurgerKeepsMessageBehaviour(t *testing.T) {
	expirer := newFakeExpirer()
	logs := runReminderSweeper(t, expirer, nil, time.Hour, 0)
	if got := len(expirer.cutoffsSeen()); got != 1 {
		t.Errorf("retention sweeps = %d, want 1", got)
	}
	if strings.Contains(logs, "reminder") {
		t.Errorf("a nil purger must log nothing about reminders:\n%s", logs)
	}
}
