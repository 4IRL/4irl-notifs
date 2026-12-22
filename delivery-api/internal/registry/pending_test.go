package registry

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"testing"
	"time"
)

// pendingFixtureClock is the service clock the pending tests pin, so last_changed_at is assertable.
var pendingFixtureClock = time.Date(2026, 11, 30, 9, 0, 0, 0, time.UTC)

func newPendingFixture(testInstance *testing.T) (serviceFixture, *stubURLChecker) {
	testInstance.Helper()
	fixture, checker := newAppFixture(testInstance)
	fixture.service.now = func() time.Time { return pendingFixtureClock }
	return fixture, checker
}

func pendingOperatorInput(name, destinationType string) DestinationInput {
	return DestinationInput{Name: name, Type: destinationType}
}

func (fixture serviceFixture) createPendingApp(testInstance *testing.T, name, kind string) DestinationView {
	testInstance.Helper()
	view, err := fixture.service.CreateAppDestination(context.Background(), appA, DestinationInput{
		Name: name, Type: TypeWebhook, Kind: kind,
	})
	if err != nil {
		testInstance.Fatalf("create pending app webhook: %v", err)
	}
	return view
}

func requireActor(testInstance *testing.T, label string, got *string, want string) {
	testInstance.Helper()
	if got == nil || *got != want {
		testInstance.Fatalf("%s = %v, want %q", label, got, want)
	}
}

func requireNilActor(testInstance *testing.T, label string, got *string) {
	testInstance.Helper()
	if got != nil {
		testInstance.Fatalf("%s = %q, want nil", label, *got)
	}
}

func TestPendingCreateForWebhookAndDiscordHasNoSecretsAndNoURLCheck(testInstance *testing.T) {
	for _, destinationType := range []string{TypeWebhook, TypeDiscord} {
		fixture, checker := newPendingFixture(testInstance)

		operatorView, operatorErr := fixture.service.CreateDestination(context.Background(),
			pendingOperatorInput("op_pending", destinationType))
		appView, appErr := fixture.service.CreateAppDestination(context.Background(), appA,
			DestinationInput{Name: "app_a_pending", Type: destinationType})

		if operatorErr != nil || appErr != nil {
			testInstance.Fatalf("%s: operator err %v, app err %v", destinationType, operatorErr, appErr)
		}
		for _, view := range []DestinationView{operatorView.DestinationView, appView} {
			if !view.Pending || view.State != StatePending || len(view.Secrets) != 0 || view.FilledBy != nil {
				testInstance.Fatalf("%s: view = %+v, want a pending row with no secrets and no filler", destinationType, view)
			}
			if view.Kind != KindHealth {
				testInstance.Fatalf("%s: kind = %q, want the health default", destinationType, view.Kind)
			}
		}
		if fixture.store.destinations["app_a_pending"].SealedSecrets != nil {
			testInstance.Fatalf("%s: a pending row stored sealed secrets", destinationType)
		}
		if len(checker.calls) != 0 {
			testInstance.Fatalf("%s: URL check ran %d times for a pending create", destinationType, len(checker.calls))
		}
	}
}

func TestPendingCreateRecordsKindAndLastChange(testInstance *testing.T) {
	fixture, _ := newPendingFixture(testInstance)

	appView := fixture.createPendingApp(testInstance, "app_a_hook", KindBusiness)

	if appView.Kind != KindBusiness || appView.LastChangedBy != ActorApp || !appView.LastChangedAt.Equal(pendingFixtureClock) {
		testInstance.Fatalf("view = %+v, want business, last changed by app at the clock", appView)
	}
	operatorView, err := fixture.service.CreateDestination(context.Background(), DestinationInput{
		Name: "op_ok", Type: TypeDiscord, Kind: KindBusiness, Secrets: map[string]string{"webhook_url": testDiscordURL},
	})
	if err != nil {
		testInstance.Fatalf("operator create: %v", err)
	}
	requireActor(testInstance, "filled_by", operatorView.FilledBy, ActorOperator)
	if operatorView.LastChangedBy != ActorOperator || !operatorView.LastChangedAt.Equal(pendingFixtureClock) {
		testInstance.Fatalf("operator last change = %q at %v", operatorView.LastChangedBy, operatorView.LastChangedAt)
	}
}

