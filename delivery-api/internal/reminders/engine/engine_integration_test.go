//go:build integration

package engine

import (
	"context"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/message"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/pgtest"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders/remindertest"
)

const pgEngineBudget = 2 * time.Minute

// subTickNanos makes the fake clock carry nanoseconds, so the microsecond
// truncation of claimed_at is exercised by the tick-start and reclaim
// comparisons (like contractNow in the store contract tests).
const subTickNanos = 123456789 * time.Nanosecond

// newPGFixture is the unit fixture over a real Postgres store in an isolated
// schema, with a fake Messages that reports Duplicate for a key it has seen.
func newPGFixture(t *testing.T) (*fixture, *pgxpool.Pool, *dedupMessages) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), pgEngineBudget)
	t.Cleanup(cancel)
	pool := pgtest.IsolatedPool(ctx, t)
	fix := newFixtureOn(t, reminders.NewPGStore(pool))
	dedup := &dedupMessages{seen: map[string]int{}}
	fix.messages.script = dedup.script
	return fix, pool, dedup
}

// dedupMessages is the message service's idempotency: a key already submitted
// answers Duplicate.
type dedupMessages struct {
	mutex sync.Mutex
	seen  map[string]int
}

func (dedup *dedupMessages) script(_ int, envelope message.Envelope) (message.SubmitOutcome, error) {
	dedup.mutex.Lock()
	defer dedup.mutex.Unlock()
	dedup.seen[envelope.IdempotencyKey]++
	return message.SubmitOutcome{Duplicate: dedup.seen[envelope.IdempotencyKey] > 1}, nil
}

func (dedup *dedupMessages) unique() int {
	dedup.mutex.Lock()
	defer dedup.mutex.Unlock()
	return len(dedup.seen)
}

func (dedup *dedupMessages) preSeen(key string) {
	dedup.mutex.Lock()
	defer dedup.mutex.Unlock()
	dedup.seen[key]++
}

// pgSeedClaim claims a digest period of typeID as an earlier tick would have.
func (fix *fixture) pgSeedClaim(typeID, hash, date string, slotAt time.Time, utcKeyed bool, claimedAt time.Time) reminders.Fire {
	fix.t.Helper()
	tuple, key := digestKeys(testApp, hash, typeID, date)
	zone := "UTC"
	if utcKeyed {
		zone = ""
	}
	result, err := fix.store.ClaimFire(context.Background(), reminders.FireClaim{
		Key:       reminders.FireKey{AppID: testApp, Target: personRef(hash), TypeID: typeID, GroupKey: testGroup},
		PeriodKey: key, PeriodTuple: tuple, SlotAt: slotAt, Zone: zone, UTCKeyed: utcKeyed,
		ReclaimBefore: claimedAt,
	}, claimedAt)
	if err != nil {
		fix.t.Fatalf("seed claim: %v", err)
	}
	return result.Fire
}

func members(count int) []string {
	hashes := make([]string, count)
	for index := range hashes {
		hashes[index] = fmt.Sprintf("m%c%c", rune(97+index/20), rune(97+index%20)) + "aaaaaaaaaaaaa"
	}
	return hashes
}

func optedInAll(hashes []string) []reminders.Preference {
	prefs := make([]reminders.Preference, len(hashes))
	for index, hash := range hashes {
		prefs[index] = optedIn(hash)
	}
	return prefs
}

func TestPGTwoEnginesConcurrentOneEnvelopePerPeriod(t *testing.T) {
	fix, pool, dedup := newPGFixture(t)
	hashes := members(12)
	fix.batch(testApp, []reminders.Group{group(testGroup, hashes...)},
		[]itemSpec{{key: "i1", typeID: "st", at: hourAgo()}}, optedInAll(hashes))
	second, err := New(Config{
		Store: reminders.NewPGStore(pool), Messages: fix.messages, Now: fix.clock.Now,
		Logger: slog.New(slog.NewTextHandler(fix.logs, nil)),
	})
	if err != nil {
		t.Fatal(err)
	}

	start := make(chan struct{})
	var running sync.WaitGroup
	errs := make(chan error, 2)
	for _, runner := range []*Engine{fix.engine, second} {
		running.Add(1)
		go func() {
			defer running.Done()
			<-start
			if _, tickErr := runner.Tick(context.Background()); tickErr != nil {
				errs <- tickErr
			}
		}()
	}
	close(start)
	running.Wait()
	close(errs)
	for tickErr := range errs {
		t.Fatalf("tick: %v", tickErr)
	}

	if fix.messages.calls() != len(hashes) || dedup.unique() != len(hashes) {
		t.Fatalf("submits = %d, unique keys = %d, want %d of each", fix.messages.calls(), dedup.unique(), len(hashes))
	}
	for _, hash := range hashes {
		fix.wantFire(hash, "st", reminders.StatusSent, "")
	}
}

