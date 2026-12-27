package registry

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"slices"
	"strings"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/seal"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/urlfingerprint"
)

const (
	// secretsAADPrefix prefixes the additional authenticated data of every sealed
	// destination secret blob. The destination name follows it, so a blob cannot
	// be moved onto another row.
	secretsAADPrefix = "delivery-api/destination/v1:"
	// secretsErrorKey is the masked-secrets key returned for a destination whose
	// sealed blob cannot be opened.
	secretsErrorKey = "error"
	// signingSecretBytes is the entropy of a generated webhook signing secret.
	signingSecretBytes = 32
)

// errMalformedSecrets means a sealed blob opened but did not hold a JSON object
// of string values. It deliberately carries no payload text.
var errMalformedSecrets = errors.New("sealed secrets are not a JSON object of strings")

// DestinationInput is the request to create a destination. Enabled nil means
// enabled.
type DestinationInput struct {
	Name    string
	Type    string
	Enabled *bool
	Config  map[string]string
	Secrets map[string]string
	// Kind is KindBusiness or KindHealth; empty means KindHealth.
	Kind string
	// ManifestDeclared marks a row an app manifest declared (app creates only; the operator path ignores it).
	ManifestDeclared bool
	// ManifestForm is the form an app manifest declared the row in (app creates only; nil is not sent). A
	// non-nil form also marks the row manifest-declared.
	ManifestForm *string
}

// DestinationPatch is a partial update of a destination. A nil field is kept:
// Enabled nil leaves the flag, Config nil keeps the stored config, and Secrets
// nil keeps every secret. A non-nil Config and a non-nil Secrets are each
// merged key by key into the stored map: listed keys are replaced, every other
// key is kept, and a key cannot be removed. A nil or empty map changes nothing.
type DestinationPatch struct {
	Enabled *bool
	Config  map[string]string
	Secrets map[string]string
	// Kind changes the destination kind when non-nil.
	Kind *string
	// ManifestDeclared only ever turns the flag on (app patches only; the operator path ignores it).
	ManifestDeclared *bool
	// ManifestForm changes the declared form when non-nil (app patches only; the operator path ignores it).
	// Applying it also turns the manifest_declared marker on.
	ManifestForm *string
}

// RouteInput is the request to create a route. Enabled nil means enabled.
type RouteInput struct {
	AppPattern     string
	ChannelPattern string
	Destinations   []string
	Enabled        *bool
}

// RoutePatch is a partial update of a route. A nil field is kept; a non-nil
// Destinations replaces the whole destination set.
type RoutePatch struct {
	AppPattern     *string
	ChannelPattern *string
	Destinations   []string
	Enabled        *bool
}

// Service orchestrates destination and route CRUD and route resolution. It is
// the only place where destination secrets exist in plaintext: they are sealed
// before they reach the Store, masked before they reach a client, and unsealed
// only by Resolve for the sinks.
type Service struct {
	store  Store
	sealer *seal.Sealer
	logger *slog.Logger
	// now is the clock behind secret-rotation expiry; tests replace it.
	now func() time.Time
	// urlChecker is the registration-time SSRF check for app-supplied destination
	// URLs (app-scoped writes only). Nil means no checker is configured, and an
	// app-scoped write that carries a URL then fails closed.
	urlChecker DestinationURLChecker
	// onParkedReleased wakes the delivery worker after a destination write released parked deliveries. Nil
	// is a no-op.
	onParkedReleased func()
	// fingerprintKey is the URL fingerprint key; nil means none is configured, and then no fingerprint,
	// sharing or URL suggestion is produced.
	fingerprintKey *urlfingerprint.Key
	// sharedSource lists non-registry destinations for the admin list's shared_with; nil means shared_with
	// is null on every row.
	sharedSource SharedURLSource
	// apps is the known-app lookup AddSharedApp checks; nil means sharing fails closed.
	apps AppLookup
	// discordHosts is the Discord webhook host allowlist; NewService defaults it to ProductionDiscordHosts
	// and a nil value is treated the same (fail closed).
	discordHosts DiscordHostPolicy
}

// WithDiscordHostPolicy sets the Discord webhook host policy; nil keeps the production allowlist.
func WithDiscordHostPolicy(policy DiscordHostPolicy) Option {
	return func(service *Service) {
		if policy != nil {
			service.discordHosts = policy
		}
	}
}

// WithParkedReleased sets the callback run after a destination write commits and released at least one
// parked delivery (main.go wires it to the worker's Wake). The callback may be nil.
func WithParkedReleased(callback func()) Option {
	return func(service *Service) { service.onParkedReleased = callback }
}

