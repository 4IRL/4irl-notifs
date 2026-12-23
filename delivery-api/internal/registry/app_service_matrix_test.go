package registry

import (
	"context"
	"errors"
	"reflect"
	"testing"
)

const otherWebhookURL = "https://hooks.example.com/other"

func strPtr(value string) *string { return &value }

func boolPtr(value bool) *bool { return &value }

// createAppBusinessWebhook creates a business-kind webhook owned by appID.
func (fixture serviceFixture) createAppBusinessWebhook(testInstance *testing.T, appID, name string) {
	testInstance.Helper()
	input := webhookInput(name)
	input.Kind = KindBusiness
	if _, err := fixture.service.CreateAppDestination(context.Background(), appID, input); err != nil {
		testInstance.Fatalf("create business webhook %q: %v", name, err)
	}
}

// matrixRow describes the stored state a matrix case starts from. FilledBy and DisabledBy are the stored
// actors; Pending drops the stored secrets.
type matrixRow struct {
	kind       string
	pending    bool
	filledBy   *string
	enabled    bool
	disabledBy *string
}

// seedMatrixRow stores an app-owned webhook "app_a_hook" in the given state and resets the call logs.
func seedMatrixRow(testInstance *testing.T, fixture serviceFixture, checker *stubURLChecker, state matrixRow) {
	testInstance.Helper()
	input := webhookInput("app_a_hook")
	// A health row with secrets cannot come from the app create path, so it is created as business and the
	// stored kind is set directly below; a pending health row is a valid app create.
	input.Kind = state.kind
	if state.pending {
		input.Secrets = nil
	} else {
		input.Kind = KindBusiness
	}
	if _, err := fixture.service.CreateAppDestination(context.Background(), appA, input); err != nil {
		testInstance.Fatalf("seed: %v", err)
	}
	row := fixture.store.destinations["app_a_hook"]
	row.Kind = state.kind
	row.FilledBy = state.filledBy
	row.Enabled = state.enabled
	row.DisabledBy = state.disabledBy
	if !state.enabled {
		row.DisabledReason = strPtr("seeded")
	}
	fixture.store.destinations["app_a_hook"] = row
	checker.calls = nil
	fixture.store.calls = nil
}

// appFilledHealth models a legacy health row stored with filled_by = app (from
// before master Step 12), which the app key can no longer write.
func appFilledHealth() matrixRow {
	return matrixRow{kind: KindHealth, filledBy: strPtr(ActorApp), enabled: true}
}

func operatorFilledHealth() matrixRow {
	return matrixRow{kind: KindHealth, filledBy: strPtr(ActorOperator), enabled: true}
}

func disabledHealth(disabledBy *string) matrixRow {
	return matrixRow{kind: KindHealth, filledBy: strPtr(ActorOperator), enabled: false, disabledBy: disabledBy}
}

func disabledBusiness(disabledBy *string) matrixRow {
	return matrixRow{kind: KindBusiness, filledBy: strPtr(ActorApp), enabled: false, disabledBy: disabledBy}
}

