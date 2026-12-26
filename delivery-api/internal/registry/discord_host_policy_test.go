package registry

import (
	"context"
	"log/slog"
	"testing"
)

const (
	sinkHostPort   = "test-sink:8443"
	sinkDiscordURL = "https://test-sink:8443/api/webhooks/1/t"
)

func TestDiscordHostPolicies(testInstance *testing.T) {
	extra := NewDiscordHostsWithExtra(sinkHostPort)
	tests := []struct {
		name   string
		policy DiscordHostPolicy
		host   string
		want   bool
	}{
		{"production allows discord.com", ProductionDiscordHosts{}, "discord.com", true},
		{"production allows canary", ProductionDiscordHosts{}, "canary.discord.com", true},
		{"production denies the sink", ProductionDiscordHosts{}, sinkHostPort, false},
		{"production denies host with port", ProductionDiscordHosts{}, "discord.com:443", false},
		{"extra allows the sink", extra, sinkHostPort, true},
		{"extra allows discord.com", extra, "discord.com", true},
		{"extra denies another port", extra, "test-sink:8444", false},
		{"extra denies another host", extra, "other:8443", false},
		{"extra denies the bare host", extra, "test-sink", false},
	}
	for _, test := range tests {
		testInstance.Run(test.name, func(testInstance *testing.T) {
			if got := test.policy.AllowDiscordHost(test.host); got != test.want {
				testInstance.Fatalf("AllowDiscordHost(%q) = %v, want %v", test.host, got, test.want)
			}
		})
	}
}

func TestValidateDiscordFieldsHostPolicy(testInstance *testing.T) {
	extra := NewDiscordHostsWithExtra(sinkHostPort)
	secretsFor := func(url string) map[string]string { return map[string]string{"webhook_url": url} }
	tests := []struct {
		name   string
		policy DiscordHostPolicy
		url    string
		want   string
	}{
		{"nil policy rejects the sink", nil, sinkDiscordURL, "invalid secrets.webhook_url"},
		{"production rejects the sink", ProductionDiscordHosts{}, sinkDiscordURL, "invalid secrets.webhook_url"},
		{"extra accepts the sink", extra, sinkDiscordURL, ""},
		{"extra rejects another port", extra, "https://test-sink:8444/api/webhooks/1/t", "invalid secrets.webhook_url"},
		{"extra rejects another host", extra, "https://other:8443/api/webhooks/1/t", "invalid secrets.webhook_url"},
		{"extra keeps the path regex", extra, "https://test-sink:8443/api/other", "invalid secrets.webhook_url"},
		{"extra keeps discord.com", extra, testDiscordURL, ""},
	}
	for _, test := range tests {
		testInstance.Run(test.name, func(testInstance *testing.T) {
			assertValidationMessage(testInstance, ValidateDestinationFields(test.policy, TypeDiscord, nil, secretsFor(test.url)), test.want)
		})
	}
}

// policyService builds a Service with a stub URL checker and, when withPolicy, the sink Discord host.
func policyService(testInstance *testing.T, withPolicy bool) serviceFixture {
	testInstance.Helper()
	fixture := newServiceFixture(testInstance)
	options := []Option{WithURLChecker(&stubURLChecker{store: fixture.store}), WithURLFingerprintKey(testFingerprintKey(testInstance))}
	if withPolicy {
		options = append(options, WithDiscordHostPolicy(NewDiscordHostsWithExtra(sinkHostPort)))
	}
	fixture.service = NewService(fixture.store, fixture.sealer, slog.New(slog.NewTextHandler(fixture.logs, nil)), options...)
	return fixture
}

func requireHostPolicyOutcome(testInstance *testing.T, label string, withPolicy bool, err error) {
	testInstance.Helper()
	if withPolicy {
		if err != nil {
			testInstance.Fatalf("with policy: %s err = %v, want accepted", label, err)
		}
		return
	}
	requireValidationError(testInstance, "without policy: "+label, err, "invalid secrets.webhook_url")
}

func TestServiceDiscordHostPolicyAcrossCallerPaths(testInstance *testing.T) {
	ctx := context.Background()
	for _, withPolicy := range []bool{true, false} {
		fixture := policyService(testInstance, withPolicy)

		// Operator create (prepareCreate).
		_, createErr := fixture.service.CreateDestination(ctx, DestinationInput{
			Name: "sink_chat", Type: TypeDiscord, Kind: KindBusiness, Secrets: map[string]string{"webhook_url": sinkDiscordURL},
		})
		requireHostPolicyOutcome(testInstance, "operator create", withPolicy, createErr)

		// Operator patch (UpdateDestination through applyFieldsPatch).
		if _, err := fixture.service.CreateDestination(ctx, DestinationInput{
			Name: "plain_chat", Type: TypeDiscord, Kind: KindBusiness, Secrets: map[string]string{"webhook_url": testDiscordURL},
		}); err != nil {
			testInstance.Fatalf("create plain_chat: %v", err)
		}
		_, patchErr := fixture.service.UpdateDestination(ctx, "plain_chat", DestinationPatch{
			Secrets: map[string]string{"webhook_url": sinkDiscordURL},
		})
		requireHostPolicyOutcome(testInstance, "operator patch", withPolicy, patchErr)

		// App-owned create (CreateAppDestination through prepareCreate).
		_, appCreateErr := fixture.service.CreateAppDestination(ctx, appA, DestinationInput{
			Name: "app_a_sink", Type: TypeDiscord, Kind: KindBusiness, Secrets: map[string]string{"webhook_url": sinkDiscordURL},
		})
		requireHostPolicyOutcome(testInstance, "app create", withPolicy, appCreateErr)

		// App-scoped patch (UpdateAppDestination).
		if _, err := fixture.service.CreateAppDestination(ctx, appA, DestinationInput{
			Name: "app_a_chat", Type: TypeDiscord, Kind: KindBusiness, Secrets: map[string]string{"webhook_url": testDiscordURL},
		}); err != nil {
			testInstance.Fatalf("create app_a_chat: %v", err)
		}
		_, appPatchErr := fixture.service.UpdateAppDestination(ctx, appA, "app_a_chat", DestinationPatch{
			Secrets: map[string]string{"webhook_url": sinkDiscordURL},
		})
		requireHostPolicyOutcome(testInstance, "app patch", withPolicy, appPatchErr)
	}
}
