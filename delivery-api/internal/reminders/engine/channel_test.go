package engine

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/message"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
)

// setChannel rewrites the stored catalog of the test app with a channel.
func (fix *fixture) setChannel(channel string) {
	fix.t.Helper()
	fix.setChannelFor(testApp, channel)
}

// setChannelFor rewrites the stored catalog of the given app with a channel.
func (fix *fixture) setChannelFor(appID, channel string) {
	fix.t.Helper()
	stored, err := fix.store.GetCatalog(context.Background(), appID)
	if err != nil {
		fix.t.Fatalf("get catalog: %v", err)
	}
	catalog := stored.Catalog
	catalog.Channel = channel
	if _, err := fix.store.PutCatalog(context.Background(), appID, catalog, testNow.Add(-71*time.Hour)); err != nil {
		fix.t.Fatalf("put catalog: %v", err)
	}
}

// newGroupFixtureForType builds the group fixture whose catalog holds the type:
// the digest type lives in the default catalog, the ping and lookahead types in
// the group kinds one.
func newGroupFixtureForType(t *testing.T, typeID string, dests map[int64]registry.AppDestination) *fixture {
	t.Helper()
	if typeID == "st" {
		fix, _ := newGroupFixture(t, dests)
		return fix
	}
	return newGroupKindsFixture(t, dests)
}

func groupItemAt(typeID string) time.Time {
	if typeID == "p_once" {
		return todayStage()
	}
	return utc(time.March, 9, 9, 0)
}

func firstChannel(sent []message.Envelope) string {
	if len(sent) == 0 {
		return ""
	}
	return sent[0].Channel
}

func TestPersonEnvelopesUseTheCatalogChannel(t *testing.T) {
	for _, testCase := range []struct {
		name, typeID, channel, want string
		newFix                      func(t *testing.T) *fixture
		itemAt                      func() time.Time
	}{
		{"digest with channel", "st", "all", "all", newFixture, hourAgo},
		{"digest default", "st", "", Channel, newFixture, hourAgo},
		{"lookahead with channel", "la", "all", "all", newLookaheadFixture, func() time.Time { return utc(time.March, 12, 9, 0) }},
		{"lookahead default", "la", "", Channel, newLookaheadFixture, func() time.Time { return utc(time.March, 12, 9, 0) }},
		{"ping with channel", "p_once", "all", "all", newPingFixture, todayStage},
		{"ping default", "p_once", "", Channel, newPingFixture, todayStage},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			fix := testCase.newFix(t)
			fix.setChannel(testCase.channel)
			fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
				[]itemSpec{{key: "i1", typeID: testCase.typeID, at: testCase.itemAt()}}, []reminders.Preference{optedIn(hashAlice)})
			fix.tick()
			if got := fix.envelopeFor(hashAlice).Channel; got != testCase.want {
				t.Fatalf("channel = %q, want %q", got, testCase.want)
			}
		})
	}
}

func TestGroupEnvelopesUseTheCatalogChannel(t *testing.T) {
	for _, typeID := range []string{"st", "la", "p_once"} {
		for _, channel := range []string{"all", ""} {
			want := channel
			if want == "" {
				want = Channel
			}
			t.Run(typeID+"/"+channel, func(t *testing.T) {
				fix := newGroupFixtureForType(t, typeID, map[int64]registry.AppDestination{1: activeDest("hh_chan")})
				fix.setChannel(channel)
				if typeID != "p_once" {
					fix.setNow(mondayNow())
				}
				fix.batch(testApp, []reminders.Group{zonedGroupWithURL("", gdest(1, typeID))},
					[]itemSpec{{key: "i1", typeID: typeID, at: groupItemAt(typeID)}}, nil)
				fix.tick()
				sent := fix.envelopesTo("hh_chan")
				if len(sent) != 1 || sent[0].Channel != want {
					t.Fatalf("sent = %d envelopes, channel %q, want 1 on %q", len(sent), firstChannel(sent), want)
				}
			})
		}
	}
}

func TestTopicLengthWarningFollowsTheEffectiveChannel(t *testing.T) {
	for _, testCase := range []struct {
		name, channel string
		appLen, warns int
	}{
		{"default channel, 37 char app id fits", "", 37, 0},
		{"default channel, 38 char app id warns", "", 38, 1},
		{"short channel, 43 char app id fits exactly", "all", 43, 0},
		{"long channel, exactly 64 fits", strings.Repeat("c", 32), 14, 0},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			fix := newFixture(t)
			appID := strings.Repeat("a", testCase.appLen)
			fix.putApp(appID)
			fix.setChannelFor(appID, testCase.channel)
			// Two ticks: the warning repeats on every tick.
			fix.tick()
			fix.clock.Advance(time.Minute)
			fix.tick()
			if got := fix.countLogs("step=topic_length"); got != testCase.warns*2 {
				t.Fatalf("topic_length warnings = %d, want %d: %s", got, testCase.warns*2, fix.logs.String())
			}
		})
	}
}
