package registry

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
)

// AddSharedApp is the in-memory mirror of PGStore.AddSharedApp's check order.
func (store *fakeStore) AddSharedApp(
	_ context.Context, name, appID string, appKnown func(context.Context) error,
) (StoredDestination, error) {
	store.record("AddSharedApp")
	destination, found := store.destinations[name]
	if !found {
		return StoredDestination{}, ErrDestinationNotFound
	}
	if destination.OwnerKind != OwnerApp {
		return StoredDestination{}, ErrOperatorDestinationNotShareable
	}
	if destination.OwnerAppID != nil && *destination.OwnerAppID == appID {
		return StoredDestination{}, ErrSharedAppIsOwner
	}
	if !slices.Contains(destination.SharedApps, appID) {
		if len(destination.SharedApps) >= MaxSharedApps {
			return StoredDestination{}, &ValidationError{Message: "too many shared apps"}
		}
		if appKnown == nil {
			return StoredDestination{}, ErrAppLookupUnavailable
		}
		if knownErr := appKnown(context.Background()); knownErr != nil {
			return StoredDestination{}, knownErr
		}
		destination.SharedApps = append(append([]string{}, destination.SharedApps...), appID)
		slices.Sort(destination.SharedApps)
		store.destinations[name] = destination
	}
	return destination, nil
}

// RemoveSharedApp is the in-memory mirror of PGStore.RemoveSharedApp; route links are read from the fake's
// routes, check links from store.checkLinks (keyed "<destination>|<app>").
func (store *fakeStore) RemoveSharedApp(_ context.Context, name, appID string) (StoredDestination, error) {
	store.record("RemoveSharedApp")
	destination, found := store.destinations[name]
	if !found {
		return StoredDestination{}, ErrDestinationNotFound
	}
	if !slices.Contains(destination.SharedApps, appID) {
		return destination, nil
	}
	routes := 0
	for _, route := range store.routes {
		if route.AppPattern == appID && slices.Contains(route.DestinationIDs, destination.ID) {
			routes++
		}
	}
	checks := store.checkLinks[name+"|"+appID]
	if routes > 0 || checks > 0 {
		return StoredDestination{}, &SharedAppInUseError{AppID: appID, Checks: checks, Routes: routes}
	}
	destination.SharedApps = slices.DeleteFunc(append([]string{}, destination.SharedApps...),
		func(shared string) bool { return shared == appID })
	store.destinations[name] = destination
	return destination, nil
}

type stubAppLookup struct {
	known map[string]bool
	err   error
}

func (lookup stubAppLookup) Exists(_ context.Context, appID string) (bool, error) {
	return lookup.known[appID], lookup.err
}

func sharedFixture(t *testing.T, lookup AppLookup) (serviceFixture, string) {
	t.Helper()
	store := newFakeStore()
	logs := &bytes.Buffer{}
	service := NewService(store, newTestSealer(t), nil, WithAppLookup(lookup))
	fixture := serviceFixture{service: service, store: store, logs: logs}
	owner := "owner_app"
	store.destinations["owner_app_hook"] = StoredDestination{
		ID: 1, Name: "owner_app_hook", Type: TypeDiscord, OwnerKind: OwnerApp, OwnerAppID: &owner, SharedApps: []string{},
	}
	store.destinations["ops_hook"] = StoredDestination{
		ID: 2, Name: "ops_hook", Type: TypeDiscord, OwnerKind: OwnerOperator, SharedApps: []string{},
	}
	return fixture, "owner_app_hook"
}

func TestAddSharedAppRefusals(testInstance *testing.T) {
	known := stubAppLookup{known: map[string]bool{"other_app": true, "owner_app": true}}
	ctx := context.Background()
	cases := []struct {
		label   string
		name    string
		appID   string
		lookup  AppLookup
		wantErr error
		wantMsg string
	}{
		{label: "missing destination", name: "nope", appID: "other_app", lookup: known, wantErr: ErrDestinationNotFound},
		{label: "operator owned", name: "ops_hook", appID: "other_app", lookup: known, wantErr: ErrOperatorDestinationNotShareable},
		{label: "owner itself", name: "owner_app_hook", appID: "owner_app", lookup: known, wantErr: ErrSharedAppIsOwner},
		{label: "unknown app", name: "owner_app_hook", appID: "ghost", lookup: known, wantErr: ErrUnknownApp},
		{label: "lookup error", name: "owner_app_hook", appID: "other_app",
			lookup: stubAppLookup{err: errors.New("down")}, wantErr: ErrAppLookupUnavailable},
		{label: "no lookup configured", name: "owner_app_hook", appID: "other_app", lookup: nil,
			wantErr: ErrAppLookupUnavailable},
		{label: "malformed id", name: "owner_app_hook", appID: "Bad Id", lookup: known, wantMsg: "invalid app_id"},
	}
	for _, testCase := range cases {
		fixture, _ := sharedFixture(testInstance, testCase.lookup)
		_, err := fixture.service.AddSharedApp(ctx, testCase.name, testCase.appID)
		if testCase.wantMsg != "" {
			requireValidationError(testInstance, testCase.label, err, testCase.wantMsg)
			continue
		}
		if !errors.Is(err, testCase.wantErr) {
			testInstance.Errorf("%s: err = %v, want %v", testCase.label, err, testCase.wantErr)
		}
		if got := fixture.store.destinations["owner_app_hook"].SharedApps; len(got) != 0 {
			testInstance.Errorf("%s: a refused add changed the shares: %v", testCase.label, got)
		}
	}
}

