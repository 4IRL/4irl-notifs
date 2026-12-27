package engine

import (
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/message"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
)

const hashEve = "eeeeeeeeeeeeeeee"

// withoutLookahead drops the trailing "la" lookahead type from a catalog built
// from pingCatalogDoc, so a ping test's ledger holds no lookahead rows.
func withoutLookahead(doc string) string {
	cut := strings.Index(doc, ",\n{\"id\":\"la\"")
	return doc[:cut] + "]}"
}

// longPingCatalog is the fixture ping catalog with 30-day item expiry (so a
// multi-week simulation never expires an item). p_bad expands to a blank body
// for an item with no overdue stage; p_multi lists three stages (narrowed by
// the end-of-series test). It has no lookahead type: longPingLookaheadCatalog
// is the same with the "la" type, for the lookahead tests.
var longPingCatalog = withoutLookahead(longPingLookaheadCatalog)

var longPingLookaheadCatalog = strings.ReplaceAll(strings.Replace(pingCatalogDoc,
	`{"id":"la"`,
	`{"id":"p_bad","kind":"ping","stages":["due_soon","overdue"],"defaults":{"enabled":true,"cadence":{"every":"once"}},"templates":{"title":"{label}","body":"{overdue}"}},
{"id":"p_multi","kind":"ping","stages":["due_soon","overdue","closed"],"defaults":{"enabled":true,"cadence":{"every":"daily"}},"templates":{"title":"{label}","body":"{label} in {group}"}},
{"id":"la"`, 1),
	`"kind":"ping",`, `"kind":"ping","expires_after_seconds":2592000,`)

// digestPingCatalog adds one digest type, for tests that mix kinds.
var digestPingCatalog = withoutLookahead(strings.Replace(longPingLookaheadCatalog,
	`{"id":"la"`,
	`{"id":"dg","kind":"digest","stages":["overdue"],"digest_window":"state","defaults":{"enabled":true},"templates":{"title":"{count} in {group}","body":"{list}{more}"}},
{"id":"la"`, 1))

var (
	onceCadence  = reminders.Cadence{Every: reminders.CatalogEveryOnce}
	dailyCadence = reminders.Cadence{Every: reminders.CatalogEveryDaily}
)

func newPingFixture(t *testing.T) *fixture {
	t.Helper()
	fix := newFixture(t)
	fix.putCatalog(testApp, longPingCatalog)
	return fix
}

func newDigestPingFixture(t *testing.T) *fixture {
	t.Helper()
	fix := newFixture(t)
	fix.putCatalog(testApp, digestPingCatalog)
	return fix
}

func utc(month time.Month, day, hour, minute int) time.Time {
	return time.Date(2026, month, day, hour, minute, 0, 0, time.UTC)
}

// todayStage is 07:00 on the fixture day: the anchor is today and the 08:00
// slot is due (2 h old) at testNow.
func todayStage() time.Time { return utc(time.March, 10, 7, 0) }

func pingTupleOf(person, typeID, itemKey string, cadence reminders.Cadence, bucket string) string {
	return PingTuple(testApp, personTarget(person), testGroup, typeID, itemKey, "overdue", 0, cadence, bucket)
}

func (fix *fixture) pingEnvelopes() []message.Envelope {
	fix.messages.mutex.Lock()
	defer fix.messages.mutex.Unlock()
	return append([]message.Envelope{}, fix.messages.envelopes...)
}

func recipients(envelopes []message.Envelope) map[string]int {
	result := map[string]int{}
	for _, envelope := range envelopes {
		result[envelope.ToRecipient]++
	}
	return result
}

func intPtr(value int) *int { return &value }

func TestPingCadenceFiresOnFireDatesOnly(t *testing.T) {
	cases := []struct {
		typeID string
		fires  []int
		waits  int
	}{
		{"p_once", []int{7}, 0},
		{"p_daily", []int{7, 8, 9, 10, 11, 12, 13, 14, 15, 16}, 0},
		{"p_n3", []int{7, 10, 13, 16}, 6},
		{"p_weekly", []int{7, 14}, 8},
	}
	for _, testCase := range cases {
		t.Run(testCase.typeID, func(t *testing.T) {
			fix := newPingFixture(t)
			fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
				[]itemSpec{{key: "i1", typeID: testCase.typeID, at: utc(time.March, 7, 6, 0)}},
				[]reminders.Preference{optedIn(hashAlice)})
			sendsSoFar := 0
			for day := 7; day <= 16; day++ {
				if slices.Contains(testCase.fires, day) {
					sendsSoFar++
				}
				fix.setNow(utc(time.March, day, 10, 0))
				fix.tick()
				fix.setNow(utc(time.March, day, 10, 30))
				fix.tick()
				// Sends land on the fire dates only: neighbour days change nothing.
				if fix.messages.calls() != sendsSoFar || fix.countFires(testApp) != sendsSoFar {
					t.Fatalf("day %d: calls = %d fires = %d, want %d", day, fix.messages.calls(), fix.countFires(testApp), sendsSoFar)
				}
			}
			if fix.messages.calls() != len(testCase.fires) || fix.countFires(testApp) != len(testCase.fires) {
				t.Fatalf("calls = %d fires = %d, want %d", fix.messages.calls(), fix.countFires(testApp), len(testCase.fires))
			}
			if waits := fix.countLogs("step=cadence_wait"); waits != testCase.waits {
				t.Fatalf("cadence waits = %d, want %d", waits, testCase.waits)
			}
			for index, envelope := range fix.pingEnvelopes() {
				if envelope.Display.Title != "i1 overdue" {
					t.Fatalf("envelope %d title = %q", index, envelope.Display.Title)
				}
			}
		})
	}
}

