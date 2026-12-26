package engine

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/message"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
)

// earlyStage is an item stage instant before every clock these tests use.
var earlyStage = time.Date(2026, 3, 8, 0, 0, 0, 0, time.UTC)

const (
	dateMar9  = "2026-03-09"
	dateMar10 = "2026-03-10"
)

func (fix *fixture) setNow(at time.Time) {
	fix.clock.mutex.Lock()
	defer fix.clock.mutex.Unlock()
	fix.clock.now = at
}

func zoneless(members ...string) reminders.Group {
	return reminders.Group{Key: testGroup, Label: "Home", Members: members}
}

func personRef(hash string) reminders.Target {
	return reminders.Target{Kind: reminders.TargetPerson, Ref: hash}
}

func digestKeys(appID, hash, typeID, date string) (string, string) {
	tuple := DigestTuple(appID, personRef(hash), testGroup, typeID, date)
	return tuple, PeriodKey(tuple)
}

func (fix *fixture) rowAt(hash, date string) (reminders.Fire, bool) {
	fix.t.Helper()
	_, key := digestKeys(testApp, hash, "st", date)
	rows, err := fix.store.FiresByPeriodKeys(context.Background(), testApp, []string{key})
	if err != nil {
		fix.t.Fatalf("fires: %v", err)
	}
	row, ok := rows[key]
	return row, ok
}

func (fix *fixture) mustRowAt(hash string, status reminders.Status, reason reminders.Reason) reminders.Fire {
	fix.t.Helper()
	row, ok := fix.rowAt(hash, dateMar10)
	if !ok {
		fix.t.Fatalf("no row for %s/%s/%s", hash, "st", dateMar10)
	}
	if row.Status != status || row.Reason != reason {
		fix.t.Fatalf("row %s/%s/%s = %s/%s, want %s/%s", hash, "st", dateMar10, row.Status, row.Reason, status, reason)
	}
	return row
}

func wantSlotZone(t *testing.T, row reminders.Fire, slot time.Time, zone string) {
	t.Helper()
	if !row.SlotAt.Equal(slot) || row.Zone != zone {
		t.Fatalf("row slot/zone = %v %q, want %v %q", row.SlotAt, row.Zone, slot, zone)
	}
}

func (fix *fixture) envelopesFor(appID string) int {
	fix.messages.mutex.Lock()
	defer fix.messages.mutex.Unlock()
	count := 0
	for _, envelope := range fix.messages.envelopes {
		if envelope.AppID == appID {
			count++
		}
	}
	return count
}

// seedFailed writes a failed ledger row for the person's digest period on date,
// claimed at claimedAt, as an earlier tick would have.
func (fix *fixture) seedFailed(date string, slotAt, claimedAt time.Time) reminders.Fire {
	fix.t.Helper()
	claimed := fix.seedClaimed(hashAlice, date, slotAt, true, claimedAt)
	completed, err := fix.store.CompleteFire(context.Background(), reminders.FireCompletion{
		ID: claimed.ID, ClaimedAt: claimed.ClaimedAt,
		Status: reminders.StatusFailed, Outcome: reminders.OutcomeFailed, Reason: reminders.ReasonMissingTimezone,
	}, claimedAt)
	if err != nil {
		fix.t.Fatalf("complete seeded row: %v", err)
	}
	return completed
}

func (fix *fixture) seedClaimed(hash, date string, slotAt time.Time, utcKeyed bool, claimedAt time.Time) reminders.Fire {
	fix.t.Helper()
	tuple, key := digestKeys(testApp, hash, "st", date)
	zone := "UTC"
	if utcKeyed {
		zone = ""
	}
	result, err := fix.store.ClaimFire(context.Background(), reminders.FireClaim{
		Key:       reminders.FireKey{AppID: testApp, Target: personRef(hash), TypeID: "st", GroupKey: testGroup},
		PeriodKey: key, PeriodTuple: tuple, SlotAt: slotAt, Zone: zone, UTCKeyed: utcKeyed,
		ReclaimBefore: claimedAt,
	}, claimedAt)
	if err != nil {
		fix.t.Fatalf("seed claim: %v", err)
	}
	return result.Fire
}

func TestPausedAppRecordsPausedAndOthersSend(t *testing.T) {
	fix := newFixture(t)
	fix.putApp("app2")
	items := []itemSpec{{key: "i1", typeID: "st", at: hourAgo()}}
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice, hashBob)}, items, []reminders.Preference{optedIn(hashAlice)})
	fix.batch("app2", []reminders.Group{group(testGroup, hashAlice)}, items, []reminders.Preference{optedIn(hashAlice)})
	fix.store.SetAppSettings(testApp, reminders.AppSettings{Paused: true})

	fix.tick()
	slot := time.Date(2026, 3, 10, 8, 0, 0, 0, time.UTC)
	wantSlotZone(t, fix.wantFire(hashAlice, "st", reminders.StatusSkipped, reminders.ReasonPaused), slot, "UTC")
	// Paused beats not opted in.
	wantSlotZone(t, fix.wantFire(hashBob, "st", reminders.StatusSkipped, reminders.ReasonPaused), slot, "UTC")
	if fix.envelopesFor(testApp) != 0 || fix.envelopesFor("app2") != 1 {
		t.Fatalf("envelopes app1=%d app2=%d", fix.envelopesFor(testApp), fix.envelopesFor("app2"))
	}

	fix.store.SetAppSettings(testApp, reminders.AppSettings{})
	fix.clock.Advance(time.Minute)
	fix.tick()
	if fix.envelopesFor(testApp) != 0 {
		t.Fatal("un-pausing sent the paused period")
	}
	fix.wantFire(hashAlice, "st", reminders.StatusSkipped, reminders.ReasonPaused)
}

