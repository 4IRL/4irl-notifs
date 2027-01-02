package engine

import (
	"context"
	"errors"
	"log/slog"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/message"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
)

const offSinceLastDoc = `{"version":1,"slot_minutes":15,"types":[
{"id":"slo","kind":"digest","stages":["overdue"],"digest_window":"since_last","defaults":{"enabled":false},"templates":{"title":"{count} in {group}","body":"{list}{more}"}}]}`

func itemOn(key string) reminders.PreferenceItem {
	return reminders.PreferenceItem{ItemKey: key, Enabled: boolPtr(true)}
}

func slBodies(fix *fixture) []string {
	fix.messages.mutex.Lock()
	defer fix.messages.mutex.Unlock()
	var bodies []string
	for _, envelope := range fix.messages.envelopes {
		if strings.Contains(string(envelope.Payload), `"type":"slo"`) {
			bodies = append(bodies, envelope.Display.Body)
		}
	}
	return bodies
}

func TestPingItemOnOverridesOffType(t *testing.T) {
	for _, byPreference := range []bool{false, true} {
		name := "by_catalog_default"
		if byPreference {
			name = "by_preference"
		}
		t.Run(name, func(t *testing.T) {
			fix := newPingFixture(t)
			typeID := "p_off"
			pref := withItemOverride(optedIn(hashAlice), itemOn("i1"))
			if byPreference {
				typeID = "p_once"
				pref = withTypeOverride(pref, reminders.PreferenceType{TypeID: "p_once", Enabled: boolPtr(false)})
			}
			fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
				[]itemSpec{{key: "i1", typeID: typeID, at: todayStage()}, {key: "i2", typeID: typeID, at: todayStage()}},
				[]reminders.Preference{pref})
			fix.tick()
			fix.wantFireTuple(pingTupleOf(hashAlice, typeID, "i1", onceCadence, ""), reminders.StatusSent, "")
			fix.wantFireTuple(pingTupleOf(hashAlice, typeID, "i2", onceCadence, ""), reminders.StatusSkipped, reminders.ReasonDisabled)
			if fix.messages.calls() != 1 {
				t.Fatalf("calls = %d", fix.messages.calls())
			}
		})
	}
}

// offScenario is one off-type digest or lookahead setup, so a case runs the same
// for both kinds. stageAt is an in-window stage instant for the kind.
type offScenario struct {
	name        string
	typeID      string
	otherTypeID string
	stageAt     time.Time
	newFixture  func(t *testing.T) *fixture
}

const offLookaheadFields = `"id":"la","kind":"lookahead","stages":["overdue"],"lookahead_days":7,"defaults":{"enabled":false},"templates":{"title":"{count} coming up in {group}","body":"{list}{more}"}`

var offScenarios = []offScenario{
	{name: "digest", typeID: "off", otherTypeID: "st", stageAt: hourAgo(), newFixture: newFixture},
	{name: "lookahead", typeID: "la", otherTypeID: "p_once", stageAt: utc(time.March, 12, 9, 0), newFixture: newOffLookaheadFixture},
}

func newOffLookaheadFixture(t *testing.T) *fixture {
	t.Helper()
	return newLookaheadFixtureWith(t, offLookaheadFields)
}

// wantOffRow checks the ledger row of the scenario's kind for the person.
func (scenario offScenario) wantOffRow(fix *fixture, hash string, status reminders.Status, reason reminders.Reason) {
	fix.t.Helper()
	if scenario.name == "digest" {
		fix.wantFire(hash, scenario.typeID, status, reason)
		return
	}
	fix.wantFireTuple(lookaheadTupleOf(hash, ISOWeek("2026-03-09")), status, reason)
}