// A Due slot on a date before the anchor (the stage instant is after that
// date's slot) sends nothing and logs no cadence_wait; the next day's slot sends.
func TestPingDueDateBeforeAnchorIsSilent(t *testing.T) {
	for _, typeID := range []string{"p_daily", "p_n3", "p_once"} {
		t.Run(typeID, func(t *testing.T) {
			fix := newPingFixture(t)
			fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
				[]itemSpec{{key: "i1", typeID: typeID, at: utc(time.March, 9, 9, 0)}},
				[]reminders.Preference{optedIn(hashAlice)})
			fix.setNow(utc(time.March, 9, 10, 0)) // the 08:00 slot is Due, the anchor is 03-10
			fix.tick()
			if fix.messages.calls() != 0 || fix.countFires(testApp) != 0 || fix.countLogs("step=cadence_wait") != 0 {
				t.Fatalf("calls = %d fires = %d logs = %s", fix.messages.calls(), fix.countFires(testApp), fix.logs.String())
			}
			fix.setNow(utc(time.March, 10, 10, 0))
			fix.tick()
			if fix.messages.calls() != 1 {
				t.Fatalf("anchor day calls = %d, want 1", fix.messages.calls())
			}
		})
	}
}

func TestPingEnvelopeRowAndAnchorDedupe(t *testing.T) {
	fix := newPingFixture(t)
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{{key: "i1", typeID: "p_once", label: "Rent", url: "https://example.test/i1", at: todayStage()}},
		[]reminders.Preference{optedIn(hashAlice)})
	counts := fix.tick()
	if counts.Candidates != 1 || counts.Sent != 1 {
		t.Fatalf("counts = %+v, want one candidate sent", counts)
	}
	envelope := fix.envelopeFor(hashAlice)
	row := fix.wantFireTuple(pingTupleOf(hashAlice, "p_once", "i1", onceCadence, ""), reminders.StatusSent, "")
	if envelope.IdempotencyKey != row.PeriodKey || envelope.Display.URL != "https://example.test/i1" ||
		envelope.Display.Title != "Rent overdue" ||
		envelope.Display.Body != "Rent in Home since "+todayStage().Format(StageTimeLayout) {
		t.Fatalf("envelope = %+v display = %+v", envelope, envelope.Display)
	}
	var payload pingPayload
	if err := json.Unmarshal(envelope.Payload, &payload); err != nil {
		t.Fatalf("payload: %v", err)
	}
	if payload.Reminder != (pingPayloadBody{Kind: "ping", Type: "p_once", Group: testGroup, Item: "i1", Stage: "overdue"}) {
		t.Fatalf("payload = %+v", payload)
	}
	if row.Key.ItemKey != "i1" || row.Key.GroupKey != testGroup || row.Zone != "UTC" || !row.SlotAt.Equal(utc(time.March, 10, 8, 0)) {
		t.Fatalf("row = %+v", row)
	}
}

func TestPingRepushEpoch(t *testing.T) {
	fix := newPingFixture(t)
	spec := itemSpec{key: "i1", typeID: "p_once", at: todayStage()}
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)}, []itemSpec{spec},
		[]reminders.Preference{optedIn(hashAlice)})
	fix.tick()
	fix.repush(testApp, spec)
	fix.clock.Advance(time.Minute)
	fix.tick()
	if fix.messages.calls() != 1 {
		t.Fatalf("calls = %d after an unchanged re-push, want 1", fix.messages.calls())
	}
	spec.at = todayStage().Add(30 * time.Minute)
	fix.repush(testApp, spec)
	fix.clock.Advance(time.Minute)
	fix.tick()
	if fix.messages.calls() != 2 {
		t.Fatalf("calls = %d after a changed instant, want 2", fix.messages.calls())
	}
	fix.wantFireTuple(PingTuple(testApp, personTarget(hashAlice), testGroup, "p_once", "i1", "overdue", 1, onceCadence, ""), reminders.StatusSent, "")
}