func TestCapLimitsSendsAndNextTickRetriesOverCap(t *testing.T) {
	fix := newFixture(t)
	capTwo := 2
	fix.store.SetAppSettings(testApp, reminders.AppSettings{SendCapOverride: &capTwo})
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice, hashBob, hashCarol, hashDave)},
		[]itemSpec{{key: "i1", typeID: "st", at: hourAgo()}},
		[]reminders.Preference{optedIn(hashAlice), optedIn(hashBob), optedIn(hashCarol), optedIn(hashDave)})

	counts := fix.tick()
	if counts.Sent != 2 || fix.messages.calls() != 2 {
		t.Fatalf("counts = %+v calls = %d", counts, fix.messages.calls())
	}
	slot := time.Date(2026, 3, 10, 8, 0, 0, 0, time.UTC)
	fix.wantFire(hashAlice, "st", reminders.StatusSent, "")
	fix.wantFire(hashBob, "st", reminders.StatusSent, "")
	wantSlotZone(t, fix.wantFire(hashCarol, "st", reminders.StatusFailed, reminders.ReasonOverCap), slot, "UTC")
	fix.wantFire(hashDave, "st", reminders.StatusFailed, reminders.ReasonOverCap)

	// The same state at the same instant sends and skips the same candidates.
	fix.tick()
	if fix.messages.calls() != 2 {
		t.Fatalf("repeat run sent more: %d", fix.messages.calls())
	}
	// 59 s later (not 60 s-aligned) the over_cap rows are re-evaluated, with a fresh count.
	fix.clock.Advance(59 * time.Second)
	fix.tick()
	fix.wantFire(hashCarol, "st", reminders.StatusSent, "")
	fix.wantFire(hashDave, "st", reminders.StatusSent, "")
	if fix.messages.calls() != 4 {
		t.Fatalf("calls = %d, want 4", fix.messages.calls())
	}
}

func TestRaisedCapOverrideSendsOverCapRow(t *testing.T) {
	fix := newFixture(t)
	capOne := 1
	fix.store.SetAppSettings(testApp, reminders.AppSettings{SendCapOverride: &capOne})
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice, hashBob)},
		[]itemSpec{{key: "i1", typeID: "st", at: hourAgo()}},
		[]reminders.Preference{optedIn(hashAlice), optedIn(hashBob)})
	fix.tick()
	fix.wantFire(hashBob, "st", reminders.StatusFailed, reminders.ReasonOverCap)
	capFive := 5
	fix.store.SetAppSettings(testApp, reminders.AppSettings{SendCapOverride: &capFive})
	fix.clock.Advance(time.Second)
	fix.tick()
	fix.wantFire(hashBob, "st", reminders.StatusSent, "")
}

func TestZeroAndNegativeCapSendNothing(t *testing.T) {
	for _, override := range []int{0, -3} {
		t.Run(strconv.Itoa(override), func(t *testing.T) {
			fix := newFixture(t)
			value := override
			fix.store.SetAppSettings(testApp, reminders.AppSettings{SendCapOverride: &value})
			fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice, hashBob)},
				[]itemSpec{{key: "i1", typeID: "st", at: hourAgo()}},
				[]reminders.Preference{optedIn(hashAlice), optedIn(hashBob)})
			fix.tick()
			fix.wantFire(hashAlice, "st", reminders.StatusFailed, reminders.ReasonOverCap)
			fix.wantFire(hashBob, "st", reminders.StatusFailed, reminders.ReasonOverCap)
			if fix.messages.calls() != 0 {
				t.Fatalf("calls = %d", fix.messages.calls())
			}
		})
	}
}

func TestFailedSubmitsDoNotConsumeCap(t *testing.T) {
	fix := newFixture(t)
	capThree := 3
	fix.store.SetAppSettings(testApp, reminders.AppSettings{SendCapOverride: &capThree})
	members := manyMembers(6)
	fix.batch(testApp, []reminders.Group{group(testGroup, members...)},
		[]itemSpec{{key: "i1", typeID: "st", at: hourAgo()}}, prefsFor(members))
	fix.messages.script = func(call int, _ message.Envelope) (message.SubmitOutcome, error) {
		if call <= 2 {
			return message.SubmitOutcome{}, errors.New("down")
		}
		return message.SubmitOutcome{}, nil
	}
	fix.tick()
	if fix.messages.calls() != 5 {
		t.Fatalf("calls = %d, want 2 failures + 3 sends", fix.messages.calls())
	}
	fix.wantFire(members[0], "st", reminders.StatusFailed, reminders.ReasonSendFailed)
	fix.wantFire(members[1], "st", reminders.StatusFailed, reminders.ReasonSendFailed)
	for _, member := range members[2:5] {
		fix.wantFire(member, "st", reminders.StatusSent, "")
	}
	fix.wantFire(members[5], "st", reminders.StatusFailed, reminders.ReasonOverCap)
}

func TestBreakerLimitStopsSubmitsAtLimit(t *testing.T) {
	fix := newFixture(t)
	capTwo := 2
	fix.store.SetAppSettings(testApp, reminders.AppSettings{SendCapOverride: &capTwo})
	members := manyMembers(MaxConsecutiveSubmitFailures + 3)
	fix.batch(testApp, []reminders.Group{group(testGroup, members...)},
		[]itemSpec{{key: "i1", typeID: "st", at: hourAgo()}}, prefsFor(members))
	fix.messages.script = func(int, message.Envelope) (message.SubmitOutcome, error) {
		return message.SubmitOutcome{}, errors.New("down")
	}
	counts := fix.tick()
	if fix.messages.calls() != MaxConsecutiveSubmitFailures || counts.BoundedApps != 1 {
		t.Fatalf("calls = %d counts = %+v", fix.messages.calls(), counts)
	}
}

func TestRetrySpacingAttemptsAndWindow(t *testing.T) {
	fix := newFixture(t)
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{{key: "i1", typeID: "st", at: hourAgo()}}, []reminders.Preference{optedIn(hashAlice)})
	fix.messages.script = func(int, message.Envelope) (message.SubmitOutcome, error) {
		return message.SubmitOutcome{}, errors.New("down")
	}
	fix.tick()
	if row := fix.wantFire(hashAlice, "st", reminders.StatusFailed, reminders.ReasonSendFailed); row.Attempts != 1 {
		t.Fatalf("attempts = %d", row.Attempts)
	}
	fix.clock.Advance(time.Minute) // spacing is 2 x Tick = 2 min: not yet
	fix.tick()
	if fix.messages.calls() != 1 {
		t.Fatalf("retried before its spacing: %d calls", fix.messages.calls())
	}
	fix.clock.Advance(time.Minute)
	fix.tick()
	if row := fix.wantFire(hashAlice, "st", reminders.StatusFailed, reminders.ReasonSendFailed); row.Attempts != 2 || fix.messages.calls() != 2 {
		t.Fatalf("attempts = %d calls = %d", row.Attempts, fix.messages.calls())
	}
	fix.messages.script = nil
	fix.clock.Advance(4 * time.Minute) // spacing is 4 x Tick
	fix.tick()
	if row := fix.wantFire(hashAlice, "st", reminders.StatusSent, ""); row.Attempts != 2 {
		t.Fatalf("attempts after success = %d", row.Attempts)
	}
}

