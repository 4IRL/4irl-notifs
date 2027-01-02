package engine

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/message"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/personal"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/personhash"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
)

// Messages is the one message.Service method the engine uses.
type Messages interface {
	Submit(ctx context.Context, envelope message.Envelope) (message.StoredMessage, message.SubmitOutcome, error)
}

// Destinations is the by-id view of an app's registry destinations. Config.Destinations may be nil; group
// candidates then fail closed (F7).
type Destinations interface {
	AppDestinationsByID(ctx context.Context, appID string, ids []int64) (map[int64]registry.AppDestination, error)
}

// PersonalDestinations says which of a person's named personal destinations can be sent to right now.
// Config.Personal may be nil; a candidate that names destinations then fails closed as send_failed.
type PersonalDestinations interface {
	UsableTargets(ctx context.Context, appID, personHash string, ids []int64) ([]personal.Target, error)
}

// FreshnessRecorder is told when a tick reaches its end.
type FreshnessRecorder interface {
	Record(at time.Time)
}

// Config wires an Engine. Interval is the loop tick (it scales send_failed
// retry spacing); Now, Logger and Freshness are optional.
type Config struct {
	Store    reminders.Store
	Messages Messages
	// Destinations is optional (nil allowed): group destination lookup.
	Destinations Destinations
	// Personal is optional (nil allowed): the usable-destination lookup for personal and both routing.
	Personal  PersonalDestinations
	Interval  time.Duration
	Now       func() time.Time
	Logger    *slog.Logger
	Freshness FreshnessRecorder
}

// TickCounts summarises one tick. BoundedApps counts apps that hit the D12
// submit attempt bound.
type TickCounts struct {
	Apps, Candidates, Sent, Skipped, Failed, BoundedApps int
	// Fallbacks counts sends that fell back to ntfy only; each also counts in Sent.
	Fallbacks int
}

// Engine is the reminders loop's one-pass evaluator.
type Engine struct {
	config Config
	// agedCursors is the per-app resume bound of the aged-row sweep. Only the
	// tick goroutine touches it.
	agedCursors map[string]reminders.AgedCursor
	// The E14 log-once sets: allocated in New, touched only by the tick goroutine.
	pingZoneWait  map[zoneWaitKey]struct{}
	weekdayWarned map[string]map[weekdayWarnKey]struct{} // keyed by app
	cadenceWaited map[cadenceWaitKey]struct{}
	// destUnavailLogged is the F12 dedup of the destination_unavailable log:
	// (app, period key, cause) to the slot_at of the period.
	destUnavailLogged map[destUnavailKey]time.Time
	// groupLogged is the log-once set of group candidate builder warnings;
	// destNilLogged is the once-per-process nil Destinations warning (F7).
	groupLogged   map[groupLogKey]struct{}
	destNilLogged bool
}

// New validates config and fills the optional fields.
func New(config Config) (*Engine, error) {
	if config.Store == nil {
		return nil, errors.New("reminders engine: store is required")
	}
	if config.Messages == nil {
		return nil, errors.New("reminders engine: messages is required")
	}
	if config.Interval <= 0 {
		config.Interval = Tick
	}
	if config.Now == nil {
		config.Now = time.Now
	}
	if config.Logger == nil {
		config.Logger = slog.Default()
	}
	return &Engine{
		config:            config,
		agedCursors:       map[string]reminders.AgedCursor{},
		pingZoneWait:      map[zoneWaitKey]struct{}{},
		weekdayWarned:     map[string]map[weekdayWarnKey]struct{}{},
		cadenceWaited:     map[cadenceWaitKey]struct{}{},
		destUnavailLogged: map[destUnavailKey]time.Time{},
		groupLogged:       map[groupLogKey]struct{}{},
	}, nil
}

// stepError names the phase of a per-app store failure.
type stepError struct {
	step string
	err  error
}

func (failure *stepError) Error() string { return failure.step + ": " + failure.err.Error() }
func (failure *stepError) Unwrap() error { return failure.err }

// appRun is the per-app, per-tick working state.
type appRun struct {
	appID       string
	catalog     reminders.Catalog
	state       reminders.AppState
	settings    reminders.AppSettings
	capLimit    int
	sends       int
	fires       map[string]reminders.Fire
	now         time.Time
	attempts    int
	consecutive int
	bounded     bool
	// rekeyed holds the period keys of rows rekeyed to a Due local slot this
	// tick; their slot_at is still the UTC one until the candidate re-claims
	// them, so the aged sweep must leave them alone.
	rekeyed map[string]bool
	// destinations is the app's group destinations by id, loaded once per tick (F7).
	destinations map[int64]registry.AppDestination
	// destsUnconfigured: Config.Destinations is nil, so group candidates fail closed.
	destsUnconfigured bool
	// destLookupFailed: the lookup errored, so the app has no group candidates this tick.
	destLookupFailed bool
}

