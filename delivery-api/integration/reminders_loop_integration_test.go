//go:build integration

package integration

// Live tests of the reminders loop flag against the compose stack: with DELIVERY_REMINDERS_ENABLED on, a seeded due
// digest produces a ledger row and /readyz carries a fresh `reminders` entry; with it off, the same seed produces no
// row and /readyz has no `reminders` entry. Both tests use one seed helper, and the off test first proves that seed is
// due by running one in-process engine tick over a separate proof app. Both are serial (a real-clock wait, and the
// readiness body is global).
//
// The flag the stack runs with is forwarded as NOTIFS_DELIVERY_REMINDERS_ENABLED by the Makefile targets. A wrong flag
// fails (never skips); the enabled test skips only when the variable is not "1" (the default-off stack of a plain run).

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/message"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/pgtest"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders/engine"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders/remindertest"
)

const (
	remindersFlagEnv     = "NOTIFS_DELIVERY_REMINDERS_ENABLED"
	remindersTickEnv     = "NOTIFS_DELIVERY_REMINDERS_TICK_SECONDS"
	remindersDefaultTick = 2 * time.Second
	remindersDigestType  = "dg1"
	remindersGroupKey    = "g1"
	remindersItemKey     = "i1"
	remindersSlotMinutes = 15
	remindersOnBudget    = 40 * time.Second
	remindersProofBudget = 30 * time.Second
	remindersPollEvery   = 500 * time.Millisecond
)

// remindersSeedFaultReasons are ledger reasons that mean the seed itself was wrong, not the loop.
var remindersSeedFaultReasons = []string{"not_opted_in", "empty", "disabled", "stale", "unknown_type", "missing_template"}

type remindersReadyz struct {
	Reminders *struct {
		LastTickAt *string `json:"last_tick_at"`
		Stale      bool    `json:"stale"`
	} `json:"reminders"`
}

func remindersTick(testInstance *testing.T) time.Duration {
	testInstance.Helper()
	raw := os.Getenv(remindersTickEnv)
	if raw == "" {
		return remindersDefaultTick
	}
	seconds, parseErr := strconv.Atoi(raw)
	if parseErr != nil || seconds < 1 {
		testInstance.Fatalf("%s=%q is not a positive number of seconds", remindersTickEnv, raw)
	}
	return time.Duration(seconds) * time.Second
}

func fetchRemindersReadyz(testInstance *testing.T) remindersReadyz {
	testInstance.Helper()
	response, getErr := readyzClient.Get(deliveryURL() + "/readyz")
	if getErr != nil {
		testInstance.Fatalf("GET /readyz: %v", getErr)
	}
	defer func() {
		if closeErr := response.Body.Close(); closeErr != nil {
			testInstance.Errorf("closing /readyz body: %v", closeErr)
		}
	}()
	var body remindersReadyz
	if decodeErr := json.NewDecoder(response.Body).Decode(&body); decodeErr != nil {
		testInstance.Fatalf("decoding /readyz body (status %d): %v", response.StatusCode, decodeErr)
	}
	return body
}

// seedDueDigest creates appID's catalog (one digest type, state window) and pushes a UTC group, an opted-in person
// whose slot_minute is the current UTC minute rounded down to the slot size (so the slot is due), and an item whose
// only stage is already past. Cleanup removes everything the app owns, ledger and cursors included.
func seedDueDigest(testInstance *testing.T, appID string) {
	testInstance.Helper()
	seedDigestCatalog(testInstance, appID)
	pushDueDigest(testInstance, appID)
}

// remindersAppTables are the reminder tables that carry an app_id column (the child tables cascade from them).
var remindersAppTables = []string{
	"reminder_fires", "reminder_digest_cursors", "reminder_app_settings", "reminder_items",
	"reminder_groups", "reminder_preferences", "reminder_snapshots", "reminder_catalogs",
}

// registerRemindersAppCleanup removes every reminder row appID owns when the test ends.
func registerRemindersAppCleanup(testInstance *testing.T, appID string) {
	testInstance.Helper()
	testInstance.Cleanup(func() {
		for _, table := range remindersAppTables {
			psql(testInstance, fmt.Sprintf("DELETE FROM %s WHERE app_id = '%s'", table, appID))
		}
	})
}