func TestFailedRowClosedStaleWhenWindowCloses(t *testing.T) {
	fix := newFixture(t)
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{{key: "i1", typeID: "st", at: hourAgo()}}, []reminders.Preference{optedIn(hashAlice)})
	fix.messages.script = func(int, message.Envelope) (message.SubmitOutcome, error) {
		return message.SubmitOutcome{}, errors.New("down")
	}
	fix.tick()
	fix.setNow(testNow.Add(4 * time.Hour)) // the 08:00 slot is now 6 h old
	fix.tick()
	fix.wantFire(hashAlice, "st", reminders.StatusSkipped, reminders.ReasonStale)
	if fix.messages.calls() != 1 {
		t.Fatalf("calls = %d, the closed row was retried", fix.messages.calls())
	}
}

func TestStaleSlotWritesOneRowAndLogPerPeriod(t *testing.T) {
	fix := newFixture(t)
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{{key: "i1", typeID: "st", at: hourAgo()}}, []reminders.Preference{optedIn(hashAlice)})
	fix.setNow(testNow.Add(4 * time.Hour)) // 12:00 UTC: both days' 08:00 slots are stale
	counts := fix.tick()
	// One stale row per person x digest type x day (alice x 4 types x 2 days).
	if counts.Skipped != 8 || fix.countLogs("step=stale") != 8 || counts.Sent != 0 {
		t.Fatalf("counts = %+v stale logs = %d", counts, fix.countLogs("step=stale"))
	}
	row := fix.wantFire(hashAlice, "st", reminders.StatusSkipped, reminders.ReasonStale)
	wantSlotZone(t, row, time.Date(2026, 3, 10, 8, 0, 0, 0, time.UTC), "UTC")
	fix.clock.Advance(time.Minute)
	counts = fix.tick()
	if counts.Skipped != 0 || fix.countLogs("step=stale") != 8 || fix.messages.calls() != 0 {
		t.Fatalf("second tick added rows: %+v logs=%d", counts, fix.countLogs("step=stale"))
	}
}

func TestStaleRowForNoZoneCandidateUsesUTCDateUnkeyed(t *testing.T) {
	fix := newFixture(t)
	fix.batch(testApp, []reminders.Group{zoneless(hashAlice)},
		[]itemSpec{{key: "i1", typeID: "st", at: hourAgo()}}, []reminders.Preference{optedIn(hashAlice)})
	fix.setNow(testNow.Add(4 * time.Hour))
	fix.tick()
	row := fix.wantFire(hashAlice, "st", reminders.StatusSkipped, reminders.ReasonStale)
	if row.UTCKeyed || row.Zone != "" {
		t.Fatalf("stale no-zone row = %+v", row)
	}
}

func TestMissingTimezoneThenZonePushSendsOnceOnSameRow(t *testing.T) {
	fix := newFixture(t)
	fix.batch(testApp, []reminders.Group{zoneless(hashAlice)},
		[]itemSpec{{key: "i1", typeID: "st", at: hourAgo()}}, []reminders.Preference{optedIn(hashAlice)})
	fix.tick()
	first := fix.wantFire(hashAlice, "st", reminders.StatusFailed, reminders.ReasonMissingTimezone)
	if !first.UTCKeyed || first.Zone != "" || !first.SlotAt.Equal(time.Date(2026, 3, 10, 8, 0, 0, 0, time.UTC)) {
		t.Fatalf("missing_timezone row = %+v", first)
	}
	// Re-evaluated on every later tick, with no spacing.
	fix.clock.Advance(time.Second)
	fix.tick()
	second := fix.wantFire(hashAlice, "st", reminders.StatusFailed, reminders.ReasonMissingTimezone)
	if second.ID != first.ID || !second.ClaimedAt.After(first.ClaimedAt) || fix.messages.calls() != 0 {
		t.Fatalf("not re-evaluated: %+v", second)
	}

	fix.batch(testApp, nil, nil, []reminders.Preference{{PersonHash: hashAlice, Enabled: true, TimeZone: "Europe/London"}})
	fix.clock.Advance(time.Minute)
	fix.tick()
	sent := fix.wantFire(hashAlice, "st", reminders.StatusSent, "")
	if sent.ID != first.ID || sent.UTCKeyed || sent.Zone != "Europe/London" || fix.messages.calls() != 1 {
		t.Fatalf("after zone push: %+v calls=%d", sent, fix.messages.calls())
	}
	fix.clock.Advance(time.Minute)
	fix.tick()
	if fix.messages.calls() != 1 {
		t.Fatal("sent twice")
	}
}

func TestRekeyMergesWhenLocalKeyAlreadyHasRow(t *testing.T) {
	fix := newFixture(t)
	berlin := []reminders.Preference{{PersonHash: hashAlice, Enabled: true, TimeZone: "Europe/Berlin"}}
	fix.batch(testApp, []reminders.Group{zoneless(hashAlice)},
		[]itemSpec{{key: "i1", typeID: "st", at: hourAgo()}}, berlin)
	fix.tick()
	fix.mustRowAt(hashAlice, reminders.StatusSent, "")
	// A UTC-keyed row for the same person on a different UTC date whose slot maps
	// to the already-sent local date.
	seeded := fix.seedFailed("2026-03-08", time.Date(2026, 3, 9, 23, 30, 0, 0, time.UTC),
		testNow.Add(-time.Hour))
	fix.clock.Advance(time.Minute)
	fix.tick()
	if _, ok := fix.rowAt(hashAlice, "2026-03-08"); ok {
		t.Fatalf("UTC row %d was not merged away", seeded.ID)
	}
	if fix.messages.calls() != 1 {
		t.Fatalf("calls = %d, merge must not send", fix.messages.calls())
	}
}

