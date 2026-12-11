// Package urlfingerprint turns a stored destination URL into a keyed
// fingerprint, so the admin UI can show which destinations share a URL without
// the URL, the key or the full digest ever leaving the process.
package urlfingerprint

import (
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"fmt"
	"strings"
)

const (
	// EnvKey names the environment variable (or its _FILE indirection) that
	// carries the hex-encoded fingerprint key.
	EnvKey = "DELIVERY_URL_FINGERPRINT_KEY"

	keySize       = 32
	hexKeyLength  = 2 * keySize
	displayLength = 8
	redacted      = "urlfingerprint.Key(redacted)"
	domainPrefix  = "delivery-api/url-fingerprint/v1"
)

// Key is the HMAC key. It never prints its bytes through any fmt verb.
type Key struct {
	material [keySize]byte
}

// Digest is the full HMAC-SHA256 of a URL. Grouping compares whole digests;
// only Display is ever returned to a client.
type Digest [sha256.Size]byte

// Format implements fmt.Formatter so no verb (%v, %+v, %#v, %s, %x ...) can
// leak the key bytes.
func (key Key) Format(state fmt.State, _ rune) {
	_, _ = state.Write([]byte(redacted))
}

// String returns a fixed redaction.
func (key Key) String() string { return redacted }

// GoString returns a fixed redaction.
func (key Key) GoString() string { return redacted }

// ParseHexKey decodes a key given as exactly 64 lowercase hex characters. The
// error never contains the value.
func ParseHexKey(value string) (Key, error) {
	decoded, decodeErr := hex.DecodeString(value)
	if len(value) != hexKeyLength || strings.ToLower(value) != value || decodeErr != nil {
		return Key{}, fmt.Errorf("%s must be 64 lowercase hex characters", EnvKey)
	}
	var key Key
	copy(key.material[:], decoded)
	return key, nil
}

// FromEnv resolves the key through resolve (typically secretenv.Resolve, which
// honors the _FILE indirection). A missing or malformed key, or one equal to
// any forbidden key (the master keys), is an error; no message holds a value.
func FromEnv(resolve func(string) (string, error), forbidden ...[]byte) (Key, error) {
	value, resolveErr := resolve(EnvKey)
	if resolveErr != nil {
		return Key{}, fmt.Errorf("resolve %s: %w", EnvKey, resolveErr)
	}
	if value == "" {
		return Key{}, fmt.Errorf("%s is required", EnvKey)
	}
	key, parseErr := ParseHexKey(value)
	if parseErr != nil {
		return Key{}, parseErr
	}
	for _, other := range forbidden {
		if len(other) == keySize && subtle.ConstantTimeCompare(other, key.material[:]) == 1 {
			return Key{}, fmt.Errorf("%s must differ from the master keys", EnvKey)
		}
	}
	return key, nil
}

// Digest returns HMAC-SHA256(key, domainPrefix || 0x00 || rawURL bytes).
func (key Key) Digest(rawURL string) Digest {
	mac := hmac.New(sha256.New, key.material[:])
	mac.Write([]byte(domainPrefix))
	mac.Write([]byte{0})
	mac.Write([]byte(rawURL))
	var digest Digest
	copy(digest[:], mac.Sum(nil))
	return digest
}

// Display returns the first 8 lowercase hex characters of the digest.
func (digest Digest) Display() string {
	return hex.EncodeToString(digest[:])[:displayLength]
}
