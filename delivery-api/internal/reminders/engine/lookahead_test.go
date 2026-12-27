package engine

import (
	"context"
	"encoding/json"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
)

// lookaheadCatalogWith is the ping fixture catalog (no "la" type) plus one
// lookahead type of the given JSON fields, so a test's ledger holds rows for
// that one lookahead type only.
func lookaheadCatalogWith(typeFields string) string {
	cut := strings.Index(longPingLookaheadCatalog, ",\n{\"id\":\"la\"")
	return longPingLookaheadCatalog[:cut] + ",\n{" + typeFields + "}]}"
}

const (
	laDefaultFields = `"kind":"lookahead","stages":["overdue"],"lookahead_days":7,"defaults":{"enabled":true},"templates":{"title":"{count} coming up in {group}","body":"{list}{more}"}`
	// laExpiringFields expires an hour after the item's last stage.
	laExpiringFields = `"id":"la","kind":"lookahead","stages":["overdue"],"lookahead_days":7,"expires_after_seconds":3600,"defaults":{"enabled":true},"templates":{"title":"{count} coming up in {group}","body":"{list}{more}"}`
)

// mondayNow is Monday 2026-03-09 10:00 UTC: the default 08:00 slot is due.
func mondayNow() time.Time { return utc(time.March, 9, 10, 0) }

// newLookaheadFixture has the one lookahead type "la" (7 lookahead days, the default expiry).
func newLookaheadFixture(t *testing.T) *fixture {
	t.Helper()
	return newLookaheadFixtureWith(t, `"id":"la",`+laDefaultFields)
}

func newLookaheadFixtureWith(t *testing.T, typeFields string) *fixture {
	t.Helper()
	fix := newFixture(t)
	fix.putCatalog(testApp, lookaheadCatalogWith(typeFields))
	fix.setNow(mondayNow())
	return fix
}

func lookaheadTupleOf(person, week string) string {
	return LookaheadTuple(testApp, personTarget(person), testGroup, "la", week)
}

func (fix *fixture) bodyOf(hash string) string {
	fix.t.Helper()
	return fix.envelopeFor(hash).Display.Body
}

func TestLookaheadWeekday(t *testing.T) {
	week := ISOWeek("2026-03-09")
	t.Run("weekday 3 sends on Wednesday only", func(t *testing.T) {
		fix := newLookaheadFixture(t)
		fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
			[]itemSpec{{key: "i1", typeID: "la", at: utc(time.March, 12, 9, 0)}},
			[]reminders.Preference{withWeekday(optedIn(hashAlice), 3)})
		for _, step := range []struct {
			now   time.Time
			calls int
		}{
			{utc(time.March, 9, 10, 0), 0},  // Monday
			{utc(time.March, 10, 10, 0), 0}, // Tuesday
			{utc(time.March, 11, 10, 0), 1}, // Wednesday
			{utc(time.March, 11, 10, 30), 1},
			{utc(time.March, 12, 10, 0), 1}, // Thursday
		} {
			fix.setNow(step.now)
			fix.tick()
			// No row either on the other days: every row here is a sent one.
			if fix.messages.calls() != step.calls || fix.countFires(testApp) != step.calls {
				t.Fatalf("at %s calls = %d fires = %d, want %d", step.now, fix.messages.calls(), fix.countFires(testApp), step.calls)
			}
		}
		fix.wantFireTuple(lookaheadTupleOf(hashAlice, ISOWeek("2026-03-11")), reminders.StatusSent, "")
	})
	t.Run("nil weekday sends on Monday", func(t *testing.T) {
		fix := newLookaheadFixture(t)
		fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
			[]itemSpec{{key: "i1", typeID: "la", at: utc(time.March, 12, 9, 0)}},
			[]reminders.Preference{optedIn(hashAlice)})
		fix.tick()
		if fix.messages.calls() != 1 {
			t.Fatalf("calls = %d", fix.messages.calls())
		}
		fix.wantFireTuple(lookaheadTupleOf(hashAlice, week), reminders.StatusSent, "")
	})
	t.Run("Auckland local Monday is UTC Sunday", func(t *testing.T) {
		fix := newLookaheadFixture(t)
		fix.setNow(utc(time.March, 8, 20, 0)) // Monday 09:00 NZDT
		fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
			[]itemSpec{{key: "i1", typeID: "la", at: utc(time.March, 9, 12, 0)}},
			[]reminders.Preference{withZone(optedIn(hashAlice), "Pacific/Auckland")})
		fix.tick()
		if fix.messages.calls() != 1 {
			t.Fatalf("calls = %d", fix.messages.calls())
		}
		row := fix.wantFireTuple(lookaheadTupleOf(hashAlice, week), reminders.StatusSent, "")
		if !row.SlotAt.Equal(utc(time.March, 8, 19, 0)) || row.Zone != "Pacific/Auckland" {
			t.Fatalf("slot/zone = %v %q", row.SlotAt, row.Zone)
		}
		// One per ISO week: the same week sends nothing more, even a day on.
		fix.setNow(utc(time.March, 8, 21, 0))
		fix.tick()
		fix.setNow(utc(time.March, 9, 20, 0))
		fix.tick()
		if fix.messages.calls() != 1 || fix.countFires(testApp) != 1 {
			t.Fatalf("calls = %d fires = %d, want 1 and 1", fix.messages.calls(), fix.countFires(testApp))
		}
	})
}

