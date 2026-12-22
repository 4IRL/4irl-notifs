package registry

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"
)

// goldenDiscordFingerprint is the fingerprint of testDiscordURL under testFingerprintKeyHex.
const goldenDiscordFingerprint = `"052467e1"`

// adminGolden is the operator wire form of an app golden: the same bytes plus the operator-only keys.
// fingerprint is the JSON literal of the fingerprint key; shared_with is always null on a single-row view.
func adminGolden(appGolden string, waitingCount int, oldestWaitingAt, fingerprint string) string {
	suffix := `,"waiting_count":` + string(rune('0'+waitingCount)) + `,"oldest_waiting_at":` + oldestWaitingAt +
		`,"fingerprint":` + fingerprint + `,"shared_with":null,"shared_apps":[]}`
	return strings.TrimSuffix(appGolden, "}") + suffix
}

// The golden strings pin the destination wire contract (master plan "Wire contract fixed once"): the admin UI
// and apps parse these exact keys. Timestamps are fixed so the JSON is stable.
const (
	goldenActiveAppWebhook = `{"id":1,"name":"active_hook","type":"discord","state":"active","pending":false,` +
		`"kind":"business","enabled":true,"disabled_reason":null,"filled_by":"app","disabled_by":null,` +
		`"last_changed_by":"app","last_changed_at":"2026-11-02T08:30:00Z","config":{},` +
		`"secrets":{"webhook_url":"https://discord.com/****"},"owner_kind":"app","owner_app_id":"billing",` +
		`"manifest_declared":true,"manifest_form":"runtime",` +
		`"created_at":"2026-10-16T12:00:00Z","updated_at":"2026-10-16T12:00:00Z"}`
	goldenPendingBusinessWebhook = `{"id":2,"name":"pending_hook","type":"webhook","state":"pending","pending":true,` +
		`"kind":"business","enabled":true,"disabled_reason":null,"filled_by":null,"disabled_by":null,` +
		`"last_changed_by":"operator","last_changed_at":"2026-11-03T09:00:00Z","config":{},"secrets":{},` +
		`"owner_kind":"operator","owner_app_id":null,"manifest_declared":false,"manifest_form":null,` +
		`"created_at":"2026-10-16T12:00:00Z","updated_at":"2026-10-16T12:00:00Z"}`
	goldenDisabledPendingWebhook = `{"id":3,"name":"off_pending_hook","type":"webhook","state":"disabled","pending":true,` +
		`"kind":"health","enabled":false,"disabled_reason":null,"filled_by":null,"disabled_by":"operator",` +
		`"last_changed_by":"operator","last_changed_at":"2026-11-03T09:00:00Z","config":{},"secrets":{},` +
		`"owner_kind":"operator","owner_app_id":null,"manifest_declared":false,"manifest_form":null,` +
		`"created_at":"2026-10-16T12:00:00Z","updated_at":"2026-10-16T12:00:00Z"}`
	goldenSystemDisabledWebhook = `{"id":4,"name":"gone_hook","type":"discord","state":"disabled","pending":false,` +
		`"kind":"health","enabled":false,"disabled_reason":"destination reported gone (410 or equivalent)",` +
		`"filled_by":"operator","disabled_by":"system","last_changed_by":"operator",` +
		`"last_changed_at":"2026-11-03T09:00:00Z","config":{},` +
		`"secrets":{"webhook_url":"https://discord.com/****"},"owner_kind":"operator","owner_app_id":null,` +
		`"manifest_declared":false,"manifest_form":null,"created_at":"2026-10-16T12:00:00Z","updated_at":"2026-10-16T12:00:00Z"}`
)

