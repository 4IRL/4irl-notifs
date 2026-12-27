package engine

import (
	"regexp"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/message"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
)

func TestPingFireDate(t *testing.T) {
	once := reminders.Cadence{Every: "once"}
	daily := reminders.Cadence{Every: "daily"}
	every3 := reminders.Cadence{Every: "every_n_days", Days: 3}
	weekly := reminders.Cadence{Every: "weekly"}
	cases := []struct {
		name    string
		cadence reminders.Cadence
		date    string
		fire    bool
		bucket  string
	}{
		{"once anchor", once, "2026-03-10", true, ""},
		{"once later", once, "2026-03-11", false, ""},
		{"once before", once, "2026-03-09", false, ""},
		{"daily anchor", daily, "2026-03-10", true, "2026-03-10"},
		{"daily later", daily, "2026-03-15", true, "2026-03-15"},
		{"daily before", daily, "2026-03-09", false, ""},
		{"n anchor", every3, "2026-03-10", true, "0"},
		{"n +1", every3, "2026-03-11", false, ""},
		{"n +2", every3, "2026-03-12", false, ""},
		{"n +3", every3, "2026-03-13", true, "1"},
		{"n +4", every3, "2026-03-14", false, ""},
		{"n +6", every3, "2026-03-16", true, "2"},
		{"n before", every3, "2026-03-07", false, ""},
		{"n days 0", reminders.Cadence{Every: "every_n_days", Days: 0}, "2026-03-10", false, ""},
		{"n days -1", reminders.Cadence{Every: "every_n_days", Days: -1}, "2026-03-11", false, ""},
		{"weekly anchor", weekly, "2026-03-10", true, "2026-W11"},
		{"weekly +6", weekly, "2026-03-16", false, ""},
		{"weekly +7", weekly, "2026-03-17", true, "2026-W12"},
		{"weekly +8", weekly, "2026-03-18", false, ""},
		{"weekly +14", weekly, "2026-03-24", true, "2026-W13"},
		{"unknown every", reminders.Cadence{Every: "monthly"}, "2026-03-10", false, ""},
		{"zero cadence", reminders.Cadence{}, "2026-03-10", false, ""},
		{"bad date", daily, "nope", false, ""},
	}
	for _, tc := range cases {
		fire, bucket := PingFireDate(tc.cadence, "2026-03-10", tc.date)
		if fire != tc.fire || bucket != tc.bucket {
			t.Errorf("%s: got (%v, %q), want (%v, %q)", tc.name, fire, bucket, tc.fire, tc.bucket)
		}
	}
	// ISO week-year differs from the calendar year: its own anchor.
	if fire, bucket := PingFireDate(weekly, "2026-12-25", "2027-01-01"); !fire || bucket != "2026-W53" {
		t.Errorf("weekly week-year: got (%v, %q)", fire, bucket)
	}
	if fire, _ := PingFireDate(weekly, "2026-03-10", "2026-03-03"); fire {
		t.Error("weekly fired before the anchor")
	}
}

func TestPingAnchorThenFireDatesAcrossNewYorkDST(t *testing.T) {
	newYork := mustLoad(t, "America/New_York")
	daily := reminders.Cadence{Every: reminders.CatalogEveryDaily}
	every2 := reminders.Cadence{Every: reminders.CatalogEveryNDays, Days: 2}
	stageSpring := time.Date(2026, 3, 7, 12, 0, 0, 0, time.UTC) // 07:00 EST, before the 08:00 slot
	anchor := PingAnchor(stageSpring, newYork, 480)
	if anchor != "2026-03-07" {
		t.Fatalf("spring anchor %q", anchor)
	}
	for _, date := range []string{"2026-03-08", "2026-03-09"} {
		if fire, _ := PingFireDate(daily, anchor, date); !fire {
			t.Errorf("daily did not fire on %s", date)
		}
	}
	if fire, bucket := PingFireDate(every2, anchor, "2026-03-09"); !fire || bucket != "1" {
		t.Errorf("every 2 on +2: %v %q", fire, bucket)
	}
	stageFall := time.Date(2026, 10, 31, 11, 0, 0, 0, time.UTC) // 07:00 EDT
	anchor = PingAnchor(stageFall, newYork, 480)
	if anchor != "2026-10-31" {
		t.Fatalf("fall anchor %q", anchor)
	}
	if fire, bucket := PingFireDate(every2, anchor, "2026-11-02"); !fire || bucket != "1" {
		t.Errorf("every 2 across fall back: %v %q", fire, bucket)
	}
	// A slot inside the spring-forward gap resolves to the transition instant (D7).
	gapStage := time.Date(2026, 3, 8, 6, 30, 0, 0, time.UTC) // 01:30 EST
	if got := PingAnchor(gapStage, newYork, 150); got != "2026-03-08" {
		t.Errorf("gap anchor %q", got)
	}
}

