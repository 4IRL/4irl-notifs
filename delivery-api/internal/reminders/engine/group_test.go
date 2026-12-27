package engine

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/message"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
)

// fakeDestinations is the engine's Destinations: a by-id map, an optional error
// and a record of every lookup (one entry per call, holding the app id).
type fakeDestinations struct {
	mutex sync.Mutex
	byID  map[int64]registry.AppDestination
	err   error
	calls []string
}

func (fake *fakeDestinations) AppDestinationsByID(_ context.Context, appID string, ids []int64) (map[int64]registry.AppDestination, error) {
	fake.mutex.Lock()
	defer fake.mutex.Unlock()
	fake.calls = append(fake.calls, appID)
	if fake.err != nil {
		return nil, fake.err
	}
	found := map[int64]registry.AppDestination{}
	for _, id := range ids {
		if destination, ok := fake.byID[id]; ok {
			found[id] = destination
		}
	}
	return found, nil
}

func (fake *fakeDestinations) set(id int64, destination registry.AppDestination) {
	fake.mutex.Lock()
	defer fake.mutex.Unlock()
	fake.byID[id] = destination
}

func (fake *fakeDestinations) lookups() int {
	fake.mutex.Lock()
	defer fake.mutex.Unlock()
	return len(fake.calls)
}

func destOf(name, destinationType, state string) registry.AppDestination {
	return registry.AppDestination{Name: name, Type: destinationType, State: state}
}

func activeDest(name string) registry.AppDestination {
	return destOf(name, registry.TypeWebhook, registry.StateActive)
}

// gdest is a group destination at the default 08:00 slot with the enabled types.
func gdest(id int64, types ...string) reminders.GroupDestination {
	return reminders.GroupDestination{DestinationID: id, SlotMinute: 480, EnabledTypes: types}
}

func withDests(base reminders.Group, dests ...reminders.GroupDestination) reminders.Group {
	base.Destinations = dests
	return base
}

// newGroupFixture is a fixture whose engine reads group destinations from the returned fake.
func newGroupFixture(t *testing.T, byID map[int64]registry.AppDestination) (*fixture, *fakeDestinations) {
	t.Helper()
	// The store only accepts destinations the app owns: register ids 1-20 for the test app.
	mem := reminders.NewMemStore()
	for id := int64(1); id <= 20; id++ {
		mem.AddAppDestination(testApp, id)
	}
	fix := newFixtureOn(t, mem)
	fake := &fakeDestinations{byID: byID}
	fix.engine.config.Destinations = fake
	return fix, fake
}

// envelopesTo returns the envelopes sent to the named destination.
func (fix *fixture) envelopesTo(name string) []message.Envelope {
	fix.messages.mutex.Lock()
	defer fix.messages.mutex.Unlock()
	var found []message.Envelope
	for _, envelope := range fix.messages.envelopes {
		if envelope.ToDestination == name {
			found = append(found, envelope)
		}
	}
	return found
}

func (fix *fixture) groupFire(id int64, groupKey, typeID string) (reminders.Fire, bool) {
	fix.t.Helper()
	key := PeriodKey(DigestTuple(testApp, groupTarget(id), groupKey, typeID, testNow.Format(localDateLayout)))
	rows, err := fix.store.FiresByPeriodKeys(context.Background(), testApp, []string{key})
	if err != nil {
		fix.t.Fatalf("fires: %v", err)
	}
	row, ok := rows[key]
	return row, ok
}

func (fix *fixture) wantGroupFire(id int64, groupKey, typeID string, status reminders.Status, reason reminders.Reason) reminders.Fire {
	fix.t.Helper()
	row, ok := fix.groupFire(id, groupKey, typeID)
	if !ok {
		fix.t.Fatalf("no group row for destination %d %s/%s", id, groupKey, typeID)
	}
	if row.Status != status || row.Reason != reason {
		fix.t.Fatalf("group row %d %s/%s = %s/%s, want %s/%s", id, groupKey, typeID, row.Status, row.Reason, status, reason)
	}
	return row
}

