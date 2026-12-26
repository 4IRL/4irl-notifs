package webpush

import (
	"bytes"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

// testScalar returns a freshly generated test-only P-256 scalar (32 bytes).
func testScalar(t *testing.T) []byte {
	t.Helper()
	priv, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate key: %v", err)
	}
	return priv.Bytes()
}

func newTestVAPID(t *testing.T) (*StaticVAPIDKeys, []byte) {
	t.Helper()
	scalar := testScalar(t)
	keys, err := NewVAPIDKeys(base64.RawURLEncoding.EncodeToString(scalar), "mailto:ops@example.test")
	if err != nil {
		t.Fatalf("NewVAPIDKeys: %v", err)
	}
	return keys, scalar
}

// TestNewVAPIDKeysAcceptsTheDeployValidateFixtures pins that every fixture the deploy workflow's
// real Validate VAPID script test accepts is accepted here too. Keep the list in step with
// VAPID_KEY / VAPID_SUBJECT_* in scripts/prod-deploy-contract.test.mjs (a fixture added to one is
// added to the other). The bash check is shape-only; an out-of-range scalar that passes it is
// rejected here (reason=invalid_key) and is deliberately not tested.
func TestNewVAPIDKeysAcceptsTheDeployValidateFixtures(t *testing.T) {
	const key = "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA"
	for _, fixtureKey := range []string{key, key + "="} {
		for _, subject := range []string{"mailto:ops@example.com", "https://example.com/contact"} {
			if _, err := NewVAPIDKeys(fixtureKey, subject); err != nil {
				t.Errorf("NewVAPIDKeys(%q, %q): %v", fixtureKey, subject, err)
			}
		}
	}
}

func TestNewVAPIDKeys(t *testing.T) {
	scalar := testScalar(t)
	unpadded := base64.RawURLEncoding.EncodeToString(scalar)
	padded := base64.URLEncoding.EncodeToString(scalar)
	curveOrder := elliptic.P256().Params().N.Bytes()
	zero := make([]byte, 32)

	t.Run("valid", func(t *testing.T) {
		for _, key := range []string{unpadded, padded} {
			for _, subject := range []string{"mailto:ops@example.test", "https://example.test/contact"} {
				keys, err := NewVAPIDKeys(key, subject)
				if err != nil {
					t.Fatalf("NewVAPIDKeys(%q): %v", subject, err)
				}
				pub := keys.PublicKeyBytes()
				if len(pub) != 65 || pub[0] != 0x04 {
					t.Fatalf("public key shape: len=%d first=%x", len(pub), pub[0])
				}
				want, err := ecdh.P256().NewPrivateKey(scalar)
				if err != nil {
					t.Fatal(err)
				}
				if string(pub) != string(want.PublicKey().Bytes()) {
					t.Fatal("public key does not match the scalar's point")
				}
				if keys.Subject() != subject {
					t.Fatalf("subject = %q", keys.Subject())
				}
				if keys.PrivateKey() == nil {
					t.Fatal("nil private key")
				}
			}
		}
	})

	keyCases := map[string]string{
		"31 bytes":     base64.RawURLEncoding.EncodeToString(scalar[:31]),
		"33 bytes":     base64.RawURLEncoding.EncodeToString(append(append([]byte{}, scalar...), 1)),
		"zero":         base64.RawURLEncoding.EncodeToString(zero),
		"curve order":  base64.RawURLEncoding.EncodeToString(curveOrder),
		"not base64":   "not base64url!!",
		"empty":        "",
		"std alphabet": base64.RawStdEncoding.EncodeToString(bytes.Repeat([]byte{0xfb, 0xff, 0xfe}, 11)[:32]),
	}
	for name, key := range keyCases {
		t.Run("key "+name, func(t *testing.T) {
			_, err := NewVAPIDKeys(key, "mailto:ops@example.test")
			if !errors.Is(err, ErrInvalidVAPIDKey) {
				t.Fatalf("err = %v, want ErrInvalidVAPIDKey", err)
			}
			if key != "" && strings.Contains(err.Error(), key) {
				t.Fatalf("error text contains the key input: %q", err.Error())
			}
		})
	}

	for _, subject := range []string{"mailto:", "http://example.test/contact", "/contact", "", "ops@example.test", "https://", "https:///path", "mailto: ", "mailto:a b@example.test", "https://user:pw@example.test/", "https://example.test/a\nb", " mailto:ops@example.test", "mailto:" + strings.Repeat("a", 300)} {
		t.Run("subject "+subject, func(t *testing.T) {
			_, err := NewVAPIDKeys(unpadded, subject)
			if !errors.Is(err, ErrInvalidVAPIDSubject) {
				t.Fatalf("err = %v, want ErrInvalidVAPIDSubject", err)
			}
			if strings.Contains(err.Error(), unpadded) {
				t.Fatal("error text contains the key")
			}
		})
	}
}