func TestPingAnchorFailsClosed(t *testing.T) {
	if got := PingAnchor(time.Date(2026, 3, 10, 7, 0, 0, 0, time.UTC), nil, 480); got != "" {
		t.Errorf("nil location anchor %q", got)
	}
}

func TestPingFireDateAcrossDST(t *testing.T) {
	daily := reminders.Cadence{Every: "daily"}
	for _, pair := range [][2]string{{"2026-03-07", "2026-03-08"}, {"2026-03-08", "2026-03-09"}, {"2026-10-31", "2026-11-01"}, {"2026-11-01", "2026-11-02"}} {
		if fire, _ := PingFireDate(daily, pair[0], pair[1]); !fire {
			t.Errorf("daily %v did not fire", pair)
		}
	}
	every2 := reminders.Cadence{Every: "every_n_days", Days: 2}
	if fire, bucket := PingFireDate(every2, "2026-03-07", "2026-03-09"); !fire || bucket != "1" {
		t.Errorf("every 2 across spring forward: %v %q", fire, bucket)
	}
	if fire, bucket := PingFireDate(every2, "2026-10-31", "2026-11-02"); !fire || bucket != "1" {
		t.Errorf("every 2 across fall back: %v %q", fire, bucket)
	}
	if fire, _ := PingFireDate(every2, "2026-03-07", "2026-03-08"); fire {
		t.Error("every 2 fired on +1")
	}
}

func TestPingAnchor(t *testing.T) {
	utc := time.UTC
	tokyo := mustLoad(t, "Asia/Tokyo")
	cases := []struct {
		name string
		at   time.Time
		loc  *time.Location
		slot int
		want string
	}{
		{"before slot", time.Date(2026, 3, 10, 7, 0, 0, 0, utc), utc, 480, "2026-03-10"},
		{"after slot", time.Date(2026, 3, 10, 9, 0, 0, 0, utc), utc, 480, "2026-03-11"},
		{"exactly slot", time.Date(2026, 3, 10, 8, 0, 0, 0, utc), utc, 480, "2026-03-10"},
		{"tokyo next date", time.Date(2026, 3, 9, 23, 30, 0, 0, utc), tokyo, 600, "2026-03-10"},
		{"tokyo after slot", time.Date(2026, 3, 9, 23, 30, 0, 0, utc), tokyo, 480, "2026-03-11"},
	}
	for _, tc := range cases {
		if got := PingAnchor(tc.at, tc.loc, tc.slot); got != tc.want {
			t.Errorf("%s: got %q, want %q", tc.name, got, tc.want)
		}
	}
}

