package registry

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"testing"
)

const (
	copyTestDiscordURLTwo = "https://discord.com/api/webhooks/987654/otherTOKENvalue"
	copyTestMasked        = "https://discord.com/****"
	copyTestPrevious      = "p0123456789012345678901234567890123456789"
)

// createAppRow creates an app-owned destination for appID. A nil secrets map makes it a waiting row.
func (fixture serviceFixture) createAppRow(
	testInstance *testing.T, appID, name, destinationType string, secrets map[string]string, enabled bool,
) {
	testInstance.Helper()
	input := DestinationInput{Name: name, Type: destinationType, Secrets: secrets}
	if secrets != nil {
		// The app key cannot create a health row with a URL, so a filled row is business unless a test marks it.
		input.Kind = KindBusiness
	}
	if !enabled {
		off := false
		input.Enabled = &off
	}
	if _, err := fixture.service.CreateAppDestination(context.Background(), appID, input); err != nil {
		testInstance.Fatalf("create app row %q: %v", name, err)
	}
}

// markStoredHealth stores an already created row as a health row, the way an operator-filled health row reads.
func (fixture serviceFixture) markStoredHealth(name string) {
	row := fixture.store.destinations[name]
	row.Kind = KindHealth
	fixture.store.destinations[name] = row
}

func (fixture serviceFixture) createAppDiscord(testInstance *testing.T, appID, name string, enabled bool) {
	testInstance.Helper()
	fixture.createAppRow(testInstance, appID, name, TypeDiscord, map[string]string{"webhook_url": testDiscordURL}, enabled)
}

// createNtfyRow creates an app-owned ntfy row; waiting clears its sealed secrets so it reads as pending.
func (fixture serviceFixture) createNtfyRow(testInstance *testing.T, appID, name string, waiting bool) {
	testInstance.Helper()
	input := DestinationInput{Name: name, Type: TypeNtfy, Config: map[string]string{"topic": appID + "-alerts"}}
	if _, err := fixture.service.CreateAppDestination(context.Background(), appID, input); err != nil {
		testInstance.Fatalf("create ntfy row %q: %v", name, err)
	}
	if waiting {
		row := fixture.store.destinations[name]
		row.SealedSecrets = nil
		fixture.store.destinations[name] = row
	}
}

func (fixture serviceFixture) createWaiting(testInstance *testing.T, appID, name, destinationType string) {
	testInstance.Helper()
	fixture.createAppRow(testInstance, appID, name, destinationType, nil, true)
}

// resealSecrets replaces a stored row's sealed secrets directly, bypassing validation.
func (fixture serviceFixture) resealSecrets(testInstance *testing.T, name string, secrets map[string]string) {
	testInstance.Helper()
	sealed, err := fixture.service.sealSecrets(name, secrets)
	if err != nil {
		testInstance.Fatalf("seal %q: %v", name, err)
	}
	row := fixture.store.destinations[name]
	row.SealedSecrets = sealed
	fixture.store.destinations[name] = row
}

func (fixture serviceFixture) requireUnchanged(testInstance *testing.T, name string, before StoredDestination) {
	testInstance.Helper()
	if after := fixture.store.destinations[name]; !reflect.DeepEqual(after, before) {
		testInstance.Fatalf("destination %q changed: before %+v after %+v", name, before, after)
	}
}

func suggestionNames(suggestions []URLSuggestion) []string {
	names := []string{}
	for _, suggestion := range suggestions {
		names = append(names, suggestion.Name)
	}
	return names
}

