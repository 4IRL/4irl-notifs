package dispatch

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"strings"
	"testing"
	"time"
)

// newPhaseTestSweeper builds a sweeper with the given fakes and a logger that
// writes to the returned buffer. Its phase clock advances 25 ms per reading, so
// a timed phase logs a known duration_ms.
func newPhaseTestSweeper(expirer Expirer, purger ReminderPurger) (*sweeper, *bytes.Buffer) {
	logs := &bytes.Buffer{}
	base := time.Date(2026, 12, 27, 12, 0, 0, 0, time.UTC)
	readings := 0
	return &sweeper{
		expirer:       expirer,
		reminders:     purger,
		retention:     30 * 24 * time.Hour,
		heldTTL:       testHeldTTL,
		fireRetention: 35 * 24 * time.Hour,
		runReminders:  purger != nil,
		logger:        slog.New(slog.NewTextHandler(logs, nil)),
		now:           func() time.Time { return base },
		phaseTimeSource: func() time.Time {
			readings++
			return base.Add(time.Duration(readings-1) * 25 * time.Millisecond)
		},
	}, logs
}

func TestReminderFireSweepAloneUsesTheFireRetentionCutoffAndLogsItsDuration(t *testing.T) {
	purger := newFakePurger()
	purger.fireCount = 3
	phaseRunner, logs := newPhaseTestSweeper(newFakeExpirer(), purger)
	sweepStart := time.Date(2026, 12, 27, 12, 0, 0, 0, time.UTC)

	phaseRunner.reminderFireSweep(context.Background(), sweepStart)

	itemNows, fireCutoffs := purger.seen()
	if len(itemNows) != 0 || len(fireCutoffs) != 1 {
		t.Fatalf("calls: items %d, fires %d, want 0 and 1", len(itemNows), len(fireCutoffs))
	}
	if want := sweepStart.Add(-35 * 24 * time.Hour); !fireCutoffs[0].Equal(want) {
		t.Fatalf("fire cutoff = %v, want %v", fireCutoffs[0], want)
	}
	for _, want := range []string{"reminder fire sweep deleted old ledger rows", "deleted=3", "duration_ms=25"} {
		if !strings.Contains(logs.String(), want) {
			t.Errorf("log missing %q:\n%s", want, logs.String())
		}
	}
}

func TestReminderItemSweepRecoversAPanicWithoutTouchingTheOtherPhases(t *testing.T) {
	purger := newFakePurger()
	purger.itemPanics = true
	expirer := newFakeExpirer()
	phaseRunner, logs := newPhaseTestSweeper(expirer, purger)

	phaseRunner.reminderItemSweep(context.Background(), time.Date(2026, 12, 27, 12, 0, 0, 0, time.UTC))

	if !strings.Contains(logs.String(), "reminder item sweep panicked") || !strings.Contains(logs.String(), "duration_ms=") {
		t.Fatalf("panic not logged with a duration:\n%s", logs.String())
	}
	if len(expirer.cutoffsSeen()) != 0 || len(expirer.heldCutoffsSeen()) != 0 {
		t.Fatal("a reminder phase panic must not run the message phases")
	}
	if _, fireCutoffs := purger.seen(); len(fireCutoffs) != 0 {
		t.Fatal("the item phase must not run the fire phase")
	}
}

func TestRetentionSweepFailureIsLoggedWithoutADuration(t *testing.T) {
	expirer := newFakeExpirer()
	expirer.err = errors.New("db down")
	phaseRunner, logs := newPhaseTestSweeper(expirer, nil)

	phaseRunner.retentionSweep(context.Background(), time.Date(2026, 12, 27, 12, 0, 0, 0, time.UTC))

	if !strings.Contains(logs.String(), "retention sweep failed") || !strings.Contains(logs.String(), "db down") {
		t.Fatalf("failure not logged:\n%s", logs.String())
	}
	if strings.Contains(logs.String(), "duration_ms") {
		t.Fatalf("an untimed phase must not log a duration:\n%s", logs.String())
	}
}

func TestSweepSkipsTheReminderPhasesUnlessEnabled(t *testing.T) {
	purger := newFakePurger()
	phaseRunner, _ := newPhaseTestSweeper(newFakeExpirer(), purger)
	phaseRunner.runReminders = false

	phaseRunner.sweep(context.Background())

	itemNows, fireCutoffs := purger.seen()
	if len(itemNows) != 0 || len(fireCutoffs) != 0 {
		t.Fatalf("reminder phases ran while disabled: items %d, fires %d", len(itemNows), len(fireCutoffs))
	}
}