func TestRekeyDateMappingEastAndWest(t *testing.T) {
	t.Run("east due", func(t *testing.T) {
		fix := newFixture(t)
		now := time.Date(2026, 3, 9, 23, 30, 0, 0, time.UTC) // 08:30 JST on 2026-03-10
		fix.setNow(now)
		fix.batch(testApp, []reminders.Group{zoneless(hashAlice)},
			[]itemSpec{{key: "i1", typeID: "st", at: earlyStage}},
			[]reminders.Preference{{PersonHash: hashAlice, Enabled: true, TimeZone: "Asia/Tokyo"}})
		// 20:00 UTC on 03-09 is 05:00 JST on 03-10: local date D+1.
		seeded := fix.seedFailed(dateMar9, time.Date(2026, 3, 9, 20, 0, 0, 0, time.UTC),
			now.Add(-time.Hour))
		fix.tick()
		// The Mar 9 key is also JST's yesterday, so a stale row may sit there, but not the seeded one.
		if old, ok := fix.rowAt(hashAlice, dateMar9); ok && old.ID == seeded.ID {
			t.Fatal("row kept the UTC-date key")
		}
		row, ok := fix.rowAt(hashAlice, dateMar10)
		if !ok || row.ID != seeded.ID || row.Status != reminders.StatusSent || row.UTCKeyed || row.Zone != "Asia/Tokyo" {
			t.Fatalf("rekeyed row = %+v ok=%v", row, ok)
		}
		if fix.messages.calls() != 1 {
			t.Fatalf("calls = %d", fix.messages.calls())
		}
	})
	t.Run("west stale", func(t *testing.T) {
		fix := newFixture(t)
		now := time.Date(2026, 3, 10, 3, 0, 0, 0, time.UTC) // 20:00 PDT on 03-09
		fix.setNow(now)
		fix.batch(testApp, []reminders.Group{zoneless(hashAlice)},
			[]itemSpec{{key: "i1", typeID: "st", at: earlyStage}},
			[]reminders.Preference{{PersonHash: hashAlice, Enabled: true, TimeZone: "America/Los_Angeles"}})
		// 02:00 UTC on 03-10 is 19:00 PDT on 03-09: local date D-1; its 08:00 PDT slot is 12 h old.
		seeded := fix.seedFailed(dateMar10, time.Date(2026, 3, 10, 2, 0, 0, 0, time.UTC),
			now.Add(-time.Hour))
		fix.tick()
		if _, ok := fix.rowAt(hashAlice, dateMar10); ok {
			t.Fatal("row kept the UTC-date key")
		}
		row, ok := fix.rowAt(hashAlice, dateMar9)
		if !ok || row.ID != seeded.ID || row.Status != reminders.StatusSkipped || row.Reason != reminders.ReasonStale || row.UTCKeyed {
			t.Fatalf("rekeyed row = %+v ok=%v", row, ok)
		}
		if fix.messages.calls() != 0 {
			t.Fatalf("stale rekey sent: %d", fix.messages.calls())
		}
	})
	t.Run("future local slot stays", func(t *testing.T) {
		fix := newFixture(t)
		fix.batch(testApp, []reminders.Group{zoneless(hashAlice)},
			[]itemSpec{{key: "i1", typeID: "st", at: earlyStage}},
			[]reminders.Preference{{PersonHash: hashAlice, Enabled: true, TimeZone: "America/Los_Angeles"}})
		// 08:00 UTC is 01:00 PDT on 03-10; the 08:00 PDT slot (15:00 UTC) is still ahead.
		fix.seedFailed(dateMar10, time.Date(2026, 3, 10, 8, 0, 0, 0, time.UTC),
			testNow.Add(-time.Hour))
		fix.tick()
		row := fix.mustRowAt(hashAlice, reminders.StatusFailed, reminders.ReasonMissingTimezone)
		if !row.UTCKeyed || fix.messages.calls() != 0 {
			t.Fatalf("row = %+v calls = %d", row, fix.messages.calls())
		}
	})
}

func TestRekeyedDueSendUsesTheCap(t *testing.T) {
	fix := newFixture(t)
	capTwo := 2
	fix.store.SetAppSettings(testApp, reminders.AppSettings{SendCapOverride: &capTwo})
	fix.batch(testApp, []reminders.Group{zoneless(hashAlice, hashBob, hashCarol)},
		[]itemSpec{{key: "i1", typeID: "st", at: earlyStage}},
		[]reminders.Preference{
			{PersonHash: hashAlice, Enabled: true, TimeZone: "Europe/Berlin"},
			{PersonHash: hashBob, Enabled: true, TimeZone: "UTC"},
			{PersonHash: hashCarol, Enabled: true, TimeZone: "UTC"},
		})
	fix.seedFailed(dateMar10, time.Date(2026, 3, 10, 8, 0, 0, 0, time.UTC),
		testNow.Add(-time.Hour))
	fix.tick()
	if fix.messages.calls() != 2 {
		t.Fatalf("calls = %d, want exactly the cap", fix.messages.calls())
	}
	fix.wantFire(hashAlice, "st", reminders.StatusSent, "")
	fix.wantFire(hashBob, "st", reminders.StatusSent, "")
	fix.wantFire(hashCarol, "st", reminders.StatusFailed, reminders.ReasonOverCap)
}

// zoneBreakingStore rewrites every preference's time zone to one that cannot load.
type zoneBreakingStore struct {
	reminders.Store
}

func (store *zoneBreakingStore) LoadAppState(ctx context.Context, appID string, now time.Time) (reminders.AppState, error) {
	state, err := store.Store.LoadAppState(ctx, appID, now)
	for hash, pref := range state.Preferences {
		pref.TimeZone = "Not/AZone"
		state.Preferences[hash] = pref
	}
	return state, err
}

func TestUnloadableZoneNeverFallsBackToGroupZone(t *testing.T) {
	fix := newFixture(t)
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{{key: "i1", typeID: "st", at: hourAgo()}}, []reminders.Preference{optedIn(hashAlice)})
	engine, err := New(Config{
		Store: &zoneBreakingStore{Store: fix.store}, Messages: fix.messages, Now: fix.clock.Now,
		Logger: slog.New(slog.NewTextHandler(fix.logs, nil)),
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := engine.Tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	fix.wantFire(hashAlice, "st", reminders.StatusFailed, reminders.ReasonMissingTimezone)
	if fix.messages.calls() != 0 {
		t.Fatal("sent in the group zone's time")
	}
}

func TestPrecedenceWithMissingZoneAndCap(t *testing.T) {
	item := []itemSpec{{key: "i1", typeID: "st", at: hourAgo()}}
	t.Run("disabled beats no zone", func(t *testing.T) {
		fix := newFixture(t)
		off := false
		fix.batch(testApp, []reminders.Group{zoneless(hashAlice)}, item, []reminders.Preference{{
			PersonHash: hashAlice, Enabled: true, Types: []reminders.PreferenceType{{TypeID: "st", Enabled: &off}},
		}})
		fix.tick()
		row := fix.wantFire(hashAlice, "st", reminders.StatusSkipped, reminders.ReasonDisabled)
		if row.UTCKeyed || row.Zone != "" {
			t.Fatalf("row = %+v", row)
		}
	})
	t.Run("no zone beats empty", func(t *testing.T) {
		fix := newFixture(t)
		fix.batch(testApp, []reminders.Group{zoneless(hashAlice)}, nil, []reminders.Preference{optedIn(hashAlice)})
		fix.tick()
		row := fix.wantFire(hashAlice, "st", reminders.StatusFailed, reminders.ReasonMissingTimezone)
		if !row.UTCKeyed {
			t.Fatalf("row = %+v", row)
		}
	})
	t.Run("missing template beats over cap", func(t *testing.T) {
		fix := newFixture(t)
		zero := 0
		fix.store.SetAppSettings(testApp, reminders.AppSettings{SendCapOverride: &zero})
		fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
			[]itemSpec{{key: "i1", typeID: "bad", at: hourAgo()}}, []reminders.Preference{optedIn(hashAlice)})
		fix.tick()
		fix.wantFire(hashAlice, "bad", reminders.StatusFailed, reminders.ReasonMissingTemplate)
	})
	t.Run("opted out with no zone", func(t *testing.T) {
		fix := newFixture(t)
		fix.batch(testApp, []reminders.Group{zoneless(hashBob)}, item, nil)
		fix.tick()
		row := fix.wantFire(hashBob, "st", reminders.StatusSkipped, reminders.ReasonNotOptedIn)
		if row.UTCKeyed {
			t.Fatalf("row = %+v", row)
		}
	})
}

