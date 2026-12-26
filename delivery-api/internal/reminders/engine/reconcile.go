package engine

import (
	"context"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
)

// preferenceFor returns a copy of the person's preference, or nil.
func (run *appRun) preferenceFor(personHash string) *reminders.Preference {
	found, ok := run.state.Preferences[personHash]
	if !ok {
		return nil
	}
	return &found
}

// groupFor returns the app's group with the key.
func (run *appRun) groupFor(key string) (reminders.Group, bool) {
	for _, group := range run.state.Groups {
		if group.Key == key {
			return group, true
		}
	}
	return reminders.Group{}, false
}

// typeFor returns the catalog type with the id.
func (run *appRun) typeFor(id string) (reminders.CatalogType, bool) {
	for _, typ := range run.catalog.Types {
		if typ.ID == id {
			return typ, true
		}
	}
	return reminders.CatalogType{}, false
}

// rekey moves each UTC-keyed missing_timezone row whose person now resolves a
// zone onto the local-date key (D9). It runs before the sweep and before the
// candidates are evaluated, so a rewritten Due row is then evaluated as usual.
func (engine *Engine) rekey(ctx context.Context, run *appRun, counts *TickCounts) error {
	rows, err := engine.config.Store.ListUTCKeyedFires(ctx, run.appID, run.now.Add(-CatchUpWindow-RekeyScanExtra))
	if err != nil {
		return &stepError{step: "rekey", err: err}
	}
	for _, row := range rows {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if row.Key.Target.Kind != reminders.TargetPerson || row.Key.ItemKey != "" {
			continue
		}
		typ, typeFound := run.typeFor(row.Key.TypeID)
		group, groupFound := run.groupFor(row.Key.GroupKey)
		if !typeFound || !groupFound {
			continue
		}
		pref := run.preferenceFor(row.Key.Target.Ref)
		location, zoneName, resolved := ResolveZone(pref, group)
		if !resolved {
			continue
		}
		// The local date of the row's own slot instant, not the date in its tuple.
		localDate := row.SlotAt.In(location).Format(localDateLayout)
		localSlot := SlotInstant(localDate, SlotMinute(pref, run.catalog.SlotMinutes), location)
		state := slotState(run.now, localSlot)
		if state == SlotFuture {
			continue
		}
		var tuple string
		switch typ.Kind {
		case reminders.CatalogKindDigest:
			tuple = DigestTuple(run.appID, row.Key.Target, group.Key, typ.ID, localDate)
		case reminders.CatalogKindLookahead:
			// Only a local date on the person's weekday has a lookahead key; an
			// invalid stored weekday never matches (E8).
			if weekday, valid := lookaheadWeekday(pref); !valid || ISOWeekday(localDate) != weekday {
				continue
			}
			tuple = LookaheadTuple(run.appID, row.Key.Target.Ref, group.Key, typ.ID, ISOWeek(localDate))
		default:
			continue
		}
		newKey := PeriodKey(tuple)
		if newKey == row.PeriodKey {
			continue
		}
		outcome, err := engine.config.Store.RekeyUTCFire(ctx, reminders.FireRekey{
			ID: row.ID, OldPeriodKey: row.PeriodKey, NewPeriodKey: newKey, NewPeriodTuple: tuple, Zone: zoneName,
		}, run.now)
		if err != nil {
			return &stepError{step: "rekey", err: err}
		}
		if outcome == reminders.RekeyRewritten && state != SlotStale {
			if run.rekeyed == nil {
				run.rekeyed = map[string]bool{}
			}
			run.rekeyed[newKey] = true
		}
		if outcome != reminders.RekeyRewritten || state != SlotStale {
			// RekeyMerged: the period already has its row. RekeyGone: retry next
			// tick. A rewritten Due row is evaluated with the candidates.
			continue
		}
		closeErr := engine.closeStale(ctx, run, reminders.FireClaim{
			Key: row.Key, PeriodKey: newKey, PeriodTuple: tuple, SlotAt: localSlot, Zone: zoneName,
			ReclaimBefore: run.now.Add(-ReclaimTimeout),
		}, typ.ID, counts)
		if err := engine.tolerate(run, closeErr); err != nil {
			return err
		}
	}
	return nil
}