func TestPingStaleAtFirstSight(t *testing.T) {
	t.Run("once", func(t *testing.T) {
		fix := newPingFixture(t)
		fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
			[]itemSpec{{key: "i1", typeID: "p_once", at: utc(time.March, 8, 6, 0)}}, []reminders.Preference{optedIn(hashAlice)})
		fix.tick()
		fix.clock.Advance(time.Minute)
		fix.tick()
		fix.wantFireTuple(pingTupleOf(hashAlice, "p_once", "i1", onceCadence, ""), reminders.StatusSkipped, reminders.ReasonStale)
		if fix.messages.calls() != 0 || fix.countFires(testApp) != 1 {
			t.Fatalf("calls = %d fires = %d", fix.messages.calls(), fix.countFires(testApp))
		}
	})
	t.Run("daily", func(t *testing.T) {
		fix := newPingFixture(t)
		fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
			[]itemSpec{{key: "i1", typeID: "p_daily", at: utc(time.March, 8, 6, 0)}}, []reminders.Preference{optedIn(hashAlice)})
		fix.tick()
		fix.clock.Advance(time.Minute)
		fix.tick()
		fix.wantFireTuple(pingTupleOf(hashAlice, "p_daily", "i1", dailyCadence, "2026-03-08"), reminders.StatusSkipped, reminders.ReasonStale)
		fix.wantFireTuple(pingTupleOf(hashAlice, "p_daily", "i1", dailyCadence, "2026-03-09"), reminders.StatusSkipped, reminders.ReasonStale)
		fix.wantFireTuple(pingTupleOf(hashAlice, "p_daily", "i1", dailyCadence, "2026-03-10"), reminders.StatusSent, "")
		if fix.messages.calls() != 1 || fix.countFires(testApp) != 3 {
			t.Fatalf("calls = %d fires = %d", fix.messages.calls(), fix.countFires(testApp))
		}
	})
}

func TestPingCapSharedAndStaleDoesNotCount(t *testing.T) {
	fix := newPingFixture(t)
	capLimit := 3
	fix.store.SetAppSettings(testApp, reminders.AppSettings{SendCapOverride: &capLimit})
	var specs []itemSpec
	for _, key := range []string{"d1", "d2", "d3", "d4", "d5"} {
		specs = append(specs, itemSpec{key: key, typeID: "p_once", at: todayStage()})
	}
	for _, key := range []string{"s1", "s2"} {
		specs = append(specs, itemSpec{key: key, typeID: "p_once", at: utc(time.March, 8, 6, 0)})
	}
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)}, specs, []reminders.Preference{optedIn(hashAlice)})
	counts := fix.tick()
	if counts.Sent != 3 || counts.Failed != 2 || counts.Skipped != 2 {
		t.Fatalf("counts = %+v, want 3 sent, 2 over_cap, 2 stale", counts)
	}
	fix.clock.Advance(2 * time.Minute)
	counts = fix.tick()
	if counts.Sent != 2 || fix.messages.calls() != 5 {
		t.Fatalf("second tick counts = %+v calls = %d", counts, fix.messages.calls())
	}
}

func TestPingAndDigestShareOneCap(t *testing.T) {
	fix := newDigestPingFixture(t)
	capLimit := 1
	fix.store.SetAppSettings(testApp, reminders.AppSettings{SendCapOverride: &capLimit})
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{{key: "i1", typeID: "p_once", at: todayStage()}, {key: "d1", typeID: "dg", at: hourAgo()}},
		[]reminders.Preference{optedIn(hashAlice)})
	counts := fix.tick()
	if counts.Sent != 1 || counts.Failed != 1 {
		t.Fatalf("counts = %+v", counts)
	}
	if !strings.Contains(string(fix.envelopeFor(hashAlice).Payload), `"kind":"digest"`) {
		t.Fatalf("E12 order: the digest sorts first, got %s", fix.envelopeFor(hashAlice).Payload)
	}
	fix.wantFireTuple(pingTupleOf(hashAlice, "p_once", "i1", onceCadence, ""), reminders.StatusFailed, reminders.ReasonOverCap)
}

func TestPingPerCandidateReasons(t *testing.T) {
	fix := newPingFixture(t)
	members := []string{hashAlice, hashBob, hashCarol, hashDave, hashEve}
	prefs := []reminders.Preference{
		optedIn(hashAlice), optedIn(hashBob), optedIn(hashCarol),
		withItemOverride(optedIn(hashDave), reminders.PreferenceItem{ItemKey: "i1", Muted: true}),
		withItemOverride(optedIn(hashEve), reminders.PreferenceItem{ItemKey: "i1", Enabled: boolPtr(false)}),
	}
	fix.batch(testApp, []reminders.Group{group(testGroup, members...)},
		[]itemSpec{{
			key: "i1", typeID: "p_once", at: todayStage(), actor: hashCarol,
			audience: []string{hashAlice, hashCarol, hashDave, hashEve, hashLast},
		}}, prefs)
	fix.tick()
	want := map[string]reminders.Reason{
		hashBob: reminders.ReasonNotAudience, hashCarol: reminders.ReasonActorExcluded,
		hashDave: reminders.ReasonMuted, hashEve: reminders.ReasonDisabled,
	}
	for person, reason := range want {
		fix.wantFireTuple(pingTupleOf(person, "p_once", "i1", onceCadence, ""), reminders.StatusSkipped, reason)
	}
	fix.wantFireTuple(pingTupleOf(hashAlice, "p_once", "i1", onceCadence, ""), reminders.StatusSent, "")
	if got := recipients(fix.pingEnvelopes()); len(got) != 1 || got[hashAlice] != 1 {
		t.Fatalf("recipients = %v, want only alice", got)
	}
	if _, found := fix.fireByTuple(pingTupleOf(hashLast, "p_once", "i1", onceCadence, "")); found {
		t.Fatalf("a non-member audience name got a row")
	}
}