func TestOffTypeWithoutZone(t *testing.T) {
	expiredAt := testNow.Add(-30 * 24 * time.Hour)
	for _, scenario := range offScenarios {
		cases := []struct {
			name   string
			items  []itemSpec
			on     []string
			status reminders.Status
			reason reminders.Reason
		}{
			{"no item on", []itemSpec{{key: "a", typeID: scenario.typeID, at: scenario.stageAt}}, nil,
				reminders.StatusSkipped, reminders.ReasonDisabled},
			{"only another type on", []itemSpec{{key: "a", typeID: scenario.typeID, at: scenario.stageAt}, {key: "x", typeID: scenario.otherTypeID, at: scenario.stageAt}}, []string{"x"},
				reminders.StatusSkipped, reminders.ReasonDisabled},
			{"only another group on", []itemSpec{{key: "a", typeID: scenario.typeID, at: scenario.stageAt}, {key: "x", typeID: scenario.typeID, group: "g2", at: scenario.stageAt}}, []string{"x"},
				reminders.StatusSkipped, reminders.ReasonDisabled},
			{"only an expired item on", []itemSpec{{key: "a", typeID: scenario.typeID, at: scenario.stageAt}, {key: "x", typeID: scenario.typeID, at: expiredAt}}, []string{"x"},
				reminders.StatusSkipped, reminders.ReasonDisabled},
			{"only an unknown item key on", []itemSpec{{key: "a", typeID: scenario.typeID, at: scenario.stageAt}}, []string{"ghost"},
				reminders.StatusSkipped, reminders.ReasonDisabled},
			{"item on", []itemSpec{{key: "a", typeID: scenario.typeID, at: scenario.stageAt}}, []string{"a"},
				reminders.StatusFailed, reminders.ReasonMissingTimezone},
		}
		for _, testCase := range cases {
			t.Run(scenario.name+"/"+testCase.name, func(t *testing.T) {
				fix := scenario.newFixture(t)
				pref := optedIn(hashAlice)
				for _, key := range testCase.on {
					pref = withItemOverride(pref, itemOn(key))
				}
				fix.batch(testApp, []reminders.Group{zoneless(hashAlice), {Key: "g2", Label: "Away", Members: []string{hashAlice}}},
					testCase.items, []reminders.Preference{pref})
				fix.tick()
				scenario.wantOffRow(fix, hashAlice, testCase.status, testCase.reason)
				for _, groupKey := range []string{testGroup, "g2"} {
					if fix.hasCursor(hashAlice, scenario.typeID, groupKey) {
						t.Fatalf("cursor created in %s before the zone check", groupKey)
					}
				}
				if fix.messages.calls() != 0 {
					t.Fatalf("calls = %d", fix.messages.calls())
				}
			})
		}
	}
}

func TestOffTypeNothingToListIsDisabledTypeOnIsEmpty(t *testing.T) {
	// The on item's stage is outside the window (digest: later than now; lookahead: past the horizon).
	farAway := testNow.Add(40 * 24 * time.Hour)
	for _, scenario := range offScenarios {
		t.Run(scenario.name, func(t *testing.T) {
			fix := scenario.newFixture(t)
			fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
				[]itemSpec{{key: "a", typeID: scenario.typeID, at: farAway}},
				[]reminders.Preference{withItemOverride(optedIn(hashAlice), itemOn("a"))})
			fix.tick()
			scenario.wantOffRow(fix, hashAlice, reminders.StatusSkipped, reminders.ReasonDisabled)
		})
	}
	t.Run("type on stays empty", func(t *testing.T) {
		fix := newFixture(t)
		fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
			[]itemSpec{{key: "a", typeID: "st", at: farAway}},
			[]reminders.Preference{withItemOverride(optedIn(hashAlice), itemOn("a"))})
		fix.tick()
		fix.wantFire(hashAlice, "st", reminders.StatusSkipped, reminders.ReasonEmpty)
	})
}