func (fix *fixture) groupCursor(id int64, groupKey, typeID string) (time.Time, bool) {
	fix.t.Helper()
	cursor, err := fix.store.GetDigestCursor(context.Background(), reminders.CursorKey{
		AppID: testApp, Target: groupTarget(id), GroupKey: groupKey, TypeID: typeID,
	})
	if err != nil {
		return time.Time{}, false
	}
	return cursor.LastDigestAt, true
}

func oneItem() []itemSpec {
	return []itemSpec{{key: "i1", typeID: "st", at: hourAgo()}}
}

func TestGroupDigestHealthySendsOnceAtGroupSlot(t *testing.T) {
	fix, _ := newGroupFixture(t, map[int64]registry.AppDestination{1: activeDest("hh_chan"), 2: activeDest("control_chan")})
	fix.batch(testApp, []reminders.Group{withDests(group(testGroup), gdest(1, "st"), gdest(2))}, oneItem(), nil)

	counts := fix.tick()
	fix.clock.Advance(time.Minute)
	fix.tick()

	sent := fix.envelopesTo("hh_chan")
	if len(sent) != 1 || counts.Sent != 1 || fix.messages.calls() != 1 {
		t.Fatalf("envelopes = %+v counts = %+v calls = %d", sent, counts, fix.messages.calls())
	}
	envelope := sent[0]
	if envelope.ToRecipient != "" || envelope.ToRecipientVia != "" || envelope.ToPersonalDestinationIDs != nil ||
		envelope.AllowPendingDestination || envelope.Hold || envelope.DeliverAt != nil || envelope.Channel != Channel {
		t.Fatalf("group envelope = %+v", envelope)
	}
	if envelope.Display == nil || envelope.Display.Title != "1 in Home" || envelope.Display.Body != "- i1" || envelope.Display.Priority != "default" {
		t.Fatalf("display = %+v", envelope.Display)
	}
	row := fix.wantGroupFire(1, testGroup, "st", reminders.StatusSent, "")
	wantSlot := time.Date(2026, 3, 10, 8, 0, 0, 0, time.UTC)
	if row.Key.Target.Kind != reminders.TargetGroupDestination || row.Key.Target.Ref != "1" || row.Key.GroupKey != testGroup ||
		!row.SlotAt.Equal(wantSlot) || row.Zone != "UTC" || envelope.IdempotencyKey != row.PeriodKey {
		t.Fatalf("row = %+v", row)
	}
	// The paired control (no enabled types) sent nothing and wrote nothing: the only rows
	// are destination 1's today row and yesterday's stale close.
	if fix.countFires(testApp) != 2 {
		t.Fatalf("rows = %d, want only the healthy group's two", fix.countFires(testApp))
	}
	for _, typeID := range []string{"st", "sl", "off", "bad"} {
		if _, ok := fix.groupFire(2, testGroup, typeID); ok {
			t.Fatalf("control destination wrote a %s row", typeID)
		}
	}
}

func TestGroupPostIgnoresMemberFiltersAndKeepsAudienceClosed(t *testing.T) {
	fix, _ := newGroupFixture(t, map[int64]registry.AppDestination{1: activeDest("hh_chan")})
	muted := withItemOverride(optedIn(hashAlice), reminders.PreferenceItem{ItemKey: "i1", Muted: true})
	fix.batch(testApp, []reminders.Group{withDests(group(testGroup, hashAlice, hashBob), gdest(1, "st"))},
		[]itemSpec{
			{key: "i1", typeID: "st", at: hourAgo(), actor: hashAlice},
			{key: "i2", typeID: "st", at: hourAgo(), audience: []string{hashAlice}},
		}, []reminders.Preference{muted})

	fix.tick()

	sent := fix.envelopesTo("hh_chan")
	if len(sent) != 1 {
		t.Fatalf("group envelopes = %d, want 1", len(sent))
	}
	if sent[0].Display.Body != "- i1" || sent[0].Display.Title != "1 in Home" {
		t.Fatalf("group body = %q title = %q, want only the empty-audience item", sent[0].Display.Body, sent[0].Display.Title)
	}
}