func TestPingEmptyAudienceSendsToEveryMember(t *testing.T) {
	fix := newPingFixture(t)
	members := []string{hashAlice, hashBob, hashCarol}
	fix.batch(testApp, []reminders.Group{group(testGroup, members...)},
		[]itemSpec{{key: "i1", typeID: "p_once", at: todayStage()}}, prefsFor(members))
	fix.tick()
	if got := recipients(fix.pingEnvelopes()); len(got) != 3 {
		t.Fatalf("recipients = %v", got)
	}
	for _, member := range members {
		fix.wantFireTuple(pingTupleOf(member, "p_once", "i1", onceCadence, ""), reminders.StatusSent, "")
	}
}

func TestPingOptInPausedAndDisabled(t *testing.T) {
	fix := newPingFixture(t)
	members := []string{hashAlice, hashBob, hashCarol, hashDave, hashEve}
	prefs := []reminders.Preference{
		// alice: no preference row at all.
		{PersonHash: hashBob, Enabled: false},
		{PersonHash: hashCarol, Enabled: true, Groups: []reminders.PreferenceGroup{{GroupKey: testGroup, OptedIn: false}}},
		withTypeOverride(optedIn(hashDave), reminders.PreferenceType{TypeID: "p_once", Enabled: boolPtr(false)}),
		optedIn(hashEve),
	}
	fix.batch(testApp, []reminders.Group{group(testGroup, members...)},
		[]itemSpec{
			{key: "i1", typeID: "p_once", at: todayStage()},
			{key: "i2", typeID: "p_off", at: todayStage()},
		}, prefs)
	fix.tick()
	for _, person := range []string{hashAlice, hashBob, hashCarol} {
		fix.wantFireTuple(pingTupleOf(person, "p_once", "i1", onceCadence, ""), reminders.StatusSkipped, reminders.ReasonNotOptedIn)
	}
	fix.wantFireTuple(pingTupleOf(hashDave, "p_once", "i1", onceCadence, ""), reminders.StatusSkipped, reminders.ReasonDisabled)
	fix.wantFireTuple(pingTupleOf(hashEve, "p_once", "i1", onceCadence, ""), reminders.StatusSent, "")
	fix.wantFireTuple(pingTupleOf(hashEve, "p_off", "i2", onceCadence, ""), reminders.StatusSkipped, reminders.ReasonDisabled)
	if got := recipients(fix.pingEnvelopes()); len(got) != 1 || got[hashEve] != 1 {
		t.Fatalf("recipients = %v", got)
	}
}

func TestPingPausedAppSendsNothingWhileAnotherAppSends(t *testing.T) {
	fix := newPingFixture(t)
	fix.putCatalog("app2", longPingCatalog)
	fix.store.SetAppSettings(testApp, reminders.AppSettings{Paused: true})
	for _, appID := range []string{testApp, "app2"} {
		fix.batch(appID, []reminders.Group{group(testGroup, hashAlice)},
			[]itemSpec{{key: "i1", typeID: "p_once", at: todayStage()}}, []reminders.Preference{optedIn(hashAlice)})
	}
	fix.tick()
	envelopes := fix.pingEnvelopes()
	if len(envelopes) != 1 || envelopes[0].AppID != "app2" {
		t.Fatalf("envelopes = %+v", envelopes)
	}
	row, found := fix.fireByTuple(pingTupleOf(hashAlice, "p_once", "i1", onceCadence, ""))
	if !found || row.Reason != reminders.ReasonPaused {
		t.Fatalf("paused row = %+v found = %v", row, found)
	}
}