// notifyParkedReleased calls the wake callback only when the committed write released parked deliveries.
func (service *Service) notifyParkedReleased(released int64) {
	if released > 0 && service.onParkedReleased != nil {
		service.onParkedReleased()
	}
}

// NewService builds a Service over store and sealer. A nil logger defaults to
// slog.Default().
func NewService(store Store, sealer *seal.Sealer, logger *slog.Logger, options ...Option) *Service {
	if logger == nil {
		logger = slog.Default()
	}
	service := &Service{store: store, sealer: sealer, logger: logger, now: time.Now, discordHosts: ProductionDiscordHosts{}}
	for _, option := range options {
		option(service)
	}
	return service
}

// CreateDestination validates, seals the secrets and stores a new destination.
// A validation failure returns a *ValidationError and never calls the store.
func (service *Service) CreateDestination(
	ctx context.Context, input DestinationInput,
) (AdminDestinationView, error) {
	if err := ValidateDestinationName(input.Name); err != nil {
		return AdminDestinationView{}, err
	}
	if err := ValidateDestinationType(input.Type); err != nil {
		return AdminDestinationView{}, err
	}
	prepared, prepareErr := service.prepareCreate(input)
	if prepareErr != nil {
		return AdminDestinationView{}, prepareErr
	}
	sealed, sealErr := service.sealForCreate(input.Name, prepared)
	if sealErr != nil {
		return AdminDestinationView{}, sealErr
	}
	input.ManifestDeclared = false
	input.ManifestForm = nil
	destination := service.newStoredDestination(input, prepared, sealed, ActorOperator)
	destination.OwnerKind = OwnerOperator
	stored, storeErr := service.store.InsertDestination(ctx, destination)
	if storeErr != nil {
		return AdminDestinationView{}, storeErr
	}
	// A new destination has no deliveries, so no summary query is needed.
	return service.adminViewOf(ctx, stored, ParkedSummary{}), nil
}

// preparedCreate is the validated, defaulted form of a create request.
type preparedCreate struct {
	config  map[string]string
	secrets map[string]string
	kind    string
	pending bool
}

// prepareCreate validates kind, config and secrets of a create request. A URL-bearing type with no secrets
// is a pending create: only its config is validated.
func (service *Service) prepareCreate(input DestinationInput) (preparedCreate, error) {
	kind := input.Kind
	if kind == "" {
		kind = KindHealth
	}
	if err := ValidateDestinationKind(kind); err != nil {
		return preparedCreate{}, err
	}
	config := cloneMap(input.Config)
	secrets := cloneMap(input.Secrets)
	if err := validateDestinationFieldsOrPending(service.discordHosts, input.Type, config, secrets); err != nil {
		return preparedCreate{}, err
	}
	pending := canBePending(input.Type) && len(secrets) == 0
	return preparedCreate{config: config, secrets: secrets, kind: kind, pending: pending}, nil
}

// sealForCreate seals the secrets of a create, or returns nil for a pending create (no secrets to seal).
func (service *Service) sealForCreate(name string, prepared preparedCreate) ([]byte, error) {
	if prepared.pending {
		return nil, nil
	}
	return service.sealSecrets(name, prepared.secrets)
}

// newStoredDestination builds the row to insert for a prepared create written by actor. The caller sets
// the owner. A row with secrets is filled by actor; a pending row has no filler.
func (service *Service) newStoredDestination(
	input DestinationInput, prepared preparedCreate, sealed []byte, actor string,
) StoredDestination {
	enabled := input.Enabled == nil || *input.Enabled
	destination := StoredDestination{
		Name:             input.Name,
		Type:             input.Type,
		Config:           prepared.config,
		SealedSecrets:    sealed,
		Enabled:          enabled,
		Kind:             prepared.kind,
		ManifestDeclared: input.ManifestDeclared || input.ManifestForm != nil,
		ManifestForm:     cloneStringPtr(input.ManifestForm),
		LastChangedBy:    actor,
		LastChangedAt:    service.now(),
	}
	if !prepared.pending {
		filler := actor
		destination.FilledBy = &filler
	}
	if !enabled {
		disabler := actor
		destination.DisabledBy = &disabler
	}
	return destination
}

// ListDestinations returns every destination with masked secrets. A row whose
// sealed blob cannot be opened is still listed, with an error-masked secrets
// map, and the failure is logged.
func (service *Service) ListDestinations(ctx context.Context) ([]AdminDestinationView, error) {
	stored, storeErr := service.store.ListDestinations(ctx)
	if storeErr != nil {
		return nil, storeErr
	}
	ids := make([]int64, 0, len(stored))
	for _, destination := range stored {
		ids = append(ids, destination.ID)
	}
	summaries, summaryErr := service.store.ParkedSummaries(ctx, ids)
	if summaryErr != nil {
		return nil, summaryErr
	}
	views := make([]AdminDestinationView, 0, len(stored))
	digests := make([]*urlfingerprint.Digest, 0, len(stored))
	for _, destination := range stored {
		view, digest := service.openedView(ctx, destination)
		views = append(views, adminView(view, digest, summaries[destination.ID], destination.SharedApps))
		digests = append(digests, digest)
	}
	service.attachSharedWith(ctx, views, digests)
	return views, nil
}