func TestOffTypeItemOnKeepsItsExclusionReason(t *testing.T) {
	mutedOn := itemOn("a")
	mutedOn.Muted = true
	cases := []struct {
		name string
		spec func(typeID string) itemSpec
		pref reminders.Preference
	}{
		{"muted", func(typeID string) itemSpec { return itemSpec{key: "a", typeID: typeID} },
			withItemOverride(optedIn(hashBob), mutedOn)},
		{"out of audience", func(typeID string) itemSpec { return itemSpec{key: "a", typeID: typeID, audience: []string{hashAlice}} },
			withItemOverride(optedIn(hashBob), itemOn("a"))},
		{"actor excluded", func(typeID string) itemSpec { return itemSpec{key: "a", typeID: typeID, actor: hashBob} },
			withItemOverride(optedIn(hashBob), itemOn("a"))},
	}
	for _, scenario := range offScenarios {
		for _, testCase := range cases {
			t.Run(scenario.name+"/"+testCase.name, func(t *testing.T) {
				fix := scenario.newFixture(t)
				spec := testCase.spec(scenario.typeID)
				spec.at = scenario.stageAt
				fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice, hashBob)},
					[]itemSpec{spec}, []reminders.Preference{testCase.pref})
				fix.tick()
				scenario.wantOffRow(fix, hashBob, reminders.StatusSkipped, reminders.ReasonDisabled)
				if fix.messages.calls() != 0 {
					t.Fatalf("calls = %d", fix.messages.calls())
				}
			})
		}
	}
}

func TestOffTypeItemOnNotOptedIn(t *testing.T) {
	masterOff := withItemOverride(reminders.Preference{PersonHash: hashAlice}, itemOn("a"))
	householdOut := withItemOverride(optedIn(hashAlice), itemOn("a"))
	householdOut.Groups = []reminders.PreferenceGroup{{GroupKey: testGroup, OptedIn: false}}
	prefs := map[string]reminders.Preference{"master off": masterOff, "household not opted in": householdOut}
	for _, scenario := range offScenarios {
		for name, pref := range prefs {
			t.Run(scenario.name+"/"+name, func(t *testing.T) {
				fix := scenario.newFixture(t)
				fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
					[]itemSpec{{key: "a", typeID: scenario.typeID, at: scenario.stageAt}}, []reminders.Preference{pref})
				fix.tick()
				scenario.wantOffRow(fix, hashAlice, reminders.StatusSkipped, reminders.ReasonNotOptedIn)
				if fix.messages.calls() != 0 {
					t.Fatalf("calls = %d", fix.messages.calls())
				}
			})
		}
	}
	t.Run("ping/household not opted in", func(t *testing.T) {
		fix := newPingFixture(t)
		fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
			[]itemSpec{{key: "i1", typeID: "p_off", at: todayStage()}}, []reminders.Preference{householdOut})
		fix.tick()
		fix.wantFireTuple(pingTupleOf(hashAlice, "p_off", "i1", onceCadence, ""), reminders.StatusSkipped, reminders.ReasonNotOptedIn)
		if fix.messages.calls() != 0 {
			t.Fatalf("calls = %d", fix.messages.calls())
		}
	})
}

func TestPingOffTypeNotSwitchedOnKeepsItsExclusionReason(t *testing.T) {
	mutedOnly := reminders.PreferenceItem{ItemKey: "i1", Muted: true}
	cases := []struct {
		name   string
		spec   itemSpec
		pref   reminders.Preference
		reason reminders.Reason
	}{
		{"muted", itemSpec{key: "i1", typeID: "p_off", at: todayStage()}, withItemOverride(optedIn(hashBob), mutedOnly), reminders.ReasonMuted},
		{"out of audience", itemSpec{key: "i1", typeID: "p_off", at: todayStage(), audience: []string{hashAlice}}, optedIn(hashBob), reminders.ReasonNotAudience},
		{"actor excluded", itemSpec{key: "i1", typeID: "p_off", at: todayStage(), actor: hashBob}, optedIn(hashBob), reminders.ReasonActorExcluded},
		{"plain off type", itemSpec{key: "i1", typeID: "p_off", at: todayStage()}, optedIn(hashBob), reminders.ReasonDisabled},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			fix := newPingFixture(t)
			fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice, hashBob)},
				[]itemSpec{testCase.spec}, []reminders.Preference{testCase.pref})
			fix.tick()
			fix.wantFireTuple(pingTupleOf(hashBob, "p_off", "i1", onceCadence, ""), reminders.StatusSkipped, testCase.reason)
			if fix.messages.calls() != 0 {
				t.Fatalf("calls = %d", fix.messages.calls())
			}
		})
	}
}