var authHeaderPattern = regexp.MustCompile(`^vapid t=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+, k=[A-Za-z0-9_-]{87}$`)

func TestAuthorizationHeader(t *testing.T) {
	keys, _ := newTestVAPID(t)
	now := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)

	for _, endpoint := range []string{
		"https://fcm.googleapis.com/fcm/send/abc",
		"https://fcm.googleapis.com:443/fcm/send/abc",
		"https://FCM.googleapis.com/fcm/send/abc",
	} {
		t.Run(endpoint, func(t *testing.T) {
			header, err := AuthorizationHeader(keys, endpoint, now)
			if err != nil {
				t.Fatalf("AuthorizationHeader: %v", err)
			}
			if !authHeaderPattern.MatchString(header) {
				t.Fatalf("header shape mismatch: %q", header)
			}
			rest := strings.TrimPrefix(header, "vapid t=")
			token, k, _ := strings.Cut(rest, ", k=")
			kBytes, err := base64.RawURLEncoding.DecodeString(k)
			if err != nil || string(kBytes) != string(keys.PublicKeyBytes()) {
				t.Fatalf("k does not decode to the public key: %v", err)
			}

			claims := jwt.MapClaims{}
			parser := jwt.NewParser(jwt.WithValidMethods([]string{"ES256"}), jwt.WithTimeFunc(func() time.Time { return now }))
			parsed, err := parser.ParseWithClaims(token, claims, func(*jwt.Token) (any, error) {
				return ecdsa.ParseUncompressedPublicKey(elliptic.P256(), kBytes)
			})
			if err != nil || !parsed.Valid {
				t.Fatalf("jwt verify: %v", err)
			}
			if parsed.Header["alg"] != "ES256" || parsed.Header["typ"] != "JWT" {
				t.Fatalf("header = %v", parsed.Header)
			}
			if claims["aud"] != "https://fcm.googleapis.com" {
				t.Fatalf("aud = %v", claims["aud"])
			}
			if claims["sub"] != "mailto:ops@example.test" {
				t.Fatalf("sub = %v", claims["sub"])
			}
			if exp, ok := claims["exp"].(float64); !ok || int64(exp) != now.Add(12*time.Hour).Unix() {
				t.Fatalf("exp = %v", claims["exp"])
			}

			parts := strings.Split(token, ".")
			sig, err := base64.RawURLEncoding.DecodeString(parts[2])
			if err != nil || len(sig) != 64 {
				t.Fatalf("signature len = %d err=%v", len(sig), err)
			}
			payload, err := base64.RawURLEncoding.DecodeString(parts[1])
			if err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(string(payload), `"aud":"https://fcm.googleapis.com"`) {
				t.Fatalf("aud is not a JSON string: %s", payload)
			}
			var raw map[string]json.RawMessage
			if err := json.Unmarshal(payload, &raw); err != nil {
				t.Fatal(err)
			}
			if strings.HasPrefix(string(raw["exp"]), `"`) {
				t.Fatalf("exp is not a JSON number: %s", raw["exp"])
			}
		})
	}

	t.Run("rejected endpoint", func(t *testing.T) {
		header, err := AuthorizationHeader(keys, "https://evil.test/x", now)
		if !errors.Is(err, ErrEndpointNotAllowed) || header != "" {
			t.Fatalf("header=%q err=%v", header, err)
		}
		header, err = AuthorizationHeader(keys, "http://fcm.googleapis.com/x", now)
		if !errors.Is(err, ErrEndpointMalformed) || header != "" {
			t.Fatalf("header=%q err=%v", header, err)
		}
	})
}