// sweep closes the app's failed and aged-claimed rows whose slot is older than
// the catch-up window as skipped/stale, whatever their local date (D11 step 2).
// It reads at most MaxAgedSweep rows strictly after the app's in-memory cursor,
// which moves past every row read so a row that cannot be closed never blocks
// the rows behind it; an empty read clears the cursor.
func (engine *Engine) sweep(ctx context.Context, run *appRun, counts *TickCounts) error {
	rows, err := engine.config.Store.ListAgedOpenFires(ctx, run.appID,
		run.now.Add(-CatchUpWindow), run.now.Add(-ReclaimTimeout), engine.agedCursors[run.appID], MaxAgedSweep)
	if err != nil {
		return &stepError{step: "sweep", err: err}
	}
	if len(rows) == 0 {
		delete(engine.agedCursors, run.appID)
		return nil
	}
	for _, row := range rows {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		engine.agedCursors[run.appID] = reminders.AgedCursor{SlotAt: row.SlotAt, ID: row.ID}
		if run.rekeyed[row.PeriodKey] {
			continue
		}
		closeErr := engine.closeStale(ctx, run, reminders.FireClaim{
			Key: row.Key, PeriodKey: row.PeriodKey, PeriodTuple: row.PeriodTuple, SlotAt: row.SlotAt,
			Zone: row.Zone, UTCKeyed: row.UTCKeyed, ReclaimBefore: run.now.Add(-ReclaimTimeout),
		}, row.Key.TypeID, counts)
		if err := engine.tolerate(run, closeErr); err != nil {
			return err
		}
	}
	return nil
}

// orphan is an item whose type or stage the catalog no longer has (D17).
type orphan struct {
	reason     reminders.Reason
	item       reminders.StoredItem
	personHash string
	groupKey   string
	slot       Slot
	zone       string
	tuple      string
	periodKey  string
}

// orphanCandidates lists the orphan rows due now: one per opted-in group member
// and orphan item, at the member's own slot on a Due local date. A paused app
// writes none (it sends nothing; the row is written once it resumes).
func (engine *Engine) orphanCandidates(run *appRun) []orphan {
	if run.settings.Paused {
		return nil
	}
	var orphans []orphan
	for _, item := range run.state.Items {
		reason := orphanReason(run, item)
		if reason == "" {
			continue
		}
		group, found := run.groupFor(item.GroupKey)
		if !found {
			continue
		}
		for _, member := range group.Members {
			pref := run.preferenceFor(member)
			if OptedIn(pref, group.Key) != "" {
				continue
			}
			location, zoneName, resolved := ResolveZone(pref, group)
			if !resolved {
				location, zoneName = time.UTC, ""
			}
			minute := SlotMinute(pref, run.catalog.SlotMinutes)
			for _, slot := range DueSlots(run.now, location, minute) {
				if slot.State != SlotDue {
					continue
				}
				target := reminders.Target{Kind: reminders.TargetPerson, Ref: member}
				tuple := OrphanTuple(run.appID, target, group.Key, item.TypeID, item.Key, slot.LocalDate)
				orphans = append(orphans, orphan{
					reason: reason, item: item, personHash: member, groupKey: group.Key,
					slot: slot, zone: zoneName, tuple: tuple, periodKey: PeriodKey(tuple),
				})
			}
		}
	}
	return orphans
}

// orphanReason is unknown_type for an item whose type the catalog lacks,
// unknown_stage for an item of any kind none of whose stages the type lists
// (E13), and "" otherwise.
func orphanReason(run *appRun, item reminders.StoredItem) reminders.Reason {
	typ, found := run.typeFor(item.TypeID)
	if !found {
		return reminders.ReasonUnknownType
	}
	for _, stage := range item.Stages {
		for _, name := range typ.Stages {
			if stage.Name == name {
				return ""
			}
		}
	}
	return reminders.ReasonUnknownStage
}

// evalOrphan writes the orphan's terminal skip row once per local date.
func (engine *Engine) evalOrphan(ctx context.Context, run *appRun, orphanItem orphan, counts *TickCounts) error {
	if row, found := run.fires[orphanItem.periodKey]; found && !rowOpen(row, run.now) {
		return nil
	}
	result, err := engine.config.Store.ClaimFire(ctx, reminders.FireClaim{
		Key: reminders.FireKey{
			AppID: run.appID, Target: reminders.Target{Kind: reminders.TargetPerson, Ref: orphanItem.personHash},
			TypeID: orphanItem.item.TypeID, ItemKey: orphanItem.item.Key, GroupKey: orphanItem.groupKey,
		},
		PeriodKey:     orphanItem.periodKey,
		PeriodTuple:   orphanItem.tuple,
		SlotAt:        orphanItem.slot.At,
		Zone:          orphanItem.zone,
		ReclaimBefore: run.now.Add(-ReclaimTimeout),
	}, run.now)
	if err != nil {
		return &stepError{step: "claim", err: err}
	}
	if !result.Won() {
		return nil
	}
	return engine.finishSkip(ctx, result.Fire, orphanItem.reason, counts)
}
