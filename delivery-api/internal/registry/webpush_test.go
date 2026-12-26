package registry

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"testing"
)

const (
	testWebpushEndpoint = "https://fcm.googleapis.com/fcm/send/fixture-token-0001"
	// testWebpushToken is the secret-looking tail of the fixture endpoint that
	// no error message may quote.
	testWebpushToken = "fixture-token-0001"
)

// webpushEndpointCases is the "Endpoint host table" from the cross-repo contract.
var webpushEndpointCases = []struct {
	endpoint string
	accepted bool
}{
	{"https://fcm.googleapis.com/fcm/send/fixture-token-0001", true},
	{"https://updates.push.services.mozilla.com/wpush/v2/fixture-token", true},
	{"https://web.push.apple.com/3/device/fixture-token", true},
	{"https://wns2-by3p.notify.windows.com/w/?token=fixture-token", true},
	{"https://push.apple.com/3/device/x", false},
	{"https://fcm.googleapis.com.evil.test/fcm/send/x", false},
	{"http://fcm.googleapis.com/fcm/send/x", false},
	{"https://10.0.0.5/fcm/send/x", false},
	{"https://fcm.googleapis.com:8443/fcm/send/x", false},
	{"https://fcm.googleapis.com", false},
}

func webpushSecrets(endpoint string) map[string]string {
	return map[string]string{"endpoint": endpoint, "p256dh": knownGoodWebpushP256DH, "auth": knownGoodWebpushAuth}
}

func validationMessage(testInstance *testing.T, err error) string {
	testInstance.Helper()
	var validation *ValidationError
	if err == nil {
		return ""
	}
	if !errors.As(err, &validation) {
		testInstance.Fatalf("error %v is not a *ValidationError", err)
	}
	return validation.Message
}

func TestPersonalOnlyTruthTable(testInstance *testing.T) {
	for destinationType, want := range map[string]bool{
		TypeWebpush: true, TypeDiscord: false, TypeWebhook: false, TypeNtfy: false, "": false, "sms": false,
	} {
		if got := PersonalOnly(destinationType); got != want {
			testInstance.Errorf("PersonalOnly(%q) = %v, want %v", destinationType, got, want)
		}
	}
}

func TestOperatorTypeStillRefusesWebpush(testInstance *testing.T) {
	if err := ValidateDestinationType(TypeWebpush); err == nil {
		testInstance.Fatal("ValidateDestinationType(webpush) = nil, want a refusal")
	}
	if got := URLSecretKey(TypeWebpush); got != "" {
		testInstance.Fatalf("URLSecretKey(webpush) = %q, want empty", got)
	}
}

func TestValidateWebpushFieldsEndpointTable(testInstance *testing.T) {
	for _, testCase := range webpushEndpointCases {
		testInstance.Run(testCase.endpoint, func(testInstance *testing.T) {
			err := ValidateDestinationFields(nil, TypeWebpush, nil, webpushSecrets(testCase.endpoint))
			if testCase.accepted {
				if err != nil {
					testInstance.Fatalf("got %v, want accepted", err)
				}
				return
			}
			if got := validationMessage(testInstance, err); got != "invalid secrets.endpoint" {
				testInstance.Fatalf("message = %q, want invalid secrets.endpoint", got)
			}
		})
	}
}

func TestValidateWebpushFieldsEndpointTooLong(testInstance *testing.T) {
	endpoint := testWebpushEndpoint + strings.Repeat("a", maxURLLength)
	err := ValidateDestinationFields(nil, TypeWebpush, nil, webpushSecrets(endpoint))
	if got := validationMessage(testInstance, err); got != "invalid secrets.endpoint" {
		testInstance.Fatalf("message = %q, want invalid secrets.endpoint", got)
	}
}

func TestValidateWebpushFieldsSecrets(testInstance *testing.T) {
	with := func(key, value string) map[string]string {
		secrets := webpushSecrets(testWebpushEndpoint)
		if value == "<delete>" {
			delete(secrets, key)
		} else {
			secrets[key] = value
		}
		return secrets
	}
	tests := []struct {
		name    string
		secrets map[string]string
		want    string
	}{
		{"valid", webpushSecrets(testWebpushEndpoint), ""},
		{"missing endpoint", with("endpoint", "<delete>"), "invalid secrets.endpoint"},
		{"missing p256dh", with("p256dh", "<delete>"), "invalid secrets.p256dh"},
		{"missing auth", with("auth", "<delete>"), "invalid secrets.auth"},
		{"bad p256dh", with("p256dh", "not+base64/url!"), "invalid secrets.p256dh"},
		{"bad auth", with("auth", "not+base64/url!"), "invalid secrets.auth"},
		{"short auth", with("auth", "AAEC"), "invalid secrets.auth"},
		{"extra secret", with("extra", "x"), "unknown field secrets.extra"},
		{"no secrets", nil, "invalid secrets.endpoint"},
	}
	for _, testCase := range tests {
		testInstance.Run(testCase.name, func(testInstance *testing.T) {
			err := ValidateDestinationFields(nil, TypeWebpush, nil, testCase.secrets)
			if got := validationMessage(testInstance, err); got != testCase.want {
				testInstance.Fatalf("message = %q, want %q", got, testCase.want)
			}
		})
	}
}