// attachSharedWith fills shared_with on the list rows with a fingerprint. It leaves every row's value null
// when no key or no source is configured, or when the source fails (logged without any URL).
func (service *Service) attachSharedWith(
	ctx context.Context, views []AdminDestinationView, digests []*urlfingerprint.Digest,
) {
	if service.fingerprintKey == nil || service.sharedSource == nil {
		return
	}
	external, sourceErr := service.sharedSource.SharedURLEntries(ctx)
	if sourceErr != nil {
		service.logger.ErrorContext(ctx, "shared url lookup failed", "error", sourceErr)
		return
	}
	fillSharedWith(views, digests, external)
}

// GetDestination returns the named destination with masked secrets, or
// ErrDestinationNotFound.
func (service *Service) GetDestination(ctx context.Context, name string) (AdminDestinationView, error) {
	stored, storeErr := service.store.GetDestination(ctx, name)
	if storeErr != nil {
		return AdminDestinationView{}, storeErr
	}
	return service.adminDestinationView(ctx, stored)
}

// UpdateDestination applies patch to the named destination atomically in the
// store. A patch that touches the config or secrets opens the current secrets,
// merges per key, re-validates the result against the stored type and reseals
// when secrets changed; a patch of only Enabled never opens the secrets.
// Enabling a destination clears its disabled reason.
func (service *Service) UpdateDestination(
	ctx context.Context, name string, patch DestinationPatch,
) (AdminDestinationView, error) {
	stored, released, storeErr := service.store.UpdateDestination(ctx, name,
		func(current StoredDestination) (StoredDestination, error) {
			return service.applyDestinationPatch(current, patch, ActorOperator)
		})
	if storeErr != nil {
		return AdminDestinationView{}, storeErr
	}
	service.notifyParkedReleased(released)
	return service.committedAdminView(ctx, stored), nil
}

// RotateWebhookSecret rotates the signing secret of the named webhook
// destination. Inside the store's row-locked update it moves signing_secret to
// signing_secret_previous, sets config.previous_secret_expires_at to now plus
// overlapHours, generates a new secret, re-validates the result and reseals it
// in that one write. It returns the masked view and the new plaintext secret,
// which exists nowhere else; the plaintext is returned only after the commit.
// A destination that is not a webhook returns ErrRotationUnsupported and a
// missing one ErrDestinationNotFound; nothing is written on any error.
func (service *Service) RotateWebhookSecret(
	ctx context.Context, name string, overlapHours int,
) (AdminDestinationView, string, error) {
	var newSecret string
	stored, released, storeErr := service.store.UpdateDestination(ctx, name,
		func(current StoredDestination) (StoredDestination, error) {
			rotated, secret, rotateErr := service.rotateSecret(current, overlapHours, ActorOperator)
			if rotateErr != nil {
				return StoredDestination{}, rotateErr
			}
			newSecret = secret
			return rotated, nil
		})
	if storeErr != nil {
		return AdminDestinationView{}, "", storeErr
	}
	service.notifyParkedReleased(released)
	return service.committedAdminView(ctx, stored), newSecret, nil
}

// rotateSecret is the RotateWebhookSecret mutate step: it runs inside the
// store's row lock.
func (service *Service) rotateSecret(
	current StoredDestination, overlapHours int, actor string,
) (StoredDestination, string, error) {
	if err := checkRotatable(current, actor); err != nil {
		return StoredDestination{}, "", err
	}
	secrets, openErr := service.openSecrets(current.Name, current.SealedSecrets)
	if openErr != nil {
		return StoredDestination{}, "", openErr
	}
	newSecret, generateErr := generateSigningSecret()
	if generateErr != nil {
		return StoredDestination{}, "", generateErr
	}
	config := cloneMap(current.Config)
	secrets["signing_secret_previous"] = secrets["signing_secret"]
	secrets["signing_secret"] = newSecret
	expiresAt := service.now().UTC().Add(time.Duration(overlapHours) * time.Hour)
	config["previous_secret_expires_at"] = expiresAt.Format(time.RFC3339)
	if err := ValidateDestinationFields(service.discordHosts, current.Type, config, secrets); err != nil {
		return StoredDestination{}, "", err
	}
	sealed, sealErr := service.sealSecrets(current.Name, secrets)
	if sealErr != nil {
		return StoredDestination{}, "", sealErr
	}
	current.Config = config
	current.SealedSecrets = sealed
	current.LastChangedBy = actor
	current.LastChangedAt = service.now()
	return current, newSecret, nil
}

