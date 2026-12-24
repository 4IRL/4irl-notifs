package message

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

// wantValidationMessage fails the test unless err is a *ValidationError with the
// given message (wantMessage empty means err must be nil).
func wantValidationMessage(testInstance *testing.T, err error, wantMessage string) {
	testInstance.Helper()
	if wantMessage == "" {
		if err != nil {
			testInstance.Fatalf("error = %v, want nil", err)
		}
		return
	}
	if err == nil {
		testInstance.Fatalf("error = nil, want ValidationError %q", wantMessage)
	}
	validationError, isValidation := err.(*ValidationError)
	if !isValidation {
		testInstance.Fatalf("error type = %T, want *ValidationError", err)
	}
	if validationError.Message != wantMessage {
		testInstance.Fatalf("message = %q, want %q", validationError.Message, wantMessage)
	}
}

func TestValidateAppID(testInstance *testing.T) {
	testCases := []struct {
		name        string
		appID       string
		wantMessage string
	}{
		{name: "simple slug", appID: "urls4irl"},
		{name: "digit start", appID: "4irl_notifs"},
		{name: "63 characters", appID: strings.Repeat("a", 63)},
		{name: "64 characters", appID: strings.Repeat("a", 64), wantMessage: "invalid app_id"},
		{name: "empty", appID: "", wantMessage: "invalid app_id"},
		{name: "uppercase", appID: "Urls", wantMessage: "invalid app_id"},
		{name: "leading underscore", appID: "_urls", wantMessage: "invalid app_id"},
		{name: "hyphen", appID: "urls-4irl", wantMessage: "invalid app_id"},
		{name: "trailing newline", appID: "urls\n", wantMessage: "invalid app_id"},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			wantValidationMessage(subTest, ValidateAppID(testCase.appID), testCase.wantMessage)
		})
	}
}

func TestValidateChannel(testInstance *testing.T) {
	testCases := []struct {
		name        string
		channel     string
		wantMessage string
	}{
		{name: "simple slug", channel: "alerts"},
		{name: "32 characters", channel: strings.Repeat("c", 32)},
		{name: "33 characters", channel: strings.Repeat("c", 33), wantMessage: "invalid channel"},
		{name: "empty", channel: "", wantMessage: "invalid channel"},
		{name: "wildcard", channel: "*", wantMessage: "invalid channel"},
		{name: "prefix pattern", channel: "backup_*", wantMessage: "invalid channel"},
		{name: "uppercase", channel: "Alerts", wantMessage: "invalid channel"},
		{name: "hyphen", channel: "a-b", wantMessage: "invalid channel"},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			wantValidationMessage(subTest, ValidateChannel(testCase.channel), testCase.wantMessage)
		})
	}
}

func TestValidateIdempotencyKey(testInstance *testing.T) {
	testCases := []struct {
		name        string
		key         string
		wantMessage string
	}{
		{name: "simple", key: "backup-2026-10-16"},
		{name: "single character", key: "k"},
		{name: "all printable punctuation", key: "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~"},
		{name: "200 bytes", key: strings.Repeat("k", 200)},
		{name: "201 bytes", key: strings.Repeat("k", 201), wantMessage: "invalid idempotency_key"},
		{name: "empty", key: "", wantMessage: "invalid idempotency_key"},
		{name: "space", key: "a b", wantMessage: "invalid idempotency_key"},
		{name: "tab", key: "a\tb", wantMessage: "invalid idempotency_key"},
		{name: "trailing newline", key: "key\n", wantMessage: "invalid idempotency_key"},
		{name: "non-ASCII", key: "clé", wantMessage: "invalid idempotency_key"},
		{name: "delete character", key: "a\x7fb", wantMessage: "invalid idempotency_key"},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			wantValidationMessage(subTest, ValidateIdempotencyKey(testCase.key), testCase.wantMessage)
		})
	}
}