func TestPGCrashBetweenClaimAndSubmitSendsOnceWithSameKey(t *testing.T) {
	fix, _, dedup := newPGFixture(t)
	fix.setNow(testNow.Add(subTickNanos))
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice, hashBob)},
		[]itemSpec{{key: "i1", typeID: "st", at: hourAgo()}}, []reminders.Preference{optedIn(hashAlice), optedIn(hashBob)})
	slot := time.Date(2026, 3, 10, 8, 0, 0, 0, time.UTC)
	// Alice: crashed after the claim, before any Submit.
	crashed := fix.seedClaimed(hashAlice, dateMar10, slot, false, testNow.Add(-time.Minute))
	// Bob: crashed after Submit stored the message but before the ledger write.
	crashedBob := fix.seedClaimed(hashBob, dateMar10, slot, false, testNow.Add(-time.Minute))
	dedup.preSeen(crashedBob.PeriodKey)

	// Younger than ReclaimTimeout: nothing is re-claimed.
	fix.tick()
	if fix.messages.calls() != 0 {
		t.Fatalf("young claims were reclaimed: %d submits", fix.messages.calls())
	}
	fix.clock.Advance(ReclaimTimeout)
	counts := fix.tick()
	if counts.Sent != 2 || fix.messages.calls() != 2 {
		t.Fatalf("counts = %+v submits = %d", counts, fix.messages.calls())
	}
	for _, seeded := range []reminders.Fire{crashed, crashedBob} {
		row := fix.agedRow(seeded)
		if row.Status != reminders.StatusSent || row.ID != seeded.ID {
			t.Fatalf("row = %+v", row)
		}
	}
	// Alice's message is new under the same key; Bob's was a Duplicate, so only
	// one message per period exists.
	if dedup.unique() != 2 || dedup.seen[crashedBob.PeriodKey] != 2 || dedup.seen[crashed.PeriodKey] != 1 {
		t.Fatalf("seen = %v", dedup.seen)
	}
	fix.clock.Advance(time.Minute)
	fix.tick()
	if fix.messages.calls() != 2 {
		t.Fatalf("sent again after completion: %d", fix.messages.calls())
	}
}

func TestPGLostClaimNeverAdvancesCursor(t *testing.T) {
	fix, _, _ := newPGFixture(t)
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{{key: "i1", typeID: "sl", at: hourAgo()}}, []reminders.Preference{optedIn(hashAlice)})
	before := testNow.Add(-3 * time.Hour)
	key := reminders.CursorKey{AppID: testApp, Target: personRef(hashAlice), GroupKey: testGroup, TypeID: "sl"}
	if _, err := fix.store.EnsureDigestCursor(context.Background(), key, before); err != nil {
		t.Fatal(err)
	}
	tuple, periodKey := digestKeys(testApp, hashAlice, "sl", dateMar10)
	steal := func() {
		// Another instance reclaims the period while this one is inside Submit.
		result, err := fix.store.ClaimFire(context.Background(), reminders.FireClaim{
			Key:       reminders.FireKey{AppID: testApp, Target: personRef(hashAlice), TypeID: "sl", GroupKey: testGroup},
			PeriodKey: periodKey, PeriodTuple: tuple, SlotAt: time.Date(2026, 3, 10, 8, 0, 0, 0, time.UTC), Zone: "UTC",
			ReclaimBefore: testNow.Add(time.Hour),
		}, testNow.Add(time.Second))
		if err != nil || result.Outcome != reminders.ClaimReclaimed {
			t.Errorf("steal = %+v err = %v", result, err)
		}
	}
	fix.messages.script = func(int, message.Envelope) (message.SubmitOutcome, error) {
		steal()
		return message.SubmitOutcome{}, nil
	}
	fix.tick()
	if fix.messages.calls() != 1 {
		t.Fatalf("calls = %d", fix.messages.calls())
	}
	cursor, err := fix.store.GetDigestCursor(context.Background(), key)
	if err != nil || !cursor.LastDigestAt.Equal(before) {
		t.Fatalf("cursor = %v err = %v, want unchanged %v", cursor.LastDigestAt, err, before)
	}
	fix.wantFire(hashAlice, "sl", reminders.StatusClaimed, "")
}

// TestPGRoutingOutcomesRoundTrip completes a sent/sent_fallback row and a
// failed/destination_unavailable row through the real store (CHECK constraints)
// and re-claims the latter.
func TestPGRoutingOutcomesRoundTrip(t *testing.T) {
	fix, _, _ := newPGFixture(t)
	id := int64(41)
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice, hashBob)},
		[]itemSpec{{key: "i1", typeID: "st", at: hourAgo()}},
		[]reminders.Preference{
			withTypeOverride(optedIn(hashAlice), reminders.PreferenceType{TypeID: "st", Routing: "both", PersonalDestinationIDs: []int64{id}}),
			withTypeOverride(optedIn(hashBob), reminders.PreferenceType{TypeID: "st", Routing: "personal", PersonalDestinationIDs: []int64{id}}),
		})
	fix.messages.script = func(_ int, envelope message.Envelope) (message.SubmitOutcome, error) {
		if envelope.ToRecipientVia != message.RecipientViaNtfy {
			return message.SubmitOutcome{}, message.ErrPersonalDestinationUnavailable
		}
		return message.SubmitOutcome{}, nil
	}
	fix.tick()
	alice := fix.wantFire(hashAlice, "st", reminders.StatusSent, "")
	if alice.Outcome != reminders.OutcomeSentFallback {
		t.Fatalf("alice outcome = %s", alice.Outcome)
	}
	bob := fix.wantFire(hashBob, "st", reminders.StatusFailed, reminders.ReasonDestinationUnavailable)
	fix.messages.script = nil
	fix.clock.Advance(time.Minute)
	fix.tick()
	again := fix.wantFire(hashBob, "st", reminders.StatusSent, "")
	if again.ID != bob.ID {
		t.Fatalf("re-claim changed row %d -> %d", bob.ID, again.ID)
	}
}