func TestLookaheadWindowAndOrder(t *testing.T) {
	// "closed" is a stage of the type while the items are pushed, then the catalog
	// narrows to "overdue" (the same swap the orphan tests use).
	fix := newLookaheadFixtureWith(t, `"id":"la","kind":"lookahead","stages":["overdue","closed"],"lookahead_days":7,"defaults":{"enabled":true},"templates":{"title":"{count} coming up in {group}","body":"{list}{more}"}`)
	slot := utc(time.March, 9, 8, 0)
	end := utc(time.March, 16, 8, 0)
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{
			{key: "z", typeID: "la", at: utc(time.March, 11, 9, 0)},
			{key: "b", typeID: "la", at: utc(time.March, 12, 9, 0)},
			{key: "a", typeID: "la", at: utc(time.March, 12, 9, 0)},
			{key: "end", typeID: "la", at: end},
			{key: "at_slot", typeID: "la", at: slot},
			{key: "past", typeID: "la", at: slot.Add(-time.Hour)},
			{key: "far", typeID: "la", at: end.Add(time.Second)},
			{key: "unlisted", typeID: "la", stages: stagesAt("overdue", slot.Add(-24*time.Hour),
				reminders.Stage{Name: "closed", At: utc(time.March, 10, 9, 0)})},
		},
		[]reminders.Preference{optedIn(hashAlice)})
	fix.putCatalog(testApp, lookaheadCatalogWith(`"id":"la",`+laDefaultFields))
	fix.tick()
	envelope := fix.envelopeFor(hashAlice)
	if envelope.Display.Body != "- z\n- a\n- b\n- end" || envelope.Display.Title != "4 coming up in Home" {
		t.Fatalf("display = %+v", envelope.Display)
	}
}

func TestLookaheadEmptyAndExpired(t *testing.T) {
	t.Run("empty window", func(t *testing.T) {
		fix := newLookaheadFixture(t)
		fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
			[]itemSpec{{key: "far", typeID: "la", at: utc(time.March, 30, 9, 0)}},
			[]reminders.Preference{optedIn(hashAlice)})
		fix.tick()
		fix.wantFireTuple(lookaheadTupleOf(hashAlice, ISOWeek("2026-03-09")), reminders.StatusSkipped, reminders.ReasonEmpty)
		if fix.messages.calls() != 0 {
			t.Fatalf("calls = %d", fix.messages.calls())
		}
	})
	t.Run("expired item is not listed", func(t *testing.T) {
		fix := newLookaheadFixtureWith(t, laExpiringFields)
		// The type expires an hour after its last stage: 08:30 + 1 h is before 10:00.
		fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
			[]itemSpec{
				{key: "gone", typeID: "la", at: utc(time.March, 9, 8, 30)},
				{key: "live", typeID: "la", at: utc(time.March, 9, 9, 30)},
			},
			[]reminders.Preference{optedIn(hashAlice)})
		fix.tick()
		if body := fix.bodyOf(hashAlice); body != "- live" {
			t.Fatalf("body = %q", body)
		}
	})
}

