package reminders

import (
	"fmt"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/appid"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/message"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/personhash"
)

// Validation bounds. Key, URL, zone and tuple lengths are bytes (matching the
// SQL octet_length checks); labels are runes (matching char_length).
const (
	maxKeyBytes   = 128
	maxLabelRunes = 200
	maxURLBytes   = 2048
	maxZoneBytes  = 64
	maxTupleBytes = 2048
	maxStages     = 16
	maxSlotMinute = 1439
)

var (
	zonePattern           = regexp.MustCompile(`^[A-Za-z0-9_+\-/]+$`)
	periodKeyPattern      = regexp.MustCompile(`^rem1:[0-9a-f]{64}$`)
	snapshotIDPattern     = regexp.MustCompile(`^[0-9a-f]{32}$`)
	destinationRefPattern = regexp.MustCompile(`^[1-9][0-9]{0,18}$`)
)

// invalid builds a *ValidationError. This file never imports time/tzdata
// (DD-15): only the main package links it, and a test-only blank import keeps
// the reminders tests independent of host tzdata.
func invalid(field, format string, args ...any) *ValidationError {
	return &ValidationError{Field: field, Problem: fmt.Sprintf(format, args...)}
}

// normalizeTime is the stored-instant form: UTC, truncated to the microsecond.
func normalizeTime(instant time.Time) time.Time {
	return instant.UTC().Truncate(time.Microsecond)
}

func validateAppID(appID string) error {
	if err := appid.ValidateAppID(appID); err != nil {
		return invalid("app_id", "not a valid app id")
	}
	return nil
}

// validateText checks the shared text rules: valid UTF-8, no control characters.
func validateText(field, value string) error {
	if !utf8.ValidString(value) {
		return invalid(field, "must be valid UTF-8")
	}
	for _, character := range value {
		if unicode.IsControl(character) {
			return invalid(field, "must not contain control characters")
		}
	}
	return nil
}

// ValidateKey checks a group, item, type or other key for the HTTP layer.
func ValidateKey(field, key string) error {
	if len(key) < 1 || len(key) > maxKeyBytes {
		return invalid(field, "must be 1-%d bytes", maxKeyBytes)
	}
	return validateText(field, key)
}

// ValidateSnapshotID checks a snapshot id is 32 lowercase hex characters.
func ValidateSnapshotID(field, id string) error {
	if !snapshotIDPattern.MatchString(id) {
		return invalid(field, "must be 32 lowercase hex characters")
	}
	return nil
}

func validateOptionalKey(field, key string) error {
	if key == "" {
		return nil
	}
	return ValidateKey(field, key)
}

func validateLabel(field, label string) error {
	if err := validateText(field, label); err != nil {
		return err
	}
	if runes := utf8.RuneCountInString(label); runes < 1 || runes > maxLabelRunes {
		return invalid(field, "must be 1-%d characters", maxLabelRunes)
	}
	return nil
}

// validateLinkURL is the one link rule for group and item urls: empty means
// unset; otherwise the literal https:// prefix (the DB CHECK) plus the display
// rule a send applies (host, no userinfo, at most 2048 bytes).
func validateLinkURL(field, rawURL string) error {
	if rawURL == "" {
		return nil
	}
	if len(rawURL) > maxURLBytes {
		return invalid(field, "must be at most %d bytes", maxURLBytes)
	}
	if !utf8.ValidString(rawURL) || strings.ContainsRune(rawURL, 0) {
		return invalid(field, "must be valid UTF-8 without NUL")
	}
	if !strings.HasPrefix(rawURL, "https://") {
		return invalid(field, "must be an absolute https:// URL")
	}
	if err := message.ValidateDisplay(&message.Display{URL: rawURL}); err != nil {
		return invalid(field, "must be an absolute https:// URL with a host and no credentials")
	}
	return nil
}

func validateZone(field, zone string) error {
	if zone == "" {
		return nil
	}
	if len(zone) > maxZoneBytes {
		return invalid(field, "must be at most %d bytes", maxZoneBytes)
	}
	// "Local" would resolve against the host, so it is refused.
	if zone == "Local" {
		return invalid(field, "must be an IANA time zone name")
	}
	if !zonePattern.MatchString(zone) || strings.HasPrefix(zone, "posix/") || strings.HasPrefix(zone, "right/") {
		return invalid(field, "must be an IANA time zone name")
	}
	if _, err := time.LoadLocation(zone); err != nil {
		return invalid(field, "must be an IANA time zone name")
	}
	return nil
}

