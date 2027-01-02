package engine

import (
	"cmp"
	"context"
	"encoding/json"
	"slices"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
)

// lookaheadWeekday is the person's lookahead ISO weekday (E4): the stored one,
// or DefaultWeekday when there is no preference row or no weekday. ok is false
// for a stored value outside 1-7 (the DB CHECK refuses it; defensive).
func lookaheadWeekday(pref *reminders.Preference) (weekday int, ok bool) {
	if pref == nil || pref.Weekday == nil {
		return DefaultWeekday, true
	}
	weekday = *pref.Weekday
	return weekday, weekday >= 1 && weekday <= 7
}

// lookaheadCandidates lists every due lookahead slot (E4): per lookahead type,
// group and member, each non-future horizon date whose local ISO weekday is the
// person's weekday. A member with no resolvable zone uses UTC (D9, E7), so the
// row can be a UTC-keyed missing_timezone one.
func (engine *Engine) lookaheadCandidates(run *appRun) []candidate {
	var candidates []candidate
	for _, typ := range run.catalog.Types {
		if typ.Kind != reminders.CatalogKindLookahead {
			continue
		}
		for _, group := range run.state.Groups {
			for _, member := range group.Members {
				pref := run.preferenceFor(member)
				weekday, valid := lookaheadWeekday(pref)
				if !valid {
					engine.warnInvalidWeekday(run.appID, member, *pref.Weekday)
					continue
				}
				location, zoneName, resolved := ResolveZone(pref, group)
				if !resolved {
					location, zoneName = time.UTC, ""
				}
				minute := SlotMinute(pref, run.catalog.SlotMinutes)
				for _, slot := range DueSlots(run.now, location, minute) {
					if slot.State == SlotFuture || ISOWeekday(slot.LocalDate) != weekday {
						continue
					}
					cand := candidate{
						kind: typ.Kind, slot: slot, zone: zoneName, location: location, slotMinute: minute, personHash: member,
						group: group, typ: typ, pref: pref, noZone: !resolved,
					}
					cand.tuple = LookaheadTuple(run.appID, cand.target(), group.Key, typ.ID, ISOWeek(slot.LocalDate))
					cand.periodKey = PeriodKey(cand.tuple)
					candidates = append(candidates, cand)
				}
			}
		}
	}
	return candidates
}

// LookaheadItems lists the items of one lookahead (E4): of the type, in the
// group, unexpired at now, passing the item filters, with at least one stage
// named in the type's Stages whose instant is in (start, end]. They are sorted
// ascending by their earliest qualifying stage instant, then item key. The
// window keys on the slot, not now, so a retry lists the same items.
func LookaheadItems(state reminders.AppState, typ reminders.CatalogType, groupKey, personHash string, pref *reminders.Preference, start, end, now time.Time) []reminders.StoredItem {
	var staged []stagedItem
	for _, item := range state.Items {
		if item.TypeID != typ.ID || item.GroupKey != groupKey || !item.ExpiresAt.After(now) {
			continue
		}
		if ItemExclusion(item, personHash, pref) != "" {
			continue
		}
		var earliest reminders.Stage
		found := false
		for _, stage := range item.Stages {
			if !slices.Contains(typ.Stages, stage.Name) || !stage.At.After(start) || stage.At.After(end) {
				continue
			}
			if !found || stage.At.Before(earliest.At) {
				earliest, found = stage, true
			}
		}
		if found {
			staged = append(staged, stagedItem{item: item, stage: earliest})
		}
	}
	slices.SortStableFunc(staged, func(left, right stagedItem) int {
		return cmp.Or(
			left.stage.At.Compare(right.stage.At),
			cmp.Compare(left.item.Key, right.item.Key),
		)
	})
	items := make([]reminders.StoredItem, len(staged))
	for index, entry := range staged {
		items[index] = entry.item
	}
	return items
}

// evalLookahead runs E7 for one candidate: stale / existing row / paused /
// not_opted_in / disabled / missing_timezone / empty / missing_template /
// over_cap / Submit. It returns an error only for a store failure or shutdown.
func (engine *Engine) evalLookahead(ctx context.Context, run *appRun, cand candidate, counts *TickCounts) error {
	if cand.slot.State == SlotStale {
		if row, found := run.fires[cand.periodKey]; found && !rowOpen(row, run.now) {
			return nil
		}
		return engine.closeStale(ctx, run, engine.fireClaim(run, cand), cand.typ.ID, counts)
	}
	if engine.existingRowBlocks(run, cand) {
		return nil
	}
	if run.settings.Paused {
		return engine.skipRow(ctx, run, cand, reminders.ReasonPaused, counts)
	}
	offType := false
	if cand.isGroup {
		// A group post has no person gate and no Defaults.Enabled check (F1).
		if handled, err := engine.groupPrecheck(ctx, run, cand, counts); handled || err != nil {
			return err
		}
	} else {
		if reason := OptedIn(cand.pref, cand.group.Key); reason != "" {
			return engine.skipRow(ctx, run, cand, reason, counts)
		}
		offType = !TypeEnabled(cand.pref, cand.typ)
		if offType && !hasSwitchedOnItem(run.state, cand.typ, cand.group.Key, cand.pref, run.now) {
			return engine.skipRow(ctx, run, cand, reminders.ReasonDisabled, counts)
		}
		if cand.noZone {
			cand.utcKeyed = true
			return engine.failRow(ctx, run, cand, reminders.ReasonMissingTimezone, counts)
		}
	}

	// The candidate's own slot minute (the person's, or the group destination's),
	// never SlotMinute(cand.pref, ...): a group has a nil pref, which reads 08:00.
	start, end := LookaheadWindow(cand.slot.At, cand.slot.LocalDate, cand.typ.LookaheadDays, cand.slotMinute, cand.location)
	items := LookaheadItems(run.state, cand.typ, cand.group.Key, cand.personHash, cand.pref, start, end, run.now)
	if offType {
		items = onlySwitchedOn(items, cand.pref)
	}
	if len(items) == 0 {
		reason := reminders.ReasonEmpty
		if offType {
			reason = reminders.ReasonDisabled
		}
		return engine.skipRow(ctx, run, cand, reason, counts)
	}
	title, body, _, composeErr := ComposeDigest(cand.typ, cand.group.Label, items)
	if composeErr != nil {
		engine.config.Logger.Warn("reminders lookahead template unusable",
			"step", "compose", "app", run.appID, "type", cand.typ.ID, "error", composeErr.Error())
		return engine.failRow(ctx, run, cand, reminders.ReasonMissingTemplate, counts)
	}
	if !cand.isGroup {
		if handled, err := engine.routingRefusal(ctx, run, cand, counts); handled || err != nil {
			return err
		}
	}
	if run.sends >= run.capLimit {
		return engine.failRow(ctx, run, cand, reminders.ReasonOverCap, counts)
	}
	payload, err := json.Marshal(digestPayload{Reminder: digestPayloadBody{
		Kind: "lookahead", Type: cand.typ.ID, Group: cand.group.Key, Count: len(items),
	}})
	if err != nil {
		return &stepError{step: "submit", err: err}
	}
	return engine.sendCandidate(ctx, run, cand, engine.baseEnvelope(run, cand, payload, title, body), nil, counts)
}