func TestPendingCreateValidationStillApplies(testInstance *testing.T) {
	fixture, _ := newPendingFixture(testInstance)
	ctx := context.Background()

	_, ntfyErr := fixture.service.CreateDestination(ctx, DestinationInput{Name: "ntfy_no_topic", Type: TypeNtfy})
	requireValidationError(testInstance, "ntfy without topic", ntfyErr, "invalid config.topic")

	_, partialErr := fixture.service.CreateDestination(ctx, DestinationInput{
		Name: "hook_partial", Type: TypeWebhook, Secrets: map[string]string{"signing_secret": testSigningSecret},
	})
	requireValidationError(testInstance, "webhook with only a signing secret", partialErr, "invalid secrets.url")

	_, configErr := fixture.service.CreateDestination(ctx, DestinationInput{
		Name: "hook_cfg", Type: TypeWebhook, Config: map[string]string{"bogus": "x"},
	})
	requireValidationError(testInstance, "pending create with unknown config", configErr, "unknown field config.bogus")

	_, kindErr := fixture.service.CreateDestination(ctx, DestinationInput{
		Name: "hook_kind", Type: TypeWebhook, Kind: "weird",
	})
	requireValidationError(testInstance, "unknown kind on create", kindErr, "invalid kind")
	_, appKindErr := fixture.service.CreateAppDestination(ctx, appA, DestinationInput{
		Name: "app_a_kind", Type: TypeWebhook, Kind: "weird",
	})
	requireValidationError(testInstance, "unknown kind on app create", appKindErr, "invalid kind")
	if len(fixture.store.destinations) != 0 {
		testInstance.Fatalf("a refused create wrote %d rows", len(fixture.store.destinations))
	}
}

func TestCreateWithEnabledFalseRecordsTheCreatingActorAsDisabler(testInstance *testing.T) {
	fixture, _ := newPendingFixture(testInstance)
	disabled := false

	operatorView, operatorErr := fixture.service.CreateDestination(context.Background(), DestinationInput{
		Name: "op_off", Type: TypeWebhook, Enabled: &disabled,
	})
	appView, appErr := fixture.service.CreateAppDestination(context.Background(), appA, DestinationInput{
		Name: "app_a_off", Type: TypeWebhook, Kind: KindBusiness, Enabled: &disabled, Secrets: map[string]string{
			"url": testWebhookURL, "signing_secret": testSigningSecret,
		},
	})

	if operatorErr != nil || appErr != nil {
		testInstance.Fatalf("operator err %v, app err %v", operatorErr, appErr)
	}
	requireActor(testInstance, "operator disabled_by", operatorView.DisabledBy, ActorOperator)
	requireActor(testInstance, "app disabled_by", appView.DisabledBy, ActorApp)
	for _, view := range []DestinationView{operatorView.DestinationView, appView} {
		if view.State != StateDisabled || view.DisabledReason != nil {
			testInstance.Fatalf("view state %q reason %v, want disabled with no reason", view.State, view.DisabledReason)
		}
	}
}

func TestAppFirstURLPatchFillsAPendingRowWithOneURLCheck(testInstance *testing.T) {
	fixture, checker := newPendingFixture(testInstance)
	fixture.createPendingApp(testInstance, "app_a_hook", KindBusiness)

	view, err := fixture.service.UpdateAppDestination(context.Background(), appA, "app_a_hook", DestinationPatch{
		Secrets: map[string]string{"url": testWebhookURL, "signing_secret": testSigningSecret},
	})

	if err != nil {
		testInstance.Fatalf("first-URL patch: %v", err)
	}
	if view.State != StateActive || view.Pending {
		testInstance.Fatalf("state = %q pending = %v, want active", view.State, view.Pending)
	}
	requireActor(testInstance, "filled_by", view.FilledBy, ActorApp)
	if len(checker.calls) != 1 || checker.calls[0].secrets["url"] != testWebhookURL {
		testInstance.Fatalf("URL checks = %v, want exactly one for the new URL", checker.calls)
	}
}

func TestAppFirstURLPatchWithPartialSecretsIsRefused(testInstance *testing.T) {
	fixture, _ := newPendingFixture(testInstance)
	fixture.createPendingApp(testInstance, "app_a_hook", KindBusiness)

	_, err := fixture.service.UpdateAppDestination(context.Background(), appA, "app_a_hook", DestinationPatch{
		Secrets: map[string]string{"url": testWebhookURL},
	})

	requireValidationError(testInstance, "first fill without a signing secret", err, "invalid secrets.signing_secret")
	if !fixture.store.destinations["app_a_hook"].Pending() {
		testInstance.Fatal("a refused fill made the row non-pending")
	}
}