func TestLookaheadPerGroupKeysAndOptOut(t *testing.T) {
	fix := newLookaheadFixture(t)
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice), group("g2", hashAlice)},
		[]itemSpec{
			{key: "i1", typeID: "la", at: utc(time.March, 11, 9, 0)},
			{key: "i2", typeID: "la", group: "g2", at: utc(time.March, 11, 9, 0)},
		},
		[]reminders.Preference{{PersonHash: hashAlice, Enabled: true, Groups: []reminders.PreferenceGroup{{GroupKey: "g2", OptedIn: false}}}})
	fix.tick()
	week := ISOWeek("2026-03-09")
	sent := fix.wantFireTuple(lookaheadTupleOf(hashAlice, week), reminders.StatusSent, "")
	other := fix.wantFireTuple(LookaheadTuple(testApp, personTarget(hashAlice), "g2", "la", week), reminders.StatusSkipped, reminders.ReasonNotOptedIn)
	if sent.Key.GroupKey != testGroup || other.Key.GroupKey != "g2" || sent.PeriodKey == other.PeriodKey || fix.messages.calls() != 1 {
		t.Fatalf("sent = %+v other = %+v calls = %d", sent.Key, other.Key, fix.messages.calls())
	}

	// With both groups opted in each gets its own lookahead.
	both := newLookaheadFixture(t)
	both.batch(testApp, []reminders.Group{group(testGroup, hashAlice), group("g2", hashAlice)},
		[]itemSpec{
			{key: "i1", typeID: "la", at: utc(time.March, 11, 9, 0)},
			{key: "i2", typeID: "la", group: "g2", at: utc(time.March, 11, 9, 0)},
		},
		[]reminders.Preference{optedIn(hashAlice)})
	both.tick()
	if both.messages.calls() != 2 {
		t.Fatalf("calls = %d, want one per group", both.messages.calls())
	}
}

func TestLookaheadPairedContentAndEnvelope(t *testing.T) {
	fix := newLookaheadFixture(t)
	stage := utc(time.March, 11, 9, 0)
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice, hashBob)},
		[]itemSpec{
			{key: "i1", typeID: "la", at: stage, audience: []string{hashBob}},
			{key: "i2", typeID: "la", at: stage, actor: hashAlice},
			{key: "i3", typeID: "la", at: stage},
			{key: "i4", typeID: "la", at: stage},
		},
		[]reminders.Preference{
			withItemOverride(optedIn(hashAlice), reminders.PreferenceItem{ItemKey: "i3", Muted: true}),
			optedIn(hashBob),
		})
	fix.tick()
	if body := fix.bodyOf(hashAlice); body != "- i4" {
		t.Fatalf("alice body = %q, want only i4", body)
	}
	if body := fix.bodyOf(hashBob); body != "- i1\n- i2\n- i3\n- i4" {
		t.Fatalf("bob body = %q", body)
	}
	// No per-item row for lookahead: one row per person.
	if fix.countFires(testApp) != 2 {
		t.Fatalf("fires = %d, want 2", fix.countFires(testApp))
	}
	envelope := fix.envelopeFor(hashAlice)
	var payload digestPayload
	if err := json.Unmarshal(envelope.Payload, &payload); err != nil {
		t.Fatal(err)
	}
	if payload.Reminder != (digestPayloadBody{Kind: "lookahead", Type: "la", Group: testGroup, Count: 1}) {
		t.Fatalf("payload = %+v", payload)
	}
	if envelope.Display.URL != "" {
		t.Fatalf("url = %q", envelope.Display.URL)
	}
	if fix.hasCursor(hashAlice, "la", testGroup) {
		t.Fatal("lookahead created a digest cursor")
	}
	row := fix.wantFireTuple(lookaheadTupleOf(hashAlice, ISOWeek("2026-03-09")), reminders.StatusSent, "")
	if row.Key.ItemKey != "" || envelope.IdempotencyKey != row.PeriodKey {
		t.Fatalf("row = %+v", row)
	}
}

