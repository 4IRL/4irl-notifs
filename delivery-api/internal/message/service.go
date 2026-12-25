package message

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/broadcastlimit"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/envint"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/logthrottle"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/personal"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/personhash"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
)

const (
	// maxNtfyTopicLength is ntfy's cap on a topic name.
	maxNtfyTopicLength = 64

	// errMsgDisplayRequired is the validation message for an envelope with no
	// renderable display text bound for an ntfy or discord destination.
	errMsgDisplayRequired = "display.title or display.body is required for ntfy and discord destinations"

	// errMsgInvalidVia is the validation message for an unknown or unusable
	// to.via value; it is deliberately the same for every routing miss.
	errMsgInvalidVia = "invalid to.via"

	// DefaultListLimit is the page size of an operator delivery list that names
	// no limit.
	DefaultListLimit = 50
	// MaxListLimit is the largest accepted operator delivery list limit. The
	// store has no upper bound of its own, so the service enforces it.
	MaxListLimit = 200

	// DefaultMaxScheduledPerApp is how many scheduled messages one app may hold
	// when DELIVERY_MAX_SCHEDULED_PER_APP is unset. docker-compose.yml and
	// docker-compose.prod.yml repeat it as the pass-through default.
	DefaultMaxScheduledPerApp = 1000
	// MaxScheduledPerAppLimit is the largest accepted DELIVERY_MAX_SCHEDULED_PER_APP.
	MaxScheduledPerAppLimit = 100000
	// MaxScheduledEnvVar names the optional environment variable that overrides
	// the per-app scheduled-message cap.
	MaxScheduledEnvVar = "DELIVERY_MAX_SCHEDULED_PER_APP"

	// DefaultMaxScheduledTotal is how many scheduled messages all apps together
	// may hold when DELIVERY_MAX_SCHEDULED_TOTAL is unset. docker-compose.yml and
	// docker-compose.prod.yml repeat it as the pass-through default.
	DefaultMaxScheduledTotal = 100000
	// MaxScheduledTotalLimit is the largest accepted DELIVERY_MAX_SCHEDULED_TOTAL.
	MaxScheduledTotalLimit = 10000000
	// MaxScheduledTotalEnvVar names the optional environment variable that
	// overrides the service-wide scheduled-message cap.
	MaxScheduledTotalEnvVar = "DELIVERY_MAX_SCHEDULED_TOTAL"

	// HoldUnroutedEnvVar names the environment variable that turns on holding an
	// app message that matches no route (instead of refusing it). On by default;
	// "0" or "false" turns it off.
	HoldUnroutedEnvVar = "DELIVERY_HOLD_UNROUTED"

	// DefaultMaxHeldPerApp is how many held messages one app may have when
	// DELIVERY_MAX_HELD_PER_APP is unset. docker-compose.yml and
	// docker-compose.prod.yml repeat it as the pass-through default.
	DefaultMaxHeldPerApp = 1000
	// MaxHeldPerAppLimit is the largest accepted DELIVERY_MAX_HELD_PER_APP.
	MaxHeldPerAppLimit = 100000
	// MaxHeldPerAppEnvVar names the optional environment variable that overrides
	// the per-app held-message cap.
	MaxHeldPerAppEnvVar = "DELIVERY_MAX_HELD_PER_APP"

	// DefaultMaxHeldTotal is how many held messages all apps together may have
	// when DELIVERY_MAX_HELD_TOTAL is unset. docker-compose.yml and
	// docker-compose.prod.yml repeat it as the pass-through default.
	DefaultMaxHeldTotal = 100000
	// MaxHeldTotalLimit is the largest accepted DELIVERY_MAX_HELD_TOTAL.
	MaxHeldTotalLimit = 10000000
	// MaxHeldTotalEnvVar names the optional environment variable that overrides
	// the service-wide held-message cap.
	MaxHeldTotalEnvVar = "DELIVERY_MAX_HELD_TOTAL"

	// defaultPollInterval is how often Await re-reads the message.
	defaultPollInterval = 100 * time.Millisecond
	// defaultMaxConcurrentAwaits bounds the Await calls polling the store at once.
	defaultMaxConcurrentAwaits = 32
)

// Resolver turns an envelope's addressing into the destinations it fans out to.
// *registry.Service satisfies it.
type Resolver interface {
	Resolve(ctx context.Context, appID, destinationName, channel string) ([]registry.ResolvedDestination, error)
}

// Publishers reports whether an app has an ntfy publisher token, which a
// to.recipient delivery needs. *publisher.Service satisfies it.
type Publishers interface {
	HasPublisher(ctx context.Context, appID string) (bool, error)
}

// PersonalTargets resolves the personal destinations a to.recipient message
// names (to.personal_destination_ids). *personal.Service satisfies it.
type PersonalTargets interface {
	// SelectedTargets returns only the named ids that are the person's, enabled and opted in for appID.
	SelectedTargets(ctx context.Context, appID, personHash string, ids []int64) ([]personal.Target, error)
}