func TestNonSentRowsCarrySlotAndZone(t *testing.T) {
	fix := newFixture(t)
	fix.batch(testApp, []reminders.Group{zoneless(hashAlice)},
		[]itemSpec{{key: "i1", typeID: "st", at: hourAgo()}},
		[]reminders.Preference{{PersonHash: hashAlice, Enabled: true, TimeZone: "Europe/Berlin"}})
	fix.messages.script = func(int, message.Envelope) (message.SubmitOutcome, error) {
		return message.SubmitOutcome{}, errors.New("down")
	}
	fix.tick()
	slot := time.Date(2026, 3, 10, 7, 0, 0, 0, time.UTC) // 08:00 CET
	wantSlotZone(t, fix.wantFire(hashAlice, "st", reminders.StatusFailed, reminders.ReasonSendFailed), slot, "Europe/Berlin")
	wantSlotZone(t, fix.wantFire(hashAlice, "off", reminders.StatusSkipped, reminders.ReasonDisabled), slot, "Europe/Berlin")
	wantSlotZone(t, fix.wantFire(hashAlice, "sl", reminders.StatusSkipped, reminders.ReasonEmpty), slot, "Europe/Berlin")
}

func TestRefusedSendLeavesSinceLastCursorUnchanged(t *testing.T) {
	errs := []error{
		&message.ValidationError{Message: "invalid x"}, message.ErrNoDestinationMatched, errors.New("boom"),
	}
	for index, submitErr := range errs {
		t.Run(strconv.Itoa(index), func(t *testing.T) {
			fix := newFixture(t)
			fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
				[]itemSpec{{key: "i1", typeID: "sl", at: hourAgo()}}, []reminders.Preference{optedIn(hashAlice)})
			before := testNow.Add(-3 * time.Hour)
			if _, err := fix.store.EnsureDigestCursor(context.Background(), reminders.CursorKey{
				AppID: testApp, Target: personRef(hashAlice), GroupKey: testGroup, TypeID: "sl",
			}, before); err != nil {
				t.Fatal(err)
			}
			fix.messages.script = func(int, message.Envelope) (message.SubmitOutcome, error) {
				return message.SubmitOutcome{}, submitErr
			}
			fix.tick()
			if fix.messages.calls() != 1 {
				t.Fatalf("calls = %d, the item must have been listed", fix.messages.calls())
			}
			if got := fix.cursor("sl", testGroup); !got.Equal(before) {
				t.Fatalf("cursor = %v, want unchanged %v", got, before)
			}
		})
	}
}

func TestEmptySinceLastDigestLeavesCursorUnchanged(t *testing.T) {
	fix := newFixture(t)
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{{key: "i1", typeID: "sl", at: hourAgo()}}, []reminders.Preference{optedIn(hashAlice)})
	before := testNow.Add(-30 * time.Minute) // after the item's stage instant: nothing in the window
	if _, err := fix.store.EnsureDigestCursor(context.Background(), reminders.CursorKey{
		AppID: testApp, Target: personRef(hashAlice), GroupKey: testGroup, TypeID: "sl",
	}, before); err != nil {
		t.Fatal(err)
	}
	fix.tick()
	fix.wantFire(hashAlice, "sl", reminders.StatusSkipped, reminders.ReasonEmpty)
	if got := fix.cursor("sl", testGroup); !got.Equal(before) {
		t.Fatalf("cursor = %v, want unchanged %v", got, before)
	}
}

func TestTopicLengthWarnsOnEveryTick(t *testing.T) {
	fix := newFixture(t)
	fix.putApp(strings.Repeat("c", 38))
	for range 3 {
		fix.tick()
		fix.clock.Advance(time.Minute)
	}
	if got := fix.countLogs("step=topic_length"); got != 3 {
		t.Fatalf("topic_length warnings = %d, want 3", got)
	}
}

func TestClaimYoungerThanReclaimTimeoutIsNotReclaimed(t *testing.T) {
	slot := time.Date(2026, 3, 10, 8, 0, 0, 0, time.UTC)
	for _, test := range []struct {
		name    string
		age     time.Duration
		wantNew int
	}{{"fresh", time.Minute, 0}, {"aged", ReclaimTimeout + time.Minute, 1}} {
		t.Run(test.name, func(t *testing.T) {
			fix := newFixture(t)
			fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
				[]itemSpec{{key: "i1", typeID: "st", at: hourAgo()}}, []reminders.Preference{optedIn(hashAlice)})
			fix.seedClaimed(hashAlice, dateMar10, slot, false, testNow.Add(-test.age))
			fix.tick()
			if fix.messages.calls() != test.wantNew {
				t.Fatalf("calls = %d, want %d", fix.messages.calls(), test.wantNew)
			}
			if test.wantNew == 0 {
				fix.wantFire(hashAlice, "st", reminders.StatusClaimed, "")
			} else {
				fix.wantFire(hashAlice, "st", reminders.StatusSent, "")
			}
		})
	}
}

func TestFallBackSendsExactlyOneEnvelope(t *testing.T) {
	fix := newFixture(t)
	slotMinute := 90 // 01:30 local, which happens twice on 2026-11-01
	fix.setNow(time.Date(2026, 11, 1, 5, 0, 0, 0, time.UTC))
	fix.batch(testApp, []reminders.Group{zoneless(hashAlice)},
		[]itemSpec{{key: "i1", typeID: "st", at: time.Date(2026, 10, 30, 0, 0, 0, 0, time.UTC)}},
		[]reminders.Preference{{PersonHash: hashAlice, Enabled: true, TimeZone: "America/New_York", SlotMinute: &slotMinute}})
	for range 140 { // 05:00Z to 07:20Z crosses both 01:30s
		fix.tick()
		fix.clock.Advance(time.Minute)
	}
	if fix.messages.calls() != 1 {
		t.Fatalf("envelopes = %d, want 1", fix.messages.calls())
	}
}

