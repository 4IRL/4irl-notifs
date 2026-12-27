package engine

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
)

// newGroupKindsFixture is a group fixture over the ping + lookahead catalog
// (p_once, p_daily, p_n3, p_weekly, p_off, p_bad, p_multi and la).
func newGroupKindsFixture(t *testing.T, byID map[int64]registry.AppDestination) *fixture {
	t.Helper()
	fix, _ := newGroupFixture(t, byID)
	fix.putCatalog(testApp, longPingLookaheadCatalog)
	return fix
}

func zonedGroup(zone string, dests ...reminders.GroupDestination) reminders.Group {
	base := group(testGroup)
	base.TimeZone = zone
	return withDests(base, dests...)
}

func groupDest(id int64, slotMinute int, types ...string) reminders.GroupDestination {
	return reminders.GroupDestination{DestinationID: id, SlotMinute: slotMinute, EnabledTypes: types}
}

func groupLookaheadTuple(id int64, week string) string {
	return LookaheadTuple(testApp, groupTarget(id), testGroup, "la", week)
}

// groupPingTuple is the p_once ping tuple of one item for a group destination.
func groupPingTuple(id int64, itemKey string) string {
	return PingTuple(testApp, groupTarget(id), testGroup, "p_once", itemKey, "overdue", 0, onceCadence, "")
}

func TestGroupLookaheadFiresOnceOnMondayInTheGroupZone(t *testing.T) {
	week := ISOWeek("2026-03-09")
	fix := newGroupKindsFixture(t, map[int64]registry.AppDestination{1: activeDest("hh_chan")})
	// Monday 09:00 NZDT is Sunday 20:00 UTC: the local weekday differs from UTC's.
	fix.setNow(utc(time.March, 8, 20, 0))
	fix.batch(testApp, []reminders.Group{zonedGroup("Pacific/Auckland", gdest(1, "la"))},
		[]itemSpec{{key: "i1", typeID: "la", at: utc(time.March, 9, 12, 0)}}, nil)

	counts := fix.tick()

	sent := fix.envelopesTo("hh_chan")
	if len(sent) != 1 || counts.Sent != 1 {
		t.Fatalf("envelopes = %d counts = %+v", len(sent), counts)
	}
	envelope := sent[0]
	if envelope.ToRecipient != "" || envelope.ToRecipientVia != "" || envelope.Display.URL != "" ||
		envelope.Display.Title != "1 coming up in Home" || envelope.Display.Body != "- i1" {
		t.Fatalf("envelope = %+v display = %+v", envelope, envelope.Display)
	}
	var payload digestPayload
	if err := json.Unmarshal(envelope.Payload, &payload); err != nil || payload.Reminder.Kind != "lookahead" {
		t.Fatalf("payload = %s err = %v", envelope.Payload, err)
	}
	row := fix.wantFireTuple(groupLookaheadTuple(1, week), reminders.StatusSent, "")
	if !row.SlotAt.Equal(utc(time.March, 8, 19, 0)) || row.Zone != "Pacific/Auckland" ||
		row.Key.Target.Kind != reminders.TargetGroupDestination || row.Key.ItemKey != "" || envelope.IdempotencyKey != row.PeriodKey {
		t.Fatalf("row = %+v", row)
	}
	// Once per ISO week: later ticks, a day on included, send nothing more.
	fix.setNow(utc(time.March, 8, 21, 0))
	fix.tick()
	fix.setNow(utc(time.March, 9, 20, 0))
	fix.tick()
	if fix.messages.calls() != 1 || fix.countFires(testApp) != 1 {
		t.Fatalf("calls = %d fires = %d, want 1 and 1", fix.messages.calls(), fix.countFires(testApp))
	}
}