// ServiceConfig configures a Service.
type ServiceConfig struct {
	// PersonalTargets adds a delivery per enabled personal destination the
	// recipient opted in for the sending app. Optional: when nil, a recipient
	// message goes to the ntfy topic only.
	PersonalTargets PersonalTargets
	// Store persists messages. Required.
	Store Store
	// Resolver resolves destinations at submit time. Required.
	Resolver Resolver
	// Publishers gates to.recipient submits on the app having a publisher token.
	// Optional: when nil, every recipient submit is refused with
	// registry.ErrNoPublisher (fail closed).
	Publishers Publishers
	// SupportedTypes is the set of destination types that have a sink. A resolved
	// destination of any other type is refused (fail closed), so a nil or empty
	// set accepts nothing.
	SupportedTypes map[string]bool
	// Wake nudges the dispatch worker after new work is queued; defaults to a no-op.
	Wake func()
	// Logger receives accepted-message audit lines (identifiers only, never
	// payloads); defaults to slog.Default().
	Logger *slog.Logger
	// PollInterval is how often Await re-reads a message; defaults to 100 ms.
	PollInterval time.Duration
	// Now supplies the replay time; defaults to time.Now.
	Now func() time.Time
	// MaxConcurrentAwaits bounds how many Await calls may poll the store at once;
	// defaults to 32. An Await that finds every slot taken returns its first read
	// without polling.
	MaxConcurrentAwaits int
	// MaxScheduledPerApp caps how many scheduled messages one app may hold; a new
	// scheduled submit over it fails with ErrTooManyScheduled. A value <= 0 takes
	// DefaultMaxScheduledPerApp.
	MaxScheduledPerApp int
	// MaxScheduledTotal caps how many scheduled messages all apps may hold
	// together; a new scheduled submit over it fails with
	// ErrScheduledCapacityReached. A value <= 0 takes DefaultMaxScheduledTotal.
	MaxScheduledTotal int
	// HoldUnrouted makes an app message with no matching route a held message
	// instead of ErrNoDestinationMatched. The zero value is off (fail closed for
	// configs built in code); DELIVERY_HOLD_UNROUTED, parsed by
	// HoldUnroutedFromEnv, defaults to on.
	HoldUnrouted bool
	// MaxHeldPerApp caps how many held messages one app may have. A value <= 0
	// takes DefaultMaxHeldPerApp.
	MaxHeldPerApp int
	// MaxHeldTotal caps how many held messages all apps may have together. A
	// value <= 0 takes DefaultMaxHeldTotal.
	MaxHeldTotal int
	// BroadcastLimiter is the per-app broadcast cap. Optional: when nil, every
	// to.broadcast submit that passes validation is refused with
	// ErrBroadcastUnavailable (fail closed).
	BroadcastLimiter BroadcastLimiter
}

// HoldUnroutedFromEnv reads DELIVERY_HOLD_UNROUTED through getenv. It fails
// closed on anything unexpected: empty (unset), "1" and "true" mean on (the
// default), "0" and "false" mean off, and anything else is an error. The error
// text never echoes the value.
func HoldUnroutedFromEnv(getenv func(string) string) (bool, error) {
	switch getenv(HoldUnroutedEnvVar) {
	case "", "1", "true":
		return true, nil
	case "0", "false":
		return false, nil
	default:
		return false, fmt.Errorf("invalid %s", HoldUnroutedEnvVar)
	}
}

// MaxHeldPerAppFromEnv reads DELIVERY_MAX_HELD_PER_APP through getenv. An empty
// value gives DefaultMaxHeldPerApp; anything else must be an integer from 1 to
// MaxHeldPerAppLimit. The error text never echoes the value.
func MaxHeldPerAppFromEnv(getenv func(string) string) (int, error) {
	return envint.Bounded(getenv, MaxHeldPerAppEnvVar, DefaultMaxHeldPerApp, MaxHeldPerAppLimit)
}

// MaxHeldTotalFromEnv reads DELIVERY_MAX_HELD_TOTAL through getenv. An empty
// value gives DefaultMaxHeldTotal; anything else must be an integer from 1 to
// MaxHeldTotalLimit. The error text never echoes the value.
func MaxHeldTotalFromEnv(getenv func(string) string) (int, error) {
	return envint.Bounded(getenv, MaxHeldTotalEnvVar, DefaultMaxHeldTotal, MaxHeldTotalLimit)
}

// MaxScheduledFromEnv reads DELIVERY_MAX_SCHEDULED_PER_APP through getenv. An
// empty value gives DefaultMaxScheduledPerApp; anything else must be an integer
// from 1 to MaxScheduledPerAppLimit. The error text never echoes the value.
func MaxScheduledFromEnv(getenv func(string) string) (int, error) {
	return envint.Bounded(getenv, MaxScheduledEnvVar, DefaultMaxScheduledPerApp, MaxScheduledPerAppLimit)
}

// MaxScheduledTotalFromEnv reads DELIVERY_MAX_SCHEDULED_TOTAL through getenv. An
// empty value gives DefaultMaxScheduledTotal; anything else must be an integer
// from 1 to MaxScheduledTotalLimit. The error text never echoes the value.
func MaxScheduledTotalFromEnv(getenv func(string) string) (int, error) {
	return envint.Bounded(getenv, MaxScheduledTotalEnvVar, DefaultMaxScheduledTotal, MaxScheduledTotalLimit)
}

// Service is the message use-case layer behind the HTTP endpoints: it validates
// an envelope, resolves it against the registry, queues it, and reads status
// back. Reads are scoped to an app: a message is never returned to a caller
// that names a different app_id.
type Service struct {
	store          Store
	resolver       Resolver
	publishers     Publishers
	personals      PersonalTargets
	supportedTypes map[string]bool
	wake           func()
	logger         *slog.Logger
	pollInterval   time.Duration
	now            func() time.Time
	maxScheduled   int
	maxTotal       int
	holdUnrouted   bool
	heldCaps       HeldCaps
	// broadcastLimiter is nil when no limiter is configured (broadcasts are refused).
	broadcastLimiter BroadcastLimiter
	// heldCursor is the keyset cursor ReleaseHeld pages distinct held pairs with;
	// heldCursorMutex guards it.
	heldCursor      HeldPair
	heldCursorMutex sync.Mutex
	// warnThrottle rate-limits ReleaseHeld's warnings per key.
	warnThrottle *logthrottle.Throttle
	// awaitSlots is a counting semaphore bounding concurrent Await pollers.
	awaitSlots chan struct{}
}