func TestGroupPostWithOnlyAudienceItemsIsEmpty(t *testing.T) {
	fix, _ := newGroupFixture(t, map[int64]registry.AppDestination{1: activeDest("hh_chan")})
	fix.batch(testApp, []reminders.Group{withDests(group(testGroup, hashAlice), gdest(1, "st"))},
		[]itemSpec{{key: "i2", typeID: "st", at: hourAgo(), audience: []string{hashAlice}}}, nil)
	fix.tick()
	fix.wantGroupFire(1, testGroup, "st", reminders.StatusSkipped, reminders.ReasonEmpty)
	if len(fix.envelopesTo("hh_chan")) != 0 {
		t.Fatal("an audience-only item reached the group channel")
	}
}

func TestGroupDestinationPrecheckRefusals(t *testing.T) {
	cases := []struct {
		name  string
		dest  *registry.AppDestination
		cause string
	}{
		{"missing", nil, "missing"},
		{"webpush is personal only", ptrDest(destOf("refused", registry.TypeWebpush, registry.StateActive)), "personal_only"},
		{"disabled", ptrDest(destOf("refused", registry.TypeWebhook, registry.StateDisabled)), "disabled"},
		{"pending", ptrDest(destOf("refused", registry.TypeWebhook, registry.StatePending)), "pending"},
		{"personal_only beats disabled", ptrDest(destOf("refused", registry.TypeWebpush, registry.StateDisabled)), "personal_only"},
		{"personal_only beats pending", ptrDest(destOf("refused", registry.TypeWebpush, registry.StatePending)), "personal_only"},
		{"unknown state fails closed", ptrDest(destOf("refused", registry.TypeWebhook, "frozen")), "unknown_state"},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			byID := map[int64]registry.AppDestination{9: activeDest("healthy_chan")}
			if testCase.dest != nil {
				byID[1] = *testCase.dest
			}
			fix, _ := newGroupFixture(t, byID)
			fix.batch(testApp, []reminders.Group{
				withDests(group(testGroup), gdest(1, "st")),
				withDests(group("g2"), gdest(9, "st")),
			}, []itemSpec{
				{key: "i1", typeID: "st", at: hourAgo()},
				{key: "i2", typeID: "st", group: "g2", at: hourAgo()},
			}, nil)

			fix.tick()

			row := fix.wantGroupFire(1, testGroup, "st", reminders.StatusFailed, reminders.ReasonDestinationUnavailable)
			if row.Attempts != 0 {
				t.Fatalf("attempts = %d, want 0", row.Attempts)
			}
			if len(fix.envelopesTo("refused")) != 0 || fix.messages.calls() != 1 {
				t.Fatalf("refused destination got submits: total calls = %d", fix.messages.calls())
			}
			fix.wantGroupFire(9, "g2", "st", reminders.StatusSent, "")
			fix.wantLogFields("step=destination_unavailable", "cause="+testCase.cause, "target_kind=group_destination", "target=1")
		})
	}
}

func ptrDest(destination registry.AppDestination) *registry.AppDestination { return &destination }

func TestGroupSubmitRaceSentinels(t *testing.T) {
	sentinels := []error{
		registry.ErrDestinationPending, registry.ErrDestinationDisabled,
		registry.ErrUnknownDestination, registry.ErrDestinationNotFound,
	}
	for _, sentinel := range sentinels {
		for _, wrapped := range []bool{false, true} {
			t.Run(fmt.Sprintf("%v/wrapped=%v", sentinel, wrapped), func(t *testing.T) {
				fix, _ := newGroupFixture(t, map[int64]registry.AppDestination{1: activeDest("flaky")})
				fix.batch(testApp, []reminders.Group{withDests(group(testGroup), gdest(1, "st"))}, oneItem(), nil)
				refusal := sentinel
				if wrapped {
					refusal = fmt.Errorf("submit: %w", sentinel)
				}
				fix.messages.script = func(int, message.Envelope) (message.SubmitOutcome, error) {
					return message.SubmitOutcome{}, refusal
				}
				counts := fix.tick()
				row := fix.wantGroupFire(1, testGroup, "st", reminders.StatusFailed, reminders.ReasonDestinationUnavailable)
				if row.Attempts != 0 || counts.Failed != 1 {
					t.Fatalf("attempts = %d counts = %+v", row.Attempts, counts)
				}
				// The destination recovers: the same row is re-claimed and sends once.
				fix.messages.script = nil
				fix.clock.Advance(time.Minute)
				fix.tick()
				again := fix.wantGroupFire(1, testGroup, "st", reminders.StatusSent, "")
				if again.ID != row.ID || len(fix.envelopesTo("flaky")) != 2 {
					t.Fatalf("re-claim row %d -> %d, envelopes = %d", row.ID, again.ID, len(fix.envelopesTo("flaky")))
				}
			})
		}
	}
}

