package engine

import (
	"context"
	"errors"
	"slices"
	"strconv"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
)

// destination_unavailable causes of a group destination (the `cause` log field).
// groupDestinationCause (the F8 pre-check) emits lookup_unconfigured, missing,
// personal_only, disabled, pending and unknown_state; registryRefusalCause maps
// a registry sentinel returned by Submit to race_not_found plus the shared
// causes (personal_only, disabled, pending).
const (
	causeLookupUnconfigured = "lookup_unconfigured"
	causeMissing            = "missing"
	causePersonalOnly       = "personal_only"
	causeDisabled           = "disabled"
	causePending            = "pending"
	causeUnknownState       = "unknown_state"
	causeRaceNotFound       = "race_not_found"
)

// groupLogKey is one log-once entry of the group candidate builder (per process).
type groupLogKey struct {
	step, app, group, typeID string
	destinationID            int64
}

// logGroupOnce reports whether key is new, recording it. The caller logs only on true.
func (engine *Engine) logGroupOnce(key groupLogKey) bool {
	if _, logged := engine.groupLogged[key]; logged {
		return false
	}
	engine.groupLogged[key] = struct{}{}
	return true
}

// roundSlotMinute rounds a minute of the day down to a multiple of slotSize (D2).
func roundSlotMinute(minute, slotSize int) int {
	if slotSize > 0 {
		minute -= minute % slotSize
	}
	return minute
}

// loadDestinations reads the app's group destinations once per tick (F7): one
// by-id lookup for every destination id of every group, none when there are no
// ids. A nil Destinations fails closed and a lookup error suppresses the app's
// group candidates this tick; person candidates are unaffected either way.
func (engine *Engine) loadDestinations(ctx context.Context, run *appRun) {
	var ids []int64
	for _, group := range run.state.Groups {
		for _, destination := range group.Destinations {
			if !slices.Contains(ids, destination.DestinationID) {
				ids = append(ids, destination.DestinationID)
			}
		}
	}
	if len(ids) == 0 {
		return
	}
	slices.Sort(ids)
	if engine.config.Destinations == nil {
		run.destsUnconfigured = true
		if !engine.destNilLogged {
			engine.destNilLogged = true
			engine.config.Logger.Warn("reminders destination lookup not configured; group posts fail closed",
				"step", "destination_lookup", "app", run.appID)
		}
		return
	}
	found, err := engine.config.Destinations.AppDestinationsByID(ctx, run.appID, ids)
	if err != nil {
		run.destLookupFailed = true
		engine.config.Logger.Error("reminders destination lookup failed",
			"step", "destination_lookup", "app", run.appID, "error", err.Error())
		return
	}
	run.destinations = found
}

// groupSlotSource is one (group destination, enabled type) pair of a kind with
// the group's zone and the destination's rounded slot minute resolved (F1, F9).
type groupSlotSource struct {
	group       reminders.Group
	destination reminders.GroupDestination
	typ         reminders.CatalogType
	location    *time.Location
	zoneName    string
	minute      int
	info        registry.AppDestination
	infoFound   bool
}