func TestOperatorFirstURLPatchFillsAHealthRowWithoutAnAppURLCheck(testInstance *testing.T) {
	fixture, checker := newPendingFixture(testInstance)
	if _, err := fixture.service.CreateDestination(context.Background(),
		pendingOperatorInput("op_health", TypeWebhook)); err != nil {
		testInstance.Fatalf("create: %v", err)
	}

	view, err := fixture.service.UpdateDestination(context.Background(), "op_health", DestinationPatch{
		Secrets: map[string]string{"url": testWebhookURL, "signing_secret": testSigningSecret},
	})

	if err != nil || view.State != StateActive {
		testInstance.Fatalf("view state %q, err %v, want active", view.State, err)
	}
	requireActor(testInstance, "filled_by", view.FilledBy, ActorOperator)
	if len(checker.calls) != 0 {
		testInstance.Fatalf("operator fill ran %d URL checks, want none", len(checker.calls))
	}
}

func TestConfigOnlyPatchOfAPendingRowKeepsItPending(testInstance *testing.T) {
	fixture, _ := newPendingFixture(testInstance)
	fixture.createPendingApp(testInstance, "app_a_hook", KindBusiness)

	view, err := fixture.service.UpdateAppDestination(context.Background(), appA, "app_a_hook", DestinationPatch{
		Config: map[string]string{},
	})

	if err != nil || !view.Pending || view.FilledBy != nil {
		testInstance.Fatalf("view = %+v, err %v, want still pending with no filler", view, err)
	}
	if fixture.store.destinations["app_a_hook"].SealedSecrets != nil {
		testInstance.Fatal("a config-only patch sealed secrets onto a pending row")
	}
	_, badErr := fixture.service.UpdateAppDestination(context.Background(), appA, "app_a_hook", DestinationPatch{
		Config: map[string]string{"bogus": "x"},
	})
	requireValidationError(testInstance, "unknown config on a pending row", badErr, "unknown field config.bogus")
}

func TestFirstURLPatchOfADisabledPendingRowFillsItAndKeepsItDisabled(testInstance *testing.T) {
	fixture, _ := newPendingFixture(testInstance)
	disabled := false
	if _, err := fixture.service.CreateDestination(context.Background(), DestinationInput{
		Name: "op_off", Type: TypeWebhook, Enabled: &disabled,
	}); err != nil {
		testInstance.Fatalf("create: %v", err)
	}
	fixture.createPendingApp(testInstance, "app_a_hook", KindBusiness)
	if _, err := fixture.service.UpdateAppDestination(context.Background(), appA, "app_a_hook",
		DestinationPatch{Enabled: &disabled}); err != nil {
		testInstance.Fatalf("app disable: %v", err)
	}
	secrets := map[string]string{"url": testWebhookURL, "signing_secret": testSigningSecret}

	operatorView, operatorErr := fixture.service.UpdateDestination(context.Background(), "op_off",
		DestinationPatch{Secrets: secrets})
	appView, appErr := fixture.service.UpdateAppDestination(context.Background(), appA, "app_a_hook",
		DestinationPatch{Secrets: secrets})

	if operatorErr != nil || appErr != nil {
		testInstance.Fatalf("operator err %v, app err %v", operatorErr, appErr)
	}
	for _, view := range []DestinationView{operatorView.DestinationView, appView} {
		if view.State != StateDisabled || view.Pending || view.FilledBy == nil {
			testInstance.Fatalf("view = %+v, want filled and still disabled", view)
		}
	}
}

func TestOperatorResaveOfAnAppFilledRowFlipsFilledByToOperator(testInstance *testing.T) {
	fixture, _ := newPendingFixture(testInstance)
	fixture.createAppWebhook(testInstance, appA, "app_a_hook")
	requireActor(testInstance, "initial filled_by", fixture.store.destinations["app_a_hook"].FilledBy, ActorApp)

	_, err := fixture.service.UpdateDestination(context.Background(), "app_a_hook", DestinationPatch{
		Secrets: map[string]string{"url": testWebhookURL},
	})

	if err != nil {
		testInstance.Fatalf("operator re-save: %v", err)
	}
	stored := fixture.store.destinations["app_a_hook"]
	requireActor(testInstance, "filled_by after the operator re-save", stored.FilledBy, ActorOperator)
	if stored.LastChangedBy != ActorOperator {
		testInstance.Fatalf("last_changed_by = %q, want operator", stored.LastChangedBy)
	}
}