// checkRotatable is the rotate refusal order after ownership: a non-webhook row is unsupported (422); for an
// app key an operator-disabled row is refused (403); a pending webhook row has no secret to rotate (409); for
// an app key a non-pending health row is refused (403). Both rotate paths run it inside the
// row lock; the app path also runs it before the lock. The operator has no operator-disabled or health refusal.
func checkRotatable(current StoredDestination, actor string) error {
	if current.Type != TypeWebhook {
		return ErrRotationUnsupported
	}
	if actor == ActorApp && disabledByOperator(current) {
		return ErrOperatorDisabled
	}
	if current.Pending() {
		return ErrDestinationPending
	}
	if actor == ActorApp && current.Kind != KindBusiness {
		return ErrHealthSecretOperatorOnly
	}
	return nil
}

// disabledByOperator reports whether the row is disabled by anyone other than the app or the system; a NULL
// or unknown disabler counts as the operator (fail closed).
func disabledByOperator(current StoredDestination) bool {
	if current.Enabled {
		return false
	}
	if current.DisabledBy == nil {
		return true
	}
	return *current.DisabledBy != ActorApp && *current.DisabledBy != ActorSystem
}

// generateSigningSecret returns 32 random bytes as unpadded base64url (43
// characters).
func generateSigningSecret() (string, error) {
	random := make([]byte, signingSecretBytes)
	if _, err := rand.Read(random); err != nil {
		return "", fmt.Errorf("generate signing secret: %w", err)
	}
	return base64.RawURLEncoding.EncodeToString(random), nil
}

// DisableDestination disables the named destination, but only while its ID is
// still destinationID, and records reason as its disabled reason. It is for the
// delivery path (a webhook answering 410 Gone), not the admin API: it neither
// opens nor reseals the secrets. The ID check keeps a destination deleted and
// re-created under the same name since the caller resolved it from being
// disabled by the old endpoint's answer. A missing destination, or one whose ID
// no longer matches, returns ErrDestinationNotFound unchanged and writes
// nothing.
func (service *Service) DisableDestination(
	ctx context.Context, name string, destinationID int64, reason string,
) error {
	_, released, storeErr := service.store.UpdateDestination(ctx, name,
		func(current StoredDestination) (StoredDestination, error) {
			if current.ID != destinationID {
				return StoredDestination{}, ErrDestinationNotFound
			}
			if !current.Enabled {
				// A late 410 never overwrites an operator or app disable.
				return current, nil
			}
			system := ActorSystem
			current.Enabled = false
			current.DisabledReason = &reason
			current.DisabledBy = &system
			return current, nil
		})
	if storeErr == nil {
		service.notifyParkedReleased(released)
	}
	return storeErr
}

// DeleteDestination removes the named destination and reports whether it
// existed. A destination a route, heartbeat check or reminder group still references returns
// ErrDestinationInUse.
func (service *Service) DeleteDestination(ctx context.Context, name string) (bool, error) {
	return service.store.DeleteDestinationLocked(ctx, name, nil, ParkedDeadLetter)
}

// CreateRoute validates the patterns and destination names, then stores the
// route. A validation failure returns a *ValidationError and never calls the
// store.
func (service *Service) CreateRoute(ctx context.Context, input RouteInput) (RouteView, error) {
	if err := ValidateAppPattern(input.AppPattern); err != nil {
		return RouteView{}, err
	}
	if err := ValidateChannelPattern(input.ChannelPattern); err != nil {
		return RouteView{}, err
	}
	if err := ValidateRouteDestinations(input.Destinations); err != nil {
		return RouteView{}, err
	}
	stored, storeErr := service.store.InsertRoute(ctx, StoredRoute{
		AppPattern:       input.AppPattern,
		ChannelPattern:   input.ChannelPattern,
		DestinationNames: slices.Clone(input.Destinations),
		Enabled:          input.Enabled == nil || *input.Enabled,
		OwnerKind:        OwnerOperator,
	})
	if storeErr != nil {
		return RouteView{}, storeErr
	}
	return routeView(stored), nil
}

// ListRoutes returns every route ordered by id, never nil.
func (service *Service) ListRoutes(ctx context.Context) ([]RouteView, error) {
	stored, storeErr := service.store.ListRoutes(ctx)
	if storeErr != nil {
		return nil, storeErr
	}
	views := make([]RouteView, 0, len(stored))
	for _, route := range stored {
		views = append(views, routeView(route))
	}
	return views, nil
}