func validateHashes(field string, hashes []string) error {
	seen := make(map[string]struct{}, len(hashes))
	for _, hash := range hashes {
		if !personhash.IsHash(hash) {
			return invalid(field, "contains a malformed person hash")
		}
		if _, dup := seen[hash]; dup {
			return invalid(field, "contains a duplicate")
		}
		seen[hash] = struct{}{}
	}
	return nil
}

func validateTarget(target Target) error {
	switch target.Kind {
	case TargetPerson:
		if !personhash.IsHash(target.Ref) {
			return invalid("target.ref", "must be a person hash for a person target")
		}
	case TargetGroupDestination:
		if !destinationRefPattern.MatchString(target.Ref) {
			return invalid("target.ref", "must be a decimal destination id for a group_destination target")
		}
	default:
		return invalid("target.kind", "unknown target kind")
	}
	return nil
}

func validateFireKey(key FireKey) error {
	if err := validateAppID(key.AppID); err != nil {
		return err
	}
	if err := validateTarget(key.Target); err != nil {
		return err
	}
	if err := ValidateKey("type_id", key.TypeID); err != nil {
		return err
	}
	if err := validateOptionalKey("item_key", key.ItemKey); err != nil {
		return err
	}
	return validateOptionalKey("group_key", key.GroupKey)
}

func validateCursorKey(key CursorKey) error {
	if err := validateAppID(key.AppID); err != nil {
		return err
	}
	if err := validateTarget(key.Target); err != nil {
		return err
	}
	if err := ValidateKey("group_key", key.GroupKey); err != nil {
		return err
	}
	return ValidateKey("type_id", key.TypeID)
}

func validateGroups(appID string, groups []Group) error {
	if err := validateAppID(appID); err != nil {
		return err
	}
	seen := make(map[string]struct{}, len(groups))
	for _, group := range groups {
		if err := validateGroupFields(group); err != nil {
			return err
		}
		if _, dup := seen[group.Key]; dup {
			return invalid("group.key", "duplicate key in batch")
		}
		seen[group.Key] = struct{}{}
	}
	return nil
}

// validateGroupFields holds every per-group field rule.
func validateGroupFields(group Group) error {
	if err := ValidateKey("group.key", group.Key); err != nil {
		return err
	}
	if err := validateLabel("group.label", group.Label); err != nil {
		return err
	}
	if err := validateZone("group.time_zone", group.TimeZone); err != nil {
		return err
	}
	if err := validateLinkURL("group.url", group.URL); err != nil {
		return err
	}
	if err := validateHashes("group.members", group.Members); err != nil {
		return err
	}
	return validateGroupDestinations(group.Destinations)
}

func validateGroupDestinations(destinations []GroupDestination) error {
	seen := make(map[int64]struct{}, len(destinations))
	for _, destination := range destinations {
		if destination.DestinationID <= 0 {
			return invalid("group.destinations.destination_id", "must be positive")
		}
		if _, dup := seen[destination.DestinationID]; dup {
			return invalid("group.destinations.destination_id", "contains a duplicate")
		}
		seen[destination.DestinationID] = struct{}{}
		if destination.SlotMinute < 0 || destination.SlotMinute > maxSlotMinute {
			return invalid("group.destinations.slot_minute", "must be 0-%d", maxSlotMinute)
		}
		typeSeen := make(map[string]struct{}, len(destination.EnabledTypes))
		for _, typeID := range destination.EnabledTypes {
			if err := ValidateKey("group.destinations.enabled_types", typeID); err != nil {
				return err
			}
			if _, dup := typeSeen[typeID]; dup {
				return invalid("group.destinations.enabled_types", "contains a duplicate")
			}
			typeSeen[typeID] = struct{}{}
		}
	}
	return nil
}

func validateItems(appID string, items []Item) error {
	if err := validateAppID(appID); err != nil {
		return err
	}
	seen := make(map[string]struct{}, len(items))
	for _, item := range items {
		if err := validateItem(item); err != nil {
			return err
		}
		if _, dup := seen[item.Key]; dup {
			return invalid("item.key", "duplicate key in batch")
		}
		seen[item.Key] = struct{}{}
	}
	return nil
}