// NewService builds a Service from config, applying the documented defaults.
// The supported-type set is copied, so later changes to the caller's map have
// no effect. It panics when Store or Resolver is nil: a service without them
// can only fail later, at request time, so this fails fast at construction.
func NewService(config ServiceConfig) *Service {
	if config.Store == nil {
		panic("message.NewService: Store is required")
	}
	if config.Resolver == nil {
		panic("message.NewService: Resolver is required")
	}
	service := &Service{
		store:          config.Store,
		resolver:       config.Resolver,
		publishers:     config.Publishers,
		personals:      config.PersonalTargets,
		supportedTypes: make(map[string]bool, len(config.SupportedTypes)),
		wake:           config.Wake,
		logger:         config.Logger,
		pollInterval:   config.PollInterval,
		now:            config.Now,
		maxScheduled:   config.MaxScheduledPerApp,
		maxTotal:       config.MaxScheduledTotal,
		holdUnrouted:   config.HoldUnrouted,
		heldCaps:       HeldCaps{PerApp: config.MaxHeldPerApp, Total: config.MaxHeldTotal},
		warnThrottle:   logthrottle.New(heldReleaseWarnInterval),
		// A nil limiter refuses every broadcast.
		broadcastLimiter: config.BroadcastLimiter,
	}
	for destinationType, supported := range config.SupportedTypes {
		service.supportedTypes[destinationType] = supported
	}
	if service.wake == nil {
		service.wake = func() {}
	}
	if service.logger == nil {
		service.logger = slog.Default()
	}
	if service.pollInterval <= 0 {
		service.pollInterval = defaultPollInterval
	}
	if service.now == nil {
		service.now = time.Now
	}
	if service.maxScheduled <= 0 {
		service.maxScheduled = DefaultMaxScheduledPerApp
	}
	if service.maxTotal <= 0 {
		service.maxTotal = DefaultMaxScheduledTotal
	}
	if service.heldCaps.PerApp <= 0 {
		service.heldCaps.PerApp = DefaultMaxHeldPerApp
	}
	if service.heldCaps.Total <= 0 {
		service.heldCaps.Total = DefaultMaxHeldTotal
	}
	maxAwaits := config.MaxConcurrentAwaits
	if maxAwaits <= 0 {
		maxAwaits = defaultMaxConcurrentAwaits
	}
	service.awaitSlots = make(chan struct{}, maxAwaits)
	return service
}

// Submit validates envelope, resolves its destinations and queues one delivery
// per destination. A deliver_at after the service clock's now holds the message
// (deliveries 'scheduled'); a missing, equal or past one sends it immediately.
//
// The same (app_id, idempotency_key) never creates a second message:
//   - a scheduled message is replaced in place (same id, outcome Replaced) when
//     the submitted content differs from the stored one, re-resolving targets;
//     a failed resolution returns its error and leaves the original untouched;
//   - everything else is a duplicate (outcome Duplicate) that returns the stored
//     message and ignores the new content: a released or cancelled message, an
//     identical retry of a scheduled one, a replace that lost the race to a
//     release or cancel, and a concurrent insert of the same key. A duplicate
//     skips resolution, so it succeeds even if a destination has since been
//     disabled.
//
// A new scheduled message is refused with ErrTooManyScheduled when the app is
// at its cap, or with ErrScheduledCapacityReached when all apps together are at
// the service-wide cap (the app's own cap is reported first when both are full);
// immediate submits and replaces are exempt. Resolution errors are
// returned unchanged (registry.ErrUnknownDestination,
// registry.ErrDestinationDisabled) or as ErrNoDestinationMatched /
// ErrUnsupportedDestinationType. The worker is woken only when a message was
// stored (or released by a replace) with work due now, never for a scheduled one.
func (service *Service) Submit(ctx context.Context, envelope Envelope) (StoredMessage, SubmitOutcome, error) {
	if validateErr := ValidateEnvelope(envelope); validateErr != nil {
		return StoredMessage{}, SubmitOutcome{}, validateErr
	}

	// Only the hash is ever stored: an email recipient is replaced by its hash
	// before it is compared, resolved or stored.
	if envelope.ToRecipient != "" && !personhash.IsHash(envelope.ToRecipient) {
		envelope.ToRecipient = personhash.Hash(envelope.ToRecipient)
	}
	envelope = normaliseRouting(envelope)
	now := service.now()

	stored, outcome, reserved, submitErr := service.submit(ctx, envelope, now)
	// Submit is the single release site. A reserved broadcast slot is given back
	// when the request ends without storing a new broadcast: an error, or a
	// duplicate outcome (a concurrent request stored the key first, or a replace
	// lost the race). A plain replay never reserved, so it has nothing to refund.
	// Cancelling a scheduled broadcast (DELETE /v1/messages) does not refund its
	// slot, so an app that cancels loses that slot for up to an hour. Flipping a
	// scheduled message between broadcast and non-broadcast is not refunded
	// either: replacing a non-broadcast with a broadcast reserves a slot, and
	// replacing a broadcast with a non-broadcast does not give one back, so
	// repeated flips cost one slot per flip to broadcast.
	if reserved && (submitErr != nil || outcome.Duplicate) {
		service.releaseBroadcastSlot(ctx, envelope.AppID)
	}
	return stored, outcome, submitErr
}

