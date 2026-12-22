package heartbeat

import (
	"net/netip"
	"net/url"
	"strings"
	"unicode"
)

// NormalizeHostname lowercases host and strips exactly one trailing dot.
func NormalizeHostname(host string) string {
	return strings.TrimSuffix(strings.ToLower(host), ".")
}

// NormalizeAccessHost validates and normalises an operator-supplied Access
// hostname. It returns a *ValidationError whose message names the class of
// problem and never echoes the input. Checks run in a fixed order.
func NormalizeAccessHost(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	switch {
	case trimmed == "":
		return "", accessHostError(MessageAccessHostRequired)
	case strings.IndexFunc(trimmed, isSpaceOrControl) >= 0:
		return "", accessHostError(MessageAccessHostControlChars)
	case strings.Contains(trimmed, "://"):
		return "", accessHostError(MessageAccessHostHostnameOnly)
	case strings.Contains(trimmed, "@"):
		return "", accessHostError(MessageAccessHostUserinfo)
	case strings.ContainsAny(trimmed, "/?#"):
		return "", accessHostError(MessageAccessHostPath)
	case strings.Contains(trimmed, "*"):
		return "", accessHostError(MessageAccessHostWildcard)
	case !isASCII(trimmed):
		return "", accessHostError(MessageAccessHostCharacters)
	}

	host := NormalizeHostname(trimmed)
	switch {
	case looksLikeIPAddress(host):
		return "", accessHostError(MessageAccessHostIPAddress)
	case strings.Contains(host, ":"):
		return "", accessHostError(MessageAccessHostPort)
	case host == "" || strings.HasPrefix(host, ".") || strings.HasSuffix(host, ".") || strings.Contains(host, ".."):
		return "", accessHostError(MessageAccessHostEmptyLabel)
	case host == "localhost" || strings.HasSuffix(host, ".localhost"):
		return "", accessHostError(MessageAccessHostLocalhost)
	case !validHostCharacters(host):
		return "", accessHostError(MessageAccessHostCharacters)
	case !validHostLengths(host):
		return "", accessHostError(MessageAccessHostLength)
	case !strings.Contains(host, "."):
		return "", accessHostError(MessageAccessHostSingleLabel)
	}
	return host, nil
}

func accessHostError(message string) error {
	return &ValidationError{Message: message}
}

func isSpaceOrControl(char rune) bool {
	return char <= 0x20 || char == 0x7f
}

func isASCII(text string) bool {
	for _, char := range text {
		if char > unicode.MaxASCII {
			return false
		}
	}
	return true
}

func isControlRune(char rune) bool {
	return char < 0x20 || char == 0x7f
}

// looksLikeIPAddress reports an IP literal (optionally bracketed) or a numeric
// dotted form a browser-style parser would read as IPv4.
func looksLikeIPAddress(host string) bool {
	candidate := host
	if strings.HasPrefix(candidate, "[") && strings.HasSuffix(candidate, "]") {
		candidate = candidate[1 : len(candidate)-1]
	}
	if _, err := netip.ParseAddr(candidate); err == nil {
		return true
	}
	finalLabel := host[strings.LastIndex(host, ".")+1:]
	if finalLabel == "" {
		return false
	}
	if strings.HasPrefix(finalLabel, "0x") {
		return true
	}
	return strings.Trim(finalLabel, "0123456789") == ""
}

func validHostCharacters(host string) bool {
	for _, char := range host {
		isLower := char >= 'a' && char <= 'z'
		isDigit := char >= '0' && char <= '9'
		if !isLower && !isDigit && char != '.' && char != '-' {
			return false
		}
	}
	for _, label := range strings.Split(host, ".") {
		if strings.HasPrefix(label, "-") || strings.HasSuffix(label, "-") {
			return false
		}
	}
	return true
}

func validHostLengths(host string) bool {
	if len(host) > maxDNSNameLength {
		return false
	}
	for _, label := range strings.Split(host, ".") {
		if len(label) > maxDNSLabelLength {
			return false
		}
	}
	return true
}

// AccessHostSet is the registered Cloudflare Access hostnames, already normalised.
type AccessHostSet map[string]struct{}

// NewAccessHostSet builds a set from hosts, normalising each with NormalizeHostname.
func NewAccessHostSet(hosts []string) AccessHostSet {
	set := make(AccessHostSet, len(hosts))
	for _, host := range hosts {
		set[NormalizeHostname(host)] = struct{}{}
	}
	return set
}

// Matches is the shared host-match predicate: rawURL parses, its port is empty or
// 443, and its normalised hostname is in the set. It ignores the scheme.
func (set AccessHostSet) Matches(rawURL string) bool {
	if len(set) == 0 {
		return false
	}
	parsed, err := url.Parse(rawURL)
	if err != nil {
		return false
	}
	if port := parsed.Port(); port != "" && port != "443" {
		return false
	}
	if !isASCII(parsed.Hostname()) {
		return false
	}
	host := NormalizeHostname(parsed.Hostname())
	if host == "" {
		return false
	}
	_, found := set[host]
	return found
}

// SendsAccessToken reports whether the outside watchdog may attach the dedicated
// Access token to a probe of rawURL, which makes the check watchdog-owned.
//
// It is the single ownership predicate and has three callers: the VPS prober (skips the probe, the
// outside watchdog is the verdict), the watchdog targets handler (send_access_token) and the checker
// tick (both SettleWatchdogOwned and AdvanceDue leave an owned check alone). Changing this rule changes
// all three at once; never copy it.
func (set AccessHostSet) SendsAccessToken(rawURL string, external, hasOwnToken bool) bool {
	return external && !hasOwnToken && set.CarvesOut(rawURL)
}

// CarvesOut reports whether rawURL is an https URL on a registered host, so the
// external opt-in Access refusal is skipped.
func (set AccessHostSet) CarvesOut(rawURL string) bool {
	parsed, err := url.Parse(rawURL)
	if err != nil || parsed.Scheme != "https" {
		return false
	}
	return set.Matches(rawURL)
}