func TestUpdateAppDestinationRefusalMatrix(testInstance *testing.T) {
	newURL := map[string]string{"url": otherWebhookURL}
	cases := []struct {
		name  string
		state matrixRow
		patch DestinationPatch
		want  error
	}{
		{"kind change", matrixRow{kind: KindBusiness, filledBy: strPtr(ActorApp), enabled: true},
			DestinationPatch{Kind: strPtr(KindHealth)}, ErrKindImmutable},
		{"kind change on a pending row", matrixRow{kind: KindBusiness, pending: true, enabled: true},
			DestinationPatch{Kind: strPtr(KindHealth)}, ErrKindImmutable},
		{"re-enable of an operator-disabled row", disabledBusiness(strPtr(ActorOperator)),
			DestinationPatch{Enabled: boolPtr(true)}, ErrOperatorDisabled},
		{"URL replace on an operator-disabled row", disabledBusiness(strPtr(ActorOperator)),
			DestinationPatch{Secrets: newURL}, ErrOperatorDisabled},
		{"config-only patch on an operator-disabled row", disabledBusiness(strPtr(ActorOperator)),
			DestinationPatch{Config: map[string]string{"k": "v"}}, ErrOperatorDisabled},
		{"disable of an operator-disabled row", disabledBusiness(strPtr(ActorOperator)),
			DestinationPatch{Enabled: boolPtr(false)}, ErrOperatorDisabled},
		{"re-enable of a NULL-disabled_by row", disabledBusiness(nil),
			DestinationPatch{Enabled: boolPtr(true)}, ErrOperatorDisabled},
		{"re-enable of an unknown-disabler row", disabledBusiness(strPtr("mystery")),
			DestinationPatch{Enabled: boolPtr(true)}, ErrOperatorDisabled},
		{"secrets on a pending health row", matrixRow{kind: KindHealth, pending: true, enabled: true},
			DestinationPatch{Secrets: map[string]string{"url": otherWebhookURL, "signing_secret": testSigningSecret}},
			ErrHealthSecretOperatorOnly},
		{"secrets on an operator-filled health row", operatorFilledHealth(),
			DestinationPatch{Secrets: newURL}, ErrHealthSecretOperatorOnly},
		{"kind check precedes the health check", operatorFilledHealth(),
			DestinationPatch{Kind: strPtr(KindBusiness), Secrets: newURL}, ErrKindImmutable},
		{"secrets on an app-filled health row", appFilledHealth(),
			DestinationPatch{Secrets: newURL}, ErrHealthSecretOperatorOnly},
		{"enable plus secrets on an app-disabled health row", disabledHealth(strPtr(ActorApp)),
			DestinationPatch{Enabled: boolPtr(true), Secrets: newURL}, ErrHealthSecretOperatorOnly},
		{"enable plus secrets on a system-disabled health row", disabledHealth(strPtr(ActorSystem)),
			DestinationPatch{Enabled: boolPtr(true), Secrets: newURL}, ErrHealthSecretOperatorOnly},
		{"valid form beside a kind change is still refused", matrixRow{kind: KindBusiness, filledBy: strPtr(ActorApp), enabled: true},
			DestinationPatch{Kind: strPtr(KindHealth), ManifestForm: strPtr(ManifestFormRuntime)}, ErrKindImmutable},
		{"valid form on an operator-disabled row is refused", disabledBusiness(strPtr(ActorOperator)),
			DestinationPatch{ManifestForm: strPtr(ManifestFormEnv)}, ErrOperatorDisabled},
		{"kind check precedes the disabled check", disabledBusiness(strPtr(ActorOperator)),
			DestinationPatch{Kind: strPtr(KindHealth), Enabled: boolPtr(true)}, ErrKindImmutable},
		{"disabled check precedes the health check",
			matrixRow{kind: KindHealth, filledBy: strPtr(ActorOperator), enabled: false, disabledBy: strPtr(ActorOperator)},
			DestinationPatch{Secrets: newURL}, ErrOperatorDisabled},
	}
	for _, testCase := range cases {
		testInstance.Run(testCase.name, func(testInstance *testing.T) {
			fixture, checker := newAppFixture(testInstance)
			seedMatrixRow(testInstance, fixture, checker, testCase.state)
			before := fixture.store.destinations["app_a_hook"]

			_, err := fixture.service.UpdateAppDestination(context.Background(), appA, "app_a_hook", testCase.patch)

			if !errors.Is(err, testCase.want) {
				testInstance.Fatalf("err = %v, want %v", err, testCase.want)
			}
			if after := fixture.store.destinations["app_a_hook"]; !reflect.DeepEqual(before, after) {
				testInstance.Fatalf("the refused patch changed the row:\nbefore %+v\nafter  %+v", before, after)
			}
			if len(checker.calls) != 0 {
				testInstance.Fatalf("a refused patch ran the URL check: %+v", checker.calls)
			}
		})
	}
}