// submit is Submit after validation and normalisation. reserved reports that
// this request took a broadcast limiter slot (at most one per request), whatever
// the result.
func (service *Service) submit(
	ctx context.Context, envelope Envelope, now time.Time,
) (StoredMessage, SubmitOutcome, bool, error) {
	reserved := false
	existing, findErr := service.store.GetMessageByKey(ctx, envelope.AppID, envelope.IdempotencyKey)
	if findErr == nil {
		stored, outcome, settled, existingReserved, existingErr := service.submitExisting(ctx, envelope, existing, now)
		reserved = existingReserved
		if existingErr != nil || settled {
			return stored, outcome, reserved, existingErr
		}
		// The message vanished between the lookup and the replace (a retention
		// sweep): submit it as a new one.
	} else if !errors.Is(findErr, ErrMessageNotFound) {
		return StoredMessage{}, SubmitOutcome{}, false, findErr
	}

	targets, resolveErr := service.resolveTargets(ctx, envelope)
	if errors.Is(resolveErr, ErrNoDestinationMatched) && envelope.Hold && service.holdUnrouted &&
		envelope.ToRecipient == "" && envelope.ToDestination == "" && !envelope.ToBroadcast {
		// Only the new-message branch holds, and only when the route (not the
		// body) opted in and the flag is on. Recipient mode, a named
		// destination and a broadcast never hold (fail closed), and every other
		// resolver error returns unchanged below.
		held, heldOutcome, heldErr := service.holdMessage(ctx, envelope, now)
		return held, heldOutcome, reserved, heldErr
	}
	if resolveErr != nil {
		return StoredMessage{}, SubmitOutcome{}, reserved, resolveErr
	}

	if envelope.ToBroadcast && !reserved {
		var reserveErr error
		reserved, reserveErr = service.reserveBroadcastSlot(ctx, envelope.AppID)
		if reserveErr != nil {
			return StoredMessage{}, SubmitOutcome{}, false, reserveErr
		}
	}

	var stored StoredMessage
	var duplicate bool
	var insertErr error
	if isFuture(envelope.DeliverAt, now) {
		stored, duplicate, insertErr = service.store.InsertScheduledMessage(
			ctx, envelope, targets, ScheduledCaps{PerApp: service.maxScheduled, Total: service.maxTotal})
	} else {
		stored, duplicate, insertErr = service.store.InsertMessage(ctx, envelope, targets)
	}
	if insertErr != nil {
		return StoredMessage{}, SubmitOutcome{}, reserved, insertErr
	}
	outcome := newSubmitOutcome(stored, duplicate, false)
	if !duplicate {
		service.logger.Info("message accepted",
			"message_id", stored.ID, "app_id", stored.Envelope.AppID,
			"channel", stored.Envelope.Channel, "deliveries", len(stored.Deliveries),
			"scheduled", outcome.Scheduled, "target_kind", targetKind(envelope))
		if !outcome.Scheduled {
			service.wake()
		}
	}
	return stored, outcome, reserved, nil
}

// targetKind names how envelope addresses its targets, for the audit log.
func targetKind(envelope Envelope) string {
	switch {
	case envelope.ToBroadcast:
		return "broadcast"
	case envelope.ToRecipient != "":
		return "recipient"
	case envelope.ToDestination != "":
		return "destination"
	default:
		return "route"
	}
}

// reserveBroadcastSlot takes one slot of appID's broadcast cap. It returns
// reserved=true only after a successful Reserve. A *broadcastlimit.RateLimitedError
// is returned unchanged; a nil limiter or any other limiter error is
// ErrBroadcastUnavailable (fail closed), with the cause kept in the chain.
func (service *Service) reserveBroadcastSlot(ctx context.Context, appID string) (bool, error) {
	if service.broadcastLimiter == nil {
		service.logger.Error("broadcast limit unavailable", "app_id", appID, "cause", "limiter not configured")
		return false, ErrBroadcastUnavailable
	}
	reserveErr := service.broadcastLimiter.Reserve(ctx, appID)
	if reserveErr == nil {
		return true, nil
	}
	var rateLimited *broadcastlimit.RateLimitedError
	if errors.As(reserveErr, &rateLimited) {
		service.logger.Warn("broadcast rate limited", "app_id", appID, "retry_after", rateLimited.RetryAfter)
		return false, reserveErr
	}
	// A canceled context means the client went away; the HTTP layer logs that.
	if !errors.Is(reserveErr, context.Canceled) {
		service.logger.Error("broadcast limit unavailable", "app_id", appID, "error", reserveErr)
	}
	return false, fmt.Errorf("%w: %w", ErrBroadcastUnavailable, reserveErr)
}

// releaseBroadcastSlot gives one slot back, best effort: it runs on a context
// detached from the request (which may already be cancelled), bounded by
// broadcastlimit.ReleaseTimeout, and a failure is logged and never changes the
// request's result.
func (service *Service) releaseBroadcastSlot(ctx context.Context, appID string) {
	releaseCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), broadcastlimit.ReleaseTimeout)
	defer cancel()
	if releaseErr := service.broadcastLimiter.Release(releaseCtx, appID); releaseErr != nil {
		service.logger.Error("broadcast slot release failed", "app_id", appID, "error", releaseErr)
	}
}