func TestDestinationViewGoldenJSON(testInstance *testing.T) {
	fixture := newServiceFixture(testInstance)
	ctx := context.Background()
	appChange := time.Date(2026, 11, 2, 8, 30, 0, 0, time.UTC)
	operatorChange := time.Date(2026, 11, 3, 9, 0, 0, 0, time.UTC)

	// Rows whose secrets are real go through the service so the AAD-bound blob opens; the fake store row is
	// then rewritten to carry the state under test.
	fixture.createDiscord(testInstance, "active_hook")
	activeRow := fixture.store.destinations["active_hook"]
	activeRow.Kind, activeRow.FilledBy = KindBusiness, strPtr(ActorApp)
	activeRow.OwnerKind, activeRow.OwnerAppID = OwnerApp, strPtr("billing")
	activeRow.ManifestDeclared, activeRow.ManifestForm = true, strPtr(ManifestFormRuntime)
	activeRow.LastChangedBy, activeRow.LastChangedAt = ActorApp, appChange
	fixture.store.destinations["active_hook"] = activeRow

	pendingRow := StoredDestination{
		Name: "pending_hook", Type: TypeWebhook, Config: map[string]string{}, Enabled: true,
		OwnerKind: OwnerOperator, Kind: KindBusiness, LastChangedBy: ActorOperator, LastChangedAt: operatorChange,
	}
	disabledPendingRow := StoredDestination{
		Name: "off_pending_hook", Type: TypeWebhook, Config: map[string]string{}, Enabled: false,
		DisabledBy: strPtr(ActorOperator), OwnerKind: OwnerOperator, Kind: KindHealth,
		LastChangedBy: ActorOperator, LastChangedAt: operatorChange,
	}
	for _, row := range []StoredDestination{pendingRow, disabledPendingRow} {
		if _, err := fixture.store.InsertDestination(ctx, row); err != nil {
			testInstance.Fatalf("insert %s: %v", row.Name, err)
		}
	}

	fixture.createDiscord(testInstance, "gone_hook")
	goneRow := fixture.store.destinations["gone_hook"]
	reason := "destination reported gone (410 or equivalent)"
	goneRow.Enabled, goneRow.DisabledReason, goneRow.DisabledBy = false, &reason, strPtr(ActorSystem)
	goneRow.Kind, goneRow.FilledBy = KindHealth, strPtr(ActorOperator)
	goneRow.LastChangedBy, goneRow.LastChangedAt = ActorOperator, operatorChange
	fixture.store.destinations["gone_hook"] = goneRow

	cases := []struct {
		name        string
		want        string
		state       string
		fingerprint string
	}{
		{"active_hook", goldenActiveAppWebhook, StateActive, goldenDiscordFingerprint},
		{"pending_hook", goldenPendingBusinessWebhook, StatePending, "null"},
		{"off_pending_hook", goldenDisabledPendingWebhook, StateDisabled, "null"},
		{"gone_hook", goldenSystemDisabledWebhook, StateDisabled, goldenDiscordFingerprint},
	}
	for _, testCase := range cases {
		view, err := fixture.service.GetDestination(ctx, testCase.name)
		if err != nil {
			testInstance.Fatalf("get %s: %v", testCase.name, err)
		}
		// The app wire form (the embedded public view) stays byte-identical to the app golden.
		encoded, marshalErr := json.Marshal(view.DestinationView)
		if marshalErr != nil {
			testInstance.Fatalf("marshal %s: %v", testCase.name, marshalErr)
		}
		if string(encoded) != testCase.want {
			testInstance.Errorf("%s view JSON =\n%s\nwant\n%s", testCase.name, encoded, testCase.want)
		}
		adminEncoded, adminMarshalErr := json.Marshal(view)
		if adminMarshalErr != nil {
			testInstance.Fatalf("marshal admin %s: %v", testCase.name, adminMarshalErr)
		}
		if wantAdmin := adminGolden(testCase.want, 0, "null", testCase.fingerprint); string(adminEncoded) != wantAdmin {
			testInstance.Errorf("%s admin JSON =\n%s\nwant\n%s", testCase.name, adminEncoded, wantAdmin)
		}
		if view.State != testCase.state || view.Enabled != (view.State != StateDisabled) {
			testInstance.Errorf("%s state = %q enabled = %v, want state %q with enabled == (state != disabled)",
				testCase.name, view.State, view.Enabled, testCase.state)
		}
	}
	if fixture.logs.Len() != 0 {
		testInstance.Errorf("viewing destinations logged %q, want nothing (no secrets-open failure for a pending row)",
			fixture.logs.String())
	}
}

