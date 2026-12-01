package registry

import (
	"context"
	"errors"
	"testing"
)

// wakeCounter records the WithParkedReleased callback.
type wakeCounter struct{ calls int }

func (counter *wakeCounter) wake() { counter.calls++ }

func newWakeFixture(testInstance *testing.T) (serviceFixture, *wakeCounter) {
	testInstance.Helper()
	fixture := newServiceFixture(testInstance)
	counter := &wakeCounter{}
	WithParkedReleased(counter.wake)(fixture.service)
	fixture.createWebhook(testInstance, "hook")
	return fixture, counter
}

func TestParkedReleasedCallbackFiresOnlyWhenTheStoreReleasedRows(testInstance *testing.T) {
	enabled := true
	patch := DestinationPatch{Enabled: &enabled}
	tests := []struct {
		name      string
		released  int64
		wantCalls int
	}{
		{name: "released rows wake the worker", released: 2, wantCalls: 1},
		{name: "nothing released does not wake", released: 0, wantCalls: 0},
	}
	for _, test := range tests {
		testInstance.Run(test.name, func(subTest *testing.T) {
			fixture, counter := newWakeFixture(subTest)
			fixture.store.releasedOnUpdate = test.released

			if _, err := fixture.service.UpdateDestination(context.Background(), "hook", patch); err != nil {
				subTest.Fatalf("update: %v", err)
			}
			if counter.calls != test.wantCalls {
				subTest.Errorf("wake calls = %d, want %d", counter.calls, test.wantCalls)
			}
		})
	}
}

func TestParkedReleasedCallbackIsNotCalledWhenTheUpdateFails(testInstance *testing.T) {
	fixture, counter := newWakeFixture(testInstance)
	fixture.store.releasedOnUpdate = 3

	_, err := fixture.service.UpdateDestination(context.Background(), "missing", DestinationPatch{})

	if !errors.Is(err, ErrDestinationNotFound) {
		testInstance.Fatalf("err = %v, want not found", err)
	}
	if counter.calls != 0 {
		testInstance.Errorf("wake calls = %d after a failed update, want 0", counter.calls)
	}
}

func TestParkedReleasedCallbackIsNotCalledWhenTheStoreCommitFails(testInstance *testing.T) {
	fixture, counter := newWakeFixture(testInstance)
	fixture.store.releasedOnUpdate = 3
	commitErr := errors.New("commit failed")
	fixture.store.failures = map[string]error{"UpdateDestination": commitErr}
	enabled := true

	_, err := fixture.service.UpdateDestination(context.Background(), "hook", DestinationPatch{Enabled: &enabled})

	if !errors.Is(err, commitErr) {
		testInstance.Fatalf("err = %v, want the commit error", err)
	}
	if counter.calls != 0 {
		testInstance.Errorf("wake calls = %d after a failed commit, want 0", counter.calls)
	}
}

func TestParkedReleasedCallbackFiresOnTheAppUpdatePath(testInstance *testing.T) {
	fixture, _ := newAppFixture(testInstance)
	counter := &wakeCounter{}
	WithParkedReleased(counter.wake)(fixture.service)
	fixture.createAppWebhook(testInstance, appA, "app_a_hook")
	fixture.store.releasedOnUpdate = 2
	disabled := false

	if _, err := fixture.service.UpdateAppDestination(context.Background(), appA, "app_a_hook",
		DestinationPatch{Enabled: &disabled}); err != nil {
		testInstance.Fatalf("app update: %v", err)
	}
	if counter.calls != 1 {
		testInstance.Errorf("wake calls = %d, want 1 on the app update path", counter.calls)
	}
}

func TestParkedReleasedCallbackReportsTheStoresCountOnRotateAndDisablePaths(testInstance *testing.T) {
	fixture, counter := newWakeFixture(testInstance)
	fixture.store.releasedOnUpdate = 1
	ctx := context.Background()
	hook := fixture.store.destinations["hook"]

	if _, _, err := fixture.service.RotateWebhookSecret(ctx, "hook", 1); err != nil {
		testInstance.Fatalf("rotate: %v", err)
	}
	if err := fixture.service.DisableDestination(ctx, "hook", hook.ID, "gone"); err != nil {
		testInstance.Fatalf("disable: %v", err)
	}
	if counter.calls != 2 {
		testInstance.Errorf("wake calls = %d, want 2 (rotate and system disable both report the store's count)", counter.calls)
	}
}

func TestNilParkedReleasedCallbackIsANoOp(testInstance *testing.T) {
	fixture := newServiceFixture(testInstance)
	fixture.createWebhook(testInstance, "hook")
	fixture.store.releasedOnUpdate = 5
	WithParkedReleased(nil)(fixture.service)

	enabled := true
	if _, err := fixture.service.UpdateDestination(context.Background(), "hook", DestinationPatch{Enabled: &enabled}); err != nil {
		testInstance.Fatalf("update with a nil callback: %v", err)
	}
}
