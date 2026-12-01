package registry

import (
	"context"
	"errors"
	"strings"
	"testing"
)

func (fixture serviceFixture) createPending(testInstance *testing.T, name string, enabled bool) {
	testInstance.Helper()
	input := DestinationInput{Name: name, Type: TypeWebhook}
	if !enabled {
		disabled := false
		input.Enabled = &disabled
	}
	if _, err := fixture.service.CreateDestination(context.Background(), input); err != nil {
		testInstance.Fatalf("create pending %q: %v", name, err)
	}
}

func TestResolveFanOutKeepsAnEnabledPendingDestinationAndSkipsADisabledOne(testInstance *testing.T) {
	fixture := newServiceFixture(testInstance)
	fixture.createWebhook(testInstance, "active")
	fixture.createPending(testInstance, "waiting", true)
	fixture.createPending(testInstance, "waitingoff", false)
	fixture.createRoute(testInstance, "urls4irl", "*", "active", "waiting", "waitingoff")

	resolved, err := fixture.service.Resolve(context.Background(), "urls4irl", "", "backup_done")
	if err != nil {
		testInstance.Fatalf("resolve: %v", err)
	}
	names := []string{}
	for _, destination := range resolved {
		names = append(names, destination.Name)
	}
	if strings.Join(names, ",") != "active,waiting" {
		testInstance.Fatalf("resolved names = %v, want [active waiting]", names)
	}
	waiting := resolved[1]
	if !waiting.Pending || len(waiting.Secrets) != 0 {
		testInstance.Errorf("waiting = %+v, want Pending with empty secrets", waiting)
	}
	if resolved[0].Pending {
		testInstance.Error("active destination must not be pending")
	}
}

func TestResolveNamedPendingReturnsPendingWithoutSecrets(testInstance *testing.T) {
	fixture := newServiceFixture(testInstance)
	fixture.createPending(testInstance, "waiting", true)

	resolved, err := fixture.service.Resolve(context.Background(), "urls4irl", "waiting", "c")
	if err != nil {
		testInstance.Fatalf("resolve: %v", err)
	}
	if len(resolved) != 1 || !resolved[0].Pending || len(resolved[0].Secrets) != 0 || resolved[0].Name != "waiting" {
		testInstance.Fatalf("resolved = %+v, want one pending destination with empty secrets", resolved)
	}
}

func TestResolveNamedDisabledAndPendingIsDisabledNotPending(testInstance *testing.T) {
	fixture := newServiceFixture(testInstance)
	fixture.createPending(testInstance, "waitingoff", false)

	_, err := fixture.service.Resolve(context.Background(), "urls4irl", "waitingoff", "c")
	if !errors.Is(err, ErrDestinationDisabled) {
		testInstance.Fatalf("want ErrDestinationDisabled, got %v", err)
	}
	if errors.Is(err, ErrDestinationPending) {
		testInstance.Fatal("disabled must win over pending")
	}
}
