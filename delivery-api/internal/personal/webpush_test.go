package personal

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"testing"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/urlfingerprint"
)

const (
	webpushEndpoint = "https://fcm.googleapis.com/fcm/send/fixture-token-0001"
	webpushP256DH   = "BFFcPW6545a5BNP-yn9U_c0MwemXvzddylFa0KbDtANfRTa-OlDzGPv5pUdZAqIhUCvvDVfgjFOyzApW8X2fk1Q"
	webpushAuth     = "AAECAwQFBgcICQoLDA0ODw"
)

// fakeTypeSupport is a TypeSupport whose answer for webpush is scripted.
type fakeTypeSupport struct{ webpush bool }

func (support *fakeTypeSupport) Supports(destinationType string) bool {
	switch destinationType {
	case TypeDiscord, TypeWebhook:
		return true
	case TypeWebpush:
		return support.webpush
	default:
		return false
	}
}

func testFingerprintKey(testInstance *testing.T) urlfingerprint.Key {
	testInstance.Helper()
	key, keyErr := urlfingerprint.ParseHexKey(sharedURLTestKey)
	if keyErr != nil {
		testInstance.Fatalf("ParseHexKey: %v", keyErr)
	}
	return key
}

func webpushSecretsMap() map[string]string {
	return map[string]string{"endpoint": webpushEndpoint, "p256dh": webpushP256DH, "auth": webpushAuth}
}

func newWebpushFixture(testInstance *testing.T, wired bool) (*fixture, *fakeTypeSupport) {
	testInstance.Helper()
	sealer := testSealer(testInstance)
	store := newFakeStore(sealer)
	checker := &stubChecker{}
	support := &fakeTypeSupport{webpush: wired}
	service := NewService(store, sealer, slog.New(slog.NewTextHandler(io.Discard, nil)),
		WithURLChecker(checker), WithTypeSupport(support))
	return &fixture{service: service, store: store, checker: checker}, support
}

func (fix *fixture) createWebpush(testInstance *testing.T) AppView {
	testInstance.Helper()
	view, createErr := fix.service.Create(context.Background(), appA, CreateInput{
		Person: PersonRef{Email: aliceEmail}, Label: "iPhone", Type: TypeWebpush,
		Config: map[string]string{"device": "iPhone"}, Secrets: webpushSecretsMap(),
	})
	if createErr != nil {
		testInstance.Fatalf("Create webpush: %v", createErr)
	}
	return view
}

func TestTypeSupportedDefaultsDenyWebpushAndUnknown(testInstance *testing.T) {
	service := NewService(newFakeStore(testSealer(testInstance)), testSealer(testInstance), nil)
	for destinationType, want := range map[string]bool{
		TypeDiscord: true, TypeWebhook: true, TypeWebpush: false, "ntfy": false, "sms": false, "": false,
	} {
		if got := service.typeSupported(destinationType); got != want {
			testInstance.Errorf("typeSupported(%q) = %v, want %v", destinationType, got, want)
		}
	}
}

func TestURLSecretKeyWebpush(testInstance *testing.T) {
	if got := urlSecretKey(TypeWebpush); got != "endpoint" {
		testInstance.Fatalf("urlSecretKey(webpush) = %q, want endpoint", got)
	}
}

func TestWebpushCreateUnwiredIsUnavailableBeforeAnyOtherCheck(testInstance *testing.T) {
	fix, _ := newWebpushFixture(testInstance, false)
	_, createErr := fix.service.Create(context.Background(), appA, CreateInput{
		Person: PersonRef{Email: aliceEmail}, Label: "", Type: TypeWebpush,
		Secrets: map[string]string{"endpoint": "http://10.0.0.5/x"},
	})
	if !errors.Is(createErr, ErrTypeUnavailable) {
		testInstance.Fatalf("err = %v, want ErrTypeUnavailable", createErr)
	}
	if len(fix.store.rows) != 0 || fix.checker.calls != 0 {
		testInstance.Fatalf("rows=%d checker calls=%d: nothing may happen", len(fix.store.rows), fix.checker.calls)
	}
}

func TestWebpushCreateWiredBadHostIsValidationError(testInstance *testing.T) {
	fix, _ := newWebpushFixture(testInstance, true)
	fix.checker.err = &ValidationError{Message: "invalid secrets.endpoint"}
	_, createErr := fix.service.Create(context.Background(), appA, CreateInput{
		Person: PersonRef{Email: aliceEmail}, Label: "iPhone", Type: TypeWebpush, Secrets: webpushSecretsMap(),
	})
	if got := validationMessage(createErr); got != "invalid secrets.endpoint" {
		testInstance.Fatalf("err = %v, want invalid secrets.endpoint", createErr)
	}
	if fix.checker.calls != 1 || len(fix.store.rows) != 0 {
		testInstance.Fatalf("checker calls=%d rows=%d", fix.checker.calls, len(fix.store.rows))
	}
}

