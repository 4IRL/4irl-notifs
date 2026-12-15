package heartbeat

import (
	"errors"
	"strings"
	"testing"
)

func TestNormalizeHostname(t *testing.T) {
	cases := []struct{ name, in, want string }{
		{"lowercases", "A.Example", "a.example"},
		{"strips one trailing dot", "a.example.", "a.example"},
		{"only one trailing dot", "a.example..", "a.example."},
		{"plain", "a.example", "a.example"},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			if got := NormalizeHostname(testCase.in); got != testCase.want {
				t.Fatalf("NormalizeHostname(%q) = %q, want %q", testCase.in, got, testCase.want)
			}
		})
	}
}

func TestNormalizeAccessHost(t *testing.T) {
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
		t.Run(testCase.name, func(t *testing.T) {
			got, err := NormalizeAccessHost(testCase.in)
			if testCase.wantMsg == "" {
				if err != nil || got != testCase.want {
					t.Fatalf("got (%q, %v), want (%q, nil)", got, err, testCase.want)
				}
				return
			}
			var validationErr *ValidationError
			if !errors.As(err, &validationErr) || validationErr.Message != testCase.wantMsg {
				t.Fatalf("got err %v, want message %q", err, testCase.wantMsg)
			}
			if trimmed := strings.TrimSpace(testCase.in); len(trimmed) > len("localhost") && strings.Contains(validationErr.Message, trimmed) {
				t.Fatalf("message %q echoes the input", validationErr.Message)
			}
		})
	}
}

func TestNormalizeAccessHostLongNameLength(t *testing.T) {
	name := strings.Repeat("a.", 127) + "bc"
	if len(name) != 256 {
		t.Fatalf("fixture length %d, want 256", len(name))
	}
	if _, err := NormalizeAccessHost(strings.Repeat("a.", 125) + "bcd"); err != nil {
		t.Fatalf("253-char name refused: %v", err)
	}
}

func TestAccessHostSetMatches(t *testing.T) {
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
		{"nil set", nil, "https://app.example/", false},
		{"http scheme still matches", set, "http://app.example/", true},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			if got := testCase.set.Matches(testCase.url); got != testCase.want {
				t.Fatalf("Matches(%q) = %v, want %v", testCase.url, got, testCase.want)
			}
		})
	}
}

func TestAccessHostSetSendsAndCarves(t *testing.T) {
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
		t.Run(testCase.name, func(t *testing.T) {
			if got := set.SendsAccessToken(testCase.url, testCase.external, testCase.hasToken); got != testCase.wantSend {
				t.Fatalf("SendsAccessToken = %v, want %v", got, testCase.wantSend)
			}
			if got := set.CarvesOut(testCase.url); got != testCase.wantCarveIn {
				t.Fatalf("CarvesOut = %v, want %v", got, testCase.wantCarveIn)
			}
		})
	}
}