const (
	invalidRecipientMessage   = "to.recipient must be an email or person_hash"
	bothSetMessage            = "to.destination and to.recipient cannot both be set"
	broadcastExclusiveMessage = "to.broadcast cannot be combined with to.destination or to.recipient"
)

func TestValidateTo(testInstance *testing.T) {
	testCases := []struct {
		name          string
		toDestination string
		toRecipient   string
		toBroadcast   bool
		wantMessage   string
	}{
		{name: "neither set"},
		{name: "valid destination", toDestination: "ops_webhook"},
		{name: "63 character destination", toDestination: strings.Repeat("d", 63)},
		{name: "64 character destination", toDestination: strings.Repeat("d", 64), wantMessage: "invalid to.destination"},
		{name: "uppercase destination", toDestination: "Ops", wantMessage: "invalid to.destination"},
		{name: "hyphen destination", toDestination: "ops-webhook", wantMessage: "invalid to.destination"},
		{name: "email recipient", toRecipient: "Alice@Example.com "},
		{name: "person_hash recipient", toRecipient: "76gzqgp4byjl6dje"},
		{name: "no at sign", toRecipient: "not-an-email", wantMessage: invalidRecipientMessage},
		{name: "empty domain", toRecipient: "a@", wantMessage: invalidRecipientMessage},
		{name: "empty local part", toRecipient: "@b", wantMessage: invalidRecipientMessage},
		{name: "space inside", toRecipient: "a b@example.com", wantMessage: invalidRecipientMessage},
		{name: "two at signs", toRecipient: "a@b@example.com", wantMessage: invalidRecipientMessage},
		{name: "whitespace only recipient", toRecipient: "   ", wantMessage: invalidRecipientMessage},
		{name: "tab inside the address", toRecipient: "a\tb@example.com", wantMessage: invalidRecipientMessage},
		{
			name:        "254 bytes only after trimming and lowercasing",
			toRecipient: "  " + strings.Repeat("A", 242) + "@Example.com\t",
		},
		{name: "254 byte email", toRecipient: strings.Repeat("a", 242) + "@example.com"},
		{name: "255 byte email", toRecipient: strings.Repeat("a", 243) + "@example.com", wantMessage: invalidRecipientMessage},
		{
			name: "16 chars outside the hash alphabet", toRecipient: "76gzqgp4byjl6dj1",
			wantMessage: invalidRecipientMessage,
		},
		{name: "uppercase hash is not a hash", toRecipient: "76GZQGP4BYJL6DJE", wantMessage: invalidRecipientMessage},
		{
			name: "destination and recipient both set", toDestination: "ops_webhook", toRecipient: "alice@example.com",
			wantMessage: bothSetMessage,
		},
		{
			name: "both set wins over a bad destination", toDestination: "Bad-Name", toRecipient: "someone",
			wantMessage: bothSetMessage,
		},
		{
			name: "both set wins over a bad recipient", toDestination: "ops_webhook", toRecipient: "someone",
			wantMessage: bothSetMessage,
		},
		{name: "broadcast alone", toBroadcast: true},
		{
			name: "broadcast with destination", toDestination: "ops_webhook", toBroadcast: true,
			wantMessage: broadcastExclusiveMessage,
		},
		{
			name: "broadcast with recipient", toRecipient: "alice@example.com", toBroadcast: true,
			wantMessage: broadcastExclusiveMessage,
		},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			wantValidationMessage(
				subTest, ValidateTo(testCase.toDestination, testCase.toRecipient, testCase.toBroadcast), testCase.wantMessage)
		})
	}
}

