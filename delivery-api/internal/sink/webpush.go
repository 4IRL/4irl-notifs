package sink

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"path"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/message"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/transport"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/webpush"
)

const (
	webPushEndpointKey = "endpoint"
	webPushP256DHKey   = "p256dh"
	webPushAuthKey     = "auth"

	webPushTTL                = "86400"
	webPushTopicSourceBytes   = 24
	webPushDeclarativeVersion = 8030
	webPushKindClassic        = "classic"
	webPushKindDeclarative    = "declarative"
)

// webPushMinPartNeedle is the shortest path, request URI, last path segment or
// query value that becomes a redaction needle: shorter ones (a Windows "w"
// segment) would mask ordinary text.
const webPushMinPartNeedle = 8

// Fixed refusal reasons: they are logged and returned, so they never quote the
// endpoint, the keys or the JWT.
const (
	reasonMissingSecret   = "a required destination secret is missing"
	reasonBadEndpoint     = "the endpoint is not an allowed push service endpoint"
	reasonBadKeys         = "the subscription keys are invalid"
	reasonNoText          = "the message has no renderable text"
	reasonBadIdempotency  = "the idempotency key is invalid"
	reasonPayloadTooLarge = "payload does not fit in one push message"
	reasonEncryptFailed   = "encrypting the payload failed"
	reasonSigningFailed   = "signing the VAPID token failed"
	reasonSignRefused     = "the VAPID authorization could not be built"
	reasonRequestFailed   = "the push request could not be built"
)

// HTTPDoer sends one HTTP request. *http.Client satisfies it. The injected
// client must refuse redirects and non-public addresses (the shared guarded
// transport client does), so the endpoint allowlist is not the only SSRF defense.
type HTTPDoer interface {
	Do(*http.Request) (*http.Response, error)
}

// WebPushSink delivers a message to one browser push subscription (RFC 8030
// request, RFC 8291 encryption, RFC 8292 VAPID). It is not wired into the hub yet.
type WebPushSink struct {
	client HTTPDoer
	keys   webpush.VAPIDKeys
	logger *slog.Logger
	now    func() time.Time
}

var _ Sink = (*WebPushSink)(nil)

// NewWebPushSink builds a WebPushSink that sends through client and signs with keys.
// It panics on a nil client or keys; a nil logger falls back to slog.Default().
// The client must refuse redirects and non-public addresses (use the shared
// guarded transport client): the endpoint allowlist alone is not the SSRF defense.
func NewWebPushSink(client HTTPDoer, keys webpush.VAPIDKeys, logger *slog.Logger) *WebPushSink {
	if client == nil {
		panic("sink: NewWebPushSink requires a non-nil client")
	}
	if keys == nil {
		panic("sink: NewWebPushSink requires non-nil VAPID keys")
	}
	if logger == nil {
		logger = slog.Default()
	}
	return &WebPushSink{client: client, keys: keys, logger: logger, now: time.Now}
}

