package sink

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"regexp"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/golang-jwt/jwt/v5"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/message"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/transport"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/webpush"
)

const (
	testFCMEndpoint   = "https://fcm.googleapis.com/fcm/send/abc12345token"
	testAppleEndpoint = "https://web.push.apple.com/3/device/abc12345"
)

var webPushNow = time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)

// pushRecord is one request the fake push service received.
type pushRecord struct {
	method string
	url    string
	header http.Header
	body   []byte
}

// fakePushService is an HTTPDoer standing in for a push service: it records
// every request and answers with the configured status, headers and body.
type fakePushService struct {
	status          int
	responseHeaders map[string]string
	responseBody    string
	requests        []pushRecord
}

func (fake *fakePushService) Do(request *http.Request) (*http.Response, error) {
	body, _ := io.ReadAll(request.Body)
	fake.requests = append(fake.requests, pushRecord{
		method: request.Method, url: request.URL.String(), header: request.Header.Clone(), body: body,
	})
	response := &http.Response{
		StatusCode: fake.status,
		Header:     http.Header{},
		Body:       io.NopCloser(strings.NewReader(fake.responseBody)),
	}
	for name, value := range fake.responseHeaders {
		response.Header.Set(name, value)
	}
	return response, nil
}

// browserKeys is the test-side subscription: the browser's keypair and auth
// secret, able to decrypt what the sink sent.
type browserKeys struct {
	private *ecdh.PrivateKey
	auth    []byte
}

func newBrowserKeys(t *testing.T) browserKeys {
	t.Helper()
	private, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate browser key: %v", err)
	}
	auth := make([]byte, 16)
	if _, err := rand.Read(auth); err != nil {
		t.Fatalf("auth secret: %v", err)
	}
	return browserKeys{private: private, auth: auth}
}

func (browser browserKeys) p256dh() string {
	return base64.RawURLEncoding.EncodeToString(browser.private.PublicKey().Bytes())
}

func (browser browserKeys) authString() string {
	return base64.RawURLEncoding.EncodeToString(browser.auth)
}

// decrypt reverses RFC 8291 for one aes128gcm record, returning the plaintext.
func (browser browserKeys) decrypt(t *testing.T, body []byte) []byte {
	t.Helper()
	if len(body) < 21+65+16 {
		t.Fatalf("body too short: %d", len(body))
	}
	salt := body[:16]
	keyIDLength := int(body[20])
	senderBytes := body[21 : 21+keyIDLength]
	ciphertext := body[21+keyIDLength:]
	sender, err := ecdh.P256().NewPublicKey(senderBytes)
	if err != nil {
		t.Fatalf("sender key: %v", err)
	}
	secret, err := browser.private.ECDH(sender)
	if err != nil {
		t.Fatal(err)
	}
	prkKey, err := hkdf.Extract(sha256.New, secret, browser.auth)
	if err != nil {
		t.Fatal(err)
	}
	info := append(append([]byte("WebPush: info\x00"), browser.private.PublicKey().Bytes()...), senderBytes...)
	ikm, err := hkdf.Expand(sha256.New, prkKey, string(info), 32)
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
	padded, err := aead.Open(nil, nonce, ciphertext, nil)
	if err != nil {
		t.Fatalf("decrypt: %v", err)
	}
	if len(padded) == 0 || padded[len(padded)-1] != 0x02 {
		t.Fatalf("missing record delimiter")
	}
	return padded[:len(padded)-1]
}

func newTestVAPIDKeys(t *testing.T) *webpush.StaticVAPIDKeys {
	t.Helper()
	scalar, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	keys, err := webpush.NewVAPIDKeys(base64.RawURLEncoding.EncodeToString(scalar.Bytes()), "mailto:ops@example.test")
	if err != nil {
		t.Fatalf("NewVAPIDKeys: %v", err)
	}
	return keys
}

func webPushDestination(browser browserKeys, endpoint string) registry.ResolvedDestination {
	return registry.ResolvedDestination{
		ID:   7,
		Name: "browser",
		Type: "webpush",
		Secrets: map[string]string{
			webPushEndpointKey: endpoint,
			webPushP256DHKey:   browser.p256dh(),
			webPushAuthKey:     browser.authString(),
		},
	}
}