// seedDigestCatalog binds appID, registers its cleanup and PUTs its digest catalog, without pushing any state, so a
// test can change the app's settings before the digest is due.
func seedDigestCatalog(testInstance *testing.T, appID string) {
	testInstance.Helper()
	rig := stateRig{testInstance: testInstance}
	appKeyFor(testInstance, appID) // binds first, so the cleanup below runs before the unbind
	registerRemindersAppCleanup(testInstance, appID)

	catalog := map[string]any{
		"version": 1, "slot_minutes": remindersSlotMinutes,
		"types": []map[string]any{{
			"id": remindersDigestType, "kind": "digest", "stages": []string{"due"}, "digest_window": "state",
			"defaults":  map[string]any{"enabled": true},
			"templates": map[string]any{"title": "{group}: {count} due", "body": "{list}{more}"},
		}},
	}
	status, body := rig.call(appID, appID, http.MethodPut, catalogPathSuffix, catalog)
	requireStatus(testInstance, "PUT digest catalog for "+appID, status, http.StatusOK, body)
}

// pushDueDigest pushes the group, opted-in person and past-due item that make appID's digest due (see seedDueDigest).
func pushDueDigest(testInstance *testing.T, appID string) {
	testInstance.Helper()
	rig := stateRig{testInstance: testInstance}
	now := time.Now().UTC()
	slotMinute := (now.Hour()*60 + now.Minute()) / remindersSlotMinutes * remindersSlotMinutes
	batch := stateBatch(
		[]map[string]any{{"key": remindersGroupKey, "label": "Group One", "time_zone": "UTC", "members": []string{personOne}}},
		[]map[string]any{{
			"key": remindersItemKey, "group_key": remindersGroupKey, "type_id": remindersDigestType, "label": "Item One",
			"stages": []map[string]any{{"name": "due", "at": now.Add(-10 * time.Minute).Truncate(time.Second).Format(time.RFC3339)}},
		}},
		[]map[string]any{{
			"person_hash": personOne, "enabled": true, "slot_minute": slotMinute,
			"groups": []map[string]any{{"group_key": remindersGroupKey, "opted_in": true}},
			"types":  []map[string]any{{"type_id": remindersDigestType, "enabled": true, "routing": "ntfy"}},
		}},
	)
	rig.requirePushOK("push digest seed for "+appID, appID, batch)
}

// firesOf returns "status:reason" of every ledger row of appID, one per line.
func firesOf(testInstance *testing.T, appID string) []string {
	testInstance.Helper()
	out := psql(testInstance, fmt.Sprintf(
		"SELECT status || ':' || coalesce(reason, '') FROM reminder_fires WHERE app_id = '%s' ORDER BY id", appID))
	if out == "" {
		return nil
	}
	return strings.Split(out, "\n")
}

// countAttempted counts the rows whose digest was submitted (sent or failed).
func countAttempted(fires []string) int {
	attempted := 0
	for _, fire := range fires {
		if strings.HasPrefix(fire, "sent:") || strings.HasPrefix(fire, "failed:") {
			attempted++
		}
	}
	return attempted
}

// requireNoSeedFault fails on a ledger row whose reason says the seed was wrong. The one tolerated skip is
// `stale`: the loop also evaluates yesterday's slot, which is past the catch-up window and is closed stale by design
// (a due digest's own row is the sent or failed one).
func requireNoSeedFault(testInstance *testing.T, fires []string) {
	testInstance.Helper()
	for _, fire := range fires {
		if fire == "skipped:stale" {
			continue
		}
		for _, fault := range remindersSeedFaultReasons {
			if strings.HasSuffix(fire, ":"+fault) {
				testInstance.Errorf("ledger row %q carries seed-fault reason %q: the seed was not a valid due digest", fire, fault)
			}
		}
	}
}

func newLoopAppID(testInstance *testing.T, kind string) string {
	testInstance.Helper()
	return appDestinationsAppPrefix + "rl" + kind + randomSuffix(testInstance)
}