func TestValidateDeliverAt(testInstance *testing.T) {
	someTime := time.Date(2026, 10, 16, 12, 0, 0, 0, time.UTC)
	pastTime := time.Date(2001, 1, 1, 0, 0, 0, 0, time.UTC)
	farFuture := time.Date(9999, 12, 31, 23, 59, 59, 0, time.UTC)
	zeroTime := time.Time{}
	// The same instant as the zero time, written with an offset.
	zeroWithOffset := time.Date(1, 1, 1, 1, 0, 0, 0, time.FixedZone("plus1", 3600))
	// 9999-12-31T23:59:59-01:00 is 10000-01-01T00:59:59Z, after the upper bound;
	// it is the only way to reach the bound (a 5-digit year does not parse).
	overBoundViaOffset := time.Date(9999, 12, 31, 23, 59, 59, 0, time.FixedZone("minus1", -3600))
	// 9999-12-31T22:59:59-01:00 is exactly 9999-12-31T23:59:59Z.
	atBoundViaOffset := time.Date(9999, 12, 31, 22, 59, 59, 0, time.FixedZone("minus1", -3600))
	overBoundNanos := farFuture.Add(time.Nanosecond)
	// 0000-01-01T00:00:00+05:00 parses as RFC3339 but its UTC form is in year -1.
	yearZeroWithOffset := time.Date(0, 1, 1, 0, 0, 0, 0, time.FixedZone("plus5", 5*3600))
	yearZeroUTC := time.Date(0, 12, 31, 23, 59, 59, 0, time.UTC)
	justBeforeYearOne := time.Date(1, 1, 1, 0, 0, 0, 0, time.UTC).Add(-time.Nanosecond)
	// The first instant after the zero time is accepted.
	justAfterZero := time.Date(1, 1, 1, 0, 0, 0, 0, time.UTC).Add(time.Nanosecond)
	testCases := []struct {
		name        string
		deliverAt   *time.Time
		wantMessage string
	}{
		{name: "absent"},
		{name: "future time accepted", deliverAt: &someTime},
		{name: "past time accepted", deliverAt: &pastTime},
		{name: "latest accepted instant", deliverAt: &farFuture},
		{name: "latest accepted instant via an offset", deliverAt: &atBoundViaOffset},
		{name: "zero time rejected", deliverAt: &zeroTime, wantMessage: "invalid deliver_at"},
		{name: "zero instant with an offset rejected", deliverAt: &zeroWithOffset, wantMessage: "invalid deliver_at"},
		{name: "after the upper bound via an offset rejected", deliverAt: &overBoundViaOffset, wantMessage: "invalid deliver_at"},
		{name: "a nanosecond after the upper bound rejected", deliverAt: &overBoundNanos, wantMessage: "invalid deliver_at"},
		{name: "year 0 UTC rejected", deliverAt: &yearZeroUTC, wantMessage: "invalid deliver_at"},
		{name: "UTC year -1 via an offset rejected", deliverAt: &yearZeroWithOffset, wantMessage: "invalid deliver_at"},
		{name: "a nanosecond before year 1 rejected", deliverAt: &justBeforeYearOne, wantMessage: "invalid deliver_at"},
		{name: "a nanosecond after the zero time accepted", deliverAt: &justAfterZero},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			wantValidationMessage(subTest, ValidateDeliverAt(testCase.deliverAt), testCase.wantMessage)
		})
	}
}