func webPushRequest(appID, key string, display *message.Display) Request {
	return Request{
		MessageID: "m1",
		Envelope:  message.Envelope{AppID: appID, IdempotencyKey: key, Display: display},
	}
}

func newTestWebPushSink(t *testing.T, fake *fakePushService, keys webpush.VAPIDKeys) *WebPushSink {
	t.Helper()
	sink := NewWebPushSink(fake, keys, nil)
	sink.now = func() time.Time { return webPushNow }
	return sink
}

func TestWebPushDeliverSendsRFC8030Request(t *testing.T) {
	browser := newBrowserKeys(t)
	keys := newTestVAPIDKeys(t)
	fake := &fakePushService{status: http.StatusCreated, responseBody: "created"}
	sink := newTestWebPushSink(t, fake, keys)

	outcome := sink.Deliver(context.Background(), webPushDestination(browser, testFCMEndpoint),
		webPushRequest("app1", "key1", &message.Display{Title: "Hi", Body: "There", URL: "https://example.test/x"}))

	if outcome.Err != nil || outcome.Gone || outcome.StatusCode != http.StatusCreated {
		t.Fatalf("outcome = %+v", outcome)
	}
	if outcome.ResponseSnippet != "created" {
		t.Fatalf("snippet = %q", outcome.ResponseSnippet)
	}
	if len(fake.requests) != 1 {
		t.Fatalf("requests = %d", len(fake.requests))
	}
	got := fake.requests[0]
	if got.method != http.MethodPost || got.url != testFCMEndpoint {
		t.Fatalf("method/url = %s %s", got.method, got.url)
	}
	for name, want := range map[string]string{
		"Ttl":              "86400",
		"Urgency":          "high",
		"Content-Encoding": "aes128gcm",
		"Content-Type":     "application/octet-stream",
		"User-Agent":       "4irl-delivery/1",
	} {
		if got.header.Get(name) != want {
			t.Errorf("header %s = %q, want %q", name, got.header.Get(name), want)
		}
	}

	authorization := got.header.Get("Authorization")
	rest := strings.TrimPrefix(authorization, "vapid t=")
	token, k, _ := strings.Cut(rest, ", k=")
	kBytes, err := base64.RawURLEncoding.DecodeString(k)
	if err != nil || !bytes.Equal(kBytes, keys.PublicKeyBytes()) {
		t.Fatalf("k mismatch: %v", err)
	}
	claims := jwt.MapClaims{}
	parser := jwt.NewParser(jwt.WithValidMethods([]string{"ES256"}), jwt.WithTimeFunc(func() time.Time { return webPushNow }))
	parsed, err := parser.ParseWithClaims(token, claims, func(*jwt.Token) (any, error) {
		return ecdsa.ParseUncompressedPublicKey(elliptic.P256(), kBytes)
	})
	if err != nil || !parsed.Valid {
		t.Fatalf("jwt verify: %v", err)
	}
	if claims["aud"] != "https://fcm.googleapis.com" || claims["sub"] != "mailto:ops@example.test" {
		t.Fatalf("aud/sub = %v / %v", claims["aud"], claims["sub"])
	}
	if exp, ok := claims["exp"].(float64); !ok || int64(exp) != webPushNow.Add(12*time.Hour).Unix() {
		t.Fatalf("exp = %v", claims["exp"])
	}

	var payload map[string]any
	if err := json.Unmarshal(browser.decrypt(t, got.body), &payload); err != nil {
		t.Fatal(err)
	}
	if payload["title"] != "Hi" || payload["body"] != "There" || payload["url"] != "https://example.test/x" {
		t.Fatalf("payload = %v", payload)
	}
}

var topicPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{32}$`)

func TestWebPushTopic(t *testing.T) {
	browser := newBrowserKeys(t)
	display := &message.Display{Title: "t"}

	send := func(appID, key string) string {
		fake := &fakePushService{status: http.StatusCreated}
		sink := newTestWebPushSink(t, fake, newTestVAPIDKeys(t))
		outcome := sink.Deliver(context.Background(), webPushDestination(browser, testFCMEndpoint), webPushRequest(appID, key, display))
		if outcome.Err != nil {
			t.Fatalf("deliver: %v", outcome.Err)
		}
		var payload struct {
			Tag string `json:"tag"`
		}
		if err := json.Unmarshal(browser.decrypt(t, fake.requests[0].body), &payload); err != nil {
			t.Fatal(err)
		}
		topic := fake.requests[0].header.Get("Topic")
		if payload.Tag != topic {
			t.Fatalf("tag %q != Topic %q", payload.Tag, topic)
		}
		return topic
	}

	short := send("app1", "k")
	long := send("app1", strings.Repeat("k", 200))
	for _, topic := range []string{short, long} {
		if !topicPattern.MatchString(topic) {
			t.Fatalf("topic %q does not match", topic)
		}
	}
	again := send("app1", "k")
	if again != short {
		t.Fatalf("same inputs gave %q and %q", short, again)
	}
	otherApp := send("app2", "k")
	otherKey := send("app1", "j")
	if otherApp == short || otherKey == short || otherApp == otherKey {
		t.Fatalf("topics collide: %q %q %q", short, otherApp, otherKey)
	}
}

func TestWebPushPayloadShape(t *testing.T) {
	const url = "https://example.test/go"
	cases := []struct {
		name     string
		endpoint string
		display  message.Display
		want     map[string]any
	}{
		{
			name: "classic full", endpoint: testFCMEndpoint,
			display: message.Display{Title: "T", Body: "B", URL: url},
			want:    map[string]any{"title": "T", "body": "B", "url": url},
		},
		{
			name: "classic omits empty", endpoint: testFCMEndpoint,
			display: message.Display{Body: "B"},
			want:    map[string]any{"body": "B"},
		},
		{
			name: "classic whitespace title omitted", endpoint: testFCMEndpoint,
			display: message.Display{Title: "   ", Body: "B", URL: url},
			want:    map[string]any{"body": "B", "url": url},
		},
		{
			name: "apple declarative", endpoint: testAppleEndpoint,
			display: message.Display{Title: "T", Body: "B", URL: url},
			want: map[string]any{"web_push": float64(8030), "notification": map[string]any{
				"title": "T", "body": "B", "navigate": url,
			}},
		},
		{
			name: "apple blank title uses body", endpoint: testAppleEndpoint,
			display: message.Display{Body: "B", URL: url},
			want: map[string]any{"web_push": float64(8030), "notification": map[string]any{
				"title": "B", "navigate": url,
			}},
		},
		{
			name: "apple whitespace title uses body", endpoint: testAppleEndpoint,
			display: message.Display{Title: "   ", Body: "B", URL: url},
			want: map[string]any{"web_push": float64(8030), "notification": map[string]any{
				"title": "B", "navigate": url,
			}},
		},
		{
			name: "apple without url is classic", endpoint: testAppleEndpoint,
			display: message.Display{Title: "T", Body: "B"},
			want:    map[string]any{"title": "T", "body": "B"},
		},
		{
			name: "uppercase apple host is declarative", endpoint: "https://WEB.PUSH.APPLE.COM/3/device/abc12345",
			display: message.Display{Title: "T", URL: url},
			want: map[string]any{"web_push": float64(8030), "notification": map[string]any{
				"title": "T", "navigate": url,
			}},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			browser := newBrowserKeys(t)
			fake := &fakePushService{status: http.StatusCreated}
			sink := newTestWebPushSink(t, fake, newTestVAPIDKeys(t))
			display := tc.display
			outcome := sink.Deliver(context.Background(), webPushDestination(browser, tc.endpoint), webPushRequest("app1", "key1", &display))
			if outcome.Err != nil {
				t.Fatalf("deliver: %v", outcome.Err)
			}
			var got map[string]any
			if err := json.Unmarshal(browser.decrypt(t, fake.requests[0].body), &got); err != nil {
				t.Fatal(err)
			}
			topic := fake.requests[0].header.Get("Topic")
			if notification, ok := tc.want["notification"].(map[string]any); ok {
				notification["tag"] = topic
			} else {
				tc.want["tag"] = topic
			}
			if wantJSON, _ := json.Marshal(tc.want); !jsonEqual(t, wantJSON, got) {
				gotJSON, _ := json.Marshal(got)
				t.Fatalf("payload = %s, want %s", gotJSON, wantJSON)
			}
		})
	}
}

func jsonEqual(t *testing.T, wantJSON []byte, got map[string]any) bool {
	t.Helper()
	var want map[string]any
	if err := json.Unmarshal(wantJSON, &want); err != nil {
		t.Fatal(err)
	}
	wantNormal, _ := json.Marshal(want)
	gotNormal, _ := json.Marshal(got)
	return string(wantNormal) == string(gotNormal)
}

// failingSigningKeys is a VAPIDKeys whose private key is on P-384, so ES256
// signing fails; the subject carries marker text that must never be reported.
type failingSigningKeys struct {
	private *ecdsa.PrivateKey
}

const failingKeysSubject = "mailto:secret-key-text@example.test"

func (keys failingSigningKeys) PrivateKey() *ecdsa.PrivateKey { return keys.private }
func (keys failingSigningKeys) PublicKeyBytes() []byte        { return []byte("secret-key-text") }
func (keys failingSigningKeys) Subject() string               { return failingKeysSubject }

func TestWebPushSigningFailureIsRefused(t *testing.T) {
	private, err := ecdsa.GenerateKey(elliptic.P384(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	fake := &fakePushService{status: http.StatusCreated}
	sink := newTestWebPushSink(t, fake, failingSigningKeys{private: private})

	outcome := sink.Deliver(context.Background(), webPushDestination(newBrowserKeys(t), testFCMEndpoint),
		webPushRequest("app1", "key1", &message.Display{Title: "Hi"}))

	if !errors.Is(outcome.Err, ErrInvalidDelivery) {
		t.Fatalf("err = %v, want ErrInvalidDelivery", outcome.Err)
	}
	if len(fake.requests) != 0 {
		t.Fatalf("request was sent: %d", len(fake.requests))
	}
	if want := ErrInvalidDelivery.Error() + ": " + reasonSigningFailed; outcome.Err.Error() != want {
		t.Fatalf("err text = %q, want %q", outcome.Err.Error(), want)
	}
	if strings.Contains(outcome.Err.Error(), "secret-key-text") {
		t.Fatalf("refusal leaks key text: %v", outcome.Err)
	}
}

func TestReadRedactedSnippetSanitizes(t *testing.T) {
	t.Run("multibyte body longer than the cap stays valid and capped", func(t *testing.T) {
		snippet := readRedactedSnippet(strings.NewReader(strings.Repeat("é😀", 2000)), nil)
		if !utf8.ValidString(snippet) || len(snippet) > transport.MaxResponseSnippetBytes || snippet == "" {
			t.Fatalf("snippet valid=%v len=%d", utf8.ValidString(snippet), len(snippet))
		}
	})

	t.Run("invalid bytes and NULs are removed", func(t *testing.T) {
		snippet := readRedactedSnippet(strings.NewReader("ab\xff\x00cd\xc3"), nil)
		if snippet != "abcd" {
			t.Fatalf("snippet = %q, want %q", snippet, "abcd")
		}
	})

	t.Run("needle straddling the cap leaves no prefix", func(t *testing.T) {
		needle := "SECRETTOKEN123"
		body := strings.Repeat("x", transport.MaxResponseSnippetBytes-4) + needle
		snippet := readRedactedSnippet(strings.NewReader(body), []string{needle})
		if strings.Contains(snippet, "SECR") || len(snippet) > transport.MaxResponseSnippetBytes {
			t.Fatalf("snippet tail = %q len=%d", snippet[len(snippet)-20:], len(snippet))
		}
	})
}

func TestBuildWebPushPayloadTrimBranches(t *testing.T) {
	const topic = "topic12345678901234567890123456789012"

	t.Run("classic drops body and trims title with ellipsis", func(t *testing.T) {
		title := strings.Repeat("T", 10)
		payload, fits := buildWebPushPayload(
			&message.Display{Title: title, Body: "Body", URL: strings.Repeat("u", 3920)}, false, topic)
		if !fits || !payload.trimmed || len(payload.body) > webpush.MaxPlaintextBytes {
			t.Fatalf("fits=%v trimmed=%v len=%d", fits, payload.trimmed, len(payload.body))
		}
		var got struct{ Title, Body, URL string }
		if err := json.Unmarshal(payload.body, &got); err != nil {
			t.Fatal(err)
		}
		if got.Body != "" || len(got.URL) != 3920 || !strings.HasSuffix(got.Title, "…") || len(got.Title) >= len(title) {
			t.Fatalf("title=%q body=%q urlLen=%d", got.Title, got.Body, len(got.URL))
		}
	})

	t.Run("apple blank title with huge body trims the promoted title", func(t *testing.T) {
		payload, fits := buildWebPushPayload(
			&message.Display{Body: strings.Repeat("é😀", 5000), URL: "https://example.test/x"}, true, topic)
		if !fits || !payload.trimmed || payload.kind != webPushKindDeclarative {
			t.Fatalf("fits=%v trimmed=%v kind=%s", fits, payload.trimmed, payload.kind)
		}
		var got struct {
			Notification struct{ Title, Body string } `json:"notification"`
		}
		if err := json.Unmarshal(payload.body, &got); err != nil {
			t.Fatal(err)
		}
		if len(payload.body) > webpush.MaxPlaintextBytes || !utf8.Valid(payload.body) ||
			!strings.HasSuffix(got.Notification.Title, "…") || got.Notification.Body != "" {
			t.Fatalf("len=%d title suffix ok=%v body=%q", len(payload.body),
				strings.HasSuffix(got.Notification.Title, "…"), got.Notification.Body)
		}
	})

	t.Run("html characters are not escaped in the plaintext", func(t *testing.T) {
		browser := newBrowserKeys(t)
		fake := &fakePushService{status: http.StatusCreated}
		sink := newTestWebPushSink(t, fake, newTestVAPIDKeys(t))
		outcome := sink.Deliver(context.Background(), webPushDestination(browser, testFCMEndpoint),
			webPushRequest("app1", "key1", &message.Display{Title: "a<&>b", Body: "<c>&"}))
		if outcome.Err != nil {
			t.Fatalf("deliver: %v", outcome.Err)
		}
		plaintext := string(browser.decrypt(t, fake.requests[0].body))
		if !strings.Contains(plaintext, "a<&>b") || !strings.Contains(plaintext, "<c>&") || strings.Contains(plaintext, `\u00`) {
			t.Fatalf("plaintext = %s", plaintext)
		}
	})
}

func TestWebPushTrimsOversizedPayload(t *testing.T) {
	browser := newBrowserKeys(t)
	const url = "https://example.test/keep"

	deliver := func(display *message.Display) (*fakePushService, Outcome) {
		fake := &fakePushService{status: http.StatusCreated}
		sink := newTestWebPushSink(t, fake, newTestVAPIDKeys(t))
		return fake, sink.Deliver(context.Background(), webPushDestination(browser, testFCMEndpoint), webPushRequest("app1", "key1", display))
	}
	type classic struct {
		Title string `json:"title"`
		Body  string `json:"body"`
		URL   string `json:"url"`
		Tag   string `json:"tag"`
	}
	decode := func(fake *fakePushService) (classic, []byte) {
		plaintext := browser.decrypt(t, fake.requests[0].body)
		var payload classic
		if err := json.Unmarshal(plaintext, &payload); err != nil {
			t.Fatal(err)
		}
		return payload, plaintext
	}

	t.Run("oversized body is trimmed", func(t *testing.T) {
		body := strings.Repeat("é😀", 5000)
		if utf8.RuneCountInString(body) != 10000 {
			t.Fatal("test body size")
		}
		fake, outcome := deliver(&message.Display{Title: "Title", Body: body, URL: url})
		if outcome.Err != nil {
			t.Fatalf("deliver: %v", outcome.Err)
		}
		payload, plaintext := decode(fake)
		if len(plaintext) > webpush.MaxPlaintextBytes || !utf8.Valid(plaintext) {
			t.Fatalf("plaintext len=%d valid=%v", len(plaintext), utf8.Valid(plaintext))
		}
		if !strings.HasSuffix(payload.Body, "…") || payload.Title != "Title" || payload.URL != url || payload.Tag == "" {
			t.Fatalf("payload = %+v", payload)
		}
		if len(fake.requests[0].body) > webpush.MaxBodyBytes {
			t.Fatalf("encrypted body is %d bytes", len(fake.requests[0].body))
		}
		if !strings.HasPrefix(body, strings.TrimSuffix(payload.Body, "…")) || len(plaintext) < webpush.MaxPlaintextBytes-8 {
			t.Fatalf("body was over-trimmed: %d runes, plaintext %d bytes", utf8.RuneCountInString(payload.Body), len(plaintext))
		}
	})

	t.Run("oversized title only is trimmed", func(t *testing.T) {
		fake, outcome := deliver(&message.Display{Title: strings.Repeat("😀", 5000), URL: url})
		if outcome.Err != nil {
			t.Fatalf("deliver: %v", outcome.Err)
		}
		payload, plaintext := decode(fake)
		if len(plaintext) > webpush.MaxPlaintextBytes || !utf8.Valid(plaintext) || !strings.HasSuffix(payload.Title, "…") || payload.URL != url {
			t.Fatalf("payload = %+v len=%d", payload, len(plaintext))
		}
	})

	t.Run("fitting payload is unchanged", func(t *testing.T) {
		fake, outcome := deliver(&message.Display{Title: "T", Body: "short body", URL: url})
		if outcome.Err != nil {
			t.Fatalf("deliver: %v", outcome.Err)
		}
		payload, plaintext := decode(fake)
		want := `{"title":"T","body":"short body","url":"` + url + `","tag":"` + fake.requests[0].header.Get("Topic") + `"}`
		if string(plaintext) != want || payload.Body != "short body" {
			t.Fatalf("plaintext = %s, want %s", plaintext, want)
		}
	})

	t.Run("large url squeezes body and title to the marker", func(t *testing.T) {
		fake, outcome := deliver(&message.Display{Title: "Title", Body: "Body text", URL: strings.Repeat("u", 3920)})
		if outcome.Err != nil {
			t.Fatalf("deliver: %v", outcome.Err)
		}
		payload, plaintext := decode(fake)
		if len(plaintext) > webpush.MaxPlaintextBytes || len(payload.URL) != 3920 || payload.Tag == "" {
			t.Fatalf("payload = %+v len=%d", payload, len(plaintext))
		}
		// With a 3920-byte URL only the title fits: the body is dropped, the title kept.
		if payload.Body != "" || payload.Title != "Title" {
			t.Fatalf("title=%q body=%q, want title kept and body dropped", payload.Title, payload.Body)
		}
	})

	t.Run("apple declarative oversized body is trimmed", func(t *testing.T) {
		fake := &fakePushService{status: http.StatusCreated}
		sink := newTestWebPushSink(t, fake, newTestVAPIDKeys(t))
		original := strings.Repeat("é😀", 5000)
		outcome := sink.Deliver(context.Background(), webPushDestination(browser, testAppleEndpoint),
			webPushRequest("app1", "key1", &message.Display{Title: "Title", Body: original, URL: url}))
		if outcome.Err != nil {
			t.Fatalf("deliver: %v", outcome.Err)
		}
		plaintext := browser.decrypt(t, fake.requests[0].body)
		var raw struct {
			WebPush      int `json:"web_push"`
			Notification struct {
				Title    string `json:"title"`
				Body     string `json:"body"`
				Navigate string `json:"navigate"`
				Tag      string `json:"tag"`
			} `json:"notification"`
		}
		if err := json.Unmarshal(plaintext, &raw); err != nil {
			t.Fatal(err)
		}
		notification := raw.Notification
		if raw.WebPush != 8030 || notification.Title != "Title" || notification.Navigate != url || notification.Tag == "" {
			t.Fatalf("payload = %s", plaintext[:200])
		}
		if len(plaintext) > webpush.MaxPlaintextBytes || !utf8.Valid(plaintext) || !strings.HasSuffix(notification.Body, "…") {
			t.Fatalf("len=%d body suffix ok=%v", len(plaintext), strings.HasSuffix(notification.Body, "…"))
		}
	})

	t.Run("nothing fits is refused", func(t *testing.T) {
		fake, outcome := deliver(&message.Display{Title: "T", Body: "B", URL: strings.Repeat("u", 4000)})
		if !errors.Is(outcome.Err, ErrInvalidDelivery) {
			t.Fatalf("err = %v, want ErrInvalidDelivery", outcome.Err)
		}
		if len(fake.requests) != 0 {
			t.Fatalf("request was sent: %d", len(fake.requests))
		}
	})
}