func TestLookaheadGateAndFailurePaths(t *testing.T) {
	week := ISOWeek("2026-03-09")
	item := []itemSpec{{key: "i1", typeID: "la", at: utc(time.March, 11, 9, 0)}}
	const offFields = `"id":"la","kind":"lookahead","stages":["overdue"],"lookahead_days":7,"defaults":{"enabled":false},"templates":{"title":"{count} coming up in {group}","body":"{list}{more}"}`
	const badFields = `"id":"la","kind":"lookahead","stages":["overdue"],"lookahead_days":7,"defaults":{"enabled":true},"templates":{"title":"{count} coming up in {group}","body":"{more}"}`
	cases := []struct {
		name   string
		fields string
		setup  func(fix *fixture)
		prefs  []reminders.Preference
		status reminders.Status
		reason reminders.Reason
	}{
		{name: "paused", fields: `"id":"la",` + laDefaultFields, setup: func(fix *fixture) {
			fix.store.SetAppSettings(testApp, reminders.AppSettings{Paused: true})
		}, status: reminders.StatusSkipped, reason: reminders.ReasonPaused},
		{name: "stale", fields: `"id":"la",` + laDefaultFields, setup: func(fix *fixture) {
			fix.setNow(utc(time.March, 9, 12, 30))
		}, status: reminders.StatusSkipped, reason: reminders.ReasonStale},
		{name: "disabled by default", fields: offFields, status: reminders.StatusSkipped, reason: reminders.ReasonDisabled},
		{name: "disabled by override", fields: `"id":"la",` + laDefaultFields, prefs: []reminders.Preference{
			withTypeOverride(optedIn(hashAlice), reminders.PreferenceType{TypeID: "la", Enabled: new(bool)}),
		}, status: reminders.StatusSkipped, reason: reminders.ReasonDisabled},
		{name: "missing template", fields: badFields, status: reminders.StatusFailed, reason: reminders.ReasonMissingTemplate},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			fix := newLookaheadFixtureWith(t, testCase.fields)
			prefs := testCase.prefs
			if prefs == nil {
				prefs = []reminders.Preference{optedIn(hashAlice)}
			}
			fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)}, item, prefs)
			if testCase.setup != nil {
				testCase.setup(fix)
			}
			fix.tick()
			fix.wantFireTuple(lookaheadTupleOf(hashAlice, week), testCase.status, testCase.reason)
			if fix.messages.calls() != 0 {
				t.Fatalf("calls = %d", fix.messages.calls())
			}
		})
	}

	t.Run("no preference row and nil weekday", func(t *testing.T) {
		fix := newLookaheadFixture(t)
		fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice, hashBob)}, item,
			[]reminders.Preference{{PersonHash: hashBob}})
		fix.tick()
		fix.wantFireTuple(lookaheadTupleOf(hashAlice, week), reminders.StatusSkipped, reminders.ReasonNotOptedIn)
		fix.wantFireTuple(lookaheadTupleOf(hashBob, week), reminders.StatusSkipped, reminders.ReasonNotOptedIn)
		if fix.messages.calls() != 0 {
			t.Fatalf("calls = %d", fix.messages.calls())
		}
	})

	t.Run("over cap shared with pings in E12 order", func(t *testing.T) {
		fix := newLookaheadFixture(t)
		capOne := 1
		fix.store.SetAppSettings(testApp, reminders.AppSettings{SendCapOverride: &capOne})
		fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
			[]itemSpec{
				{key: "i1", typeID: "la", at: utc(time.March, 11, 9, 0)},
				{key: "pi", typeID: "p_once", at: utc(time.March, 9, 7, 0)},
			},
			[]reminders.Preference{optedIn(hashAlice)})
		fix.tick()
		fix.wantFireTuple(lookaheadTupleOf(hashAlice, week), reminders.StatusSent, "")
		fix.wantFireTuple(pingTupleOf(hashAlice, "p_once", "pi", onceCadence, ""), reminders.StatusFailed, reminders.ReasonOverCap)
		if fix.messages.calls() != 1 {
			t.Fatalf("calls = %d, want 1", fix.messages.calls())
		}
	})

	t.Run("a lookahead beyond the cap writes over_cap", func(t *testing.T) {
		fix := newLookaheadFixture(t)
		capOne := 1
		fix.store.SetAppSettings(testApp, reminders.AppSettings{SendCapOverride: &capOne})
		fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice, hashBob)}, item,
			[]reminders.Preference{optedIn(hashAlice), optedIn(hashBob)})
		fix.tick()
		fix.wantFireTuple(lookaheadTupleOf(hashAlice, week), reminders.StatusSent, "")
		fix.wantFireTuple(lookaheadTupleOf(hashBob, week), reminders.StatusFailed, reminders.ReasonOverCap)
		if fix.messages.calls() != 1 {
			t.Fatalf("calls = %d, want 1", fix.messages.calls())
		}
	})
}

