package webpush

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"strings"
	"testing"
)

// rfcB64 decodes a base64url value copied from RFC 8291 Appendix A, removing
// the whitespace the RFC inserts for line wrapping.
func rfcB64(t *testing.T, value string) []byte {
	t.Helper()
	compact := strings.Join(strings.Fields(value), "")
	decoded, err := base64.RawURLEncoding.DecodeString(compact)
	if err != nil {
		t.Fatalf("decode %q: %v", compact, err)
	}
	return decoded
}

func TestEncryptMatchesRFC8291AppendixA(t *testing.T) {
	plaintext := rfcB64(t, "V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0byBiZSBhIHdhdGVybWVsb24")
	asPublic := rfcB64(t, "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIg Dll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8")
	asPrivate := rfcB64(t, "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw")
	uaPublic := rfcB64(t, "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcx aOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4")
	salt := rfcB64(t, "DGv6ra1nlYgDCS1FRnbzlw")
	authSecret := rfcB64(t, "BTBZMqHH6r4Tts7J_aSIgg")

	header := rfcB64(t, "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z 9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml mlMoZIIgDll6e3vCYLocInmYWAmS6Tlz AC8wEqKK6PBru3jl7A8")
	ciphertext := rfcB64(t, "8pfeW0KbunFT06SuDKoJH9Ql87S1QUrd irN6GcG7sFz1y1sqLgVi1VhjVkHsUoEs bI_0LpXMuGvnzQ")
	wantBody := append(append([]byte{}, header...), ciphertext...)

	sender, err := ecdh.P256().NewPrivateKey(asPrivate)
	if err != nil {
		t.Fatalf("sender key: %v", err)
	}
	if !bytes.Equal(sender.PublicKey().Bytes(), asPublic) {
		t.Fatalf("as_private does not match as_public")
	}
	uaKey, err := ecdh.P256().NewPublicKey(uaPublic)
	if err != nil {
		t.Fatalf("ua public key: %v", err)
	}
	keys := SubscriptionKeys{P256DH: uaKey, Auth: authSecret}

	sched, err := deriveSchedule(keys, sender, salt)
	if err != nil {
		t.Fatalf("deriveSchedule: %v", err)
	}
	stages := []struct {
		name string
		got  []byte
		want string
	}{
		{"ecdh_secret", sched.ecdhSecret, "kyrL1jIIOHEzg3sM2ZWRHDRB62YACZhhSlknJ672kSs"},
		{"PRK_key", sched.prkKey, "Snr3JMxaHVDXHWJn5wdC52WjpCtd2EIEGBykDcZW32k"},
		{"IKM", sched.ikm, "S4lYMb_L0FxCeq0WhDx813KgSYqU26kOyzWUdsXYyrg"},
		{"PRK", sched.prk, "09_eUZGrsvxChDCGRCdkLiDXrReGOEVeSCdCcPBSJSc"},
		{"CEK", sched.cek, "oIhVW04MRdy2XN9CiKLxTg"},
		{"NONCE", sched.nonce, "4h_95klXJ5E_qnoN"},
	}
	for _, stage := range stages {
		if want := rfcB64(t, stage.want); !bytes.Equal(stage.got, want) {
			t.Errorf("%s mismatch: got %x want %x", stage.name, stage.got, want)
		}
	}

	body, err := encryptWith(plaintext, keys, sender, salt)
	if err != nil {
		t.Fatalf("encryptWith: %v", err)
	}
	if !bytes.Equal(body, wantBody) {
		t.Fatalf("body mismatch:\n got %x\nwant %x", body, wantBody)
	}
}