// GetRoute returns the route, or ErrRouteNotFound.
func (service *Service) GetRoute(ctx context.Context, id int64) (RouteView, error) {
	stored, storeErr := service.store.GetRoute(ctx, id)
	if storeErr != nil {
		return RouteView{}, storeErr
	}
	return routeView(stored), nil
}

// UpdateRoute validates the fields present in patch before the store is called,
// then applies them atomically. Destinations nil keeps the current set.
func (service *Service) UpdateRoute(ctx context.Context, id int64, patch RoutePatch) (RouteView, error) {
	if err := validateRoutePatch(patch); err != nil {
		return RouteView{}, err
	}
	stored, storeErr := service.store.UpdateRoute(ctx, id, func(current StoredRoute) (StoredRoute, error) {
		return applyRoutePatch(current, patch), nil
	})
	if storeErr != nil {
		return RouteView{}, storeErr
	}
	return routeView(stored), nil
}

// validateRoutePatch validates the fields present in patch.
func validateRoutePatch(patch RoutePatch) error {
	if patch.AppPattern != nil {
		if err := ValidateAppPattern(*patch.AppPattern); err != nil {
			return err
		}
	}
	if patch.ChannelPattern != nil {
		if err := ValidateChannelPattern(*patch.ChannelPattern); err != nil {
			return err
		}
	}
	if patch.Destinations != nil {
		if err := ValidateRouteDestinations(patch.Destinations); err != nil {
			return err
		}
	}
	return nil
}

// applyRoutePatch returns current with every field patch names replaced; the owner is never touched.
func applyRoutePatch(current StoredRoute, patch RoutePatch) StoredRoute {
	if patch.AppPattern != nil {
		current.AppPattern = *patch.AppPattern
	}
	if patch.ChannelPattern != nil {
		current.ChannelPattern = *patch.ChannelPattern
	}
	if patch.Destinations != nil {
		current.DestinationNames = slices.Clone(patch.Destinations)
	}
	if patch.Enabled != nil {
		current.Enabled = *patch.Enabled
	}
	return current
}

// DeleteRoute removes the route and reports whether it existed.
func (service *Service) DeleteRoute(ctx context.Context, id int64) (bool, error) {
	return service.store.DeleteRoute(ctx, id)
}

// Resolve returns the destinations an envelope fires, with secrets unsealed.
// Only destinations usable by appID (operator-owned, or owned by appID) are
// ever returned. With a destinationName it returns exactly that destination: a
// missing one, or one appID may not use, is ErrUnknownDestination (the two are
// indistinguishable to the caller) and a disabled one ErrDestinationDisabled.
// With an empty destinationName it returns the enabled, usable destinations of
// every enabled route matching (appID, channel), de-duplicated and ordered by
// name; a matched destination appID may not use is dropped and logged as a
// warning naming the route ids and the destination. No match is an empty
// non-nil slice. An unseal failure returns an error naming the destination and
// never the secret. The result carries plaintext secrets and must go to sinks
// only.
func (service *Service) Resolve(
	ctx context.Context, appID, destinationName, channel string,
) ([]ResolvedDestination, error) {
	if destinationName != "" {
		return service.resolveNamed(ctx, appID, destinationName)
	}
	routes, routesErr := service.store.ListEnabledRoutes(ctx)
	if routesErr != nil {
		return nil, routesErr
	}
	matches := MatchRoutes(routes, appID, channel)
	resolved := []ResolvedDestination{}
	if len(matches) == 0 {
		return resolved, nil
	}
	destinationIDs := make([]int64, 0, len(matches))
	routeIDsByDestination := make(map[int64][]int64, len(matches))
	for _, match := range matches {
		destinationIDs = append(destinationIDs, match.DestinationID)
		routeIDsByDestination[match.DestinationID] = match.RouteIDs
	}
	stored, storeErr := service.store.GetDestinationsByID(ctx, destinationIDs)
	if storeErr != nil {
		return nil, storeErr
	}
	slices.SortStableFunc(stored, func(left, right StoredDestination) int {
		return strings.Compare(left.Name, right.Name)
	})
	for _, destination := range stored {
		if !destination.UsableBy(appID) {
			// Write-time validation keeps this from happening; a row that got
			// here anyway (direct SQL, a bug) is dropped, never delivered.
			service.logger.WarnContext(ctx, "route destination not usable by the message's app; dropped",
				"app_id", appID, "route_ids", routeIDsByDestination[destination.ID],
				"destination", destination.Name,
				"owner_kind", destination.OwnerKind, "owner_app_id", ownerAppIDForLog(destination.OwnerAppID))
			continue
		}
		if !destination.Enabled {
			continue
		}
		resolvedDestination, resolveErr := service.unseal(destination)
		if resolveErr != nil {
			return nil, resolveErr
		}
		resolved = append(resolved, resolvedDestination)
	}
	return resolved, nil
}