func TestPingOverrides(t *testing.T) {
	t.Run("per-item daily on a once type sends on day +1", func(t *testing.T) {
		fix := newPingFixture(t)
		pref := withItemOverride(optedIn(hashAlice), reminders.PreferenceItem{ItemKey: "i1", Cadence: reminders.CatalogEveryDaily})
		fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
			[]itemSpec{{key: "i1", typeID: "p_once", at: utc(time.March, 9, 6, 0)}}, []reminders.Preference{pref})
		fix.setNow(utc(time.March, 9, 10, 0))
		fix.tick()
		fix.setNow(utc(time.March, 10, 10, 0))
		fix.tick()
		if fix.messages.calls() != 2 {
			t.Fatalf("calls = %d, want 2", fix.messages.calls())
		}
	})
	t.Run("per-type every 2 days sends on +2 and not +1", func(t *testing.T) {
		fix := newPingFixture(t)
		pref := withTypeOverride(optedIn(hashAlice), reminders.PreferenceType{TypeID: "p_once", Cadence: reminders.CatalogEveryNDays, CadenceDays: intPtr(2)})
		fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
			[]itemSpec{{key: "i1", typeID: "p_once", at: utc(time.March, 8, 6, 0)}}, []reminders.Preference{pref})
		for _, step := range []struct{ day, want int }{{8, 1}, {9, 1}, {10, 2}} {
			fix.setNow(utc(time.March, step.day, 10, 0))
			fix.tick()
			if fix.messages.calls() != step.want {
				t.Fatalf("day %d calls = %d, want %d", step.day, fix.messages.calls(), step.want)
			}
		}
	})
	t.Run("a mismatched item override changes nothing", func(t *testing.T) {
		fix := newDigestPingFixture(t)
		pref := withItemOverride(withItemOverride(optedIn(hashAlice),
			reminders.PreferenceItem{ItemKey: "d1", Cadence: reminders.CatalogEveryDaily}),
			reminders.PreferenceItem{ItemKey: "ghost", Cadence: reminders.CatalogEveryDaily})
		fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
			[]itemSpec{{key: "i1", typeID: "p_once", at: utc(time.March, 9, 6, 0)}, {key: "d1", typeID: "dg", at: utc(time.March, 9, 6, 0)}},
			[]reminders.Preference{pref})
		fix.setNow(utc(time.March, 9, 10, 0))
		fix.tick()
		fix.setNow(utc(time.March, 10, 10, 0))
		fix.tick()
		pings := 0
		for _, envelope := range fix.pingEnvelopes() {
			if strings.Contains(string(envelope.Payload), `"kind":"ping"`) {
				pings++
			}
		}
		if pings != 1 {
			t.Fatalf("pings = %d, want 1 (the once cadence)", pings)
		}
	})
}

func TestPingNoZoneWritesNothingAndLogsOnce(t *testing.T) {
	fix := newPingFixture(t)
	noZone := reminders.Group{Key: testGroup, Label: "Home", Members: []string{hashAlice}}
	otherNoZone := reminders.Group{Key: "g2", Label: "Work", Members: []string{hashBob}}
	fix.batch(testApp, []reminders.Group{noZone, otherNoZone},
		[]itemSpec{
			{key: "i1", typeID: "p_once", at: todayStage()},
			{key: "i2", typeID: "p_once", group: "g2", at: todayStage()},
		}, []reminders.Preference{optedIn(hashAlice), optedIn(hashBob)})
	for range 3 {
		fix.tick()
		fix.clock.Advance(time.Minute)
	}
	if fix.countFires(testApp) != 0 || fix.messages.calls() != 0 {
		t.Fatalf("fires = %d calls = %d, want none", fix.countFires(testApp), fix.messages.calls())
	}
	if fix.countLogs("step=ping_no_zone") != 2 {
		t.Fatalf("ping_no_zone logs = %d, want 2: %s", fix.countLogs("step=ping_no_zone"), fix.logs.String())
	}
}

func TestPingMixedGroupsAndZoneLater(t *testing.T) {
	fix := newPingFixture(t)
	zoned := reminders.Group{Key: testGroup, Label: "Home", TimeZone: "UTC", Members: []string{hashAlice}}
	zoneless := reminders.Group{Key: "g2", Label: "Work", Members: []string{hashAlice}}
	fix.batch(testApp, []reminders.Group{zoned, zoneless},
		[]itemSpec{
			{key: "i1", typeID: "p_once", at: todayStage()},
			{key: "i2", typeID: "p_once", group: "g2", at: todayStage()},
		}, []reminders.Preference{optedIn(hashAlice)})
	for range 3 {
		fix.tick()
		fix.clock.Advance(time.Minute)
	}
	if fix.messages.calls() != 1 || fix.countLogs("step=ping_no_zone") != 1 || fix.countLogs("group=g2") != 1 {
		t.Fatalf("calls = %d logs = %s", fix.messages.calls(), fix.logs.String())
	}
	// A zone arriving later: the zone-less group's item sends once at its real slot.
	fix.batch(testApp, nil, nil, []reminders.Preference{withZone(optedIn(hashAlice), "UTC")})
	fix.tick()
	if fix.messages.calls() != 2 {
		t.Fatalf("calls = %d after the zone arrived, want 2", fix.messages.calls())
	}
	// Losing it again logs once more.
	fix.batch(testApp, nil, []itemSpec{{key: "i3", typeID: "p_once", group: "g2", at: todayStage()}}, []reminders.Preference{optedIn(hashAlice)})
	fix.tick()
	fix.tick()
	if fix.countLogs("step=ping_no_zone") != 2 {
		t.Fatalf("ping_no_zone logs = %d, want 2", fix.countLogs("step=ping_no_zone"))
	}
}