func TestValidateWebpushFieldsConfigDevice(testInstance *testing.T) {
	tests := []struct {
		name   string
		config map[string]string
		want   string
	}{
		{"absent", nil, ""},
		{"simple", map[string]string{"device": "iPhone"}, ""},
		{"32 runes", map[string]string{"device": strings.Repeat("é", 32)}, ""},
		{"33 runes", map[string]string{"device": strings.Repeat("é", 33)}, "invalid config.device"},
		{"leading space", map[string]string{"device": " iPhone"}, "invalid config.device"},
		{"trailing space", map[string]string{"device": "iPhone "}, "invalid config.device"},
		{"only space", map[string]string{"device": " "}, "invalid config.device"},
		{"empty", map[string]string{"device": ""}, "invalid config.device"},
		{"control character", map[string]string{"device": "iPh\x07one"}, "invalid config.device"},
		{"unknown key", map[string]string{"model": "x"}, "unknown field config.model"},
	}
	for _, testCase := range tests {
		testInstance.Run(testCase.name, func(testInstance *testing.T) {
			err := ValidateDestinationFields(nil, TypeWebpush, testCase.config, webpushSecrets(testWebpushEndpoint))
			if got := validationMessage(testInstance, err); got != testCase.want {
				testInstance.Fatalf("message = %q, want %q", got, testCase.want)
			}
		})
	}
}

func TestValidateWebpushMessagesNeverEchoValues(testInstance *testing.T) {
	secrets := webpushSecrets("https://fcm.googleapis.com.evil.test/fcm/send/" + testWebpushToken)
	err := ValidateDestinationFields(nil, TypeWebpush, nil, secrets)
	if err == nil || strings.Contains(err.Error(), testWebpushToken) || strings.Contains(err.Error(), "evil") {
		testInstance.Fatalf("error %v quotes the endpoint", err)
	}
	secrets = webpushSecrets(testWebpushEndpoint)
	secrets["p256dh"] = "secret-bad-p256dh"
	err = ValidateDestinationFields(nil, TypeWebpush, nil, secrets)
	if err == nil || strings.Contains(err.Error(), "secret-bad-p256dh") {
		testInstance.Fatalf("error %v quotes the p256dh", err)
	}
}

func TestCheckDestinationSecretsWebpush(testInstance *testing.T) {
	checker := newTestChecker(&fakeResolver{})
	for _, testCase := range webpushEndpointCases {
		testInstance.Run(testCase.endpoint, func(testInstance *testing.T) {
			err := checker.CheckDestinationSecrets(context.Background(), TypeWebpush, map[string]string{"endpoint": testCase.endpoint})
			if testCase.accepted {
				if err != nil {
					testInstance.Fatalf("got %v, want accepted", err)
				}
				return
			}
			if got := validationMessage(testInstance, err); got != "invalid secrets.endpoint" {
				testInstance.Fatalf("message = %q, want invalid secrets.endpoint", got)
			}
			if strings.Contains(err.Error(), "evil") || strings.Contains(err.Error(), "10.0.0.5") {
				testInstance.Fatalf("error %v quotes the endpoint", err)
			}
		})
	}
	if err := checker.CheckDestinationSecrets(context.Background(), TypeWebpush, nil); err == nil {
		testInstance.Fatal("missing endpoint accepted")
	}
}

func TestCheckDestinationSecretsWebpushDoesNoLookup(testInstance *testing.T) {
	resolver := &fakeResolver{}
	checker := newTestChecker(resolver)
	if err := checker.CheckDestinationSecrets(context.Background(), TypeWebpush, map[string]string{"endpoint": testWebpushEndpoint}); err != nil {
		testInstance.Fatal(err)
	}
	if len(resolver.lookups) != 0 {
		testInstance.Fatalf("lookups = %v, want none", resolver.lookups)
	}
}

func TestMaskSecretsWebpush(testInstance *testing.T) {
	got := MaskSecrets(map[string]string{
		"endpoint": "https://web.push.apple.com/3/device/" + testWebpushToken,
		"p256dh":   knownGoodWebpushP256DH,
		"auth":     knownGoodWebpushAuth,
	})
	want := map[string]string{"endpoint": "https://web.push.apple.com/****", "p256dh": "****", "auth": "****"}
	if !reflect.DeepEqual(got, want) {
		testInstance.Fatalf("MaskSecrets = %v, want %v", got, want)
	}
}