func TestOffByPreferenceDigestAndLookaheadCarryOnlyTheOnItem(t *testing.T) {
	off := reminders.PreferenceType{Enabled: boolPtr(false)}
	t.Run("digest", func(t *testing.T) {
		fix := newFixture(t)
		off.TypeID = "st"
		fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
			[]itemSpec{{key: "a", typeID: "st", at: hourAgo()}, {key: "b", typeID: "st", at: hourAgo()}},
			[]reminders.Preference{withTypeOverride(withItemOverride(optedIn(hashAlice), itemOn("a")), off)})
		fix.tick()
		fix.wantFire(hashAlice, "st", reminders.StatusSent, "")
		if body := fix.envelopeForType(hashAlice, "st").Display.Body; body != "- a" {
			t.Fatalf("body = %q", body)
		}
	})
	t.Run("lookahead", func(t *testing.T) {
		fix := newLookaheadFixture(t)
		off.TypeID = "la"
		fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice, hashBob)},
			[]itemSpec{{key: "a", typeID: "la", at: utc(time.March, 12, 9, 0)}, {key: "b", typeID: "la", at: utc(time.March, 12, 9, 0)}},
			[]reminders.Preference{withTypeOverride(withItemOverride(optedIn(hashAlice), itemOn("a")), off), withTypeOverride(optedIn(hashBob), off)})
		fix.tick()
		week := ISOWeek("2026-03-09")
		fix.wantFireTuple(lookaheadTupleOf(hashAlice, week), reminders.StatusSent, "")
		fix.wantFireTuple(lookaheadTupleOf(hashBob, week), reminders.StatusSkipped, reminders.ReasonDisabled)
		if body := fix.bodyOf(hashAlice); body != "- a" {
			t.Fatalf("body = %q", body)
		}
	})
}

func (fix *fixture) envelopeForType(hash, typeID string) message.Envelope {
	fix.t.Helper()
	fix.messages.mutex.Lock()
	defer fix.messages.mutex.Unlock()
	for _, envelope := range fix.messages.envelopes {
		if envelope.ToRecipient == hash && strings.Contains(string(envelope.Payload), `"type":"`+typeID+`"`) {
			return envelope
		}
	}
	fix.t.Fatalf("no %s envelope for %s", typeID, hash)
	return message.Envelope{}
}

func TestPingItemOnNotOptedIn(t *testing.T) {
	fix := newPingFixture(t)
	pref := withItemOverride(reminders.Preference{PersonHash: hashAlice, Enabled: false}, itemOn("i1"))
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{{key: "i1", typeID: "p_off", at: todayStage()}}, []reminders.Preference{pref})
	fix.tick()
	fix.wantFireTuple(pingTupleOf(hashAlice, "p_off", "i1", onceCadence, ""), reminders.StatusSkipped, reminders.ReasonNotOptedIn)
	if fix.messages.calls() != 0 {
		t.Fatalf("calls = %d", fix.messages.calls())
	}
}