func TestPingLateZoneUsesRealLocalAnchor(t *testing.T) {
	fix := newPingFixture(t)
	zoneless := reminders.Group{Key: testGroup, Label: "Home", Members: []string{hashAlice}}
	// 06:00 UTC: a UTC anchor slot (08:00 UTC) is older than 3 h at 00:30 UTC.
	fix.batch(testApp, []reminders.Group{zoneless},
		[]itemSpec{{key: "i1", typeID: "p_once", at: utc(time.March, 9, 6, 0)}}, []reminders.Preference{optedIn(hashAlice)})
	fix.setNow(utc(time.March, 10, 0, 30))
	fix.tick()
	if fix.countFires(testApp) != 0 {
		t.Fatalf("a zone-less ping wrote a row")
	}
	fix.batch(testApp, nil, nil, []reminders.Preference{withZone(optedIn(hashAlice), "Asia/Tokyo")})
	fix.tick()
	// Tokyo: stage 15:00 local on 03-09, anchor 03-10 08:00 JST = 23:00 UTC, 1.5 h old.
	if fix.messages.calls() != 1 {
		t.Fatalf("calls = %d, want 1", fix.messages.calls())
	}
	row := fix.wantFireTuple(pingTupleOf(hashAlice, "p_once", "i1", onceCadence, ""), reminders.StatusSent, "")
	if !row.SlotAt.Equal(utc(time.March, 9, 23, 0)) || row.Zone != "Asia/Tokyo" {
		t.Fatalf("row slot = %v zone = %q", row.SlotAt, row.Zone)
	}
}

func TestPingDedupeSets(t *testing.T) {
	t.Run("New allocates every set", func(t *testing.T) {
		fix := newFixture(t)
		if fix.engine.pingZoneWait == nil || fix.engine.weekdayWarned == nil || fix.engine.cadenceWaited == nil {
			t.Fatalf("a dedupe set is nil")
		}
	})
	t.Run("a west-of-UTC date survives UTC midnight", func(t *testing.T) {
		fix := newPingFixture(t)
		honolulu := reminders.Group{Key: testGroup, Label: "Home", TimeZone: "Pacific/Honolulu", Members: []string{hashAlice}}
		fix.batch(testApp, []reminders.Group{honolulu},
			[]itemSpec{{key: "i1", typeID: "p_n3", at: utc(time.March, 1, 0, 0)}},
			[]reminders.Preference{withSlot(optedIn(hashAlice), 720)})
		// 12:00 HST = 22:00 UTC. Local date 03-09 is not a fire date (anchor 03-01, every 3).
		fix.setNow(utc(time.March, 9, 23, 0))
		fix.tick()
		fix.setNow(utc(time.March, 10, 0, 30))
		fix.tick()
		if fix.countLogs("step=cadence_wait") != 1 || len(fix.engine.cadenceWaited) != 1 {
			t.Fatalf("cadence waits = %d entries = %d: %s", fix.countLogs("step=cadence_wait"), len(fix.engine.cadenceWaited), fix.logs.String())
		}
	})
	t.Run("old entries and unlisted apps are dropped", func(t *testing.T) {
		fix := newPingFixture(t)
		engine := fix.engine
		engine.cadenceWaited[cadenceWaitKey{app: testApp, date: "2026-03-07"}] = struct{}{}
		engine.cadenceWaited[cadenceWaitKey{app: testApp, date: "2026-03-08"}] = struct{}{}
		engine.cadenceWaited[cadenceWaitKey{app: "gone_app", date: "2026-03-10"}] = struct{}{}
		engine.pingZoneWait[zoneWaitKey{app: "gone_app"}] = struct{}{}
		engine.warnInvalidWeekday("gone_app", hashAlice, 9)
		engine.warnInvalidWeekday("gone_app", hashAlice, 9)
		if fix.countLogs("step=weekday") != 1 {
			t.Fatalf("weekday warn logged %d times, want once", fix.countLogs("step=weekday"))
		}
		fix.tick()
		// now - 2 days = 03-08: 03-07 is older and dropped, 03-08 is kept.
		if _, ok := engine.cadenceWaited[cadenceWaitKey{app: testApp, date: "2026-03-07"}]; ok {
			t.Fatalf("an entry older than now - 2 days survived")
		}
		if _, ok := engine.cadenceWaited[cadenceWaitKey{app: testApp, date: "2026-03-08"}]; !ok {
			t.Fatalf("a live entry was dropped")
		}
		if len(engine.pingZoneWait) != 0 || len(engine.weekdayWarned) != 0 || len(engine.cadenceWaited) != 1 {
			t.Fatalf("unlisted app entries remain: %v %v %v", engine.pingZoneWait, engine.weekdayWarned, engine.cadenceWaited)
		}
	})
}