func TestURLSuggestionsListsOnlyTheSameAppsFilledSameTypeRows(testInstance *testing.T) {
	fixture, _ := newPendingFixture(testInstance)
	ctx := context.Background()
	fixture.createWaiting(testInstance, appA, "app_a_target", TypeDiscord)
	fixture.createAppDiscord(testInstance, appA, "app_a_zeta", true)
	fixture.createAppDiscord(testInstance, appA, "app_a_alpha", false)
	fixture.markStoredHealth("app_a_alpha")
	fixture.createWaiting(testInstance, appA, "app_a_other_pending", TypeDiscord)
	fixture.createAppDiscord(testInstance, appB, "app_b_discord", true)
	fixture.createAppRow(testInstance, appA, "app_a_hook", TypeWebhook, webhookInput("x").Secrets, true)
	fixture.createDiscord(testInstance, "op_discord")
	fixture.createAppDiscord(testInstance, appA, "app_a_broken", true)
	broken := fixture.store.destinations["app_a_broken"]
	broken.SealedSecrets = []byte("not a sealed blob")
	fixture.store.destinations["app_a_broken"] = broken

	suggestions, err := fixture.service.URLSuggestions(ctx, "app_a_target")

	if err != nil {
		testInstance.Fatalf("URLSuggestions: %v", err)
	}
	if got := suggestionNames(suggestions); !reflect.DeepEqual(got, []string{"app_a_alpha", "app_a_zeta"}) {
		testInstance.Fatalf("names = %v, want [app_a_alpha app_a_zeta]", got)
	}
	if suggestions[0].MaskedURL != copyTestMasked || suggestions[0].Enabled || suggestions[0].Kind != KindHealth {
		testInstance.Fatalf("disabled source suggestion = %+v", suggestions[0])
	}
	if !suggestions[1].Enabled {
		testInstance.Fatalf("enabled source suggestion = %+v", suggestions[1])
	}
	if !strings.Contains(fixture.logs.String(), "app_a_broken") {
		testInstance.Fatalf("an unreadable blob was not logged by name: %s", fixture.logs.String())
	}
	if strings.Contains(fixture.logs.String(), testDiscordURL) {
		testInstance.Fatalf("log contains a plaintext URL")
	}
}

func TestURLSuggestionsListsBusinessAndHealthSources(testInstance *testing.T) {
	fixture, _ := newPendingFixture(testInstance)
	fixture.createWaiting(testInstance, appA, "app_a_target", TypeDiscord)
	fixture.createAppDiscord(testInstance, appA, "app_a_health", true)
	fixture.markStoredHealth("app_a_health")
	_, err := fixture.service.CreateAppDestination(context.Background(), appA, DestinationInput{
		Name: "app_a_business", Type: TypeDiscord, Kind: KindBusiness, Secrets: map[string]string{"webhook_url": testDiscordURL},
	})
	if err != nil {
		testInstance.Fatalf("create business: %v", err)
	}

	suggestions, suggestErr := fixture.service.URLSuggestions(context.Background(), "app_a_target")

	if suggestErr != nil || len(suggestions) != 2 || suggestions[0].Kind != KindBusiness || suggestions[1].Kind != KindHealth {
		testInstance.Fatalf("suggestions = %+v, err %v", suggestions, suggestErr)
	}
}

func TestURLSuggestionsEmptyForIneligibleTargets(testInstance *testing.T) {
	fixture, _ := newPendingFixture(testInstance)
	ctx := context.Background()
	fixture.createAppDiscord(testInstance, appA, "app_a_source", true)
	fixture.createAppDiscord(testInstance, appA, "app_a_filled", true)
	if _, err := fixture.service.CreateDestination(ctx, DestinationInput{Name: "op_wait", Type: TypeDiscord}); err != nil {
		testInstance.Fatalf("create operator waiting: %v", err)
	}
	fixture.createAppNtfy(testInstance)
	// An app-owned row with no owner id fails closed.
	fixture.createWaiting(testInstance, appA, "app_a_noowner", TypeDiscord)
	noOwner := fixture.store.destinations["app_a_noowner"]
	noOwner.OwnerAppID = nil
	fixture.store.destinations["app_a_noowner"] = noOwner

	for _, target := range []string{"app_a_filled", "op_wait", "app_a_push", "app_a_noowner"} {
		suggestions, err := fixture.service.URLSuggestions(ctx, target)
		if err != nil || suggestions == nil || len(suggestions) != 0 {
			testInstance.Fatalf("target %q: suggestions %#v, err %v, want an empty non-nil list", target, suggestions, err)
		}
	}
}