func TestAddSharedAppViewIsSortedAndNeverNull(testInstance *testing.T) {
	lookup := stubAppLookup{known: map[string]bool{"zeta_app": true, "alpha_app": true}}
	fixture, name := sharedFixture(testInstance, lookup)
	ctx := context.Background()
	for _, appID := range []string{"zeta_app", "alpha_app"} {
		if _, err := fixture.service.AddSharedApp(ctx, name, appID); err != nil {
			testInstance.Fatalf("AddSharedApp %s: %v", appID, err)
		}
	}
	view, err := fixture.service.AddSharedApp(ctx, name, "zeta_app")
	if err != nil || !slices.Equal(view.SharedApps, []string{"alpha_app", "zeta_app"}) {
		testInstance.Fatalf("view.SharedApps = %v, err = %v", view.SharedApps, err)
	}
	empty, err := fixture.service.GetDestination(ctx, "ops_hook")
	if err != nil || empty.SharedApps == nil || len(empty.SharedApps) != 0 {
		testInstance.Fatalf("operator view SharedApps = %#v, err = %v, want non-nil empty", empty.SharedApps, err)
	}
}

func TestAddSharedAppCapAllowsRepeatButNotNew(testInstance *testing.T) {
	known := map[string]bool{"app_extra": true}
	fixture, name := sharedFixture(testInstance, stubAppLookup{known: known})
	destination := fixture.store.destinations[name]
	for index := range MaxSharedApps {
		destination.SharedApps = append(destination.SharedApps, fmt.Sprintf("app_%02d", index))
	}
	fixture.store.destinations[name] = destination
	ctx := context.Background()

	// A repeat add at exactly the cap is an idempotent 200, even though the lookup would refuse it.
	if _, err := fixture.service.AddSharedApp(ctx, name, "app_00"); err != nil {
		testInstance.Fatalf("repeat add at the cap: %v", err)
	}
	_, err := fixture.service.AddSharedApp(ctx, name, "app_extra")
	requireValidationError(testInstance, "21st app", err, "too many shared apps")
}

func TestRemoveSharedApp(testInstance *testing.T) {
	lookup := stubAppLookup{known: map[string]bool{"other_app": true}}
	fixture, name := sharedFixture(testInstance, lookup)
	ctx := context.Background()
	if _, err := fixture.service.AddSharedApp(ctx, name, "other_app"); err != nil {
		testInstance.Fatalf("AddSharedApp: %v", err)
	}

	fixture.store.checkLinks = map[string]int{name + "|other_app": 2}
	fixture.store.routes[1] = StoredRoute{ID: 1, AppPattern: "other_app", DestinationIDs: []int64{1}}
	_, err := fixture.service.RemoveSharedApp(ctx, name, "other_app")
	var inUse *SharedAppInUseError
	if !errors.As(err, &inUse) || inUse.Checks != 2 || inUse.Routes != 1 {
		testInstance.Fatalf("err = %v, want in-use with 2 checks and 1 route", err)
	}
	want := "other_app still uses this destination in 2 heartbeat check(s) and 1 route(s)"
	if !strings.Contains(err.Error(), want) {
		testInstance.Fatalf("message = %q, want %q", err.Error(), want)
	}
	if got := fixture.store.destinations[name].SharedApps; !slices.Equal(got, []string{"other_app"}) {
		testInstance.Fatalf("a refused unshare changed the shares: %v", got)
	}

	delete(fixture.store.routes, 1)
	fixture.store.checkLinks = nil
	view, err := fixture.service.RemoveSharedApp(ctx, name, "other_app")
	if err != nil || view.SharedApps == nil || len(view.SharedApps) != 0 {
		testInstance.Fatalf("unshare: view = %#v, err = %v", view.SharedApps, err)
	}
	if _, err := fixture.service.RemoveSharedApp(ctx, name, "other_app"); err != nil {
		testInstance.Fatalf("removing an absent share must succeed: %v", err)
	}
	if _, err := fixture.service.RemoveSharedApp(ctx, "nope", "other_app"); !errors.Is(err, ErrDestinationNotFound) {
		testInstance.Fatalf("missing destination: %v", err)
	}
}