func TestPingEndOfSeriesAndUnlistedStages(t *testing.T) {
	fix := newPingFixture(t)
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{
			{key: "done", typeID: "p_multi", stages: stagesAt("overdue", utc(time.March, 9, 6, 0), reminders.Stage{Name: "closed", At: utc(time.March, 10, 6, 0)})},
			{key: "live", typeID: "p_multi", at: utc(time.March, 9, 6, 0)},
			{key: "waiting", typeID: "p_multi", stages: stagesAt("due_soon", utc(time.March, 9, 6, 0), reminders.Stage{Name: "overdue", At: utc(time.March, 12, 6, 0)})},
		}, []reminders.Preference{optedIn(hashAlice)})
	// The catalog now lists only overdue: closed and due_soon are unlisted stages.
	fix.putCatalog(testApp, strings.Replace(longPingCatalog, `"stages":["due_soon","overdue","closed"]`, `"stages":["overdue"]`, 1))
	fix.tick()
	for _, envelope := range fix.pingEnvelopes() {
		if !strings.Contains(string(envelope.Payload), `"item":"live"`) {
			t.Fatalf("unexpected envelope %s", envelope.Payload)
		}
	}
	for _, key := range []string{"done", "waiting"} {
		for _, bucket := range []string{"2026-03-09", "2026-03-10"} {
			if _, found := fix.fireByTuple(PingTuple(testApp, personTarget(hashAlice), testGroup, "p_multi", key, "overdue", 0, dailyCadence, bucket)); found {
				t.Fatalf("%s has a row", key)
			}
		}
	}
	if fix.messages.calls() != 1 || fix.countLogs("level=WARN") != 0 || fix.countLogs("cadence wait") != 0 {
		t.Fatalf("calls = %d logs = %s", fix.messages.calls(), fix.logs.String())
	}
}

func TestPingExpiry(t *testing.T) {
	short := strings.ReplaceAll(pingCatalogDoc, `"kind":"ping",`, `"kind":"ping","expires_after_seconds":172800,`)
	fix := newFixture(t)
	fix.putCatalog(testApp, short)
	members := []string{hashAlice, hashBob}
	fix.batch(testApp, []reminders.Group{group(testGroup, members...)},
		[]itemSpec{
			{key: "old", typeID: "p_daily", at: utc(time.March, 8, 6, 0)},
			{key: "fresh", typeID: "p_daily", at: utc(time.March, 9, 6, 0), audience: []string{hashAlice, hashLast}},
		}, prefsFor(members))
	fix.tick()
	for _, envelope := range fix.pingEnvelopes() {
		if strings.Contains(string(envelope.Payload), `"item":"old"`) {
			t.Fatalf("an expired item pinged: %s", envelope.Payload)
		}
	}
	if got := recipients(fix.pingEnvelopes()); len(got) != 1 || got[hashAlice] != 1 {
		t.Fatalf("recipients = %v", got)
	}
	if _, found := fix.fireByTuple(pingTupleOf(hashLast, "p_daily", "fresh", dailyCadence, "2026-03-10")); found {
		t.Fatalf("a non-member audience name got a row")
	}
	// fresh expires 03-11 06:00, so the 03-11 slot sends nothing.
	calls := fix.messages.calls()
	fix.setNow(utc(time.March, 11, 10, 0))
	fix.tick()
	if fix.messages.calls() != calls {
		t.Fatalf("a ping went out after expiry")
	}
}

func TestPingFailurePaths(t *testing.T) {
	t.Run("missing template", func(t *testing.T) {
		// p_bad's body is {overdue}, blank for an item that has no overdue stage yet.
		fix := newPingFixture(t)
		fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
			[]itemSpec{{key: "i1", typeID: "p_bad", stages: stagesAt("due_soon", todayStage())}},
			[]reminders.Preference{optedIn(hashAlice)})
		counts := fix.tick()
		row := fix.wantFireTuple(PingTuple(testApp, personTarget(hashAlice), testGroup, "p_bad", "i1", "due_soon", 0, onceCadence, ""), reminders.StatusFailed, reminders.ReasonMissingTemplate)
		if counts.Failed != 1 || fix.messages.calls() != 0 || row.Key.ItemKey != "i1" || row.Key.GroupKey != testGroup {
			t.Fatalf("counts = %+v calls = %d row = %+v", counts, fix.messages.calls(), row)
		}
	})
	t.Run("submit retry keeps the item key", func(t *testing.T) {
		fix := newPingFixture(t)
		fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
			[]itemSpec{{key: "i1", typeID: "p_once", at: todayStage()}}, []reminders.Preference{optedIn(hashAlice)})
		fix.messages.script = func(call int, _ message.Envelope) (message.SubmitOutcome, error) {
			if call == 1 {
				return message.SubmitOutcome{}, errors.New("boom")
			}
			return message.SubmitOutcome{}, nil
		}
		fix.tick()
		fix.wantFireTuple(pingTupleOf(hashAlice, "p_once", "i1", onceCadence, ""), reminders.StatusFailed, reminders.ReasonSendFailed)
		fix.clock.Advance(10 * time.Minute)
		fix.tick()
		row := fix.wantFireTuple(pingTupleOf(hashAlice, "p_once", "i1", onceCadence, ""), reminders.StatusSent, "")
		if row.Attempts != 1 || row.Key.ItemKey != "i1" || fix.countFires(testApp) != 1 {
			t.Fatalf("row = %+v fires = %d", row, fix.countFires(testApp))
		}
	})
}