func TestURLSuggestionsMissingTargetIsNotFound(testInstance *testing.T) {
	fixture, _ := newPendingFixture(testInstance)

	_, err := fixture.service.URLSuggestions(context.Background(), "nope")

	if !errors.Is(err, ErrDestinationNotFound) {
		testInstance.Fatalf("err = %v, want ErrDestinationNotFound", err)
	}
}

func TestURLSuggestionsListsDisabledFilledWebhookSource(testInstance *testing.T) {
	fixture, _ := newPendingFixture(testInstance)
	fixture.createWaiting(testInstance, appA, "app_a_target", TypeWebhook)
	fixture.createAppRow(testInstance, appA, "app_a_hook_off", TypeWebhook, webhookInput("x").Secrets, false)

	suggestions, err := fixture.service.URLSuggestions(context.Background(), "app_a_target")

	if err != nil || len(suggestions) != 1 || suggestions[0].Enabled || suggestions[0].MaskedURL != "https://hooks.example.com/****" {
		testInstance.Fatalf("suggestions = %+v, err %v", suggestions, err)
	}
}

func TestURLSuggestionsSkipsWebhookSourceWithoutSigningSecret(testInstance *testing.T) {
	fixture, _ := newPendingFixture(testInstance)
	fixture.createWaiting(testInstance, appA, "app_a_target", TypeWebhook)
	fixture.createAppRow(testInstance, appA, "app_a_no_secret", TypeWebhook, webhookInput("x").Secrets, true)
	fixture.resealSecrets(testInstance, "app_a_no_secret", map[string]string{"url": testWebhookURL, "signing_secret": ""})
	fixture.createAppRow(testInstance, appA, "app_a_ok", TypeWebhook, webhookInput("x").Secrets, true)

	suggestions, err := fixture.service.URLSuggestions(context.Background(), "app_a_target")

	if err != nil {
		testInstance.Fatalf("URLSuggestions: %v", err)
	}
	if got := suggestionNames(suggestions); !reflect.DeepEqual(got, []string{"app_a_ok"}) {
		testInstance.Fatalf("names = %v, want [app_a_ok]", got)
	}
}

func TestCopyDestinationURLFillsDiscordTargetAndLeavesSourceUnchanged(testInstance *testing.T) {
	fixture, _ := newPendingFixture(testInstance)
	ctx := context.Background()
	fixture.createWaiting(testInstance, appA, "app_a_target", TypeDiscord)
	fixture.createAppDiscord(testInstance, appA, "app_a_source", true)
	fixture.resealSecrets(testInstance, "app_a_source", map[string]string{"webhook_url": copyTestDiscordURLTwo})
	sourceBefore := fixture.store.destinations["app_a_source"]
	fixture.store.releasedOnUpdate = 3
	woken := 0
	fixture.service.onParkedReleased = func() { woken++ }

	view, err := fixture.service.CopyDestinationURL(ctx, "app_a_target", "app_a_source")

	if err != nil {
		testInstance.Fatalf("CopyDestinationURL: %v", err)
	}
	if got := fixture.openSecrets(testInstance, "app_a_target"); !reflect.DeepEqual(got, map[string]string{"webhook_url": copyTestDiscordURLTwo}) {
		testInstance.Fatalf("target secrets differ from the source's")
	}
	target := fixture.store.destinations["app_a_target"]
	requireActor(testInstance, "filled_by", target.FilledBy, ActorOperator)
	if target.LastChangedBy != ActorOperator || !target.LastChangedAt.Equal(pendingFixtureClock) {
		testInstance.Fatalf("last change = %q at %v", target.LastChangedBy, target.LastChangedAt)
	}
	if view.Pending || view.Name != "app_a_target" || view.Secrets["webhook_url"] != copyTestMasked {
		testInstance.Fatalf("view = %+v", view)
	}
	fixture.requireUnchanged(testInstance, "app_a_source", sourceBefore)
	if woken != 1 {
		testInstance.Fatalf("parked-release callback ran %d times, want 1", woken)
	}
	logged := fixture.logs.String()
	if !strings.Contains(logged, "operator copied destination url") || !strings.Contains(logged, "app_a_source") ||
		!strings.Contains(logged, "app_a_target") || !strings.Contains(logged, "released=3") ||
		!strings.Contains(logged, "owner_app_id=app_a") {
		testInstance.Fatalf("missing info line: %s", logged)
	}
	if strings.Contains(logged, copyTestDiscordURLTwo) || strings.Contains(logged, "abcDEF") {
		testInstance.Fatalf("log contains a plaintext URL: %s", logged)
	}
}

