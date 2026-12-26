package engine

import (
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
)

// ResolveZone picks the person zone, else the group zone (D9). A chosen zone
// that does not load resolves to none (fail closed): a bad person zone never
// falls through to the group zone.
func ResolveZone(preference *reminders.Preference, group reminders.Group) (*time.Location, string, bool) {
	name := group.TimeZone
	if preference != nil && preference.TimeZone != "" {
		name = preference.TimeZone
	}
	if name == "" {
		return nil, "", false
	}
	location, err := time.LoadLocation(name)
	if err != nil {
		return nil, "", false
	}
	return location, name, true
}

// SlotMinute is the person's slot minute of the local day (default 08:00),
// rounded down to a multiple of slotSize (D2).
func SlotMinute(preference *reminders.Preference, slotSize int) int {
	minute := DefaultSlotMinute
	if preference != nil && preference.SlotMinute != nil {
		minute = *preference.SlotMinute
	}
	if slotSize > 0 {
		minute -= minute % slotSize
	}
	return minute
}
