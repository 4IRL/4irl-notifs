package reminders

import (
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"
	_ "time/tzdata" // tests must not depend on host tzdata (DD-7, DD-15); validate.go itself never imports it

	"github.com/4IRL/4irl-notifs/delivery-api/internal/personhash"
)

func testHash(index int) string {
	return personhash.Hash(fmt.Sprintf("person%d@example.com", index))
}

var testPeriodKey = "rem1:" + strings.Repeat("a", 64)

func validItem() Item {
	return Item{
		Key: "item-1", GroupKey: "group-1", TypeID: "chore", Label: "Dishes",
		Stages:    []Stage{{Name: "due", At: time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)}},
		ExpiresAt: time.Date(2026, 2, 1, 0, 0, 0, 0, time.UTC),
	}
}

func validClaim() FireClaim {
	return FireClaim{
		Key:       FireKey{AppID: "app_one", Target: Target{Kind: TargetPerson, Ref: testHash(1)}, TypeID: "chore", GroupKey: "group-1"},
		PeriodKey: testPeriodKey, PeriodTuple: "tuple",
		SlotAt:        time.Date(2026, 1, 2, 3, 0, 0, 0, time.UTC),
		ReclaimBefore: time.Date(2026, 1, 2, 2, 0, 0, 0, time.UTC),
	}
}

func assertValidation(testInstance *testing.T, err error, wantInvalid bool, name string) {
	testInstance.Helper()
	var validationErr *ValidationError
	got := errors.As(err, &validationErr)
	if got != wantInvalid {
		testInstance.Errorf("%s: validation error = %v (err %v), want %v", name, got, err, wantInvalid)
	}
	if !wantInvalid && err != nil {
		testInstance.Errorf("%s: unexpected error %v", name, err)
	}
}

func TestValidateKey(testInstance *testing.T) {
	cases := []struct {
		name  string
		key   string
		valid bool
	}{
		{"one byte", "a", true},
		{"128 bytes", strings.Repeat("a", 128), true},
		{"129 bytes", strings.Repeat("a", 129), false},
		{"empty", "", false},
		{"spaces", "my group key", true},
		{"multibyte 128 bytes", strings.Repeat("é", 64), true},
		{"43 three-byte runes is 129 bytes", strings.Repeat("€", 43), false},
		{"42 three-byte runes is 126 bytes", strings.Repeat("€", 42), true},
		{"control character", "a\x07b", false},
		{"newline", "a\nb", false},
		{"invalid utf8", "a\xffb", false},
	}
	for _, tc := range cases {
		assertValidation(testInstance, ValidateKey("key", tc.key), !tc.valid, tc.name)
	}
}

func TestValidateLabel(testInstance *testing.T) {
	cases := []struct {
		name  string
		label string
		valid bool
	}{
		{"200 runes", strings.Repeat("a", 200), true},
		{"201 runes", strings.Repeat("a", 201), false},
		{"200 multibyte runes", strings.Repeat("€", 200), true},
		{"empty", "", false},
		{"NUL", "a\x00b", false},
		{"newline", "a\nb", false},
		{"invalid utf8", "a\xffb", false},
	}
	for _, tc := range cases {
		assertValidation(testInstance, validateLabel("label", tc.label), !tc.valid, tc.name)
	}
}

func TestValidateZone(testInstance *testing.T) {
	cases := []struct {
		name  string
		zone  string
		valid bool
	}{
		{"empty is none", "", true},
		{"Pacific/Auckland", "Pacific/Auckland", true},
		{"UTC", "UTC", true},
		{"Not/AZone", "Not/AZone", false},
		{"Local is host dependent", "Local", false},
		{"posix prefix", "posix/UTC", false},
		{"right prefix", "right/UTC", false},
		{"odd characters", "America/New York", false},
		{"65 bytes", strings.Repeat("a", 65), false},
	}
	for _, tc := range cases {
		assertValidation(testInstance, validateZone("zone", tc.zone), !tc.valid, tc.name)
	}
}

func TestValidateURL(testInstance *testing.T) {
	cases := []struct {
		name  string
		url   string
		valid bool
	}{
		{"empty", "", true},
		{"https", "https://example.com/a", true},
		{"http", "http://example.com", false},
		{"no host", "https://", false},
		{"invalid utf8", "https://e.com/\xff", false},
		{"NUL", "https://e.com/\x00", false},
		{"2048 bytes", "https://e.com/" + strings.Repeat("a", 2048-14), true},
		{"2049 bytes", "https://e.com/" + strings.Repeat("a", 2049-14), false},
		{"userinfo", "https://user:pw@example.com/", false},
		{"port only", "https://:443", false},
		{"uppercase scheme", "HTTPS://example.com", false},
	}
	for _, tc := range cases {
		assertValidation(testInstance, validateLinkURL("url", tc.url), !tc.valid, tc.name)
	}
}

