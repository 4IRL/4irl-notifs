package sink

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/message"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/transport"
)

const (
	// Realistic tokens of 8 or more characters: shorter segments are deliberately
	// not scrubbed.
	policyPathToken  = "pathTokenABCDEF1234"
	policyQueryToken = "queryTokenXYZ98765"
	policyEndpoint   = "https://fcm.googleapis.com/fcm/send/" + policyPathToken + "?tk=" + policyQueryToken
)

// doerFunc adapts a function to HTTPDoer.
type doerFunc func(*http.Request) (*http.Response, error)

func (fn doerFunc) Do(request *http.Request) (*http.Response, error) { return fn(request) }

func responseWith(status int, body string, headers map[string]string) *http.Response {
	response := &http.Response{
		StatusCode: status,
		Header:     http.Header{},
		Body:       io.NopCloser(strings.NewReader(body)),
	}
	for name, value := range headers {
		response.Header.Set(name, value)
	}
	return response
}

func policySink(t *testing.T, doer HTTPDoer, logger *slog.Logger) *WebPushSink {
	t.Helper()
	sink := NewWebPushSink(doer, newTestVAPIDKeys(t), logger)
	sink.now = func() time.Time { return webPushNow }
	return sink
}

func deliverDefault(sink *WebPushSink, browser browserKeys, endpoint string) Outcome {
	return sink.Deliver(context.Background(), webPushDestination(browser, endpoint),
		webPushRequest("app1", "key1", &message.Display{Title: "Hi", Body: "There"}))
}

// TestWebPushStatusMapping asserts the Outcome fields only (dispatch imports sink,
// so Classify cannot be called here). Classify maps: 2xx success; Gone (404, 410)
// disables the destination; 429, 408 and 5xx are retryable; everything else,
// including 400, 401, 403, 413, 415 and 302, is terminal without disabling.
func TestWebPushStatusMapping(t *testing.T) {
	retry := func(seconds int) *time.Duration {
		duration := time.Duration(seconds) * time.Second
		return &duration
	}
	cases := []struct {
		name      string
		status    int
		headers   map[string]string
		wantGone  bool
		wantRetry *time.Duration
	}{
		{name: "201", status: 201},
		{name: "202", status: 202},
		{name: "404 gone", status: 404, wantGone: true},
		{name: "410 gone", status: 410, wantGone: true},
		{name: "400", status: 400},
		{name: "401", status: 401},
		{name: "403", status: 403},
		{name: "413", status: 413},
		{name: "429 retry-after", status: 429, headers: map[string]string{"Retry-After": "120"}, wantRetry: retry(120)},
		{name: "503 retry-after", status: 503, headers: map[string]string{"Retry-After": "30"}, wantRetry: retry(30)},
		{name: "500", status: 500},
		{name: "503", status: 503},
		{name: "408", status: 408},
		{name: "415 catch-all", status: 415},
		{name: "302 catch-all", status: 302},
	}
	browser := newBrowserKeys(t)
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fake := &fakePushService{status: tc.status, responseHeaders: tc.headers}
			outcome := deliverDefault(policySink(t, fake, nil), browser, testFCMEndpoint)
			if outcome.Err != nil || outcome.StatusCode != tc.status || outcome.Gone != tc.wantGone {
				t.Fatalf("outcome = %+v", outcome)
			}
			switch {
			case tc.wantRetry == nil && outcome.RetryAfter != nil:
				t.Fatalf("RetryAfter = %v, want nil", *outcome.RetryAfter)
			case tc.wantRetry != nil && (outcome.RetryAfter == nil || *outcome.RetryAfter != *tc.wantRetry):
				t.Fatalf("RetryAfter = %v, want %v", outcome.RetryAfter, *tc.wantRetry)
			}
		})
	}
}