func TestConfigOrEnabledOnlyPatchLeavesFilledByAlone(testInstance *testing.T) {
	fixture, _ := newPendingFixture(testInstance)
	fixture.createAppWebhook(testInstance, appA, "app_a_hook")
	disabled := false

	if _, err := fixture.service.UpdateDestination(context.Background(), "app_a_hook",
		DestinationPatch{Enabled: &disabled}); err != nil {
		testInstance.Fatalf("operator disable: %v", err)
	}

	requireActor(testInstance, "filled_by", fixture.store.destinations["app_a_hook"].FilledBy, ActorApp)
}

func TestUpdateRecordsLastChangeAndKind(testInstance *testing.T) {
	fixture, _ := newPendingFixture(testInstance)
	fixture.createAppWebhook(testInstance, appA, "app_a_hook")
	fixture.service.now = func() time.Time { return pendingFixtureClock.Add(time.Hour) }
	business := KindBusiness

	view, err := fixture.service.UpdateDestination(context.Background(), "app_a_hook", DestinationPatch{Kind: &business})

	if err != nil || view.Kind != KindBusiness {
		testInstance.Fatalf("kind = %q err %v, want business", view.Kind, err)
	}
	if view.LastChangedBy != ActorOperator || !view.LastChangedAt.Equal(pendingFixtureClock.Add(time.Hour)) {
		testInstance.Fatalf("last change = %q at %v", view.LastChangedBy, view.LastChangedAt)
	}
	unknown := "weird"
	_, kindErr := fixture.service.UpdateDestination(context.Background(), "app_a_hook", DestinationPatch{Kind: &unknown})
	requireValidationError(testInstance, "unknown kind on patch", kindErr, "invalid kind")
	_, appKindErr := fixture.service.UpdateAppDestination(context.Background(), appA, "app_a_hook",
		DestinationPatch{Kind: &unknown})
	requireValidationError(testInstance, "unknown kind on app patch", appKindErr, "invalid kind")
}

func TestMarkerOnlyAppPatchTurnsManifestDeclaredOnAndKeepsLastChange(testInstance *testing.T) {
	fixture, _ := newPendingFixture(testInstance)
	fixture.createAppWebhook(testInstance, appA, "app_a_hook")
	before := fixture.store.destinations["app_a_hook"]
	fixture.service.now = func() time.Time { return pendingFixtureClock.Add(time.Hour) }
	declared := true

	view, err := fixture.service.UpdateAppDestination(context.Background(), appA, "app_a_hook",
		DestinationPatch{ManifestDeclared: &declared})

	if err != nil || !view.ManifestDeclared {
		testInstance.Fatalf("view manifest_declared = %v err %v, want true", view.ManifestDeclared, err)
	}
	stored := fixture.store.destinations["app_a_hook"]
	if !stored.ManifestDeclared {
		testInstance.Fatal("manifest_declared was not turned on")
	}
	if stored.LastChangedBy != before.LastChangedBy || !stored.LastChangedAt.Equal(before.LastChangedAt) {
		testInstance.Fatalf("last change = %q at %v, want unchanged %q at %v",
			stored.LastChangedBy, stored.LastChangedAt, before.LastChangedBy, before.LastChangedAt)
	}
}

func TestAppCreateStoresManifestFormAndDeclaresTheRow(testInstance *testing.T) {
	envForm, runtimeForm := ManifestFormEnv, ManifestFormRuntime
	cases := []struct {
		name         string
		form         *string
		declared     bool
		wantForm     *string
		wantDeclared bool
	}{
		{"env", &envForm, true, &envForm, true},
		{"runtime", &runtimeForm, true, &runtimeForm, true},
		{"nil stays nil", nil, false, nil, false},
		{"form wins over declared false", &runtimeForm, false, &runtimeForm, true},
	}
	for _, testCase := range cases {
		testInstance.Run(testCase.name, func(testInstance *testing.T) {
			fixture, _ := newAppFixture(testInstance)
			input := webhookInput("app_a_hook")
			input.ManifestForm = testCase.form
			input.ManifestDeclared = testCase.declared

			view, err := fixture.service.CreateAppDestination(context.Background(), appA, input)

			if err != nil {
				testInstance.Fatalf("create: %v", err)
			}
			stored := fixture.store.destinations["app_a_hook"]
			if !reflect.DeepEqual(stored.ManifestForm, testCase.wantForm) || !reflect.DeepEqual(view.ManifestForm, testCase.wantForm) {
				testInstance.Fatalf("stored form = %v view form = %v, want %v", stored.ManifestForm, view.ManifestForm, testCase.wantForm)
			}
			if stored.ManifestDeclared != testCase.wantDeclared {
				testInstance.Fatalf("manifest_declared = %v, want %v", stored.ManifestDeclared, testCase.wantDeclared)
			}
		})
	}
}