// Tick runs one pass over every catalog app. A per-app store error is logged
// and the next app proceeds; only a failed app listing is returned.
func (engine *Engine) Tick(ctx context.Context) (TickCounts, error) {
	logger := engine.config.Logger
	now := engine.config.Now().UTC()
	logger.Info("reminders tick start")
	var counts TickCounts
	apps, err := engine.config.Store.ListCatalogApps(ctx)
	if err != nil {
		logger.Error("reminders tick failed", "step", "list_apps", "error", err.Error())
		return counts, fmt.Errorf("list catalog apps: %w", err)
	}
	listed := make(map[string]bool, len(apps))
	for _, appID := range apps {
		listed[appID] = true
	}
	for appID := range engine.agedCursors {
		if !listed[appID] {
			delete(engine.agedCursors, appID)
		}
	}
	engine.pruneLogOnceSets(listed, now)
	for _, appID := range apps {
		if ctx.Err() != nil {
			return counts, ctx.Err()
		}
		counts.Apps++
		if err := engine.tickApp(ctx, appID, now, &counts); err != nil {
			if ctx.Err() != nil {
				return counts, ctx.Err()
			}
			var failure *stepError
			step := "load"
			if errors.As(err, &failure) {
				step = failure.step
			}
			logger.Error("reminders app failed", "step", step, "app", appID, "error", err.Error())
		}
	}
	if engine.config.Freshness != nil {
		engine.config.Freshness.Record(engine.config.Now().UTC())
	}
	logger.Info("reminders tick end",
		"apps", counts.Apps, "candidates", counts.Candidates, "sent", counts.Sent,
		"skipped", counts.Skipped, "failed", counts.Failed, "fallbacks", counts.Fallbacks, "bounded_apps", counts.BoundedApps,
		"duration_ms", engine.config.Now().Sub(now).Milliseconds())
	return counts, nil
}

// candidate is one person reminder (digest, lookahead or ping) on one due slot.
type candidate struct {
	// kind is the catalog kind of typ (digest, lookahead or ping).
	kind string
	// itemKey, stage and item are set for a ping candidate only; a digest has
	// no item, so its ledger row carries a NULL item_key.
	itemKey string
	stage   string
	item    *reminders.StoredItem
	slot    Slot
	zone    string
	// location is the resolved zone of a lookahead or ping candidate (nil for a digest).
	location *time.Location
	// slotMinute is the candidate's own slot minute (the person's preference or the
	// group destination's, already rounded) for a lookahead or ping candidate.
	slotMinute int
	personHash string
	group      reminders.Group
	typ        reminders.CatalogType
	pref       *reminders.Preference
	periodKey  string
	tuple      string
	// noZone: no resolvable zone, so the slot and date use UTC (D9).
	noZone bool
	// utcKeyed marks the claim as a UTC-keyed missing_timezone row.
	utcKeyed bool
	// isGroup marks a group-destination candidate: the target is the destination,
	// there is no person, and destination holds its registry view (destFound false
	// when the lookup did not return it).
	isGroup       bool
	destinationID int64
	destination   registry.AppDestination
	destFound     bool
}

func (cand candidate) target() reminders.Target {
	if cand.isGroup {
		return groupTarget(cand.destinationID)
	}
	return personTarget(cand.personHash)
}

func (engine *Engine) tickApp(ctx context.Context, appID string, now time.Time, counts *TickCounts) error {
	stored, err := engine.config.Store.GetCatalog(ctx, appID)
	if err != nil {
		return &stepError{step: "load", err: err}
	}
	channel := catalogChannel(stored.Catalog)
	if personhash.PersonTopicTooLong(appID, channel) {
		engine.config.Logger.Warn("reminders app id and channel make the ntfy topic too long", "step", "topic_length", "app", appID, "channel", channel)
	}
	state, err := engine.config.Store.LoadAppState(ctx, appID, now)
	if err != nil {
		return &stepError{step: "load", err: err}
	}
	settings, err := engine.config.Store.GetAppSettings(ctx, appID)
	if err != nil {
		return &stepError{step: "load", err: err}
	}
	run := &appRun{appID: appID, catalog: stored.Catalog, state: state, settings: settings, now: now}
	run.capLimit = capLimit(settings, stored.Catalog)
	// The cap count is read first, before the rekey and the aged sweep (D12).
	run.sends, err = engine.config.Store.CountTickSends(ctx, appID, now)
	if err != nil {
		return &stepError{step: "load", err: err}
	}
	if err := engine.rekey(ctx, run, counts); err != nil {
		return err
	}
	if err := engine.sweep(ctx, run, counts); err != nil {
		return err
	}
	engine.loadDestinations(ctx, run)
	candidates := engine.candidates(run)
	orphans := engine.orphanCandidates(run)
	keys := make([]string, 0, len(candidates)+len(orphans))
	for _, cand := range candidates {
		keys = append(keys, cand.periodKey)
	}
	for _, orphanItem := range orphans {
		keys = append(keys, orphanItem.periodKey)
	}
	run.fires, err = engine.config.Store.FiresByPeriodKeys(ctx, appID, keys)
	if err != nil {
		return &stepError{step: "load", err: err}
	}
	for _, cand := range candidates {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		counts.Candidates++
		if err := engine.tolerate(run, engine.evalCandidate(ctx, run, cand, counts)); err != nil {
			return err
		}
	}
	for _, orphanItem := range orphans {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err := engine.tolerate(run, engine.evalOrphan(ctx, run, orphanItem, counts)); err != nil {
			return err
		}
	}
	return nil
}