// ---- aged sweep ----

func (fix *fixture) seedAged(members []string, count int) []reminders.Fire {
	fix.t.Helper()
	base := testNow.Add(-10 * time.Hour)
	rows := make([]reminders.Fire, count)
	for index := range count {
		tuple := PeriodTuple("aged", strconv.Itoa(index))
		result, err := fix.store.ClaimFire(context.Background(), reminders.FireClaim{
			Key:       reminders.FireKey{AppID: testApp, Target: personRef(members[index]), TypeID: "st", GroupKey: testGroup},
			PeriodKey: PeriodKey(tuple), PeriodTuple: tuple, SlotAt: base.Add(time.Duration(index) * time.Second),
			Zone: "UTC", ReclaimBefore: base,
		}, base)
		if err != nil {
			fix.t.Fatalf("seed aged claim: %v", err)
		}
		completed, err := fix.store.CompleteFire(context.Background(), reminders.FireCompletion{
			ID: result.Fire.ID, ClaimedAt: result.Fire.ClaimedAt,
			Status: reminders.StatusFailed, Outcome: reminders.OutcomeFailed, Reason: reminders.ReasonSendFailed,
		}, base)
		if err != nil {
			fix.t.Fatalf("seed aged complete: %v", err)
		}
		rows[index] = completed
	}
	return rows
}

func (fix *fixture) agedRow(row reminders.Fire) reminders.Fire {
	fix.t.Helper()
	found, err := fix.store.FiresByPeriodKeys(context.Background(), testApp, []string{row.PeriodKey})
	if err != nil {
		fix.t.Fatal(err)
	}
	return found[row.PeriodKey]
}

func (fix *fixture) cursorCleared() bool {
	_, ok := fix.engine.agedCursors[testApp]
	return !ok
}

func TestAgedSweepCapAndResume(t *testing.T) {
	fix := newFixture(t)
	members := manyMembers(MaxAgedSweep + 1)
	rows := fix.seedAged(members, MaxAgedSweep+1)

	counts := fix.tick()
	if counts.Skipped != MaxAgedSweep {
		t.Fatalf("tick 1 skipped = %d, want %d", counts.Skipped, MaxAgedSweep)
	}
	if got := fix.agedRow(rows[MaxAgedSweep-1]); got.Status != reminders.StatusSkipped || got.Reason != reminders.ReasonStale {
		t.Fatalf("newest closed row = %+v", got)
	}
	left := fix.agedRow(rows[MaxAgedSweep])
	if left.Status != reminders.StatusFailed || left.ID != rows[MaxAgedSweep].ID {
		t.Fatalf("row left = %+v", left)
	}
	fix.tick()
	if got := fix.agedRow(rows[MaxAgedSweep]); got.Status != reminders.StatusSkipped || got.Reason != reminders.ReasonStale {
		t.Fatalf("tick 2 did not close the last row: %+v", got)
	}
	if fix.cursorCleared() {
		t.Fatal("cursor cleared before an empty read")
	}
	fix.tick()
	if !fix.cursorCleared() {
		t.Fatal("an empty read did not clear the cursor")
	}
	if fix.messages.calls() != 0 {
		t.Fatal("the sweep sent")
	}
}

// heldStore reports ClaimHeld for the listed period keys and counts the attempts.
type heldStore struct {
	reminders.Store
	mutex    sync.Mutex
	blocked  map[string]bool
	attempts int
}

func (store *heldStore) ClaimFire(ctx context.Context, claim reminders.FireClaim, now time.Time) (reminders.ClaimResult, error) {
	if store.blocked[claim.PeriodKey] {
		store.mutex.Lock()
		store.attempts++
		store.mutex.Unlock()
		return reminders.ClaimResult{Outcome: reminders.ClaimHeld}, nil
	}
	return store.Store.ClaimFire(ctx, claim, now)
}

func (store *heldStore) heldAttempts() int {
	store.mutex.Lock()
	defer store.mutex.Unlock()
	return store.attempts
}

func TestAgedSweepHeadOfLineDoesNotBlock(t *testing.T) {
	fix := newFixture(t)
	members := manyMembers(MaxAgedSweep + 1)
	rows := fix.seedAged(members, MaxAgedSweep+1)
	blocked := map[string]bool{}
	for _, row := range rows[:MaxAgedSweep] {
		blocked[row.PeriodKey] = true
	}
	store := &heldStore{Store: fix.store, blocked: blocked}
	engine, err := New(Config{
		Store: store, Messages: fix.messages, Now: fix.clock.Now,
		Logger: slog.New(slog.NewTextHandler(fix.logs, nil)),
	})
	if err != nil {
		t.Fatal(err)
	}
	fix.engine = engine

	fix.tick()
	if store.heldAttempts() != MaxAgedSweep || fix.agedRow(rows[MaxAgedSweep]).Status != reminders.StatusFailed {
		t.Fatalf("tick 1: held attempts = %d", store.heldAttempts())
	}
	fix.tick() // resumes after the blocked rows
	if got := fix.agedRow(rows[MaxAgedSweep]); got.Status != reminders.StatusSkipped || got.Reason != reminders.ReasonStale {
		t.Fatalf("closable newer row = %+v", got)
	}
	if store.heldAttempts() != MaxAgedSweep {
		t.Fatalf("tick 2 re-read the blocked rows: %d", store.heldAttempts())
	}
	fix.tick() // empty read clears the cursor
	if !fix.cursorCleared() || store.heldAttempts() != MaxAgedSweep {
		t.Fatalf("cursor cleared = %v attempts = %d", fix.cursorCleared(), store.heldAttempts())
	}
	fix.tick() // starts again from the oldest
	if store.heldAttempts() != 2*MaxAgedSweep {
		t.Fatalf("tick 4 did not restart from the oldest row: %d", store.heldAttempts())
	}
}

func TestAgedMissingTimezoneRowClosedStaleWithoutZone(t *testing.T) {
	fix := newFixture(t)
	fix.batch(testApp, []reminders.Group{zoneless(hashAlice)}, nil, []reminders.Preference{optedIn(hashAlice)})
	row := fix.seedFailed("2026-03-01", testNow.Add(-48*time.Hour), testNow.Add(-47*time.Hour))
	fix.tick()
	if got := fix.agedRow(row); got.Status != reminders.StatusSkipped || got.Reason != reminders.ReasonStale || fix.messages.calls() != 0 {
		t.Fatalf("aged missing_timezone row = %+v calls = %d", got, fix.messages.calls())
	}
}