func TestISOWeekdayAndWeek(t *testing.T) {
	if got := ISOWeekday("2026-03-08"); got != 7 {
		t.Errorf("sunday = %d", got)
	}
	if got := ISOWeekday("2026-03-09"); got != 1 {
		t.Errorf("monday = %d", got)
	}
	if got := ISOWeekday("bad"); got != 0 {
		t.Errorf("bad = %d", got)
	}
	if got := ISOWeek("2024-12-30"); got != "2025-W01" {
		t.Errorf("forward year boundary = %q", got)
	}
	if got := ISOWeek("bad"); got != "" {
		t.Errorf("bad week = %q", got)
	}
	for index, date := range []string{"2026-03-09", "2026-03-10", "2026-03-11", "2026-03-12", "2026-03-13", "2026-03-14", "2026-03-15"} {
		if got := ISOWeekday(date); got != index+1 {
			t.Errorf("%s weekday = %d, want %d", date, got, index+1)
		}
	}
	if got := ISOWeek("2027-01-01"); got != "2026-W53" {
		t.Errorf("week = %q", got)
	}
	if got := ISOWeek("2026-03-09"); got != "2026-W11" {
		t.Errorf("week = %q", got)
	}
	// Auckland Monday 07:00 is Sunday in UTC: the local weekday wins.
	auckland := mustLoad(t, "Pacific/Auckland")
	slot := SlotInstant("2026-06-01", 420, auckland)
	if slot.UTC().Weekday() != time.Sunday {
		t.Fatalf("setup: utc weekday %v", slot.UTC().Weekday())
	}
	localDate := slot.In(auckland).Format(localDateLayout)
	if ISOWeekday(localDate) != 1 {
		t.Errorf("local weekday %d, want 1", ISOWeekday(localDate))
	}
}

func TestLookaheadWindow(t *testing.T) {
	newYork := mustLoad(t, "America/New_York")
	slotAt := SlotInstant("2026-03-06", 480, newYork)
	start, end := LookaheadWindow(slotAt, "2026-03-06", 3, 480, newYork)
	if !start.Equal(slotAt) {
		t.Errorf("start %v", start)
	}
	if want := SlotInstant("2026-03-09", 480, newYork); !end.Equal(want) {
		t.Errorf("end %v, want %v", end, want)
	}
	if got := end.Sub(start); got != 3*24*time.Hour-time.Hour {
		t.Errorf("spring-forward window = %v", got)
	}
	fallSlot := SlotInstant("2026-10-30", 480, newYork)
	if _, fallEnd := LookaheadWindow(fallSlot, "2026-10-30", 3, 480, newYork); fallEnd.Sub(fallSlot) != 3*24*time.Hour+time.Hour {
		t.Errorf("fall-back window = %v", fallEnd.Sub(fallSlot))
	}
	utcSlot := SlotInstant("2026-06-01", 480, time.UTC)
	if _, utcEnd := LookaheadWindow(utcSlot, "2026-06-01", 7, 480, time.UTC); utcEnd.Sub(utcSlot) != 7*24*time.Hour {
		t.Errorf("utc window = %v", utcEnd.Sub(utcSlot))
	}
	badStart, badEnd := LookaheadWindow(slotAt, "nope", 3, 480, newYork)
	if !badStart.Equal(slotAt) || !badEnd.Equal(slotAt) {
		t.Errorf("bad date window = (%v, %v)", badStart, badEnd)
	}
}