// AppDestination is the by-id view of one app-owned destination the reminders engine needs: its name (what
// Submit takes), its type and its state (StateActive, StatePending or StateDisabled).
type AppDestination struct {
	Name, Type, State string
}

// AppDestinationsByID returns the destinations among ids that appID owns, keyed by id. A destination owned by
// another app or by the operator is absent, as is an id with no row. State follows the admin view's rule:
// disabled wins over pending. Empty ids returns an empty map without a store call.
func (service *Service) AppDestinationsByID(
	ctx context.Context, appID string, ids []int64,
) (map[int64]AppDestination, error) {
	destinations := make(map[int64]AppDestination, len(ids))
	if len(ids) == 0 {
		return destinations, nil
	}
	stored, storeErr := service.store.GetDestinationsByID(ctx, ids)
	if storeErr != nil {
		return nil, storeErr
	}
	for _, destination := range stored {
		if destination.OwnerKind != OwnerApp || destination.OwnerAppID == nil || *destination.OwnerAppID != appID {
			continue
		}
		state := StateActive
		switch {
		case !destination.Enabled:
			state = StateDisabled
		case destination.Pending():
			state = StatePending
		}
		destinations[destination.ID] = AppDestination{Name: destination.Name, Type: destination.Type, State: state}
	}
	return destinations, nil
}

// ownerAppIDForLog renders an owner app id for a log line: the id, or empty
// when there is none.
func ownerAppIDForLog(ownerAppID *string) string {
	if ownerAppID == nil {
		return ""
	}
	return *ownerAppID
}

// resolveNamed resolves the one destination an envelope names explicitly. A
// destination appID may not use reads as unknown, whether or not it is
// disabled, so another app's destination is neither confirmed nor described.
func (service *Service) resolveNamed(ctx context.Context, appID, name string) ([]ResolvedDestination, error) {
	stored, storeErr := service.store.GetDestination(ctx, name)
	if storeErr != nil {
		if errors.Is(storeErr, ErrDestinationNotFound) {
			return nil, ErrUnknownDestination
		}
		return nil, storeErr
	}
	if !stored.UsableBy(appID) {
		service.logger.WarnContext(ctx, "named destination not usable by the message's app; treated as unknown",
			"app_id", appID, "destination", name,
			"owner_kind", stored.OwnerKind, "owner_app_id", ownerAppIDForLog(stored.OwnerAppID))
		return nil, ErrUnknownDestination
	}
	if !stored.Enabled {
		return nil, ErrDestinationDisabled
	}
	resolved, resolveErr := service.unseal(stored)
	if resolveErr != nil {
		return nil, resolveErr
	}
	return []ResolvedDestination{resolved}, nil
}

// unseal opens a stored destination's secrets into a ResolvedDestination.
func (service *Service) unseal(stored StoredDestination) (ResolvedDestination, error) {
	if stored.Pending() {
		return ResolvedDestination{
			ID:      stored.ID,
			Name:    stored.Name,
			Type:    stored.Type,
			Config:  cloneMap(stored.Config),
			Secrets: map[string]string{},
			Pending: true,
		}, nil
	}
	secrets, openErr := service.openSecrets(stored.Name, stored.SealedSecrets)
	if openErr != nil {
		return ResolvedDestination{}, openErr
	}
	return ResolvedDestination{
		ID:      stored.ID,
		Name:    stored.Name,
		Type:    stored.Type,
		Config:  cloneMap(stored.Config),
		Secrets: secrets,
	}, nil
}

// applyDestinationPatch is the UpdateDestination mutate step: it runs inside
// the store's row lock. actor is the caller family (ActorApp or ActorOperator);
// every successful patch records it as the last change.
func (service *Service) applyDestinationPatch(
	current StoredDestination, patch DestinationPatch, actor string,
) (StoredDestination, error) {
	if patch.Kind != nil {
		if err := ValidateDestinationKind(*patch.Kind); err != nil {
			return StoredDestination{}, err
		}
		current.Kind = *patch.Kind
	}
	if actor == ActorApp && patch.ManifestDeclared != nil && *patch.ManifestDeclared {
		current.ManifestDeclared = true
	}
	if actor == ActorApp && patch.ManifestForm != nil {
		if err := ValidateManifestForm(*patch.ManifestForm); err != nil {
			return StoredDestination{}, err
		}
		current.ManifestForm = cloneStringPtr(patch.ManifestForm)
		current.ManifestDeclared = true
	}
	applyEnabledPatch(&current, patch.Enabled, actor)
	if patch.Config != nil || patch.Secrets != nil {
		if err := service.applyFieldsPatch(&current, patch, actor); err != nil {
			return StoredDestination{}, err
		}
	}
	markerOnly := (patch.ManifestDeclared != nil || patch.ManifestForm != nil) && patch.Kind == nil && patch.Enabled == nil &&
		patch.Config == nil && patch.Secrets == nil
	if markerOnly {
		// A marker-only patch is bookkeeping, not a change to the row's content.
		return current, nil
	}
	current.LastChangedBy = actor
	current.LastChangedAt = service.now()
	return current, nil
}