func TestGroupLookaheadSkipsOtherWeekdays(t *testing.T) {
	fix := newGroupKindsFixture(t, map[int64]registry.AppDestination{1: activeDest("hh_chan")})
	fix.batch(testApp, []reminders.Group{zonedGroup("UTC", gdest(1, "la"))},
		[]itemSpec{{key: "i1", typeID: "la", at: utc(time.March, 12, 12, 0)}}, nil)
	fix.setNow(utc(time.March, 10, 10, 0)) // Tuesday
	fix.tick()
	// Only Monday's slot (a day old, past the catch-up window) has a key: it is
	// closed stale; Tuesday itself writes nothing.
	fix.wantFireTuple(groupLookaheadTuple(1, ISOWeek("2026-03-09")), reminders.StatusSkipped, reminders.ReasonStale)
	if fix.messages.calls() != 0 || fix.countFires(testApp) != 1 {
		t.Fatalf("calls = %d fires = %d on a Tuesday", fix.messages.calls(), fix.countFires(testApp))
	}
}

// pushWithFineSlots stores the catalog with 5-minute slots, so a destination
// slot minute that is no multiple of 15 passes validation, then restores the
// 15-minute catalog the engine rounds with (the slot size can change after a
// destination was stored).
func (fix *fixture) pushWithFineSlots(groups []reminders.Group, items []itemSpec) {
	fix.t.Helper()
	fix.putCatalog(testApp, strings.Replace(longPingLookaheadCatalog, `"slot_minutes":15`, `"slot_minutes":5`, 1))
	fix.batch(testApp, groups, items, nil)
	fix.putCatalog(testApp, longPingLookaheadCatalog)
}

func TestGroupLookaheadUsesTheDestinationSlotMinuteForTheWindow(t *testing.T) {
	fix := newGroupKindsFixture(t, map[int64]registry.AppDestination{1: activeDest("hh_chan")})
	fix.setNow(mondayNow())
	// SlotMinute 545 (09:05, valid under 5-minute slots) rounds down to 09:00 at the 15-minute slot size; the
	// window is (Mon 09:00, next Mon 09:00]. A nil-pref 08:00 default would end the
	// window at 08:00 and drop the inside item.
	fix.pushWithFineSlots([]reminders.Group{zonedGroup("UTC", groupDest(1, 545, "la"))},
		[]itemSpec{
			{key: "inside", typeID: "la", at: utc(time.March, 16, 8, 50)},
			{key: "outside", typeID: "la", at: utc(time.March, 16, 9, 10)},
		})

	fix.tick()

	sent := fix.envelopesTo("hh_chan")
	if len(sent) != 1 || sent[0].Display.Body != "- inside" || sent[0].Display.Title != "1 coming up in Home" {
		t.Fatalf("envelopes = %+v", sent)
	}
	row := fix.wantFireTuple(groupLookaheadTuple(1, ISOWeek("2026-03-09")), reminders.StatusSent, "")
	if !row.SlotAt.Equal(utc(time.March, 9, 9, 0)) {
		t.Fatalf("slot = %v, want 09:00", row.SlotAt)
	}
}

func TestGroupLookaheadAndPingPendingDestinationIsUnavailable(t *testing.T) {
	fix := newGroupKindsFixture(t, map[int64]registry.AppDestination{
		1: destOf("pend_chan", registry.TypeWebhook, registry.StatePending),
		2: destOf("dis_chan", registry.TypeWebhook, registry.StateDisabled),
	})
	fix.setNow(mondayNow())
	fix.batch(testApp, []reminders.Group{zonedGroup("UTC", gdest(1, "la", "p_once"), gdest(2, "la", "p_once"))},
		[]itemSpec{
			{key: "l1", typeID: "la", at: utc(time.March, 12, 9, 0)},
			{key: "p1", typeID: "p_once", at: utc(time.March, 9, 7, 0)},
		}, nil)

	counts := fix.tick()

	for _, id := range []int64{1, 2} {
		for _, tuple := range []string{
			groupLookaheadTuple(id, ISOWeek("2026-03-09")),
			groupPingTuple(id, "p1"),
		} {
			row := fix.wantFireTuple(tuple, reminders.StatusFailed, reminders.ReasonDestinationUnavailable)
			if row.Attempts != 0 {
				t.Fatalf("row %s attempts = %d", tuple, row.Attempts)
			}
		}
	}
	if fix.messages.calls() != 0 || counts.Failed != 4 {
		t.Fatalf("calls = %d counts = %+v", fix.messages.calls(), counts)
	}
	fix.wantLogFields("step=destination_unavailable", "cause=pending", "cause=disabled", "target_kind=group_destination")
}

