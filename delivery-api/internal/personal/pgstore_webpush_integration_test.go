//go:build integration

package personal

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"reflect"
	"testing"
)

const (
	webpushRowEndpoint = "https://web.push.apple.com/3/device/fixture-token"
	webpushRowP256DH   = "BFFcPW6545a5BNP-yn9U_c0MwemXvzddylFa0KbDtANfRTa-OlDzGPv5pUdZAqIhUCvvDVfgjFOyzApW8X2fk1Q"
	webpushRowAuth     = "AAECAwQFBgcICQoLDA0ODw"
	webpushRowApp      = "dates"
)

// integrationTypeSupport is a TypeSupport with webpush on or off.
type integrationTypeSupport struct{ webpush bool }

func (support integrationTypeSupport) Supports(destinationType string) bool {
	return destinationType != TypeWebpush || support.webpush
}

// TestWebpushRowRoundTripsSealedAndReportsEnabledByWiring stores one webpush row and reads it back
// through the real store and the real service, wired and unwired.
func TestWebpushRowRoundTripsSealedAndReportsEnabledByWiring(testInstance *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), storeTestBudget)
	defer cancel()
	store, _, sealer := newTestStore(ctx, testInstance)
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	stored := mustInsert(ctx, testInstance, store, NewDestination{
		PersonHash: personOne, RegisteredByAppID: webpushRowApp, Label: "iPhone", Type: TypeWebpush,
		Config:  map[string]string{"device": "iPhone"},
		Secrets: map[string]string{"endpoint": webpushRowEndpoint, "p256dh": webpushRowP256DH, "auth": webpushRowAuth},
		OptIn:   true,
	})

	opened, openErr := OpenSecrets(sealer, stored.ID, stored.SealedSecrets)
	if openErr != nil {
		testInstance.Fatalf("OpenSecrets: %v", openErr)
	}
	wantSecrets := map[string]string{"endpoint": webpushRowEndpoint, "p256dh": webpushRowP256DH, "auth": webpushRowAuth}
	if !reflect.DeepEqual(opened, wantSecrets) {
		testInstance.Fatalf("opened secrets = %v, want the three registered values", opened)
	}

	unwired := NewService(store, sealer, logger, WithTypeSupport(integrationTypeSupport{webpush: false}))
	wired := NewService(store, sealer, logger, WithTypeSupport(integrationTypeSupport{webpush: true}))
	person := PersonRef{PersonHash: personOne}

	for _, testCase := range []struct {
		name    string
		service *Service
		enabled bool
	}{{"unwired", unwired, false}, {"wired", wired, true}} {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			_, views, lookupErr := testCase.service.Lookup(ctx, webpushRowApp, person)
			if lookupErr != nil {
				subTest.Fatalf("Lookup: %v", lookupErr)
			}
			if len(views) != 1 {
				subTest.Fatalf("Lookup returned %d rows, want the webpush row (never omitted)", len(views))
			}
			if views[0].Enabled != testCase.enabled {
				subTest.Fatalf("lookup enabled = %v, want %v", views[0].Enabled, testCase.enabled)
			}
			if views[0].DisabledBy != nil || views[0].DisabledReason != nil {
				subTest.Fatalf("disabled_by/reason = %v/%v, want null (only the app-facing enabled is ANDed)",
					views[0].DisabledBy, views[0].DisabledReason)
			}
			requireLookupRowShape(subTest, views[0])

			admin, total, adminErr := testCase.service.AdminList(ctx, personOne)
			if adminErr != nil || total != 1 || len(admin) != 1 {
				subTest.Fatalf("AdminList = (%d rows, total %d, %v), want one row", len(admin), total, adminErr)
			}
			if !admin[0].Enabled {
				subTest.Fatalf("admin enabled = false, want the stored flag (true) whatever the wiring")
			}
			if want := (map[string]string{"auth": "****", "endpoint": "https://web.push.apple.com/****", "p256dh": "****"}); !reflect.DeepEqual(admin[0].Secrets, want) {
				subTest.Fatalf("admin secrets = %v, want %v", admin[0].Secrets, want)
			}
		})
	}
}

// requireLookupRowShape checks the JSON of one lookup row against the cross-repo contract: the exact
// key set and the masked secrets.
func requireLookupRowShape(testInstance *testing.T, view AppView) {
	testInstance.Helper()
	encoded, marshalErr := json.Marshal(view)
	if marshalErr != nil {
		testInstance.Fatalf("marshal view: %v", marshalErr)
	}
	var row map[string]json.RawMessage
	if unmarshalErr := json.Unmarshal(encoded, &row); unmarshalErr != nil {
		testInstance.Fatalf("unmarshal view: %v", unmarshalErr)
	}
	wantKeys := []string{
		"id", "person_hash", "label", "type", "config", "secrets", "enabled", "disabled_by", "disabled_reason",
		"registered_by_app_id", "managed_by_caller", "opted_in", "created_at", "updated_at",
	}
	if len(row) != len(wantKeys) {
		testInstance.Fatalf("lookup row has %d keys, want %d: %s", len(row), len(wantKeys), encoded)
	}
	for _, key := range wantKeys {
		if _, present := row[key]; !present {
			testInstance.Fatalf("lookup row is missing %q: %s", key, encoded)
		}
	}
	if string(row["type"]) != `"webpush"` || string(row["config"]) != `{"device":"iPhone"}` ||
		string(row["disabled_by"]) != "null" || string(row["disabled_reason"]) != "null" ||
		string(row["secrets"]) != `{"auth":"****","endpoint":"https://web.push.apple.com/****","p256dh":"****"}` {
		testInstance.Fatalf("lookup row values differ from the contract: %s", encoded)
	}
}