// A plain Submit error on a group ping or lookahead is an ordinary send failure
// (one attempt), not a destination_unavailable row.
func TestGroupPingAndLookaheadPlainSubmitErrorIsSendFailed(t *testing.T) {
	cases := []struct {
		name  string
		now   time.Time
		item  itemSpec
		tuple string
	}{
		{"ping", utc(time.March, 10, 8, 0), itemSpec{key: "p1", typeID: "p_once", at: todayStage()}, groupPingTuple(1, "p1")},
		{"lookahead", mondayNow(), itemSpec{key: "l1", typeID: "la", at: utc(time.March, 12, 9, 0)}, groupLookaheadTuple(1, ISOWeek("2026-03-09"))},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			fix := newGroupKindsFixture(t, map[int64]registry.AppDestination{1: activeDest("hh_chan")})
			fix.setNow(testCase.now)
			fix.batch(testApp, []reminders.Group{zonedGroup("UTC", gdest(1, testCase.item.typeID))}, []itemSpec{testCase.item}, nil)
			fix.messages.script = func(int, message.Envelope) (message.SubmitOutcome, error) {
				return message.SubmitOutcome{}, errors.New("boom")
			}

			fix.tick()

			row := fix.wantFireTuple(testCase.tuple, reminders.StatusFailed, reminders.ReasonSendFailed)
			if row.Attempts != 1 {
				t.Fatalf("attempts = %d, want 1", row.Attempts)
			}
		})
	}
}

func TestGroupRaceAndUnavailableRowsDoNotTripBreaker(t *testing.T) {
	// Ids 1..raceGroups are active and refused by Submit (race rows); ids from
	// 11 are pending and refused by the pre-check. Each set alone exceeds the breaker threshold.
	const raceGroups = MaxConsecutiveSubmitFailures + 2
	const precheckFirstID = 11
	byID := map[int64]registry.AppDestination{9: activeDest("healthy_chan")}
	var groups []reminders.Group
	var items []itemSpec
	addGroup := func(id int64, state string) {
		groupKey := fmt.Sprintf("r%d", id)
		byID[id] = destOf(fmt.Sprintf("flaky%d", id), registry.TypeWebhook, state)
		groups = append(groups, withDests(group(groupKey), gdest(id, "st")))
		items = append(items, itemSpec{key: "i" + groupKey, typeID: "st", group: groupKey, at: hourAgo()})
	}
	for index := 1; index <= raceGroups; index++ {
		addGroup(int64(index), registry.StateActive)
	}
	for index := 0; index < MaxConsecutiveSubmitFailures+1; index++ {
		addGroup(int64(precheckFirstID+index), registry.StatePending)
	}
	groups = append(groups, withDests(group("zz"), gdest(9, "st")))
	items = append(items, itemSpec{key: "izz", typeID: "st", group: "zz", at: hourAgo()})
	fix, _ := newGroupFixture(t, byID)
	fix.batch(testApp, groups, items, nil)
	fix.messages.script = func(_ int, envelope message.Envelope) (message.SubmitOutcome, error) {
		if strings.HasPrefix(envelope.ToDestination, "flaky") {
			return message.SubmitOutcome{}, registry.ErrDestinationDisabled
		}
		return message.SubmitOutcome{}, nil
	}

	counts := fix.tick()

	fix.wantGroupFire(9, "zz", "st", reminders.StatusSent, "")
	if counts.BoundedApps != 0 {
		t.Fatalf("breaker tripped: %+v", counts)
	}
	for index := 1; index <= precheckFirstID+MaxConsecutiveSubmitFailures; index++ {
		if index > raceGroups && index < precheckFirstID {
			continue
		}
		row := fix.wantGroupFire(int64(index), fmt.Sprintf("r%d", index), "st", reminders.StatusFailed, reminders.ReasonDestinationUnavailable)
		if row.Attempts != 0 {
			t.Fatalf("destination %d attempts = %d", index, row.Attempts)
		}
	}
	// Submit-race rows made a Submit (and count in run.attempts); pre-check rows made none.
	wantSubmits := 1 + raceGroups
	if fix.messages.calls() != wantSubmits {
		t.Fatalf("submits = %d, want %d", fix.messages.calls(), wantSubmits)
	}
}