func TestValidateGroups(testInstance *testing.T) {
	base := func() Group {
		return Group{Key: "g", Label: "G", Members: []string{testHash(1)},
			Destinations: []GroupDestination{{DestinationID: 5, SlotMinute: 0}}}
	}
	mutate := func(change func(*Group)) []Group {
		group := base()
		change(&group)
		return []Group{group}
	}
	cases := []struct {
		name   string
		groups []Group
		valid  bool
	}{
		{"base", []Group{base()}, true},
		{"slot 1439", mutate(func(group *Group) { group.Destinations[0].SlotMinute = 1439 }), true},
		{"slot -1", mutate(func(group *Group) { group.Destinations[0].SlotMinute = -1 }), false},
		{"slot 1440", mutate(func(group *Group) { group.Destinations[0].SlotMinute = 1440 }), false},
		{"bad member", mutate(func(group *Group) { group.Members = []string{"nope"} }), false},
		{"duplicate member", mutate(func(group *Group) { group.Members = []string{testHash(1), testHash(1)} }), false},
		{"duplicate destination", mutate(func(group *Group) {
			group.Destinations = append(group.Destinations, group.Destinations[0])
		}), false},
		{"destination id zero", mutate(func(group *Group) { group.Destinations[0].DestinationID = 0 }), false},
		{"duplicate enabled type", mutate(func(group *Group) { group.Destinations[0].EnabledTypes = []string{"a", "a"} }), false},
		{"bad zone", mutate(func(group *Group) { group.TimeZone = "Not/AZone" }), false},
		{"good zone", mutate(func(group *Group) { group.TimeZone = "Pacific/Auckland" }), true},
		{"duplicate key in batch", []Group{base(), base()}, false},
		{"empty label", mutate(func(group *Group) { group.Label = "" }), false},
		{"good url", mutate(func(group *Group) { group.URL = "https://example.com/a" }), true},
		{"http url", mutate(func(group *Group) { group.URL = "http://example.com/a" }), false},
		{"url no host", mutate(func(group *Group) { group.URL = "https://" }), false},
		{"url port only", mutate(func(group *Group) { group.URL = "https://:443" }), false},
		{"url userinfo", mutate(func(group *Group) { group.URL = "https://u:p@example.com" }), false},
		{"url NUL", mutate(func(group *Group) { group.URL = "https://e.com/\x00" }), false},
		{"url 2049 bytes", mutate(func(group *Group) { group.URL = "https://e.com/" + strings.Repeat("a", 2049-14) }), false},
	}
	for _, tc := range cases {
		assertValidation(testInstance, validateGroups("app_one", tc.groups), !tc.valid, tc.name)
	}
	assertValidation(testInstance, validateGroups("Bad App", []Group{base()}), true, "bad app id")
}

func TestValidateItems(testInstance *testing.T) {
	stages := func(count int) []Stage {
		out := make([]Stage, count)
		for index := range out {
			out[index] = Stage{Name: fmt.Sprintf("s%d", index), At: time.Unix(1000, 0)}
		}
		return out
	}
	mutate := func(change func(*Item)) Item {
		item := validItem()
		change(&item)
		return item
	}
	cases := []struct {
		name  string
		item  Item
		valid bool
	}{
		{"base", validItem(), true},
		{"16 stages", mutate(func(item *Item) { item.Stages = stages(16) }), true},
		{"17 stages", mutate(func(item *Item) { item.Stages = stages(17) }), false},
		{"0 stages", mutate(func(item *Item) { item.Stages = nil }), false},
		{"zero stage instant", mutate(func(item *Item) { item.Stages = []Stage{{Name: "a"}} }), false},
		{"duplicate stage", mutate(func(item *Item) {
			item.Stages = []Stage{{Name: "a", At: time.Unix(1, 0)}, {Name: "a", At: time.Unix(2, 0)}}
		}), false},
		{"zero expiry", mutate(func(item *Item) { item.ExpiresAt = time.Time{} }), false},
		{"bad actor", mutate(func(item *Item) { item.ActorPersonHash = "x" }), false},
		{"good actor", mutate(func(item *Item) { item.ActorPersonHash = testHash(2) }), true},
		{"duplicate audience", mutate(func(item *Item) { item.Audience = []string{testHash(1), testHash(1)} }), false},
		{"no group key", mutate(func(item *Item) { item.GroupKey = "" }), false},
		{"empty type", mutate(func(item *Item) { item.TypeID = "" }), false},
	}
	for _, tc := range cases {
		assertValidation(testInstance, validateItems("app_one", []Item{tc.item}), !tc.valid, tc.name)
	}
	assertValidation(testInstance, validateItems("app_one", []Item{validItem(), validItem()}), true, "duplicate item key in batch")
}

