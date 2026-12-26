package engine

import (
	"context"
	"errors"
	"log/slog"
	"regexp"
	"sync"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/message"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
)

func TestNewValidation(t *testing.T) {
	store := reminders.NewMemStore()
	if _, err := New(Config{Messages: &fakeMessages{}}); err == nil {
		t.Error("nil store accepted")
	}
	if _, err := New(Config{Store: store}); err == nil {
		t.Error("nil messages accepted")
	}
	built, err := New(Config{Store: store, Messages: &fakeMessages{}})
	if err != nil {
		t.Fatal(err)
	}
	if built.config.Interval != Tick {
		t.Errorf("interval = %v, want %v", built.config.Interval, Tick)
	}
	if built.config.Now == nil || built.config.Logger == nil {
		t.Error("optional fields not defaulted")
	}
}

func mustLoad(t *testing.T, name string) *time.Location {
	t.Helper()
	location, err := time.LoadLocation(name)
	if err != nil {
		t.Fatalf("load %s: %v", name, err)
	}
	return location
}

func TestPeriodKeyShapeAndDistinctness(t *testing.T) {
	pattern := regexp.MustCompile(`^rem1:[0-9a-f]{64}$`)
	tuples := []string{
		PeriodTuple("a,b", "c"),
		PeriodTuple("a", "b,c"),
		PeriodTuple("a b", `q"uote`, "héllo✓"),
		PeriodTuple("<&>", "x"),
	}
	seen := map[string]bool{}
	for _, tuple := range tuples {
		key := PeriodKey(tuple)
		if !pattern.MatchString(key) {
			t.Fatalf("key %q has the wrong shape", key)
		}
		if err := message.ValidateIdempotencyKey(key); err != nil {
			t.Fatalf("key %q refused: %v", key, err)
		}
		if seen[key] {
			t.Fatalf("duplicate key for %q", tuple)
		}
		seen[key] = true
	}
	if got := PeriodTuple("a", "<&>"); got != `["a","<&>"]` {
		t.Fatalf("tuple not readable: %s", got)
	}
}

func TestDigestTupleHoldsNoSlotOrZone(t *testing.T) {
	target := reminders.Target{Kind: reminders.TargetPerson, Ref: "p1"}
	tuple := DigestTuple("app", target, "g", "chores", "2026-11-01")
	want := `["digest","app","person","p1","g","chores","2026-11-01"]`
	if tuple != want {
		t.Fatalf("got %s want %s", tuple, want)
	}
	orphan := OrphanTuple("app", target, "g", "t", "item", "2026-11-01")
	if orphan != `["orphan","app","person","p1","g","t","item","2026-11-01"]` {
		t.Fatalf("orphan tuple %s", orphan)
	}
}

func TestResolveZone(t *testing.T) {
	person := &reminders.Preference{TimeZone: "Asia/Tokyo"}
	badPerson := &reminders.Preference{TimeZone: "Not/AZone"}
	group := reminders.Group{TimeZone: "Europe/Paris"}
	badGroup := reminders.Group{TimeZone: "Not/AZone"}
	cases := []struct {
		name       string
		preference *reminders.Preference
		group      reminders.Group
		wantName   string
		wantOK     bool
	}{
		{"none", nil, reminders.Group{}, "", false},
		{"person beats group", person, group, "Asia/Tokyo", true},
		{"group only", nil, group, "Europe/Paris", true},
		{"empty person zone uses group", &reminders.Preference{}, group, "Europe/Paris", true},
		{"bad person zone does not fall through", badPerson, group, "", false},
		{"bad group zone no person zone", nil, badGroup, "", false},
		{"person zone beats bad group zone", person, badGroup, "Asia/Tokyo", true},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			location, name, ok := ResolveZone(testCase.preference, testCase.group)
			if ok != testCase.wantOK || name != testCase.wantName || (location != nil) != testCase.wantOK {
				t.Fatalf("got (%v, %q, %v)", location, name, ok)
			}
		})
	}
}