func TestGroupNilDestinationsFailsClosedAndLogsOnce(t *testing.T) {
	fix, _ := newGroupFixture(t, nil)
	fix.engine.config.Destinations = nil
	fix.batch(testApp, []reminders.Group{
		withDests(group(testGroup, hashAlice), gdest(1, "st"), gdest(2, "sl")),
	}, oneItem(), []reminders.Preference{optedIn(hashAlice)})

	for tick := 0; tick < 3; tick++ {
		counts := fix.tick()
		if counts.Failed != 2 {
			t.Fatalf("tick %d failed = %d, want one destination_unavailable per group candidate", tick, counts.Failed)
		}
		fix.clock.Advance(time.Minute)
	}
	fix.wantGroupFire(1, testGroup, "st", reminders.StatusFailed, reminders.ReasonDestinationUnavailable)
	fix.wantFire(hashAlice, "st", reminders.StatusSent, "")
	if got := fix.countLogs("step=destination_lookup"); got != 1 {
		t.Fatalf("nil lookup logged %d times, want 1\n%s", got, fix.logs.String())
	}
	if fix.messages.calls() != 1 {
		t.Fatalf("submits = %d, want only the person's", fix.messages.calls())
	}
}

func TestGroupLookupErrorWritesNoGroupRows(t *testing.T) {
	fix, fake := newGroupFixture(t, map[int64]registry.AppDestination{})
	fake.err = errors.New("registry down")
	fix.batch(testApp, []reminders.Group{withDests(group(testGroup, hashAlice), gdest(1, "st"))},
		oneItem(), []reminders.Preference{optedIn(hashAlice)})

	fix.tick()

	if _, ok := fix.groupFire(1, testGroup, "st"); ok {
		t.Fatal("a group row was written despite the lookup error")
	}
	fix.wantFire(hashAlice, "st", reminders.StatusSent, "")
	fix.wantLogFields("step=destination_lookup", "registry down")
	for _, typeID := range []string{"st", "sl", "off", "bad"} {
		if _, ok := fix.groupFire(1, testGroup, typeID); ok {
			t.Fatalf("a %s group row was written despite the lookup error", typeID)
		}
	}
	// The candidate is re-evaluated next tick, once the lookup recovers.
	fake.err = nil
	fake.set(1, activeDest("hh_chan"))
	fix.clock.Advance(time.Minute)
	fix.tick()
	fix.wantGroupFire(1, testGroup, "st", reminders.StatusSent, "")
}

func TestGroupLookupOncePerAppPerTick(t *testing.T) {
	fix, fake := newGroupFixture(t, map[int64]registry.AppDestination{
		1: activeDest("a"), 2: activeDest("b"), 3: activeDest("c"),
	})
	fix.putApp("app2")
	fix.batch(testApp, []reminders.Group{
		withDests(group(testGroup), gdest(1, "st", "sl"), gdest(2, "st")),
		withDests(group("g2"), gdest(3, "st")),
	}, oneItem(), nil)
	fix.batch("app2", []reminders.Group{group(testGroup, hashAlice)}, nil, []reminders.Preference{optedIn(hashAlice)})

	fix.tick()
	if fake.lookups() != 1 || fake.calls[0] != testApp {
		t.Fatalf("lookups = %v, want one for %s only", fake.calls, testApp)
	}
	fix.clock.Advance(time.Minute)
	fix.tick()
	if fake.lookups() != 2 {
		t.Fatalf("lookups after two ticks = %d, want 2", fake.lookups())
	}
}

