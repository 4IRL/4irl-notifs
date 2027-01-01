//go:build integration

package integration

// Live proof of reminder links and the app's own channel against the compose stack with the reminders loop on: app A
// (catalog channel "all", group url) gets a person digest, a person lookahead and a group digest, and each is read off
// real ntfy the way a phone would, with its Click equal to the group url; app B (no channel, no url) still lands on
// the default `reminders` channel with no Click. Serial: the real clock and a 2 s engine tick are global. The test
// skips only when the loop flag is not "1" (the default-off stack of a plain run); the Makefile target fails a skip.

import (
	"fmt"
	"net/http"
	"os"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/personhash"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
)

const (
	linksChannel       = "all"
	linksDefaultTopic  = "reminders"
	linksGroupURL      = "https://example.com/households/links-proof"
	linksDigestType    = "dg1"
	linksLookaheadType = "la1"
	linksGroupLabel    = "Group One"
	linksDigestTitle   = "Group One: 1 due"
	linksLookTitle     = "Coming up in Group One"
	linksDaysPerWeek   = 7
	linksLookaheadDays = 7
	linksItemAhead     = 48 * time.Hour
)

// linksApp is one app of the proof: its id, key, subscriber and the reminders to push.
type linksApp struct {
	id         string
	key        string
	subscriber provisionedSubscriber
}

func linksCatalog(channel string, withLookahead bool) map[string]any {
	types := []map[string]any{{
		"id": linksDigestType, "kind": "digest", "stages": []string{"due"}, "digest_window": "state",
		"defaults":  map[string]any{"enabled": true},
		"templates": map[string]any{"title": "{group}: {count} due", "body": "{list}{more}"},
	}}
	if withLookahead {
		types = append(types, map[string]any{
			"id": linksLookaheadType, "kind": "lookahead", "stages": []string{"due"}, "lookahead_days": linksLookaheadDays,
			"defaults":  map[string]any{"enabled": true},
			"templates": map[string]any{"title": "Coming up in {group}", "body": "{count} due: {list}{more}"},
		})
	}
	catalog := map[string]any{"version": 1, "slot_minutes": remindersSlotMinutes, "types": types}
	if channel != "" {
		catalog["channel"] = channel
	}
	return catalog
}

// isoWeekdayUTC is today's ISO weekday (Monday 1 ... Sunday 7) in UTC.
func isoWeekdayUTC(now time.Time) int {
	weekday := int(now.Weekday())
	if weekday == 0 {
		return linksDaysPerWeek
	}
	return weekday
}

// newLinksApp binds an app, provisions its subscriber, mints its publisher and registers every cleanup. Cleanups
// run last-registered first: reminder rows go before the messages, and the ntfy users after the database rows.
func newLinksApp(testInstance *testing.T, kind, appID string) linksApp {
	testInstance.Helper()
	email := "it-rlinks-" + kind + "-" + randomSuffix(testInstance) + "@example.com"
	key := appKeyFor(testInstance, appID)
	registerSinkAppCleanup(testInstance, appID)
	testInstance.Cleanup(func() { deprovisionUser(testInstance, appID+"-publisher") })
	subscriber := provisionSubscriber(testInstance, appID, key, email)
	status, body := apiRequest(testInstance, http.MethodPost, adminBasePath+"/apps/"+appID+"/ntfy-publisher", nil)
	requireStatus(testInstance, "POST ntfy-publisher for "+appID, status, http.StatusOK, body)
	return linksApp{id: appID, key: key, subscriber: subscriber}
}

// createGroupDestination creates an app-owned ntfy destination on topic {app}-group and returns its id and topic.
func createGroupDestination(testInstance *testing.T, app linksApp, token string) (int64, string) {
	testInstance.Helper()
	name := app.id + "_group"
	topic := app.id + "-group"
	status, body := apiRequestWithAuthorization(testInstance, bearer(app.key), http.MethodPost,
		"/v1/apps/"+app.id+"/destinations", map[string]any{
			"name": name, "type": registry.TypeNtfy, "kind": registry.KindBusiness,
			"config":  map[string]string{"topic": topic},
			"secrets": map[string]string{"access_token": token},
		})
	if status == http.StatusCreated {
		cleanupDestination(testInstance, name)
	}
	requireStatus(testInstance, "create group destination for "+app.id, status, http.StatusCreated, body)
	var created destinationEnvelope
	decodeBody(testInstance, "created group destination", body, &created)
	return created.Destination.ID, topic
}