func TestSlotMinute(t *testing.T) {
	ninety := 97
	cases := []struct {
		name       string
		preference *reminders.Preference
		size       int
		want       int
	}{
		{"default", nil, 15, 480},
		{"nil slot", &reminders.Preference{}, 15, 480},
		{"rounded down", &reminders.Preference{SlotMinute: &ninety}, 15, 90},
		{"size 60", &reminders.Preference{SlotMinute: &ninety}, 60, 60},
	}
	for _, testCase := range cases {
		if got := SlotMinute(testCase.preference, testCase.size); got != testCase.want {
			t.Errorf("%s: got %d want %d", testCase.name, got, testCase.want)
		}
	}
}

func TestSlotInstantDST(t *testing.T) {
	newYork := mustLoad(t, "America/New_York")
	cases := []struct {
		name   string
		date   string
		minute int
		want   time.Time
	}{
		{"fall-back 01:30 is the EDT one", "2026-11-01", 90, time.Date(2026, 11, 1, 5, 30, 0, 0, time.UTC)},
		{"spring-forward 02:30 is 03:00 EDT", "2026-03-08", 150, time.Date(2026, 3, 8, 7, 0, 0, 0, time.UTC)},
		{"spring-forward 03:15 normal", "2026-03-08", 195, time.Date(2026, 3, 8, 7, 15, 0, 0, time.UTC)},
		{"winter", "2026-01-15", 480, time.Date(2026, 1, 15, 13, 0, 0, 0, time.UTC)},
		{"summer", "2026-07-15", 480, time.Date(2026, 7, 15, 12, 0, 0, 0, time.UTC)},
	}
	for _, testCase := range cases {
		got := SlotInstant(testCase.date, testCase.minute, newYork)
		if !got.Equal(testCase.want) {
			t.Errorf("%s: got %s want %s", testCase.name, got.UTC(), testCase.want)
		}
	}
	if !SlotInstant("garbage", 0, newYork).IsZero() {
		t.Error("bad date should give the zero time")
	}
	utc := SlotInstant("2026-11-01", 90, time.UTC)
	if !utc.Equal(time.Date(2026, 11, 1, 1, 30, 0, 0, time.UTC)) {
		t.Errorf("utc slot %s", utc)
	}
	// East of UTC, half-hour zone and a southern-hemisphere gap.
	tokyo := SlotInstant("2026-06-01", 1200, mustLoad(t, "Asia/Tokyo"))
	if !tokyo.Equal(time.Date(2026, 6, 1, 11, 0, 0, 0, time.UTC)) {
		t.Errorf("tokyo slot %s", tokyo)
	}
}

func TestFallBackEveryTickSameSlotAndKey(t *testing.T) {
	newYork := mustLoad(t, "America/New_York")
	start := time.Date(2026, 11, 1, 4, 30, 0, 0, time.UTC) // 00:30 EDT
	end := time.Date(2026, 11, 1, 8, 30, 0, 0, time.UTC)   // 03:30 EST
	wantAt := time.Date(2026, 11, 1, 5, 30, 0, 0, time.UTC)
	tickCount := 0
	for now := start; now.Before(end); now = now.Add(time.Minute) {
		slots := DueSlots(now, newYork, 90)
		today := slots[0]
		if today.LocalDate != "2026-11-01" || !today.At.Equal(wantAt) {
			t.Fatalf("at %s: today slot %+v", now, today)
		}
		wantState := SlotFuture
		if !now.Before(wantAt) {
			wantState = SlotDue
		}
		if today.State != wantState {
			t.Fatalf("at %s: state %d want %d", now, today.State, wantState)
		}
		tickCount++
	}
	if tickCount != 240 {
		t.Fatalf("ticks %d", tickCount)
	}
}

func TestSpringForwardDueOnce(t *testing.T) {
	newYork := mustLoad(t, "America/New_York")
	start := time.Date(2026, 3, 8, 5, 0, 0, 0, time.UTC)
	end := time.Date(2026, 3, 8, 9, 0, 0, 0, time.UTC)
	transition := time.Date(2026, 3, 8, 7, 0, 0, 0, time.UTC)
	dueTicks := 0
	for now := start; now.Before(end); now = now.Add(time.Minute) {
		today := DueSlots(now, newYork, 150)[0]
		if !today.At.Equal(transition) || today.LocalDate != "2026-03-08" {
			t.Fatalf("at %s: slot %+v", now, today)
		}
		if today.State == SlotDue {
			dueTicks++
		}
	}
	if dueTicks != 120 {
		t.Fatalf("due ticks %d, want 120 (every tick from the transition on, one date key)", dueTicks)
	}
}

