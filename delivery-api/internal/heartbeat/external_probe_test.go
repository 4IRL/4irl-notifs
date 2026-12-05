package heartbeat

import (
	"fmt"
	"testing"
)

func TestValidateNewCheckRejectsExternalWithAccessToken(testInstance *testing.T) {
	check := externalNewCheck("https://example.com/health", []int{200}, true)
	check.AccessToken = &AccessToken{ClientID: "id", ClientSecret: "secret"}
	requireValidationMessage(testInstance, ValidateNewCheck(check), MessageExternalWithAccessToken)

	check.Probe.External = false
	if err := ValidateNewCheck(check); err != nil {
		testInstance.Fatalf("token without external: %v", err)
	}
	check.AccessToken = nil
	check.Probe.External = true
	if err := ValidateNewCheck(check); err != nil {
		testInstance.Fatalf("external without token: %v", err)
	}
}

func TestMergeProbeConfigMergesExternal(testInstance *testing.T) {
	current := ProbeConfig{URL: "https://example.com", ExpectedStatuses: []int{200}, TimeoutSeconds: 5, IntervalSeconds: 60}
	if merged := mergeProbeConfig(current, &ProbePatch{External: boolPointer(true)}); !merged.External {
		testInstance.Fatal("External patch true did not merge")
	}
	current.External = true
	if merged := mergeProbeConfig(current, &ProbePatch{}); !merged.External {
		testInstance.Fatal("nil External patch changed the value")
	}
	if merged := mergeProbeConfig(current, &ProbePatch{External: boolPointer(false)}); merged.External {
		testInstance.Fatal("External patch false did not merge")
	}
}

func TestProbeConfigChangedIgnoresExternal(testInstance *testing.T) {
	current := ProbeConfig{URL: "https://example.com", ExpectedStatuses: []int{200}, TimeoutSeconds: 5, IntervalSeconds: 60}
	merged := current
	merged.External = true
	if ProbeConfigChanged(current, merged, AccessTokenPatch{}) {
		testInstance.Fatal("ProbeConfigChanged is true for an external-only change")
	}
}

func TestMessageExternalProbeLimitNamesTheCap(testInstance *testing.T) {
	want := fmt.Sprintf("at most %d probe checks can be probed from outside", MaxExternalProbes)
	if MessageExternalProbeLimit != want {
		testInstance.Fatalf("limit message = %q, want %q", MessageExternalProbeLimit, want)
	}
}
