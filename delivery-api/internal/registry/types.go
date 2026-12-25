// Package registry holds the operator-managed delivery registry: destinations
// (ntfy, Discord, webhook) and routes (app pattern and channel pattern mapped
// to a set of destinations). types.go, validate.go, mask.go and match.go are
// pure domain logic (types, validation, secret masking and route matching)
// with no I/O. pgstore.go holds the Postgres store and service.go the
// orchestration (sealing, logging).
package registry

import (
	"context"
	"errors"
	"fmt"
	"time"
)

// Destination types accepted by the registry.
const (
	// TypeNtfy is a destination that publishes to an ntfy topic.
	TypeNtfy = "ntfy"
	// TypeDiscord is a destination that posts to a Discord webhook.
	TypeDiscord = "discord"
	// TypeWebhook is a destination that posts a signed request to an HTTPS URL.
	TypeWebhook = "webhook"
	// TypeWebpush is a personal destination that delivers a Web Push message to
	// one browser or phone subscription.
	TypeWebpush = "webpush"
)

// PersonalOnly reports whether destinationType exists only as a personal
// destination (never as an operator destination and never shared with other
// apps). Only webpush is; every other or unknown type is false.
func PersonalOnly(destinationType string) bool {
	return destinationType == TypeWebpush
}

// Owner kinds: who manages a destination, route or heartbeat check. An
// app-owned object carries the owning app id beside the kind.
const (
	// OwnerOperator is an object managed by the operator (the admin API).
	OwnerOperator = "operator"
	// OwnerApp is an object managed by exactly one app (its OwnerAppID).
	OwnerApp = "app"
)

// Destination kinds: business destinations carry app traffic; health destinations
// carry operational alerts and have stricter app-key rules.
const (
	// KindBusiness is a destination for app business traffic.
	KindBusiness = "business"
	// KindHealth is a destination for health and heartbeat alerts.
	KindHealth = "health"
)

// Manifest forms: how an app's manifest declared a destination.
const (
	// ManifestFormEnv is a destination whose URL the manifest supplies on every deploy.
	ManifestFormEnv = "env"
	// ManifestFormRuntime is a destination whose URL is filled in the hub; deploys leave it alone.
	ManifestFormRuntime = "runtime"
)

// ValidateManifestForm returns a ValidationError unless value is a known manifest form. The message never
// echoes the value.
func ValidateManifestForm(value string) error {
	switch value {
	case ManifestFormEnv, ManifestFormRuntime:
		return nil
	default:
		return &ValidationError{Message: "invalid manifest_form"}
	}
}

// Actors recorded in disabled_by, filled_by and last_changed_by.
const (
	// ActorApp is a change made with an app key.
	ActorApp = "app"
	// ActorOperator is a change made through the admin API.
	ActorOperator = "operator"
	// ActorSystem is a change made by the service itself (a 410 disable).
	ActorSystem = "system"
)

// Destination states in DestinationView.State.
const (
	// StatePending is an enabled destination that has no URL yet.
	StatePending = "pending"
	// StateActive is an enabled destination with a URL.
	StateActive = "active"
	// StateDisabled is a disabled destination, whether or not it has a URL.
	StateDisabled = "disabled"
)

// RecipientDestinationName is the synthetic destination_name of a to.recipient
// delivery; '@' is outside destinationNamePattern, so no operator destination
// can collide with it.
const RecipientDestinationName = "@recipient"

// BroadcastDestinationName is the synthetic destination_name of a to.broadcast
// delivery; '@' is outside destinationNamePattern, so no operator destination
// can collide with it.
const BroadcastDestinationName = "@broadcast"

// broadcastTopicSuffix is appended to an app id to form its broadcast ntfy topic.
const broadcastTopicSuffix = "-broadcast"

// BroadcastTopic is the ntfy topic every to.broadcast message of appID is
// published to. It can exceed ntfy's 64-character topic cap for a long app id;
// callers check the length.
func BroadcastTopic(appID string) string {
	return appID + broadcastTopicSuffix
}