// applyEnabledPatch applies a patch's enabled flag and the disabled_by bookkeeping. Enabling clears the
// disabler and reason. Disabling an enabled row records actor. Disabling an already-disabled row keeps its
// disabler and reason, except that the operator takes ownership of it.
func applyEnabledPatch(current *StoredDestination, enabled *bool, actor string) {
	if enabled == nil {
		return
	}
	switch {
	case *enabled:
		current.Enabled = true
		current.DisabledReason = nil
		current.DisabledBy = nil
	case current.Enabled:
		current.Enabled = false
		disabler := actor
		current.DisabledBy = &disabler
	case actor == ActorOperator:
		disabler := actor
		current.DisabledBy = &disabler
		current.DisabledReason = nil
	}
}

// applyFieldsPatch merges a patch's config and secrets into current. A pending row has no secrets to open:
// the patch secrets alone must pass full validation (the first-URL fill), and a patch with no secrets
// validates config only and leaves the row pending.
func (service *Service) applyFieldsPatch(current *StoredDestination, patch DestinationPatch, actor string) error {
	secrets := map[string]string{}
	if !current.Pending() {
		opened, openErr := service.openSecrets(current.Name, current.SealedSecrets)
		if openErr != nil {
			return openErr
		}
		secrets = opened
	}
	config := cloneMap(current.Config)
	maps.Copy(config, patch.Config)
	maps.Copy(secrets, patch.Secrets)
	if err := validateDestinationFieldsOrPending(service.discordHosts, current.Type, config, secrets); err != nil {
		return err
	}
	current.Config = config
	if len(patch.Secrets) > 0 {
		sealed, sealErr := service.sealSecrets(current.Name, secrets)
		if sealErr != nil {
			return sealErr
		}
		current.SealedSecrets = sealed
		filler := actor
		current.FilledBy = &filler
	}
	return nil
}

// DestinationSecretsAAD returns the additional authenticated data that binds a sealed
// blob to the destination name. The key rotation tool shares this derivation.
func DestinationSecretsAAD(name string) []byte {
	return []byte(secretsAADPrefix + name)
}

// sealSecrets JSON-encodes secrets and seals them for the named destination.
func (service *Service) sealSecrets(name string, secrets map[string]string) ([]byte, error) {
	plaintext, marshalErr := json.Marshal(secrets)
	if marshalErr != nil {
		return nil, fmt.Errorf("encode secrets of destination %q", name)
	}
	sealed, sealErr := service.sealer.Seal(plaintext, DestinationSecretsAAD(name))
	if sealErr != nil {
		return nil, fmt.Errorf("seal secrets of destination %q: %w", name, sealErr)
	}
	return sealed, nil
}

// openSecrets opens and decodes a sealed blob. Its errors name the destination
// and wrap only the seal sentinels, never plaintext or payload text.
func (service *Service) openSecrets(name string, sealed []byte) (map[string]string, error) {
	plaintext, openErr := service.sealer.Open(sealed, DestinationSecretsAAD(name))
	if openErr != nil {
		return nil, fmt.Errorf("open secrets of destination %q: %w", name, openErr)
	}
	secrets := map[string]string{}
	if decodeErr := json.Unmarshal(plaintext, &secrets); decodeErr != nil {
		return nil, fmt.Errorf("open secrets of destination %q: %w", name, errMalformedSecrets)
	}
	if secrets == nil {
		secrets = map[string]string{}
	}
	return secrets, nil
}

// destinationView builds the public view of stored: masked secrets, and an
// error-masked map (plus a logged error) when the blob cannot be opened.
func (service *Service) destinationView(ctx context.Context, stored StoredDestination) DestinationView {
	view, _ := service.openedView(ctx, stored)
	return view
}