func TestValidateClaim(testInstance *testing.T) {
	mutate := func(change func(*FireClaim)) FireClaim {
		claim := validClaim()
		change(&claim)
		return claim
	}
	cases := []struct {
		name  string
		claim FireClaim
		valid bool
	}{
		{"base", validClaim(), true},
		{"bad period key", mutate(func(claim *FireClaim) { claim.PeriodKey = "rem1:xyz" }), false},
		{"uppercase period key", mutate(func(claim *FireClaim) { claim.PeriodKey = "rem1:" + strings.Repeat("A", 64) }), false},
		{"zero slot", mutate(func(claim *FireClaim) { claim.SlotAt = time.Time{} }), false},
		{"zero reclaim before", mutate(func(claim *FireClaim) { claim.ReclaimBefore = time.Time{} }), false},
		{"empty tuple", mutate(func(claim *FireClaim) { claim.PeriodTuple = "" }), false},
		{"tuple 2048", mutate(func(claim *FireClaim) { claim.PeriodTuple = strings.Repeat("a", 2048) }), true},
		{"tuple with NUL", mutate(func(claim *FireClaim) { claim.PeriodTuple = "a\x00b" }), false},
		{"tuple invalid utf8", mutate(func(claim *FireClaim) { claim.PeriodTuple = "a\xffb" }), false},
		{"tuple 2049", mutate(func(claim *FireClaim) { claim.PeriodTuple = strings.Repeat("a", 2049) }), false},
		{"bad zone", mutate(func(claim *FireClaim) { claim.Zone = "Not/AZone" }), false},
		{"person target with destination ref", mutate(func(claim *FireClaim) { claim.Key.Target.Ref = "12" }), false},
		{"destination target", mutate(func(claim *FireClaim) { claim.Key.Target = Target{Kind: TargetGroupDestination, Ref: "12"} }), true},
		{"destination target leading zero", mutate(func(claim *FireClaim) { claim.Key.Target = Target{Kind: TargetGroupDestination, Ref: "012"} }), false},
		{"unknown target kind", mutate(func(claim *FireClaim) { claim.Key.Target.Kind = "other" }), false},
		{"bad app", mutate(func(claim *FireClaim) { claim.Key.AppID = "" }), false},
	}
	for _, tc := range cases {
		assertValidation(testInstance, validateClaim(tc.claim), !tc.valid, tc.name)
	}
}

func TestValidateCompletionPairings(testInstance *testing.T) {
	claimedAt := time.Unix(1000, 0)
	cursorAt := time.Unix(2000, 0)
	accepted := 0
	for _, status := range append(KnownStatuses(), "bogus") {
		for _, outcome := range append(KnownOutcomes(), "", "bogus") {
			for _, reason := range append(KnownReasons(), "", "bogus") {
				completion := FireCompletion{ID: 1, ClaimedAt: claimedAt, Status: status, Outcome: outcome, Reason: reason}
				want := false
				switch status {
				case StatusSent:
					want = (outcome == OutcomeSent || outcome == OutcomeSentFallback) && reason == ""
				case StatusFailed:
					want = outcome == OutcomeFailed && IsReclaimableReason(reason)
				case StatusSkipped:
					want = outcome == OutcomeSkipped && IsTerminalReason(reason)
				}
				name := fmt.Sprintf("%s/%s/%s", status, outcome, reason)
				assertValidation(testInstance, validateCompletion(completion), !want, name)
				if want {
					accepted++
				}
				completion.CursorAt = &cursorAt
				wantCursor := want && status == StatusSent
				assertValidation(testInstance, validateCompletion(completion), !wantCursor, name+"+cursor")
			}
		}
	}
	// 2 sent outcomes + 5 failed reasons + 12 skipped reasons.
	if accepted != 19 {
		testInstance.Errorf("accepted pairings = %d, want 19", accepted)
	}
	zero := time.Time{}
	assertValidation(testInstance, validateCompletion(FireCompletion{ID: 1, ClaimedAt: claimedAt, Status: StatusSent, Outcome: OutcomeSent, CursorAt: &zero}), true, "zero cursor")
	assertValidation(testInstance, validateCompletion(FireCompletion{ID: 1, Status: StatusSent, Outcome: OutcomeSent}), true, "zero claimed_at")
}

func TestValidateCursorKey(testInstance *testing.T) {
	key := CursorKey{AppID: "app_one", Target: Target{Kind: TargetPerson, Ref: testHash(1)}, GroupKey: "g", TypeID: "t"}
	assertValidation(testInstance, validateCursorKey(key), false, "valid")
	key.GroupKey = ""
	assertValidation(testInstance, validateCursorKey(key), true, "empty group")
}