func TestWebPushRefusesUnbuildable(t *testing.T) {
	browser := newBrowserKeys(t)
	good := &message.Display{Title: "Hi"}
	cases := []struct {
		name     string
		mutate   func(*registry.ResolvedDestination)
		display  *message.Display
		idemKey  string
		endpoint string

		nilDisplay bool
	}{
		{name: "missing endpoint", mutate: func(d *registry.ResolvedDestination) { delete(d.Secrets, webPushEndpointKey) }},
		{name: "empty endpoint", mutate: func(d *registry.ResolvedDestination) { d.Secrets[webPushEndpointKey] = "" }},
		{name: "missing p256dh", mutate: func(d *registry.ResolvedDestination) { delete(d.Secrets, webPushP256DHKey) }},
		{name: "empty p256dh", mutate: func(d *registry.ResolvedDestination) { d.Secrets[webPushP256DHKey] = "" }},
		{name: "missing auth", mutate: func(d *registry.ResolvedDestination) { delete(d.Secrets, webPushAuthKey) }},
		{name: "empty auth", mutate: func(d *registry.ResolvedDestination) { d.Secrets[webPushAuthKey] = "" }},
		{name: "non-allowlisted host", endpoint: "https://example.com/push/x"},
		{name: "http endpoint", endpoint: "http://fcm.googleapis.com/fcm/send/abc12345token"},
		{name: "bad p256dh", mutate: func(d *registry.ResolvedDestination) { d.Secrets[webPushP256DHKey] = "AAAA" }},
		{name: "bad auth", mutate: func(d *registry.ResolvedDestination) { d.Secrets[webPushAuthKey] = "AAAA" }},
		{name: "nil display", nilDisplay: true},
		{name: "blank display", display: &message.Display{Title: " ", Body: "\t"}},
		{name: "invalid idempotency key", idemKey: "bad key with spaces\n"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fake := &fakePushService{status: 201}
			endpoint := tc.endpoint
			if endpoint == "" {
				endpoint = testFCMEndpoint
			}
			destination := webPushDestination(browser, endpoint)
			if tc.mutate != nil {
				tc.mutate(&destination)
			}
			display := good
			if tc.nilDisplay {
				display = nil
			} else if tc.display != nil {
				display = tc.display
			}
			key := "key1"
			if tc.idemKey != "" {
				key = tc.idemKey
			}
			outcome := policySink(t, fake, nil).Deliver(context.Background(), destination, webPushRequest("app1", key, display))
			if !errors.Is(outcome.Err, ErrInvalidDelivery) || outcome.StatusCode != 0 {
				t.Fatalf("outcome = %+v", outcome)
			}
			if len(fake.requests) != 0 {
				t.Fatalf("request was sent")
			}
			for _, secret := range []string{testFCMEndpoint, browser.p256dh(), browser.authString()} {
				if strings.Contains(outcome.Err.Error(), secret) {
					t.Fatalf("error leaks %q", secret)
				}
			}
		})
	}
}

func echoBody(endpoint string, authorization string, browser browserKeys) string {
	parsed, _ := url.Parse(endpoint)
	return strings.Join([]string{
		endpoint, parsed.Path, authorization, browser.authString(), browser.p256dh(), "tail",
	}, " | ")
}