// tolerate turns a row another instance changed into a warning, so it never
// blocks the rest of the app; any other error is returned.
func (engine *Engine) tolerate(run *appRun, err error) error {
	if err != nil && (errors.Is(err, reminders.ErrClaimLost) || errors.Is(err, reminders.ErrPeriodKeyConflict)) {
		engine.config.Logger.Warn("reminders row changed under us",
			"step", "complete", "app", run.appID, "error", err.Error())
		return nil
	}
	return err
}

// capLimit is the per-tick send limit (D12): the settings override when set
// (a negative one counts as 0), else the catalog cap.
func capLimit(settings reminders.AppSettings, catalog reminders.Catalog) int {
	limit, _ := reminders.ResolveSendCap(settings, &catalog)
	return limit
}

// candidates builds the app's one ordered candidate list (E12): digests,
// lookaheads and pings.
func (engine *Engine) candidates(run *appRun) []candidate {
	candidates := engine.digestCandidates(run)
	candidates = append(candidates, engine.groupDigestCandidates(run)...)
	candidates = append(candidates, engine.lookaheadCandidates(run)...)
	candidates = append(candidates, engine.groupLookaheadCandidates(run)...)
	candidates = append(candidates, engine.pingCandidates(run)...)
	candidates = append(candidates, engine.groupPingCandidates(run)...)
	sortCandidates(candidates)
	return candidates
}

// evalCandidate runs the evaluator for the candidate's kind. An unhandled kind
// does nothing (fail closed).
func (engine *Engine) evalCandidate(ctx context.Context, run *appRun, cand candidate, counts *TickCounts) error {
	switch cand.kind {
	case reminders.CatalogKindDigest:
		return engine.evalDigest(ctx, run, cand, counts)
	case reminders.CatalogKindLookahead:
		return engine.evalLookahead(ctx, run, cand, counts)
	case reminders.CatalogKindPing:
		return engine.evalPing(ctx, run, cand, counts)
	default:
		return nil
	}
}

// sortCandidates orders candidates by (slot_at, target_kind, target_ref,
// type_id, item_key, group_key) (E12). A digest's item_key is empty, so the
// digest-only order is the D12 one.
func sortCandidates(candidates []candidate) {
	slices.SortStableFunc(candidates, func(leftCandidate, rightCandidate candidate) int {
		leftTarget, rightTarget := leftCandidate.target(), rightCandidate.target()
		return cmp.Or(
			leftCandidate.slot.At.Compare(rightCandidate.slot.At),
			cmp.Compare(leftTarget.Kind, rightTarget.Kind),
			cmp.Compare(leftTarget.Ref, rightTarget.Ref),
			cmp.Compare(leftCandidate.typ.ID, rightCandidate.typ.ID),
			cmp.Compare(leftCandidate.itemKey, rightCandidate.itemKey),
			cmp.Compare(leftCandidate.group.Key, rightCandidate.group.Key),
		)
	})
}

// digestCandidates lists every due digest slot for every group member (unsorted).
// A candidate with no resolvable zone uses UTC (D9).
func (engine *Engine) digestCandidates(run *appRun) []candidate {
	var candidates []candidate
	for _, typ := range run.catalog.Types {
		if typ.Kind != reminders.CatalogKindDigest {
			continue
		}
		for _, group := range run.state.Groups {
			for _, member := range group.Members {
				pref := run.preferenceFor(member)
				location, zoneName, ok := ResolveZone(pref, group)
				if !ok {
					location, zoneName = time.UTC, ""
				}
				minute := SlotMinute(pref, run.catalog.SlotMinutes)
				for _, slot := range DueSlots(run.now, location, minute) {
					if slot.State == SlotFuture {
						continue
					}
					cand := candidate{kind: typ.Kind, slot: slot, zone: zoneName, personHash: member, group: group, typ: typ, pref: pref, noZone: !ok}
					cand.tuple = DigestTuple(run.appID, cand.target(), group.Key, typ.ID, slot.LocalDate)
					cand.periodKey = PeriodKey(cand.tuple)
					candidates = append(candidates, cand)
				}
			}
		}
	}
	return candidates
}