func TestPingItemOnMutedAndActorKeepTheirReason(t *testing.T) {
	fix := newPingFixture(t)
	muted := itemOn("i1")
	muted.Muted = true
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice, hashBob)},
		[]itemSpec{
			{key: "i1", typeID: "p_off", at: todayStage()},
			{key: "i2", typeID: "p_off", at: todayStage(), actor: hashBob},
			{key: "i3", typeID: "p_off", at: todayStage(), audience: []string{hashAlice}},
		},
		[]reminders.Preference{
			withItemOverride(withItemOverride(withItemOverride(optedIn(hashBob), muted), itemOn("i2")), itemOn("i3")),
		})
	fix.tick()
	fix.wantFireTuple(pingTupleOf(hashBob, "p_off", "i1", onceCadence, ""), reminders.StatusSkipped, reminders.ReasonMuted)
	fix.wantFireTuple(pingTupleOf(hashBob, "p_off", "i2", onceCadence, ""), reminders.StatusSkipped, reminders.ReasonActorExcluded)
	fix.wantFireTuple(pingTupleOf(hashBob, "p_off", "i3", onceCadence, ""), reminders.StatusSkipped, reminders.ReasonNotAudience)
	if fix.messages.calls() != 0 {
		t.Fatalf("calls = %d", fix.messages.calls())
	}
}

func TestDigestOffTypeListsOnlySwitchedOnItems(t *testing.T) {
	fix := newFixture(t)
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice, hashBob, hashCarol)},
		[]itemSpec{
			{key: "a", typeID: "off", at: hourAgo()},
			{key: "b", typeID: "off", at: hourAgo()},
			{key: "c", typeID: "st", at: hourAgo()},
		},
		[]reminders.Preference{
			withItemOverride(optedIn(hashAlice), itemOn("a")),
			optedIn(hashBob),
			withItemOverride(optedIn(hashCarol), itemOn("c")),
		})
	fix.tick()
	fix.wantFire(hashAlice, "off", reminders.StatusSent, "")
	if body := fix.envelopeForType(hashAlice, "off").Display.Body; body != "- a" {
		t.Fatalf("alice body = %q", body)
	}
	fix.wantFire(hashBob, "off", reminders.StatusSkipped, reminders.ReasonDisabled)
	// A switched-on item of another type does not let the off type continue.
	fix.wantFire(hashCarol, "off", reminders.StatusSkipped, reminders.ReasonDisabled)
	if fix.hasCursor(hashCarol, "off", testGroup) {
		t.Fatal("cursor created for an off type with no switched-on item")
	}
}

func TestDigestOffTypeSwitchedOnButMutedRecordsDisabled(t *testing.T) {
	fix := newFixture(t)
	muted := itemOn("a")
	muted.Muted = true
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{{key: "a", typeID: "off", at: hourAgo()}},
		[]reminders.Preference{withItemOverride(optedIn(hashAlice), muted)})
	fix.tick()
	fix.wantFire(hashAlice, "off", reminders.StatusSkipped, reminders.ReasonDisabled)
	if fix.messages.calls() != 0 {
		t.Fatalf("calls = %d", fix.messages.calls())
	}
}

func TestDigestOffTypeItemOnNotOptedIn(t *testing.T) {
	fix := newFixture(t)
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{{key: "a", typeID: "off", at: hourAgo()}},
		[]reminders.Preference{withItemOverride(reminders.Preference{PersonHash: hashAlice}, itemOn("a"))})
	fix.tick()
	fix.wantFire(hashAlice, "off", reminders.StatusSkipped, reminders.ReasonNotOptedIn)
}

func TestSinceLastOffTypeLooksBackUntilFirstDigest(t *testing.T) {
	fix := newFixture(t)
	fix.putCatalog(testApp, offSinceLastDoc)
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{
			{key: "a", typeID: "slo", at: testNow.Add(-3 * 24 * time.Hour)},
			{key: "b", typeID: "slo", at: testNow.Add(-3 * 24 * time.Hour)},
		},
		[]reminders.Preference{withItemOverride(optedIn(hashAlice), itemOn("a"))})
	fix.tick()
	fix.wantFire(hashAlice, "slo", reminders.StatusSent, "")
	if bodies := slBodies(fix); len(bodies) != 1 || bodies[0] != "- a" {
		t.Fatalf("bodies = %v", bodies)
	}

	// After a sent digest the window starts at the cursor: nothing is listed twice.
	fix.clock.Advance(24 * time.Hour)
	fix.tick()
	if bodies := slBodies(fix); len(bodies) != 1 {
		t.Fatalf("second day bodies = %v", bodies)
	}
}