func TestValidatePayload(testInstance *testing.T) {
	// maxPayload is exactly MaxPayloadBytes of valid JSON: {"k":"vvv...v"}.
	const wrapperBytes = len(`{"k":""}`)
	maxPayload := `{"k":"` + strings.Repeat("v", MaxPayloadBytes-wrapperBytes) + `"}`
	overPayload := `{"k":"` + strings.Repeat("v", MaxPayloadBytes-wrapperBytes+1) + `"}`

	testCases := []struct {
		name        string
		payload     json.RawMessage
		wantMessage string
	}{
		{name: "empty object", payload: json.RawMessage(`{}`)},
		{name: "object with fields", payload: json.RawMessage(`{"a":1,"b":[true,null]}`)},
		{name: "leading whitespace", payload: json.RawMessage("  \n{\"a\":1}")},
		{name: "exactly the cap", payload: json.RawMessage(maxPayload)},
		{name: "one byte over the cap", payload: json.RawMessage(overPayload), wantMessage: "payload too large"},
		{name: "nil", payload: nil, wantMessage: "invalid payload"},
		{name: "empty", payload: json.RawMessage(``), wantMessage: "invalid payload"},
		{name: "whitespace only", payload: json.RawMessage("   "), wantMessage: "invalid payload"},
		{name: "array", payload: json.RawMessage(`[]`), wantMessage: "invalid payload"},
		{name: "string", payload: json.RawMessage(`"text"`), wantMessage: "invalid payload"},
		{name: "number", payload: json.RawMessage(`1`), wantMessage: "invalid payload"},
		{name: "null", payload: json.RawMessage(`null`), wantMessage: "invalid payload"},
		{name: "truncated object", payload: json.RawMessage(`{"a":`), wantMessage: "invalid payload"},
		{name: "trailing data", payload: json.RawMessage(`{} {}`), wantMessage: "invalid payload"},
		{name: "NUL escape in a value", payload: json.RawMessage(`{"a":"x\u0000y"}`), wantMessage: "invalid payload"},
		{name: "NUL escape in a key", payload: json.RawMessage(`{"a\u0000":1}`), wantMessage: "invalid payload"},
		{name: "NUL escape after an escaped quote", payload: json.RawMessage(`{"a":"\"\u0000"}`), wantMessage: "invalid payload"},
		{name: "lone high surrogate", payload: json.RawMessage(`{"a":"\ud800"}`), wantMessage: "invalid payload"},
		{name: "lone high surrogate before text", payload: json.RawMessage(`{"a":"\ud800abc"}`), wantMessage: "invalid payload"},
		{name: "lone low surrogate", payload: json.RawMessage(`{"a":"\udc00"}`), wantMessage: "invalid payload"},
		{name: "uppercase lone low surrogate", payload: json.RawMessage(`{"a":"\uDFFF"}`), wantMessage: "invalid payload"},
		{name: "high surrogate before a non-surrogate escape", payload: json.RawMessage(`{"a":"\ud800A"}`), wantMessage: "invalid payload"},
		{name: "high surrogate before another high surrogate", payload: json.RawMessage(`{"a":"\ud800\ud800"}`), wantMessage: "invalid payload"},
		{name: "high surrogate before an escaped backslash", payload: json.RawMessage(`{"a":"\ud800\\udc00"}`), wantMessage: "invalid payload"},
		{name: "lone surrogate in a key", payload: json.RawMessage(`{"\ud800":1}`), wantMessage: "invalid payload"},
		{name: "invalid UTF-8 byte", payload: json.RawMessage("{\"a\":\"\xff\"}"), wantMessage: "invalid payload"},
		{name: "truncated UTF-8 sequence", payload: json.RawMessage("{\"a\":\"\xe2\x82\"}"), wantMessage: "invalid payload"},
		{name: "valid surrogate pair", payload: json.RawMessage(`{"a":"😀"}`)},
		{name: "valid non-NUL escape", payload: json.RawMessage(`{"a":"Aé\n"}`)},
		{name: "escaped backslash then u0000 text", payload: json.RawMessage(`{"a":"\\u0000"}`)},
		{name: "escaped backslash then lone surrogate text", payload: json.RawMessage(`{"a":"\\ud800"}`)},
		{name: "multibyte UTF-8", payload: json.RawMessage(`{"a":"é😀"}`)},
		{name: "oversize payload reported before invalid content", payload: json.RawMessage(`{"a":"\u0000` + strings.Repeat("v", MaxPayloadBytes) + `"}`), wantMessage: "payload too large"},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			wantValidationMessage(subTest, ValidatePayload(testCase.payload), testCase.wantMessage)
		})
	}
}