// holdMessage stores an unrouted message as held. The worker is never woken: a
// held message has no delivery. Held is true only for a fresh insert.
func (service *Service) holdMessage(
	ctx context.Context, envelope Envelope, now time.Time,
) (StoredMessage, SubmitOutcome, error) {
	stored, duplicate, insertErr := service.store.InsertHeldMessage(ctx, envelope, service.heldCaps, now)
	if insertErr != nil {
		return StoredMessage{}, SubmitOutcome{}, insertErr
	}
	outcome := SubmitOutcome{Duplicate: duplicate, Held: !duplicate}
	if !duplicate {
		service.logger.Info("message held",
			"message_id", stored.ID, "app_id", stored.Envelope.AppID, "channel", stored.Envelope.Channel)
	}
	return stored, outcome, nil
}

// submitExisting handles a submit whose key already exists. settled is false
// only when the message disappeared before it could be replaced, in which case
// the caller submits it as a new message. reserved is true on every return that
// follows a successful broadcast Reserve (a replace from a non-broadcast to a
// broadcast), settled or not; it never calls Release, Submit does.
func (service *Service) submitExisting(
	ctx context.Context, envelope Envelope, existing StoredMessage, now time.Time,
) (StoredMessage, SubmitOutcome, bool, bool, error) {
	if DeriveStatus(existing.Deliveries, existing.State()) != StatusScheduled || sameContent(existing.Envelope, envelope) {
		return existing, newSubmitOutcome(existing, true, false), true, false, nil
	}

	targets, resolveErr := service.resolveTargets(ctx, envelope)
	if resolveErr != nil {
		return StoredMessage{}, SubmitOutcome{}, true, false, resolveErr
	}
	reserved := false
	if envelope.ToBroadcast && !existing.Envelope.ToBroadcast {
		// A broadcast-to-broadcast content replace is not a new broadcast and
		// reserves nothing.
		var reserveErr error
		reserved, reserveErr = service.reserveBroadcastSlot(ctx, envelope.AppID)
		if reserveErr != nil {
			return StoredMessage{}, SubmitOutcome{}, true, false, reserveErr
		}
	}
	stored, replaced, replaceErr := service.store.ReplaceScheduledMessage(ctx, envelope, targets, now)
	if errors.Is(replaceErr, ErrMessageNotFound) {
		// The row was not there to lock. Another submit may have inserted the key
		// in the meantime; if so it is the stored message.
		current, findErr := service.store.GetMessageByKey(ctx, envelope.AppID, envelope.IdempotencyKey)
		if findErr == nil {
			return current, newSubmitOutcome(current, true, false), true, reserved, nil
		}
		if errors.Is(findErr, ErrMessageNotFound) {
			return StoredMessage{}, SubmitOutcome{}, false, reserved, nil
		}
		return StoredMessage{}, SubmitOutcome{}, true, reserved, findErr
	}
	if replaceErr != nil {
		return StoredMessage{}, SubmitOutcome{}, true, reserved, replaceErr
	}
	outcome := newSubmitOutcome(stored, !replaced, replaced)
	if replaced {
		service.logger.Info("message replaced",
			"message_id", stored.ID, "app_id", stored.Envelope.AppID,
			"channel", stored.Envelope.Channel, "deliveries", len(stored.Deliveries),
			"scheduled", outcome.Scheduled)
		if !outcome.Scheduled {
			service.wake()
		}
	}
	return stored, outcome, true, reserved, nil
}

// isFuture reports whether deliverAt names an instant strictly after now.
func isFuture(deliverAt *time.Time, now time.Time) bool {
	return deliverAt != nil && deliverAt.After(now)
}

// newSubmitOutcome builds the outcome for stored, deriving Scheduled from its
// deliveries.
func newSubmitOutcome(stored StoredMessage, duplicate bool, replaced bool) SubmitOutcome {
	return SubmitOutcome{
		Duplicate: duplicate,
		Replaced:  replaced,
		Scheduled: DeriveStatus(stored.Deliveries, stored.State()) == StatusScheduled,
	}
}

// resolveTargets resolves envelope's destinations and snapshots them as delivery
// targets. It fails closed: no match, or a destination type without a sink,
// stores nothing.
func (service *Service) resolveTargets(ctx context.Context, envelope Envelope) ([]DeliveryTarget, error) {
	if envelope.ToBroadcast {
		broadcastTarget, broadcastErr := service.broadcastNtfyTarget(ctx, envelope)
		if broadcastErr != nil {
			return nil, broadcastErr
		}
		return []DeliveryTarget{broadcastTarget}, nil
	}
	if envelope.ToRecipient != "" {
		return service.resolveRecipientTargets(ctx, envelope)
	}
	resolved, resolveErr := service.resolveRouteDestinations(ctx, envelope)
	if resolveErr != nil {
		return nil, resolveErr
	}
	return service.routeTargets(envelope, resolved)
}

// resolveRouteDestinations is the pair-level half of the route branch: it asks
// the registry for envelope's destinations and returns them in order, with no
// type or display check. An empty result is ErrNoDestinationMatched.
func (service *Service) resolveRouteDestinations(
	ctx context.Context, envelope Envelope,
) ([]registry.ResolvedDestination, error) {
	resolved, resolveErr := service.resolver.Resolve(ctx, envelope.AppID, envelope.ToDestination, envelope.Channel)
	if resolveErr != nil {
		return nil, resolveErr
	}
	if len(resolved) == 0 {
		return nil, ErrNoDestinationMatched
	}
	// A named send to a destination with no URL yet is refused before any target or
	// delivery row is built, unless the envelope opts in (heartbeat alerts only), in
	// which case the delivery is created and the worker parks it. Fan-out keeps
	// pending destinations: they get a delivery that the worker parks until the URL
	// is filled. Held-message release may create deliveries to pending rows too.
	if envelope.ToDestination != "" && !envelope.AllowPendingDestination {
		for _, destination := range resolved {
			if destination.Pending {
				return nil, registry.ErrDestinationPending
			}
		}
	}
	return resolved, nil
}