func TestPGSentCommitsCursorAndLedgerTogether(t *testing.T) {
	fix, _, _ := newPGFixture(t)
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{{key: "i1", typeID: "sl", at: hourAgo()}}, []reminders.Preference{optedIn(hashAlice)})
	before := testNow.Add(-3 * time.Hour)
	if _, err := fix.store.EnsureDigestCursor(context.Background(), reminders.CursorKey{
		AppID: testApp, Target: personRef(hashAlice), GroupKey: testGroup, TypeID: "sl",
	}, before); err != nil {
		t.Fatal(err)
	}
	fix.tick()
	fix.wantFire(hashAlice, "sl", reminders.StatusSent, "")
	if got := fix.cursor("sl", testGroup); !got.After(before) {
		t.Fatalf("cursor = %v, want advanced past %v", got, before)
	}
}

// An off-type digest over the real store carries only the switched-on item.
func TestPGOffTypeDigestCarriesOnlySwitchedOnItem(t *testing.T) {
	fix, _, _ := newPGFixture(t)
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{{key: "a", typeID: "off", at: hourAgo()}, {key: "b", typeID: "off", at: hourAgo()}},
		[]reminders.Preference{withItemOverride(optedIn(hashAlice), itemOn("a"))})
	fix.tick()
	fix.wantFire(hashAlice, "off", reminders.StatusSent, "")
	if body := fix.envelopeFor(hashAlice).Display.Body; body != "- a" {
		t.Fatalf("body = %q, want only the switched-on item", body)
	}
}

// The group url column reaches the engine through loadGroups and becomes the digest click url.
func TestPGDigestClickURLIsTheStoredGroupURL(t *testing.T) {
	fix, _, _ := newPGFixture(t)
	fix.batch(testApp, []reminders.Group{groupWithURL(householdURL, hashAlice)},
		[]itemSpec{{key: "i1", typeID: "st", at: hourAgo()}}, []reminders.Preference{optedIn(hashAlice)})
	fix.tick()
	if got := fix.envelopeFor(hashAlice).Display.URL; got != householdURL {
		t.Fatalf("url = %q, want %q", got, householdURL)
	}
}

func TestPGStaleClaimedAndAgedFailedRowsClosedStale(t *testing.T) {
	fix, _, _ := newPGFixture(t)
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice, hashBob, hashCarol)},
		[]itemSpec{{key: "i1", typeID: "sl", at: hourAgo()}},
		[]reminders.Preference{optedIn(hashAlice), optedIn(hashBob), optedIn(hashCarol)})
	before := testNow.Add(-3 * time.Hour)
	for _, hash := range []string{hashAlice, hashBob} {
		if _, err := fix.store.EnsureDigestCursor(context.Background(), reminders.CursorKey{
			AppID: testApp, Target: personRef(hash), GroupKey: testGroup, TypeID: "sl",
		}, before); err != nil {
			t.Fatal(err)
		}
	}
	slotToday := time.Date(2026, 3, 10, 8, 0, 0, 0, time.UTC)
	slotOld := time.Date(2026, 3, 1, 8, 0, 0, 0, time.UTC)
	// Crashed after the claim; the clock then passes ReclaimTimeout and CatchUpWindow.
	today := fix.pgSeedClaim("sl", hashAlice, dateMar10, slotToday, false, testNow.Add(-time.Minute))
	// A slot older than yesterday in the resolved zone.
	older := fix.pgSeedClaim("sl", hashBob, "2026-03-01", slotOld, false, testNow.Add(-time.Minute))
	// An aged failed row.
	failed := fix.seedFailed("2026-03-02", time.Date(2026, 3, 2, 8, 0, 0, 0, time.UTC), testNow.Add(-time.Minute))
	fix.setNow(testNow.Add(4*time.Hour + subTickNanos))
	fix.tick()

	for name, seeded := range map[string]reminders.Fire{"today": today, "older": older, "failed": failed} {
		row := fix.agedRow(seeded)
		if seeded.PeriodKey != row.PeriodKey || row.ID != seeded.ID {
			t.Fatalf("%s: row = %+v", name, row)
		}
		if row.Status != reminders.StatusSkipped || row.Reason != reminders.ReasonStale {
			t.Fatalf("%s: row = %+v", name, row)
		}
	}
	if fix.messages.calls() != 0 {
		t.Fatalf("stale rows sent %d envelopes", fix.messages.calls())
	}
	for _, hash := range []string{hashAlice, hashBob} {
		cursor, err := fix.store.GetDigestCursor(context.Background(), reminders.CursorKey{
			AppID: testApp, Target: personRef(hash), GroupKey: testGroup, TypeID: "sl",
		})
		if err != nil || !cursor.LastDigestAt.Equal(before) {
			t.Fatalf("cursor for %s = %v err = %v, want unchanged", hash, cursor.LastDigestAt, err)
		}
	}
}

