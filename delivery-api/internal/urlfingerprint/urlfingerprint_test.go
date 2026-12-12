package urlfingerprint

import (
	"encoding/hex"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"testing"
)

const (
	keyHexA = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	keyHexB = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210"
)

func mustParse(testInstance *testing.T, value string) Key {
	testInstance.Helper()
	key, parseErr := ParseHexKey(value)
	if parseErr != nil {
		testInstance.Fatalf("ParseHexKey(%q) error = %v", value, parseErr)
	}
	return key
}

func TestDigest(testInstance *testing.T) {
	keyA := mustParse(testInstance, keyHexA)
	keyB := mustParse(testInstance, keyHexB)
	const baseURL = "https://discord.com/api/webhooks/1/abc"

	testCases := []struct {
		name      string
		firstKey  Key
		firstURL  string
		secondKey Key
		secondURL string
		wantEqual bool
	}{
		{name: "same url same key", firstKey: keyA, firstURL: baseURL, secondKey: keyA, secondURL: baseURL, wantEqual: true},
		{name: "different url", firstKey: keyA, firstURL: baseURL, secondKey: keyA, secondURL: baseURL + "x", wantEqual: false},
		{name: "different key", firstKey: keyA, firstURL: baseURL, secondKey: keyB, secondURL: baseURL, wantEqual: false},
		{name: "trailing slash", firstKey: keyA, firstURL: baseURL, secondKey: keyA, secondURL: baseURL + "/", wantEqual: false},
		{name: "host case", firstKey: keyA, firstURL: "https://Example.com/x", secondKey: keyA, secondURL: "https://example.com/x", wantEqual: false},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			first := testCase.firstKey.Digest(testCase.firstURL)
			second := testCase.secondKey.Digest(testCase.secondURL)
			if (first == second) != testCase.wantEqual {
				subTest.Fatalf("digests equal = %v, want %v", first == second, testCase.wantEqual)
			}
		})
	}
}

func TestDisplayIsEightLowercaseHex(testInstance *testing.T) {
	display := mustParse(testInstance, keyHexA).Digest("https://example.com/x").Display()
	if !regexp.MustCompile(`^[0-9a-f]{8}$`).MatchString(display) {
		testInstance.Fatalf("Display() = %q, want 8 lowercase hex characters", display)
	}
}

func TestParseHexKeyRejectsBadValuesWithoutEchoingThem(testInstance *testing.T) {
	testCases := []struct {
		name  string
		value string
	}{
		{name: "empty", value: ""},
		{name: "63 chars", value: keyHexA[:63]},
		{name: "65 chars", value: keyHexA + "a"},
		{name: "uppercase", value: strings.ToUpper(keyHexA)},
		{name: "non hex", value: strings.Repeat("zz", 32)},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			_, parseErr := ParseHexKey(testCase.value)
			if parseErr == nil {
				subTest.Fatal("ParseHexKey error = nil, want an error")
			}
			if testCase.value != "" && strings.Contains(parseErr.Error(), testCase.value) {
				subTest.Fatalf("error %q contains the input", parseErr)
			}
		})
	}
}

func resolverFor(values map[string]string) func(string) (string, error) {
	return func(name string) (string, error) { return values[name], nil }
}

func TestFromEnv(testInstance *testing.T) {
	testCases := []struct {
		name        string
		values      map[string]string
		resolveErr  error
		forbidden   [][]byte
		wantMessage string
	}{
		{name: "valid", values: map[string]string{EnvKey: keyHexA}},
		{name: "missing", values: map[string]string{}, wantMessage: EnvKey + " is required"},
		{name: "malformed", values: map[string]string{EnvKey: "zzzz"}, wantMessage: "must be 64 lowercase hex characters"},
		{name: "resolver error", values: map[string]string{}, resolveErr: errors.New("read failed"), wantMessage: "resolve " + EnvKey},
		{name: "equals forbidden", values: map[string]string{EnvKey: keyHexA}, forbidden: [][]byte{decodeHex(keyHexA)}, wantMessage: "must differ"},
		{name: "differs from forbidden", values: map[string]string{EnvKey: keyHexA}, forbidden: [][]byte{decodeHex(keyHexB), nil}},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			resolve := resolverFor(testCase.values)
			if testCase.resolveErr != nil {
				resolve = func(string) (string, error) { return "", testCase.resolveErr }
			}
			_, envErr := FromEnv(resolve, testCase.forbidden...)
			if testCase.wantMessage == "" {
				if envErr != nil {
					subTest.Fatalf("FromEnv error = %v, want nil", envErr)
				}
				return
			}
			if envErr == nil || !strings.Contains(envErr.Error(), testCase.wantMessage) {
				subTest.Fatalf("FromEnv error = %v, want it to contain %q", envErr, testCase.wantMessage)
			}
			for _, secret := range []string{keyHexA, "zzzz"} {
				if strings.Contains(envErr.Error(), secret) {
					subTest.Fatalf("error %q contains the value", envErr)
				}
			}
		})
	}
}

func decodeHex(value string) []byte {
	decoded, decodeErr := hex.DecodeString(value)
	if decodeErr != nil {
		panic(decodeErr)
	}
	return decoded
}

// TestDigestGoldenVector pins HMAC-SHA256(key, "delivery-api/url-fingerprint/v1" + 0x00 + url),
// computed independently with openssl.
func TestDigestGoldenVector(testInstance *testing.T) {
	const wantDigest = "8f6eca2b62f2884f04c69dc3d071473fd080579c1e3cebf1b6640d5282ebc81c"
	digest := mustParse(testInstance, keyHexA).Digest("https://example.com/x")
	if got := hex.EncodeToString(digest[:]); got != wantDigest {
		testInstance.Fatalf("Digest = %s, want %s", got, wantDigest)
	}
	if got := digest.Display(); got != wantDigest[:8] {
		testInstance.Fatalf("Display() = %q, want %q", got, wantDigest[:8])
	}
}

func TestKeyNeverPrintsItsBytes(testInstance *testing.T) {
	key := mustParse(testInstance, keyHexA)
	for _, verb := range []string{"%v", "%+v", "%#v", "%s", "%x", "%q", "%d"} {
		rendered := fmt.Sprintf(verb, key) + fmt.Sprintf(verb, &key)
		if strings.Contains(rendered, keyHexA) || strings.Contains(rendered, "0123456789") || strings.Contains(rendered, "[1 35 69") {
			testInstance.Fatalf("verb %s printed key material: %q", verb, rendered)
		}
	}
}