// groupSources lists every (destination, type) pair of the kind: for each group
// destination and each type of that kind in its enabled_types. A type missing
// from the catalog and a zoneless group produce no source and are logged once
// per process. Nothing is listed when the destination lookup failed.
func (engine *Engine) groupSources(run *appRun, kind string) []groupSlotSource {
	if run.destLookupFailed {
		return nil
	}
	var sources []groupSlotSource
	for _, group := range run.state.Groups {
		for _, destination := range group.Destinations {
			listedTypes := map[string]bool{}
			for _, typeID := range destination.EnabledTypes {
				if listedTypes[typeID] {
					continue // a repeated id would repeat the same period key
				}
				listedTypes[typeID] = true
				typ, found := run.typeFor(typeID)
				if !found {
					key := groupLogKey{step: "group_unknown_type", app: run.appID, group: group.Key, typeID: typeID, destinationID: destination.DestinationID}
					if engine.logGroupOnce(key) {
						engine.config.Logger.Warn("reminders group destination lists a type the catalog lacks",
							"step", "group_unknown_type", "app", run.appID, "group", group.Key,
							"destination_id", destination.DestinationID, "type", typeID)
					}
					continue
				}
				if typ.Kind != kind {
					continue
				}
				location, zoneName, resolved := ResolveZone(nil, group)
				if !resolved {
					key := groupLogKey{step: "group_no_zone", app: run.appID, group: group.Key, destinationID: destination.DestinationID}
					if engine.logGroupOnce(key) {
						engine.config.Logger.Warn("reminders group has no resolvable zone; no group post",
							"step", "group_no_zone", "app", run.appID, "group", group.Key,
							"destination_id", destination.DestinationID)
					}
					continue
				}
				info, infoFound := run.destinations[destination.DestinationID]
				sources = append(sources, groupSlotSource{
					group: group, destination: destination, typ: typ, location: location, zoneName: zoneName,
					minute: roundSlotMinute(destination.SlotMinute, run.catalog.SlotMinutes), info: info, infoFound: infoFound,
				})
			}
		}
	}
	return sources
}

// baseCandidate is the group candidate fields every kind shares.
func (source groupSlotSource) baseCandidate(slot Slot) candidate {
	return candidate{
		kind: source.typ.Kind, slot: slot, zone: source.zoneName, location: source.location, slotMinute: source.minute,
		group: source.group, typ: source.typ, isGroup: true, destinationID: source.destination.DestinationID,
		destination: source.info, destFound: source.infoFound,
	}
}

// groupDigestCandidates lists every due group digest slot (F1, F9): for each
// group destination and each digest type in its enabled_types, at the
// destination's slot in the group zone.
func (engine *Engine) groupDigestCandidates(run *appRun) []candidate {
	var candidates []candidate
	for _, source := range engine.groupSources(run, reminders.CatalogKindDigest) {
		for _, slot := range DueSlots(run.now, source.location, source.minute) {
			if slot.State == SlotFuture {
				continue
			}
			cand := source.baseCandidate(slot)
			cand.tuple = DigestTuple(run.appID, cand.target(), source.group.Key, source.typ.ID, slot.LocalDate)
			cand.periodKey = PeriodKey(cand.tuple)
			candidates = append(candidates, cand)
		}
	}
	return candidates
}

// groupLookaheadCandidates lists every due group lookahead slot (F1): the group
// destination's slot in the group zone on the default lookahead weekday, one per
// ISO week.
func (engine *Engine) groupLookaheadCandidates(run *appRun) []candidate {
	var candidates []candidate
	for _, source := range engine.groupSources(run, reminders.CatalogKindLookahead) {
		for _, slot := range DueSlots(run.now, source.location, source.minute) {
			if slot.State == SlotFuture || ISOWeekday(slot.LocalDate) != DefaultWeekday {
				continue
			}
			cand := source.baseCandidate(slot)
			cand.tuple = LookaheadTuple(run.appID, cand.target(), source.group.Key, source.typ.ID, ISOWeek(slot.LocalDate))
			cand.periodKey = PeriodKey(cand.tuple)
			candidates = append(candidates, cand)
		}
	}
	return candidates
}