// openedView is destinationView plus the digest of the stored URL (nil when there is none to fingerprint).
// One decrypt yields both; the plaintext does not outlive this call.
func (service *Service) openedView(
	ctx context.Context, stored StoredDestination,
) (DestinationView, *urlfingerprint.Digest) {
	maskedSecrets := map[string]string{}
	var digest *urlfingerprint.Digest
	if !stored.Pending() {
		secrets, openErr := service.openSecrets(stored.Name, stored.SealedSecrets)
		if openErr != nil {
			maskedSecrets = map[string]string{secretsErrorKey: maskedValue}
			service.logger.ErrorContext(ctx, "destination secrets could not be opened",
				"destination", stored.Name, "error", openErr)
		} else {
			maskedSecrets = MaskSecrets(secrets)
			if computed, ok := service.secretsDigest(stored.Type, secrets); ok {
				digest = &computed
			}
		}
	}
	state := StateActive
	switch {
	case !stored.Enabled:
		state = StateDisabled
	case stored.Pending():
		state = StatePending
	}
	view := DestinationView{
		ID:               stored.ID,
		Name:             stored.Name,
		Type:             stored.Type,
		State:            state,
		Pending:          stored.Pending(),
		Kind:             stored.Kind,
		Enabled:          stored.Enabled,
		DisabledReason:   stored.DisabledReason,
		FilledBy:         stored.FilledBy,
		DisabledBy:       stored.DisabledBy,
		LastChangedBy:    stored.LastChangedBy,
		LastChangedAt:    stored.LastChangedAt,
		Config:           cloneMap(stored.Config),
		Secrets:          maskedSecrets,
		OwnerKind:        stored.OwnerKind,
		OwnerAppID:       stored.OwnerAppID,
		ManifestDeclared: stored.ManifestDeclared,
		ManifestForm:     cloneStringPtr(stored.ManifestForm),
		CreatedAt:        stored.CreatedAt,
		UpdatedAt:        stored.UpdatedAt,
	}
	return view, digest
}

// adminView attaches a parked summary and the URL fingerprint to a public view. SharedWith stays nil
// (null): only the list computes it.
func adminView(
	view DestinationView, digest *urlfingerprint.Digest, summary ParkedSummary, sharedApps []string,
) AdminDestinationView {
	if sharedApps == nil {
		sharedApps = []string{} // the admin view always carries an array
	}
	return AdminDestinationView{
		DestinationView: view,
		WaitingCount:    summary.WaitingCount,
		OldestWaitingAt: summary.OldestWaitingAt,
		Fingerprint:     fingerprintString(digest),
		SharedApps:      sharedApps,
	}
}

// adminViewOf builds the operator view of stored with the given summary.
func (service *Service) adminViewOf(
	ctx context.Context, stored StoredDestination, summary ParkedSummary,
) AdminDestinationView {
	view, digest := service.openedView(ctx, stored)
	return adminView(view, digest, summary, stored.SharedApps)
}

// committedAdminView builds the operator view after a write has committed. The summary is best effort: a
// failed read must not report the write as failed or lose a one-time secret, so it is logged and the view
// carries the zero summary.
func (service *Service) committedAdminView(ctx context.Context, stored StoredDestination) AdminDestinationView {
	view, viewErr := service.adminDestinationView(ctx, stored)
	if viewErr != nil {
		service.logger.ErrorContext(ctx, "parked summary unavailable after destination write",
			"destination", stored.Name, "error", viewErr)
		return service.adminViewOf(ctx, stored, ParkedSummary{})
	}
	return view
}

// adminDestinationView builds the operator view of stored with its parked summary (one query).
func (service *Service) adminDestinationView(
	ctx context.Context, stored StoredDestination,
) (AdminDestinationView, error) {
	summaries, summaryErr := service.store.ParkedSummaries(ctx, []int64{stored.ID})
	if summaryErr != nil {
		return AdminDestinationView{}, summaryErr
	}
	return service.adminViewOf(ctx, stored, summaries[stored.ID]), nil
}

// routeView builds the public view of a stored route, never with nil
// destinations.
func routeView(stored StoredRoute) RouteView {
	destinations := append([]string{}, stored.DestinationNames...)
	return RouteView{
		ID:             stored.ID,
		AppPattern:     stored.AppPattern,
		ChannelPattern: stored.ChannelPattern,
		Destinations:   destinations,
		Enabled:        stored.Enabled,
		OwnerKind:      stored.OwnerKind,
		OwnerAppID:     stored.OwnerAppID,
		CreatedAt:      stored.CreatedAt,
		UpdatedAt:      stored.UpdatedAt,
	}
}

// cloneStringPtr returns a copy of the pointed-to string, or nil.
func cloneStringPtr(value *string) *string {
	if value == nil {
		return nil
	}
	copied := *value
	return &copied
}

// cloneMap copies values into a new non-nil map, so a nil input never marshals
// as JSON null and callers never share a map with the service.
func cloneMap(values map[string]string) map[string]string {
	cloned := make(map[string]string, len(values))
	maps.Copy(cloned, values)
	return cloned
}
