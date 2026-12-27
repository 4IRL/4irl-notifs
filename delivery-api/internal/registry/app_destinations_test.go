package registry

import (
	"context"
	"errors"
	"testing"
)

func TestAppDestinationsByID(testInstance *testing.T) {
	fixture := newServiceFixture(testInstance)
	appA, appB := "app_a", "app_b"
	sealed := []byte("sealed")
	seed := func(id int64, name, typ, ownerKind string, owner *string, enabled bool, secrets []byte) {
		fixture.store.destinations[name] = StoredDestination{
			ID: id, Name: name, Type: typ, OwnerKind: ownerKind, OwnerAppID: owner,
			Enabled: enabled, SealedSecrets: secrets,
		}
	}
	seed(1, "active_one", "discord", OwnerApp, &appA, true, sealed)
	seed(2, "pending_one", "webhook", OwnerApp, &appA, true, nil)
	seed(3, "disabled_one", "webpush", OwnerApp, &appA, false, sealed)
	seed(4, "disabled_pending", "discord", OwnerApp, &appA, false, nil)
	seed(5, "other_app", "discord", OwnerApp, &appB, true, sealed)
	seed(6, "operator_one", "discord", OwnerOperator, nil, true, sealed)

	got, err := fixture.service.AppDestinationsByID(context.Background(), appA, []int64{1, 2, 3, 4, 5, 6, 99})
	if err != nil {
		testInstance.Fatalf("AppDestinationsByID: %v", err)
	}
	want := map[int64]AppDestination{
		1: {Name: "active_one", Type: "discord", State: StateActive},
		2: {Name: "pending_one", Type: "webhook", State: StatePending},
		3: {Name: "disabled_one", Type: "webpush", State: StateDisabled},
		4: {Name: "disabled_pending", Type: "discord", State: StateDisabled},
	}
	if len(got) != len(want) {
		testInstance.Fatalf("got %v, want %v", got, want)
	}
	for id, expected := range want {
		if got[id] != expected {
			testInstance.Errorf("id %d = %+v, want %+v", id, got[id], expected)
		}
	}
}

func TestAppDestinationsByIDEmptyIDsSkipsTheStore(testInstance *testing.T) {
	fixture := newServiceFixture(testInstance)
	for _, ids := range [][]int64{nil, {}} {
		got, err := fixture.service.AppDestinationsByID(context.Background(), "app_a", ids)
		if err != nil || got == nil || len(got) != 0 {
			testInstance.Fatalf("ids %v: got %v, %v; want empty non-nil map", ids, got, err)
		}
	}
	if len(fixture.store.calls) != 0 {
		testInstance.Fatalf("store was called: %v", fixture.store.calls)
	}
}

func TestAppDestinationsByIDReturnsStoreError(testInstance *testing.T) {
	fixture := newServiceFixture(testInstance)
	boom := errors.New("boom")
	fixture.store.failures = map[string]error{"GetDestinationsByID": boom}
	if _, err := fixture.service.AppDestinationsByID(context.Background(), "app_a", []int64{1}); !errors.Is(err, boom) {
		testInstance.Fatalf("err = %v, want boom", err)
	}
}
