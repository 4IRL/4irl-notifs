package appidentity

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeBroadcastSweeper records every broadcast sweep (time and window) and signals each call.
type fakeBroadcastSweeper struct {
	mutex      sync.Mutex
	nows       []time.Time
	windows    []time.Duration
	deleted    int64
	err        error
	panicValue any
	called     chan struct{}
}

func newFakeBroadcastSweeper() *fakeBroadcastSweeper {
	return &fakeBroadcastSweeper{called: make(chan struct{}, 16)}
}

func (sweeper *fakeBroadcastSweeper) DeleteExpiredBroadcasts(
	_ context.Context, now time.Time, window time.Duration,
) (int64, error) {
	sweeper.mutex.Lock()
	sweeper.nows = append(sweeper.nows, now)
	sweeper.windows = append(sweeper.windows, window)
	deleted, err, panicValue := sweeper.deleted, sweeper.err, sweeper.panicValue
	sweeper.mutex.Unlock()
	select {
	case sweeper.called <- struct{}{}:
	default:
	}
	if panicValue != nil {
		panic(panicValue)
	}
	return deleted, err
}

func (sweeper *fakeBroadcastSweeper) sweeps() (nows []time.Time, windows []time.Duration) {
	sweeper.mutex.Lock()
	defer sweeper.mutex.Unlock()
	return append([]time.Time(nil), sweeper.nows...), append([]time.Duration(nil), sweeper.windows...)
}

func waitForBroadcastSweep(testInstance *testing.T, sweeper *fakeBroadcastSweeper) {
	testInstance.Helper()
	select {
	case <-sweeper.called:
	case <-time.After(testWaitBudget):
		testInstance.Fatal("timed out waiting for DeleteExpiredBroadcasts")
	}
}

func startCleanupWithBroadcasts(
	testInstance *testing.T, replay ReplaySweeper, broadcasts BroadcastSweeper,
	window time.Duration, interval time.Duration, logs *syncBuffer,
) (stop func()) {
	testInstance.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		RunReplayCleanup(ctx, ReplayCleanupConfig{
			Store: replay, BroadcastStore: broadcasts, BroadcastWindow: window,
			Interval: interval, Now: func() time.Time { return testNow }, Logger: textLogger(logs),
		})
	}()
	return func() {
		cancel()
		select {
		case <-done:
		case <-time.After(testWaitBudget):
			testInstance.Error("RunReplayCleanup did not return after cancel")
		}
	}
}

func TestReplayCleanupAlsoSweepsBroadcastsOnTheSameTickAndLogsTheCount(testInstance *testing.T) {
	broadcasts := newFakeBroadcastSweeper()
	broadcasts.deleted = 4
	logs := &syncBuffer{}
	stop := startCleanupWithBroadcasts(testInstance, newFakeSweeper(), broadcasts, time.Hour, time.Hour, logs)

	waitForBroadcastSweep(testInstance, broadcasts)
	stop()

	nows, windows := broadcasts.sweeps()
	if len(nows) != 1 || !nows[0].Equal(testNow) || windows[0] != time.Hour {
		testInstance.Errorf("broadcast sweeps = %v with windows %v, want one at %v with a 1h window", nows, windows, testNow)
	}
	logged := logs.String()
	if !strings.Contains(logged, "broadcast cleanup deleted old rows") || !strings.Contains(logged, "deleted=4") {
		testInstance.Errorf("a broadcast sweep that deleted rows must log the count at info:\n%s", logged)
	}
}

func TestReplayCleanupFailingOrPanickingBroadcastSweeperIsLoggedAndDoesNotStopTheOtherSweeps(testInstance *testing.T) {
	for name, configure := range map[string]func(*fakeBroadcastSweeper){
		"error": func(broadcasts *fakeBroadcastSweeper) {
			broadcasts.err = errors.New("delete old broadcasts: database unavailable")
		},
		"panic": func(broadcasts *fakeBroadcastSweeper) { broadcasts.panicValue = "boom" },
	} {
		testInstance.Run(name, func(subTest *testing.T) {
			broadcasts := newFakeBroadcastSweeper()
			configure(broadcasts)
			replay := newFakeSweeper()
			logs := &syncBuffer{}
			stop := startCleanupWithBroadcasts(subTest, replay, broadcasts, time.Hour, 5*time.Millisecond, logs)

			waitForBroadcastSweep(subTest, broadcasts)
			waitForBroadcastSweep(subTest, broadcasts)
			waitForSweep(subTest, replay)
			stop()

			logged := logs.String()
			if !strings.Contains(logged, "level=ERROR") ||
				(!strings.Contains(logged, "broadcast cleanup failed") && !strings.Contains(logged, "broadcast cleanup panicked")) {
				subTest.Errorf("a failing broadcast sweep must be logged at error:\n%s", logged)
			}
			if strings.Contains(logged, "oidc replay cleanup failed") {
				subTest.Errorf("the replay sweep did not fail:\n%s", logged)
			}
		})
	}
}

func TestReplayCleanupNeverSweepsBroadcastsWithoutAPositiveWindow(testInstance *testing.T) {
	for _, window := range []time.Duration{0, -time.Hour} {
		testInstance.Run(window.String(), func(subTest *testing.T) {
			broadcasts := newFakeBroadcastSweeper()
			replay := newFakeSweeper()
			logs := &syncBuffer{}
			stop := startCleanupWithBroadcasts(subTest, replay, broadcasts, window, 5*time.Millisecond, logs)

			waitForSweep(subTest, replay)
			waitForSweep(subTest, replay)
			stop()

			if nows, _ := broadcasts.sweeps(); len(nows) != 0 {
				subTest.Errorf("broadcast sweeps = %v, want none for window %v", nows, window)
			}
			logged := logs.String()
			if !strings.Contains(logged, "broadcast cleanup not started: invalid window") {
				subTest.Errorf("an invalid window must be logged at error once:\n%s", logged)
			}
			if strings.Contains(logged, "broadcast cleanup deleted") || strings.Contains(logged, "broadcast cleanup failed") {
				subTest.Errorf("a disabled sweep must write no sweep log line:\n%s", logged)
			}
		})
	}
}