func TestAppCreateWithInvalidManifestFormInsertsNothing(testInstance *testing.T) {
	fixture, _ := newAppFixture(testInstance)
	input := webhookInput("app_a_hook")
	input.ManifestForm = strPtr("sneaky")

	_, err := fixture.service.CreateAppDestination(context.Background(), appA, input)

	requireValidationError(testInstance, "invalid form on create", err, "invalid manifest_form")
	if strings.Contains(err.Error(), "sneaky") {
		testInstance.Fatalf("error echoes the value: %v", err)
	}
	if len(fixture.store.destinations) != 0 {
		testInstance.Fatalf("a destination was inserted: %v", fixture.store.destinations)
	}
}

func TestValidateManifestForm(testInstance *testing.T) {
	for _, valid := range []string{"env", "runtime"} {
		if err := ValidateManifestForm(valid); err != nil {
			testInstance.Fatalf("%q: %v", valid, err)
		}
	}
	for _, invalid := range []string{"", "Env", "other"} {
		requireValidationError(testInstance, "form "+invalid, ValidateManifestForm(invalid), "invalid manifest_form")
	}
}

func TestOperatorCreateNeverStoresManifestForm(testInstance *testing.T) {
	fixture, _ := newPendingFixture(testInstance)
	input := webhookInput("op_hook")
	input.ManifestForm = strPtr(ManifestFormRuntime)

	view, err := fixture.service.CreateDestination(context.Background(), input)

	if err != nil || view.ManifestForm != nil || fixture.store.destinations["op_hook"].ManifestForm != nil {
		testInstance.Fatalf("form = %v stored %v err %v, want nil", view.ManifestForm,
			fixture.store.destinations["op_hook"].ManifestForm, err)
	}
}

func TestFormOnlyAppPatchSetsFormAndMarkerAndKeepsLastChange(testInstance *testing.T) {
	fixture, _ := newPendingFixture(testInstance)
	fixture.createAppWebhook(testInstance, appA, "app_a_hook")
	before := fixture.store.destinations["app_a_hook"]
	fixture.service.now = func() time.Time { return pendingFixtureClock.Add(time.Hour) }

	view, err := fixture.service.UpdateAppDestination(context.Background(), appA, "app_a_hook",
		DestinationPatch{ManifestForm: strPtr(ManifestFormRuntime)})

	if err != nil || view.ManifestForm == nil || *view.ManifestForm != ManifestFormRuntime || !view.ManifestDeclared {
		testInstance.Fatalf("view form = %v declared = %v err %v", view.ManifestForm, view.ManifestDeclared, err)
	}
	stored := fixture.store.destinations["app_a_hook"]
	if stored.LastChangedBy != before.LastChangedBy || !stored.LastChangedAt.Equal(before.LastChangedAt) {
		testInstance.Fatalf("last change = %q at %v, want unchanged", stored.LastChangedBy, stored.LastChangedAt)
	}
}

func TestAppPatchChangesFormBothWays(testInstance *testing.T) {
	fixture, _ := newPendingFixture(testInstance)
	fixture.createAppWebhook(testInstance, appA, "app_a_hook")
	for _, form := range []string{ManifestFormEnv, ManifestFormRuntime, ManifestFormEnv} {
		view, err := fixture.service.UpdateAppDestination(context.Background(), appA, "app_a_hook",
			DestinationPatch{ManifestForm: strPtr(form)})
		if err != nil || view.ManifestForm == nil || *view.ManifestForm != form {
			testInstance.Fatalf("form %s: view = %v err %v", form, view.ManifestForm, err)
		}
	}
}

func TestFormWithConfigPatchRecordsAppAsLastChanger(testInstance *testing.T) {
	fixture, _ := newPendingFixture(testInstance)
	fixture.createAppWebhook(testInstance, appA, "app_a_hook")
	changeTime := pendingFixtureClock.Add(time.Hour)
	fixture.service.now = func() time.Time { return changeTime }

	view, err := fixture.service.UpdateAppDestination(context.Background(), appA, "app_a_hook",
		DestinationPatch{ManifestForm: strPtr(ManifestFormEnv), Enabled: boolPtr(false)})

	if err != nil || view.LastChangedBy != ActorApp || !view.LastChangedAt.Equal(changeTime) {
		testInstance.Fatalf("last change = %q at %v err %v, want app at %v", view.LastChangedBy, view.LastChangedAt, err, changeTime)
	}
}