// weekdayBreakingStore presents one person's preference with weekday 9, a value
// the DB CHECK refuses.
type weekdayBreakingStore struct {
	reminders.Store
	person string
}

func (store *weekdayBreakingStore) LoadAppState(ctx context.Context, appID string, now time.Time) (reminders.AppState, error) {
	state, err := store.Store.LoadAppState(ctx, appID, now)
	if pref, found := state.Preferences[store.person]; found {
		invalid := 9
		pref.Weekday = &invalid
		state.Preferences[store.person] = pref
	}
	return state, err
}

func TestLookaheadInvalidWeekday(t *testing.T) {
	fix := newLookaheadFixture(t)
	fix.batch(testApp, []reminders.Group{zoneless(hashBob)},
		[]itemSpec{{key: "i1", typeID: "la", at: utc(time.March, 11, 9, 0)}},
		[]reminders.Preference{optedIn(hashBob)})
	week := ISOWeek("2026-03-09")
	// Bob has no zone, so a first tick writes his UTC-keyed missing_timezone row.
	// Alice joins afterwards, so her send can only come from the wrapped engine.
	fix.tick()
	fix.batch(testApp, []reminders.Group{zoneless(hashAlice, hashBob)}, nil,
		[]reminders.Preference{withZone(optedIn(hashAlice), "UTC")})
	bobRow := fix.wantFireTuple(lookaheadTupleOf(hashBob, week), reminders.StatusFailed, reminders.ReasonMissingTimezone)
	fix.batch(testApp, nil, nil, []reminders.Preference{withZone(optedIn(hashBob), "Europe/London")})

	engine, err := New(Config{
		Store: &weekdayBreakingStore{Store: fix.store, person: hashBob}, Messages: fix.messages, Now: fix.clock.Now,
		Logger: slog.New(slog.NewTextHandler(fix.logs, nil)),
	})
	if err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if _, err := engine.Tick(context.Background()); err != nil {
			t.Fatal(err)
		}
		fix.clock.Advance(time.Minute)
	}
	if fix.countLogs("step=weekday") != 1 {
		t.Fatalf("weekday warnings = %d, want 1; logs:\n%s", fix.countLogs("step=weekday"), fix.logs.String())
	}
	// Alice still sent; bob's row is not rekeyed (an invalid weekday never matches) and nothing sent.
	// No candidate and no new row for bob: his one row plus alice's sent one.
	if fix.messages.calls() != 1 || fix.envelopeFor(hashAlice).ToRecipient != hashAlice || fix.countFires(testApp) != 2 {
		t.Fatalf("calls = %d fires = %d", fix.messages.calls(), fix.countFires(testApp))
	}
	again := fix.wantFireTuple(lookaheadTupleOf(hashBob, week), reminders.StatusFailed, reminders.ReasonMissingTimezone)
	if again.ID != bobRow.ID || !again.UTCKeyed {
		t.Fatalf("row = %+v, want the same UTC-keyed row", again)
	}
}