// waitForEvents polls a topic until it holds want message events or the budget ends, and returns what it read.
func waitForEvents(testInstance *testing.T, topic, token string, want int) []ntfyEvent {
	testInstance.Helper()
	deadline := time.Now().Add(remindersOnBudget)
	for {
		events := readNtfyTopic(testInstance, topic, token)
		if len(events) >= want || time.Now().After(deadline) {
			return events
		}
		time.Sleep(ntfyPollInterval)
	}
}

// requireClicks requires exactly the wanted titles on events, each with Click equal to wantClick.
func requireClicks(testInstance *testing.T, topic string, events []ntfyEvent, wantClick string, wantTitles ...string) {
	testInstance.Helper()
	if len(events) != len(wantTitles) {
		testInstance.Fatalf("ntfy topic %s holds %d messages (%+v), want %d titled %v", topic, len(events), events, len(wantTitles), wantTitles)
	}
	for _, title := range wantTitles {
		found := false
		for _, event := range events {
			if event.Title != title {
				continue
			}
			found = true
			if event.Click != wantClick {
				testInstance.Fatalf("ntfy topic %s message %q click = %q, want %q", topic, title, event.Click, wantClick)
			}
		}
		if !found {
			testInstance.Fatalf("ntfy topic %s has no message titled %q (got %+v)", topic, title, events)
		}
	}
}

// registerLinksLeftoverCheck fails the test when an app still owns a reminder row, message, publisher or
// destination after every other cleanup ran. Registered first so it runs last.
func registerLinksLeftoverCheck(testInstance *testing.T, appIDs ...string) {
	testInstance.Helper()
	testInstance.Cleanup(func() {
		for _, appID := range appIDs {
			tables := append([]string{"messages", "app_publishers"}, remindersAppTables...)
			for _, table := range tables {
				if count := psql(testInstance, fmt.Sprintf("SELECT count(*) FROM %s WHERE app_id = '%s'", table, appID)); count != "0" {
					testInstance.Errorf("leftover: %s still has %s rows for %s", table, count, appID)
				}
			}
			if count := psql(testInstance, fmt.Sprintf("SELECT count(*) FROM destinations WHERE name LIKE '%s\\_%%'", appID)); count != "0" {
				testInstance.Errorf("leftover: %s destinations named for %s", count, appID)
			}
		}
	})
}