// routeTargets is the per-message half of the route branch: for each resolved
// destination, in order, it applies the supported-type check and then the
// display check, and snapshots the destination as a delivery target.
func (service *Service) routeTargets(
	envelope Envelope, resolved []registry.ResolvedDestination,
) ([]DeliveryTarget, error) {
	targets := make([]DeliveryTarget, 0, len(resolved))
	for _, destination := range resolved {
		if !service.supportedTypes[destination.Type] {
			return nil, ErrUnsupportedDestinationType
		}
		humanFacing := destination.Type == registry.TypeNtfy || destination.Type == registry.TypeDiscord ||
			destination.Type == registry.TypeWebpush
		if humanFacing && !envelope.Display.HasRenderableText() {
			return nil, &ValidationError{Message: errMsgDisplayRequired}
		}
		// Copy the ID so each target points at its own value, not the loop variable.
		destinationID := destination.ID
		targets = append(targets, DeliveryTarget{
			DestinationID:   &destinationID,
			DestinationName: destination.Name,
			DestinationType: destination.Type,
		})
	}
	return targets, nil
}

// resolveRecipientTargets snapshots the delivery targets for a to.recipient
// envelope, whose ToRecipient is already a person hash, according to its
// effective via: ntfy builds only the @recipient target, personal only one
// @personal_<id> target per named destination, both the two together. The set
// is a snapshot taken here, at submit/replace time; it is never recomputed at
// release. An unknown via is denied.
//
// The ntfy leg bypasses the registry (there is no destination row), so it fails
// closed itself: ntfy must have a sink, the per-person topic must fit ntfy's
// 64-character cap, the display must be renderable, and the app must have a
// publisher token (a nil Publishers is that same refusal, not a panic). The
// personal leg needs only a renderable display and every named destination
// deliverable.
func (service *Service) resolveRecipientTargets(ctx context.Context, envelope Envelope) ([]DeliveryTarget, error) {
	switch envelope.ToRecipientVia.OrDefault() {
	case RecipientViaNtfy:
		ntfyTarget, ntfyErr := service.recipientNtfyTarget(ctx, envelope)
		if ntfyErr != nil {
			return nil, ntfyErr
		}
		return []DeliveryTarget{ntfyTarget}, nil
	case RecipientViaPersonal:
		if !envelope.Display.HasRenderableText() {
			return nil, &ValidationError{Message: errMsgDisplayRequired}
		}
		return service.selectedPersonalTargets(ctx, envelope)
	case RecipientViaBoth:
		ntfyTarget, ntfyErr := service.recipientNtfyTarget(ctx, envelope)
		if ntfyErr != nil {
			return nil, ntfyErr
		}
		personalTargets, personalErr := service.selectedPersonalTargets(ctx, envelope)
		if personalErr != nil {
			return nil, personalErr
		}
		return append([]DeliveryTarget{ntfyTarget}, personalTargets...), nil
	default:
		return nil, &ValidationError{Message: errMsgInvalidVia}
	}
}

// recipientNtfyTarget runs the ntfy-leg checks (sink, topic length, display,
// publisher) and returns the synthetic @recipient target.
func (service *Service) recipientNtfyTarget(ctx context.Context, envelope Envelope) (DeliveryTarget, error) {
	return service.ntfyLegTarget(ctx, envelope, ntfyLeg{
		topic:           personhash.PersonChannelTopic(envelope.AppID, envelope.ToRecipient, envelope.Channel),
		topicTooLong:    "app_id and channel are too long for a recipient topic",
		destinationName: registry.RecipientDestinationName,
	})
}

// broadcastNtfyTarget runs the same checks as recipientNtfyTarget (through
// ntfyLegTarget) and returns the synthetic @broadcast target.
func (service *Service) broadcastNtfyTarget(ctx context.Context, envelope Envelope) (DeliveryTarget, error) {
	return service.ntfyLegTarget(ctx, envelope, ntfyLeg{
		topic:           registry.BroadcastTopic(envelope.AppID),
		topicTooLong:    `app_id is too long for a broadcast topic (app_id + "-broadcast" must be at most 64 characters)`,
		destinationName: registry.BroadcastDestinationName,
	})
}

// ntfyLeg is what differs between the recipient and broadcast ntfy legs.
type ntfyLeg struct {
	topic           string
	topicTooLong    string
	destinationName string
}

// ntfyLegTarget runs the shared ntfy-leg checks in order (sink, topic length,
// display, publisher) and returns the synthetic target named by leg.
func (service *Service) ntfyLegTarget(ctx context.Context, envelope Envelope, leg ntfyLeg) (DeliveryTarget, error) {
	if !service.supportedTypes[registry.TypeNtfy] {
		return DeliveryTarget{}, ErrUnsupportedDestinationType
	}
	if len(leg.topic) > maxNtfyTopicLength {
		return DeliveryTarget{}, &ValidationError{Message: leg.topicTooLong}
	}
	if !envelope.Display.HasRenderableText() {
		return DeliveryTarget{}, &ValidationError{Message: errMsgDisplayRequired}
	}
	if service.publishers == nil {
		return DeliveryTarget{}, registry.ErrNoPublisher
	}
	hasPublisher, publisherErr := service.publishers.HasPublisher(ctx, envelope.AppID)
	if publisherErr != nil {
		return DeliveryTarget{}, publisherErr
	}
	if !hasPublisher {
		return DeliveryTarget{}, registry.ErrNoPublisher
	}
	return DeliveryTarget{
		DestinationID:   nil,
		DestinationName: leg.destinationName,
		DestinationType: registry.TypeNtfy,
	}, nil
}

