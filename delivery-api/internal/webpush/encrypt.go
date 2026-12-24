package webpush

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"fmt"
)

const (
	// MaxBodyBytes is the largest push message body a push service must accept.
	MaxBodyBytes = 4096
	// MaxPlaintextBytes is the largest plaintext that fits in one record:
	// MaxBodyBytes minus the 86-byte header, the 1-byte delimiter and the
	// 16-byte GCM tag.
	MaxPlaintextBytes = 3993

	recordSize     = 4096
	saltBytes      = 16
	senderKeyBytes = 65
	cekBytes       = 16
	nonceBytes     = 12
	ikmBytes       = 32
	paddingDelim   = 0x02
)

// ErrPayloadTooLarge means the plaintext does not fit in one 4096-byte record.
var ErrPayloadTooLarge = errors.New("webpush: payload too large")

// schedule holds the RFC 8291 / RFC 8188 key schedule stages.
type schedule struct {
	ecdhSecret []byte
	prkKey     []byte
	ikm        []byte
	prk        []byte
	cek        []byte
	nonce      []byte
}

// deriveSchedule runs the RFC 8291 section 3.4 key schedule.
func deriveSchedule(keys SubscriptionKeys, sender *ecdh.PrivateKey, salt []byte) (schedule, error) {
	var sched schedule
	secret, err := sender.ECDH(keys.P256DH)
	if err != nil {
		return sched, fmt.Errorf("webpush: ecdh: %w", err)
	}
	sched.ecdhSecret = secret
	if sched.prkKey, err = hkdf.Extract(sha256.New, secret, keys.Auth); err != nil {
		return sched, fmt.Errorf("webpush: hkdf extract: %w", err)
	}
	keyInfo := make([]byte, 0, 14+2*senderKeyBytes)
	keyInfo = append(keyInfo, "WebPush: info\x00"...)
	keyInfo = append(keyInfo, keys.P256DH.Bytes()...)
	keyInfo = append(keyInfo, sender.PublicKey().Bytes()...)
	if sched.ikm, err = hkdf.Expand(sha256.New, sched.prkKey, string(keyInfo), ikmBytes); err != nil {
		return sched, fmt.Errorf("webpush: hkdf expand: %w", err)
	}
	if sched.prk, err = hkdf.Extract(sha256.New, sched.ikm, salt); err != nil {
		return sched, fmt.Errorf("webpush: hkdf extract: %w", err)
	}
	if sched.cek, err = hkdf.Expand(sha256.New, sched.prk, "Content-Encoding: aes128gcm\x00", cekBytes); err != nil {
		return sched, fmt.Errorf("webpush: hkdf expand: %w", err)
	}
	if sched.nonce, err = hkdf.Expand(sha256.New, sched.prk, "Content-Encoding: nonce\x00", nonceBytes); err != nil {
		return sched, fmt.Errorf("webpush: hkdf expand: %w", err)
	}
	return sched, nil
}

// encryptWith builds one aes128gcm record with the given sender key and salt.
func encryptWith(plaintext []byte, keys SubscriptionKeys, sender *ecdh.PrivateKey, salt []byte) ([]byte, error) {
	if len(plaintext) > MaxPlaintextBytes {
		return nil, ErrPayloadTooLarge
	}
	if len(salt) != saltBytes || keys.P256DH == nil || sender == nil {
		return nil, errors.New("webpush: invalid encryption inputs")
	}
	sched, err := deriveSchedule(keys, sender, salt)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(sched.cek)
	if err != nil {
		return nil, fmt.Errorf("webpush: cipher: %w", err)
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, fmt.Errorf("webpush: gcm: %w", err)
	}

	body := make([]byte, 0, MaxBodyBytes)
	body = append(body, salt...)
	body = binary.BigEndian.AppendUint32(body, recordSize)
	body = append(body, senderKeyBytes)
	body = append(body, sender.PublicKey().Bytes()...)

	padded := make([]byte, 0, len(plaintext)+1)
	padded = append(padded, plaintext...)
	padded = append(padded, paddingDelim)
	return aead.Seal(body, sched.nonce, padded, nil), nil
}

// Encrypt encrypts plaintext for a subscription as one aes128gcm record
// (RFC 8291) with a fresh ephemeral key and salt.
func Encrypt(plaintext []byte, keys SubscriptionKeys) ([]byte, error) {
	if len(plaintext) > MaxPlaintextBytes {
		return nil, ErrPayloadTooLarge
	}
	sender, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		return nil, fmt.Errorf("webpush: generate key: %w", err)
	}
	salt := make([]byte, saltBytes)
	if _, err := rand.Read(salt); err != nil {
		return nil, fmt.Errorf("webpush: salt: %w", err)
	}
	return encryptWith(plaintext, keys, sender, salt)
}