func TestDueSlotsStates(t *testing.T) {
	loc := time.UTC
	at := time.Date(2026, 5, 10, 8, 0, 0, 0, time.UTC)
	cases := []struct {
		name string
		now  time.Time
		want SlotState
	}{
		{"future", at.Add(-time.Nanosecond), SlotFuture},
		{"exact", at, SlotDue},
		{"window edge", at.Add(CatchUpWindow), SlotDue},
		{"one ns older", at.Add(CatchUpWindow + time.Nanosecond), SlotStale},
	}
	for _, testCase := range cases {
		slots := DueSlots(testCase.now, loc, 480)
		if slots[0].LocalDate != "2026-05-10" || slots[1].LocalDate != "2026-05-09" {
			t.Fatalf("%s: dates %s %s", testCase.name, slots[0].LocalDate, slots[1].LocalDate)
		}
		if slots[0].State != testCase.want {
			t.Errorf("%s: state %d want %d", testCase.name, slots[0].State, testCase.want)
		}
	}
	// Yesterday across a month boundary.
	slots := DueSlots(time.Date(2026, 3, 1, 12, 0, 0, 0, time.UTC), loc, 480)
	if slots[1].LocalDate != "2026-02-28" || slots[1].State != SlotStale {
		t.Errorf("yesterday slot %+v", slots[1])
	}
}

func TestRetryReady(t *testing.T) {
	claimed := time.Date(2026, 5, 10, 8, 0, 0, 0, time.UTC)
	failed := func(attempts int) reminders.Fire {
		return reminders.Fire{Reason: reminders.ReasonSendFailed, Attempts: attempts, ClaimedAt: claimed}
	}
	cases := []struct {
		name string
		fire reminders.Fire
		now  time.Time
		want bool
	}{
		{"attempts 1 before", failed(1), claimed.Add(2*Tick - time.Nanosecond), false},
		{"attempts 1 at", failed(1), claimed.Add(2 * Tick), true},
		{"attempts 3 before", failed(3), claimed.Add(8*Tick - time.Nanosecond), false},
		{"attempts 3 at", failed(3), claimed.Add(8 * Tick), true},
		{"attempts 10 capped before", failed(10), claimed.Add(MaxRetrySpacing - time.Nanosecond), false},
		{"attempts 10 capped at", failed(10), claimed.Add(MaxRetrySpacing), true},
		{"attempts huge capped", failed(1000), claimed.Add(MaxRetrySpacing), true},
		{"attempts huge not early", failed(1000), claimed.Add(time.Minute), false},
	}
	for _, reason := range []reminders.Reason{reminders.ReasonOverCap, reminders.ReasonMissingTimezone, reminders.ReasonMissingTemplate} {
		fire := reminders.Fire{Reason: reason, Attempts: 9, ClaimedAt: claimed}
		cases = append(cases,
			struct {
				name string
				fire reminders.Fire
				now  time.Time
				want bool
			}{string(reason) + " 1ns after", fire, claimed.Add(time.Nanosecond), true},
			struct {
				name string
				fire reminders.Fire
				now  time.Time
				want bool
			}{string(reason) + " 59s after", fire, claimed.Add(59 * time.Second), true},
			struct {
				name string
				fire reminders.Fire
				now  time.Time
				want bool
			}{string(reason) + " at claimed_at", fire, claimed, false},
		)
	}
	for _, testCase := range cases {
		if got := RetryReady(testCase.fire, testCase.now, Tick); got != testCase.want {
			t.Errorf("%s: got %v want %v", testCase.name, got, testCase.want)
		}
	}
}

// stepFailStore fails one store call of one app, to prove a per-app failure
// never blocks the next app.
type stepFailStore struct {
	reminders.Store
	failApp  string
	failStep string
	mutex    sync.Mutex
	fireApps map[int64]string
}