// Deliver sends the envelope's display as one encrypted push message. It
// validates in this order: idempotency key, display, destination secrets,
// endpoint allowlist, subscription keys, payload, encryption, signing, send.
// Every unbuildable delivery is refused as ErrInvalidDelivery with no request.
//
// Status mapping (dispatch.Classify does the classifying; the sink only sets
// Gone): 404 and 410 are Gone; Retry-After is parsed on every response; every
// other status passes through bare, and Classify fails closed on the unlisted
// ones (400, 401, 403, 413, 415, 302 are terminal without disabling the
// destination; 408, 429 and 5xx retry).
func (sink *WebPushSink) Deliver(
	ctx context.Context, destination registry.ResolvedDestination, request Request,
) Outcome {
	envelope := request.Envelope
	if message.ValidateIdempotencyKey(envelope.IdempotencyKey) != nil {
		return sink.refuse(destination.ID, reasonBadIdempotency)
	}
	if !envelope.Display.HasRenderableText() {
		return sink.refuse(destination.ID, reasonNoText)
	}
	endpoint := destination.Secrets[webPushEndpointKey]
	p256dh := destination.Secrets[webPushP256DHKey]
	auth := destination.Secrets[webPushAuthKey]
	if endpoint == "" || p256dh == "" || auth == "" {
		return sink.refuse(destination.ID, reasonMissingSecret)
	}
	if webpush.CheckEndpoint(endpoint) != nil {
		return sink.refuse(destination.ID, reasonBadEndpoint)
	}
	parsed, parseErr := url.Parse(endpoint)
	if parseErr != nil {
		return sink.refuse(destination.ID, reasonBadEndpoint)
	}
	subscription, keyErr := webpush.ParseSubscriptionKeys(p256dh, auth)
	if keyErr != nil {
		return sink.refuse(destination.ID, reasonBadKeys)
	}

	topic := webPushTopic(envelope.AppID, envelope.IdempotencyKey)
	payload, fits := buildWebPushPayload(envelope.Display, webpush.IsApplePushHost(parsed.Hostname()), topic)
	if !fits {
		return sink.refuse(destination.ID, reasonPayloadTooLarge)
	}
	body, encryptErr := webpush.Encrypt(payload.body, subscription)
	if encryptErr != nil {
		if errors.Is(encryptErr, webpush.ErrPayloadTooLarge) {
			return sink.refuse(destination.ID, reasonPayloadTooLarge)
		}
		return sink.refuse(destination.ID, reasonEncryptFailed)
	}
	authorization, signErr := webpush.AuthorizationHeader(sink.keys, endpoint, sink.now())
	if signErr != nil {
		if errors.Is(signErr, webpush.ErrSigningFailed) {
			return sink.refuse(destination.ID, reasonSigningFailed)
		}
		return sink.refuse(destination.ID, reasonSignRefused)
	}
	httpRequest, requestErr := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if requestErr != nil {
		return sink.refuse(destination.ID, reasonRequestFailed)
	}
	httpRequest.Header.Set("TTL", webPushTTL)
	httpRequest.Header.Set("Urgency", "high")
	httpRequest.Header.Set("Topic", topic)
	httpRequest.Header.Set("Content-Encoding", "aes128gcm")
	httpRequest.Header.Set("Content-Type", "application/octet-stream")
	httpRequest.Header.Set("Authorization", authorization)
	httpRequest.Header.Set("User-Agent", userAgent)

	needles := webPushRedactionNeedles(endpoint, parsed, p256dh, auth, authorization)
	started := time.Now()
	response, doErr := sink.client.Do(httpRequest)
	if doErr == nil && response == nil {
		doErr = errors.New("push client returned no response")
	}
	if doErr != nil {
		failure := newWebPushRequestError(doErr, needles, parsed.Hostname())
		sink.logAttempt(destination.ID, payload, 0, started, failure.Error())
		return Outcome{Err: failure}
	}
	defer func() { _ = response.Body.Close() }()
	snippet := readRedactedSnippet(response.Body, needles)
	sink.logAttempt(destination.ID, payload, response.StatusCode, started, "")
	return Outcome{
		StatusCode:      response.StatusCode,
		RetryAfter:      parseRetryAfter(response.Header.Get("Retry-After"), sink.now()),
		ResponseSnippet: snippet,
		Gone:            response.StatusCode == http.StatusNotFound || response.StatusCode == http.StatusGone,
	}
}

// refuse logs and returns an unbuildable-delivery outcome. reason is fixed text.
func (sink *WebPushSink) refuse(destinationID int64, reason string) Outcome {
	sink.logger.Warn("webpush delivery not built", "destination_id", destinationID, "reason", reason)
	return Outcome{Err: fmt.Errorf("%w: %s", ErrInvalidDelivery, reason)}
}

// logAttempt writes the one Info line for an attempt that reached the network.
// failure is the already-scrubbed error text, empty when a response arrived.
func (sink *WebPushSink) logAttempt(
	destinationID int64, payload webPushPayload, status int, started time.Time, failure string,
) {
	attributes := []any{
		"destination_id", destinationID,
		"payload", payload.kind,
		"trimmed", payload.trimmed,
		"status", status,
		"duration_ms", time.Since(started).Milliseconds(),
	}
	if failure != "" {
		attributes = append(attributes, "error", failure)
	}
	sink.logger.Info("webpush delivery", attributes...)
}