// TestValidatePayloadNumericLiterals pins the jsonb numeric limits (at most 131072
// digits before the decimal point and 16383 after it): a literal beyond either
// would pass json.Valid and then fail the insert with "value overflows numeric
// format", so it must be rejected up front. The boundaries were probed against
// Postgres 17 (see the integration test of the same name).
func TestValidatePayloadNumericLiterals(testInstance *testing.T) {
	object := func(literal string) json.RawMessage {
		return json.RawMessage(`{"a":` + literal + `}`)
	}
	testCases := []struct {
		name        string
		payload     json.RawMessage
		wantMessage string
	}{
		{name: "ordinary float", payload: object(`3.14159`)},
		{name: "negative exponent float", payload: object(`-1.5e-7`)},
		{name: "double max magnitude", payload: object(`1.7976931348623157e308`)},
		{name: "double min magnitude", payload: object(`5e-324`)},
		{name: "plus sign exponent", payload: object(`1E+10`)},
		{name: "zero with exponent", payload: object(`0e5`)},
		{name: "largest storable exponent", payload: object(`1e131071`)},
		{name: "exponent one over", payload: object(`1e131072`), wantMessage: "invalid payload"},
		{name: "huge exponent", payload: object(`1e999999`), wantMessage: "invalid payload"},
		{name: "huge negative exponent", payload: object(`-1e-999999`), wantMessage: "invalid payload"},
		{name: "exponent digit count overflows int", payload: object(`1e99999999999999999999`), wantMessage: "invalid payload"},
		{name: "exponent with leading zeros", payload: object(`1e0000000000000000000005`)},
		{name: "mantissa pushes digits over", payload: object(`12e131071`), wantMessage: "invalid payload"},
		{name: "mantissa within the digit limit", payload: object(`12e131070`)},
		{name: "smallest storable exponent", payload: object(`1e-16383`)},
		{name: "negative exponent one over", payload: object(`1e-16384`), wantMessage: "invalid payload"},
		{name: "fraction digits at the limit", payload: object(`0.` + strings.Repeat("0", 16382) + `1`)},
		{name: "fraction digits one over", payload: object(`0.` + strings.Repeat("0", 16383) + `1`), wantMessage: "invalid payload"},
		{name: "fraction plus exponent over the scale", payload: object(`0.12e-16382`), wantMessage: "invalid payload"},
		{name: "positive exponent offsets the fraction", payload: object(`0.` + strings.Repeat("1", 20000) + `e20000`)},
		{name: "huge integer within the limit", payload: object(strings.Repeat("9", 100000))},
		{name: "huge number in an array", payload: json.RawMessage(`{"a":[1,2,1e999999]}`), wantMessage: "invalid payload"},
		{name: "huge number in a nested object", payload: json.RawMessage(`{"a":{"b":{"c":1e999999}}}`), wantMessage: "invalid payload"},
		{name: "huge number after a string with digits", payload: json.RawMessage(`{"a":"1e5","b":1e999999}`), wantMessage: "invalid payload"},
		{name: "number-looking text inside a string", payload: json.RawMessage(`{"a":"1e999999"}`)},
		{name: "number-looking text after an escaped quote", payload: json.RawMessage(`{"a":"\"1e999999"}`)},
		{name: "number-looking key", payload: json.RawMessage(`{"1e999999":1}`)},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			wantValidationMessage(subTest, ValidatePayload(testCase.payload), testCase.wantMessage)
		})
	}
}