func TestWebpushCreateWiredSucceedsWithMaskedSecrets(testInstance *testing.T) {
	fix, _ := newWebpushFixture(testInstance, true)
	view := fix.createWebpush(testInstance)
	want := map[string]string{"endpoint": "https://fcm.googleapis.com/****", "p256dh": "****", "auth": "****"}
	if len(view.Secrets) != len(want) {
		testInstance.Fatalf("secrets = %v, want %v", view.Secrets, want)
	}
	for key, value := range want {
		if view.Secrets[key] != value {
			testInstance.Fatalf("secrets[%s] = %q, want %q", key, view.Secrets[key], value)
		}
	}
	if !view.Enabled || !view.OptedIn || fix.checker.calls != 1 {
		testInstance.Fatalf("view = %+v, checker calls = %d", view, fix.checker.calls)
	}
}

func TestBuildAppViewEnabledIsStoredAndWired(testInstance *testing.T) {
	for _, wired := range []bool{true, false} {
		for _, stored := range []bool{true, false} {
			fix, support := newWebpushFixture(testInstance, true)
			created := fix.createWebpush(testInstance)
			fix.store.rows[created.ID].Enabled = stored
			support.webpush = wired
			views := lookupViews(testInstance, fix, appA, aliceEmail)
			if got, want := views[0].Enabled, stored && wired; got != want {
				testInstance.Errorf("stored=%v wired=%v: app Enabled = %v, want %v", stored, wired, got, want)
			}
			admin, _, adminErr := fix.service.AdminList(context.Background(), "")
			if adminErr != nil {
				testInstance.Fatalf("AdminList: %v", adminErr)
			}
			if admin[0].Enabled != stored {
				testInstance.Errorf("stored=%v wired=%v: admin Enabled = %v, want stored flag", stored, wired, admin[0].Enabled)
			}
		}
	}
}

func lookupViews(testInstance *testing.T, fix *fixture, appID, email string) []AppView {
	testInstance.Helper()
	_, views, lookupErr := fix.service.Lookup(context.Background(), appID, PersonRef{Email: email})
	if lookupErr != nil {
		testInstance.Fatalf("Lookup: %v", lookupErr)
	}
	return views
}

func TestDiscordAndWebhookStayEnabledWithNoTypeSupportOption(testInstance *testing.T) {
	fix := newFixture(testInstance)
	view := fix.create(testInstance, aliceEmail)
	if !view.Enabled {
		testInstance.Fatalf("discord view Enabled = false with no option")
	}
	webhook, createErr := fix.service.Create(context.Background(), appA, CreateInput{
		Person: PersonRef{Email: aliceEmail}, Label: "hook", Type: TypeWebhook,
		Secrets: map[string]string{"url": webhookURL, "signing_secret": signingSecret},
	})
	if createErr != nil {
		testInstance.Fatalf("Create webhook: %v", createErr)
	}
	if !webhook.Enabled {
		testInstance.Fatalf("webhook view Enabled = false with no option")
	}
}

func TestWebpushOptInSingleApp(testInstance *testing.T) {
	fix, _ := newWebpushFixture(testInstance, true)
	created := fix.createWebpush(testInstance)
	_, otherErr := fix.service.OptIn(context.Background(), appB, created.ID, PersonRef{Email: aliceEmail})
	if !errors.Is(otherErr, ErrSingleAppType) {
		testInstance.Fatalf("other app opt-in err = %v, want ErrSingleAppType", otherErr)
	}
	if fix.store.optIns[created.ID][appB] {
		testInstance.Fatalf("other app must not be opted in")
	}
	if _, registrarErr := fix.service.OptIn(context.Background(), appA, created.ID, PersonRef{Email: aliceEmail}); registrarErr != nil {
		testInstance.Fatalf("registrar opt-in: %v", registrarErr)
	}
}

func TestDiscordOptInByOtherAppStillWorks(testInstance *testing.T) {
	fix := newFixture(testInstance)
	created := fix.create(testInstance, aliceEmail)
	if _, optErr := fix.service.OptIn(context.Background(), appB, created.ID, PersonRef{Email: aliceEmail}); optErr != nil {
		testInstance.Fatalf("OptIn: %v", optErr)
	}
}