func TestOperatorPatchIgnoresManifestForm(testInstance *testing.T) {
	fixture, _ := newPendingFixture(testInstance)
	fixture.createAppWebhook(testInstance, appA, "app_a_hook")
	if _, err := fixture.service.UpdateAppDestination(context.Background(), appA, "app_a_hook",
		DestinationPatch{ManifestForm: strPtr(ManifestFormEnv)}); err != nil {
		testInstance.Fatalf("app patch: %v", err)
	}

	view, err := fixture.service.UpdateDestination(context.Background(), "app_a_hook",
		DestinationPatch{ManifestForm: strPtr(ManifestFormRuntime)})

	if err != nil || view.ManifestForm == nil || *view.ManifestForm != ManifestFormEnv {
		testInstance.Fatalf("form = %v err %v, want env unchanged", view.ManifestForm, err)
	}
}

func TestInvalidManifestFormOnAppPatchRanksAfter404BeforeThe403(testInstance *testing.T) {
	invalid := DestinationPatch{ManifestForm: strPtr("bogus")}

	fixture, _ := newPendingFixture(testInstance)
	fixture.createAppWebhook(testInstance, appA, "app_a_hook")
	before := fixture.store.destinations["app_a_hook"]
	_, err := fixture.service.UpdateAppDestination(context.Background(), appA, "app_a_hook", invalid)
	requireValidationError(testInstance, "invalid form", err, "invalid manifest_form")
	if !reflect.DeepEqual(before, fixture.store.destinations["app_a_hook"]) {
		testInstance.Fatal("an invalid form changed the row")
	}

	_, foreignErr := fixture.service.UpdateAppDestination(context.Background(), appB, "app_a_hook", invalid)
	if !errors.Is(foreignErr, ErrDestinationNotFound) {
		testInstance.Fatalf("foreign row err = %v, want not found", foreignErr)
	}
	_, absentErr := fixture.service.UpdateAppDestination(context.Background(), appA, "app_a_missing", invalid)
	if !errors.Is(absentErr, ErrDestinationNotFound) {
		testInstance.Fatalf("absent row err = %v, want not found", absentErr)
	}

	disabledFixture, checker := newAppFixture(testInstance)
	seedMatrixRow(testInstance, disabledFixture, checker, disabledBusiness(strPtr(ActorOperator)))
	_, disabledErr := disabledFixture.service.UpdateAppDestination(context.Background(), appA, "app_a_hook", invalid)
	requireValidationError(testInstance, "operator-disabled row", disabledErr, "invalid manifest_form")
}

func TestAppPatchWithAnotherFieldRecordsAppAsLastChanger(testInstance *testing.T) {
	fixture, _ := newPendingFixture(testInstance)
	fixture.createAppWebhook(testInstance, appA, "app_a_hook")
	changeTime := pendingFixtureClock.Add(time.Hour)
	fixture.service.now = func() time.Time { return changeTime }
	declared, enabled := true, false

	view, err := fixture.service.UpdateAppDestination(context.Background(), appA, "app_a_hook",
		DestinationPatch{ManifestDeclared: &declared, Enabled: &enabled})

	if err != nil || view.LastChangedBy != ActorApp || !view.LastChangedAt.Equal(changeTime) {
		testInstance.Fatalf("last change = %q at %v err %v, want app at %v",
			view.LastChangedBy, view.LastChangedAt, err, changeTime)
	}
	if !fixture.store.destinations["app_a_hook"].ManifestDeclared {
		testInstance.Fatal("manifest_declared was not turned on")
	}
}

func TestEnablingClearsDisabledByAndReason(testInstance *testing.T) {
	fixture, _ := newPendingFixture(testInstance)
	fixture.createWebhook(testInstance, "hook")
	stored := fixture.store.destinations["hook"]
	system, reason := ActorSystem, "webhook returned 410 Gone"
	stored.Enabled, stored.DisabledBy, stored.DisabledReason = false, &system, &reason
	fixture.store.destinations["hook"] = stored
	enabled := true

	view, err := fixture.service.UpdateDestination(context.Background(), "hook", DestinationPatch{Enabled: &enabled})

	if err != nil || !view.Enabled {
		testInstance.Fatalf("enabled = %v err %v", view.Enabled, err)
	}
	requireNilActor(testInstance, "disabled_by", view.DisabledBy)
	if view.DisabledReason != nil {
		testInstance.Fatalf("disabled_reason = %q, want nil", *view.DisabledReason)
	}
}