func TestUpdateAppDestinationUnknownKindIsAPlain400WithTheRowUnchanged(testInstance *testing.T) {
	fixture, checker := newAppFixture(testInstance)
	seedMatrixRow(testInstance, fixture, checker, disabledBusiness(strPtr(ActorOperator)))
	before := fixture.store.destinations["app_a_hook"]

	_, err := fixture.service.UpdateAppDestination(context.Background(), appA, "app_a_hook",
		DestinationPatch{Kind: strPtr("bogus")})

	var validationErr *ValidationError
	if !errors.As(err, &validationErr) {
		testInstance.Fatalf("err = %v, want a validation error (never 403)", err)
	}
	if after := fixture.store.destinations["app_a_hook"]; !reflect.DeepEqual(before, after) {
		testInstance.Fatalf("the row changed: %+v -> %+v", before, after)
	}
}

func TestUpdateAppDestinationAllowedCases(testInstance *testing.T) {
	cases := []struct {
		name         string
		state        matrixRow
		patch        DestinationPatch
		wantFilledBy string
		wantEnabled  bool
	}{
		{"re-enable of an app-disabled row", disabledBusiness(strPtr(ActorApp)),
			DestinationPatch{Enabled: boolPtr(true)}, ActorApp, true},
		{"re-enable of a system-disabled row", disabledBusiness(strPtr(ActorSystem)),
			DestinationPatch{Enabled: boolPtr(true)}, ActorApp, true},
		{"enabled-only re-enable of an app-disabled health row", disabledHealth(strPtr(ActorApp)),
			DestinationPatch{Enabled: boolPtr(true)}, ActorOperator, true},
		{"enabled-only re-enable of a system-disabled health row", disabledHealth(strPtr(ActorSystem)),
			DestinationPatch{Enabled: boolPtr(true)}, ActorOperator, true},
		{"business URL replace of an operator-filled row",
			matrixRow{kind: KindBusiness, filledBy: strPtr(ActorOperator), enabled: true},
			DestinationPatch{Secrets: map[string]string{"url": otherWebhookURL}}, ActorApp, true},
		{"config-only patch on an operator-filled health row", operatorFilledHealth(),
			DestinationPatch{Config: map[string]string{}}, ActorOperator, true},
		{"same kind is accepted", appFilledHealth(),
			DestinationPatch{Kind: strPtr(KindHealth)}, ActorApp, true},
	}
	for _, testCase := range cases {
		testInstance.Run(testCase.name, func(testInstance *testing.T) {
			fixture, checker := newAppFixture(testInstance)
			seedMatrixRow(testInstance, fixture, checker, testCase.state)

			view, err := fixture.service.UpdateAppDestination(context.Background(), appA, "app_a_hook", testCase.patch)

			if err != nil {
				testInstance.Fatalf("UpdateAppDestination: %v", err)
			}
			if view.FilledBy == nil || *view.FilledBy != testCase.wantFilledBy || view.Enabled != testCase.wantEnabled {
				testInstance.Fatalf("filled_by = %v enabled = %v, want %s %v",
					view.FilledBy, view.Enabled, testCase.wantFilledBy, testCase.wantEnabled)
			}
		})
	}
}

func TestAppReEnableOfAHealthRowLeavesTheStoredSecretsUntouched(testInstance *testing.T) {
	for _, disabler := range []string{ActorApp, ActorSystem} {
		fixture, checker := newAppFixture(testInstance)
		seedMatrixRow(testInstance, fixture, checker, disabledHealth(strPtr(disabler)))
		before := fixture.store.destinations["app_a_hook"]

		if _, err := fixture.service.UpdateAppDestination(context.Background(), appA, "app_a_hook",
			DestinationPatch{Enabled: boolPtr(true)}); err != nil {
			testInstance.Fatalf("%s-disabled re-enable: %v", disabler, err)
		}
		after := fixture.store.destinations["app_a_hook"]
		if !reflect.DeepEqual(before.SealedSecrets, after.SealedSecrets) || !after.Enabled {
			testInstance.Fatalf("%s-disabled re-enable: sealed secrets changed or row still disabled", disabler)
		}
	}
}

