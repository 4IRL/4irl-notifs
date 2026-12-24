package webpush

import (
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"strings"
	"testing"
)

func TestParseSubscriptionKeys(t *testing.T) {
	t.Parallel()
	priv, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	point := priv.PublicKey().Bytes()
	auth := make([]byte, 16)
	if _, err := rand.Read(auth); err != nil {
		t.Fatal(err)
	}
	enc := base64.RawURLEncoding
	b64 := func(b []byte) string { return enc.EncodeToString(b) }

	offCurve := make([]byte, 65)
	offCurve[0] = 4
	offCurve[1] = 1
	offCurve[33] = 2

	t.Run("valid unpadded", func(t *testing.T) {
		t.Parallel()
		got, err := ParseSubscriptionKeys(b64(point), b64(auth))
		if err != nil {
			t.Fatal(err)
		}
		if !got.P256DH.Equal(priv.PublicKey()) || string(got.Auth) != string(auth) {
			t.Fatal("parsed keys differ from input")
		}
	})
	t.Run("valid padded", func(t *testing.T) {
		t.Parallel()
		got, err := ParseSubscriptionKeys(base64.URLEncoding.EncodeToString(point), base64.URLEncoding.EncodeToString(auth))
		if err != nil {
			t.Fatal(err)
		}
		if !got.P256DH.Equal(priv.PublicKey()) {
			t.Fatal("parsed key differs from input")
		}
	})

	bad := []struct {
		name, p256dh, auth string
	}{
		{"64 byte p256dh", b64(point[:64]), b64(auth)},
		{"33 byte compressed p256dh", b64(point[:33]), b64(auth)},
		{"off curve point", b64(offCurve), b64(auth)},
		{"auth 15 bytes", b64(point), b64(auth[:15])},
		{"auth 17 bytes", b64(point), b64(append(append([]byte{}, auth...), 0))},
		{"non base64url p256dh", "not+base64/url!", b64(auth)},
		{"non base64url auth", b64(point), "not+base64/url!"},
		{"empty p256dh", "", b64(auth)},
		{"empty auth", b64(point), ""},
		{"both empty", "", ""},
		{"auth 1 byte", b64(point), b64(auth[:1])},
		{"auth 32 bytes", b64(point), b64(make([]byte, 32))},
		{"std alphabet auth", b64(point), base64.RawStdEncoding.EncodeToString([]byte{0xfb, 0xff, 0xfe, 0xfb, 0xff, 0xfe, 0xfb, 0xff, 0xfe, 0xfb, 0xff, 0xfe, 0xfb, 0xff, 0xfe, 0xfb})},
		{"excess padding", b64(point), b64(auth) + "===="},
		{"embedded newline", b64(point), b64(auth)[:8] + "\n" + b64(auth)[8:]},
		{"uncompressed marker wrong", b64(append([]byte{2}, point[1:]...)), b64(auth)},
		{"all zero point", b64(make([]byte, 65)), b64(auth)},
		// 16 zero bytes encode as 22 "A"; a final "B" sets non-zero trailing bits.
		{"non-zero trailing bits auth", b64(point), strings.Repeat("A", 21) + "B"},
	}
	for _, tc := range bad {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			_, err := ParseSubscriptionKeys(tc.p256dh, tc.auth)
			if !errors.Is(err, ErrInvalidSubscriptionKeys) {
				t.Fatalf("err = %v, want ErrInvalidSubscriptionKeys", err)
			}
			for _, in := range []string{tc.p256dh, tc.auth} {
				if in != "" && strings.Contains(err.Error(), in) {
					t.Fatalf("error text contains input %q", in)
				}
			}
		})
	}
}