func TestPingAcrossDST(t *testing.T) {
	newYork := reminders.Group{Key: testGroup, Label: "Home", TimeZone: "America/New_York", Members: []string{hashAlice}}
	run := func(t *testing.T, typeID string, stage time.Time, slot int, ticks []time.Time, wantSends int) *fixture {
		t.Helper()
		fix := newPingFixture(t)
		fix.batch(testApp, []reminders.Group{newYork},
			[]itemSpec{{key: "i1", typeID: typeID, at: stage}}, []reminders.Preference{withSlot(optedIn(hashAlice), slot)})
		for _, at := range ticks {
			fix.setNow(at)
			fix.tick()
			fix.setNow(at.Add(10 * time.Minute))
			fix.tick()
		}
		if fix.messages.calls() != wantSends {
			t.Fatalf("sends = %d, want %d: %s", fix.messages.calls(), wantSends, fix.logs.String())
		}
		return fix
	}
	wantSlot := func(t *testing.T, fix *fixture, bucket string, want time.Time) {
		t.Helper()
		row := fix.wantFireTuple(pingTupleOf(hashAlice, "p_daily", "i1", dailyCadence, bucket), reminders.StatusSent, "")
		if !row.SlotAt.Equal(want) {
			t.Fatalf("slot for %s = %v, want %v", bucket, row.SlotAt, want)
		}
	}
	t.Run("spring-forward gap, daily", func(t *testing.T) {
		// 02:30 local does not exist on 03-08; the slot is the 03:00 EDT transition.
		fix := run(t, "p_daily", utc(time.March, 6, 0, 0), 150, []time.Time{
			utc(time.March, 6, 8, 30), utc(time.March, 7, 8, 30), utc(time.March, 8, 8, 30),
			utc(time.March, 9, 7, 30), utc(time.March, 10, 7, 30),
		}, 5)
		wantSlot(t, fix, "2026-03-08", utc(time.March, 8, 7, 0))
	})
	t.Run("fall-back overlap, daily", func(t *testing.T) {
		// 01:30 happens twice on 11-01; the earlier (EDT) occurrence is the slot.
		fix := run(t, "p_daily", utc(time.October, 30, 12, 0), 90, []time.Time{
			utc(time.October, 31, 6, 30), utc(time.November, 1, 6, 30), utc(time.November, 2, 7, 30),
		}, 3)
		wantSlot(t, fix, "2026-11-01", utc(time.November, 1, 5, 30))
	})
	t.Run("weekly across the transition week", func(t *testing.T) {
		var ticks []time.Time
		for day := 0; day < 16; day++ {
			ticks = append(ticks, utc(time.February, 28, 14, 0).AddDate(0, 0, day))
		}
		_ = run(t, "p_weekly", utc(time.March, 1, 0, 0), 480, ticks, 3)
	})
}

func TestNextPingFireDate(t *testing.T) {
	const anchor = "2026-03-01"
	const slotMinute = 480
	expires := utc(time.March, 31, 0, 0)
	daily := reminders.Cadence{Every: reminders.CatalogEveryDaily}
	everyThree := reminders.Cadence{Every: reminders.CatalogEveryNDays, Days: 3}
	weekly := reminders.Cadence{Every: reminders.CatalogEveryWeekly}
	cases := []struct {
		name    string
		cadence reminders.Cadence
		date    string
		expires time.Time
		want    string
		wantOK  bool
	}{
		{"daily on anchor", daily, "2026-03-01", expires, "2026-03-02", true},
		{"daily mid-cycle", daily, "2026-03-10", expires, "2026-03-11", true},
		{"every 3 days on a fire date", everyThree, "2026-03-04", expires, "2026-03-07", true},
		{"every 3 days between fire dates", everyThree, "2026-03-02", expires, "2026-03-04", true},
		{"every 3 days one before fire date", everyThree, "2026-03-03", expires, "2026-03-04", true},
		{"weekly on anchor", weekly, "2026-03-01", expires, "2026-03-08", true},
		{"weekly mid-cycle", weekly, "2026-03-03", expires, "2026-03-08", true},
		{"weekly on a fire date", weekly, "2026-03-08", expires, "2026-03-15", true},
		{"next slot just before expiry", daily, "2026-03-29", utc(time.March, 30, 8, 1), "2026-03-30", true},
		{"next slot equals expiry", daily, "2026-03-29", utc(time.March, 30, 8, 0), "", false},
		{"next slot after expiry", daily, "2026-03-30", expires, "", false},
		{"every_n_days with days below 1", reminders.Cadence{Every: reminders.CatalogEveryNDays}, "2026-03-02", expires, "", false},
		{"once", reminders.Cadence{Every: reminders.CatalogEveryOnce}, "2026-03-02", expires, "", false},
		{"unknown cadence", reminders.Cadence{Every: "monthly"}, "2026-03-02", expires, "", false},
		{"date before anchor", daily, "2026-02-28", expires, "", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := nextPingFireDate(tc.cadence, anchor, tc.date, tc.expires, slotMinute, time.UTC)
			if got != tc.want || ok != tc.wantOK {
				t.Fatalf("got (%q, %v), want (%q, %v)", got, ok, tc.want, tc.wantOK)
			}
		})
	}
}