func TestGroupDistinctPeriodKeysPerDestinationAndGroup(t *testing.T) {
	fix, _ := newGroupFixture(t, map[int64]registry.AppDestination{1: activeDest("one"), 2: activeDest("two")})
	fix.batch(testApp, []reminders.Group{
		withDests(group(testGroup), gdest(1, "st"), gdest(2, "st")),
		withDests(group("g2"), gdest(1, "st")),
	}, []itemSpec{
		{key: "i1", typeID: "st", at: hourAgo()},
		{key: "i2", typeID: "st", group: "g2", at: hourAgo()},
	}, nil)

	fix.tick()

	keys := map[string]bool{}
	for _, name := range []string{"one", "two"} {
		for _, envelope := range fix.envelopesTo(name) {
			keys[envelope.IdempotencyKey] = true
		}
	}
	if len(keys) != 3 || fix.messages.calls() != 3 {
		t.Fatalf("distinct keys = %d calls = %d, want 3 and 3", len(keys), fix.messages.calls())
	}
}

func TestGroupPausedAppWritesSkippedPaused(t *testing.T) {
	fix, _ := newGroupFixture(t, map[int64]registry.AppDestination{1: activeDest("hh_chan")})
	fix.batch(testApp, []reminders.Group{withDests(group(testGroup), gdest(1, "st"))}, oneItem(), nil)
	fix.store.SetAppSettings(testApp, reminders.AppSettings{Paused: true})
	fix.tick()
	fix.wantGroupFire(1, testGroup, "st", reminders.StatusSkipped, reminders.ReasonPaused)
	if fix.messages.calls() != 0 {
		t.Fatalf("paused app submitted %d", fix.messages.calls())
	}
}

func TestGroupSendsShareThePerTickCap(t *testing.T) {
	fix, _ := newGroupFixture(t, map[int64]registry.AppDestination{1: activeDest("hh_chan")})
	fix.batch(testApp, []reminders.Group{withDests(group(testGroup, hashAlice), gdest(1, "st"))},
		oneItem(), []reminders.Preference{optedIn(hashAlice)})
	oneSend := 1
	fix.store.SetAppSettings(testApp, reminders.AppSettings{SendCapOverride: &oneSend})

	fix.tick()

	// The group candidate sorts before the person's at the same slot, so it takes the one send.
	fix.wantGroupFire(1, testGroup, "st", reminders.StatusSent, "")
	fix.wantFire(hashAlice, "st", reminders.StatusFailed, reminders.ReasonOverCap)
}

func TestGroupEmptyAndMissingTemplateUseThePersonPaths(t *testing.T) {
	fix, _ := newGroupFixture(t, map[int64]registry.AppDestination{1: activeDest("hh_chan")})
	fix.batch(testApp, []reminders.Group{
		withDests(group(testGroup), gdest(1, "st", "bad")),
	}, []itemSpec{{key: "ib", typeID: "bad", at: hourAgo()}}, nil)
	fix.tick()
	fix.wantGroupFire(1, testGroup, "st", reminders.StatusSkipped, reminders.ReasonEmpty)
	fix.wantGroupFire(1, testGroup, "bad", reminders.StatusFailed, reminders.ReasonMissingTemplate)
	if fix.messages.calls() != 0 {
		t.Fatalf("submits = %d, want 0", fix.messages.calls())
	}
}

func TestGroupIgnoresPersonGateAndLogsUnknownTypeOnce(t *testing.T) {
	fix, _ := newGroupFixture(t, map[int64]registry.AppDestination{1: activeDest("hh_chan")})
	// The store only takes catalog types, so "nosuch" is ingested under a catalog that
	// has it and then dropped from the catalog (the case the engine must survive).
	wide, err := reminders.ParseCatalog([]byte(catalogDoc))
	if err != nil {
		t.Fatal(err)
	}
	extra := wide.Types[0]
	extra.ID = "nosuch"
	wide.Types = append(wide.Types, extra)
	if _, err := fix.store.PutCatalog(context.Background(), testApp, wide, testNow.Add(-72*time.Hour)); err != nil {
		t.Fatal(err)
	}
	fix.batch(testApp, []reminders.Group{withDests(group(testGroup), gdest(1, "off", "nosuch"))},
		[]itemSpec{{key: "io", typeID: "off", at: hourAgo()}}, nil)
	fix.putApp(testApp)

	fix.tick()
	fix.clock.Advance(time.Minute)
	fix.tick()

	// "off" has Defaults.Enabled false: the group's enabled_types is the switch.
	fix.wantGroupFire(1, testGroup, "off", reminders.StatusSent, "")
	if _, ok := fix.groupFire(1, testGroup, "nosuch"); ok {
		t.Fatal("an unknown type wrote a row")
	}
	if got := fix.countLogs("step=group_unknown_type"); got != 1 {
		t.Fatalf("unknown type logged %d times, want 1", got)
	}
}

