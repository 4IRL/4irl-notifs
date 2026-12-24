package webpush

import (
	"crypto/ecdh"
	"encoding/base64"
	"errors"
	"strings"
)

// ErrInvalidSubscriptionKeys means the browser's p256dh or auth value is not
// usable. The text is fixed and carries no key material.
var ErrInvalidSubscriptionKeys = errors.New("webpush: invalid subscription keys")

const authSecretBytes = 16

// SubscriptionKeys are a browser subscription's decoded keys.
type SubscriptionKeys struct {
	P256DH *ecdh.PublicKey
	Auth   []byte
}

// decodeBase64URL decodes base64url after stripping any trailing "=" padding.
// At most two "=" are stripped, line breaks are refused and trailing bits must
// be zero.
func decodeBase64URL(encoded string) ([]byte, error) {
	if strings.ContainsAny(encoded, "\r\n") {
		return nil, errors.New("line break")
	}
	encoded = strings.TrimSuffix(encoded, "=")
	encoded = strings.TrimSuffix(encoded, "=")
	return base64.RawURLEncoding.Strict().DecodeString(encoded)
}

// ParseSubscriptionKeys decodes a subscription's base64url p256dh (an
// uncompressed P-256 point) and auth (exactly 16 bytes).
func ParseSubscriptionKeys(p256dh, auth string) (SubscriptionKeys, error) {
	point, err := decodeBase64URL(p256dh)
	if err != nil {
		return SubscriptionKeys{}, ErrInvalidSubscriptionKeys
	}
	pub, err := ecdh.P256().NewPublicKey(point)
	if err != nil {
		return SubscriptionKeys{}, ErrInvalidSubscriptionKeys
	}
	secret, err := decodeBase64URL(auth)
	if err != nil || len(secret) != authSecretBytes {
		return SubscriptionKeys{}, ErrInvalidSubscriptionKeys
	}
	return SubscriptionKeys{P256DH: pub, Auth: secret}, nil
}