func TestClaimedUTCRowIsNotRekeyedWhileClaimed(t *testing.T) {
	fix := newFixture(t)
	fix.batch(testApp, []reminders.Group{zoneless(hashAlice)},
		[]itemSpec{{key: "i1", typeID: "st", at: earlyStage}},
		[]reminders.Preference{{PersonHash: hashAlice, Enabled: true, TimeZone: "Europe/London"}})
	// Its slot maps to the local date 2026-03-10, but the row is still claimed.
	seeded := fix.seedClaimed(hashAlice, "2026-03-08", time.Date(2026, 3, 10, 8, 0, 0, 0, time.UTC), true, testNow.Add(-time.Minute))
	fix.tick()
	got := fix.agedRow(seeded)
	if got.Status != reminders.StatusClaimed || !got.UTCKeyed || got.PeriodKey != seeded.PeriodKey {
		t.Fatalf("claimed UTC row was touched: %+v", got)
	}
}

func TestAgedClaimedRowClosedStaleFreshOneKept(t *testing.T) {
	fix := newFixture(t)
	slot := testNow.Add(-5 * time.Hour)
	old := fix.seedClaimed(hashAlice, "2026-03-01", slot, false, testNow.Add(-10*time.Minute))
	fresh := fix.seedClaimed(hashBob, "2026-03-01", slot, false, testNow.Add(-time.Minute))
	fix.tick()
	if got := fix.agedRow(old); got.Status != reminders.StatusSkipped || got.Reason != reminders.ReasonStale {
		t.Fatalf("old claimed row = %+v", got)
	}
	if got := fix.agedRow(fresh); got.Status != reminders.StatusClaimed {
		t.Fatalf("fresh claimed row = %+v", got)
	}
}

// ---- orphans ----

const orphanCatalog = `{"version":1,"slot_minutes":15,"types":[
{"id":"st","kind":"digest","stages":["soon"],"digest_window":"state","defaults":{"enabled":true},"templates":{"title":"{count} in {group}","body":"{list}{more}"}},
{"id":"off","kind":"digest","stages":["overdue"],"digest_window":"state","defaults":{"enabled":false},"templates":{"title":"{count} in {group}","body":"{list}{more}"}}]}`

func (fix *fixture) orphanRow(hash, typeID, itemKey, date string) (reminders.Fire, bool) {
	fix.t.Helper()
	tuple := OrphanTuple(testApp, personRef(hash), testGroup, typeID, itemKey, date)
	key := PeriodKey(tuple)
	rows, err := fix.store.FiresByPeriodKeys(context.Background(), testApp, []string{key})
	if err != nil {
		fix.t.Fatal(err)
	}
	row, ok := rows[key]
	return row, ok
}

func TestOrphansForOptedInMembersAtTheirSlot(t *testing.T) {
	fix := newFixture(t)
	later := 600
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice, hashBob, hashCarol)},
		[]itemSpec{
			{key: "gone", typeID: "sl", at: hourAgo()},
			{key: "oldstage", typeID: "st", at: hourAgo()},
		},
		[]reminders.Preference{
			optedIn(hashAlice),
			optedIn(hashCarol),
		})
	fix.batch(testApp, nil, nil, []reminders.Preference{{PersonHash: hashCarol, Enabled: true, SlotMinute: &later}})
	catalog, err := reminders.ParseCatalog([]byte(orphanCatalog))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fix.store.PutCatalog(context.Background(), testApp, catalog, testNow); err != nil {
		t.Fatal(err)
	}

	fix.setNow(time.Date(2026, 3, 10, 9, 0, 0, 0, time.UTC)) // 08:00 is due, 10:00 is ahead
	fix.tick()
	typeRow, ok := fix.orphanRow(hashAlice, "sl", "gone", dateMar10)
	if !ok || typeRow.Status != reminders.StatusSkipped || typeRow.Reason != reminders.ReasonUnknownType || typeRow.Key.ItemKey != "gone" {
		t.Fatalf("unknown_type row = %+v ok=%v", typeRow, ok)
	}
	stageRow, ok := fix.orphanRow(hashAlice, "st", "oldstage", dateMar10)
	if !ok || stageRow.Reason != reminders.ReasonUnknownStage {
		t.Fatalf("unknown_stage row = %+v ok=%v", stageRow, ok)
	}
	if _, ok := fix.orphanRow(hashBob, "sl", "gone", dateMar10); ok {
		t.Fatal("opted-out member got an orphan row")
	}
	if _, ok := fix.orphanRow(hashCarol, "sl", "gone", dateMar10); ok {
		t.Fatal("slot 10:00 wrote an orphan row at 09:00")
	}

	fix.setNow(time.Date(2026, 3, 10, 10, 0, 0, 0, time.UTC))
	fix.tick()
	if _, ok := fix.orphanRow(hashCarol, "sl", "gone", dateMar10); !ok {
		t.Fatal("carol's slot did not write her orphan row")
	}
	again := fix.orphanRow
	before, _ := again(hashAlice, "sl", "gone", dateMar10)
	fix.clock.Advance(time.Minute)
	fix.tick()
	after, _ := again(hashAlice, "sl", "gone", dateMar10)
	if after.ID != before.ID || !after.ClaimedAt.Equal(before.ClaimedAt) {
		t.Fatalf("orphan row rewritten: %+v -> %+v", before, after)
	}
}

func TestOrphanSlotRoundsDownToCatalogSlotSize(t *testing.T) {
	fix := newFixture(t)
	unrounded := 615 // valid under 15-minute slots; a later 60-minute catalog rounds it down to 600 (10:00)
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{{key: "gone", typeID: "sl", at: hourAgo()}},
		[]reminders.Preference{{PersonHash: hashAlice, Enabled: true, SlotMinute: &unrounded}})
	hourly := strings.Replace(orphanCatalog, "\"slot_minutes\":15", "\"slot_minutes\":60", 1)
	catalog, err := reminders.ParseCatalog([]byte(hourly))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fix.store.PutCatalog(context.Background(), testApp, catalog, testNow); err != nil {
		t.Fatal(err)
	}
	fix.setNow(time.Date(2026, 3, 10, 9, 59, 0, 0, time.UTC))
	fix.tick()
	if _, ok := fix.orphanRow(hashAlice, "sl", "gone", dateMar10); ok {
		t.Fatal("orphan row written before the rounded slot")
	}
	fix.setNow(time.Date(2026, 3, 10, 10, 0, 0, 0, time.UTC))
	fix.tick()
	row, ok := fix.orphanRow(hashAlice, "sl", "gone", dateMar10)
	if !ok || !row.SlotAt.Equal(time.Date(2026, 3, 10, 10, 0, 0, 0, time.UTC)) {
		t.Fatalf("orphan row = %+v ok=%v", row, ok)
	}
}