func TestGroupWithoutZoneWritesNoRowAndLogsOnce(t *testing.T) {
	fix, _ := newGroupFixture(t, map[int64]registry.AppDestination{1: activeDest("hh_chan")})
	zoneless := withDests(group(testGroup), gdest(1, "st"))
	zoneless.TimeZone = ""
	fix.batch(testApp, []reminders.Group{zoneless}, oneItem(), nil)

	fix.tick()
	fix.clock.Advance(time.Minute)
	fix.tick()

	if _, ok := fix.groupFire(1, testGroup, "st"); ok || fix.countFires(testApp) != 0 {
		// No person members either, so any row at all is a group row.
		t.Fatal("a zoneless group wrote a row")
	}
	if got := fix.countLogs("step=group_no_zone"); got != 1 {
		t.Fatalf("group_no_zone logged %d times, want 1", got)
	}
	fix.wantLogFields("destination_id=1", "group="+testGroup)
}

func TestGroupSlotMinuteRoundsDownInGroupZone(t *testing.T) {
	fix, _ := newGroupFixture(t, map[int64]registry.AppDestination{1: activeDest("hh_chan")})
	// The store only takes a slot that is a multiple of the catalog slot size, so
	// 09:05 (545) is ingested under a 5-minute catalog that is then replaced by the
	// 15-minute one (the case the engine must round).
	fine, err := reminders.ParseCatalog([]byte(catalogDoc))
	if err != nil {
		t.Fatal(err)
	}
	fine.SlotMinutes = 5
	if _, err := fix.store.PutCatalog(context.Background(), testApp, fine, testNow.Add(-72*time.Hour)); err != nil {
		t.Fatal(err)
	}
	berlin := withDests(group(testGroup), reminders.GroupDestination{DestinationID: 1, SlotMinute: 545, EnabledTypes: []string{"st"}})
	berlin.TimeZone = "Europe/Berlin"
	fix.batch(testApp, []reminders.Group{berlin}, oneItem(), nil)
	fix.putApp(testApp)

	fix.tick()

	// 545 = 09:05 rounds to 09:00 Berlin (CET, UTC+1) = 08:00 UTC; not 07:00 and not 08:05 UTC.
	row := fix.wantGroupFire(1, testGroup, "st", reminders.StatusSent, "")
	if want := time.Date(2026, 3, 10, 8, 0, 0, 0, time.UTC); !row.SlotAt.Equal(want) || row.Zone != "Europe/Berlin" {
		t.Fatalf("slot = %v zone = %q, want %v Europe/Berlin", row.SlotAt, row.Zone, want)
	}
}

func TestGroupPendingDestinationWindowReclaimsThenClosesStale(t *testing.T) {
	fix, fake := newGroupFixture(t, map[int64]registry.AppDestination{
		1: destOf("hh_chan", registry.TypeWebhook, registry.StatePending),
	})
	fix.batch(testApp, []reminders.Group{withDests(group(testGroup), gdest(1, "st"))}, oneItem(), nil)

	var first reminders.Fire
	for tick := 0; tick < 4; tick++ {
		counts := fix.tick()
		if counts.Failed != 1 {
			t.Fatalf("tick %d failed = %d, want the row re-claimed and counted", tick, counts.Failed)
		}
		row := fix.wantGroupFire(1, testGroup, "st", reminders.StatusFailed, reminders.ReasonDestinationUnavailable)
		if tick == 0 {
			first = row
		} else if row.ID != first.ID || !row.ClaimedAt.After(first.ClaimedAt) {
			t.Fatalf("tick %d did not re-claim the same row: %+v vs %+v", tick, row, first)
		}
		fix.clock.Advance(time.Minute)
	}
	// F12: logged once per (period key, cause) however many ticks re-claim it.
	if got := fix.countLogs("step=destination_unavailable"); got != 1 {
		t.Fatalf("destination_unavailable logged %d times, want 1", got)
	}
	if fix.messages.calls() != 0 {
		t.Fatalf("submits = %d, want 0", fix.messages.calls())
	}

	// Once the destination is healthy within the window it sends.
	fake.set(1, activeDest("hh_chan"))
	fix.tick()
	fix.wantGroupFire(1, testGroup, "st", reminders.StatusSent, "")
}