func TestRotateAppWebhookSecretRefusalMatrix(testInstance *testing.T) {
	cases := []struct {
		name  string
		state matrixRow
		want  error
	}{
		{"operator-disabled", disabledBusiness(strPtr(ActorOperator)), ErrOperatorDisabled},
		{"NULL disabled_by", disabledBusiness(nil), ErrOperatorDisabled},
		{"operator-disabled pending row reports operator_disabled first",
			matrixRow{kind: KindBusiness, pending: true, enabled: false, disabledBy: strPtr(ActorOperator)},
			ErrOperatorDisabled},
		{"operator-filled health", operatorFilledHealth(), ErrHealthSecretOperatorOnly},
		{"app-filled health", appFilledHealth(), ErrHealthSecretOperatorOnly},
		{"pending health row is destination_pending",
			matrixRow{kind: KindHealth, pending: true, enabled: true}, ErrDestinationPending},
	}
	for _, testCase := range cases {
		testInstance.Run(testCase.name, func(testInstance *testing.T) {
			fixture, checker := newAppFixture(testInstance)
			seedMatrixRow(testInstance, fixture, checker, testCase.state)
			before := fixture.store.destinations["app_a_hook"]

			_, _, err := fixture.service.RotateAppWebhookSecret(context.Background(), appA, "app_a_hook", 24)

			if !errors.Is(err, testCase.want) {
				testInstance.Fatalf("err = %v, want %v", err, testCase.want)
			}
			if after := fixture.store.destinations["app_a_hook"]; !reflect.DeepEqual(before, after) {
				testInstance.Fatalf("the refused rotate changed the row")
			}
			if len(checker.calls) != 0 {
				testInstance.Fatalf("a refused rotate ran the URL check: %+v", checker.calls)
			}
		})
	}
}

// TestAppSecretWritesOnAnUnknownStoredKindFailClosed seeds a stored kind that is neither business nor health
// (empty and "other"): the app key can write no secret to it, by patch or by rotate, and the row is untouched.
func TestAppSecretWritesOnAnUnknownStoredKindFailClosed(testInstance *testing.T) {
	for _, unknownKind := range []string{"", "other"} {
		state := matrixRow{kind: unknownKind, enabled: true, filledBy: strPtr(ActorApp)}
		testInstance.Run("patch kind "+unknownKind, func(testInstance *testing.T) {
			fixture, checker := newAppFixture(testInstance)
			seedMatrixRow(testInstance, fixture, checker, state)
			before := fixture.store.destinations["app_a_hook"]

			_, err := fixture.service.UpdateAppDestination(context.Background(), appA, "app_a_hook",
				DestinationPatch{Secrets: map[string]string{"url": otherWebhookURL}})

			if !errors.Is(err, ErrHealthSecretOperatorOnly) {
				testInstance.Fatalf("err = %v, want ErrHealthSecretOperatorOnly", err)
			}
			if after := fixture.store.destinations["app_a_hook"]; !reflect.DeepEqual(before, after) {
				testInstance.Fatalf("the refused patch changed the row")
			}
		})
		testInstance.Run("rotate kind "+unknownKind, func(testInstance *testing.T) {
			fixture, checker := newAppFixture(testInstance)
			seedMatrixRow(testInstance, fixture, checker, state)
			before := fixture.store.destinations["app_a_hook"]

			_, _, err := fixture.service.RotateAppWebhookSecret(context.Background(), appA, "app_a_hook", 24)

			if !errors.Is(err, ErrHealthSecretOperatorOnly) {
				testInstance.Fatalf("err = %v, want ErrHealthSecretOperatorOnly", err)
			}
			if after := fixture.store.destinations["app_a_hook"]; !reflect.DeepEqual(before, after) {
				testInstance.Fatalf("the refused rotate changed the row")
			}
		})
	}
}