func TestCopyDestinationURLCopiesWebhookSigningSecretWithoutPrevious(testInstance *testing.T) {
	fixture, _ := newPendingFixture(testInstance)
	fixture.createWaiting(testInstance, appA, "app_a_target", TypeWebhook)
	fixture.createAppRow(testInstance, appA, "app_a_source", TypeWebhook, webhookInput("x").Secrets, true)
	fixture.resealSecrets(testInstance, "app_a_source", map[string]string{
		"url": testWebhookURL, "signing_secret": testSigningSecret, "signing_secret_previous": copyTestPrevious,
	})
	sourceBefore := fixture.store.destinations["app_a_source"]

	_, err := fixture.service.CopyDestinationURL(context.Background(), "app_a_target", "app_a_source")

	if err != nil {
		testInstance.Fatalf("CopyDestinationURL: %v", err)
	}
	want := map[string]string{"url": testWebhookURL, "signing_secret": testSigningSecret}
	if got := fixture.openSecrets(testInstance, "app_a_target"); !reflect.DeepEqual(got, want) {
		testInstance.Fatalf("target secret keys differ from url+signing_secret only")
	}
	if _, has := fixture.store.destinations["app_a_target"].Config["previous_secret_expires_at"]; has {
		testInstance.Fatalf("a rotation expiry was copied")
	}
	fixture.requireUnchanged(testInstance, "app_a_source", sourceBefore)
}

func TestCopyDestinationURLFromDisabledSourceIntoDisabledTargetStaysDisabled(testInstance *testing.T) {
	fixture, _ := newPendingFixture(testInstance)
	fixture.createAppRow(testInstance, appA, "app_a_target", TypeDiscord, nil, false)
	fixture.createAppDiscord(testInstance, appA, "app_a_source", false)

	listed, listErr := fixture.service.URLSuggestions(context.Background(), "app_a_target")
	_, err := fixture.service.CopyDestinationURL(context.Background(), "app_a_target", "app_a_source")

	if listErr != nil || len(listed) != 1 || listed[0].Enabled {
		testInstance.Fatalf("listed = %+v, err %v", listed, listErr)
	}
	if err != nil {
		testInstance.Fatalf("CopyDestinationURL: %v", err)
	}
	target := fixture.store.destinations["app_a_target"]
	if target.Enabled || target.Pending() {
		testInstance.Fatalf("target enabled=%v pending=%v, want filled and disabled", target.Enabled, target.Pending())
	}
}

func TestCopyDestinationURLFromEnabledSourceIsListedEnabledThenCopied(testInstance *testing.T) {
	fixture, _ := newPendingFixture(testInstance)
	fixture.createWaiting(testInstance, appA, "app_a_target", TypeDiscord)
	fixture.createAppDiscord(testInstance, appA, "app_a_source", true)

	listed, err := fixture.service.URLSuggestions(context.Background(), "app_a_target")
	_, copyErr := fixture.service.CopyDestinationURL(context.Background(), "app_a_target", "app_a_source")

	if err != nil || len(listed) != 1 || !listed[0].Enabled {
		testInstance.Fatalf("listed = %+v, err %v", listed, err)
	}
	target := fixture.store.destinations["app_a_target"]
	if copyErr != nil || target.Pending() || !target.Enabled {
		testInstance.Fatalf("copy err %v, pending=%v enabled=%v, want filled and enabled", copyErr, target.Pending(), target.Enabled)
	}
}