func TestEffectiveCadence(t *testing.T) {
	days := func(value int) *int { return &value }
	ping := reminders.CatalogType{ID: "t", Kind: "ping", Defaults: reminders.TypeDefaults{Cadence: &reminders.Cadence{Every: "daily"}}}
	digest := reminders.CatalogType{ID: "d", Kind: "digest"}
	pref := &reminders.Preference{
		Types: []reminders.PreferenceType{{TypeID: "t", Cadence: "every_n_days", CadenceDays: days(4)}},
		Items: []reminders.PreferenceItem{{ItemKey: "i1", Cadence: "weekly"}, {ItemKey: "i2"}},
	}
	if got := EffectiveCadence(ping, nil, "i1"); got != (reminders.Cadence{Every: "daily"}) {
		t.Errorf("default = %+v", got)
	}
	if got := EffectiveCadence(ping, pref, "i1"); got != (reminders.Cadence{Every: "weekly"}) {
		t.Errorf("item = %+v", got)
	}
	if got := EffectiveCadence(ping, pref, "i2"); got != (reminders.Cadence{Every: "every_n_days", Days: 4}) {
		t.Errorf("type = %+v", got)
	}
	if got := EffectiveCadence(ping, pref, "other"); got != (reminders.Cadence{Every: "every_n_days", Days: 4}) {
		t.Errorf("other item = %+v", got)
	}
	if got := EffectiveCadence(digest, pref, "i1"); got != (reminders.Cadence{}) {
		t.Errorf("digest = %+v", got)
	}
	// The item layer carries its own CadenceDays and beats the type layer.
	itemDays := &reminders.Preference{
		Types: pref.Types,
		Items: []reminders.PreferenceItem{{ItemKey: "i1", Cadence: "every_n_days", CadenceDays: days(5)}},
	}
	if got := EffectiveCadence(ping, itemDays, "i1"); got != (reminders.Cadence{Every: "every_n_days", Days: 5}) {
		t.Errorf("item days = %+v", got)
	}
	// An every_n_days override with no days fails closed.
	noDays := &reminders.Preference{Items: []reminders.PreferenceItem{{ItemKey: "i1", Cadence: "every_n_days"}}}
	if fire, _ := PingFireDate(EffectiveCadence(ping, noDays, "i1"), "2026-03-10", "2026-03-10"); fire {
		t.Error("every_n_days without days fired")
	}
	// Days without a cadence string, and another type's override, change nothing.
	ignored := &reminders.Preference{
		Types: []reminders.PreferenceType{{TypeID: "t", CadenceDays: days(9)}, {TypeID: "other", Cadence: "weekly"}, {TypeID: "d", Cadence: "daily"}},
		Items: []reminders.PreferenceItem{{ItemKey: "i1", CadenceDays: days(9)}},
	}
	if got := EffectiveCadence(ping, ignored, "i1"); got != (reminders.Cadence{Every: "daily"}) {
		t.Errorf("ignored overrides = %+v", got)
	}
	if got := EffectiveCadence(digest, ignored, "i1"); got != (reminders.Cadence{}) {
		t.Errorf("digest type override = %+v", got)
	}
	// An override naming an item of another type cannot be seen here (itemKey
	// only); the caller passes only keys of items of this type (Steps 2 and 3).
	bad := &reminders.Preference{Items: []reminders.PreferenceItem{{ItemKey: "i1", Cadence: "monthly"}}}
	if fire, _ := PingFireDate(EffectiveCadence(ping, bad, "i1"), "2026-03-10", "2026-03-10"); fire {
		t.Error("unknown override string fired")
	}
	if fire, _ := PingFireDate(EffectiveCadence(digest, pref, "i1"), "2026-03-10", "2026-03-10"); fire {
		t.Error("nil default fired")
	}
}

func TestPingAndLookaheadKeys(t *testing.T) {
	pattern := regexp.MustCompile(`^rem1:[0-9a-f]{64}$`)
	every2 := reminders.Cadence{Every: "every_n_days", Days: 2}
	every3 := reminders.Cadence{Every: "every_n_days", Days: 3}
	daily := reminders.Cadence{Every: "daily"}
	who := personTarget("pé✓")
	base := PingTuple("app x", who, "g 1", "t", "i 1", "overdue", 1, daily, "2026-03-10")
	tuples := []string{
		base,
		PingTuple("app x", who, "g 1", "t", "i 1", "overdue", 2, daily, "2026-03-10"),
		PingTuple("app x", who, "g 1", "t", "i 1", "due", 1, daily, "2026-03-10"),
		PingTuple("app x", who, "g 1", "t", "i 1", "overdue", 1, reminders.Cadence{Every: "weekly"}, "2026-03-10"),
		PingTuple("app x", who, "g 1", "t", "i 1", "overdue", 1, daily, "2026-03-11"),
		PingTuple("app x", who, "g 1", "t", "i 1", "overdue", 1, every2, "1"),
		PingTuple("app x", who, "g 1", "t", "i 1", "overdue", 1, every3, "1"),
		LookaheadTuple("app x", who, "g 1", "t", "2026-W11"),
		LookaheadTuple("app x", who, "g 1", "t", "2026-W12"),
	}
	seen := map[string]bool{}
	for _, tuple := range tuples {
		key := PeriodKey(tuple)
		if !pattern.MatchString(key) {
			t.Fatalf("key %q wrong shape", key)
		}
		if err := message.ValidateIdempotencyKey(key); err != nil {
			t.Fatalf("key %q refused: %v", key, err)
		}
		if seen[key] {
			t.Fatalf("duplicate key for %s", tuple)
		}
		seen[key] = true
	}
	want := `["ping","a","person","h","g","t","i","overdue","3","every_n_days:2","1"]`
	person := personTarget("h")
	if got := PingTuple("a", person, "g", "t", "i", "overdue", 3, every2, "1"); got != want {
		t.Errorf("ping tuple %s", got)
	}
	for _, tc := range []struct {
		cadence reminders.Cadence
		bucket  string
		want    string
	}{
		{reminders.Cadence{Every: "once"}, "", `["ping","a","person","h","g","t","i","overdue","3","once",""]`},
		{daily, "2026-03-10", `["ping","a","person","h","g","t","i","overdue","3","daily","2026-03-10"]`},
		{reminders.Cadence{Every: "weekly"}, "2026-W11", `["ping","a","person","h","g","t","i","overdue","3","weekly","2026-W11"]`},
	} {
		if got := PingTuple("a", person, "g", "t", "i", "overdue", 3, tc.cadence, tc.bucket); got != tc.want {
			t.Errorf("ping tuple %s, want %s", got, tc.want)
		}
	}
	wantLookahead := `["lookahead","a","person","h","g","t","2026-W11"]`
	if got := LookaheadTuple("a", person, "g", "t", "2026-W11"); got != wantLookahead {
		t.Errorf("lookahead tuple %s", got)
	}
}