func TestLookaheadRekeySameWeek(t *testing.T) {
	fix := newLookaheadFixture(t)
	fix.batch(testApp, []reminders.Group{zoneless(hashAlice)},
		[]itemSpec{{key: "i1", typeID: "la", at: utc(time.March, 11, 9, 0)}},
		[]reminders.Preference{optedIn(hashAlice)})
	fix.tick()
	tuple := lookaheadTupleOf(hashAlice, ISOWeek("2026-03-09"))
	first := fix.wantFireTuple(tuple, reminders.StatusFailed, reminders.ReasonMissingTimezone)
	if !first.UTCKeyed || first.Zone != "" || !strings.HasPrefix(first.PeriodTuple, `["lookahead"`) {
		t.Fatalf("missing_timezone row = %+v", first)
	}
	fix.batch(testApp, nil, nil, []reminders.Preference{withZone(optedIn(hashAlice), "Europe/London")})
	fix.clock.Advance(time.Minute)
	fix.tick()
	sent := fix.wantFireTuple(tuple, reminders.StatusSent, "")
	if sent.ID != first.ID || sent.UTCKeyed || sent.Zone != "Europe/London" || fix.messages.calls() != 1 {
		t.Fatalf("after zone push: %+v calls = %d", sent, fix.messages.calls())
	}
	if !strings.HasPrefix(sent.PeriodTuple, `["lookahead"`) {
		t.Fatalf("period_tuple = %s", sent.PeriodTuple)
	}
	fix.clock.Advance(time.Minute)
	fix.tick()
	if fix.messages.calls() != 1 {
		t.Fatal("sent twice")
	}
}

// weekdayChangeFixture holds a UTC-keyed lookahead row for the UTC Sunday week
// (weekday 7, slot 14:00) and then moves the person to Pacific/Auckland on
// weekday Monday: the row's slot (Sunday 14:00 UTC) is Monday 03:00 NZDT, so its
// local week is the next one and rekeying changes its key.
func weekdayChangeFixture(t *testing.T) *fixture {
	t.Helper()
	fix := newLookaheadFixture(t)
	fix.setNow(utc(time.March, 8, 15, 0))
	fix.batch(testApp, []reminders.Group{zoneless(hashAlice)},
		[]itemSpec{{key: "i1", typeID: "la", at: utc(time.March, 10, 9, 0)}},
		[]reminders.Preference{withSlot(withWeekday(optedIn(hashAlice), 7), 840)})
	fix.tick()
	fix.wantFireTuple(lookaheadTupleOf(hashAlice, ISOWeek("2026-03-08")), reminders.StatusFailed, reminders.ReasonMissingTimezone)
	fix.batch(testApp, nil, nil, []reminders.Preference{
		withZone(withSlot(withWeekday(optedIn(hashAlice), 1), 840), "Pacific/Auckland"),
	})
	return fix
}