// selectedPersonalTargets resolves the named personal destinations. Any miss
// (nil service, count mismatch, a type with no sink) is the one generic
// ErrPersonalDestinationUnavailable so a response never confirms that a named
// id exists; a store error propagates unchanged.
func (service *Service) selectedPersonalTargets(ctx context.Context, envelope Envelope) ([]DeliveryTarget, error) {
	if service.personals == nil || len(envelope.ToPersonalDestinationIDs) == 0 {
		return nil, ErrPersonalDestinationUnavailable
	}
	selected, selectErr := service.personals.SelectedTargets(
		ctx, envelope.AppID, envelope.ToRecipient, envelope.ToPersonalDestinationIDs)
	if selectErr != nil {
		return nil, selectErr
	}
	if len(selected) != len(envelope.ToPersonalDestinationIDs) {
		return nil, ErrPersonalDestinationUnavailable
	}
	targets := make([]DeliveryTarget, 0, len(selected))
	for _, personalTarget := range selected {
		if !service.supportedTypes[personalTarget.Type] {
			return nil, ErrPersonalDestinationUnavailable
		}
		targets = append(targets, DeliveryTarget{
			DestinationID:   nil,
			DestinationName: personal.PersonalDeliveryName(personalTarget.ID),
			DestinationType: personalTarget.Type,
		})
	}
	return targets, nil
}

// Get returns the message with the given id, scoped to appID: a message that
// belongs to another app is reported as ErrMessageNotFound, exactly like an
// absent one, so one app can neither read nor probe for another's messages. A
// malformed appID is a *ValidationError.
func (service *Service) Get(ctx context.Context, appID string, id string) (StoredMessage, error) {
	if validateErr := ValidateAppID(appID); validateErr != nil {
		return StoredMessage{}, validateErr
	}
	stored, getErr := service.store.GetMessage(ctx, id)
	if getErr != nil {
		return StoredMessage{}, getErr
	}
	if stored.Envelope.AppID != appID {
		return StoredMessage{}, ErrMessageNotFound
	}
	return stored, nil
}

// GetByKey returns the message app appID submitted with idempotencyKey, or
// ErrMessageNotFound. Malformed inputs are a *ValidationError and never reach
// the store.
func (service *Service) GetByKey(ctx context.Context, appID string, idempotencyKey string) (StoredMessage, error) {
	if validateErr := ValidateAppID(appID); validateErr != nil {
		return StoredMessage{}, validateErr
	}
	if validateErr := ValidateIdempotencyKey(idempotencyKey); validateErr != nil {
		return StoredMessage{}, validateErr
	}
	return service.store.GetMessageByKey(ctx, appID, idempotencyKey)
}

// Await polls the message (scoped to appID, as in Get) every PollInterval until
// every delivery has been attempted at least once or has left the pending
// state, or until timeout passes (it then reads once more, so the result is
// never staler than the deadline), and returns the last read. A failed read, or
// a cancelled ctx, returns the last successful read together with the error,
// so a caller that already holds a committed message can still answer with it.
// A non-positive timeout returns after the first read. At most
// MaxConcurrentAwaits calls poll at once: when every slot is taken, Await
// returns its first read immediately (nil error) rather than adding store load.
func (service *Service) Await(
	ctx context.Context, appID string, id string, timeout time.Duration,
) (StoredMessage, error) {
	latest, getErr := service.Get(ctx, appID, id)
	if getErr != nil {
		return StoredMessage{}, getErr
	}
	if timeout <= 0 || attempted(latest) {
		return latest, nil
	}

	select {
	case service.awaitSlots <- struct{}{}:
		defer func() { <-service.awaitSlots }()
	default:
		return latest, nil
	}

	deadline := time.NewTimer(timeout)
	defer deadline.Stop()
	ticker := time.NewTicker(service.pollInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return latest, ctx.Err()
		case <-deadline.C:
			final, finalErr := service.Get(ctx, appID, id)
			if finalErr != nil {
				return latest, finalErr
			}
			return final, nil
		case <-ticker.C:
			next, nextErr := service.Get(ctx, appID, id)
			if nextErr != nil {
				return latest, nextErr
			}
			latest = next
			if attempted(latest) {
				return latest, nil
			}
		}
	}
}

// attempted reports whether every delivery has been tried at least once or is no
// longer pending.
func attempted(stored StoredMessage) bool {
	for _, delivery := range stored.Deliveries {
		if delivery.State == StatePending && delivery.AttemptCount < 1 {
			return false
		}
	}
	return true
}

// ListDeliveries returns up to limit deliveries in state, newest-updated first.
// state must be one of the State* values and limit must be in [1, MaxListLimit];
// anything else is a *ValidationError. The result is never nil without an error.
func (service *Service) ListDeliveries(ctx context.Context, state string, limit int) ([]AdminDelivery, error) {
	if !isDeliveryState(state) {
		return nil, &ValidationError{Message: "invalid state"}
	}
	if limit < 1 || limit > MaxListLimit {
		return nil, &ValidationError{Message: "invalid limit"}
	}
	deliveries, listErr := service.store.ListDeliveries(ctx, state, limit)
	if listErr != nil {
		return nil, listErr
	}
	if deliveries == nil {
		deliveries = []AdminDelivery{}
	}
	return deliveries, nil
}