// decryptForTest is the browser side of the same schedule, written
// independently of the production code.
func decryptForTest(t *testing.T, body []byte, receiver *ecdh.PrivateKey, authSecret []byte) []byte {
	t.Helper()
	salt := body[:16]
	if got := binary.BigEndian.Uint32(body[16:20]); got != 4096 {
		t.Fatalf("record size %d", got)
	}
	if body[20] != 65 {
		t.Fatalf("keyid length %d", body[20])
	}
	senderBytes := body[21:86]
	sender, err := ecdh.P256().NewPublicKey(senderBytes)
	if err != nil {
		t.Fatalf("sender public key: %v", err)
	}
	secret, err := receiver.ECDH(sender)
	if err != nil {
		t.Fatalf("ecdh: %v", err)
	}
	prkKey, err := hkdf.Extract(sha256.New, secret, authSecret)
	if err != nil {
		t.Fatal(err)
	}
	keyInfo := append(append([]byte("WebPush: info\x00"), receiver.PublicKey().Bytes()...), senderBytes...)
	ikm, err := hkdf.Expand(sha256.New, prkKey, string(keyInfo), 32)
	if err != nil {
		t.Fatal(err)
	}
	prk, err := hkdf.Extract(sha256.New, ikm, salt)
	if err != nil {
		t.Fatal(err)
	}
	cek, err := hkdf.Expand(sha256.New, prk, "Content-Encoding: aes128gcm\x00", 16)
	if err != nil {
		t.Fatal(err)
	}
	nonce, err := hkdf.Expand(sha256.New, prk, "Content-Encoding: nonce\x00", 12)
	if err != nil {
		t.Fatal(err)
	}
	block, err := aes.NewCipher(cek)
	if err != nil {
		t.Fatal(err)
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		t.Fatal(err)
	}
	padded, err := aead.Open(nil, nonce, body[86:], nil)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	if padded[len(padded)-1] != 0x02 {
		t.Fatalf("missing delimiter")
	}
	return padded[:len(padded)-1]
}

func newTestReceiver(t *testing.T) (*ecdh.PrivateKey, SubscriptionKeys) {
	t.Helper()
	receiver, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	auth := bytes.Repeat([]byte{7}, 16)
	return receiver, SubscriptionKeys{P256DH: receiver.PublicKey(), Auth: auth}
}

func TestEncryptRoundTrip(t *testing.T) {
	receiver, keys := newTestReceiver(t)
	plaintext := []byte(`{"title":"héllo","tag":"abc"}`)

	first, err := Encrypt(plaintext, keys)
	if err != nil {
		t.Fatal(err)
	}
	second, err := Encrypt(plaintext, keys)
	if err != nil {
		t.Fatal(err)
	}
	if got := decryptForTest(t, first, receiver, keys.Auth); !bytes.Equal(got, plaintext) {
		t.Fatalf("round trip got %q", got)
	}
	if bytes.Equal(first[:16], second[:16]) {
		t.Error("salt reused")
	}
	if bytes.Equal(first[21:86], second[21:86]) {
		t.Error("sender key reused")
	}
}

func TestEncryptWithRejectsInvalidInputs(t *testing.T) {
	_, keys := newTestReceiver(t)
	sender, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	salt := bytes.Repeat([]byte{1}, saltBytes)
	plaintext := []byte("hello")

	cases := []struct {
		name   string
		keys   SubscriptionKeys
		sender *ecdh.PrivateKey
		salt   []byte
	}{
		{"15 byte salt", keys, sender, salt[:saltBytes-1]},
		{"zero value subscription keys", SubscriptionKeys{}, sender, salt},
		{"nil sender", keys, nil, salt},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := encryptWith(plaintext, tc.keys, tc.sender, tc.salt); err == nil {
				t.Fatal("encryptWith accepted invalid inputs")
			}
		})
	}
}

func TestEncryptRejectsOversizedPlaintext(t *testing.T) {
	receiver, keys := newTestReceiver(t)

	exact := bytes.Repeat([]byte("a"), MaxPlaintextBytes)
	body, err := Encrypt(exact, keys)
	if err != nil {
		t.Fatal(err)
	}
	if len(body) != MaxBodyBytes {
		t.Fatalf("body %d bytes, want %d", len(body), MaxBodyBytes)
	}
	if got := decryptForTest(t, body, receiver, keys.Auth); !bytes.Equal(got, exact) {
		t.Error("boundary round trip mismatch")
	}

	_, err = Encrypt(bytes.Repeat([]byte("a"), MaxPlaintextBytes+1), keys)
	if !errors.Is(err, ErrPayloadTooLarge) {
		t.Fatalf("got %v, want ErrPayloadTooLarge", err)
	}
}