// groupPingCandidates lists every group ping slot to evaluate now (F1): per
// (destination, ping type) pair, each unexpired empty-audience item of the group
// whose current stage the type lists, on the catalog default cadence from the
// first group slot at or after the stage instant. It logs cadence_wait days.
func (engine *Engine) groupPingCandidates(run *appRun) []candidate {
	var candidates []candidate
	seen := map[string]bool{}
	for _, source := range engine.groupSources(run, reminders.CatalogKindPing) {
		for _, item := range run.state.Items {
			if item.TypeID != source.typ.ID || item.GroupKey != source.group.Key || !item.ExpiresAt.After(run.now) {
				continue
			}
			// Empty-audience items only (F11); an actor or a mute has no group meaning.
			if len(item.Audience) > 0 {
				continue
			}
			stage, entered := CurrentStage(item, run.now)
			if !entered || !slices.Contains(source.typ.Stages, stage.Name) {
				continue
			}
			anchor := PingAnchor(stage.At, source.location, source.minute)
			if anchor == "" {
				continue
			}
			cadence := EffectiveCadence(source.typ, nil, item.Key)
			target := groupTarget(source.destination.DestinationID)
			for _, slot := range pingSlots(run.now, source.location, source.minute, anchor) {
				fire, bucket := PingFireDate(cadence, anchor, slot.LocalDate)
				if !fire {
					if slot.State == SlotDue {
						engine.logCadenceWait(run, item, target, source.group.Key, stage, cadence, anchor, slot.LocalDate, source.minute, source.location)
					}
					continue
				}
				cand := source.baseCandidate(slot)
				cand.itemKey, cand.stage, cand.item = item.Key, stage.Name, &item
				cand.tuple = PingTuple(run.appID, cand.target(), source.group.Key, source.typ.ID, item.Key, stage.Name, item.StageEpoch, cadence, bucket)
				cand.periodKey = PeriodKey(cand.tuple)
				if seen[cand.periodKey] {
					continue
				}
				seen[cand.periodKey] = true
				candidates = append(candidates, cand)
			}
		}
	}
	return candidates
}

// groupDestinationCause is the F8 pre-check: why the group's destination cannot
// be posted to, in order missing, personal_only, disabled, pending; "" when it
// can. A state it does not know denies (fail closed).
func groupDestinationCause(run *appRun, cand candidate) string {
	if run.destsUnconfigured {
		return causeLookupUnconfigured
	}
	if !cand.destFound {
		return causeMissing
	}
	if registry.PersonalOnly(cand.destination.Type) {
		return causePersonalOnly
	}
	switch cand.destination.State {
	case registry.StateActive:
		return ""
	case registry.StateDisabled:
		return causeDisabled
	case registry.StatePending:
		return causePending
	default:
		return causeUnknownState
	}
}

// groupPrecheck writes the destination_unavailable row (no Submit, no attempt,
// no send slot) and returns true when the group's destination is unusable.
func (engine *Engine) groupPrecheck(ctx context.Context, run *appRun, cand candidate, counts *TickCounts) (bool, error) {
	cause := groupDestinationCause(run, cand)
	if cause == "" {
		return false, nil
	}
	engine.logDestinationUnavailable(run, cand, cause)
	return true, engine.failRow(ctx, run, cand, reminders.ReasonDestinationUnavailable, counts)
}

// registryRefusalCause maps one of the four registry sentinels a named Submit
// can return (F8 race) to a cause; "" for any other error.
func registryRefusalCause(err error) string {
	switch {
	case errors.Is(err, registry.ErrDestinationPending):
		return causePending
	case errors.Is(err, registry.ErrDestinationDisabled):
		return causeDisabled
	case errors.Is(err, registry.ErrUnknownDestination):
		return causeMissing
	case errors.Is(err, registry.ErrDestinationNotFound):
		return causeRaceNotFound
	default:
		return ""
	}
}

// groupTarget is the ledger and cursor target of a group destination; the Ref is
// the decimal destination id.
func groupTarget(destinationID int64) reminders.Target {
	return reminders.Target{Kind: reminders.TargetGroupDestination, Ref: strconv.FormatInt(destinationID, 10)}
}

// pruneGroupLogged drops log-once entries of apps no longer listed.
func (engine *Engine) pruneGroupLogged(listed map[string]bool) {
	for key := range engine.groupLogged {
		if !listed[key.app] {
			delete(engine.groupLogged, key)
		}
	}
}
