package main

import (
	"context"
	"errors"
	"testing"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/heartbeat"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/personsvc"
)

// knownEverything is a heartbeat.AppLookup that knows every app.
type knownEverything struct{}

func (knownEverything) Exists(context.Context, string) (bool, error) { return true, nil }

type scriptedBindings struct {
	bound bool
	err   error
	calls int
}

func (fake *scriptedBindings) HasBinding(context.Context, string) (bool, error) {
	fake.calls++
	return fake.bound, fake.err
}

type scriptedRegistry struct {
	found bool
	err   error
	calls int
}

func (fake *scriptedRegistry) AppExists(context.Context, string) (bool, error) {
	fake.calls++
	return fake.found, fake.err
}

func TestKnownAppsTruthTable(testInstance *testing.T) {
	boom := errors.New("boom")
	testCases := []struct {
		name      string
		bound     bool
		bindErr   error
		found     bool
		regErr    error
		wantKnown bool
		wantErr   bool
	}{
		{name: "bound, registry false", bound: true, wantKnown: true},
		{name: "bound, registry error", bound: true, regErr: boom, wantKnown: true},
		{name: "unbound, registry true", found: true, wantKnown: true},
		{name: "unbound, registry error", regErr: boom, wantErr: true},
		{name: "binding error, registry false", bindErr: boom, wantErr: true},
		{name: "binding error, registry true", bindErr: boom, found: true, wantKnown: true},
		{name: "both error", bindErr: boom, regErr: boom, wantErr: true},
		{name: "both false", wantKnown: false},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			lookup := knownApps{
				bindings: &scriptedBindings{bound: testCase.bound, err: testCase.bindErr},
				registry: &scriptedRegistry{found: testCase.found, err: testCase.regErr},
			}
			known, err := lookup.Exists(context.Background(), "billing")
			if known != testCase.wantKnown || (err != nil) != testCase.wantErr {
				subTest.Fatalf("Exists = %v, %v; want known=%v err=%v", known, err, testCase.wantKnown, testCase.wantErr)
			}
		})
	}
}

func TestKnownAppsBoundSkipsTheRegistryCall(testInstance *testing.T) {
	registry := &scriptedRegistry{}
	lookup := knownApps{bindings: &scriptedBindings{bound: true}, registry: registry}
	if known, err := lookup.Exists(context.Background(), "billing"); !known || err != nil {
		testInstance.Fatalf("Exists = %v, %v", known, err)
	}
	if registry.calls != 0 {
		testInstance.Fatalf("registry calls = %d, want 0 for a bound app", registry.calls)
	}
}

func TestKnownAppsWithoutRegistryReader(testInstance *testing.T) {
	// A nil interface (person-service unconfigured): bound is known, unbound is an error (503), no panic.
	_, registry := personServiceInterfaces(nil)
	if registry != nil {
		testInstance.Fatal("unconfigured person-service produced a non-nil registry reader (typed nil)")
	}
	bound := knownApps{bindings: &scriptedBindings{bound: true}, registry: registry}
	if known, err := bound.Exists(context.Background(), "billing"); !known || err != nil {
		testInstance.Fatalf("bound Exists = %v, %v; want true, nil", known, err)
	}
	unbound := knownApps{bindings: &scriptedBindings{}, registry: registry}
	if known, err := unbound.Exists(context.Background(), "billing"); known || err == nil {
		testInstance.Fatalf("unbound Exists = %v, %v; want false, error", known, err)
	}
}

func TestPersonServiceInterfacesConfiguredClient(testInstance *testing.T) {
	registrar, registry := personServiceInterfaces(personsvc.NewClient(personsvc.Config{BaseURL: "http://person.invalid"}))
	if registrar == nil || registry == nil {
		testInstance.Fatal("configured client produced a nil interface")
	}
}

func TestBuildHeartbeatWiresTheAppLookup(testInstance *testing.T) {
	// A nil lookup must not ship unnoticed: the wired service denies a create (503-class), and a
	// supplied lookup is the one consulted.
	_, denied := buildHeartbeat(nil, nil, nil, stubHeartbeatMessages{}, nil, nil, newTestLogger())
	_, createErr := denied.Create(context.Background(), heartbeat.NewCheck{
		AppID: "billing", Name: "nightly", PeriodSeconds: 600, GraceSeconds: 300, DestinationNames: []string{"d"},
	})
	if !errors.Is(createErr, heartbeat.ErrAppLookupUnavailable) {
		testInstance.Fatalf("nil lookup Create error = %v, want ErrAppLookupUnavailable", createErr)
	}

	lookup := knownApps{bindings: &scriptedBindings{}, registry: nil}
	_, wired := buildHeartbeat(nil, nil, nil, stubHeartbeatMessages{}, nil, lookup, newTestLogger())
	_, unboundErr := wired.Create(context.Background(), heartbeat.NewCheck{
		AppID: "billing", Name: "nightly", PeriodSeconds: 600, GraceSeconds: 300, DestinationNames: []string{"d"},
	})
	if !errors.Is(unboundErr, heartbeat.ErrAppLookupUnavailable) {
		testInstance.Fatalf("unbound + no registry Create error = %v, want ErrAppLookupUnavailable", unboundErr)
	}
}
