package personal

import (
	"context"
	"io"
	"log/slog"
	"testing"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
)

const sinkDiscordURL = "https://test-sink:8443/api/webhooks/1/t"

// newPolicyFixture builds a fixture whose service has the given Discord host policy (nil = no option).
func newPolicyFixture(testInstance *testing.T, withPolicy bool) *fixture {
	testInstance.Helper()
	sealer := testSealer(testInstance)
	store := newFakeStore(sealer)
	checker := &stubChecker{}
	options := []Option{WithURLChecker(checker)}
	if withPolicy {
		options = append(options, WithDiscordHostPolicy(registry.NewDiscordHostsWithExtra("test-sink:8443")))
	}
	service := NewService(store, sealer, slog.New(slog.NewTextHandler(io.Discard, nil)), options...)
	return &fixture{service: service, store: store, checker: checker}
}

func TestDiscordHostPolicyOnCreate(testInstance *testing.T) {
	for _, withPolicy := range []bool{true, false} {
		fix := newPolicyFixture(testInstance, withPolicy)
		_, createErr := fix.service.Create(context.Background(), appA, CreateInput{
			Person: PersonRef{Email: aliceEmail}, Label: "Sink", Type: TypeDiscord,
			Secrets: map[string]string{"webhook_url": sinkDiscordURL},
		})
		if withPolicy && createErr != nil {
			testInstance.Fatalf("with policy: Create err = %v, want accepted", createErr)
		}
		if !withPolicy && validationMessage(createErr) != "invalid secrets.webhook_url" {
			testInstance.Fatalf("without policy: Create err = %v, want invalid secrets.webhook_url", createErr)
		}
	}
}

func TestDiscordHostPolicyOnPatchPaths(testInstance *testing.T) {
	for _, withPolicy := range []bool{true, false} {
		fix := newPolicyFixture(testInstance, withPolicy)
		view := fix.create(testInstance, aliceEmail)
		current := *fix.store.rows[view.ID]
		patch := Patch{Secrets: map[string]string{"webhook_url": sinkDiscordURL}}

		// The patch merge (applyPatch).
		_, applyErr := fix.service.applyPatch(current, patch)
		// The URL re-check (checkPatchedURL).
		recheckErr := fix.service.checkPatchedURL(context.Background(), appA, current, patch)
		// The public Update path covers both.
		_, updateErr := fix.service.Update(context.Background(), appA, view.ID, PersonRef{Email: aliceEmail}, patch)

		for label, err := range map[string]error{"applyPatch": applyErr, "checkPatchedURL": recheckErr, "Update": updateErr} {
			if withPolicy && err != nil {
				testInstance.Fatalf("with policy: %s err = %v, want accepted", label, err)
			}
			if !withPolicy && validationMessage(err) != "invalid secrets.webhook_url" {
				testInstance.Fatalf("without policy: %s err = %v, want invalid secrets.webhook_url", label, err)
			}
		}
	}
}

func TestNilDiscordHostPolicyFailsClosed(testInstance *testing.T) {
	fix := newPolicyFixture(testInstance, false)
	service := NewService(fix.store, fix.store.sealer, nil, WithURLChecker(fix.checker), WithDiscordHostPolicy(nil))
	_, createErr := service.Create(context.Background(), appA, CreateInput{
		Person: PersonRef{Email: aliceEmail}, Label: "Sink", Type: TypeDiscord,
		Secrets: map[string]string{"webhook_url": sinkDiscordURL},
	})
	if validationMessage(createErr) != "invalid secrets.webhook_url" {
		testInstance.Fatalf("Create err = %v, want rejected", createErr)
	}
}