func TestValidateDisplay(testInstance *testing.T) {
	testCases := []struct {
		name        string
		display     *Display
		wantMessage string
	}{
		{name: "nil", display: nil},
		{name: "empty", display: &Display{}},
		{name: "url with a hash-route fragment", display: &Display{URL: "https://dates.example.com/#/b/42"}},
		{
			name: "fully populated",
			display: &Display{
				Title: "Backup done", Body: "All good", URL: "https://example.com/run/1", Priority: "high",
			},
		},
		{name: "250 byte title", display: &Display{Title: strings.Repeat("t", 250)}},
		{name: "251 byte title", display: &Display{Title: strings.Repeat("t", 251)}, wantMessage: "invalid display.title"},
		{name: "multibyte title counted in bytes", display: &Display{Title: strings.Repeat("é", 126)}, wantMessage: "invalid display.title"},
		{name: "NUL in title", display: &Display{Title: "bad\x00title"}, wantMessage: "invalid display.title"},
		{name: "control character in title", display: &Display{Title: "bell\x07"}, wantMessage: "invalid display.title"},
		{name: "line break in title", display: &Display{Title: "two\nlines"}, wantMessage: "invalid display.title"},
		{name: "invalid UTF-8 in title", display: &Display{Title: "bad\xff"}, wantMessage: "invalid display.title"},
		{name: "NUL in body", display: &Display{Body: "bad\x00body"}, wantMessage: "invalid display.body"},
		{name: "control character in body", display: &Display{Body: "bell\x07"}, wantMessage: "invalid display.body"},
		{name: "DEL in body", display: &Display{Body: "del\x7f"}, wantMessage: "invalid display.body"},
		{name: "invalid UTF-8 in body", display: &Display{Body: "bad\xff"}, wantMessage: "invalid display.body"},
		{name: "line breaks and tab in body", display: &Display{Body: "line one\r\nline two\tend"}},
		{name: "multibyte title and body", display: &Display{Title: "café 😀", Body: "naïve ✓"}},
		{name: "4096 byte body", display: &Display{Body: strings.Repeat("b", 4096)}},
		{name: "4097 byte body", display: &Display{Body: strings.Repeat("b", 4097)}, wantMessage: "invalid display.body"},
		{name: "http url", display: &Display{URL: "http://example.com"}, wantMessage: "invalid display.url"},
		{name: "javascript url", display: &Display{URL: "javascript:alert(1)"}, wantMessage: "invalid display.url"},
		{name: "relative url", display: &Display{URL: "/run/1"}, wantMessage: "invalid display.url"},
		{name: "url without host", display: &Display{URL: "https:///path"}, wantMessage: "invalid display.url"},
		{name: "url with userinfo", display: &Display{URL: "https://user:pass@example.com"}, wantMessage: "invalid display.url"},
		{name: "unparseable url", display: &Display{URL: "https://exa mple.com"}, wantMessage: "invalid display.url"},
		{
			name:    "2048 byte url",
			display: &Display{URL: "https://example.com/" + strings.Repeat("u", 2048-len("https://example.com/"))},
		},
		{
			name:        "2049 byte url",
			display:     &Display{URL: "https://example.com/" + strings.Repeat("u", 2049-len("https://example.com/"))},
			wantMessage: "invalid display.url",
		},
		{name: "min priority", display: &Display{Priority: "min"}},
		{name: "low priority", display: &Display{Priority: "low"}},
		{name: "default priority", display: &Display{Priority: "default"}},
		{name: "high priority", display: &Display{Priority: "high"}},
		{name: "urgent priority", display: &Display{Priority: "urgent"}},
		{name: "unknown priority", display: &Display{Priority: "critical"}, wantMessage: "invalid display.priority"},
		{name: "uppercase priority", display: &Display{Priority: "High"}, wantMessage: "invalid display.priority"},
		{
			name:        "title reported before body",
			display:     &Display{Title: strings.Repeat("t", 251), Body: strings.Repeat("b", 4097)},
			wantMessage: "invalid display.title",
		},
		{
			name:        "body reported before url",
			display:     &Display{Body: strings.Repeat("b", 4097), URL: "http://example.com"},
			wantMessage: "invalid display.body",
		},
		{
			name:        "url reported before priority",
			display:     &Display{URL: "http://example.com", Priority: "nope"},
			wantMessage: "invalid display.url",
		},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			wantValidationMessage(subTest, ValidateDisplay(testCase.display), testCase.wantMessage)
		})
	}
}

