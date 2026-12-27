package engine

import (
	"context"
	"errors"
	"slices"
	"strconv"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
)

// destination_unavailable causes of a group destination (the `cause` log field).
// The first four are the F8 pre-check, in its order; the race causes map a
// registry sentinel returned by Submit.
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

// groupDigestCandidates lists every due group digest slot (F1, F9): for each
// group destination and each digest type in its enabled_types, at the
// destination's slot in the group zone. A type missing from the catalog and a
// zoneless group produce no candidate and are logged once per process.
func (engine *Engine) groupDigestCandidates(run *appRun) []candidate {
	if run.destLookupFailed {
		return nil
	}
	var candidates []candidate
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
				if typ.Kind != reminders.CatalogKindDigest {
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
				minute := roundSlotMinute(destination.SlotMinute, run.catalog.SlotMinutes)
				info, infoFound := run.destinations[destination.DestinationID]
				for _, slot := range DueSlots(run.now, location, minute) {
					if slot.State == SlotFuture {
						continue
					}
					cand := candidate{
						kind: typ.Kind, slot: slot, zone: zoneName, group: group, typ: typ,
						isGroup: true, destinationID: destination.DestinationID,
						destination: info, destFound: infoFound,
					}
					cand.tuple = DigestTuple(run.appID, cand.target(), group.Key, typ.ID, slot.LocalDate)
					cand.periodKey = PeriodKey(cand.tuple)
					candidates = append(candidates, cand)
				}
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