// Person ping and lookahead keys are byte-identical to the ones shipped before
// the signatures took a Target: the tuples and rem1: hashes are literals
// captured from the old PingTuple/LookaheadTuple (a changed key would orphan
// every live person ledger row).
func TestPersonPingAndLookaheadKeysAreGolden(t *testing.T) {
	person := personTarget("h")
	daily := reminders.Cadence{Every: "daily"}
	every2 := reminders.Cadence{Every: "every_n_days", Days: 2}
	cases := []struct {
		name, tuple, key string
	}{
		{"ping daily", PingTuple("a", person, "g", "t", "i", "overdue", 3, daily, "2026-03-10"),
			"rem1:e00d64779ae6e4b25fe9befa5094b9dbb9c3d45c0d00bcac2d517eccac52e716"},
		{"ping every 2 days", PingTuple("a", person, "g", "t", "i", "overdue", 3, every2, "1"),
			"rem1:4579940c1981e3c5cf38fca0aa6dbe9a4206134cd78ff43c5243485df53d10a5"},
		{"lookahead", LookaheadTuple("a", person, "g", "t", "2026-W11"),
			"rem1:7178ff5472feaa282979c24cb68e0fbad7d65806cdaf522d3ac80db076d9e02f"},
	}
	for _, testCase := range cases {
		if got := PeriodKey(testCase.tuple); got != testCase.key {
			t.Errorf("%s: key %s (tuple %s), want %s", testCase.name, got, testCase.tuple, testCase.key)
		}
	}
}

// A group-destination target and a person target with equal ref text never share
// a key, for digest, lookahead and ping.
func TestGroupAndPersonTargetsWithEqualRefDiffer(t *testing.T) {
	person := personTarget("7")
	destination := groupTarget(7)
	daily := reminders.Cadence{Every: "daily"}
	pairs := []struct {
		name        string
		person, dst string
	}{
		{"digest", DigestTuple("a", person, "g", "t", "2026-03-10"), DigestTuple("a", destination, "g", "t", "2026-03-10")},
		{"lookahead", LookaheadTuple("a", person, "g", "t", "2026-W11"), LookaheadTuple("a", destination, "g", "t", "2026-W11")},
		{"ping", PingTuple("a", person, "g", "t", "i", "overdue", 0, daily, "2026-03-10"), PingTuple("a", destination, "g", "t", "i", "overdue", 0, daily, "2026-03-10")},
	}
	for _, pair := range pairs {
		if pair.person == pair.dst || PeriodKey(pair.person) == PeriodKey(pair.dst) {
			t.Errorf("%s: person and group tuples collide: %s", pair.name, pair.person)
		}
	}
}