func TestGroupPingFiresOnceAtTheGroupSlotWithItemURL(t *testing.T) {
	fix := newGroupKindsFixture(t, map[int64]registry.AppDestination{1: activeDest("hh_chan")})
	fix.batch(testApp, []reminders.Group{zonedGroup("UTC", gdest(1, "p_once"))},
		[]itemSpec{{key: "i1", typeID: "p_once", label: "Rent", url: "https://example.test/i1", at: todayStage()}}, nil)

	counts := fix.tick()
	fix.clock.Advance(time.Minute)
	fix.tick()

	sent := fix.envelopesTo("hh_chan")
	if len(sent) != 1 || counts.Sent != 1 || fix.messages.calls() != 1 {
		t.Fatalf("envelopes = %d counts = %+v calls = %d", len(sent), counts, fix.messages.calls())
	}
	envelope := sent[0]
	row := fix.wantFireTuple(groupPingTuple(1, "i1"), reminders.StatusSent, "")
	if envelope.ToRecipient != "" || envelope.ToRecipientVia != "" || envelope.Display.URL != "https://example.test/i1" ||
		envelope.Display.Title != "Rent overdue" || envelope.IdempotencyKey != row.PeriodKey {
		t.Fatalf("envelope = %+v display = %+v", envelope, envelope.Display)
	}
	var payload pingPayload
	if err := json.Unmarshal(envelope.Payload, &payload); err != nil ||
		payload.Reminder != (pingPayloadBody{Kind: "ping", Type: "p_once", Group: testGroup, Item: "i1", Stage: "overdue"}) {
		t.Fatalf("payload = %s err = %v", envelope.Payload, err)
	}
	if row.Key.ItemKey != "i1" || row.Key.Target.Ref != "1" || row.Key.Target.Kind != reminders.TargetGroupDestination ||
		!row.SlotAt.Equal(utc(time.March, 10, 8, 0)) || row.Zone != "UTC" {
		t.Fatalf("row = %+v", row)
	}
}

func TestGroupPingCadenceFiresOnFireDatesOnlyAndLogsPerDestination(t *testing.T) {
	cases := []struct {
		typeID  string
		cadence reminders.Cadence
		fires   []int
		waits   int
	}{
		{"p_once", onceCadence, []int{7}, 0},
		{"p_daily", dailyCadence, []int{7, 8, 9, 10, 11, 12, 13, 14, 15, 16}, 0},
		{"p_n3", reminders.Cadence{Every: reminders.CatalogEveryNDays, Days: 3}, []int{7, 10, 13, 16}, 6},
	}
	for _, testCase := range cases {
		t.Run(testCase.typeID, func(t *testing.T) {
			// Two destinations on one group: each fires and each logs its own waits.
			fix := newGroupKindsFixture(t, map[int64]registry.AppDestination{1: activeDest("hh_chan"), 2: activeDest("kids_chan")})
			fix.batch(testApp, []reminders.Group{zonedGroup("UTC", gdest(1, testCase.typeID), gdest(2, testCase.typeID))},
				[]itemSpec{{key: "i1", typeID: testCase.typeID, at: utc(time.March, 7, 6, 0)}}, nil)
			sendsSoFar := 0
			for day := 7; day <= 16; day++ {
				if slices.Contains(testCase.fires, day) {
					sendsSoFar += 2
				}
				fix.setNow(utc(time.March, day, 10, 0))
				fix.tick()
				fix.setNow(utc(time.March, day, 10, 30))
				fix.tick()
				// Neighbour days change nothing: every row here is a sent one.
				if fix.messages.calls() != sendsSoFar || fix.countFires(testApp) != sendsSoFar {
					t.Fatalf("day %d: calls = %d fires = %d, want %d", day, fix.messages.calls(), fix.countFires(testApp), sendsSoFar)
				}
			}
			if len(fix.envelopesTo("hh_chan")) != len(testCase.fires) || len(fix.envelopesTo("kids_chan")) != len(testCase.fires) {
				t.Fatalf("hh = %d kids = %d, want %d each", len(fix.envelopesTo("hh_chan")), len(fix.envelopesTo("kids_chan")), len(testCase.fires))
			}
			if waits := fix.countLogs("step=cadence_wait"); waits != 2*testCase.waits {
				t.Fatalf("cadence waits = %d, want %d (%d per destination)", waits, 2*testCase.waits, testCase.waits)
			}
			if testCase.waits > 0 {
				fix.wantLogFields("target_kind=group_destination", "target=1", "target=2")
			}
		})
	}
}

