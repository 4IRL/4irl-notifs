package webpush

import (
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"encoding/base64"
	"errors"
	"net/url"
	"strings"
	"time"
	"unicode"

	"github.com/golang-jwt/jwt/v5"
)

var (
	// ErrInvalidVAPIDKey means the VAPID private key is not a valid P-256
	// scalar. The text is fixed and never carries the key.
	ErrInvalidVAPIDKey = errors.New("webpush: invalid VAPID private key")
	// ErrInvalidVAPIDSubject means the VAPID contact is neither a mailto: address
	// nor an absolute https URL.
	ErrInvalidVAPIDSubject = errors.New("webpush: invalid VAPID subject")
	// ErrSigningFailed means the VAPID JWT could not be signed. The text is
	// fixed and never carries the key or the token.
	ErrSigningFailed = errors.New("webpush: signing the VAPID token failed")
)

const (
	vapidTokenLifetime = 12 * time.Hour
	maxSubjectBytes    = 256
)

// VAPIDKeys is the hub's VAPID key holder.
type VAPIDKeys interface {
	PrivateKey() *ecdsa.PrivateKey
	// PublicKeyBytes is the 65-byte uncompressed P-256 point.
	PublicKeyBytes() []byte
	Subject() string
}

// StaticVAPIDKeys is a VAPIDKeys built from a fixed private key and contact.
type StaticVAPIDKeys struct {
	private *ecdsa.PrivateKey
	public  []byte
	subject string
}

var _ VAPIDKeys = (*StaticVAPIDKeys)(nil)

// NewVAPIDKeys builds the key holder from a base64url 32-byte P-256 scalar and
// a contact that is "mailto:<address>" or an absolute https URL. Errors never
// carry the key.
func NewVAPIDKeys(privateKey string, subject string) (*StaticVAPIDKeys, error) {
	scalar, err := decodeBase64URL(privateKey)
	if err != nil {
		return nil, ErrInvalidVAPIDKey
	}
	// ecdh rejects wrong lengths, zero and scalars not below the curve order.
	ecdhKey, err := ecdh.P256().NewPrivateKey(scalar)
	if err != nil {
		return nil, ErrInvalidVAPIDKey
	}
	signer, err := ecdsa.ParseRawPrivateKey(elliptic.P256(), scalar)
	if err != nil {
		return nil, ErrInvalidVAPIDKey
	}
	if !validSubject(subject) {
		return nil, ErrInvalidVAPIDSubject
	}
	return &StaticVAPIDKeys{private: signer, public: ecdhKey.PublicKey().Bytes(), subject: subject}, nil
}

func validSubject(subject string) bool {
	if len(subject) > maxSubjectBytes || strings.IndexFunc(subject, unicode.IsSpace) >= 0 ||
		strings.IndexFunc(subject, unicode.IsControl) >= 0 {
		return false
	}
	if address, ok := strings.CutPrefix(subject, "mailto:"); ok {
		return address != ""
	}
	parsed, err := url.Parse(subject)
	return err == nil && parsed.Scheme == "https" && parsed.Hostname() != "" && parsed.User == nil
}

// PrivateKey returns the signing key.
func (k *StaticVAPIDKeys) PrivateKey() *ecdsa.PrivateKey { return k.private }

// PublicKeyBytes returns a copy of the 65-byte uncompressed public point.
func (k *StaticVAPIDKeys) PublicKeyBytes() []byte { return append([]byte(nil), k.public...) }

// Subject returns the operator contact.
func (k *StaticVAPIDKeys) Subject() string { return k.subject }

// AuthorizationHeader returns the RFC 8292 value "vapid t=<jwt>, k=<key>" for
// endpoint. The JWT audience is the endpoint origin only and it expires 12h
// after now. An endpoint failing CheckEndpoint returns that error.
func AuthorizationHeader(keys VAPIDKeys, endpoint string, now time.Time) (string, error) {
	if err := CheckEndpoint(endpoint); err != nil {
		return "", err
	}
	parsed, err := url.Parse(endpoint)
	if err != nil {
		return "", ErrEndpointMalformed
	}
	claims := jwt.MapClaims{
		"aud": "https://" + strings.ToLower(parsed.Hostname()),
		"exp": now.Add(vapidTokenLifetime).Unix(),
		"sub": keys.Subject(),
	}
	token, err := jwt.NewWithClaims(jwt.SigningMethodES256, claims).SignedString(keys.PrivateKey())
	if err != nil {
		return "", ErrSigningFailed
	}
	return "vapid t=" + token + ", k=" + base64.RawURLEncoding.EncodeToString(keys.PublicKeyBytes()), nil
}
