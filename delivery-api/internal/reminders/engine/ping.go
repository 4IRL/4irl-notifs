package engine

import (
	"context"
	"encoding/json"
	"slices"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
)

// pingPayload is the ping envelope payload (E11).
type pingPayload struct {
	Reminder pingPayloadBody `json:"reminder"`
}

type pingPayloadBody struct {
	Kind  string `json:"kind"`
	Type  string `json:"type"`
	Group string `json:"group"`
	Item  string `json:"item"`
	Stage string `json:"stage"`
}

// The E14 log-once sets. Each key keeps its parts as separate fields so a prune
// reads the app and the date without parsing.
type (
	zoneWaitKey struct {
		app, person, group string
	}
	weekdayWarnKey struct {
		person string
		value  int
	}
	// cadenceWaitKey carries the target kind and ref (a person hash or a decimal
	// destination id), so two destinations on one group each log.
	cadenceWaitKey struct {
		app, targetRef, group, item, typeID, stage string
		targetKind                                 reminders.TargetKind
		epoch                                      int
		date                                       string
	}
)

// pruneLogOnceSets drops the entries of apps the catalog no longer lists and the
// cadence-wait entries older than the UTC date of now - 2 days (E14). That date
// is never later than any zone's yesterday, so a live entry is never dropped.
func (engine *Engine) pruneLogOnceSets(listed map[string]bool, now time.Time) {
	for key := range engine.pingZoneWait {
		if !listed[key.app] {
			delete(engine.pingZoneWait, key)
		}
	}
	for appID := range engine.weekdayWarned {
		if !listed[appID] {
			delete(engine.weekdayWarned, appID)
		}
	}
	for key, slotAt := range engine.destUnavailLogged {
		if !listed[key.app] || slotAt.Before(now.Add(-CatchUpWindow)) {
			delete(engine.destUnavailLogged, key)
		}
	}
	engine.pruneGroupLogged(listed)
	cutoff := now.UTC().AddDate(0, 0, -2).Format(localDateLayout)
	for key := range engine.cadenceWaited {
		if !listed[key.app] || key.date < cutoff {
			delete(engine.cadenceWaited, key)
		}
	}
}

// warnInvalidWeekday logs the E4 WARN for a stored weekday outside 1-7 once per
// (app, person, value) per process. The lookahead candidate builder calls it.
func (engine *Engine) warnInvalidWeekday(appID, personHash string, value int) {
	key := weekdayWarnKey{person: personHash, value: value}
	if _, logged := engine.weekdayWarned[appID][key]; logged {
		return
	}
	if engine.weekdayWarned[appID] == nil {
		engine.weekdayWarned[appID] = map[weekdayWarnKey]struct{}{}
	}
	engine.weekdayWarned[appID][key] = struct{}{}
	engine.config.Logger.Warn("reminders lookahead weekday invalid",
		"step", "weekday", "app", appID, "person", key.person, "weekday", key.value)
}

// nextPingFireDate is the first fire date after date for a date on or after the
// anchor, and ok is false when there is none: a once ping, an unknown cadence, a
// date before the anchor, or a next fire slot at or after expiresAt (E5).
func nextPingFireDate(cadence reminders.Cadence, anchor, date string, expiresAt time.Time, slotMinute int, loc *time.Location) (string, bool) {
	elapsed, ok := civilDaysBetween(anchor, date)
	if !ok || elapsed < 0 {
		return "", false
	}
	var step int
	switch cadence.Every {
	case reminders.CatalogEveryDaily:
		step = 1
	case reminders.CatalogEveryNDays:
		if cadence.Days < 1 {
			return "", false
		}
		step = cadence.Days - elapsed%cadence.Days
	case reminders.CatalogEveryWeekly:
		step = 7 - elapsed%7
	default:
		return "", false
	}
	day, err := time.Parse(localDateLayout, date)
	if err != nil {
		return "", false
	}
	next := day.AddDate(0, 0, step).Format(localDateLayout)
	if slot := SlotInstant(next, slotMinute, loc); slot.IsZero() || !slot.Before(expiresAt) {
		return "", false
	}
	return next, true
}

// pingSlots lists the non-future slots a ping is evaluated on: every due slot of
// the catch-up window, plus the anchor date's slot when it fell outside it.
func pingSlots(now time.Time, location *time.Location, minute int, anchor string) []Slot {
	dates := map[string]bool{}
	var slots []Slot
	for _, slot := range DueSlots(now, location, minute) {
		if slot.State != SlotFuture {
			dates[slot.LocalDate] = true
			slots = append(slots, slot)
		}
	}
	if !dates[anchor] {
		at := SlotInstant(anchor, minute, location)
		if state := slotState(now, at); state != SlotFuture {
			slots = append(slots, Slot{LocalDate: anchor, At: at, State: state})
		}
	}
	return slots
}