// validEnvelope returns an envelope that passes every rule.
func validEnvelope() Envelope {
	return Envelope{
		AppID:          "urls4irl",
		Channel:        "alerts",
		IdempotencyKey: "key-1",
		Payload:        json.RawMessage(`{"a":1}`),
	}
}

func TestValidateEnvelopeBroadcastRouting(testInstance *testing.T) {
	testCases := []struct {
		name        string
		mutate      func(*Envelope)
		wantMessage string
	}{
		{name: "broadcast alone", mutate: func(envelope *Envelope) { envelope.ToBroadcast = true }},
		{
			name: "broadcast with via",
			mutate: func(envelope *Envelope) {
				envelope.ToBroadcast = true
				envelope.ToRecipientVia = RecipientViaNtfy
			},
			wantMessage: "to.via requires to.recipient",
		},
		{
			name: "broadcast with ids",
			mutate: func(envelope *Envelope) {
				envelope.ToBroadcast = true
				envelope.ToPersonalDestinationIDs = []int64{1}
			},
			wantMessage: "to.via requires to.recipient",
		},
		{
			name: "broadcast with destination",
			mutate: func(envelope *Envelope) {
				envelope.ToBroadcast = true
				envelope.ToDestination = "ops_webhook"
			},
			wantMessage: broadcastExclusiveMessage,
		},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			envelope := validEnvelope()
			testCase.mutate(&envelope)
			wantValidationMessage(subTest, ValidateEnvelope(envelope), testCase.wantMessage)
		})
	}
}

func TestValidateEnvelopeAcceptsValid(testInstance *testing.T) {
	envelope := validEnvelope()
	envelope.ToDestination = "ops_webhook"
	envelope.Critical = true
	envelope.Display = &Display{Title: "t", URL: "https://example.com", Priority: "urgent"}
	wantValidationMessage(testInstance, ValidateEnvelope(envelope), "")
}

// TestValidateEnvelopeAcceptsAdminSendTest pins the exact envelope the admin UI's
// send-test action submits (web/src/api/deliveryClient.ts sendTest), so a
// validator change that would reject it fails here rather than in production.
func TestValidateEnvelopeAcceptsAdminSendTest(testInstance *testing.T) {
	envelope := Envelope{
		AppID:          "admin_test",
		ToDestination:  "ops_webhook",
		Channel:        "test",
		IdempotencyKey: "0b8f3a52-6c1e-4d7a-9f2b-3e5c7a1d9b04",
		Payload:        json.RawMessage(`{"source":"admin-ui"}`),
		Display: &Display{
			Title: "Test from 4IRL admin",
			Body:  "Test delivery to ops_webhook",
		},
	}
	if len(envelope.IdempotencyKey) != 36 || envelope.IdempotencyKey != strings.ToLower(envelope.IdempotencyKey) {
		testInstance.Fatalf("idempotency key %q is not a lowercase 36-char UUID", envelope.IdempotencyKey)
	}
	wantValidationMessage(testInstance, ValidateEnvelope(envelope), "")
}

func TestValidateEnvelopeEachRule(testInstance *testing.T) {
	someTime := time.Date(2026, 10, 16, 12, 0, 0, 0, time.UTC)
	zeroTime := time.Time{}
	testCases := []struct {
		name        string
		mutate      func(envelope *Envelope)
		wantMessage string
	}{
		{name: "bad app_id", mutate: func(envelope *Envelope) { envelope.AppID = "Bad" }, wantMessage: "invalid app_id"},
		{name: "bad channel", mutate: func(envelope *Envelope) { envelope.Channel = "a-b" }, wantMessage: "invalid channel"},
		{name: "bad idempotency_key", mutate: func(envelope *Envelope) { envelope.IdempotencyKey = "" }, wantMessage: "invalid idempotency_key"},
		{name: "bad to.destination", mutate: func(envelope *Envelope) { envelope.ToDestination = "No-Good" }, wantMessage: "invalid to.destination"},
		{
			name:        "recipient",
			mutate:      func(envelope *Envelope) { envelope.ToRecipient = "someone" },
			wantMessage: invalidRecipientMessage,
		},
		{name: "deliver_at", mutate: func(envelope *Envelope) { envelope.DeliverAt = &zeroTime }, wantMessage: "invalid deliver_at"},
		{name: "valid deliver_at", mutate: func(envelope *Envelope) { envelope.DeliverAt = &someTime }},
		{name: "bad payload", mutate: func(envelope *Envelope) { envelope.Payload = json.RawMessage(`[]`) }, wantMessage: "invalid payload"},
		{
			name:        "bad display",
			mutate:      func(envelope *Envelope) { envelope.Display = &Display{Priority: "nope"} },
			wantMessage: "invalid display.priority",
		},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			envelope := validEnvelope()
			testCase.mutate(&envelope)
			wantValidationMessage(subTest, ValidateEnvelope(envelope), testCase.wantMessage)
		})
	}
}