func TestPGExpiredItemExcludedUnexpiredControlSent(t *testing.T) {
	fix, _, _ := newPGFixture(t)
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{
			{key: "gone", typeID: "st", at: testNow.Add(-8 * 24 * time.Hour)},
			{key: "live", typeID: "st", at: hourAgo()},
		}, []reminders.Preference{optedIn(hashAlice)})
	fix.tick()
	if fix.messages.calls() != 1 {
		t.Fatalf("calls = %d", fix.messages.calls())
	}
	envelope := fix.envelopeFor(hashAlice)
	if envelope.Display.Body != "- live" || envelope.Display.Title != "1 in Home" {
		t.Fatalf("digest = %q / %q", envelope.Display.Title, envelope.Display.Body)
	}
}

func TestPGCapBoundaryWithNanosecondClock(t *testing.T) {
	fix, pool, _ := newPGFixture(t)
	capTwo := 2
	if err := remindertest.SeedAppSettings(context.Background(), pool, testApp, reminders.AppSettings{SendCapOverride: &capTwo}); err != nil {
		t.Fatal(err)
	}
	// The engine reads the real settings table, not the wrapper's map.
	engine, err := New(Config{
		Store: reminders.NewPGStore(pool), Messages: fix.messages, Now: fix.clock.Now,
		Logger: slog.New(slog.NewTextHandler(fix.logs, nil)),
	})
	if err != nil {
		t.Fatal(err)
	}
	fix.engine = engine
	fix.setNow(testNow.Add(subTickNanos))
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice, hashBob, hashCarol, hashDave)},
		[]itemSpec{{key: "i1", typeID: "st", at: hourAgo()}},
		[]reminders.Preference{optedIn(hashAlice), optedIn(hashBob), optedIn(hashCarol), optedIn(hashDave)})

	counts := fix.tick()
	if counts.Sent != 2 || fix.messages.calls() != 2 {
		t.Fatalf("counts = %+v calls = %d", counts, fix.messages.calls())
	}
	sent, overCap := 0, 0
	for _, hash := range []string{hashAlice, hashBob, hashCarol, hashDave} {
		row, ok := fix.fire(testApp, hash, "st", testNow)
		if !ok {
			t.Fatalf("no row for %s", hash)
		}
		switch {
		case row.Status == reminders.StatusSent:
			sent++
		case row.Status == reminders.StatusFailed && row.Reason == reminders.ReasonOverCap:
			overCap++
		default:
			t.Fatalf("row %s = %s/%s", hash, row.Status, row.Reason)
		}
	}
	if sent != 2 || overCap != 2 {
		t.Fatalf("sent = %d over_cap = %d", sent, overCap)
	}
	// A fresh tick-start count: the over_cap rows send.
	fix.clock.Advance(59 * time.Second)
	fix.tick()
	if fix.messages.calls() != 4 {
		t.Fatalf("calls = %d, want 4", fix.messages.calls())
	}
	for _, hash := range []string{hashAlice, hashBob, hashCarol, hashDave} {
		row, _ := fix.fire(testApp, hash, "st", testNow)
		if row.Status != reminders.StatusSent {
			t.Fatalf("row %s = %s/%s", hash, row.Status, row.Reason)
		}
	}
}

func TestPGMissingTimezoneThenZoneSendsOnceUnderLocalKey(t *testing.T) {
	fix, _, dedup := newPGFixture(t)
	fix.setNow(testNow.Add(subTickNanos))
	fix.batch(testApp, []reminders.Group{zoneless(hashAlice)},
		[]itemSpec{{key: "i1", typeID: "st", at: hourAgo()}}, []reminders.Preference{optedIn(hashAlice)})
	fix.tick()
	first := fix.wantFire(hashAlice, "st", reminders.StatusFailed, reminders.ReasonMissingTimezone)
	if !first.UTCKeyed || fix.messages.calls() != 0 {
		t.Fatalf("row = %+v calls = %d", first, fix.messages.calls())
	}
	fix.batch(testApp, nil, nil, []reminders.Preference{{PersonHash: hashAlice, Enabled: true, TimeZone: "Europe/London"}})
	fix.clock.Advance(time.Minute)
	fix.tick()
	sent := fix.wantFire(hashAlice, "st", reminders.StatusSent, "")
	if sent.ID != first.ID || sent.UTCKeyed || sent.Zone != "Europe/London" {
		t.Fatalf("row = %+v", sent)
	}
	fix.clock.Advance(time.Minute)
	fix.tick()
	if fix.messages.calls() != 1 || dedup.unique() != 1 {
		t.Fatalf("calls = %d unique = %d", fix.messages.calls(), dedup.unique())
	}
}

