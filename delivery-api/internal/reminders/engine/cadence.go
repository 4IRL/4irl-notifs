package engine

import (
	"fmt"
	"strconv"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
)

// PingAnchor is the anchor local date (E1): the local date of the stage
// instant, or the next local date when that date's slot is before the instant.
// It returns "" for an invalid slot computation.
func PingAnchor(stageAt time.Time, loc *time.Location, slotMinute int) string {
	if loc == nil {
		return ""
	}
	local := stageAt.In(loc)
	day := time.Date(local.Year(), local.Month(), local.Day(), 0, 0, 0, 0, time.UTC)
	date := day.Format(localDateLayout)
	slot := SlotInstant(date, slotMinute, loc)
	if slot.IsZero() {
		return ""
	}
	if slot.Before(stageAt) {
		return day.AddDate(0, 0, 1).Format(localDateLayout)
	}
	return date
}

// civilDaysBetween is the difference of two calendar dates in days (never a
// duration over 24 h, so DST cannot shift it). ok is false for a bad date.
func civilDaysBetween(from, to string) (int, bool) {
	fromDay, err := time.Parse(localDateLayout, from)
	if err != nil {
		return 0, false
	}
	toDay, err := time.Parse(localDateLayout, to)
	if err != nil {
		return 0, false
	}
	return int(toDay.Sub(fromDay) / (24 * time.Hour)), true
}

// PingFireDate says whether date is a fire date for the cadence from anchor
// (E1) and its E3 bucket. It fails closed: false before the anchor, for an
// unknown Every, for every_n_days with Days < 1 and for an unparsable date.
func PingFireDate(cadence reminders.Cadence, anchor, date string) (bool, string) {
	days, ok := civilDaysBetween(anchor, date)
	if !ok || days < 0 {
		return false, ""
	}
	switch cadence.Every {
	case reminders.CatalogEveryOnce:
		return days == 0, ""
	case reminders.CatalogEveryDaily:
		return true, date
	case reminders.CatalogEveryNDays:
		if cadence.Days < 1 || days%cadence.Days != 0 {
			return false, ""
		}
		return true, strconv.Itoa(days / cadence.Days)
	case reminders.CatalogEveryWeekly:
		if days%7 != 0 {
			return false, ""
		}
		return true, ISOWeek(date)
	}
	return false, ""
}

// ISOWeekday is the ISO weekday of a local date, Monday 1 to Sunday 7, or 0
// for an unparsable date.
func ISOWeekday(date string) int {
	day, err := time.Parse(localDateLayout, date)
	if err != nil {
		return 0
	}
	if day.Weekday() == time.Sunday {
		return 7
	}
	return int(day.Weekday())
}

// ISOWeek is "YYYY-Www" using the ISO week-year, or "" for an unparsable date.
func ISOWeek(date string) string {
	day, err := time.Parse(localDateLayout, date)
	if err != nil {
		return ""
	}
	year, week := day.ISOWeek()
	return fmt.Sprintf("%04d-W%02d", year, week)
}

// LookaheadWindow is the (start, end] window of a lookahead: start is the slot
// instant and end is the slot on fireDate plus days local days (E4).
func LookaheadWindow(slotAt time.Time, fireDate string, days, slotMinute int, loc *time.Location) (time.Time, time.Time) {
	day, err := time.Parse(localDateLayout, fireDate)
	if err != nil {
		return slotAt, slotAt
	}
	endDate := day.AddDate(0, 0, days).Format(localDateLayout)
	return slotAt, SlotInstant(endDate, slotMinute, loc)
}
