package heartbeat

import (
	"errors"
	"strings"
	"testing"
)

func TestNormalizeHostname(testInstance *testing.T) {
	cases := []struct{ name, in, want string }{
		{"lowercases", "A.Example", "a.example"},
		{"strips one trailing dot", "a.example.", "a.example"},
		{"only one trailing dot", "a.example..", "a.example."},
		{"plain", "a.example", "a.example"},
	}
	for _, testCase := range cases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			if got := NormalizeHostname(testCase.in); got != testCase.want {
				subTest.Fatalf("NormalizeHostname(%q) = %q, want %q", testCase.in, got, testCase.want)
			}
		})
	}
}

func TestNormalizeAccessHost(testInstance *testing.T) {
	cases := []struct {
		name    string
		in      string
		want    string
		wantMsg string
	}{
		{"trims and lowercases", "  A.Example \n", "a.example", ""},
		{"strips one trailing dot", "a.example.", "a.example", ""},
		{"letters then digits ok", "a1.example", "a1.example", ""},
		{"leading digits ok", "123.example", "123.example", ""},
		{"empty", "   ", "", MessageAccessHostRequired},
		{"inner space", "a. example", "", MessageAccessHostControlChars},
		{"control char", "a\x01.example", "", MessageAccessHostControlChars},
		{"del char", "a\x7f.example", "", MessageAccessHostControlChars},
		{"scheme", "https://a.example", "", MessageAccessHostHostnameOnly},
		{"userinfo", "user@a.example", "", MessageAccessHostUserinfo},
		{"path", "a.example/x", "", MessageAccessHostPath},
		{"query", "a.example?x", "", MessageAccessHostPath},
		{"fragment", "a.example#x", "", MessageAccessHostPath},
		{"wildcard", "*.a.example", "", MessageAccessHostWildcard},
		{"bracketed ipv6", "[::1]", "", MessageAccessHostIPAddress},
		{"ipv4", "10.0.0.1", "", MessageAccessHostIPAddress},
		{"ipv4 trailing dot", "10.0.0.1.", "", MessageAccessHostIPAddress},
		{"numeric 1.2.3", "1.2.3", "", MessageAccessHostIPAddress},
		{"numeric 10.1", "10.1", "", MessageAccessHostIPAddress},
		{"numeric final label", "a.123", "", MessageAccessHostIPAddress},
		{"hex 0x7f.1", "0x7f.1", "", MessageAccessHostIPAddress},
		{"hex final label", "a.0x1", "", MessageAccessHostIPAddress},
		{"port", "a.example:8443", "", MessageAccessHostPort},
		{"leading dot", ".a.example", "", MessageAccessHostEmptyLabel},
		{"empty label", "a..example", "", MessageAccessHostEmptyLabel},
		{"double trailing dot", "a.example..", "", MessageAccessHostEmptyLabel},
		{"kelvin sign", "aK.example", "", MessageAccessHostCharacters},
		{"non ascii letter", "café.example", "", MessageAccessHostCharacters},
		{"localhost", "localhost", "", MessageAccessHostLocalhost},
		{"sub localhost", "x.localhost", "", MessageAccessHostLocalhost},
		{"underscore", "a_b.example", "", MessageAccessHostCharacters},
		{"leading hyphen", "-a.example", "", MessageAccessHostCharacters},
		{"trailing hyphen label", "a-.example", "", MessageAccessHostCharacters},
		{"long label", strings.Repeat("a", 64) + ".example", "", MessageAccessHostLength},
		{"long name", strings.Repeat("a.", 127) + "bc", "", MessageAccessHostLength},
		{"single label", "intranet", "", MessageAccessHostSingleLabel},
	}
	for _, testCase := range cases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			got, err := NormalizeAccessHost(testCase.in)
			if testCase.wantMsg == "" {
				if err != nil || got != testCase.want {
					subTest.Fatalf("got (%q, %v), want (%q, nil)", got, err, testCase.want)
				}
				return
			}
			var validationErr *ValidationError
			if !errors.As(err, &validationErr) || validationErr.Message != testCase.wantMsg {
				subTest.Fatalf("got err %v, want message %q", err, testCase.wantMsg)
			}
		})
	}
}

func TestNormalizeAccessHostLongNameLength(testInstance *testing.T) {
	cases := []struct {
		name    string
		in      string
		wantMsg string
	}{
		{"253 chars ok", strings.Repeat("a.", 125) + "bcd", ""},
		{"254 chars", strings.Repeat("a.", 125) + "bcde", MessageAccessHostLength},
		{"255 chars", strings.Repeat("a.", 125) + "bcdef", MessageAccessHostLength},
		{"63 char label ok", strings.Repeat("a", 63) + ".example", ""},
		{"64 char label", strings.Repeat("a", 64) + ".example", MessageAccessHostLength},
	}
	for _, testCase := range cases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			_, err := NormalizeAccessHost(testCase.in)
			if testCase.wantMsg == "" {
				if err != nil {
					subTest.Fatalf("refused: %v", err)
				}
				return
			}
			var validationErr *ValidationError
			if !errors.As(err, &validationErr) || validationErr.Message != testCase.wantMsg {
				subTest.Fatalf("got err %v, want message %q", err, testCase.wantMsg)
			}
		})
	}
}

func TestAccessHostSetMatches(testInstance *testing.T) {
	set := NewAccessHostSet([]string{"App.Example."})
	cases := []struct {
		name string
		set  AccessHostSet
		url  string
		want bool
	}{
		{"exact", set, "https://app.example/x", true},
		{"upper case", set, "https://APP.EXAMPLE/x", true},
		{"trailing dot", set, "https://app.example./x", true},
		{"explicit 443", set, "https://app.example:443/x", true},
		{"port 8443", set, "https://app.example:8443/x", false},
		{"subdomain", set, "https://x.app.example/", false},
		{"parent", set, "https://example/", false},
		{"unparseable", set, "https://app.example:xx/", false},
		{"non ascii host", NewAccessHostSet([]string{"ak.example"}), "https://aK.example/", false},
		{"nil set", nil, "https://app.example/", false},
		{"http scheme still matches", set, "http://app.example/", true},
	}
	for _, testCase := range cases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			if got := testCase.set.Matches(testCase.url); got != testCase.want {
				subTest.Fatalf("Matches(%q) = %v, want %v", testCase.url, got, testCase.want)
			}
		})
	}
}

func TestAccessHostSetSendsAndCarves(testInstance *testing.T) {
	set := NewAccessHostSet([]string{"app.example"})
	cases := []struct {
		name        string
		url         string
		external    bool
		hasToken    bool
		wantSend    bool
		wantCarveIn bool
	}{
		{"registered https external", "https://app.example/", true, false, true, true},
		{"http url", "http://app.example/", true, false, false, false},
		{"not external", "https://app.example/", false, false, false, true},
		{"own token", "https://app.example/", true, true, false, true},
		{"other port", "https://app.example:8443/", true, false, false, false},
		{"subdomain", "https://x.app.example/", true, false, false, false},
		{"unregistered", "https://other.example/", true, false, false, false},
	}
	for _, testCase := range cases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			if got := set.SendsAccessToken(testCase.url, testCase.external, testCase.hasToken); got != testCase.wantSend {
				subTest.Fatalf("SendsAccessToken = %v, want %v", got, testCase.wantSend)
			}
			if got := set.CarvesOut(testCase.url); got != testCase.wantCarveIn {
				subTest.Fatalf("CarvesOut = %v, want %v", got, testCase.wantCarveIn)
			}
		})
	}
}