// tokyoRekeyFixture is the east-of-UTC fixture: an Asia/Tokyo person at 20:00
// local and a UTC-keyed missing_timezone row whose slot_at is 20:00 UTC on
// 2026-03-09 (local date 2026-03-10, local slot 11:00 UTC on 2026-03-10).
func tokyoRekeyFixture(t *testing.T, now time.Time) (*fixture, reminders.Fire, *dedupMessages) {
	t.Helper()
	fix, _, dedup := newPGFixture(t)
	fix.setNow(now)
	slotMinute := 1200
	fix.batch(testApp, []reminders.Group{zoneless(hashAlice)},
		[]itemSpec{{key: "i1", typeID: "st", at: earlyStage}},
		[]reminders.Preference{{PersonHash: hashAlice, Enabled: true, TimeZone: "Asia/Tokyo", SlotMinute: &slotMinute}})
	seeded := fix.seedFailed(dateMar9, time.Date(2026, 3, 9, 20, 0, 0, 0, time.UTC), now.Add(-time.Hour))
	return fix, seeded, dedup
}

func TestPGRekeyTokyoDue(t *testing.T) {
	fix, seeded, dedup := tokyoRekeyFixture(t, time.Date(2026, 3, 10, 12, 0, 0, 0, time.UTC).Add(subTickNanos))
	fix.tick()
	row, ok := fix.rowAt(hashAlice, dateMar10)
	if !ok || row.ID != seeded.ID || row.Status != reminders.StatusSent || row.UTCKeyed || row.Zone != "Asia/Tokyo" {
		t.Fatalf("rekeyed row = %+v ok=%v", row, ok)
	}
	if old, ok := fix.rowAt(hashAlice, dateMar9); ok && old.ID == seeded.ID {
		t.Fatal("row kept the UTC-date key")
	}
	_, wantKey := digestKeys(testApp, hashAlice, "st", dateMar10)
	if fix.messages.calls() != 1 || dedup.seen[wantKey] != 1 {
		t.Fatalf("calls = %d seen = %v", fix.messages.calls(), dedup.seen)
	}
}

func TestPGRekeyTokyoStale(t *testing.T) {
	fix, seeded, _ := tokyoRekeyFixture(t, time.Date(2026, 3, 10, 15, 0, 0, 0, time.UTC).Add(subTickNanos))
	fix.tick()
	row, ok := fix.rowAt(hashAlice, dateMar10)
	if !ok || row.ID != seeded.ID || row.Status != reminders.StatusSkipped || row.Reason != reminders.ReasonStale || row.UTCKeyed {
		t.Fatalf("rekeyed row = %+v ok=%v", row, ok)
	}
	if fix.messages.calls() != 0 {
		t.Fatalf("stale rekey sent %d envelopes", fix.messages.calls())
	}
}

func TestPGRekeyTokyoMerged(t *testing.T) {
	now := time.Date(2026, 3, 10, 12, 0, 0, 0, time.UTC).Add(subTickNanos)
	fix, seeded, _ := tokyoRekeyFixture(t, now)
	// The D+1 local key already has a closed row.
	local := fix.seedClaimed(hashAlice, dateMar10, time.Date(2026, 3, 10, 11, 0, 0, 0, time.UTC), false, now.Add(-30*time.Minute))
	if _, err := fix.store.CompleteFire(context.Background(), reminders.FireCompletion{
		ID: local.ID, ClaimedAt: local.ClaimedAt, Status: reminders.StatusSent, Outcome: reminders.OutcomeSent,
	}, now.Add(-30*time.Minute)); err != nil {
		t.Fatal(err)
	}
	fix.tick()
	if fix.messages.calls() != 0 {
		t.Fatalf("merge sent %d envelopes", fix.messages.calls())
	}
	row, ok := fix.rowAt(hashAlice, dateMar10)
	if !ok || row.ID != local.ID || row.Status != reminders.StatusSent {
		t.Fatalf("local row = %+v ok=%v", row, ok)
	}
	found, err := fix.store.FiresByPeriodKeys(context.Background(), testApp, []string{seeded.PeriodKey})
	if err != nil {
		t.Fatal(err)
	}
	if got, ok := found[seeded.PeriodKey]; ok && got.ID == seeded.ID {
		t.Fatalf("UTC row %d was not deleted: %+v", seeded.ID, got)
	}
}

// secondEngine is a second loop copy over the same pool and messages.
func (fix *fixture) secondEngine(pool *pgxpool.Pool) *Engine {
	fix.t.Helper()
	second, err := New(Config{
		Store: reminders.NewPGStore(pool), Messages: fix.messages, Now: fix.clock.Now,
		Logger: slog.New(slog.NewTextHandler(fix.logs, nil)),
	})
	if err != nil {
		fix.t.Fatal(err)
	}
	return second
}