func TestLookaheadRekeyRewritesToLocalWeek(t *testing.T) {
	oldTuple := lookaheadTupleOf(hashAlice, ISOWeek("2026-03-08"))
	newTuple := lookaheadTupleOf(hashAlice, ISOWeek("2026-03-09"))
	if oldTuple == newTuple {
		t.Fatal("fixture weeks must differ")
	}
	t.Run("due is rewritten and sent once", func(t *testing.T) {
		fix := weekdayChangeFixture(t)
		first, _ := fix.fireByTuple(oldTuple)
		fix.setNow(utc(time.March, 9, 2, 0)) // local slot 01:00 UTC is 1 h old
		fix.tick()
		if _, ok := fix.fireByTuple(oldTuple); ok {
			t.Fatal("row kept the UTC-week key")
		}
		row := fix.wantFireTuple(newTuple, reminders.StatusSent, "")
		if row.ID != first.ID || row.UTCKeyed || row.Zone != "Pacific/Auckland" || fix.messages.calls() != 1 {
			t.Fatalf("row = %+v calls = %d", row, fix.messages.calls())
		}
		if !strings.HasPrefix(row.PeriodTuple, `["lookahead"`) {
			t.Fatalf("period_tuple = %s", row.PeriodTuple)
		}
	})
	t.Run("future local slot stays UTC-keyed", func(t *testing.T) {
		fix := weekdayChangeFixture(t)
		fix.setNow(utc(time.March, 8, 15, 30)) // local slot 01:00 UTC Monday is ahead
		fix.tick()
		row := fix.wantFireTuple(oldTuple, reminders.StatusFailed, reminders.ReasonMissingTimezone)
		if !row.UTCKeyed || fix.messages.calls() != 0 {
			t.Fatalf("row = %+v calls = %d", row, fix.messages.calls())
		}
	})
	t.Run("aged local slot is closed stale on the new key", func(t *testing.T) {
		fix := weekdayChangeFixture(t)
		first, _ := fix.fireByTuple(oldTuple)
		fix.setNow(utc(time.March, 9, 6, 0)) // local slot 01:00 UTC is 5 h old
		fix.tick()
		row := fix.wantFireTuple(newTuple, reminders.StatusSkipped, reminders.ReasonStale)
		if row.ID != first.ID || fix.messages.calls() != 0 {
			t.Fatalf("row = %+v calls = %d", row, fix.messages.calls())
		}
	})
	t.Run("existing local key merges the UTC row away", func(t *testing.T) {
		fix := weekdayChangeFixture(t)
		first, _ := fix.fireByTuple(oldTuple)
		claim, err := fix.store.ClaimFire(context.Background(), reminders.FireClaim{
			Key:       reminders.FireKey{AppID: testApp, Target: personRef(hashAlice), TypeID: "la", GroupKey: testGroup},
			PeriodKey: PeriodKey(newTuple), PeriodTuple: newTuple, SlotAt: utc(time.March, 9, 1, 0), Zone: "Pacific/Auckland",
			ReclaimBefore: utc(time.March, 9, 1, 0),
		}, utc(time.March, 9, 1, 30))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := fix.store.CompleteFire(context.Background(), reminders.FireCompletion{
			ID: claim.Fire.ID, ClaimedAt: claim.Fire.ClaimedAt,
			Status: reminders.StatusSent, Outcome: reminders.OutcomeSent,
		}, utc(time.March, 9, 1, 31)); err != nil {
			t.Fatal(err)
		}
		fix.setNow(utc(time.March, 9, 2, 0))
		fix.tick()
		if _, ok := fix.fireByTuple(oldTuple); ok {
			t.Fatalf("UTC row %d was not merged away", first.ID)
		}
		fix.wantFireTuple(newTuple, reminders.StatusSent, "")
		if fix.messages.calls() != 0 || fix.countFires(testApp) != 2 {
			t.Fatalf("merge sent: calls = %d fires = %d", fix.messages.calls(), fix.countFires(testApp))
		}
	})
}

// A zone whose local date of the row's slot is not the person's weekday leaves
// the row UTC-keyed for the aged sweep, and sends nothing.
func TestLookaheadRekeySkippedOffWeekday(t *testing.T) {
	cases := []struct {
		name   string
		zone   string
		slot   *int
		phaseA time.Time
		phaseB time.Time
	}{
		{"behind UTC, Honolulu", "Pacific/Honolulu", nil, utc(time.March, 9, 9, 0), utc(time.March, 9, 12, 30)},
		{"ahead of UTC, Auckland", "Pacific/Auckland", intPtr(840), utc(time.March, 9, 15, 0), utc(time.March, 9, 18, 0)},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			fix := newLookaheadFixture(t)
			base := optedIn(hashAlice)
			if testCase.slot != nil {
				base = withSlot(base, *testCase.slot)
			}
			fix.setNow(testCase.phaseA)
			fix.batch(testApp, []reminders.Group{zoneless(hashAlice)},
				[]itemSpec{{key: "i1", typeID: "la", at: utc(time.March, 11, 9, 0)}},
				[]reminders.Preference{base})
			fix.tick()
			tuple := lookaheadTupleOf(hashAlice, ISOWeek("2026-03-09"))
			fix.wantFireTuple(tuple, reminders.StatusFailed, reminders.ReasonMissingTimezone)
			fix.batch(testApp, nil, nil, []reminders.Preference{withZone(base, testCase.zone)})
			fix.setNow(testCase.phaseB)
			fix.tick()
			row := fix.wantFireTuple(tuple, reminders.StatusSkipped, reminders.ReasonStale)
			if !row.UTCKeyed || fix.messages.calls() != 0 {
				t.Fatalf("row = %+v calls = %d", row, fix.messages.calls())
			}
		})
	}
}