// ListAttempts returns a delivery's attempts in attempt order, or
// ErrDeliveryNotFound.
func (service *Service) ListAttempts(ctx context.Context, deliveryID int64) ([]Attempt, error) {
	attempts, listErr := service.store.ListAttempts(ctx, deliveryID)
	if listErr != nil {
		return nil, listErr
	}
	if attempts == nil {
		attempts = []Attempt{}
	}
	return attempts, nil
}

// Cancel cancels app appID's scheduled message with the given id. It is scoped
// to the app: another app's message, an unknown id and an id that is not a
// canonical UUID all report StatusNotFound with Found false (the id is echoed
// as MessageID), and a non-UUID id never reaches the store. An already
// cancelled message reports Cancelled true; a released one reports Cancelled
// false with its real status. A malformed appID is a *ValidationError.
func (service *Service) Cancel(ctx context.Context, appID string, id string) (CancelOutcome, error) {
	if validateErr := ValidateAppID(appID); validateErr != nil {
		return CancelOutcome{}, validateErr
	}
	if !canonicalUUIDPattern.MatchString(id) {
		return notFoundOutcome(id), nil
	}
	outcome, cancelErr := service.store.CancelMessage(ctx, id, appID, service.now())
	return service.finishCancel(outcome, cancelErr, id)
}

// CancelByKey is Cancel for the message app appID submitted with idempotencyKey.
// An unknown key reports StatusNotFound with an empty MessageID. Malformed
// inputs are a *ValidationError and never reach the store.
func (service *Service) CancelByKey(ctx context.Context, appID string, idempotencyKey string) (CancelOutcome, error) {
	if validateErr := ValidateAppID(appID); validateErr != nil {
		return CancelOutcome{}, validateErr
	}
	if validateErr := ValidateIdempotencyKey(idempotencyKey); validateErr != nil {
		return CancelOutcome{}, validateErr
	}
	outcome, cancelErr := service.store.CancelMessageByKey(ctx, appID, idempotencyKey, service.now())
	return service.finishCancel(outcome, cancelErr, "")
}

// AdminCancel is Cancel for the operator: it finds the message in any app.
func (service *Service) AdminCancel(ctx context.Context, id string) (CancelOutcome, error) {
	if !canonicalUUIDPattern.MatchString(id) {
		return notFoundOutcome(id), nil
	}
	outcome, cancelErr := service.store.AdminCancelMessage(ctx, id, service.now())
	return service.finishCancel(outcome, cancelErr, id)
}

// finishCancel turns a store result into the service's: a miss becomes the
// not_found outcome echoing requestedID, and a message this call newly
// cancelled is logged (an idempotent repeat is not).
func (service *Service) finishCancel(
	outcome CancelOutcome, cancelErr error, requestedID string,
) (CancelOutcome, error) {
	if cancelErr != nil {
		return CancelOutcome{}, cancelErr
	}
	if !outcome.Found {
		return notFoundOutcome(requestedID), nil
	}
	if outcome.Transitioned {
		service.logger.Info("message cancel", "message_id", outcome.MessageID)
	}
	return outcome, nil
}

// notFoundOutcome is the cancel result for a message that does not exist (or
// that the caller may not see), echoing the requested id.
func notFoundOutcome(requestedID string) CancelOutcome {
	return CancelOutcome{MessageID: requestedID, Status: StatusNotFound}
}

// ListScheduled returns up to limit scheduled messages, soonest deliver_at
// first, and the total number of scheduled messages. limit must be in [1,
// MaxListLimit], else a *ValidationError. The slice is never nil without an
// error.
func (service *Service) ListScheduled(ctx context.Context, limit int) ([]ScheduledMessage, int, error) {
	if limit < 1 || limit > MaxListLimit {
		return nil, 0, &ValidationError{Message: "invalid limit"}
	}
	scheduled, total, listErr := service.store.ListScheduled(ctx, limit)
	if listErr != nil {
		return nil, 0, listErr
	}
	if scheduled == nil {
		scheduled = []ScheduledMessage{}
	}
	return scheduled, total, nil
}

// ListHeldFailures returns up to limit held messages whose release failed
// terminally, newest first, and the uncapped total. limit must be in [1,
// MaxListLimit], else a *ValidationError. The slice is never nil without an
// error.
func (service *Service) ListHeldFailures(ctx context.Context, limit int) ([]HeldFailure, int, error) {
	if limit < 1 || limit > MaxListLimit {
		return nil, 0, &ValidationError{Message: "invalid limit"}
	}
	failures, total, listErr := service.store.ListHeldFailures(ctx, limit)
	if listErr != nil {
		return nil, 0, listErr
	}
	if failures == nil {
		failures = []HeldFailure{}
	}
	return failures, total, nil
}

// Replay returns a dead delivery to the queue with a fresh retry budget and
// wakes the worker. It returns ErrDeliveryNotFound for an unknown delivery and
// ErrDeliveryNotDead unless the delivery is dead.
func (service *Service) Replay(ctx context.Context, deliveryID int64) (AdminDelivery, error) {
	replayed, replayErr := service.store.Replay(ctx, deliveryID, service.now())
	if replayErr != nil {
		return AdminDelivery{}, replayErr
	}
	service.logger.Info("delivery replayed", "delivery_id", replayed.ID, "message_id", replayed.MessageID)
	service.wake()
	return replayed, nil
}
