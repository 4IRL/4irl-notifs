package engine

import (
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
)

// localDateLayout is the civil date format used in period tuples.
const localDateLayout = "2006-01-02"

// SlotState says where a slot is relative to now.
type SlotState int

// The slot states.
const (
	// SlotDue: the slot has passed and is within CatchUpWindow.
	SlotDue SlotState = iota
	// SlotStale: the slot is older than CatchUpWindow.
	SlotStale
	// SlotFuture: the slot has not happened yet.
	SlotFuture
)

// Slot is one candidate slot on one local date.
type Slot struct {
	LocalDate string
	At        time.Time
	State     SlotState
}

// SlotInstant is the instant of minute-of-day on localDate ("YYYY-MM-DD") in
// location, by the D7 rules: in a fall-back overlap the earlier occurrence, in a
// spring-forward gap the transition instant. It returns the zero time for an
// unparsable date. It never relies on time.Date's unspecified normalisation.
func SlotInstant(localDate string, minute int, location *time.Location) time.Time {
	day, err := time.Parse(localDateLayout, localDate)
	if err != nil {
		return time.Time{}
	}
	wall := day.Add(time.Duration(minute) * time.Minute) // the wall clock read as UTC
	offsetBefore := zoneOffset(wall.Add(-24*time.Hour), location)
	offsetAfter := zoneOffset(wall.Add(24*time.Hour), location)

	var best time.Time
	for _, offset := range []int{offsetBefore, offsetAfter} {
		instant := wall.Add(-time.Duration(offset) * time.Second)
		if zoneOffset(instant, location) != offset {
			continue
		}
		if best.IsZero() || instant.Before(best) {
			best = instant
		}
	}
	if !best.IsZero() {
		return best
	}
	// Gap: the wall time never happened. Find the first instant on the
	// after-transition offset between the two candidate instants.
	low := wall.Add(-time.Duration(offsetAfter) * time.Second)
	high := wall.Add(-time.Duration(offsetBefore) * time.Second)
	if !low.Before(high) {
		return wall.Add(-time.Duration(offsetAfter) * time.Second)
	}
	lowSeconds, highSeconds := low.Unix(), high.Unix()
	for lowSeconds+1 < highSeconds {
		middle := lowSeconds + (highSeconds-lowSeconds)/2
		if zoneOffset(time.Unix(middle, 0), location) == offsetBefore {
			lowSeconds = middle
		} else {
			highSeconds = middle
		}
	}
	return time.Unix(highSeconds, 0).UTC()
}

// zoneOffset is location's UTC offset in seconds at the instant.
func zoneOffset(instant time.Time, location *time.Location) int {
	_, offset := instant.In(location).Zone()
	return offset
}

// DueSlots returns today's and then yesterday's slot in location (D8), each marked
// Due, Stale or Future relative to now.
func DueSlots(now time.Time, location *time.Location, minute int) []Slot {
	local := now.In(location)
	today := time.Date(local.Year(), local.Month(), local.Day(), 0, 0, 0, 0, time.UTC)
	dates := []string{
		today.Format(localDateLayout),
		today.AddDate(0, 0, -1).Format(localDateLayout),
	}
	slots := make([]Slot, 0, len(dates))
	for _, date := range dates {
		at := SlotInstant(date, minute, location)
		slots = append(slots, Slot{LocalDate: date, At: at, State: slotState(now, at)})
	}
	return slots
}

func slotState(now, at time.Time) SlotState {
	switch {
	case at.After(now):
		return SlotFuture
	case now.Sub(at) <= CatchUpWindow:
		return SlotDue
	default:
		return SlotStale
	}
}

// RetryReady says whether a re-claimable failed row may be re-claimed (D16).
// A send_failed row waits min(2^attempts x tick, MaxRetrySpacing) after
// claimed_at; any other reason is ready once now is after claimed_at.
func RetryReady(fire reminders.Fire, now time.Time, tick time.Duration) bool {
	if fire.Reason != reminders.ReasonSendFailed {
		return now.After(fire.ClaimedAt)
	}
	wait := MaxRetrySpacing
	if fire.Attempts < 0 {
		wait = tick
	} else if fire.Attempts < 31 {
		if spacing := tick * time.Duration(int64(1)<<uint(fire.Attempts)); spacing > 0 && spacing < wait {
			wait = spacing
		}
	}
	return !now.Before(fire.ClaimedAt.Add(wait))
}
