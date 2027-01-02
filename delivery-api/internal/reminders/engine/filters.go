package engine

import (
	"cmp"
	"slices"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
)

// OptedIn runs only the preference-row, master and group opt-out checks (D3).
// It returns "" to pass. It needs no catalog type, so D17's orphan rows use it.
func OptedIn(pref *reminders.Preference, groupKey string) reminders.Reason {
	if pref == nil || !pref.Enabled {
		return reminders.ReasonNotOptedIn
	}
	for _, group := range pref.Groups {
		if group.GroupKey == groupKey && !group.OptedIn {
			return reminders.ReasonNotOptedIn
		}
	}
	return ""
}

// TypeEnabled is the per-type switch (D3): the preference's types[].enabled,
// else the catalog default. A nil preference takes the catalog default.
func TypeEnabled(pref *reminders.Preference, typ reminders.CatalogType) bool {
	enabled := typ.Defaults.Enabled
	if pref == nil {
		return enabled
	}
	for _, override := range pref.Types {
		if override.TypeID == typ.ID && override.Enabled != nil {
			enabled = *override.Enabled
		}
	}
	return enabled
}

// ItemSwitchedOn says whether the person explicitly switched the item on
// (items[].enabled true). Anything else, including no entry, is false.
func ItemSwitchedOn(pref *reminders.Preference, itemKey string) bool {
	if pref == nil {
		return false
	}
	for _, override := range pref.Items {
		if override.ItemKey == itemKey && override.Enabled != nil && *override.Enabled {
			return true
		}
	}
	return false
}

// hasSwitchedOnItem says whether some unexpired item of the type in the group
// is switched on for the person; it lets an off-type digest or lookahead go on.
func hasSwitchedOnItem(state reminders.AppState, typ reminders.CatalogType, groupKey string, pref *reminders.Preference, now time.Time) bool {
	for _, item := range state.Items {
		if item.TypeID == typ.ID && item.GroupKey == groupKey && item.ExpiresAt.After(now) && ItemSwitchedOn(pref, item.Key) {
			return true
		}
	}
	return false
}

// onlySwitchedOn keeps the items the person switched on.
func onlySwitchedOn(items []reminders.StoredItem, pref *reminders.Preference) []reminders.StoredItem {
	kept := make([]reminders.StoredItem, 0, len(items))
	for _, item := range items {
		if ItemSwitchedOn(pref, item.Key) {
			kept = append(kept, item)
		}
	}
	return kept
}

// EffectiveCadence is the ping cadence for one item (E9): the per-item
// override, else the per-type override, else the catalog default, with
// CadenceDays from the winning layer. A type with no default cadence (not a
// ping) returns the zero Cadence and its overrides are ignored.
func EffectiveCadence(typ reminders.CatalogType, pref *reminders.Preference, itemKey string) reminders.Cadence {
	if typ.Defaults.Cadence == nil {
		return reminders.Cadence{}
	}
	cadence := *typ.Defaults.Cadence
	if pref == nil {
		return cadence
	}
	override := func(every string, days *int) reminders.Cadence {
		result := reminders.Cadence{Every: every}
		if days != nil {
			result.Days = *days
		}
		return result
	}
	for _, typeOverride := range pref.Types {
		if typeOverride.TypeID == typ.ID && typeOverride.Cadence != "" {
			cadence = override(typeOverride.Cadence, typeOverride.CadenceDays)
		}
	}
	for _, itemOverride := range pref.Items {
		if itemOverride.ItemKey == itemKey && itemOverride.Cadence != "" {
			cadence = override(itemOverride.Cadence, itemOverride.CadenceDays)
		}
	}
	return cadence
}