// Sentinel errors returned by the registry service and store. Handlers map
// them to HTTP statuses at a single chokepoint.
var (
	// ErrDestinationNotFound means no destination has the requested name or id.
	ErrDestinationNotFound = errors.New("destination not found")
	// ErrDestinationExists means a destination with that name already exists.
	ErrDestinationExists = errors.New("destination already exists")
	// ErrDestinationInUse means something (a route, a heartbeat check or a reminder group) still
	// references the destination.
	ErrDestinationInUse = errors.New("destination is in use")
	// ErrDestinationDisabled means the destination exists but is disabled.
	ErrDestinationDisabled = errors.New("destination is disabled")
	// ErrUnknownDestination means a name in a route or envelope does not name
	// an existing destination.
	ErrUnknownDestination = errors.New("unknown destination")
	// ErrRotationUnsupported means the destination type has no signing secret
	// to rotate (only webhook destinations do).
	ErrRotationUnsupported = errors.New("destination type does not support rotation")
	// ErrRouteNotFound means no route has the requested id.
	ErrRouteNotFound = errors.New("route not found")
	// ErrRouteExists means a route with that app and channel pattern exists.
	ErrRouteExists = errors.New("route already exists")
	// ErrNoPublisher means an app has no ntfy publisher token. It lives here
	// rather than in the publisher package so dispatch and message can match it
	// without importing publisher.
	ErrNoPublisher = errors.New("app has no ntfy publisher")
	// ErrCheckViolation means the database refused a write on a CHECK constraint
	// (SQLSTATE 23514), for example an app-owned route whose app_pattern is not its
	// owner's id. It is a client-correctable conflict, not a server fault.
	ErrCheckViolation = errors.New("request violates a data constraint")
	// ErrURLCheckUnavailable means an app-supplied destination URL had to be
	// checked at registration time but no checker is configured. It fails closed:
	// nothing is written.
	ErrURLCheckUnavailable = errors.New("destination url check unavailable")
	// ErrDestinationPending means the destination has no URL yet, so a send to it or a
	// secret rotation cannot proceed.
	ErrDestinationPending = errors.New("destination has no URL yet")
	// ErrKindImmutable means an app key tried to change a destination's kind.
	ErrKindImmutable = errors.New("destination kind cannot be changed by an app key")
	// ErrOperatorDisabled means an app key tried to patch or rotate a destination the operator disabled.
	ErrOperatorDisabled = errors.New("destination was disabled by the operator")
	// ErrHealthSecretOperatorOnly means an app key tried to write the secrets of a health destination
	// (create with a URL, set, replace or rotate); only the operator may.
	ErrHealthSecretOperatorOnly = errors.New("health destination URL can only be set by the operator")
	// ErrHealthDeleteOperatorOnly means an app key tried to delete a filled health destination.
	ErrHealthDeleteOperatorOnly = errors.New("filled health destination can only be deleted by the operator")
	// ErrDestinationAlreadyFilled means a URL copy targeted a destination that already has a URL.
	ErrDestinationAlreadyFilled = errors.New("the target already has a URL")
	// ErrCopySourceUnavailable means a URL copy's source can't be used: missing, pending, another owner,
	// another type, the same row, or unreadable.
	ErrCopySourceUnavailable = errors.New(
		"the source can't be copied: missing, pending, another owner, another type, the same row, or unreadable")
	// ErrOperatorDestinationNotShareable means the operator tried to share an operator-owned destination,
	// which every app can already use.
	ErrOperatorDestinationNotShareable = errors.New("operator destinations are usable by every app")
	// ErrSharedAppIsOwner means the operator tried to share a destination with its own owner app.
	ErrSharedAppIsOwner = errors.New("the owner app already uses this destination")
	// ErrUnknownApp means an app id to share with is not a known app.
	ErrUnknownApp = errors.New("unknown app")
	// ErrAppLookupUnavailable means the known-app lookup failed or is not configured; sharing fails closed.
	ErrAppLookupUnavailable = errors.New("app lookup unavailable")
)

// MaxSharedApps caps the apps one destination can be shared with.
const MaxSharedApps = 20

