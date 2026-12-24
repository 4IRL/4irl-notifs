// Package webpush holds the pure building blocks for sending a Web Push
// notification: the push-service host allowlist, subscription key parsing,
// RFC 8291 encryption and RFC 8292 VAPID signing. It is a leaf package: it
// imports the standard library and jwt only, never registry, sink or dispatch.
package webpush

import (
	"errors"
	"net/url"
	"strings"
)

var (
	// ErrEndpointMalformed means the endpoint is not a well-formed https push
	// URL. The text is fixed and never quotes the endpoint.
	ErrEndpointMalformed = errors.New("webpush: endpoint is malformed")
	// ErrEndpointNotAllowed means the endpoint is well formed but its host is
	// not a known push service. The text is fixed and never quotes the endpoint.
	ErrEndpointNotAllowed = errors.New("webpush: endpoint host is not an allowed push service")
)

const (
	applePushSuffix   = "push.apple.com"
	windowsPushSuffix = "notify.windows.com"
)

var exactPushHosts = map[string]bool{
	"fcm.googleapis.com":                true,
	"updates.push.services.mozilla.com": true,
}

// CheckEndpoint reports whether endpoint is an https URL on a known push
// service. Structural checks run before the host allowlist, so an endpoint
// that is both malformed and not allowed reports ErrEndpointMalformed.
func CheckEndpoint(endpoint string) error {
	parsed, err := url.Parse(endpoint)
	if err != nil {
		return ErrEndpointMalformed
	}
	if parsed.Scheme != "https" || parsed.User != nil || strings.Contains(endpoint, "#") ||
		strings.Contains(parsed.Host, "%") || strings.Contains(rawAuthority(endpoint), "%") {
		return ErrEndpointMalformed
	}
	if port := parsed.Port(); port != "" && port != "443" {
		return ErrEndpointMalformed
	}
	if parsed.Path == "" && parsed.RawQuery == "" {
		return ErrEndpointMalformed
	}
	host, ok := asciiLower(parsed.Hostname())
	if !ok || host == "" || strings.HasSuffix(host, ".") {
		return ErrEndpointMalformed
	}
	if exactPushHosts[host] || isSubdomainOf(host, applePushSuffix) || isSubdomainOf(host, windowsPushSuffix) {
		return nil
	}
	return ErrEndpointNotAllowed
}

// IsApplePushHost reports whether host is a strict subdomain of push.apple.com
// (case-insensitive). A trailing-dot host is false, consistent with
// CheckEndpoint refusing it.
func IsApplePushHost(host string) bool {
	lower, ok := asciiLower(host)
	return ok && isSubdomainOf(lower, applePushSuffix)
}

// asciiLower lowercases A-Z only. It reports false for any byte that is not a
// letter, digit, dot, hyphen, or colon (IPv6 literal), so a non-ASCII rune
// (such as U+0130) can never fold into an allowed host.
func asciiLower(host string) (string, bool) {
	out := make([]byte, len(host))
	for i := 0; i < len(host); i++ {
		char := host[i]
		switch {
		case char >= 'A' && char <= 'Z':
			char += 'a' - 'A'
		case char >= 'a' && char <= 'z', char >= '0' && char <= '9', char == '.', char == '-', char == ':':
		default:
			return "", false
		}
		out[i] = char
	}
	return string(out), true
}

// rawAuthority returns the text between "//" and the next "/", "?" or "#", so
// a percent-encoded host is caught before url.Parse decodes it.
func rawAuthority(endpoint string) string {
	_, rest, found := strings.Cut(endpoint, "//")
	if !found {
		return ""
	}
	if i := strings.IndexAny(rest, "/?#"); i >= 0 {
		rest = rest[:i]
	}
	return rest
}

// isSubdomainOf is true only at a label boundary: "a.suffix" but never the
// bare suffix, "evilsuffix" or a host that merely contains the suffix.
func isSubdomainOf(host, suffix string) bool {
	label, ok := strings.CutSuffix(host, "."+suffix)
	return ok && label != "" && !strings.HasPrefix(label, ".") &&
		!strings.HasSuffix(label, ".") && !strings.Contains(label, "..")
}