func TestWebPushTransportErrorLeaksNoEndpoint(t *testing.T) {
	browser := newBrowserKeys(t)
	cause := errors.New("boom")
	forbidden := func(authorization string) []string {
		jwtPart, _, _ := strings.Cut(strings.TrimPrefix(authorization, "vapid t="), ", k=")
		return []string{
			policyEndpoint, "/fcm/send/" + policyPathToken, policyPathToken, policyQueryToken,
			"fcm.googleapis.com", browser.p256dh(), browser.authString(), authorization, jwtPart,
		}
	}

	t.Run("error embedding endpoint, upper host, address and keys", func(t *testing.T) {
		var authorization string
		doer := doerFunc(func(request *http.Request) (*http.Response, error) {
			authorization = request.Header.Get("Authorization")
			return nil, fmt.Errorf("post %s: dial tcp: lookup FCM.GOOGLEAPIS.COM failed (%s %s %s): %w",
				policyEndpoint, browser.p256dh(), browser.authString(), authorization, cause)
		})
		outcome := deliverDefault(policySink(t, doer, nil), browser, policyEndpoint)
		if outcome.Err == nil || outcome.StatusCode != 0 {
			t.Fatalf("outcome = %+v", outcome)
		}
		text := outcome.Err.Error()
		for _, needle := range forbidden(authorization) {
			if strings.Contains(strings.ToLower(text), strings.ToLower(needle)) {
				t.Errorf("error text leaks %q: %s", needle, text)
			}
		}
		if !strings.HasPrefix(text, "webpush request failed: ") ||
			(!strings.Contains(text, hostMarker) && !strings.Contains(text, redactedMarker)) {
			t.Errorf("text = %q", text)
		}
		if !errors.Is(outcome.Err, cause) {
			t.Errorf("wrapped cause lost")
		}
	})

	t.Run("net.OpError address is dropped", func(t *testing.T) {
		doer := doerFunc(func(*http.Request) (*http.Response, error) {
			return nil, fmt.Errorf("post %s: %w", policyEndpoint,
				&net.OpError{Op: "dial", Net: "tcp", Addr: &net.TCPAddr{IP: net.ParseIP("10.1.2.3"), Port: 443}, Err: cause})
		})
		outcome := deliverDefault(policySink(t, doer, nil), browser, policyEndpoint)
		if outcome.Err == nil || strings.Contains(outcome.Err.Error(), "10.1.2.3") ||
			strings.Contains(outcome.Err.Error(), policyPathToken) || !errors.Is(outcome.Err, cause) {
			t.Fatalf("err = %v", outcome.Err)
		}
	})

	t.Run("short-path endpoint leaves no remnant", func(t *testing.T) {
		const shortEndpoint = "https://fcm.googleapis.com/x"
		doer := doerFunc(func(*http.Request) (*http.Response, error) {
			return nil, fmt.Errorf("post %s: %w", shortEndpoint, cause)
		})
		outcome := deliverDefault(policySink(t, doer, nil), browser, shortEndpoint)
		if outcome.Err == nil || strings.Contains(outcome.Err.Error(), "/x") ||
			strings.Contains(outcome.Err.Error(), "googleapis") {
			t.Fatalf("err = %v", outcome.Err)
		}
	})

	t.Run("upper-case host quoting a short-path endpoint", func(t *testing.T) {
		doer := doerFunc(func(*http.Request) (*http.Response, error) {
			return nil, fmt.Errorf("post https://FCM.GOOGLEAPIS.COM/x: %w", cause)
		})
		outcome := deliverDefault(policySink(t, doer, nil), browser, "https://fcm.googleapis.com/x")
		if outcome.Err == nil || strings.Contains(outcome.Err.Error(), "/x") ||
			strings.Contains(strings.ToLower(outcome.Err.Error()), "googleapis") {
			t.Fatalf("err = %v", outcome.Err)
		}
	})

	t.Run("cancelled context", func(t *testing.T) {
		doer := doerFunc(func(request *http.Request) (*http.Response, error) {
			return nil, request.Context().Err()
		})
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		outcome := policySink(t, doer, nil).Deliver(ctx, webPushDestination(browser, policyEndpoint),
			webPushRequest("app1", "key1", &message.Display{Title: "Hi"}))
		if outcome.Err == nil || !errors.Is(outcome.Err, context.Canceled) {
			t.Fatalf("err = %v", outcome.Err)
		}
	})

	blocked := []struct {
		name  string
		cause error
	}{
		{"blocked address", transport.ErrBlockedAddress},
		{"not https", transport.ErrNotHTTPS},
	}
	for _, tc := range blocked {
		t.Run(tc.name, func(t *testing.T) {
			doer := doerFunc(func(*http.Request) (*http.Response, error) {
				return nil, &url.Error{Op: "Post", URL: policyEndpoint, Err: tc.cause}
			})
			outcome := deliverDefault(policySink(t, doer, nil), browser, policyEndpoint)
			if outcome.Err == nil || !transport.IsBlocked(outcome.Err) {
				t.Fatalf("err = %v", outcome.Err)
			}
			for _, needle := range []string{policyEndpoint, policyPathToken, policyQueryToken} {
				if strings.Contains(outcome.Err.Error(), needle) {
					t.Errorf("leaks %q: %s", needle, outcome.Err)
				}
			}
		})
	}

	t.Run("retained cause leaks only through the cause", func(t *testing.T) {
		var logs bytes.Buffer
		logger := slog.New(slog.NewJSONHandler(&logs, nil))
		retained := fmt.Errorf("raw %s", policyEndpoint)
		doer := doerFunc(func(*http.Request) (*http.Response, error) { return nil, retained })
		outcome := deliverDefault(policySink(t, doer, logger), browser, policyEndpoint)
		if strings.Contains(outcome.Err.Error(), policyPathToken) || !errors.Is(outcome.Err, retained) {
			t.Fatalf("err = %v", outcome.Err)
		}
		if strings.Contains(logs.String(), policyPathToken) || strings.Contains(logs.String(), "fcm.googleapis.com") {
			t.Fatalf("log leaks: %s", logs.String())
		}
	})
}