var errInjected = errors.New("injected store failure")

func (store *stepFailStore) GetCatalog(ctx context.Context, appID string) (reminders.StoredCatalog, error) {
	if store.failStep == "load" && appID == store.failApp {
		return reminders.StoredCatalog{}, errInjected
	}
	return store.Store.GetCatalog(ctx, appID)
}

func (store *stepFailStore) ListUTCKeyedFires(ctx context.Context, appID string, since time.Time) ([]reminders.Fire, error) {
	if store.failStep == "rekey" && appID == store.failApp {
		return nil, errInjected
	}
	return store.Store.ListUTCKeyedFires(ctx, appID, since)
}

func (store *stepFailStore) ListAgedOpenFires(ctx context.Context, appID string, slotBefore, claimedBefore time.Time, after reminders.AgedCursor, limit int) ([]reminders.Fire, error) {
	if store.failStep == "sweep" && appID == store.failApp {
		return nil, errInjected
	}
	return store.Store.ListAgedOpenFires(ctx, appID, slotBefore, claimedBefore, after, limit)
}

func (store *stepFailStore) ClaimFire(ctx context.Context, claim reminders.FireClaim, now time.Time) (reminders.ClaimResult, error) {
	if store.failStep == "claim" && claim.Key.AppID == store.failApp {
		return reminders.ClaimResult{}, errInjected
	}
	result, err := store.Store.ClaimFire(ctx, claim, now)
	if err == nil {
		store.mutex.Lock()
		if store.fireApps == nil {
			store.fireApps = map[int64]string{}
		}
		store.fireApps[result.Fire.ID] = claim.Key.AppID
		store.mutex.Unlock()
	}
	return result, err
}

func (store *stepFailStore) CompleteFire(ctx context.Context, completion reminders.FireCompletion, now time.Time) (reminders.Fire, error) {
	store.mutex.Lock()
	owner := store.fireApps[completion.ID]
	store.mutex.Unlock()
	if store.failStep == "complete" && owner == store.failApp {
		return reminders.Fire{}, errInjected
	}
	return store.Store.CompleteFire(ctx, completion, now)
}

type countingFreshness struct {
	mutex sync.Mutex
	calls int
}

func (fresh *countingFreshness) Record(time.Time) {
	fresh.mutex.Lock()
	defer fresh.mutex.Unlock()
	fresh.calls++
}

func TestTickIsolatesPerAppFailureAtEveryStep(t *testing.T) {
	const failApp = "app0"
	for _, step := range []string{"load", "rekey", "sweep", "claim", "complete"} {
		t.Run(step, func(t *testing.T) {
			fix := newFixture(t)
			fix.putApp(failApp)
			for _, appID := range []string{failApp, testApp} {
				fix.batch(appID, []reminders.Group{group(testGroup, hashAlice)},
					[]itemSpec{{key: "i1", typeID: "st", at: hourAgo()}}, []reminders.Preference{optedIn(hashAlice)})
			}
			fresh := &countingFreshness{}
			engine, err := New(Config{
				Store: &stepFailStore{Store: fix.store, failApp: failApp, failStep: step}, Messages: fix.messages,
				Now: fix.clock.Now, Freshness: fresh, Logger: slog.New(slog.NewTextHandler(fix.logs, nil)),
			})
			if err != nil {
				t.Fatal(err)
			}
			if _, err := engine.Tick(context.Background()); err != nil {
				t.Fatalf("tick returned %v, want nil", err)
			}
			row, ok := fix.fire(testApp, hashAlice, "st", testNow)
			if !ok || row.Status != reminders.StatusSent {
				t.Fatalf("second app row = %+v ok=%v, want sent", row, ok)
			}
			if fix.countLogs("reminders app failed") != 1 || fix.countLogs("step="+step+" app="+failApp) != 1 {
				t.Fatalf("want one app failure at step=%s: %s", step, fix.logs.String())
			}
			if fresh.calls != 1 {
				t.Fatalf("freshness recorded %d times, want 1", fresh.calls)
			}
		})
	}
}