func TestSharedURLEntriesSkipsWebpushBeforeOpeningSecrets(testInstance *testing.T) {
	sealer := testSealer(testInstance)
	store := newFakeStore(sealer)
	key := testFingerprintKey(testInstance)
	service := NewService(store, sealer, slog.New(slog.NewTextHandler(io.Discard, nil)),
		WithURLChecker(&stubChecker{}), WithTypeSupport(&fakeTypeSupport{webpush: true}), WithURLFingerprintKey(key))
	fix := &fixture{service: service, store: store}
	fix.create(testInstance, aliceEmail)
	webpush := fix.createWebpush(testInstance)
	// Corrupt the webpush row's sealed secrets: opening it would fail the whole call.
	store.rows[webpush.ID].SealedSecrets = []byte("not sealed")

	entries, entriesErr := service.SharedURLEntries(context.Background())
	if entriesErr != nil {
		testInstance.Fatalf("SharedURLEntries: %v", entriesErr)
	}
	if len(entries) != 1 {
		testInstance.Fatalf("entries = %d, want 1 (the discord row only)", len(entries))
	}
}

func TestWebpushUpdateUnwired(testInstance *testing.T) {
	patches := map[string]Patch{
		"label":   {Label: stringPointer("new")},
		"enabled": {Enabled: boolPointer(false)},
		"secrets": {Secrets: map[string]string{"auth": webpushAuth}},
		"config":  {Config: map[string]string{"device": "other"}},
	}
	for name, patch := range patches {
		testInstance.Run(name, func(testInstance *testing.T) {
			fix, support := newWebpushFixture(testInstance, true)
			created := fix.createWebpush(testInstance)
			support.webpush = false
			_, updateErr := fix.service.Update(context.Background(), appA, created.ID, PersonRef{Email: aliceEmail}, patch)
			if !errors.Is(updateErr, ErrTypeUnavailable) {
				testInstance.Fatalf("err = %v, want ErrTypeUnavailable", updateErr)
			}
		})
	}
}

func TestWebpushUpdateUnwiredPrecedenceAndDeleteOptOut(testInstance *testing.T) {
	fix, support := newWebpushFixture(testInstance, true)
	created := fix.createWebpush(testInstance)
	support.webpush = false
	patch := Patch{Label: stringPointer("new")}

	if _, err := fix.service.Update(context.Background(), appA, 999, PersonRef{Email: aliceEmail}, patch); !errors.Is(err, ErrNotFound) {
		testInstance.Errorf("unknown id err = %v, want ErrNotFound", err)
	}
	if _, err := fix.service.Update(context.Background(), appA, created.ID, PersonRef{Email: bobEmail}, patch); !errors.Is(err, ErrNotFound) {
		testInstance.Errorf("other person err = %v, want ErrNotFound", err)
	}
	if _, err := fix.service.Update(context.Background(), appB, created.ID, PersonRef{Email: aliceEmail}, patch); !errors.Is(err, ErrManagedByOtherApp) {
		testInstance.Errorf("other app err = %v, want ErrManagedByOtherApp", err)
	}

	// An operator-disabled row gets the 422, not the checkEnable 409.
	if _, err := fix.service.AdminSetEnabled(context.Background(), created.ID, false, "bad"); err != nil {
		testInstance.Fatalf("AdminSetEnabled: %v", err)
	}
	enable := Patch{Enabled: boolPointer(true)}
	if _, err := fix.service.Update(context.Background(), appA, created.ID, PersonRef{Email: aliceEmail}, enable); !errors.Is(err, ErrTypeUnavailable) {
		testInstance.Errorf("operator-disabled err = %v, want ErrTypeUnavailable", err)
	}

	if _, _, err := fix.service.OptOut(context.Background(), appA, created.ID, PersonRef{Email: aliceEmail}); err != nil {
		testInstance.Errorf("OptOut unwired: %v", err)
	}
	if err := fix.service.Delete(context.Background(), appA, created.ID, PersonRef{Email: aliceEmail}); err != nil {
		testInstance.Errorf("Delete unwired: %v", err)
	}
}

func TestWebpushUpdateWiredBadEndpointLeavesRowUnchanged(testInstance *testing.T) {
	fix, _ := newWebpushFixture(testInstance, true)
	created := fix.createWebpush(testInstance)
	updatesBefore := fix.store.updates
	fix.checker.err = &ValidationError{Message: "invalid secrets.endpoint"}
	_, updateErr := fix.service.Update(context.Background(), appA, created.ID, PersonRef{Email: aliceEmail},
		Patch{Secrets: map[string]string{"endpoint": "https://fcm.googleapis.com/fcm/send/other"}})
	if got := validationMessage(updateErr); got != "invalid secrets.endpoint" {
		testInstance.Fatalf("err = %v, want invalid secrets.endpoint", updateErr)
	}
	if fix.store.updates != updatesBefore {
		testInstance.Fatalf("the stored row was written")
	}
	secrets, openErr := OpenSecrets(fix.store.sealer, created.ID, fix.store.rows[created.ID].SealedSecrets)
	if openErr != nil || secrets["endpoint"] != webpushEndpoint {
		testInstance.Fatalf("stored endpoint changed: %v %v", secrets["endpoint"], openErr)
	}
}