func TestWebPushRedactionNeedles(t *testing.T) {
	const authorization = "vapid t=jwtHeader.jwtClaims.jwtSignature, k=publicKeyPart"
	const jwtValue = "jwtHeader.jwtClaims.jwtSignature"
	build := func(endpoint string) []string {
		parsed, err := url.Parse(endpoint)
		if err != nil {
			t.Fatal(err)
		}
		return webPushRedactionNeedles(endpoint, parsed, "p256dhValueLong", "authValueLong", authorization)
	}
	contains := slices.Contains[[]string]

	t.Run("always-on needles", func(t *testing.T) {
		needles := build(policyEndpoint)
		for _, want := range []string{
			policyEndpoint, "fcm.googleapis.com", "tk=" + policyQueryToken, "p256dhValueLong", "authValueLong",
			authorization, jwtValue, "/fcm/send/" + policyPathToken, policyPathToken, policyQueryToken,
		} {
			if !contains(needles, want) {
				t.Errorf("missing needle %q", want)
			}
		}
		for index := 1; index < len(needles); index++ {
			if len(needles[index]) > len(needles[index-1]) {
				t.Fatalf("not sorted longest first: %q before %q", needles[index-1], needles[index])
			}
		}
	})

	t.Run("windows path slash and query token", func(t *testing.T) {
		needles := build("https://wns2-par02p.notify.windows.com/?token=tok12345abcd")
		for _, needle := range needles {
			if needle == "/" || needle == "." || needle == "" {
				t.Fatalf("degenerate needle %q", needle)
			}
		}
		if !contains(needles, "tok12345abcd") || !contains(needles, "token=tok12345abcd") {
			t.Fatalf("needles = %q", needles)
		}
	})

	t.Run("short query value is not a needle", func(t *testing.T) {
		needles := build("https://wns2-par02p.notify.windows.com/?token=short12")
		if contains(needles, "short12") {
			t.Fatalf("7-char query value became a needle: %q", needles)
		}
	})

	t.Run("dot last segment", func(t *testing.T) {
		for _, needle := range build("https://fcm.googleapis.com/fcm/send/.") {
			if needle == "." || needle == "/" {
				t.Fatalf("degenerate needle %q", needle)
			}
		}
	})

	t.Run("windows w segment and short request uri", func(t *testing.T) {
		endpoint := "https://wns2-by3p.notify.windows.com/w/"
		needles := build(endpoint)
		if contains(needles, "w") || contains(needles, "/w/") || !contains(needles, endpoint) {
			t.Fatalf("needles = %q", needles)
		}
		text := redactSnippet("webpush request failed: window "+endpoint, needles)
		if !strings.Contains(text, "webpush request failed: window") || strings.Contains(text, "wns2") {
			t.Fatalf("text = %q", text)
		}
	})

	t.Run("last segment boundary", func(t *testing.T) {
		seven := build("https://fcm.googleapis.com/a/seven77")
		if contains(seven, "seven77") {
			t.Fatalf("7-char last segment is a needle: %q", seven)
		}
		eight := build("https://fcm.googleapis.com/a/eight888")
		if !contains(eight, "eight888") {
			t.Fatalf("8-char last segment is not a needle: %q", eight)
		}
		if got := redactSnippet("x eight888 y", eight); !strings.Contains(got, redactedMarker) {
			t.Fatalf("got %q", got)
		}
	})
}