// TestRemindersLoopWhenEnabled needs a stack started with DELIVERY_REMINDERS_ENABLED=1 and a short tick (make
// delivery-integration-test-reminders). Serial: the readiness body and the real clock are global.
func TestRemindersLoopWhenEnabled(testInstance *testing.T) {
	if os.Getenv(remindersFlagEnv) != "1" {
		testInstance.Skipf("%s is not 1: needs a stack with DELIVERY_REMINDERS_ENABLED=1 "+
			"(run make delivery-integration-test-reminders)", remindersFlagEnv)
	}
	waitForReady(testInstance)
	appID := newLoopAppID(testInstance, "on")
	seedDueDigest(testInstance, appID)

	deadline := time.Now().Add(remindersOnBudget)
	var fires []string
	for time.Now().Before(deadline) {
		if fires = firesOf(testInstance, appID); countAttempted(fires) > 0 {
			break
		}
		time.Sleep(remindersPollEvery)
	}
	if countAttempted(fires) == 0 {
		testInstance.Fatalf("no sent or failed reminder_fires row for %s within %s (rows: %v): the flag is on, so the loop must "+
			"claim and send the seeded due digest (is the stack recreated with DELIVERY_REMINDERS_ENABLED=1?)",
			appID, remindersOnBudget, fires)
	}
	requireNoSeedFault(testInstance, fires)

	// The freshness handed to the readiness body is the one the runner records to: after a tick it is fresh.
	// A slow first Submit can outlast the freshness limit, so allow the next tick to refresh it before failing.
	readyz := fetchRemindersReadyz(testInstance)
	for freshDeadline := time.Now().Add(remindersOnBudget); readyz.Reminders != nil && readyz.Reminders.Stale &&
		time.Now().Before(freshDeadline); {
		time.Sleep(remindersPollEvery)
		readyz = fetchRemindersReadyz(testInstance)
	}
	if readyz.Reminders == nil {
		testInstance.Fatal("/readyz has no reminders entry with the flag on")
	}
	if readyz.Reminders.Stale || readyz.Reminders.LastTickAt == nil || *readyz.Reminders.LastTickAt == "" {
		testInstance.Fatalf("/readyz reminders = %+v after a tick, want fresh with a last_tick_at", readyz.Reminders)
	}
}

// proofMessages is the engine's Messages for the proof tick: it accepts every submit.
type proofMessages struct{}

func (proofMessages) Submit(_ context.Context, _ message.Envelope) (message.StoredMessage, message.SubmitOutcome, error) {
	return message.StoredMessage{}, message.SubmitOutcome{}, nil
}

// proveSeedDue runs one in-process engine tick confined to proofApp and requires a `sent` ledger row for it.
func proveSeedDue(testInstance *testing.T, proofApp string) {
	testInstance.Helper()
	if os.Getenv("NOTIFS_DELIVERY_TEST_DSN") == "" {
		testInstance.Fatal("NOTIFS_DELIVERY_TEST_DSN is unset: the flag-off proof tick needs the stack's database " +
			"(run via make delivery-integration-test-reminders-off)")
	}
	ctx, cancel := context.WithTimeout(context.Background(), remindersProofBudget)
	defer cancel()
	pool, poolErr := pgxpool.New(ctx, pgtest.DSN())
	if poolErr != nil {
		testInstance.Fatalf("connecting the proof tick to the delivery database: %v", poolErr)
	}
	defer pool.Close()
	store := remindertest.NewStore(reminders.NewPGStore(pool))
	store.SetAppAllowList([]string{proofApp})
	proofEngine, newErr := engine.New(engine.Config{Store: store, Messages: proofMessages{}})
	if newErr != nil {
		testInstance.Fatalf("building the proof engine: %v", newErr)
	}
	if _, tickErr := proofEngine.Tick(ctx); tickErr != nil {
		testInstance.Fatalf("proof tick: %v", tickErr)
	}
	fires := firesOf(testInstance, proofApp)
	sent := 0
	for _, fire := range fires {
		if fire == "sent:" {
			sent++
		}
	}
	requireNoSeedFault(testInstance, fires)
	if sent != 1 {
		testInstance.Fatalf("proof tick ledger rows for %s = %v, want exactly one sent: the shared seed is not due "+
			"(check slot_minute against the UTC minute rounded to the slot size, the opt-in/enabled preference and the item's expires_at)",
			proofApp, fires)
	}
}

// TestRemindersLoopIdleWhenDisabled needs a stack with the flag off (the default). Serial: the readiness body and
// the real clock are global.
func TestRemindersLoopIdleWhenDisabled(testInstance *testing.T) {
	if flag := os.Getenv(remindersFlagEnv); flag == "1" {
		testInstance.Fatalf("%s=1: this test needs a stack with DELIVERY_REMINDERS_ENABLED=0", remindersFlagEnv)
	}
	waitForReady(testInstance)
	stackApp := newLoopAppID(testInstance, "off")
	proofApp := newLoopAppID(testInstance, "pf")
	seedDueDigest(testInstance, stackApp)
	seedDueDigest(testInstance, proofApp)

	proveSeedDue(testInstance, proofApp)

	time.Sleep(3 * remindersTick(testInstance)) // past two ticks of a loop that must not exist
	if fires := firesOf(testInstance, stackApp); len(fires) != 0 {
		testInstance.Fatalf("flag off but %s has ledger rows %v", stackApp, fires)
	}
	if readyz := fetchRemindersReadyz(testInstance); readyz.Reminders != nil {
		testInstance.Fatalf("flag off but /readyz has a reminders entry: %+v", readyz.Reminders)
	}
}