// TestRemindersLinksAndChannelWhenEnabled needs the same flag-on stack as TestRemindersLoopWhenEnabled. Serial: the
// real clock and the engine tick are global.
func TestRemindersLinksAndChannelWhenEnabled(testInstance *testing.T) {
	if os.Getenv(remindersFlagEnv) != "1" {
		testInstance.Skipf("%s is not 1: needs a stack with DELIVERY_REMINDERS_ENABLED=1 "+
			"(run make delivery-integration-test-reminders)", remindersFlagEnv)
	}
	waitForReady(testInstance)

	// The leftover check is registered before anything else exists, so it runs after every other cleanup.
	idA := "it" + randomSuffix(testInstance)[:12]
	idB := "it" + randomSuffix(testInstance)[:12]
	registerLinksLeftoverCheck(testInstance, idA, idB)
	appA := newLinksApp(testInstance, "a", idA)
	appB := newLinksApp(testInstance, "b", idB)

	rig := stateRig{testInstance: testInstance}
	groupToken := writableNtfyToken(testInstance)
	destinationID, groupTopic := createGroupDestination(testInstance, appA, groupToken)
	// Registered after the destination's own cleanup so (LIFO) the reminder rows, then the messages, go before the
	// destination they reference.
	registerSinkAppCleanup(testInstance, appA.id)
	registerRemindersAppCleanup(testInstance, appA.id)
	registerRemindersAppCleanup(testInstance, appB.id)

	now := time.Now().UTC()
	slotMinute := (now.Hour()*60 + now.Minute()) / remindersSlotMinutes * remindersSlotMinutes
	weekday := isoWeekdayUTC(now)
	pastDue := now.Add(-10 * time.Minute).Truncate(time.Second).Format(time.RFC3339)
	upcoming := now.Add(linksItemAhead).Truncate(time.Second).Format(time.RFC3339)

	// App A: channel "all", a group url, a digest and a lookahead for the person, a digest for the group destination.
	status, body := rig.call(appA.id, appA.id, http.MethodPut, catalogPathSuffix, linksCatalog(linksChannel, true))
	requireStatus(testInstance, "PUT catalog for app A", status, http.StatusOK, body)
	rig.requirePushOK("push reminders for app A", appA.id, stateBatch(
		[]map[string]any{{
			"key": remindersGroupKey, "label": linksGroupLabel, "time_zone": "UTC", "url": linksGroupURL,
			"members": []string{appA.subscriber.PersonHash},
			"destinations": []map[string]any{{
				"destination_id": destinationID, "slot_minute": slotMinute, "enabled_types": []string{linksDigestType},
			}},
		}},
		[]map[string]any{
			{
				"key": "i1", "group_key": remindersGroupKey, "type_id": linksDigestType, "label": "Item One",
				"stages": []map[string]any{{"name": "due", "at": pastDue}},
			},
			{
				"key": "i2", "group_key": remindersGroupKey, "type_id": linksLookaheadType, "label": "Item Two",
				"stages": []map[string]any{{"name": "due", "at": upcoming}},
			},
		},
		[]map[string]any{{
			"person_hash": appA.subscriber.PersonHash, "enabled": true, "slot_minute": slotMinute, "weekday": weekday,
			"groups": []map[string]any{{"group_key": remindersGroupKey, "opted_in": true}},
			"types": []map[string]any{
				{"type_id": linksDigestType, "enabled": true, "routing": "ntfy"},
				{"type_id": linksLookaheadType, "enabled": true, "routing": "ntfy"},
			},
		}},
	))

	// App B: no channel, no url, one digest for the person.
	status, body = rig.call(appB.id, appB.id, http.MethodPut, catalogPathSuffix, linksCatalog("", false))
	requireStatus(testInstance, "PUT catalog for app B", status, http.StatusOK, body)
	rig.requirePushOK("push reminders for app B", appB.id, stateBatch(
		[]map[string]any{{
			"key": remindersGroupKey, "label": linksGroupLabel, "time_zone": "UTC",
			"members": []string{appB.subscriber.PersonHash},
		}},
		[]map[string]any{{
			"key": "i1", "group_key": remindersGroupKey, "type_id": linksDigestType, "label": "Item One",
			"stages": []map[string]any{{"name": "due", "at": pastDue}},
		}},
		[]map[string]any{{
			"person_hash": appB.subscriber.PersonHash, "enabled": true, "slot_minute": slotMinute,
			"groups": []map[string]any{{"group_key": remindersGroupKey, "opted_in": true}},
			"types":  []map[string]any{{"type_id": linksDigestType, "enabled": true, "routing": "ntfy"}},
		}},
	))

	// App A reads: the person's own topic on the chosen channel, and the group destination's topic.
	topicA := personhash.PersonChannelTopic(appA.id, appA.subscriber.PersonHash, linksChannel)
	eventsA := waitForEvents(testInstance, topicA, appA.subscriber.Token, 2)
	requireClicks(testInstance, topicA, eventsA, linksGroupURL, linksDigestTitle, linksLookTitle)
	groupEvents := waitForEvents(testInstance, groupTopic, groupToken, 1)
	requireClicks(testInstance, groupTopic, groupEvents, linksGroupURL, linksDigestTitle)

	// Nothing for app A lands on the default channel.
	defaultA := personhash.PersonChannelTopic(appA.id, appA.subscriber.PersonHash, linksDefaultTopic)
	if events := readNtfyTopic(testInstance, defaultA, appA.subscriber.Token); len(events) != 0 {
		testInstance.Fatalf("ntfy topic %s holds %d messages (%+v), want none: the channel must replace the default", defaultA, len(events), events)
	}

	// App B reads: the default channel, with no link.
	topicB := personhash.PersonChannelTopic(appB.id, appB.subscriber.PersonHash, linksDefaultTopic)
	eventsB := waitForEvents(testInstance, topicB, appB.subscriber.Token, 1)
	requireClicks(testInstance, topicB, eventsB, "", linksDigestTitle)
}