func TestWebPushSnippetRedaction(t *testing.T) {
	browser := newBrowserKeys(t)
	deliverEchoing := func(t *testing.T, status int, echo func(authorization string) string) Outcome {
		t.Helper()
		doer := doerFunc(func(request *http.Request) (*http.Response, error) {
			return responseWith(status, echo(request.Header.Get("Authorization")), nil), nil
		})
		return deliverDefault(policySink(t, doer, nil), browser, policyEndpoint)
	}
	bare := func(authorization string) string {
		jwtPart, _, _ := strings.Cut(strings.TrimPrefix(authorization, "vapid t="), ", k=")
		return jwtPart
	}

	for _, status := range []int{400, 503, 201} {
		t.Run(fmt.Sprintf("echo in %d", status), func(t *testing.T) {
			var authorization string
			outcome := deliverEchoing(t, status, func(header string) string {
				authorization = header
				return echoBody(policyEndpoint, header, browser)
			})
			for _, needle := range []string{
				policyPathToken, policyQueryToken, authorization, browser.authString(), browser.p256dh(), "fcm.googleapis.com",
			} {
				if strings.Contains(outcome.ResponseSnippet, needle) {
					t.Errorf("snippet leaks %q: %s", needle, outcome.ResponseSnippet)
				}
			}
			if !strings.Contains(outcome.ResponseSnippet, redactedMarker) || !strings.Contains(outcome.ResponseSnippet, "tail") {
				t.Errorf("snippet = %q", outcome.ResponseSnippet)
			}
		})
	}

	t.Run("bare jwt only", func(t *testing.T) {
		var jwtPart string
		outcome := deliverEchoing(t, 400, func(header string) string {
			jwtPart = bare(header)
			return "rejected token " + jwtPart
		})
		if strings.Contains(outcome.ResponseSnippet, jwtPart) || !strings.Contains(outcome.ResponseSnippet, redactedMarker) {
			t.Fatalf("snippet = %q", outcome.ResponseSnippet)
		}
	})

	t.Run("bare windows query token only", func(t *testing.T) {
		const endpoint = "https://wns2-par02p.notify.windows.com/?token=tok12345abcd"
		doer := doerFunc(func(*http.Request) (*http.Response, error) {
			return responseWith(400, "bad tok12345abcd here", nil), nil
		})
		outcome := deliverDefault(policySink(t, doer, nil), browser, endpoint)
		if strings.Contains(outcome.ResponseSnippet, "tok12345abcd") || !strings.Contains(outcome.ResponseSnippet, redactedMarker) {
			t.Fatalf("snippet = %q", outcome.ResponseSnippet)
		}
	})

	t.Run("snippet is capped", func(t *testing.T) {
		outcome := deliverEchoing(t, 400, func(string) string { return strings.Repeat("z", 5000) })
		if len(outcome.ResponseSnippet) > transport.MaxResponseSnippetBytes {
			t.Fatalf("snippet is %d bytes", len(outcome.ResponseSnippet))
		}
	})

	t.Run("upper-case host and endpoint echo", func(t *testing.T) {
		outcome := deliverEchoing(t, 400, func(string) string {
			return "bad " + strings.ToUpper(policyEndpoint) + " via FCM.GOOGLEAPIS.COM"
		})
		for _, leak := range []string{"FCM.GOOGLEAPIS.COM", strings.ToUpper(policyPathToken), strings.ToUpper(policyQueryToken)} {
			if strings.Contains(outcome.ResponseSnippet, leak) {
				t.Fatalf("snippet leaks %q: %s", leak, outcome.ResponseSnippet)
			}
		}
	})

	t.Run("percent-encoded token echo", func(t *testing.T) {
		const encodedToken = "enc%2Btoken%3Dabcdef12"
		endpoint := "https://fcm.googleapis.com/fcm/send/" + encodedToken
		doer := doerFunc(func(*http.Request) (*http.Response, error) {
			return responseWith(400, "bad "+encodedToken, nil), nil
		})
		outcome := deliverDefault(policySink(t, doer, nil), browser, endpoint)
		if strings.Contains(outcome.ResponseSnippet, encodedToken) {
			t.Fatalf("snippet leaks %q: %s", encodedToken, outcome.ResponseSnippet)
		}
	})

	t.Run("secret straddling the cap leaves no fragment", func(t *testing.T) {
		padding := strings.Repeat("z", transport.MaxResponseSnippetBytes-5)
		outcome := deliverEchoing(t, 400, func(string) string { return padding + policyPathToken })
		if strings.Contains(outcome.ResponseSnippet, policyPathToken[:3]) {
			t.Fatalf("fragment survived: %q", outcome.ResponseSnippet[len(outcome.ResponseSnippet)-20:])
		}
		if len(outcome.ResponseSnippet) > transport.MaxResponseSnippetBytes {
			t.Fatalf("snippet is %d bytes", len(outcome.ResponseSnippet))
		}
	})
}

func TestWebPushNilResponseIsATransportFailure(t *testing.T) {
	browser := newBrowserKeys(t)
	doer := doerFunc(func(*http.Request) (*http.Response, error) { return nil, nil })
	outcome := deliverDefault(policySink(t, doer, nil), browser, policyEndpoint)
	if outcome.Err == nil || outcome.StatusCode != 0 || errors.Is(outcome.Err, ErrInvalidDelivery) {
		t.Fatalf("outcome = %+v", outcome)
	}
}