func TestPGTwoEnginesOneEnvelopePerPingAndLookaheadWeek(t *testing.T) {
	fix, pool, dedup := newPGFixture(t)
	fix.putCatalog(testApp, longPingLookaheadCatalog)
	fix.setNow(mondayNow())
	hashes := members(12)
	fix.batch(testApp, []reminders.Group{group(testGroup, hashes...)},
		[]itemSpec{
			{key: "i1", typeID: "p_once", at: utc(time.March, 9, 7, 0)},
			{key: "i2", typeID: "la", at: utc(time.March, 12, 9, 0)},
		}, optedInAll(hashes))
	second := fix.secondEngine(pool)

	for round := 0; round < 2; round++ {
		start := make(chan struct{})
		var running sync.WaitGroup
		errs := make(chan error, 2)
		for _, runner := range []*Engine{fix.engine, second} {
			running.Add(1)
			go func() {
				defer running.Done()
				<-start
				if _, tickErr := runner.Tick(context.Background()); tickErr != nil {
					errs <- tickErr
				}
			}()
		}
		close(start)
		running.Wait()
		close(errs)
		for tickErr := range errs {
			t.Fatalf("tick: %v", tickErr)
		}
		fix.clock.Advance(time.Minute)
	}

	want := 2 * len(hashes)
	if fix.messages.calls() != want || dedup.unique() != want {
		t.Fatalf("submits = %d, unique keys = %d, want %d of each", fix.messages.calls(), dedup.unique(), want)
	}
	week := ISOWeek("2026-03-09")
	for _, hash := range hashes {
		fix.wantFireTuple(pingTupleOf(hash, "p_once", "i1", onceCadence, ""), reminders.StatusSent, "")
		fix.wantFireTuple(lookaheadTupleOf(hash, week), reminders.StatusSent, "")
	}
}

func TestPGPingRepushBumpsEpochAndRearms(t *testing.T) {
	fix, _, dedup := newPGFixture(t)
	fix.putCatalog(testApp, longPingCatalog)
	spec := itemSpec{key: "i1", typeID: "p_once", at: todayStage()}
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)}, []itemSpec{spec},
		[]reminders.Preference{optedIn(hashAlice)})
	fix.tick()
	fix.wantFireTuple(PingTuple(testApp, personTarget(hashAlice), testGroup, "p_once", "i1", "overdue", 0, onceCadence, ""), reminders.StatusSent, "")

	fix.repush(testApp, spec)
	fix.clock.Advance(time.Minute)
	fix.tick()
	if fix.messages.calls() != 1 || dedup.unique() != 1 {
		t.Fatalf("calls = %d unique = %d after an unchanged re-push, want 1 and 1", fix.messages.calls(), dedup.unique())
	}

	spec.at = todayStage().Add(30 * time.Minute)
	fix.repush(testApp, spec)
	fix.clock.Advance(time.Minute)
	fix.tick()
	if fix.messages.calls() != 2 || dedup.unique() != 2 {
		t.Fatalf("calls = %d unique = %d after a changed instant, want 2 and 2", fix.messages.calls(), dedup.unique())
	}
	fix.wantFireTuple(PingTuple(testApp, personTarget(hashAlice), testGroup, "p_once", "i1", "overdue", 1, onceCadence, ""), reminders.StatusSent, "")
	fix.wantFireTuple(PingTuple(testApp, personTarget(hashAlice), testGroup, "p_once", "i1", "overdue", 0, onceCadence, ""), reminders.StatusSent, "")
}

func TestPGPingReasonRowsRoundTrip(t *testing.T) {
	fix, _, _ := newPGFixture(t)
	fix.putCatalog(testApp, longPingCatalog)
	people := []string{hashAlice, hashBob, hashCarol, hashDave, hashEve}
	prefs := []reminders.Preference{
		optedIn(hashAlice), optedIn(hashBob), optedIn(hashCarol),
		withItemOverride(optedIn(hashDave), reminders.PreferenceItem{ItemKey: "i1", Muted: true}),
		withItemOverride(optedIn(hashEve), reminders.PreferenceItem{ItemKey: "i1", Enabled: boolPtr(false)}),
	}
	fix.batch(testApp, []reminders.Group{group(testGroup, people...)},
		[]itemSpec{{
			key: "i1", typeID: "p_once", at: todayStage(), actor: hashCarol,
			audience: []string{hashAlice, hashCarol, hashDave, hashEve},
		}}, prefs)
	fix.tick()
	want := map[string]reminders.Reason{
		hashBob: reminders.ReasonNotAudience, hashCarol: reminders.ReasonActorExcluded,
		hashDave: reminders.ReasonMuted, hashEve: reminders.ReasonDisabled,
	}
	for person, reason := range want {
		row := fix.wantFireTuple(pingTupleOf(person, "p_once", "i1", onceCadence, ""), reminders.StatusSkipped, reason)
		if row.Key.ItemKey != "i1" || row.Key.GroupKey != testGroup {
			t.Fatalf("%s row key = %+v, want item i1 and group %s", reason, row.Key, testGroup)
		}
	}
	fix.wantFireTuple(pingTupleOf(hashAlice, "p_once", "i1", onceCadence, ""), reminders.StatusSent, "")
	if fix.messages.calls() != 1 {
		t.Fatalf("calls = %d, want only alice sent", fix.messages.calls())
	}
}