func TestLookaheadDSTTransitionWeekSendsOncePerWeek(t *testing.T) {
	fix := newLookaheadFixture(t)
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{
			{key: "before", typeID: "la", at: utc(time.March, 2, 12, 0)},
			{key: "after", typeID: "la", at: utc(time.March, 9, 12, 0)},
		},
		[]reminders.Preference{withZone(withWeekday(optedIn(hashAlice), 7), "America/New_York")})
	// Sunday 03-01 08:00 EST is 13:00 UTC; Sunday 03-08 08:00 EDT is 12:00 UTC.
	for _, step := range []struct {
		now   time.Time
		calls int
	}{
		{utc(time.March, 1, 13, 30), 1},
		{utc(time.March, 1, 14, 0), 1},
		{utc(time.March, 8, 12, 30), 2},
		{utc(time.March, 8, 13, 30), 2},
		{utc(time.March, 9, 10, 0), 2},
	} {
		fix.setNow(step.now)
		fix.tick()
		if fix.messages.calls() != step.calls {
			t.Fatalf("at %s calls = %d, want %d", step.now, fix.messages.calls(), step.calls)
		}
	}
	for _, day := range []string{"2026-03-01", "2026-03-08"} {
		fix.wantFireTuple(lookaheadTupleOf(hashAlice, ISOWeek(day)), reminders.StatusSent, "")
	}
}

func TestUnknownStageForEveryKind(t *testing.T) {
	fix := newFixture(t)
	fix.putCatalog(testApp, pingCatalogDoc)
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice, hashBob)},
		[]itemSpec{
			{key: "pi", typeID: "p_once", at: hourAgo()},
			{key: "li", typeID: "la", at: hourAgo()},
		},
		[]reminders.Preference{optedIn(hashAlice)})
	soon := `{"version":1,"slot_minutes":15,"types":[
{"id":"p_once","kind":"ping","stages":["soon"],"defaults":{"enabled":true,"cadence":{"every":"once"}},"templates":{"title":"{label}","body":"{label} {soon}"}},
{"id":"la","kind":"lookahead","stages":["soon"],"lookahead_days":7,"defaults":{"enabled":true},"templates":{"title":"{count} in {group}","body":"{list}{more}"}}]}`
	catalog, err := reminders.ParseCatalog([]byte(soon))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fix.store.PutCatalog(context.Background(), testApp, catalog, testNow); err != nil {
		t.Fatal(err)
	}
	fix.tick()
	if fix.messages.calls() != 0 {
		t.Fatalf("calls = %d, want none", fix.messages.calls())
	}
	pingRow, ok := fix.orphanRow(hashAlice, "p_once", "pi", dateMar10)
	if !ok || pingRow.Reason != reminders.ReasonUnknownStage || pingRow.Status != reminders.StatusSkipped {
		t.Fatalf("ping orphan row = %+v ok=%v", pingRow, ok)
	}
	lookaheadRow, ok := fix.orphanRow(hashAlice, "la", "li", dateMar10)
	if !ok || lookaheadRow.Reason != reminders.ReasonUnknownStage || lookaheadRow.Status != reminders.StatusSkipped {
		t.Fatalf("lookahead orphan row = %+v ok=%v", lookaheadRow, ok)
	}
	for _, item := range []struct{ typeID, key string }{{"p_once", "pi"}, {"la", "li"}} {
		if _, ok := fix.orphanRow(hashBob, item.typeID, item.key, dateMar10); ok {
			t.Fatalf("opted-out member got an orphan row for %s", item.key)
		}
	}
	// Once per local date: a later tick on the same date rewrites nothing.
	fix.clock.Advance(time.Minute)
	fix.tick()
	again, _ := fix.orphanRow(hashAlice, "p_once", "pi", dateMar10)
	if again.ID != pingRow.ID || !again.ClaimedAt.Equal(pingRow.ClaimedAt) {
		t.Fatalf("orphan row rewritten: %+v -> %+v", pingRow, again)
	}
}