func TestGroupPendingRowClosesStaleWhenWindowEnds(t *testing.T) {
	fix, _ := newGroupFixture(t, map[int64]registry.AppDestination{
		1: destOf("hh_chan", registry.TypeWebhook, registry.StatePending),
	})
	fix.batch(testApp, []reminders.Group{withDests(group(testGroup), gdest(1, "st"))}, oneItem(), nil)
	fix.tick()
	fix.wantGroupFire(1, testGroup, "st", reminders.StatusFailed, reminders.ReasonDestinationUnavailable)

	fix.clock.Advance(CatchUpWindow)
	fix.tick()

	fix.wantGroupFire(1, testGroup, "st", reminders.StatusSkipped, reminders.ReasonStale)
	if fix.messages.calls() != 0 {
		t.Fatalf("submits = %d, want 0", fix.messages.calls())
	}
}

func TestGroupSinceLastCursorIsPerGroupTarget(t *testing.T) {
	fix, _ := newGroupFixture(t, map[int64]registry.AppDestination{1: activeDest("hh_chan")})
	fix.batch(testApp, []reminders.Group{withDests(group(testGroup, hashAlice), gdest(1, "sl"))},
		[]itemSpec{{key: "old", typeID: "sl", at: hourAgo()}}, []reminders.Preference{optedIn(hashAlice)})

	// First evaluation creates the group cursor at now; nothing is sent or advanced.
	fix.tick()
	fix.wantGroupFire(1, testGroup, "sl", reminders.StatusSkipped, reminders.ReasonEmpty)
	if at, ok := fix.groupCursor(1, testGroup, "sl"); !ok || !at.Equal(testNow) {
		t.Fatalf("group cursor = %v %v", at, ok)
	}

	// Next local date: only the item after the cursor is listed and the cursor advances on sent.
	fix.clock.Advance(24 * time.Hour)
	fix.batch(testApp, nil, []itemSpec{{key: "new", typeID: "sl", at: testNow.Add(2 * time.Hour)}}, nil)
	fix.tick()
	sent := fix.envelopesTo("hh_chan")
	if len(sent) != 1 || sent[0].Display.Body != "- new" {
		t.Fatalf("group envelopes = %+v", sent)
	}
	dayTwo := fix.clock.Now()
	if at, _ := fix.groupCursor(1, testGroup, "sl"); !at.Equal(dayTwo) {
		t.Fatalf("group cursor after sent = %v, want %v", at, dayTwo)
	}

	// A failed send leaves the group cursor where it was.
	fix.clock.Advance(24 * time.Hour)
	fix.batch(testApp, nil, []itemSpec{{key: "newer", typeID: "sl", at: dayTwo.Add(2 * time.Hour)}}, nil)
	fix.messages.script = func(_ int, envelope message.Envelope) (message.SubmitOutcome, error) {
		if envelope.ToDestination != "" {
			return message.SubmitOutcome{}, errors.New("down")
		}
		return message.SubmitOutcome{}, nil
	}
	fix.tick()
	if at, _ := fix.groupCursor(1, testGroup, "sl"); !at.Equal(dayTwo) {
		t.Fatalf("group cursor after failed send = %v, want unchanged %v", at, dayTwo)
	}
	// Alice's person cursor for the same group and type advanced on its own send: the two do not collide.
	if got := fix.cursor("sl", testGroup); !got.Equal(fix.clock.Now()) {
		t.Fatalf("person cursor = %v, want %v", got, fix.clock.Now())
	}
}