func TestDisablingAnAlreadyDisabledRowKeepsTheDisablerUnlessTheOperatorTakesOver(testInstance *testing.T) {
	disabledRow := func(fixture serviceFixture, disabledBy string) {
		stored := fixture.store.destinations["app_a_hook"]
		reason := "earlier reason"
		stored.Enabled, stored.DisabledBy, stored.DisabledReason = false, &disabledBy, &reason
		fixture.store.destinations["app_a_hook"] = stored
	}
	disabled := false
	cases := []struct {
		name         string
		disabledBy   string
		byOperator   bool
		wantDisabler string
		wantReason   bool
	}{
		{"operator on an app-disabled row", ActorApp, true, ActorOperator, false},
		{"operator on a system-disabled row", ActorSystem, true, ActorOperator, false},
		{"app on an app-disabled row", ActorApp, false, ActorApp, true},
		{"app on a system-disabled row", ActorSystem, false, ActorSystem, true},
	}
	for _, testCase := range cases {
		fixture, _ := newPendingFixture(testInstance)
		fixture.createAppWebhook(testInstance, appA, "app_a_hook")
		disabledRow(fixture, testCase.disabledBy)

		var err error
		if testCase.byOperator {
			_, err = fixture.service.UpdateDestination(context.Background(), "app_a_hook", DestinationPatch{Enabled: &disabled})
		} else {
			_, err = fixture.service.UpdateAppDestination(context.Background(), appA, "app_a_hook", DestinationPatch{Enabled: &disabled})
		}

		if err != nil {
			testInstance.Fatalf("%s: %v", testCase.name, err)
		}
		stored := fixture.store.destinations["app_a_hook"]
		requireActor(testInstance, testCase.name+": disabled_by", stored.DisabledBy, testCase.wantDisabler)
		if (stored.DisabledReason != nil) != testCase.wantReason {
			testInstance.Fatalf("%s: reason = %v, want kept = %v", testCase.name, stored.DisabledReason, testCase.wantReason)
		}
	}
}

func TestDisablingAnEnabledRowRecordsTheActor(testInstance *testing.T) {
	fixture, _ := newPendingFixture(testInstance)
	fixture.createAppWebhook(testInstance, appA, "app_a_hook")
	disabled := false

	if _, err := fixture.service.UpdateAppDestination(context.Background(), appA, "app_a_hook",
		DestinationPatch{Enabled: &disabled}); err != nil {
		testInstance.Fatalf("app disable: %v", err)
	}

	requireActor(testInstance, "disabled_by", fixture.store.destinations["app_a_hook"].DisabledBy, ActorApp)
}

func TestSystemDisableWritesSystemAndLeavesLastChangeUntouched(testInstance *testing.T) {
	fixture, _ := newPendingFixture(testInstance)
	fixture.createAppWebhook(testInstance, appA, "app_a_hook")
	before := fixture.store.destinations["app_a_hook"]
	fixture.service.now = func() time.Time { return pendingFixtureClock.Add(time.Hour) }

	if err := fixture.service.DisableDestination(context.Background(), "app_a_hook", before.ID, "webhook returned 410 Gone"); err != nil {
		testInstance.Fatalf("disable: %v", err)
	}

	after := fixture.store.destinations["app_a_hook"]
	requireActor(testInstance, "disabled_by", after.DisabledBy, ActorSystem)
	if after.LastChangedBy != before.LastChangedBy || !after.LastChangedAt.Equal(before.LastChangedAt) {
		testInstance.Fatalf("system disable changed last change to %q at %v", after.LastChangedBy, after.LastChangedAt)
	}
}

func TestLateSystemDisableNeverOverwritesAnOperatorDisable(testInstance *testing.T) {
	fixture, _ := newPendingFixture(testInstance)
	fixture.createAppWebhook(testInstance, appA, "app_a_hook")
	id := fixture.store.destinations["app_a_hook"].ID
	disabled := false
	if _, err := fixture.service.UpdateDestination(context.Background(), "app_a_hook",
		DestinationPatch{Enabled: &disabled}); err != nil {
		testInstance.Fatalf("operator disable: %v", err)
	}

	if err := fixture.service.DisableDestination(context.Background(), "app_a_hook", id, "webhook returned 410 Gone"); err != nil {
		testInstance.Fatalf("late disable: %v", err)
	}

	after := fixture.store.destinations["app_a_hook"]
	requireActor(testInstance, "disabled_by", after.DisabledBy, ActorOperator)
	if after.DisabledReason != nil {
		testInstance.Fatalf("operator disable gained reason %q", *after.DisabledReason)
	}
}

