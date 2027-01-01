package engine

import (
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/message"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
)

const (
	householdURL = "https://app.example.test/households/home"
	itemPageURL  = "https://app.example.test/items/i1"
	newHomeURL   = "https://app.example.test/households/home-2"
)

func groupWithURL(url string, members ...string) reminders.Group {
	base := group(testGroup, members...)
	base.URL = url
	return base
}

func zonedGroupWithURL(url string, dests ...reminders.GroupDestination) reminders.Group {
	base := zonedGroup("UTC", dests...)
	base.URL = url
	return base
}

// onlyEnvelopeURL returns the click url of the one envelope a tick sent.
func onlyEnvelopeURL(t *testing.T, sent []message.Envelope) string {
	t.Helper()
	if len(sent) != 1 || sent[0].Display == nil {
		t.Fatalf("envelopes = %+v, want exactly one with a display", sent)
	}
	return sent[0].Display.URL
}

func TestPersonDigestClickURLIsTheGroupURL(t *testing.T) {
	for _, testCase := range []struct{ name, groupURL, want string }{
		{"with a group url", householdURL, householdURL},
		{"without a group url", "", ""},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			fix := newFixture(t)
			fix.batch(testApp, []reminders.Group{groupWithURL(testCase.groupURL, hashAlice)},
				[]itemSpec{{key: "i1", typeID: "st", at: hourAgo(), url: itemPageURL}}, []reminders.Preference{optedIn(hashAlice)})
			fix.tick()
			if got := fix.envelopeFor(hashAlice).Display.URL; got != testCase.want {
				t.Fatalf("url = %q, want %q", got, testCase.want)
			}
		})
	}
}

func TestPersonLookaheadClickURLIsTheGroupURL(t *testing.T) {
	for _, testCase := range []struct{ name, groupURL, want string }{
		{"with a group url", householdURL, householdURL},
		{"without a group url", "", ""},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			fix := newLookaheadFixture(t)
			fix.batch(testApp, []reminders.Group{groupWithURL(testCase.groupURL, hashAlice)},
				[]itemSpec{{key: "i1", typeID: "la", at: utc(time.March, 12, 9, 0)}}, []reminders.Preference{optedIn(hashAlice)})
			fix.tick()
			if got := fix.envelopeFor(hashAlice).Display.URL; got != testCase.want {
				t.Fatalf("url = %q, want %q", got, testCase.want)
			}
		})
	}
}

func TestPersonPingClickURLPrefersTheItemThenTheGroup(t *testing.T) {
	for _, testCase := range []struct{ name, groupURL, itemURL, want string }{
		{"item url wins over group url", householdURL, itemPageURL, itemPageURL},
		{"group url when the item has none", householdURL, "", householdURL},
		{"none with neither", "", "", ""},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			fix := newPingFixture(t)
			fix.batch(testApp, []reminders.Group{groupWithURL(testCase.groupURL, hashAlice)},
				[]itemSpec{{key: "i1", typeID: "p_once", at: todayStage(), url: testCase.itemURL}}, []reminders.Preference{optedIn(hashAlice)})
			fix.tick()
			if got := fix.envelopeFor(hashAlice).Display.URL; got != testCase.want {
				t.Fatalf("url = %q, want %q", got, testCase.want)
			}
		})
	}
}

func TestGroupDigestAndLookaheadClickURLIsTheGroupURL(t *testing.T) {
	for _, testCase := range []struct{ name, typeID string }{{"digest", "st"}, {"lookahead", "la"}} {
		for _, groupURL := range []string{householdURL, ""} {
			t.Run(testCase.name+"/"+groupURL, func(t *testing.T) {
				fix := newGroupFixtureForType(t, testCase.typeID, map[int64]registry.AppDestination{1: activeDest("hh_chan")})
				fix.setNow(mondayNow())
				fix.batch(testApp, []reminders.Group{zonedGroupWithURL(groupURL, gdest(1, testCase.typeID))},
					[]itemSpec{{key: "i1", typeID: testCase.typeID, at: utc(time.March, 9, 9, 0), url: itemPageURL}}, nil)
				fix.tick()
				if got := onlyEnvelopeURL(t, fix.envelopesTo("hh_chan")); got != groupURL {
					t.Fatalf("url = %q, want %q", got, groupURL)
				}
			})
		}
	}
}

func TestGroupPingClickURLPrefersTheItemThenTheGroup(t *testing.T) {
	for _, testCase := range []struct{ name, groupURL, itemURL, want string }{
		{"item url wins over group url", householdURL, itemPageURL, itemPageURL},
		{"group url when the item has none", householdURL, "", householdURL},
		{"none with neither", "", "", ""},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			fix := newGroupKindsFixture(t, map[int64]registry.AppDestination{1: activeDest("hh_chan")})
			fix.batch(testApp, []reminders.Group{zonedGroupWithURL(testCase.groupURL, gdest(1, "p_once"))},
				[]itemSpec{{key: "i1", typeID: "p_once", at: todayStage(), url: testCase.itemURL}}, nil)
			fix.tick()
			if got := onlyEnvelopeURL(t, fix.envelopesTo("hh_chan")); got != testCase.want {
				t.Fatalf("url = %q, want %q", got, testCase.want)
			}
		})
	}
}

// The url is the group's value at send time: a change between two ticks reaches the next send.
func TestGroupURLChangedBetweenTicksIsUsedByTheNextSend(t *testing.T) {
	fix := newFixture(t)
	fix.batch(testApp, []reminders.Group{groupWithURL(householdURL, hashAlice)},
		[]itemSpec{{key: "i1", typeID: "st", at: hourAgo()}}, []reminders.Preference{optedIn(hashAlice)})
	fix.tick()
	if got := fix.envelopeFor(hashAlice).Display.URL; got != householdURL {
		t.Fatalf("first url = %q, want %q", got, householdURL)
	}

	fix.setNow(testNow.Add(24 * time.Hour))
	fix.batch(testApp, []reminders.Group{groupWithURL(newHomeURL, hashAlice)},
		[]itemSpec{{key: "i2", typeID: "st", at: fix.clock.Now().Add(-time.Hour)}}, nil)
	fix.tick()

	fix.messages.mutex.Lock()
	defer fix.messages.mutex.Unlock()
	if len(fix.messages.envelopes) != 2 {
		t.Fatalf("envelopes = %d, want 2", len(fix.messages.envelopes))
	}
	if got := fix.messages.envelopes[1].Display.URL; got != newHomeURL {
		t.Fatalf("second url = %q, want %q", got, newHomeURL)
	}
}