func TestTerminalRowsAreNeverReclaimed(t *testing.T) {
	muted := []reminders.PreferenceItem{{ItemKey: "i1", Muted: true}}
	for _, test := range []struct {
		name  string
		items []itemSpec
		pref  reminders.Preference
	}{
		{"empty", nil, optedIn(hashAlice)},
		{"all items muted", []itemSpec{{key: "i1", typeID: "st", at: hourAgo()}},
			reminders.Preference{PersonHash: hashAlice, Enabled: true, Items: muted}},
	} {
		t.Run(test.name, func(t *testing.T) {
			fix := newFixture(t)
			fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)}, test.items, []reminders.Preference{test.pref})
			fix.tick()
			first := fix.mustRowAt(hashAlice, reminders.StatusSkipped, reminders.ReasonEmpty)
			for range 3 {
				fix.clock.Advance(time.Minute)
				fix.tick()
			}
			again := fix.mustRowAt(hashAlice, reminders.StatusSkipped, reminders.ReasonEmpty)
			if again.ID != first.ID || !again.ClaimedAt.Equal(first.ClaimedAt) || fix.messages.calls() != 0 {
				t.Fatalf("terminal row re-claimed: %+v -> %+v", first, again)
			}
		})
	}
}

func TestCancelledContextBeforeTickLogsNoFailure(t *testing.T) {
	fix := newFixture(t)
	recorder := &freshnessRecorder{}
	engine, err := New(Config{
		Store: fix.store, Messages: fix.messages, Now: fix.clock.Now, Freshness: recorder,
		Logger: slog.New(slog.NewTextHandler(fix.logs, nil)),
	})
	if err != nil {
		t.Fatal(err)
	}
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{{key: "i1", typeID: "st", at: hourAgo()}}, []reminders.Preference{optedIn(hashAlice)})
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := engine.Tick(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("tick err = %v", err)
	}
	if fix.countLogs("level=ERROR") != 0 || recorder.count() != 0 || fix.messages.calls() != 0 {
		t.Fatalf("cancelled tick logged a failure or recorded freshness: %s", fix.logs.String())
	}
}

func TestTickLogLinesCarryCountsAndDuration(t *testing.T) {
	fix := newFixture(t)
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{{key: "i1", typeID: "st", at: hourAgo()}}, []reminders.Preference{optedIn(hashAlice)})
	fix.tick()
	if fix.countLogs("reminders tick start") != 1 || fix.countLogs("reminders tick end") != 1 {
		t.Fatalf("start/end lines: %s", fix.logs.String())
	}
	var endLine string
	for _, line := range strings.Split(fix.logs.String(), "\n") {
		if strings.Contains(line, "reminders tick end") {
			endLine = line
		}
	}
	for _, field := range []string{"apps=1", "candidates=", "sent=1", "skipped=", "failed=", "bounded_apps=0", "duration_ms="} {
		if !strings.Contains(endLine, field) {
			t.Fatalf("end line lacks %q: %s", field, endLine)
		}
	}
}

func TestPausedBeatsNotOptedIn(t *testing.T) {
	fix := newFixture(t)
	fix.store.SetAppSettings(testApp, reminders.AppSettings{Paused: true})
	fix.batch(testApp, []reminders.Group{group(testGroup, hashBob)},
		[]itemSpec{{key: "i1", typeID: "st", at: hourAgo()}}, nil)
	fix.tick()
	fix.mustRowAt(hashBob, reminders.StatusSkipped, reminders.ReasonPaused)
}

// ---- Run ----

type freshnessRecorder struct {
	mutex    sync.Mutex
	times    []time.Time
	onRecord func()
}

func (recorder *freshnessRecorder) Record(at time.Time) {
	recorder.mutex.Lock()
	recorder.times = append(recorder.times, at)
	hook := recorder.onRecord
	recorder.mutex.Unlock()
	if hook != nil {
		hook()
	}
}

func (recorder *freshnessRecorder) count() int {
	recorder.mutex.Lock()
	defer recorder.mutex.Unlock()
	return len(recorder.times)
}

// listFailStore fails or panics in ListCatalogApps.
type listFailStore struct {
	reminders.Store
	onList func() error
}

func (store *listFailStore) ListCatalogApps(context.Context) ([]string, error) {
	return nil, store.onList()
}

func TestRunInvalidConfigLogsErrorAndReturns(t *testing.T) {
	logs := &lockedBuffer{}
	done := make(chan struct{})
	go func() {
		Run(context.Background(), Config{Logger: slog.New(slog.NewTextHandler(logs, nil))})
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("Run did not return on an invalid config")
	}
	if !strings.Contains(logs.String(), "level=ERROR") || !strings.Contains(logs.String(), "invalid configuration") {
		t.Fatalf("logs = %s", logs.String())
	}
}

func TestRunRecordsFreshnessAfterCompletedTick(t *testing.T) {
	fix := newFixture(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	recorder := &freshnessRecorder{onRecord: cancel}
	Run(ctx, Config{
		Store: fix.store, Messages: fix.messages, Now: fix.clock.Now, Freshness: recorder,
		Logger: slog.New(slog.NewTextHandler(fix.logs, nil)),
	})
	if recorder.count() != 1 {
		t.Fatalf("freshness records = %d", recorder.count())
	}
}

func TestFreshnessNotRecordedWhenListingFails(t *testing.T) {
	fix := newFixture(t)
	recorder := &freshnessRecorder{}
	engine, err := New(Config{
		Store:    &listFailStore{Store: fix.store, onList: func() error { return errors.New("db down") }},
		Messages: fix.messages, Now: fix.clock.Now, Freshness: recorder,
		Logger: slog.New(slog.NewTextHandler(fix.logs, nil)),
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := engine.Tick(context.Background()); err == nil {
		t.Fatal("tick swallowed the listing error")
	}
	if recorder.count() != 0 || fix.countLogs("step=list_apps") != 1 {
		t.Fatalf("records = %d logs = %s", recorder.count(), fix.logs.String())
	}
}

func TestRunRecoversPanicAndLogsValue(t *testing.T) {
	fix := newFixture(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	recorder := &freshnessRecorder{}
	Run(ctx, Config{
		Store: &listFailStore{Store: fix.store, onList: func() error {
			cancel()
			panic(fmt.Sprintf("kaboom-%d", 7))
		}},
		Messages: fix.messages, Now: fix.clock.Now, Freshness: recorder,
		Logger: slog.New(slog.NewTextHandler(fix.logs, nil)),
	})
	if recorder.count() != 0 || !strings.Contains(fix.logs.String(), "kaboom-7") {
		t.Fatalf("records = %d logs = %s", recorder.count(), fix.logs.String())
	}
}