// TestValidateEnvelopeEarlierRuleWins makes each rule's failure coexist with
// the failure of the next rule and checks the earlier one is reported.
func TestValidateEnvelopeEarlierRuleWins(testInstance *testing.T) {
	someTime := time.Date(2026, 10, 16, 12, 0, 0, 0, time.UTC)
	zeroTime := time.Time{}
	testCases := []struct {
		name        string
		envelope    Envelope
		wantMessage string
	}{
		{
			name:        "app_id before channel",
			envelope:    Envelope{AppID: "Bad", Channel: "a-b", IdempotencyKey: "", Payload: json.RawMessage(`[]`)},
			wantMessage: "invalid app_id",
		},
		{
			name:        "channel before idempotency_key",
			envelope:    Envelope{AppID: "urls4irl", Channel: "a-b", IdempotencyKey: "", Payload: json.RawMessage(`[]`)},
			wantMessage: "invalid channel",
		},
		{
			name:        "idempotency_key before to",
			envelope:    Envelope{AppID: "urls4irl", Channel: "alerts", IdempotencyKey: "", ToRecipient: "someone", Payload: json.RawMessage(`[]`)},
			wantMessage: "invalid idempotency_key",
		},
		{
			name: "to before deliver_at",
			envelope: Envelope{
				AppID: "urls4irl", Channel: "alerts", IdempotencyKey: "key-1", ToRecipient: "someone",
				DeliverAt: &someTime, Payload: json.RawMessage(`[]`),
			},
			wantMessage: invalidRecipientMessage,
		},
		{
			name: "to before routing",
			envelope: Envelope{
				AppID: "urls4irl", Channel: "alerts", IdempotencyKey: "key-1", ToRecipient: "someone",
				ToRecipientVia: "bogus", Payload: json.RawMessage(`[]`),
			},
			wantMessage: invalidRecipientMessage,
		},
		{
			name: "routing before deliver_at",
			envelope: Envelope{
				AppID: "urls4irl", Channel: "alerts", IdempotencyKey: "key-1",
				ToRecipientVia: RecipientViaNtfy, DeliverAt: &zeroTime, Payload: json.RawMessage(`[]`),
			},
			wantMessage: "to.via requires to.recipient",
		},
		{
			name: "deliver_at before payload",
			envelope: Envelope{
				AppID: "urls4irl", Channel: "alerts", IdempotencyKey: "key-1",
				DeliverAt: &zeroTime, Payload: json.RawMessage(`[]`),
			},
			wantMessage: "invalid deliver_at",
		},
		{
			name: "payload before display",
			envelope: Envelope{
				AppID: "urls4irl", Channel: "alerts", IdempotencyKey: "key-1",
				Payload: json.RawMessage(`[]`), Display: &Display{Priority: "nope"},
			},
			wantMessage: "invalid payload",
		},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			wantValidationMessage(subTest, ValidateEnvelope(testCase.envelope), testCase.wantMessage)
		})
	}
}