// SharedAppInUseError means an unshare was refused because the app's heartbeat checks or routes still link
// the destination. Nothing changed.
type SharedAppInUseError struct {
	AppID  string
	Checks int
	Routes int
}

// Error returns the operator-facing message.
func (inUse *SharedAppInUseError) Error() string {
	return fmt.Sprintf("%s still uses this destination in %d heartbeat check(s) and %d route(s)",
		inUse.AppID, inUse.Checks, inUse.Routes)
}

// AppLookup reports whether an app id is a known app (approved binding or registered). main.go's knownApps
// satisfies it; an error means the answer is unknown and callers fail closed.
type AppLookup interface {
	Exists(ctx context.Context, appID string) (bool, error)
}

// URLSuggestion is a filled destination of the same app and type whose stored URL can be copied into a
// waiting destination. MaskedURL is the masked form only; the URL itself never leaves the hub.
type URLSuggestion struct {
	Name      string `json:"name"`
	Kind      string `json:"kind"`
	MaskedURL string `json:"masked_url"`
	Enabled   bool   `json:"enabled"`
	// Fingerprint is 8 lowercase hex characters of the keyed digest of the stored URL.
	Fingerprint string `json:"fingerprint"`
}

// ValidationError reports a request field that failed validation. Message is
// safe to return to the client: it names the field, never its value.
type ValidationError struct {
	// Message names the offending field, for example "invalid config.topic".
	Message string
}

// Error returns the validation message.
func (validationError *ValidationError) Error() string { return validationError.Message }

// StoredDestination is a destination as persisted. SealedSecrets holds the
// AES-GCM sealed JSON object of every secret field and is never serialized.
type StoredDestination struct {
	ID             int64
	Name           string
	Type           string
	Config         map[string]string
	SealedSecrets  []byte `json:"-"`
	Enabled        bool
	DisabledReason *string
	// OwnerKind is OwnerOperator or OwnerApp; an empty value is stored as
	// OwnerOperator. OwnerAppID is set exactly when OwnerKind is OwnerApp.
	OwnerKind  string
	OwnerAppID *string
	// SharedApps are the extra app ids allowed to use an app-owned destination
	// (operator-managed, sorted, never nil after a store read).
	SharedApps []string
	CreatedAt  time.Time
	UpdatedAt  time.Time
	// Kind is KindBusiness or KindHealth; an empty value is stored as KindHealth.
	Kind string
	// DisabledBy is the actor that disabled the row; nil exactly when enabled.
	DisabledBy *string
	// FilledBy is the actor that last wrote the secrets; nil exactly when pending.
	FilledBy *string
	// ManifestDeclared is true for rows an app manifest declared.
	ManifestDeclared bool
	// ManifestForm is how the manifest declared the row (ManifestFormEnv or ManifestFormRuntime); nil is
	// unknown: an operator row, or an app row whose deploy has not reported yet.
	ManifestForm *string
	// LastChangedBy is ActorApp or ActorOperator; an empty value is stored as ActorOperator.
	LastChangedBy string
	LastChangedAt time.Time
}

// Pending reports whether the destination has no URL yet (no stored secrets).
func (destination StoredDestination) Pending() bool { return destination.SealedSecrets == nil }

// StoredRoute is a route as persisted, with its destination ids and names
// resolved by the store.
type StoredRoute struct {
	ID               int64
	AppPattern       string
	ChannelPattern   string
	DestinationIDs   []int64
	DestinationNames []string
	Enabled          bool
	// OwnerKind is OwnerOperator or OwnerApp; an empty value is stored as
	// OwnerOperator. OwnerAppID is set exactly when OwnerKind is OwnerApp.
	OwnerKind  string
	OwnerAppID *string
	CreatedAt  time.Time
	UpdatedAt  time.Time
}