func TestRotateRefusalOrderForPendingAndUnsupportedRows(testInstance *testing.T) {
	disabled := false
	fixture, _ := newPendingFixture(testInstance)
	fixture.createPendingApp(testInstance, "app_a_pending", KindBusiness)
	fixture.createPendingApp(testInstance, "app_a_health", KindHealth)
	if _, err := fixture.service.CreateAppDestination(context.Background(), appA, DestinationInput{
		Name: "app_a_off", Type: TypeWebhook, Kind: KindBusiness, Enabled: &disabled,
	}); err != nil {
		testInstance.Fatalf("create disabled pending: %v", err)
	}
	if _, err := fixture.service.CreateDestination(context.Background(),
		pendingOperatorInput("op_hook", TypeWebhook)); err != nil {
		testInstance.Fatalf("create operator pending: %v", err)
	}
	if _, err := fixture.service.CreateAppDestination(context.Background(), appA,
		DestinationInput{Name: "app_a_discord_pending", Type: TypeDiscord}); err != nil {
		testInstance.Fatalf("create discord pending: %v", err)
	}
	fixture.createAppNtfy(testInstance)
	ctx := context.Background()

	for _, name := range []string{"app_a_pending", "app_a_health", "app_a_off"} {
		_, _, err := fixture.service.RotateAppWebhookSecret(ctx, appA, name, 24)
		if !errors.Is(err, ErrDestinationPending) {
			testInstance.Fatalf("app rotate of pending %q: err = %v, want ErrDestinationPending", name, err)
		}
	}
	if _, _, err := fixture.service.RotateWebhookSecret(ctx, "op_hook", 24); !errors.Is(err, ErrDestinationPending) {
		testInstance.Fatalf("operator rotate of a pending row: err = %v", err)
	}
	if _, _, err := fixture.service.RotateWebhookSecret(ctx, "app_a_off", 24); !errors.Is(err, ErrDestinationPending) {
		testInstance.Fatalf("operator rotate of a disabled pending row: err = %v", err)
	}
	if _, _, err := fixture.service.RotateAppWebhookSecret(ctx, appA, "app_a_discord_pending", 24); !errors.Is(err, ErrRotationUnsupported) {
		testInstance.Fatalf("app rotate of a pending discord row: err = %v, want ErrRotationUnsupported", err)
	}
	if _, _, err := fixture.service.RotateWebhookSecret(ctx, "app_a_discord_pending", 24); !errors.Is(err, ErrRotationUnsupported) {
		testInstance.Fatalf("operator rotate of a pending discord row: err = %v, want ErrRotationUnsupported", err)
	}
	if _, _, err := fixture.service.RotateAppWebhookSecret(ctx, appB, "app_a_pending", 24); !errors.Is(err, ErrDestinationNotFound) {
		testInstance.Fatalf("another app's rotate: err = %v, want ErrDestinationNotFound before pending", err)
	}
	if !fixture.store.destinations["app_a_pending"].Pending() {
		testInstance.Fatal("a refused rotate changed the row")
	}
}

func TestRotateRecordsTheLastChanger(testInstance *testing.T) {
	fixture, _ := newPendingFixture(testInstance)
	fixture.createAppWebhook(testInstance, appA, "app_a_hook")

	if _, _, err := fixture.service.RotateWebhookSecret(context.Background(), "app_a_hook", 24); err != nil {
		testInstance.Fatalf("rotate: %v", err)
	}

	if got := fixture.store.destinations["app_a_hook"].LastChangedBy; got != ActorOperator {
		testInstance.Fatalf("last_changed_by = %q, want operator", got)
	}
}

func TestValidateDestinationKind(testInstance *testing.T) {
	for _, kind := range []string{KindBusiness, KindHealth} {
		if err := ValidateDestinationKind(kind); err != nil {
			testInstance.Fatalf("kind %q refused: %v", kind, err)
		}
	}
	requireValidationError(testInstance, "unknown kind", ValidateDestinationKind("other"), "invalid kind")
	requireValidationError(testInstance, "empty kind", ValidateDestinationKind(""), "invalid kind")
}
