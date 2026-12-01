package registry

import (
	"context"
	"encoding/json"
	"testing"
	"time"
)

// The golden strings pin the destination wire contract (master plan "Wire contract fixed once"): the admin UI
// and apps parse these exact keys. Timestamps are fixed so the JSON is stable.
const (
	goldenActiveAppWebhook = `{"id":1,"name":"active_hook","type":"discord","state":"active","pending":false,` +
		`"kind":"business","enabled":true,"disabled_reason":null,"filled_by":"app","disabled_by":null,` +
		`"last_changed_by":"app","last_changed_at":"2026-11-02T08:30:00Z","config":{},` +
		`"secrets":{"webhook_url":"https://discord.com/****"},"owner_kind":"app","owner_app_id":"billing",` +
		`"manifest_declared":true,` +
		`"created_at":"2026-10-16T12:00:00Z","updated_at":"2026-10-16T12:00:00Z"}`
	goldenPendingBusinessWebhook = `{"id":2,"name":"pending_hook","type":"webhook","state":"pending","pending":true,` +
		`"kind":"business","enabled":true,"disabled_reason":null,"filled_by":null,"disabled_by":null,` +
		`"last_changed_by":"operator","last_changed_at":"2026-11-03T09:00:00Z","config":{},"secrets":{},` +
		`"owner_kind":"operator","owner_app_id":null,"manifest_declared":false,` +
		`"created_at":"2026-10-16T12:00:00Z","updated_at":"2026-10-16T12:00:00Z"}`
	goldenDisabledPendingWebhook = `{"id":3,"name":"off_pending_hook","type":"webhook","state":"disabled","pending":true,` +
		`"kind":"health","enabled":false,"disabled_reason":null,"filled_by":null,"disabled_by":"operator",` +
		`"last_changed_by":"operator","last_changed_at":"2026-11-03T09:00:00Z","config":{},"secrets":{},` +
		`"owner_kind":"operator","owner_app_id":null,"manifest_declared":false,` +
		`"created_at":"2026-10-16T12:00:00Z","updated_at":"2026-10-16T12:00:00Z"}`
	goldenSystemDisabledWebhook = `{"id":4,"name":"gone_hook","type":"discord","state":"disabled","pending":false,` +
		`"kind":"health","enabled":false,"disabled_reason":"destination reported gone (410 or equivalent)",` +
		`"filled_by":"operator","disabled_by":"system","last_changed_by":"operator",` +
		`"last_changed_at":"2026-11-03T09:00:00Z","config":{},` +
		`"secrets":{"webhook_url":"https://discord.com/****"},"owner_kind":"operator","owner_app_id":null,` +
		`"manifest_declared":false,"created_at":"2026-10-16T12:00:00Z","updated_at":"2026-10-16T12:00:00Z"}`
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
	activeRow.ManifestDeclared = true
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
		name  string
		want  string
		state string
	}{
		{"active_hook", goldenActiveAppWebhook, StateActive},
		{"pending_hook", goldenPendingBusinessWebhook, StatePending},
		{"off_pending_hook", goldenDisabledPendingWebhook, StateDisabled},
		{"gone_hook", goldenSystemDisabledWebhook, StateDisabled},
	}
	for _, testCase := range cases {
		view, err := fixture.service.GetDestination(ctx, testCase.name)
		if err != nil {
			testInstance.Fatalf("get %s: %v", testCase.name, err)
		}
		encoded, marshalErr := json.Marshal(view)
		if marshalErr != nil {
			testInstance.Fatalf("marshal %s: %v", testCase.name, marshalErr)
		}
		if string(encoded) != testCase.want {
			testInstance.Errorf("%s view JSON =\n%s\nwant\n%s", testCase.name, encoded, testCase.want)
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