// EffectiveRouting is the delivery routing for one person and type (F3): the
// per-type override when set, else the catalog default, else ntfy. The personal
// destination ids come only from the per-type override (nil when none); the
// caller carries it only for personal and both routing.
func EffectiveRouting(pref *reminders.Preference, typ reminders.CatalogType) (routing string, personalIDs []int64) {
	routing = typ.Defaults.Routing
	if routing == "" {
		routing = reminders.CatalogRoutingNtfy
	}
	if pref == nil {
		return routing, nil
	}
	for _, override := range pref.Types {
		if override.TypeID != typ.ID {
			continue
		}
		if override.Routing != "" {
			routing = override.Routing
		}
		personalIDs = override.PersonalDestinationIDs
	}
	return routing, personalIDs
}

// ItemExclusion says why an item is left out of a person's digest (D4), or ""
// to include it. Order: audience, actor, mute, per-item disabled.
func ItemExclusion(item reminders.StoredItem, personHash string, pref *reminders.Preference) reminders.Reason {
	if len(item.Audience) > 0 {
		listed := false
		for _, member := range item.Audience {
			if member == personHash {
				listed = true
				break
			}
		}
		if !listed {
			return reminders.ReasonNotAudience
		}
	}
	if item.ActorPersonHash != "" && item.ActorPersonHash == personHash {
		return reminders.ReasonActorExcluded
	}
	if pref == nil {
		return ""
	}
	for _, override := range pref.Items {
		if override.ItemKey != item.Key {
			continue
		}
		if override.Muted {
			return reminders.ReasonMuted
		}
		if override.Enabled != nil && !*override.Enabled {
			return reminders.ReasonDisabled
		}
	}
	return ""
}

// CurrentStage is the item's latest stage (by position) whose instant is at or
// before now (D13). The bool is false when no stage has been entered.
func CurrentStage(item reminders.StoredItem, now time.Time) (reminders.Stage, bool) {
	var current reminders.Stage
	found := false
	for _, stage := range item.Stages {
		if !stage.At.After(now) {
			current = stage
			found = true
		}
	}
	return current, found
}

type stagedItem struct {
	item  reminders.StoredItem
	stage reminders.Stage
}

// DigestItems lists the items of one digest (D13): of the type, in the group,
// unexpired, passing the item filters, whose current stage is one of the
// type's stages and, for since_last (windowStart non-nil), entered in
// (windowStart, now]. Sorted ascending by (current stage instant, item key).
func DigestItems(state reminders.AppState, typ reminders.CatalogType, groupKey, personHash string, pref *reminders.Preference, windowStart *time.Time, now time.Time) []reminders.StoredItem {
	listed := map[string]bool{}
	for _, name := range typ.Stages {
		listed[name] = true
	}
	var staged []stagedItem
	for _, item := range state.Items {
		if item.TypeID != typ.ID || item.GroupKey != groupKey || !item.ExpiresAt.After(now) {
			continue
		}
		if ItemExclusion(item, personHash, pref) != "" {
			continue
		}
		stage, ok := CurrentStage(item, now)
		if !ok || !listed[stage.Name] {
			continue
		}
		if windowStart != nil && !stage.At.After(*windowStart) {
			continue
		}
		staged = append(staged, stagedItem{item: item, stage: stage})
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

// CursorAfterTruncation is the digest cursor after a body that listed the first
// kept of items (as DigestItems returns them), per D13. It returns now when
// nothing was dropped. The bool reports the all-tied WARN case, where the
// tied dropped items are lost. Precondition 1 <= kept <= len(items); outside
// it the result is now and the caller must treat it as ErrMissingTemplate.
func CursorAfterTruncation(items []reminders.StoredItem, kept int, now time.Time) (time.Time, bool) {
	if kept < 1 || kept >= len(items) {
		return now, false
	}
	instant := func(item reminders.StoredItem) time.Time {
		stage, _ := CurrentStage(item, now)
		return stage.At
	}
	boundary := instant(items[kept-1])
	if instant(items[kept]).After(boundary) {
		return boundary, false
	}
	var below time.Time
	for _, item := range items[:kept] {
		if at := instant(item); at.Before(boundary) && at.After(below) {
			below = at
		}
	}
	if below.IsZero() {
		return boundary, true
	}
	return below, false
}