func TestCopyDestinationURLDisabledSourceIntoEnabledTargetLeavesTargetEnabled(testInstance *testing.T) {
	fixture, _ := newPendingFixture(testInstance)
	fixture.createWaiting(testInstance, appA, "app_a_target", TypeDiscord)
	fixture.createAppDiscord(testInstance, appA, "app_a_source", false)

	_, err := fixture.service.CopyDestinationURL(context.Background(), "app_a_target", "app_a_source")

	target := fixture.store.destinations["app_a_target"]
	if err != nil || target.Pending() || !target.Enabled {
		testInstance.Fatalf("err %v, pending=%v enabled=%v, want filled and enabled", err, target.Pending(), target.Enabled)
	}
}

func TestCopyDestinationURLRefusesTargetSwappedUnderTheLock(testInstance *testing.T) {
	swaps := map[string]func(row StoredDestination) StoredDestination{
		"operator owned": func(row StoredDestination) StoredDestination {
			row.OwnerKind, row.OwnerAppID = OwnerOperator, nil
			return row
		},
		"another owner": func(row StoredDestination) StoredDestination {
			other := appB
			row.OwnerAppID = &other
			return row
		},
		"another type": func(row StoredDestination) StoredDestination {
			row.Type = TypeWebhook
			return row
		},
	}
	for name, swap := range swaps {
		testInstance.Run(name, func(testInstance *testing.T) {
			fixture, _ := newPendingFixture(testInstance)
			fixture.createWaiting(testInstance, appA, "app_a_target", TypeDiscord)
			fixture.createAppDiscord(testInstance, appA, "app_a_source", true)
			racing := &racingStore{fakeStore: fixture.store, beforeUpdate: func() {
				fixture.store.destinations["app_a_target"] = swap(fixture.store.destinations["app_a_target"])
			}}
			service := NewService(racing, fixture.sealer, nil)

			_, err := service.CopyDestinationURL(context.Background(), "app_a_target", "app_a_source")

			if !errors.Is(err, ErrCopySourceUnavailable) {
				testInstance.Fatalf("err = %v, want ErrCopySourceUnavailable", err)
			}
			if !fixture.store.destinations["app_a_target"].Pending() {
				testInstance.Fatalf("a refused copy filled the target")
			}
		})
	}
}

// sourceFailingStore fails GetDestination for one name only.
type sourceFailingStore struct {
	*fakeStore
	failName string
	failErr  error
}

func (store *sourceFailingStore) GetDestination(ctx context.Context, name string) (StoredDestination, error) {
	if name == store.failName {
		return StoredDestination{}, store.failErr
	}
	return store.fakeStore.GetDestination(ctx, name)
}

func TestCopyDestinationURLSourceReadStoreErrorIsReturnedAsIs(testInstance *testing.T) {
	fixture, _ := newPendingFixture(testInstance)
	fixture.createWaiting(testInstance, appA, "app_a_target", TypeDiscord)
	fixture.createAppDiscord(testInstance, appA, "app_a_source", true)
	storeErr := errors.New("db down")
	service := NewService(&sourceFailingStore{fakeStore: fixture.store, failName: "app_a_source", failErr: storeErr},
		fixture.sealer, nil)
	before := fixture.store.destinations["app_a_target"]

	_, err := service.CopyDestinationURL(context.Background(), "app_a_target", "app_a_source")

	if !errors.Is(err, storeErr) || errors.Is(err, ErrCopySourceUnavailable) {
		testInstance.Fatalf("err = %v, want the store error as is", err)
	}
	fixture.requireUnchanged(testInstance, "app_a_target", before)
}

func TestURLSuggestionsPropagatesStoreErrors(testInstance *testing.T) {
	storeErr := errors.New("db down")
	for _, failing := range []string{"GetDestination", "ListDestinationsByOwner"} {
		fixture, _ := newPendingFixture(testInstance)
		fixture.createWaiting(testInstance, appA, "app_a_target", TypeDiscord)
		fixture.createAppDiscord(testInstance, appA, "app_a_source", true)
		fixture.store.failures = map[string]error{failing: storeErr}

		suggestions, err := fixture.service.URLSuggestions(context.Background(), "app_a_target")

		if !errors.Is(err, storeErr) || suggestions != nil {
			testInstance.Fatalf("%s failure: err = %v, suggestions = %v, want the store error and a nil list",
				failing, err, suggestions)
		}
	}
}