// validateItem is validateItemFields plus the stored-item expiry requirement.
func validateItem(item Item) error {
	if err := validateItemFields(item); err != nil {
		return err
	}
	if item.ExpiresAt.IsZero() {
		return invalid("item.expires_at", "must be set")
	}
	return nil
}

// validateItemFields holds every item field rule except the expires_at
// requirement (batch items get a server-computed expiry).
func validateItemFields(item Item) error {
	if err := ValidateKey("item.key", item.Key); err != nil {
		return err
	}
	if err := ValidateKey("item.group_key", item.GroupKey); err != nil {
		return err
	}
	if err := ValidateKey("item.type_id", item.TypeID); err != nil {
		return err
	}
	if err := validateLabel("item.label", item.Label); err != nil {
		return err
	}
	if err := validateLinkURL("item.url", item.URL); err != nil {
		return err
	}
	if item.ActorPersonHash != "" && !personhash.IsHash(item.ActorPersonHash) {
		return invalid("item.actor_person_hash", "malformed person hash")
	}
	if len(item.Stages) < 1 || len(item.Stages) > maxStages {
		return invalid("item.stages", "must have 1-%d stages", maxStages)
	}
	stageNames := make(map[string]struct{}, len(item.Stages))
	for _, stage := range item.Stages {
		if err := ValidateKey("item.stages.name", stage.Name); err != nil {
			return err
		}
		if _, dup := stageNames[stage.Name]; dup {
			return invalid("item.stages.name", "contains a duplicate")
		}
		stageNames[stage.Name] = struct{}{}
		if stage.At.IsZero() {
			return invalid("item.stages.at", "must be set")
		}
	}
	return validateHashes("item.audience", item.Audience)
}

func validateClaim(claim FireClaim) error {
	if err := validateFireKey(claim.Key); err != nil {
		return err
	}
	if !periodKeyPattern.MatchString(claim.PeriodKey) {
		return invalid("period_key", "must match rem1:<64 hex>")
	}
	if len(claim.PeriodTuple) < 1 || len(claim.PeriodTuple) > maxTupleBytes {
		return invalid("period_tuple", "must be 1-%d bytes", maxTupleBytes)
	}
	if !utf8.ValidString(claim.PeriodTuple) || strings.ContainsRune(claim.PeriodTuple, 0) {
		return invalid("period_tuple", "must be valid UTF-8 without NUL")
	}
	if claim.SlotAt.IsZero() {
		return invalid("slot_at", "must be set")
	}
	if err := validateZone("zone", claim.Zone); err != nil {
		return err
	}
	if claim.ReclaimBefore.IsZero() {
		return invalid("reclaim_before", "must be set")
	}
	return nil
}

// validateCompletion checks the status/outcome/reason pairing (fail closed:
// anything not explicitly allowed is refused).
func validateCompletion(completion FireCompletion) error {
	if completion.ClaimedAt.IsZero() {
		return invalid("claimed_at", "must be set")
	}
	if completion.CursorAt != nil && completion.CursorAt.IsZero() {
		return invalid("cursor_at", "must not be the zero time")
	}
	switch completion.Status {
	case StatusSent:
		if completion.Outcome != OutcomeSent && completion.Outcome != OutcomeSentFallback {
			return invalid("outcome", "a sent completion needs outcome sent or sent_fallback")
		}
		if completion.Reason != "" {
			return invalid("reason", "a sent completion has no reason")
		}
	case StatusFailed:
		if completion.Outcome != OutcomeFailed {
			return invalid("outcome", "a failed completion needs outcome failed")
		}
		if !IsReclaimableReason(completion.Reason) {
			return invalid("reason", "a failed completion needs a re-claimable reason")
		}
	case StatusSkipped:
		if completion.Outcome != OutcomeSkipped {
			return invalid("outcome", "a skipped completion needs outcome skipped")
		}
		if !IsTerminalReason(completion.Reason) {
			return invalid("reason", "a skipped completion needs a terminal skip reason")
		}
	default:
		return invalid("status", "a completion must be sent, failed or skipped")
	}
	if completion.CursorAt != nil && completion.Status != StatusSent {
		return invalid("cursor_at", "only a sent completion may advance the cursor")
	}
	return nil
}
