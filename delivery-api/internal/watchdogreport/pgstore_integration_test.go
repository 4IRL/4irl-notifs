//go:build integration

package watchdogreport

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/pgtest"
)

const watchdogTestBudget = 30 * time.Second

func newStore(testInstance *testing.T) (context.Context, *PGStore) {
	testInstance.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), watchdogTestBudget)
	testInstance.Cleanup(cancel)
	return ctx, NewPGStore(pgtest.IsolatedPool(ctx, testInstance))
}

func TestLatestEmpty(testInstance *testing.T) {
	ctx, store := newStore(testInstance)
	_, found, err := store.Latest(ctx)
	if err != nil || found {
		testInstance.Fatalf("Latest = found %v, err %v; want false, nil", found, err)
	}
}

func TestSaveLatestRoundTrip(testInstance *testing.T) {
	ctx, store := newStore(testInstance)
	runAt := time.Date(2026, 11, 29, 18, 35, 0, 0, time.UTC)
	targets := []TargetResult{
		{ID: "delivery-api", OK: true, Detail: text("fine"), HTTPStatus: number(200), DurationMS: number(142)},
		{ID: "ntfy", OK: false},
	}
	before := time.Now().Add(-time.Minute)
	stored, err := store.Save(ctx, Submission{RunAt: runAt, Targets: targets})
	if err != nil || !stored {
		testInstance.Fatalf("Save = %v, %v; want true, nil", stored, err)
	}
	got, found, err := store.Latest(ctx)
	if err != nil || !found {
		testInstance.Fatalf("Latest = found %v, err %v", found, err)
	}
	if !got.RunAt.Equal(runAt) {
		testInstance.Errorf("RunAt = %v, want %v", got.RunAt, runAt)
	}
	if got.ReportedAt.Before(before) || got.ReportedAt.After(time.Now().Add(time.Minute)) {
		testInstance.Errorf("ReportedAt = %v, want the server clock", got.ReportedAt)
	}
	if len(got.Targets) != 2 {
		testInstance.Fatalf("targets = %d, want 2", len(got.Targets))
	}
	first, second := got.Targets[0], got.Targets[1]
	if first.ID != "delivery-api" || !first.OK || first.Detail == nil || *first.Detail != "fine" ||
		first.HTTPStatus == nil || *first.HTTPStatus != 200 || first.DurationMS == nil || *first.DurationMS != 142 {
		testInstance.Errorf("first target = %+v", first)
	}
	if second.ID != "ntfy" || second.OK || second.Detail != nil || second.HTTPStatus != nil || second.DurationMS != nil {
		testInstance.Errorf("second target = %+v, want nulls preserved", second)
	}
}

func TestSaveOlderRunKeepsNewer(testInstance *testing.T) {
	ctx, store := newStore(testInstance)
	newer := time.Date(2026, 11, 29, 18, 35, 0, 0, time.UTC)
	if stored, err := store.Save(ctx, Submission{RunAt: newer, Targets: []TargetResult{{ID: "new", OK: true}}}); err != nil || !stored {
		testInstance.Fatalf("save newer = %v, %v", stored, err)
	}
	stored, err := store.Save(ctx, Submission{RunAt: newer.Add(-time.Minute), Targets: []TargetResult{{ID: "old", OK: true}}})
	if err != nil || stored {
		testInstance.Fatalf("save older = %v, %v; want false, nil", stored, err)
	}
	got, found, latestErr := store.Latest(ctx)
	if latestErr != nil || !found || len(got.Targets) != 1 {
		testInstance.Fatalf("latest = %+v, found %v, err %v", got, found, latestErr)
	}
	if !got.RunAt.Equal(newer) || got.Targets[0].ID != "new" {
		testInstance.Fatalf("latest = %+v, want the newer run kept", got)
	}
}

func TestSaveEqualRunOverwrites(testInstance *testing.T) {
	ctx, store := newStore(testInstance)
	runAt := time.Date(2026, 11, 29, 18, 35, 0, 0, time.UTC)
	if _, err := store.Save(ctx, Submission{RunAt: runAt, Targets: []TargetResult{{ID: "first", OK: true}}}); err != nil {
		testInstance.Fatalf("save first: %v", err)
	}
	stored, err := store.Save(ctx, Submission{RunAt: runAt, Targets: []TargetResult{{ID: "second", OK: false}}})
	if err != nil || !stored {
		testInstance.Fatalf("save equal = %v, %v; want true, nil", stored, err)
	}
	got, found, latestErr := store.Latest(ctx)
	if latestErr != nil || !found || len(got.Targets) != 1 {
		testInstance.Fatalf("latest = %+v, found %v, err %v", got, found, latestErr)
	}
	if got.Targets[0].ID != "second" {
		testInstance.Fatalf("latest = %+v, want the equal run to overwrite", got)
	}
}

func TestStoreErrorsWithCancelledContext(testInstance *testing.T) {
	_, store := newStore(testInstance)
	cancelled, cancel := context.WithCancel(context.Background())
	cancel()

	stored, saveErr := store.Save(cancelled, Submission{RunAt: time.Date(2026, 11, 29, 18, 35, 0, 0, time.UTC)})
	if saveErr == nil || stored {
		testInstance.Fatalf("Save = %v, %v; want false and an error", stored, saveErr)
	}
	if !strings.Contains(saveErr.Error(), "save watchdog report") || !errors.Is(saveErr, context.Canceled) {
		testInstance.Errorf("Save error = %v, want it to wrap the store message and context.Canceled", saveErr)
	}

	_, found, latestErr := store.Latest(cancelled)
	if latestErr == nil || found {
		testInstance.Fatalf("Latest = found %v, err %v; want false and an error (not the empty result)", found, latestErr)
	}
	if !strings.Contains(latestErr.Error(), "read watchdog report") || !errors.Is(latestErr, context.Canceled) {
		testInstance.Errorf("Latest error = %v, want it to wrap the store message and context.Canceled", latestErr)
	}
}

func TestLatestEmptyTargetsStaysNonNil(testInstance *testing.T) {
	ctx, store := newStore(testInstance)
	runAt := time.Date(2026, 11, 29, 18, 35, 0, 0, time.UTC)
	if _, err := store.Save(ctx, Submission{RunAt: runAt}); err != nil {
		testInstance.Fatalf("save: %v", err)
	}
	got, found, err := store.Latest(ctx)
	if err != nil || !found {
		testInstance.Fatalf("Latest = found %v, err %v", found, err)
	}
	if got.Targets == nil || len(got.Targets) != 0 {
		testInstance.Fatalf("targets = %#v, want non-nil empty", got.Targets)
	}
}
