package heartbeat

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
)

// fakeApps is a scripted AppLookup that records every call's app id.
type fakeApps struct {
	known bool
	err   error
	// onCall runs inside Exists, so a test can cancel the request context mid-lookup.
	onCall func()
	calls  []string
}

func (fake *fakeApps) Exists(_ context.Context, appID string) (bool, error) {
	fake.calls = append(fake.calls, appID)
	if fake.onCall != nil {
		fake.onCall()
	}
	return fake.known, fake.err
}

func validAdminCheck(appID string) NewCheck {
	return NewCheck{
		AppID: appID, Name: "nightly", PeriodSeconds: 600, GraceSeconds: 300, DestinationNames: []string{"ops_ntfy"},
	}
}

func TestCreateRefusesUnknownAppAndStoresNothing(testInstance *testing.T) {
	store := &fakeStore{}
	service, _ := newTestService(testInstance, store, &fakeMessages{})
	apps := &fakeApps{known: false}
	service.apps = apps

	_, err := service.Create(context.Background(), validAdminCheck("typo_app"))
	if !errors.Is(err, ErrUnknownApp) {
		testInstance.Fatalf("Create error = %v, want ErrUnknownApp", err)
	}
	if len(store.createCalls) != 0 {
		testInstance.Fatalf("store creates = %d, want 0", len(store.createCalls))
	}
	if len(apps.calls) != 1 || apps.calls[0] != "typo_app" {
		testInstance.Fatalf("lookup calls = %v, want [typo_app]", apps.calls)
	}
}

func TestCreateKnownAppStores(testInstance *testing.T) {
	store := &fakeStore{}
	service, _ := newTestService(testInstance, store, &fakeMessages{})
	service.apps = &fakeApps{known: true}

	if _, err := service.Create(context.Background(), validAdminCheck("billing")); err != nil {
		testInstance.Fatalf("Create: %v", err)
	}
	if len(store.createCalls) != 1 {
		testInstance.Fatalf("store creates = %d, want 1", len(store.createCalls))
	}
}

func TestCreateLookupFailureDeniesAndLogsAtError(testInstance *testing.T) {
	store := &fakeStore{}
	service, logs := newTestService(testInstance, store, &fakeMessages{})
	service.apps = &fakeApps{err: errors.New("registry down")}

	_, err := service.Create(context.Background(), validAdminCheck("billing"))
	if !errors.Is(err, ErrAppLookupUnavailable) {
		testInstance.Fatalf("Create error = %v, want ErrAppLookupUnavailable", err)
	}
	if len(store.createCalls) != 0 {
		testInstance.Fatalf("store creates = %d, want 0", len(store.createCalls))
	}
	logged := logs.String()
	for _, want := range []string{"level=ERROR", "app_id=billing", "step=app_lookup", "registry down"} {
		if !strings.Contains(logged, want) {
			testInstance.Errorf("log %q lacks %q", logged, want)
		}
	}
}

func TestCreateNilLookupDenies(testInstance *testing.T) {
	store := &fakeStore{}
	service, logs := newTestService(testInstance, store, &fakeMessages{})
	service.apps = nil

	_, err := service.Create(context.Background(), validAdminCheck("billing"))
	if !errors.Is(err, ErrAppLookupUnavailable) {
		testInstance.Fatalf("Create error = %v, want ErrAppLookupUnavailable", err)
	}
	if len(store.createCalls) != 0 {
		testInstance.Fatalf("store creates = %d, want 0", len(store.createCalls))
	}
	if !strings.Contains(logs.String(), "level=ERROR") {
		testInstance.Errorf("nil lookup was not logged at Error: %q", logs.String())
	}
}

func TestCreateInvalidCheckNeverCallsTheLookup(testInstance *testing.T) {
	store := &fakeStore{}
	service, _ := newTestService(testInstance, store, &fakeMessages{})
	apps := &fakeApps{known: false}
	service.apps = apps

	invalid := validAdminCheck("typo_app")
	invalid.PeriodSeconds = 5
	_, err := service.Create(context.Background(), invalid)
	assertValidationMessage(testInstance, err, "invalid period_seconds")
	if len(apps.calls) != 0 {
		testInstance.Fatalf("lookup calls = %v, want none", apps.calls)
	}
}

func TestCreateCancelledLookupReturnsContextCanceledUnwrappedWithoutErrorLog(testInstance *testing.T) {
	store := &fakeStore{}
	service, logs := newTestService(testInstance, store, &fakeMessages{})
	ctx, cancel := context.WithCancel(context.Background())
	service.apps = &fakeApps{err: context.Canceled, onCall: cancel}

	_, err := service.Create(ctx, validAdminCheck("billing"))
	if err != context.Canceled { //nolint:errorlint // the contract is the unwrapped sentinel itself
		testInstance.Fatalf("Create error = %v, want context.Canceled unwrapped", err)
	}
	if errors.Is(err, ErrAppLookupUnavailable) {
		testInstance.Fatal("a cancelled lookup was reported as unavailable")
	}
	if strings.Contains(logs.String(), "level=ERROR") {
		testInstance.Errorf("cancelled lookup logged an Error: %q", logs.String())
	}
	if len(store.createCalls) != 0 {
		testInstance.Fatalf("store creates = %d, want 0", len(store.createCalls))
	}
}

func TestCreateExternalProbeForUnknownAppMakesNoOutboundRequest(testInstance *testing.T) {
	var requests atomic.Int64
	server := countingServer(testInstance, &requests, func(writer http.ResponseWriter, _ *http.Request) {})
	client := redirectedProbeClient(testInstance, server)
	store := &externalFakeStore{}
	service := newExternalService(store, client)
	service.apps = &fakeApps{known: false}

	_, err := service.Create(context.Background(), externalNewCheck(probeBase, []int{200}, true))
	if !errors.Is(err, ErrUnknownApp) {
		testInstance.Fatalf("Create error = %v, want ErrUnknownApp", err)
	}
	if requests.Load() != 0 {
		testInstance.Fatalf("outbound probe requests = %d, want 0", requests.Load())
	}
	if store.writes() != 0 {
		testInstance.Fatalf("store writes = %d, want 0", store.writes())
	}
}

func TestCreateForAppIgnoresTheLookup(testInstance *testing.T) {
	service := newAppCheckService(testInstance, newAppCheckStore())
	// newLoggedAppCheckService leaves Apps nil: CreateForApp must still succeed.
	if service.apps != nil {
		testInstance.Fatal("fixture unexpectedly has a lookup")
	}
	if _, err := service.CreateForApp(context.Background(), checkAppA, validAppCheckInput()); err != nil {
		testInstance.Fatalf("CreateForApp: %v", err)
	}
}