// TestAppDestinationViewCarriesNoWaitingKeys asserts on the encoded JSON that the app methods never expose the
// operator-only parked summary, even when the destination has parked deliveries.
func TestAppDestinationViewCarriesNoWaitingKeys(testInstance *testing.T) {
	fixture := newServiceFixture(testInstance)
	ctx := context.Background()
	fixture.createDiscord(testInstance, "owned_hook")
	row := fixture.store.destinations["owned_hook"]
	row.OwnerKind, row.OwnerAppID = OwnerApp, strPtr("billing")
	row.SharedApps = []string{"grantee_app"}
	fixture.store.destinations["owned_hook"] = row
	oldest := time.Date(2026, 11, 20, 1, 2, 3, 0, time.UTC)
	fixture.store.parked = map[int64]ParkedSummary{row.ID: {WaitingCount: 2, OldestWaitingAt: &oldest}}

	view, getErr := fixture.service.GetAppDestination(ctx, "billing", "owned_hook")
	if getErr != nil {
		testInstance.Fatalf("get app destination: %v", getErr)
	}
	views, listErr := fixture.service.ListAppDestinations(ctx, "billing")
	if listErr != nil {
		testInstance.Fatalf("list app destinations: %v", listErr)
	}
	for label, value := range map[string]any{"get": view, "list": views} {
		encoded, marshalErr := json.Marshal(value)
		if marshalErr != nil {
			testInstance.Fatalf("marshal %s: %v", label, marshalErr)
		}
		if strings.Contains(string(encoded), "waiting_count") || strings.Contains(string(encoded), "oldest_waiting_at") ||
			strings.Contains(string(encoded), "fingerprint") || strings.Contains(string(encoded), "shared_with") ||
			strings.Contains(string(encoded), "shared_apps") || strings.Contains(string(encoded), "grantee_app") {
			testInstance.Errorf("app %s JSON carries an operator-only key: %s", label, encoded)
		}
	}
}

func TestAdminDestinationViewShowsParkedSummary(testInstance *testing.T) {
	fixture := newServiceFixture(testInstance)
	ctx := context.Background()
	fixture.createDiscord(testInstance, "waiting_hook")
	fixture.createDiscord(testInstance, "idle_hook")
	waitingID := fixture.store.destinations["waiting_hook"].ID
	oldest := time.Date(2026, 11, 20, 1, 2, 3, 0, time.UTC)
	fixture.store.parked = map[int64]ParkedSummary{waitingID: {WaitingCount: 2, OldestWaitingAt: &oldest}}

	view, err := fixture.service.GetDestination(ctx, "waiting_hook")
	if err != nil {
		testInstance.Fatalf("get: %v", err)
	}
	encoded, marshalErr := json.Marshal(view)
	if marshalErr != nil {
		testInstance.Fatalf("marshal: %v", marshalErr)
	}
	if !strings.HasSuffix(string(encoded), `,"waiting_count":2,"oldest_waiting_at":"2026-11-20T01:02:03Z","fingerprint":`+goldenDiscordFingerprint+`,"shared_with":null,"shared_apps":[]}`) {
		testInstance.Errorf("waiting view JSON = %s", encoded)
	}
	idle, idleErr := fixture.service.GetDestination(ctx, "idle_hook")
	if idleErr != nil {
		testInstance.Fatalf("get idle: %v", idleErr)
	}
	idleEncoded, idleMarshalErr := json.Marshal(idle)
	if idleMarshalErr != nil {
		testInstance.Fatalf("marshal idle: %v", idleMarshalErr)
	}
	if !strings.HasSuffix(string(idleEncoded), `,"waiting_count":0,"oldest_waiting_at":null,"fingerprint":`+goldenDiscordFingerprint+`,"shared_with":null,"shared_apps":[]}`) {
		testInstance.Errorf("idle view JSON = %s", idleEncoded)
	}
}

func TestListDestinationsQueriesParkedSummariesOnce(testInstance *testing.T) {
	fixture := newServiceFixture(testInstance)
	for _, name := range []string{"hook_a", "hook_b", "hook_c"} {
		fixture.createDiscord(testInstance, name)
	}
	fixture.store.summaryIDs = nil
	oldest := time.Date(2026, 11, 20, 1, 2, 3, 0, time.UTC)
	fixture.store.parked = map[int64]ParkedSummary{fixture.store.destinations["hook_b"].ID: {WaitingCount: 1, OldestWaitingAt: &oldest}}

	views, err := fixture.service.ListDestinations(context.Background())
	if err != nil {
		testInstance.Fatalf("list: %v", err)
	}
	if len(fixture.store.summaryIDs) != 1 || len(fixture.store.summaryIDs[0]) != 3 {
		testInstance.Fatalf("ParkedSummaries calls = %v, want exactly one call with three ids", fixture.store.summaryIDs)
	}
	waiting := map[string]int{}
	for _, view := range views {
		waiting[view.Name] = view.WaitingCount
	}
	if waiting["hook_a"] != 0 || waiting["hook_b"] != 1 || waiting["hook_c"] != 0 {
		testInstance.Errorf("waiting counts = %v", waiting)
	}
}
