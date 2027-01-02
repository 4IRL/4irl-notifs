//go:build integration

package integration

// Live proof that one due reminder reaches every device the person chose: a ping whose type routes `personal` with two
// webhook destinations, both pointed at the test sink of docker-compose.testsinks.yml, ends with exactly one
// `delivered` delivery row per destination. Serial: the real clock and a 2 s engine tick are global. The test skips
// only when the loop flag is not "1"; the Makefile target fails a skip.

import (
	"fmt"
	"net/http"
	"os"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/personhash"
)

const (
	devicesPingType    = "pg1"
	devicesSinkBase    = "https://test-sink:8443/hook/"
	devicesDeviceCount = 2
	devicesDelivered   = "delivered"
	devicesStageAge    = 3 * time.Hour
	devicesSettle      = 6 * time.Second
)

// registerDevicesDestination registers one opted-in webhook destination for the person at the test sink and returns
// its id. The token is built at run time so no fixture carries a literal.
func registerDevicesDestination(testInstance *testing.T, appID, email, label string) int64 {
	testInstance.Helper()
	token := label + randomSuffix(testInstance)
	status, body := personalRequest(testInstance, appID, http.MethodPost, "", map[string]any{
		"email": email, "label": label, "type": "webhook",
		"secrets": map[string]string{
			"url":            devicesSinkBase + token,
			"signing_secret": ("sign" + strings.Repeat("q", signingSecretLength))[:signingSecretLength],
		},
	})
	requireStatus(testInstance, "register device "+label, status, http.StatusCreated, body)
	var created personalEnvelopeJSON
	decodeBody(testInstance, "created device "+label, body, &created)
	return created.PersonalDestination.ID
}

// deliveryStates returns "destination_name=state" of every delivery row of the app, sorted.
func deliveryStates(testInstance *testing.T, appID string) []string {
	testInstance.Helper()
	out := psql(testInstance, fmt.Sprintf(
		"SELECT d.destination_name || '=' || d.state FROM message_deliveries d JOIN messages m ON m.id = d.message_id "+
			"WHERE m.app_id = '%s' ORDER BY 1", appID))
	if out == "" {
		return nil
	}
	rows := strings.Split(out, "\n")
	sort.Strings(rows)
	return rows
}

// TestRemindersTwoDevicesWhenEnabled needs the flag-on stack with the test sink overlay (make
// delivery-integration-test-reminders).
func TestRemindersTwoDevicesWhenEnabled(testInstance *testing.T) {
	if os.Getenv(remindersFlagEnv) != "1" {
		testInstance.Skipf("%s is not 1: needs a stack with DELIVERY_REMINDERS_ENABLED=1 and the test sink overlay "+
			"(run make delivery-integration-test-reminders)", remindersFlagEnv)
	}
	waitForReady(testInstance)

	appID := "it" + randomSuffix(testInstance)[:12]
	email := "it-devices-" + randomSuffix(testInstance) + "@example.com"
	hash := personhash.Hash(email)
	registerSinkAppCleanup(testInstance, appID)
	testInstance.Cleanup(func() {
		psql(testInstance, fmt.Sprintf("delete from personal_destinations where person_hash = '%s'", hash))
	})
	appKeyFor(testInstance, appID)
	registerRemindersAppCleanup(testInstance, appID)

	idOne := registerDevicesDestination(testInstance, appID, email, "phoneone")
	idTwo := registerDevicesDestination(testInstance, appID, email, "phonetwo")

	rig := stateRig{testInstance: testInstance}
	catalog := map[string]any{
		"version": 1, "slot_minutes": remindersSlotMinutes,
		"types": []map[string]any{{
			"id": devicesPingType, "kind": "ping", "stages": []string{"due"},
			"defaults":  map[string]any{"enabled": true},
			"templates": map[string]any{"title": "{label} is due", "body": "Due in {group}"},
		}},
	}
	status, body := rig.call(appID, appID, http.MethodPut, catalogPathSuffix, catalog)
	requireStatus(testInstance, "PUT ping catalog", status, http.StatusOK, body)

	now := time.Now().UTC()
	slotMinute := (now.Hour()*60 + now.Minute()) / remindersSlotMinutes * remindersSlotMinutes
	rig.requirePushOK("push the due ping", appID, stateBatch(
		[]map[string]any{{"key": remindersGroupKey, "label": "Group One", "time_zone": "UTC", "members": []string{hash}}},
		[]map[string]any{{
			"key": remindersItemKey, "group_key": remindersGroupKey, "type_id": devicesPingType, "label": "Item One",
			// A ping fires on the first slot at or after its stage time, so the stage is entered well before the
			// current slot start (slotMinute is at most one slot old).
			"stages": []map[string]any{{"name": "due", "at": now.Add(-devicesStageAge).Truncate(time.Second).Format(time.RFC3339)}},
		}},
		[]map[string]any{{
			"person_hash": hash, "enabled": true, "slot_minute": slotMinute,
			"groups": []map[string]any{{"group_key": remindersGroupKey, "opted_in": true}},
			"types": []map[string]any{{
				"type_id": devicesPingType, "enabled": true, "routing": "personal",
				"personal_destination_ids": []int64{idOne, idTwo},
			}},
		}},
	))

	want := []string{
		fmt.Sprintf("@personal_%d=%s", idOne, devicesDelivered),
		fmt.Sprintf("@personal_%d=%s", idTwo, devicesDelivered),
	}
	sort.Strings(want)
	deadline := time.Now().Add(remindersOnBudget)
	for {
		got := deliveryStates(testInstance, appID)
		if strings.Join(got, ",") == strings.Join(want, ",") {
			// A duplicate send would show up within a few ticks: the rows must stay exactly the two.
			time.Sleep(devicesSettle)
			if again := deliveryStates(testInstance, appID); strings.Join(again, ",") != strings.Join(want, ",") {
				testInstance.Fatalf("deliveries changed after settling: %v, want %v", again, want)
			}
			return
		}
		if time.Now().After(deadline) {
			testInstance.Fatalf("after %s the %d devices' deliveries = %v, want %v (fires: %v); a dead row with a TLS error "+
				"means the test sink CA mount or DELIVERY_TEST_SINK_CA_FILE", remindersOnBudget, devicesDeviceCount, got, want, firesOf(testInstance, appID))
		}
		time.Sleep(ntfyPollInterval)
	}
}