func TestSinceLastOnTypeFirstDigestStillStartsAtNow(t *testing.T) {
	fix := newFixture(t)
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{{key: "a", typeID: "sl", at: testNow.Add(-3 * 24 * time.Hour)}},
		[]reminders.Preference{withItemOverride(optedIn(hashAlice), itemOn("a"))})
	fix.tick()
	fix.wantFire(hashAlice, "sl", reminders.StatusSkipped, reminders.ReasonEmpty)
	if got := fix.cursor("sl", testGroup); !got.Equal(testNow) {
		t.Fatalf("cursor = %v", got)
	}
}

func TestSinceLastOffTypeNoCursorUntilAnItemIsOn(t *testing.T) {
	fix := newFixture(t)
	fix.putCatalog(testApp, offSinceLastDoc)
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{{key: "a", typeID: "slo", at: testNow.Add(-3 * 24 * time.Hour)}},
		[]reminders.Preference{optedIn(hashAlice)})
	fix.tick() // off, no item on: disabled, no cursor
	if fix.hasCursor(hashAlice, "slo", testGroup) {
		t.Fatal("cursor created without a switched-on item")
	}
	fix.clock.Advance(24 * time.Hour)
	fix.batch(testApp, nil, nil, []reminders.Preference{withItemOverride(optedIn(hashAlice), itemOn("a"))})
	fix.tick()
	if bodies := slBodies(fix); len(bodies) != 1 || bodies[0] != "- a" {
		t.Fatalf("bodies = %v", bodies)
	}
}

func TestSinceLastOffTypeFailedFirstSendStillListsOnRetry(t *testing.T) {
	fix := newFixture(t)
	fix.putCatalog(testApp, offSinceLastDoc)
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{{key: "a", typeID: "slo", at: testNow.Add(-3 * 24 * time.Hour)}},
		[]reminders.Preference{withItemOverride(optedIn(hashAlice), itemOn("a"))})
	fix.messages.script = func(int, message.Envelope) (message.SubmitOutcome, error) {
		return message.SubmitOutcome{}, errors.New("down")
	}
	fix.tick()
	fix.wantFire(hashAlice, "slo", reminders.StatusFailed, reminders.ReasonSendFailed)
	if !fix.hasCursor(hashAlice, "slo", testGroup) {
		t.Fatal("the failed first tick should have created the cursor")
	}
	fix.messages.script = nil
	fix.clock.Advance(20 * time.Minute)
	fix.tick()
	fix.wantFire(hashAlice, "slo", reminders.StatusSent, "")
	bodies := slBodies(fix)
	if len(bodies) != 2 || bodies[0] != "- a" || bodies[1] != "- a" {
		t.Fatalf("bodies = %v, want the failed and the retried send both listing a", bodies)
	}
}

func TestSinceLastOffTypeItemSwitchedOnAfterASendIsNotBackfilled(t *testing.T) {
	fix := newFixture(t)
	fix.putCatalog(testApp, offSinceLastDoc)
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{
			{key: "a", typeID: "slo", at: testNow.Add(-3 * 24 * time.Hour)},
			{key: "b", typeID: "slo", at: testNow.Add(-2 * 24 * time.Hour)},
		},
		[]reminders.Preference{withItemOverride(optedIn(hashAlice), itemOn("a"))})
	fix.tick()
	if bodies := slBodies(fix); len(bodies) != 1 || bodies[0] != "- a" {
		t.Fatalf("first bodies = %v", bodies)
	}
	// b's stage was entered before the cursor the send set: switching it on lists nothing.
	fix.batch(testApp, nil, nil, []reminders.Preference{withItemOverride(withItemOverride(optedIn(hashAlice), itemOn("a")), itemOn("b"))})
	fix.clock.Advance(24 * time.Hour)
	fix.tick()
	if bodies := slBodies(fix); len(bodies) != 1 {
		t.Fatalf("second day bodies = %v, want none added", bodies)
	}
	if row, ok := fix.fire(testApp, hashAlice, "slo", fix.clock.Now()); !ok || row.Status != reminders.StatusSkipped || row.Reason != reminders.ReasonDisabled {
		t.Fatalf("second day row = %+v found=%v", row, ok)
	}
	// A further stage entered after the cursor is listed.
	fix.batch(testApp, nil, []itemSpec{{key: "b", typeID: "slo", at: fix.clock.Now().Add(-time.Hour)}}, nil)
	fix.clock.Advance(24 * time.Hour)
	fix.tick()
	if bodies := slBodies(fix); len(bodies) != 2 || bodies[1] != "- b" {
		t.Fatalf("third day bodies = %v", bodies)
	}
}