// newWebPushRequestError is newRequestError with the redaction order the
// endpoint needs: the needles scrub the cause text first (the full endpoint and
// host would otherwise be half-masked into remnants), then the hostname mask
// and prefix apply. The original cause is kept for errors.Is and
// transport.IsBlocked; it is never logged or formatted.
func newWebPushRequestError(cause error, needles []string, hostname string) *requestError {
	text := redactCaseInsensitive(addressFreeText(cause), needles)
	if hostname != "" {
		hostPattern := regexp.MustCompile("(?i)" + regexp.QuoteMeta(hostname))
		text = hostPattern.ReplaceAllLiteralString(text, hostMarker)
	}
	return &requestError{message: "webpush request failed: " + text, cause: cause}
}

// redactCaseInsensitive replaces every case-insensitive occurrence of any
// needle (longest first, as webPushRedactionNeedles returns them) with the
// redaction marker, so an upper-cased host or endpoint echo is still scrubbed.
func redactCaseInsensitive(text string, needles []string) string {
	if len(needles) == 0 {
		return text
	}
	quoted := make([]string, len(needles))
	for index, needle := range needles {
		quoted[index] = regexp.QuoteMeta(needle)
	}
	pattern := regexp.MustCompile("(?i)" + strings.Join(quoted, "|"))
	return pattern.ReplaceAllLiteralString(text, redactedMarker)
}

// webPushSnippetWindowBytes is how much of a response body is read before
// redaction: several KiB, far wider than the snippet cap and any needle.
const webPushSnippetWindowBytes = 8 * 1024

// webPushTruncationMarker is the ellipsis appended to a trimmed title or body.
const webPushTruncationMarker = "…"

// readRedactedSnippet reads a fixed bounded window of the response body
// (webPushSnippetWindowBytes), redacts it, then caps it to the snippet cap.
// Redacting before the cap means a secret straddling the cap boundary cannot
// leave a partial prefix behind.
func readRedactedSnippet(body io.Reader, needles []string) string {
	data, _ := io.ReadAll(io.LimitReader(body, webPushSnippetWindowBytes))
	text := strings.ReplaceAll(strings.ToValidUTF8(string(data), ""), "\x00", "")
	text = redactCaseInsensitive(text, needles)
	if len(text) <= transport.MaxResponseSnippetBytes {
		return text
	}
	cut := transport.MaxResponseSnippetBytes
	for cut > 0 && !utf8.RuneStart(text[cut]) {
		cut--
	}
	return text[:cut]
}

// webPushTopic is the RFC 8030 Topic: 32 base64url characters derived from the
// app and idempotency key, so a redelivery replaces its earlier push. It is
// also the notification tag.
func webPushTopic(appID, idempotencyKey string) string {
	sum := sha256.Sum256([]byte(appID + "\n" + idempotencyKey))
	return base64.RawURLEncoding.EncodeToString(sum[:webPushTopicSourceBytes])
}

// webPushPayload is the plaintext to encrypt plus what the delivery log reports.
type webPushPayload struct {
	body    []byte
	kind    string
	trimmed bool
}

type webPushClassic struct {
	Title string `json:"title,omitempty"`
	Body  string `json:"body,omitempty"`
	URL   string `json:"url,omitempty"`
	Tag   string `json:"tag"`
}

type webPushNotification struct {
	Title    string `json:"title"`
	Body     string `json:"body,omitempty"`
	Navigate string `json:"navigate"`
	Tag      string `json:"tag"`
}

type webPushDeclarative struct {
	WebPush      int                 `json:"web_push"`
	Notification webPushNotification `json:"notification"`
}

// buildWebPushPayload renders display for one subscription, trimming the body
// and then the title (on rune boundaries, with an ellipsis) until the plaintext
// fits one record. The URL and tag are never trimmed. It reports false when
// nothing fits.
func buildWebPushPayload(display *message.Display, apple bool, topic string) (webPushPayload, bool) {
	title, body := display.Title, display.Body
	if strings.TrimSpace(title) == "" {
		title = ""
	}
	if strings.TrimSpace(body) == "" {
		body = ""
	}
	declarative := apple && display.URL != ""
	kind := webPushKindClassic
	if declarative {
		kind = webPushKindDeclarative
		if title == "" {
			title, body = body, ""
		}
	}
	marshal := func(title, body string) []byte {
		var value any = webPushClassic{Title: title, Body: body, URL: display.URL, Tag: topic}
		if declarative {
			value = webPushDeclarative{
				WebPush: webPushDeclarativeVersion,
				Notification: webPushNotification{
					Title: title, Body: body, Navigate: display.URL, Tag: topic,
				},
			}
		}
		return marshalNoHTMLEscape(value)
	}
	fitsWith := func(title, body string) bool { return len(marshal(title, body)) <= webpush.MaxPlaintextBytes }

	if fitsWith(title, body) {
		return webPushPayload{body: marshal(title, body), kind: kind}, true
	}
	if body != "" {
		if trimmed, ok := trimToFit(body, func(candidate string) bool { return fitsWith(title, candidate) }); ok {
			return webPushPayload{body: marshal(title, trimmed), kind: kind, trimmed: true}, true
		}
		body = ""
		if fitsWith(title, body) {
			return webPushPayload{body: marshal(title, body), kind: kind, trimmed: true}, true
		}
	}
	if title != "" {
		if trimmed, ok := trimToFit(title, func(candidate string) bool { return fitsWith(candidate, body) }); ok {
			return webPushPayload{body: marshal(trimmed, body), kind: kind, trimmed: true}, true
		}
	}
	return webPushPayload{}, false
}