func TestWebPushLogsNeverCarryEndpoint(t *testing.T) {
	browser := newBrowserKeys(t)
	type logCase struct {
		name     string
		doer     HTTPDoer
		endpoint string
		display  *message.Display
		sent     bool
	}
	status := func(code int, headers map[string]string) HTTPDoer {
		return doerFunc(func(request *http.Request) (*http.Response, error) {
			return responseWith(code, echoBody(policyEndpoint, request.Header.Get("Authorization"), browser), headers), nil
		})
	}
	cases := []logCase{
		{name: "success", doer: status(201, nil), sent: true},
		{name: "gone", doer: status(410, nil), sent: true},
		{name: "bad request", doer: status(400, nil), sent: true},
		{name: "rate limited", doer: status(429, map[string]string{"Retry-After": "5"}), sent: true},
		{name: "transport error", sent: true, doer: doerFunc(func(request *http.Request) (*http.Response, error) {
			return nil, fmt.Errorf("post %s: %s: %w", policyEndpoint, request.Header.Get("Authorization"), errors.New("down"))
		})},
		{name: "not allowlisted", doer: status(201, nil), endpoint: "https://example.com/push/" + policyPathToken},
		{name: "nothing fits", doer: status(201, nil),
			display: &message.Display{Title: "Hi", Body: "There", URL: strings.Repeat("u", 4000)}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var logs bytes.Buffer
			logger := slog.New(slog.NewJSONHandler(&logs, nil))
			endpoint := tc.endpoint
			if endpoint == "" {
				endpoint = policyEndpoint
			}
			destination := webPushDestination(browser, endpoint)
			display := tc.display
			if display == nil {
				display = &message.Display{Title: "Hi", Body: "There"}
			}
			outcome := policySink(t, tc.doer, logger).Deliver(context.Background(), destination,
				webPushRequest("app1", "key1", display))
			if tc.name == "not allowlisted" || tc.name == "nothing fits" {
				if !errors.Is(outcome.Err, ErrInvalidDelivery) {
					t.Fatalf("outcome = %+v", outcome)
				}
			}
			text := logs.String()
			for _, needle := range []string{
				policyPathToken, policyQueryToken, "fcm.googleapis.com", "example.com", browser.p256dh(), browser.authString(), "vapid", "eyJ",
			} {
				if strings.Contains(text, needle) {
					t.Errorf("log leaks %q: %s", needle, text)
				}
			}
			sentLines := strings.Count(text, `"msg":"webpush delivery"`)
			refusedLines := strings.Count(text, `"msg":"webpush delivery not built"`)
			if tc.sent {
				if sentLines != 1 || refusedLines != 0 {
					t.Fatalf("lines sent=%d refused=%d: %s", sentLines, refusedLines, text)
				}
				for _, attribute := range []string{`"destination_id"`, `"payload"`, `"trimmed"`, `"status"`, `"duration_ms"`} {
					if !strings.Contains(text, attribute) {
						t.Errorf("missing attribute %s: %s", attribute, text)
					}
				}
			} else if sentLines != 0 || refusedLines != 1 || !strings.Contains(text, `"reason"`) || !strings.Contains(text, `"destination_id"`) {
				t.Fatalf("lines sent=%d refused=%d: %s", sentLines, refusedLines, text)
			}
		})
	}
}

func TestWebPushNilLoggerDoesNotPanic(t *testing.T) {
	browser := newBrowserKeys(t)
	fake := &fakePushService{status: 201}
	sink := policySink(t, fake, nil)
	if outcome := deliverDefault(sink, browser, testFCMEndpoint); outcome.Err != nil {
		t.Fatalf("success: %v", outcome.Err)
	}
	if outcome := deliverDefault(sink, browser, "https://example.com/push/x"); !errors.Is(outcome.Err, ErrInvalidDelivery) {
		t.Fatalf("refused: %v", outcome.Err)
	}
}

func TestNewWebPushSinkPanicsWithoutCollaborators(t *testing.T) {
	keys := newTestVAPIDKeys(t)
	expectPanic := func(name string, build func()) {
		t.Run(name, func(t *testing.T) {
			defer func() {
				if recover() == nil {
					t.Fatal("did not panic")
				}
			}()
			build()
		})
	}
	expectPanic("nil client", func() { NewWebPushSink(nil, keys, nil) })
	expectPanic("nil keys", func() { NewWebPushSink(&fakePushService{}, nil, nil) })
}
