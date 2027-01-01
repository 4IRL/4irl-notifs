// Package personhash derives the stable, opaque per-person identifier the
// personalized notification model keys on. The ntfy username and every
// per-user topic embed a hash of the person's email — never the raw email —
// so topics and usernames leak nothing while remaining deterministic: the
// same person resolves to the same ntfy user from any 4IRL app, with no
// lookup database on the provisioning path.
package personhash

import (
	"crypto/sha256"
	"encoding/base32"
	"regexp"
	"strings"
	"unicode"
)

// personHashPattern is the required shape of a person hash: 16 characters of the
// lowercased RFC 4648 base32 alphabet. It matches provisioning-api's
// personHashPattern.
var personHashPattern = regexp.MustCompile(`^[a-z2-7]{16}$`)

// hashLength is how many characters of the base32-encoded digest form the
// person hash: 16 characters (80 bits) — comfortably collision-free for a
// personal app family while keeping topic names short.
const hashLength = 16

// ntfyUserPrefix namespaces derived ntfy usernames so they are recognizable
// and cannot collide with app publisher identities ("{app_id}-publisher").
const ntfyUserPrefix = "u_"

// Normalize canonicalizes an email address for hashing and storage:
// surrounding whitespace is trimmed and the address is lowercased. This is
// the single normalization rule shared across the stack (the person-service
// Worker applies the same rule before persisting).
func Normalize(email string) string {
	return strings.ToLower(strings.TrimSpace(email))
}

// maxEmailLength is the stack-wide maximum accepted email length.
const maxEmailLength = 254

// ValidEmail reports whether email is well-formed per the stack-wide rule:
// after trimming surrounding whitespace and lowercasing, the address must be
// non-empty, at most 254 bytes, contain no internal whitespace, and contain
// exactly one "@" with a non-empty local part and a non-empty domain part.
//
// It ports provisioning-api internal/validation.IsValidEmail in behavior. Go
// internal/ rules block importing it across modules, so the rule is duplicated
// here, following the repo's duplication convention; keep the two in step.
func ValidEmail(email string) bool {
	normalized := Normalize(email)
	if normalized == "" || len(normalized) > maxEmailLength {
		return false
	}
	if strings.IndexFunc(normalized, unicode.IsSpace) != -1 {
		return false
	}
	if strings.Count(normalized, "@") != 1 {
		return false
	}
	localPart, domainPart, _ := strings.Cut(normalized, "@")
	return localPart != "" && domainPart != ""
}

// Hash returns the person hash for an email address:
// lowercase(base32(sha256(Normalize(email))))[:16], i.e. 16 characters of
// the lowercased RFC 4648 base32 alphabet ([a-z2-7]).
func Hash(email string) string {
	digest := sha256.Sum256([]byte(Normalize(email)))
	encoded := base32.StdEncoding.EncodeToString(digest[:])
	return strings.ToLower(encoded[:hashLength])
}

// IsHash reports whether value has the shape of a person hash (16 characters of
// [a-z2-7]). It checks shape only, not that any person has this hash.
func IsHash(value string) bool {
	return personHashPattern.MatchString(value)
}

// PersonChannelTopic returns the ntfy topic a person receives an app's channel
// on: "{appID}-{hash}-{channel}". It mirrors provisioning-api
// ntfycli.PersonChannelTopic; Go internal/ rules block importing it across
// modules.
func PersonChannelTopic(appID, hash, channel string) string {
	return appID + "-" + hash + "-" + channel
}

// MaxTopicLength is ntfy's cap on a topic name.
const MaxTopicLength = 64

// PersonTopicTooLong reports whether the topic "{appID}-{hash}-{channel}" of a
// person hash would exceed ntfy's topic limit.
func PersonTopicTooLong(appID, channel string) bool {
	return len(appID)+1+hashLength+1+len(channel) > MaxTopicLength
}

// NtfyUserFromHash returns the global ntfy username for a person hash:
// "u_" + hash. Callers that already hold the hash (rather than the email)
// use this so the "u_" prefix stays single-sourced here.
func NtfyUserFromHash(hash string) string {
	return ntfyUserPrefix + hash
}

// HashFromNtfyUser is the inverse of NtfyUserFromHash: it returns the person hash
// inside a derived ntfy user id, and ok only for "u_" followed by a valid hash.
func HashFromNtfyUser(userID string) (string, bool) {
	hash, found := strings.CutPrefix(userID, ntfyUserPrefix)
	if !found || !IsHash(hash) {
		return "", false
	}
	return hash, true
}

// NtfyUser returns the global ntfy username for an email address:
// "u_" + Hash(email). One ntfy user per person, shared by every 4IRL app.
func NtfyUser(email string) string {
	return NtfyUserFromHash(Hash(email))
}