func TestPGGroupRowAndCursorRoundTrip(t *testing.T) {
	fix, pool, _ := newPGFixture(t)
	var destinationID int64
	err := pool.QueryRow(context.Background(),
		`INSERT INTO destinations (name, type, sealed_secrets, owner_kind, owner_app_id)
VALUES ('app1_pg_group_chan', 'webhook', '\x00', 'app', $1) RETURNING id`, testApp).Scan(&destinationID)
	if err != nil {
		t.Fatalf("seed destination: %v", err)
	}
	fix.engine.config.Destinations = &fakeDestinations{byID: map[int64]registry.AppDestination{destinationID: activeDest("app1_pg_group_chan")}}
	fix.batch(testApp, []reminders.Group{withDests(group(testGroup), gdest(destinationID, "sl"))},
		[]itemSpec{{key: "i1", typeID: "sl", at: hourAgo()}}, nil)
	before := testNow.Add(-3 * time.Hour)
	if _, err := fix.store.EnsureDigestCursor(context.Background(), reminders.CursorKey{
		AppID: testApp, Target: groupTarget(destinationID), GroupKey: testGroup, TypeID: "sl",
	}, before); err != nil {
		t.Fatal(err)
	}

	fix.tick()

	row := fix.wantGroupFire(destinationID, testGroup, "sl", reminders.StatusSent, "")
	if row.Key.Target.Kind != reminders.TargetGroupDestination || row.Key.Target.Ref != fmt.Sprint(destinationID) {
		t.Fatalf("stored target = %+v", row.Key.Target)
	}
	if at, ok := fix.groupCursor(destinationID, testGroup, "sl"); !ok || !at.After(before) {
		t.Fatalf("group cursor = %v %v, want advanced past %v", at, ok, before)
	}
	if got := fix.envelopesTo("app1_pg_group_chan"); len(got) != 1 {
		t.Fatalf("group envelopes = %d, want 1", len(got))
	}
}

func TestPGLongIDTuplesFitTheCheck(t *testing.T) {
	fix, _, _ := newPGFixture(t)
	long := func(letter string) string { return strings.Repeat(letter, 128) }
	// The person is a fixed-width hash; group, type, item and stage are free ids.
	person, groupKey, typeID, itemKey, stage := hashAlice, long("g"), long("t"), long("i"), long("s")
	slot := utc(time.March, 10, 8, 0)
	tuples := map[string]string{
		"ping":      PingTuple(testApp, personTarget(person), groupKey, typeID, itemKey, stage, 2147483647, reminders.Cadence{Every: reminders.CatalogEveryNDays, Days: 366}, "2026-03-10"),
		"lookahead": LookaheadTuple(testApp, personTarget(person), groupKey, typeID, "2026-W11"),
	}
	for name, tuple := range tuples {
		if len(tuple) > 2048 {
			t.Fatalf("%s tuple is %d bytes, over the 2048 CHECK", name, len(tuple))
		}
		key := ""
		if name == "ping" {
			key = itemKey
		}
		result, err := fix.store.ClaimFire(context.Background(), reminders.FireClaim{
			Key:       reminders.FireKey{AppID: testApp, Target: personRef(person), TypeID: typeID, GroupKey: groupKey, ItemKey: key},
			PeriodKey: PeriodKey(tuple), PeriodTuple: tuple, SlotAt: slot, Zone: "UTC",
			ReclaimBefore: slot,
		}, slot)
		if err != nil || !result.Won() {
			t.Fatalf("%s claim (%d-byte tuple): won=%v err=%v", name, len(tuple), result.Won(), err)
		}
		rows, err := fix.store.FiresByPeriodKeys(context.Background(), testApp, []string{PeriodKey(tuple)})
		if err != nil || rows[PeriodKey(tuple)].PeriodTuple != tuple || len(tuple) < 300 {
			t.Fatalf("%s read back: err=%v stored tuple matches=%v len=%d", name, err, rows[PeriodKey(tuple)].PeriodTuple == tuple, len(tuple))
		}
	}
}

// useRealSettings points the fixture's engine at the real Postgres settings table (the remindertest wrapper keeps its
// own settings map, which a write through the store would not reach) and returns that store for settings writes.
func (fix *fixture) useRealSettings(pool *pgxpool.Pool) reminders.Store {
	fix.t.Helper()
	fix.engine = fix.secondEngine(pool)
	return reminders.NewPGStore(pool)
}