func TestCopyDestinationURLRefusesAFilledTarget(testInstance *testing.T) {
	fixture, _ := newPendingFixture(testInstance)
	fixture.createAppDiscord(testInstance, appA, "app_a_target", true)
	fixture.createAppDiscord(testInstance, appA, "app_a_source", true)
	before := fixture.store.destinations["app_a_target"]

	_, err := fixture.service.CopyDestinationURL(context.Background(), "app_a_target", "app_a_source")

	if !errors.Is(err, ErrDestinationAlreadyFilled) {
		testInstance.Fatalf("err = %v, want ErrDestinationAlreadyFilled", err)
	}
	fixture.requireUnchanged(testInstance, "app_a_target", before)
}

func TestCopyDestinationURLRefusesUnusableSources(testInstance *testing.T) {
	cases := []struct {
		name  string
		setup func(testInstance *testing.T, fixture serviceFixture) (target, source string)
	}{
		{"another app", func(testInstance *testing.T, fixture serviceFixture) (string, string) {
			fixture.createWaiting(testInstance, appA, "app_a_t", TypeDiscord)
			fixture.createAppDiscord(testInstance, appB, "app_b_s", true)
			return "app_a_t", "app_b_s"
		}},
		{"another type", func(testInstance *testing.T, fixture serviceFixture) (string, string) {
			fixture.createWaiting(testInstance, appA, "app_a_t", TypeDiscord)
			fixture.createAppRow(testInstance, appA, "app_a_s", TypeWebhook, webhookInput("x").Secrets, true)
			return "app_a_t", "app_a_s"
		}},
		{"still waiting", func(testInstance *testing.T, fixture serviceFixture) (string, string) {
			fixture.createWaiting(testInstance, appA, "app_a_t", TypeDiscord)
			fixture.createWaiting(testInstance, appA, "app_a_s", TypeDiscord)
			return "app_a_t", "app_a_s"
		}},
		{"the same row", func(testInstance *testing.T, fixture serviceFixture) (string, string) {
			fixture.createAppDiscord(testInstance, appA, "app_a_t", true)
			return "app_a_t", "app_a_t"
		}},
		{"missing", func(testInstance *testing.T, fixture serviceFixture) (string, string) {
			fixture.createWaiting(testInstance, appA, "app_a_t", TypeDiscord)
			return "app_a_t", "ghost"
		}},
		{"operator owned", func(testInstance *testing.T, fixture serviceFixture) (string, string) {
			fixture.createWaiting(testInstance, appA, "app_a_t", TypeDiscord)
			fixture.createDiscord(testInstance, "app_a_s")
			return "app_a_t", "app_a_s"
		}},
		{"unopenable", func(testInstance *testing.T, fixture serviceFixture) (string, string) {
			fixture.createWaiting(testInstance, appA, "app_a_t", TypeDiscord)
			fixture.createAppDiscord(testInstance, appA, "app_a_s", true)
			row := fixture.store.destinations["app_a_s"]
			row.SealedSecrets = []byte("not a sealed blob")
			fixture.store.destinations["app_a_s"] = row
			return "app_a_t", "app_a_s"
		}},
		{"webhook without signing secret", func(testInstance *testing.T, fixture serviceFixture) (string, string) {
			fixture.createWaiting(testInstance, appA, "app_a_t", TypeWebhook)
			fixture.createAppRow(testInstance, appA, "app_a_s", TypeWebhook, webhookInput("x").Secrets, true)
			fixture.resealSecrets(testInstance, "app_a_s", map[string]string{"url": testWebhookURL})
			return "app_a_t", "app_a_s"
		}},
		{"ntfy source", func(testInstance *testing.T, fixture serviceFixture) (string, string) {
			fixture.createWaiting(testInstance, appA, "app_a_t", TypeDiscord)
			fixture.createNtfyRow(testInstance, appA, "app_a_s", false)
			return "app_a_t", "app_a_s"
		}},
		{"ntfy target", func(testInstance *testing.T, fixture serviceFixture) (string, string) {
			fixture.createNtfyRow(testInstance, appA, "app_a_t", true)
			fixture.createNtfyRow(testInstance, appA, "app_a_s", false)
			return "app_a_t", "app_a_s"
		}},
		{"discord without url", func(testInstance *testing.T, fixture serviceFixture) (string, string) {
			fixture.createWaiting(testInstance, appA, "app_a_t", TypeDiscord)
			fixture.createAppDiscord(testInstance, appA, "app_a_s", true)
			fixture.resealSecrets(testInstance, "app_a_s", map[string]string{})
			return "app_a_t", "app_a_s"
		}},
	}
	for _, testCase := range cases {
		testInstance.Run(testCase.name, func(testInstance *testing.T) {
			fixture, _ := newPendingFixture(testInstance)
			target, source := testCase.setup(testInstance, fixture)
			targetBefore := fixture.store.destinations[target]
			sourceBefore, sourceExists := fixture.store.destinations[source]

			_, err := fixture.service.CopyDestinationURL(context.Background(), target, source)

			if !errors.Is(err, ErrCopySourceUnavailable) {
				testInstance.Fatalf("err = %v, want ErrCopySourceUnavailable", err)
			}
			fixture.requireUnchanged(testInstance, target, targetBefore)
			if sourceExists {
				fixture.requireUnchanged(testInstance, source, sourceBefore)
			}
		})
	}
}