func TestGroupPingSlotMinuteMovesTheAnchor(t *testing.T) {
	fix := newGroupKindsFixture(t, map[int64]registry.AppDestination{1: activeDest("hh_chan")})
	// The stage is 08:50; the group slot is 09:00 (545 rounds down), so the anchor
	// is today. A nil-pref 08:00 default would put the anchor tomorrow and send nothing.
	fix.pushWithFineSlots([]reminders.Group{zonedGroup("UTC", groupDest(1, 545, "p_once"))},
		[]itemSpec{{key: "i1", typeID: "p_once", at: utc(time.March, 10, 8, 50)}})

	fix.tick()

	if len(fix.envelopesTo("hh_chan")) != 1 {
		t.Fatalf("envelopes = %d, want 1", len(fix.envelopesTo("hh_chan")))
	}
	row := fix.wantFireTuple(groupPingTuple(1, "i1"), reminders.StatusSent, "")
	if !row.SlotAt.Equal(utc(time.March, 10, 9, 0)) {
		t.Fatalf("slot = %v, want 09:00", row.SlotAt)
	}
}

func TestGroupPingNeverPostsAnAudienceRestrictedItem(t *testing.T) {
	fix := newGroupKindsFixture(t, map[int64]registry.AppDestination{1: activeDest("hh_chan")})
	fix.batch(testApp, []reminders.Group{zonedGroup("UTC", gdest(1, "p_once"))},
		[]itemSpec{
			{key: "private", typeID: "p_once", at: todayStage(), audience: []string{hashAlice}},
			{key: "shared", typeID: "p_once", at: todayStage()},
		}, nil)

	fix.tick()

	sent := fix.envelopesTo("hh_chan")
	if len(sent) != 1 || sent[0].Display.Title != "shared overdue" {
		t.Fatalf("envelopes = %+v", sent)
	}
	if _, found := fix.fireByTuple(groupPingTuple(1, "private")); found {
		t.Fatal("an audience-restricted item wrote a group ping row")
	}
}

func TestGroupPingStaleAtFirstSightSendsNothing(t *testing.T) {
	fix := newGroupKindsFixture(t, map[int64]registry.AppDestination{1: activeDest("hh_chan")})
	fix.batch(testApp, []reminders.Group{zonedGroup("UTC", gdest(1, "p_once"))},
		[]itemSpec{{key: "i1", typeID: "p_once", at: utc(time.March, 8, 6, 0)}}, nil)

	fix.tick()
	fix.clock.Advance(time.Minute)
	fix.tick()

	fix.wantFireTuple(groupPingTuple(1, "i1"), reminders.StatusSkipped, reminders.ReasonStale)
	if fix.messages.calls() != 0 || fix.countFires(testApp) != 1 {
		t.Fatalf("calls = %d fires = %d", fix.messages.calls(), fix.countFires(testApp))
	}
}