func TestSinceLastTypeTurnedOnAfterOptInOnlyPeriodHasNoBacklog(t *testing.T) {
	fix := newFixture(t)
	fix.putCatalog(testApp, offSinceLastDoc)
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{
			{key: "a", typeID: "slo", at: testNow.Add(-3 * 24 * time.Hour)},
			{key: "b", typeID: "slo", at: testNow.Add(-2 * 24 * time.Hour)},
		},
		[]reminders.Preference{withItemOverride(optedIn(hashAlice), itemOn("a"))})
	fix.tick()
	if bodies := slBodies(fix); len(bodies) != 1 || bodies[0] != "- a" {
		t.Fatalf("first bodies = %v", bodies)
	}
	// The type goes on: the window is the usual one from the cursor, so the older
	// stages (a, b) are not listed, and one entered after the cursor is.
	turnedOn := withTypeOverride(withItemOverride(optedIn(hashAlice), itemOn("a")), reminders.PreferenceType{TypeID: "slo", Enabled: boolPtr(true)})
	fix.batch(testApp, nil, []itemSpec{{key: "c", typeID: "slo", at: testNow.Add(12 * time.Hour)}}, []reminders.Preference{turnedOn})
	fix.clock.Advance(24 * time.Hour)
	fix.tick()
	bodies := slBodies(fix)
	if len(bodies) != 2 || bodies[1] != "- c" {
		t.Fatalf("bodies = %v, want the second digest to list only c", bodies)
	}
}

func TestOffTypeSlotRecordedBeforeSwitchOnSendsFromTheNextSlot(t *testing.T) {
	fix := newPingFixture(t)
	dailyOff := reminders.PreferenceType{TypeID: "p_daily", Enabled: boolPtr(false)}
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{{key: "i1", typeID: "p_daily", at: todayStage()}},
		[]reminders.Preference{withTypeOverride(optedIn(hashAlice), dailyOff)})
	fix.tick()
	if fix.messages.calls() != 0 {
		t.Fatalf("calls = %d before the switch", fix.messages.calls())
	}
	fix.batch(testApp, nil, nil, []reminders.Preference{withItemOverride(withTypeOverride(optedIn(hashAlice), dailyOff), itemOn("i1"))})
	fix.tick()
	if fix.messages.calls() != 0 {
		t.Fatalf("calls = %d, the recorded slot must not replay", fix.messages.calls())
	}
	fix.clock.Advance(24 * time.Hour)
	fix.tick()
	if fix.messages.calls() != 1 {
		t.Fatalf("calls = %d, want the next slot to send", fix.messages.calls())
	}
}

func TestLookaheadOffTypeListsOnlySwitchedOnItems(t *testing.T) {
	fix := newOffLookaheadFixture(t)
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice, hashBob)},
		[]itemSpec{
			{key: "a", typeID: "la", at: utc(time.March, 12, 9, 0)},
			{key: "b", typeID: "la", at: utc(time.March, 12, 9, 0)},
		},
		[]reminders.Preference{withItemOverride(optedIn(hashAlice), itemOn("a")), optedIn(hashBob)})
	fix.tick()
	week := ISOWeek("2026-03-09")
	fix.wantFireTuple(lookaheadTupleOf(hashAlice, week), reminders.StatusSent, "")
	fix.wantFireTuple(lookaheadTupleOf(hashBob, week), reminders.StatusSkipped, reminders.ReasonDisabled)
	if body := fix.bodyOf(hashAlice); body != "- a" {
		t.Fatalf("body = %q", body)
	}
	if fix.hasCursor(hashAlice, "la", testGroup) {
		t.Fatal("a lookahead has no digest cursor")
	}
}