// trimToFit returns the longest rune prefix of text, followed by the ellipsis
// marker, for which fits is true, and false when even the marker alone does not
// fit. fits must be monotonic: a shorter prefix never fits less.
func trimToFit(text string, fits func(string) bool) (string, bool) {
	runes := []rune(text)
	candidate := func(count int) string { return string(runes[:count]) + webPushTruncationMarker }
	if !fits(candidate(0)) {
		return "", false
	}
	low, high := 0, len(runes)-1
	for low < high {
		middle := (low + high + 1) / 2
		if fits(candidate(middle)) {
			low = middle
		} else {
			high = middle - 1
		}
	}
	return candidate(low), true
}

// marshalNoHTMLEscape marshals value as JSON without escaping <, > and &, which
// would otherwise inflate the payload.
func marshalNoHTMLEscape(value any) []byte {
	var buffer bytes.Buffer
	encoder := json.NewEncoder(&buffer)
	encoder.SetEscapeHTML(false)
	// Every value here is a struct of strings and an int, which cannot fail.
	_ = encoder.Encode(value)
	return bytes.TrimSuffix(buffer.Bytes(), []byte("\n"))
}

// webPushRedactionNeedles lists every string that must never reach an error,
// snippet or log line, longest first. A push endpoint carries its capability
// token in the path or query, so beyond the endpoint and host it covers the
// raw query, the subscription keys, the Authorization value and the bare JWT.
// The path, request URI, last path segment and each query value join only at
// 8 or more characters (a Windows "/w/" would otherwise mask every "w"). The
// empty string, "/" and "." are always skipped.
func webPushRedactionNeedles(endpoint string, parsed *url.URL, p256dh, auth, authorization string) []string {
	candidates := []string{
		endpoint, parsed.Host, parsed.Hostname(), parsed.RawQuery, p256dh, auth, authorization,
	}
	if bareJWT, ok := webPushBareJWT(authorization); ok {
		candidates = append(candidates, bareJWT)
	}
	// Decoded and percent-encoded forms both: a push service may echo either.
	parts := []string{
		parsed.Path, parsed.EscapedPath(), parsed.RequestURI(), path.Base(parsed.Path), path.Base(parsed.EscapedPath()),
	}
	for _, values := range parsed.Query() {
		parts = append(parts, values...)
	}
	for _, pair := range strings.Split(parsed.RawQuery, "&") {
		if _, rawValue, found := strings.Cut(pair, "="); found {
			parts = append(parts, rawValue)
		}
	}
	for _, part := range parts {
		if len(part) >= webPushMinPartNeedle {
			candidates = append(candidates, part)
		}
	}
	needles := make([]string, 0, len(candidates))
	for _, candidate := range candidates {
		if candidate == "" || candidate == "/" || candidate == "." || slices.Contains(needles, candidate) {
			continue
		}
		needles = append(needles, candidate)
	}
	slices.SortStableFunc(needles, func(left, right string) int { return len(right) - len(left) })
	return needles
}

// webPushBareJWT extracts the JWT from "vapid t=<jwt>, k=<key>".
func webPushBareJWT(authorization string) (string, bool) {
	rest, ok := strings.CutPrefix(authorization, "vapid t=")
	if !ok {
		return "", false
	}
	token, _, _ := strings.Cut(rest, ", k=")
	return token, token != ""
}