// DestinationView is the public representation of a destination. Secrets are
// always masked: the plaintext never leaves the service.
type DestinationView struct {
	ID             int64             `json:"id"`
	Name           string            `json:"name"`
	Type           string            `json:"type"`
	State          string            `json:"state"`
	Pending        bool              `json:"pending"`
	Kind           string            `json:"kind"`
	Enabled        bool              `json:"enabled"`
	DisabledReason *string           `json:"disabled_reason"`
	FilledBy       *string           `json:"filled_by"`
	DisabledBy     *string           `json:"disabled_by"`
	LastChangedBy  string            `json:"last_changed_by"`
	LastChangedAt  time.Time         `json:"last_changed_at"`
	Config         map[string]string `json:"config"`
	Secrets        map[string]string `json:"secrets"`
	OwnerKind      string            `json:"owner_kind"`
	OwnerAppID     *string           `json:"owner_app_id"`
	// ManifestDeclared is true for a row an app manifest declared.
	ManifestDeclared bool      `json:"manifest_declared"`
	ManifestForm     *string   `json:"manifest_form"`
	CreatedAt        time.Time `json:"created_at"`
	UpdatedAt        time.Time `json:"updated_at"`
}

// Sources of a SharedDestination entry.
const (
	// SharedSourceDestination is a registry destination.
	SharedSourceDestination = "destination"
	// SharedSourcePersonal is a personal destination (shown by label only).
	SharedSourcePersonal = "personal"
)

// SharedDestination is another destination that stores the same URL as a listed row. It carries nothing
// beyond a name, a source tag and the enabled flag: never an owner, a person or an id.
type SharedDestination struct {
	Name    string `json:"name"`
	Source  string `json:"source"`
	Enabled bool   `json:"enabled"`
}

// AdminDestinationView is the operator-only representation of a destination: the public view plus how
// many deliveries wait on it, a URL fingerprint and the destinations sharing that URL. Apps never receive
// these fields; the app methods return DestinationView.
type AdminDestinationView struct {
	DestinationView
	// WaitingCount is the number of parked deliveries; always present, 0 when none.
	WaitingCount int `json:"waiting_count"`
	// OldestWaitingAt is the oldest parked_at among them; null when none.
	OldestWaitingAt *time.Time `json:"oldest_waiting_at"`
	// Fingerprint is 8 lowercase hex characters of the keyed digest of the stored URL; null when the row has
	// no readable URL or no fingerprint key is configured.
	Fingerprint *string `json:"fingerprint"`
	// SharedWith lists the other destinations with the same URL: only computed by the admin list, an empty
	// (non-nil) slice when none, null when unknown (never computed, or the lookup failed).
	SharedWith []SharedDestination `json:"shared_with"`
	// SharedApps are the extra app ids the operator allowed to use this app-owned destination: sorted, always
	// an array (empty when none, never null). Operator-only; the app view never carries it.
	SharedApps []string `json:"shared_apps"`
}

// ParkedSummary is one destination's parked-delivery summary.
type ParkedSummary struct {
	WaitingCount    int
	OldestWaitingAt *time.Time
}

// PendingHealthSummary is one pending (no URL) health destination with parked deliveries.
type PendingHealthSummary struct {
	DestinationID   int64
	Name            string
	OwnerAppID      *string
	Enabled         bool
	WaitingCount    int
	OldestWaitingAt time.Time
}

// RouteView is the public representation of a route.
type RouteView struct {
	ID             int64     `json:"id"`
	AppPattern     string    `json:"app_pattern"`
	ChannelPattern string    `json:"channel_pattern"`
	Destinations   []string  `json:"destinations"`
	Enabled        bool      `json:"enabled"`
	OwnerKind      string    `json:"owner_kind"`
	OwnerAppID     *string   `json:"owner_app_id"`
	CreatedAt      time.Time `json:"created_at"`
	UpdatedAt      time.Time `json:"updated_at"`
}

// ResolvedDestination is a destination with its secrets decrypted, handed to
// sinks only. It carries plaintext secrets and must never be serialized,
// logged or returned from an API; it deliberately has no JSON tags.
type ResolvedDestination struct {
	ID      int64
	Name    string
	Type    string
	Config  map[string]string
	Secrets map[string]string
	// Pending is true when the destination has no URL yet; Secrets is then empty.
	Pending bool
}