// latestFailStore counts LatestFires reads and can fail them, to prove the
// look-back read is a store failure and only an off since_last type makes it.
type latestFailStore struct {
	reminders.Store
	fail  bool
	reads atomic.Int64
}

// useStore swaps the fixture's engine for one over the given store, with the
// same clock, messages and logger the fixture's own engine has.
func (fix *fixture) useStore(store reminders.Store) {
	fix.t.Helper()
	engine, err := New(Config{
		Store: store, Messages: fix.messages, Now: fix.clock.Now,
		Logger: slog.New(slog.NewTextHandler(fix.logs, nil)),
	})
	if err != nil {
		fix.t.Fatalf("new engine: %v", err)
	}
	fix.engine = engine
}

func TestSinceLastOnTypeNeverReadsLatestFires(t *testing.T) {
	fix := newFixture(t)
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{{key: "a", typeID: "sl", at: hourAgo()}},
		[]reminders.Preference{withItemOverride(optedIn(hashAlice), itemOn("a"))})
	counting := &latestFailStore{Store: fix.store}
	fix.useStore(counting)
	fix.tick()
	if counting.reads.Load() != 0 {
		t.Fatalf("LatestFires read %d times for a type that is on", counting.reads.Load())
	}
}

func (store *latestFailStore) LatestFires(ctx context.Context, key reminders.FireKey) (reminders.LatestFires, error) {
	store.reads.Add(1)
	if store.fail {
		return reminders.LatestFires{}, errors.New("latest fires unavailable")
	}
	return store.Store.LatestFires(ctx, key)
}

func TestSinceLastOffTypeLatestFiresFailureStopsTheApp(t *testing.T) {
	fix := newFixture(t)
	fix.putCatalog(testApp, offSinceLastDoc)
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{{key: "a", typeID: "slo", at: testNow.Add(-3 * 24 * time.Hour)}},
		[]reminders.Preference{withItemOverride(optedIn(hashAlice), itemOn("a"))})
	failing := &latestFailStore{Store: fix.store, fail: true}
	fix.useStore(failing)
	fix.tick()
	if failing.reads.Load() == 0 {
		t.Fatal("the look-back never read LatestFires")
	}
	// The stale slot of the day before is closed as before; today's slot is untouched.
	if _, claimed := fix.fire(testApp, hashAlice, "slo", testNow); claimed || fix.messages.calls() != 0 {
		t.Fatalf("claimed = %v calls = %d, want nothing submitted or claimed", claimed, fix.messages.calls())
	}
	failing.fail = false
	fix.tick()
	if bodies := slBodies(fix); len(bodies) != 1 || bodies[0] != "- a" {
		t.Fatalf("bodies after recovery = %v", bodies)
	}
}

func TestItemSwitchedOnAfterSlotRecordedDoesNotReplay(t *testing.T) {
	fix := newPingFixture(t)
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{{key: "i1", typeID: "p_off", at: todayStage()}}, []reminders.Preference{optedIn(hashAlice)})
	fix.tick()
	tuple := pingTupleOf(hashAlice, "p_off", "i1", onceCadence, "")
	fix.wantFireTuple(tuple, reminders.StatusSkipped, reminders.ReasonDisabled)
	fix.batch(testApp, nil, nil, []reminders.Preference{withItemOverride(optedIn(hashAlice), itemOn("i1"))})
	fix.tick()
	fix.wantFireTuple(tuple, reminders.StatusSkipped, reminders.ReasonDisabled)
	if fix.messages.calls() != 0 {
		t.Fatalf("calls = %d", fix.messages.calls())
	}
}