// pingCandidates lists every ping slot to evaluate now (E1, E2): per ping-type,
// unexpired item whose current stage the type lists, per member of the item's
// group that has a resolvable zone. It also logs cadence_wait days (E5).
func (engine *Engine) pingCandidates(run *appRun) []candidate {
	var candidates []candidate
	seen := map[string]bool{}
	for _, item := range run.state.Items {
		typ, found := run.typeFor(item.TypeID)
		if !found || typ.Kind != reminders.CatalogKindPing || !item.ExpiresAt.After(run.now) {
			continue
		}
		stage, entered := CurrentStage(item, run.now)
		if !entered || !slices.Contains(typ.Stages, stage.Name) {
			continue
		}
		group, found := run.groupFor(item.GroupKey)
		if !found {
			continue
		}
		for _, member := range group.Members {
			pref := run.preferenceFor(member)
			location, zoneName, resolved := ResolveZone(pref, group)
			waitKey := zoneWaitKey{app: run.appID, person: member, group: group.Key}
			if !resolved {
				if _, logged := engine.pingZoneWait[waitKey]; !logged {
					engine.pingZoneWait[waitKey] = struct{}{}
					engine.config.Logger.Info("reminders ping zone wait",
						"step", "ping_no_zone", "app", run.appID, "person", member, "group", group.Key)
				}
				continue
			}
			delete(engine.pingZoneWait, waitKey)
			minute := SlotMinute(pref, run.catalog.SlotMinutes)
			anchor := PingAnchor(stage.At, location, minute)
			if anchor == "" {
				continue
			}
			cadence := EffectiveCadence(typ, pref, item.Key)
			dates := map[string]bool{}
			var slots []Slot
			for _, slot := range DueSlots(run.now, location, minute) {
				if slot.State != SlotFuture {
					dates[slot.LocalDate] = true
					slots = append(slots, slot)
				}
			}
			if !dates[anchor] {
				at := SlotInstant(anchor, minute, location)
				if state := slotState(run.now, at); state != SlotFuture {
					slots = append(slots, Slot{LocalDate: anchor, At: at, State: state})
				}
			}
			for _, slot := range slots {
				fire, bucket := PingFireDate(cadence, anchor, slot.LocalDate)
				if !fire {
					if slot.State == SlotDue {
						engine.logCadenceWait(run, item, personTarget(member), group.Key, stage, cadence, anchor, slot.LocalDate, minute, location)
					}
					continue
				}
				cand := candidate{
					kind: typ.Kind, itemKey: item.Key, stage: stage.Name, item: &item, slot: slot,
					zone: zoneName, location: location, slotMinute: minute, personHash: member, group: group, typ: typ, pref: pref,
				}
				cand.tuple = PingTuple(run.appID, cand.target(), group.Key, typ.ID, item.Key, stage.Name, item.StageEpoch, cadence, bucket)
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

// logCadenceWait logs a quiet day (E5) once per (app, target kind, target ref,
// group, item, type, stage, epoch, local date) per process, only while a later
// fire date exists. A group target logs its destination id, not a person.
func (engine *Engine) logCadenceWait(run *appRun, item reminders.StoredItem, target reminders.Target, groupKey string, stage reminders.Stage, cadence reminders.Cadence, anchor, date string, minute int, location *time.Location) {
	next, ok := nextPingFireDate(cadence, anchor, date, item.ExpiresAt, minute, location)
	if !ok {
		return
	}
	key := cadenceWaitKey{
		app: run.appID, targetKind: target.Kind, targetRef: target.Ref, group: groupKey, item: item.Key,
		typeID: item.TypeID, stage: stage.Name, epoch: item.StageEpoch, date: date,
	}
	if _, logged := engine.cadenceWaited[key]; logged {
		return
	}
	engine.cadenceWaited[key] = struct{}{}
	attrs := []any{
		"step", "cadence_wait", "app", run.appID, "type", item.TypeID, "item", item.Key,
		"group", groupKey, "stage", stage.Name, "date", date, "next_fire_date", next,
	}
	if target.Kind == reminders.TargetPerson {
		attrs = append(attrs, "person", target.Ref)
	} else {
		attrs = append(attrs, "target_kind", string(target.Kind), "target", target.Ref)
	}
	engine.config.Logger.Info("reminders cadence wait", attrs...)
}

// evalPing runs the E6 order for one ping candidate (zone and cadence were
// settled when it was built). It returns an error only for a store failure or
// loop shutdown.
func (engine *Engine) evalPing(ctx context.Context, run *appRun, cand candidate, counts *TickCounts) error {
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
	if cand.isGroup {
		// A group post has no person gate and no Defaults.Enabled check (F1); the
		// builder already kept only empty-audience items (F11).
		if handled, err := engine.groupPrecheck(ctx, run, cand, counts); handled || err != nil {
			return err
		}
	} else {
		if reason := OptedIn(cand.pref, cand.group.Key); reason != "" {
			return engine.skipRow(ctx, run, cand, reason, counts)
		}
		if reason := ItemExclusion(*cand.item, cand.personHash, cand.pref); reason != "" {
			return engine.skipRow(ctx, run, cand, reason, counts)
		}
		if !ItemSwitchedOn(cand.pref, cand.item.Key) && !TypeEnabled(cand.pref, cand.typ) {
			return engine.skipRow(ctx, run, cand, reminders.ReasonDisabled, counts)
		}
	}
	title, body, composeErr := ComposePing(cand.typ, cand.group.Label, *cand.item, cand.location)
	if composeErr != nil {
		engine.config.Logger.Warn("reminders ping template unusable",
			"step", "compose", "app", run.appID, "type", cand.typ.ID, "item", cand.itemKey, "error", composeErr.Error())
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
	payload, err := json.Marshal(pingPayload{Reminder: pingPayloadBody{
		Kind: "ping", Type: cand.typ.ID, Group: cand.group.Key, Item: cand.itemKey, Stage: cand.stage,
	}})
	if err != nil {
		return &stepError{step: "submit", err: err}
	}
	return engine.sendCandidate(ctx, run, cand, engine.baseEnvelope(run, cand, payload, title, body), nil, counts)
}