func TestGroupPingAndLookaheadReclaimAfterDestinationActivates(t *testing.T) {
	fix, fake := newGroupFixture(t, map[int64]registry.AppDestination{1: destOf("hh_chan", registry.TypeWebhook, registry.StatePending)})
	fix.putCatalog(testApp, longPingLookaheadCatalog)
	fix.setNow(mondayNow())
	fix.batch(testApp, []reminders.Group{zonedGroup("UTC", gdest(1, "la", "p_once"))},
		[]itemSpec{
			{key: "l1", typeID: "la", at: utc(time.March, 12, 9, 0)},
			{key: "p1", typeID: "p_once", at: utc(time.March, 9, 7, 0)},
		}, nil)
	fix.tick()
	pendingRow := fix.wantFireTuple(groupPingTuple(1, "p1"), reminders.StatusFailed, reminders.ReasonDestinationUnavailable)

	fake.set(1, activeDest("hh_chan"))
	fix.clock.Advance(time.Minute)
	fix.tick()

	again := fix.wantFireTuple(groupPingTuple(1, "p1"), reminders.StatusSent, "")
	fix.wantFireTuple(groupLookaheadTuple(1, ISOWeek("2026-03-09")), reminders.StatusSent, "")
	if again.ID != pendingRow.ID || len(fix.envelopesTo("hh_chan")) != 2 {
		t.Fatalf("row %d -> %d, envelopes = %d", pendingRow.ID, again.ID, len(fix.envelopesTo("hh_chan")))
	}
	if fake.lookups() != 2 {
		t.Fatalf("lookups = %d, want one per tick", fake.lookups())
	}
}

func TestGroupLookaheadAndPingIgnoreUnknownTypesAndZonelessGroups(t *testing.T) {
	fix := newGroupKindsFixture(t, map[int64]registry.AppDestination{1: activeDest("hh_chan")})
	fix.setNow(mondayNow())
	zoneless := withDests(group(testGroup), gdest(1, "la", "p_once"))
	zoneless.TimeZone = ""
	fix.batch(testApp, []reminders.Group{zoneless},
		[]itemSpec{
			{key: "l1", typeID: "la", at: utc(time.March, 12, 9, 0)},
			{key: "p1", typeID: "p_once", at: utc(time.March, 9, 7, 0)},
		}, nil)
	for range 3 {
		fix.tick()
		fix.clock.Advance(time.Minute)
	}
	if fix.messages.calls() != 0 || fix.countFires(testApp) != 0 {
		t.Fatalf("calls = %d fires = %d", fix.messages.calls(), fix.countFires(testApp))
	}
	// group_no_zone logs once per (group, destination) however many kinds and ticks.
	if got := fix.countLogs("step=group_no_zone"); got != 1 {
		t.Fatalf("group_no_zone logs = %d, want 1", got)
	}
}

func TestGroupPingIgnoresTheTypeDefaultEnabledSwitch(t *testing.T) {
	// p_off is disabled by default for people; a group's enabled_types is its switch (F1).
	fix := newGroupKindsFixture(t, map[int64]registry.AppDestination{1: activeDest("hh_chan")})
	fix.batch(testApp, []reminders.Group{zonedGroup("UTC", gdest(1, "p_off"))},
		[]itemSpec{{key: "i1", typeID: "p_off", at: todayStage()}}, nil)

	fix.tick()

	if len(fix.envelopesTo("hh_chan")) != 1 {
		t.Fatalf("envelopes = %d, want 1", len(fix.envelopesTo("hh_chan")))
	}
}

func TestGroupLookaheadWithNoItemsInTheWindowWritesAnEmptySkip(t *testing.T) {
	fix := newGroupKindsFixture(t, map[int64]registry.AppDestination{1: activeDest("hh_chan")})
	fix.setNow(mondayNow())
	fix.batch(testApp, []reminders.Group{zonedGroup("UTC", gdest(1, "la"))},
		[]itemSpec{{key: "far", typeID: "la", at: utc(time.April, 20, 9, 0)}}, nil)

	fix.tick()

	fix.wantFireTuple(groupLookaheadTuple(1, ISOWeek("2026-03-09")), reminders.StatusSkipped, reminders.ReasonEmpty)
	if fix.messages.calls() != 0 {
		t.Fatalf("calls = %d", fix.messages.calls())
	}
}