func TestCopyDestinationURLLogsAnUnopenableSourceByNameOnly(testInstance *testing.T) {
	fixture, _ := newPendingFixture(testInstance)
	fixture.createWaiting(testInstance, appA, "app_a_target", TypeDiscord)
	fixture.createAppDiscord(testInstance, appA, "app_a_source", true)
	row := fixture.store.destinations["app_a_source"]
	row.SealedSecrets = []byte("not a sealed blob")
	fixture.store.destinations["app_a_source"] = row

	_, err := fixture.service.CopyDestinationURL(context.Background(), "app_a_target", "app_a_source")

	if !errors.Is(err, ErrCopySourceUnavailable) {
		testInstance.Fatalf("err = %v", err)
	}
	logged := fixture.logs.String()
	if !strings.Contains(logged, "level=ERROR") || !strings.Contains(logged, "app_a_source") {
		testInstance.Fatalf("unopenable source not logged as an error by name: %s", logged)
	}
	if strings.Contains(logged, "not a sealed blob") || strings.Contains(logged, "discord.com") {
		testInstance.Fatalf("log leaked secret material: %s", logged)
	}
}

func TestCopyDestinationURLMissingTargetIsNotFoundEvenWithBadSource(testInstance *testing.T) {
	fixture, _ := newPendingFixture(testInstance)
	fixture.createAppDiscord(testInstance, appA, "app_a_source", true)

	for _, source := range []string{"app_a_source", "ghost"} {
		_, err := fixture.service.CopyDestinationURL(context.Background(), "ghost_target", source)
		if !errors.Is(err, ErrDestinationNotFound) {
			testInstance.Fatalf("source %q: err = %v, want ErrDestinationNotFound", source, err)
		}
	}
}

func TestCopyDestinationURLRefusesOperatorOwnedTargetUnderTheLock(testInstance *testing.T) {
	fixture, _ := newPendingFixture(testInstance)
	if _, err := fixture.service.CreateDestination(context.Background(), DestinationInput{Name: "op_wait", Type: TypeDiscord}); err != nil {
		testInstance.Fatalf("create: %v", err)
	}
	fixture.createAppDiscord(testInstance, appA, "app_a_source", true)
	before := fixture.store.destinations["op_wait"]

	_, err := fixture.service.CopyDestinationURL(context.Background(), "op_wait", "app_a_source")

	if !errors.Is(err, ErrCopySourceUnavailable) {
		testInstance.Fatalf("err = %v, want ErrCopySourceUnavailable", err)
	}
	fixture.requireUnchanged(testInstance, "op_wait", before)
}