// TestAppSecretWritesRecheckKindInsideTheLock seeds a business row, then flips it to operator-filled health
// after the pre-lock read and before the row lock (racingStore.beforeUpdate): the in-lock check refuses the
// app-key patch-with-secrets and the rotate with ErrHealthSecretOperatorOnly and writes nothing.
func TestAppSecretWritesRecheckKindInsideTheLock(testInstance *testing.T) {
	writes := map[string]func(service *Service) error{
		"patch with secrets": func(service *Service) error {
			_, err := service.UpdateAppDestination(context.Background(), appA, "app_a_hook",
				DestinationPatch{Secrets: map[string]string{"url": otherWebhookURL}})
			return err
		},
		"rotate": func(service *Service) error {
			_, _, err := service.RotateAppWebhookSecret(context.Background(), appA, "app_a_hook", 24)
			return err
		},
	}
	for name, write := range writes {
		testInstance.Run(name, func(testInstance *testing.T) {
			fixture, checker := newAppFixture(testInstance)
			seedMatrixRow(testInstance, fixture, checker,
				matrixRow{kind: KindBusiness, filledBy: strPtr(ActorApp), enabled: true})
			var afterFlip StoredDestination
			racing := &racingStore{fakeStore: fixture.store, beforeUpdate: func() {
				row := fixture.store.destinations["app_a_hook"]
				row.Kind = KindHealth
				row.FilledBy = strPtr(ActorOperator)
				fixture.store.destinations["app_a_hook"] = row
				afterFlip = row
			}}
			service := NewService(racing, fixture.sealer, nil, WithURLChecker(checker),
				WithURLFingerprintKey(testFingerprintKey(testInstance)))

			err := write(service)

			if !errors.Is(err, ErrHealthSecretOperatorOnly) {
				testInstance.Fatalf("err = %v, want ErrHealthSecretOperatorOnly", err)
			}
			if after := fixture.store.destinations["app_a_hook"]; !reflect.DeepEqual(afterFlip, after) {
				testInstance.Fatalf("the refused write changed the row")
			}
		})
	}
}

func TestRotateAppWebhookSecretAllowedForSystemDisabledBusiness(testInstance *testing.T) {
	fixture, checker := newAppFixture(testInstance)
	state := disabledBusiness(strPtr(ActorSystem))
	seedMatrixRow(testInstance, fixture, checker, state)
	if _, _, err := fixture.service.RotateAppWebhookSecret(context.Background(), appA, "app_a_hook", 24); err != nil {
		testInstance.Fatalf("rotate %+v: %v", state, err)
	}
}

func TestOperatorRotateOfAnOperatorDisabledPendingRowIsPending(testInstance *testing.T) {
	fixture, checker := newAppFixture(testInstance)
	seedMatrixRow(testInstance, fixture, checker,
		matrixRow{kind: KindBusiness, pending: true, enabled: false, disabledBy: strPtr(ActorOperator)})

	_, _, err := fixture.service.RotateWebhookSecret(context.Background(), "app_a_hook", 24)

	if !errors.Is(err, ErrDestinationPending) {
		testInstance.Fatalf("err = %v, want ErrDestinationPending", err)
	}
}

func TestOperatorWritesAreNeverRefusedByTheAppMatrix(testInstance *testing.T) {
	fixture, checker := newAppFixture(testInstance)
	seedMatrixRow(testInstance, fixture, checker, matrixRow{
		kind: KindHealth, filledBy: strPtr(ActorOperator), enabled: false, disabledBy: strPtr(ActorOperator),
	})
	ctx := context.Background()

	view, err := fixture.service.UpdateDestination(ctx, "app_a_hook", DestinationPatch{
		Kind: strPtr(KindBusiness), Enabled: boolPtr(true), Secrets: map[string]string{"url": otherWebhookURL},
	})
	if err != nil || view.Kind != KindBusiness || !view.Enabled {
		testInstance.Fatalf("operator patch: view %+v err %v", view, err)
	}
	if _, _, err := fixture.service.RotateWebhookSecret(ctx, "app_a_hook", 24); err != nil {
		testInstance.Fatalf("operator rotate: %v", err)
	}
	row := fixture.store.destinations["app_a_hook"]
	row.Kind = KindHealth
	fixture.store.destinations["app_a_hook"] = row
	if deleted, err := fixture.service.DeleteDestination(ctx, "app_a_hook"); err != nil || !deleted {
		testInstance.Fatalf("operator delete of a filled health row: %v %v", deleted, err)
	}
}