func TestPGOperatorPauseHonouredByNextTickAndResumeDoesNotCatchUp(t *testing.T) {
	const otherApp = "app2"
	fix, pool, _ := newPGFixture(t)
	store := fix.useRealSettings(pool)
	fix.putCatalog(testApp, digestPingCatalog)
	fix.putApp(otherApp)
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{
			{key: "i1", typeID: "dg", at: hourAgo()},
			{key: "i2", typeID: "p_once", at: todayStage()},
		}, []reminders.Preference{optedIn(hashAlice)})
	fix.batch(otherApp, []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{{key: "i1", typeID: "st", at: hourAgo()}}, []reminders.Preference{optedIn(hashAlice)})

	paused := true
	if _, err := store.UpdateAppSettings(context.Background(), testApp, reminders.AppSettingsPatch{Paused: &paused}, testNow); err != nil {
		t.Fatalf("pause: %v", err)
	}
	fix.tick()
	if fix.messages.calls() != 1 {
		t.Fatalf("calls = %d, want only the other app's digest", fix.messages.calls())
	}
	fix.wantFireTuple(pingTupleOf(hashAlice, "p_once", "i2", onceCadence, ""), reminders.StatusSkipped, reminders.ReasonPaused)
	if row, ok := fix.fire(testApp, hashAlice, "dg", testNow); !ok || row.Status != reminders.StatusSkipped || row.Reason != reminders.ReasonPaused {
		t.Fatalf("paused digest row = %+v ok = %v, want skipped/paused", row, ok)
	}
	if row, ok := fix.fire(otherApp, hashAlice, "st", testNow); !ok || row.Status != reminders.StatusSent {
		t.Fatalf("other app row = %+v ok = %v, want sent", row, ok)
	}

	paused = false
	if _, err := store.UpdateAppSettings(context.Background(), testApp, reminders.AppSettingsPatch{Paused: &paused}, testNow); err != nil {
		t.Fatalf("resume: %v", err)
	}
	fix.clock.Advance(time.Minute)
	fix.tick()
	if fix.messages.calls() != 1 {
		t.Fatalf("calls = %d after resume, want 1: a resume must not catch up the paused slots", fix.messages.calls())
	}
	fix.wantFireTuple(pingTupleOf(hashAlice, "p_once", "i2", onceCadence, ""), reminders.StatusSkipped, reminders.ReasonPaused)
	if row, _ := fix.fire(testApp, hashAlice, "dg", testNow); row.Status != reminders.StatusSkipped || row.Reason != reminders.ReasonPaused {
		t.Fatalf("digest row after resume = %s/%s, want skipped/paused", row.Status, row.Reason)
	}
}

func TestPGOperatorCapOverrideBeatsCatalogAndClearingRestoresIt(t *testing.T) {
	fix, pool, _ := newPGFixture(t)
	store := fix.useRealSettings(pool)
	fix.putCatalog(testApp, strings.Replace(catalogDoc, `"slot_minutes":15,`, `"slot_minutes":15,"caps":{"sends_per_tick":5},`, 1))
	people := []string{hashAlice, hashBob, hashCarol}
	fix.batch(testApp, []reminders.Group{group(testGroup, people...)},
		[]itemSpec{{key: "i1", typeID: "st", at: hourAgo()}}, optedInAll(people))

	capTwo := 2
	if _, err := store.UpdateAppSettings(context.Background(), testApp,
		reminders.AppSettingsPatch{SetCapOverride: true, CapOverride: &capTwo}, testNow); err != nil {
		t.Fatalf("override: %v", err)
	}
	counts := fix.tick()
	if counts.Sent != 2 || fix.messages.calls() != 2 {
		t.Fatalf("counts = %+v calls = %d, want 2 sent under the override", counts, fix.messages.calls())
	}
	sent, overCap := 0, 0
	for _, hash := range people {
		row, ok := fix.fire(testApp, hash, "st", testNow)
		if !ok {
			t.Fatalf("no row for %s", hash)
		}
		switch {
		case row.Status == reminders.StatusSent:
			sent++
		case row.Status == reminders.StatusFailed && row.Reason == reminders.ReasonOverCap:
			overCap++
		default:
			t.Fatalf("row %s = %s/%s", hash, row.Status, row.Reason)
		}
	}
	if sent != 2 || overCap != 1 {
		t.Fatalf("sent = %d over_cap = %d, want 2 and 1", sent, overCap)
	}

	if _, err := store.UpdateAppSettings(context.Background(), testApp,
		reminders.AppSettingsPatch{SetCapOverride: true}, testNow); err != nil {
		t.Fatalf("clear override: %v", err)
	}
	fix.clock.Advance(59 * time.Second)
	fix.tick()
	if fix.messages.calls() != 3 {
		t.Fatalf("calls = %d after clearing, want 3 (the catalog cap of 5 sends the third)", fix.messages.calls())
	}
	for _, hash := range people {
		if row, _ := fix.fire(testApp, hash, "st", testNow); row.Status != reminders.StatusSent {
			t.Fatalf("row %s = %s/%s after clearing, want sent", hash, row.Status, row.Reason)
		}
	}
}