func TestCopyDestinationURLRefusesDifferentOwnerAndTypeTargets(testInstance *testing.T) {
	fixture, _ := newPendingFixture(testInstance)
	fixture.createWaiting(testInstance, appB, "app_b_wait", TypeDiscord)
	fixture.createWaiting(testInstance, appA, "app_a_wait_hook", TypeWebhook)
	fixture.createAppDiscord(testInstance, appA, "app_a_source", true)

	for _, target := range []string{"app_b_wait", "app_a_wait_hook"} {
		before := fixture.store.destinations[target]

		_, err := fixture.service.CopyDestinationURL(context.Background(), target, "app_a_source")

		if !errors.Is(err, ErrCopySourceUnavailable) {
			testInstance.Fatalf("target %q: err = %v, want ErrCopySourceUnavailable", target, err)
		}
		fixture.requireUnchanged(testInstance, target, before)
	}
}

func TestCopyDestinationURLTargetFilledBetweenReadAndLockIsAlreadyFilled(testInstance *testing.T) {
	fixture, _ := newPendingFixture(testInstance)
	fixture.createWaiting(testInstance, appA, "app_a_target", TypeDiscord)
	fixture.createAppDiscord(testInstance, appA, "app_a_source", true)
	filled := fixture.store.destinations["app_a_source"]
	racing := &racingStore{fakeStore: fixture.store, beforeUpdate: func() {
		row := fixture.store.destinations["app_a_target"]
		row.SealedSecrets = filled.SealedSecrets
		fixture.store.destinations["app_a_target"] = row
	}}
	service := NewService(racing, fixture.sealer, nil)

	_, err := service.CopyDestinationURL(context.Background(), "app_a_target", "app_a_source")

	if !errors.Is(err, ErrDestinationAlreadyFilled) {
		testInstance.Fatalf("err = %v, want ErrDestinationAlreadyFilled", err)
	}
}

func TestCopyDestinationURLTargetDeletedBetweenReadAndLockIsNotFound(testInstance *testing.T) {
	fixture, _ := newPendingFixture(testInstance)
	fixture.createWaiting(testInstance, appA, "app_a_target", TypeDiscord)
	fixture.createAppDiscord(testInstance, appA, "app_a_source", true)
	racing := &racingStore{fakeStore: fixture.store, beforeUpdate: func() { delete(fixture.store.destinations, "app_a_target") }}
	service := NewService(racing, fixture.sealer, nil)

	_, err := service.CopyDestinationURL(context.Background(), "app_a_target", "app_a_source")

	if !errors.Is(err, ErrDestinationNotFound) {
		testInstance.Fatalf("err = %v, want ErrDestinationNotFound", err)
	}
}

// racingStore runs beforeUpdate just before the row lock, to simulate a concurrent write.
type racingStore struct {
	*fakeStore
	beforeUpdate func()
}

func (store *racingStore) UpdateDestination(
	ctx context.Context, name string, mutate func(StoredDestination) (StoredDestination, error),
) (StoredDestination, int64, error) {
	store.beforeUpdate()
	return store.fakeStore.UpdateDestination(ctx, name, mutate)
}

func TestCopyDestinationURLPropagatesOtherStoreErrors(testInstance *testing.T) {
	storeErr := errors.New("db down")
	for _, failing := range []string{"GetDestination", "UpdateDestination"} {
		fixture, _ := newPendingFixture(testInstance)
		fixture.createWaiting(testInstance, appA, "app_a_target", TypeDiscord)
		fixture.createAppDiscord(testInstance, appA, "app_a_source", true)
		fixture.store.failures = map[string]error{failing: storeErr}

		_, err := fixture.service.CopyDestinationURL(context.Background(), "app_a_target", "app_a_source")

		if !errors.Is(err, storeErr) {
			testInstance.Fatalf("%s failure: err = %v, want the store error as is", failing, err)
		}
	}
}