func TestDeleteAppDestinationHealthMatrix(testInstance *testing.T) {
	cases := []struct {
		name    string
		state   matrixRow
		wantErr error
	}{
		{"filled health row", appFilledHealth(), ErrHealthDeleteOperatorOnly},
		{"operator-filled health row", operatorFilledHealth(), ErrHealthDeleteOperatorOnly},
		{"pending health row", matrixRow{kind: KindHealth, pending: true, enabled: true}, nil},
		{"business row", matrixRow{kind: KindBusiness, filledBy: strPtr(ActorApp), enabled: true}, nil},
		{"filled row with empty kind", matrixRow{kind: "", filledBy: strPtr(ActorApp), enabled: true}, ErrHealthDeleteOperatorOnly},
		{"filled row with unknown kind", matrixRow{kind: "other", filledBy: strPtr(ActorApp), enabled: true}, ErrHealthDeleteOperatorOnly},
	}
	for _, testCase := range cases {
		testInstance.Run(testCase.name, func(testInstance *testing.T) {
			fixture, checker := newAppFixture(testInstance)
			seedMatrixRow(testInstance, fixture, checker, testCase.state)

			err := fixture.service.DeleteAppDestination(context.Background(), appA, "app_a_hook")

			if !errors.Is(err, testCase.wantErr) || (err == nil) != (testCase.wantErr == nil) {
				testInstance.Fatalf("err = %v, want %v", err, testCase.wantErr)
			}
			_, present := fixture.store.destinations["app_a_hook"]
			if present != (testCase.wantErr != nil) {
				testInstance.Fatalf("row present = %v after err %v", present, err)
			}
		})
	}
}

// secretCreateInputs returns one app create input per destination type, each carrying that type's secrets.
func secretCreateInputs() map[string]DestinationInput {
	return map[string]DestinationInput{
		TypeWebhook: webhookInput("app_a_health"),
		TypeDiscord: {
			Name: "app_a_health", Type: TypeDiscord,
			Secrets: map[string]string{"webhook_url": testDiscordURL},
		},
		TypeNtfy: {
			Name: "app_a_health", Type: TypeNtfy, Config: map[string]string{"topic": "app_a-alerts"},
			Secrets: map[string]string{"access_token": testNtfyToken},
		},
	}
}

func TestCreateAppDestinationRefusesHealthWithSecrets(testInstance *testing.T) {
	for destinationType, baseInput := range secretCreateInputs() {
		for _, kind := range []string{KindHealth, ""} {
			fixture, checker := newAppFixture(testInstance)
			input := baseInput
			input.Kind = kind
			_, err := fixture.service.CreateAppDestination(context.Background(), appA, input)
			if !errors.Is(err, ErrHealthSecretOperatorOnly) {
				testInstance.Fatalf("%s kind %q: err = %v, want ErrHealthSecretOperatorOnly", destinationType, kind, err)
			}
			if len(fixture.store.destinations) != 0 {
				testInstance.Fatalf("%s kind %q: a refused create stored a row", destinationType, kind)
			}
			if len(checker.calls) != 0 {
				testInstance.Fatalf("%s kind %q: a refused create ran the URL check: %+v", destinationType, kind, checker.calls)
			}
		}
	}
}

func TestCreateAppDestinationBusinessWithSecretsIsFilledByApp(testInstance *testing.T) {
	for destinationType, baseInput := range secretCreateInputs() {
		fixture, _ := newAppFixture(testInstance)
		input := baseInput
		input.Name = "app_a_biz"
		input.Kind = KindBusiness
		view, err := fixture.service.CreateAppDestination(context.Background(), appA, input)
		if err != nil || view.FilledBy == nil || *view.FilledBy != ActorApp {
			testInstance.Fatalf("%s business create with secrets: %+v %v", destinationType, view, err)
		}
	}
}

func TestCreateAppDestinationAllowsPendingOfEitherKind(testInstance *testing.T) {
	fixture, _ := newAppFixture(testInstance)
	ctx := context.Background()
	for _, kind := range []string{KindHealth, KindBusiness} {
		pending := DestinationInput{Name: "app_a_pending_" + kind, Type: TypeWebhook, Kind: kind}
		if view, err := fixture.service.CreateAppDestination(ctx, appA, pending); err != nil || !view.Pending {
			testInstance.Fatalf("pending %s create: %+v %v", kind, view, err)
		}
	}
}
