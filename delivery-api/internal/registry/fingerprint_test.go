package registry

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log/slog"
	"reflect"
	"regexp"
	"strings"
	"testing"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/urlfingerprint"
)

const testFingerprintKeyHex = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

var fingerprintPattern = regexp.MustCompile(`^[0-9a-f]{8}$`)

func testFingerprintKey(testInstance *testing.T) urlfingerprint.Key {
	testInstance.Helper()
	key, parseErr := urlfingerprint.ParseHexKey(testFingerprintKeyHex)
	if parseErr != nil {
		testInstance.Fatalf("ParseHexKey: %v", parseErr)
	}
	return key
}

// fakeSharedSource is a SharedURLSource that counts its calls.
type fakeSharedSource struct {
	entries []SharedURLEntry
	err     error
	calls   int
}

func (source *fakeSharedSource) SharedURLEntries(context.Context) ([]SharedURLEntry, error) {
	source.calls++
	return source.entries, source.err
}

// withSource installs a shared source on the fixture's service.
func (fixture serviceFixture) withSource(source SharedURLSource) {
	fixture.service.sharedSource = source
}

func (fixture serviceFixture) createOperatorDiscord(testInstance *testing.T, name, url string) {
	testInstance.Helper()
	_, createErr := fixture.service.CreateDestination(context.Background(), DestinationInput{
		Name: name, Type: TypeDiscord, Secrets: map[string]string{"webhook_url": url},
	})
	if createErr != nil {
		testInstance.Fatalf("create %q: %v", name, createErr)
	}
}

func (fixture serviceFixture) listByName(testInstance *testing.T) map[string]AdminDestinationView {
	testInstance.Helper()
	views, listErr := fixture.service.ListDestinations(context.Background())
	if listErr != nil {
		testInstance.Fatalf("ListDestinations: %v", listErr)
	}
	byName := map[string]AdminDestinationView{}
	for _, view := range views {
		byName[view.Name] = view
	}
	return byName
}

func (fixture serviceFixture) digestOf(url string) urlfingerprint.Digest {
	return fixture.service.fingerprintKey.Digest(url)
}

func TestListDestinationsSharedWithGroupsEqualURLs(testInstance *testing.T) {
	fixture := newServiceFixture(testInstance)
	fixture.withSource(&fakeSharedSource{})
	fixture.createOperatorDiscord(testInstance, "b_discord", testDiscordURL)
	fixture.createOperatorDiscord(testInstance, "a_discord", testDiscordURL)
	fixture.createOperatorDiscord(testInstance, "c_discord", testDiscordURL)
	fixture.createOperatorDiscord(testInstance, "d_other", copyTestDiscordURLTwo)
	fixture.createWebhook(testInstance, "hook")
	off := false
	if _, disableErr := fixture.service.UpdateDestination(context.Background(), "c_discord",
		DestinationPatch{Enabled: &off}); disableErr != nil {
		testInstance.Fatalf("disable: %v", disableErr)
	}

	rows := fixture.listByName(testInstance)

	want := []SharedDestination{
		{Name: "a_discord", Source: SharedSourceDestination, Enabled: true},
		{Name: "c_discord", Source: SharedSourceDestination, Enabled: false},
	}
	if got := rows["b_discord"].SharedWith; !reflect.DeepEqual(got, want) {
		testInstance.Fatalf("b_discord shared_with = %+v, want %+v", got, want)
	}
	for _, name := range []string{"a_discord", "b_discord", "c_discord", "d_other", "hook"} {
		if rows[name].Fingerprint == nil || !fingerprintPattern.MatchString(*rows[name].Fingerprint) {
			testInstance.Fatalf("%s fingerprint = %v", name, rows[name].Fingerprint)
		}
	}
	if *rows["a_discord"].Fingerprint != *rows["b_discord"].Fingerprint ||
		*rows["a_discord"].Fingerprint == *rows["d_other"].Fingerprint {
		testInstance.Fatalf("fingerprints do not follow the URL")
	}
	for _, name := range []string{"d_other", "hook"} {
		if rows[name].SharedWith == nil || len(rows[name].SharedWith) != 0 {
			testInstance.Fatalf("%s shared_with = %#v, want empty non-nil", name, rows[name].SharedWith)
		}
	}
}

func TestListDestinationsSameHostDifferentPathDoesNotMatch(testInstance *testing.T) {
	fixture := newServiceFixture(testInstance)
	fixture.withSource(&fakeSharedSource{})
	fixture.createOperatorDiscord(testInstance, "one", testDiscordURL)
	fixture.createWebhook(testInstance, "two")

	rows := fixture.listByName(testInstance)

	if *rows["one"].Fingerprint == *rows["two"].Fingerprint || len(rows["one"].SharedWith) != 0 {
		testInstance.Fatalf("same host rows matched: %+v %+v", rows["one"], rows["two"])
	}
}

func TestListDestinationsNullFingerprintRows(testInstance *testing.T) {
	fixture := newServiceFixture(testInstance)
	fixture.withSource(&fakeSharedSource{})
	ctx := context.Background()
	if _, pendingErr := fixture.service.CreateAppDestination(ctx, appA, DestinationInput{Name: "app_a_pending", Type: TypeDiscord}); pendingErr != nil {
		testInstance.Fatalf("create pending: %v", pendingErr)
	}
	if _, ntfyErr := fixture.service.CreateDestination(ctx, DestinationInput{
		Name: "ntfy_row", Type: TypeNtfy, Config: map[string]string{"topic": "alerts"},
	}); ntfyErr != nil {
		testInstance.Fatalf("create ntfy: %v", ntfyErr)
	}
	fixture.createOperatorDiscord(testInstance, "broken", testDiscordURL)
	broken := fixture.store.destinations["broken"]
	broken.SealedSecrets = []byte("not a sealed blob")
	fixture.store.destinations["broken"] = broken

	rows := fixture.listByName(testInstance)

	for _, name := range []string{"app_a_pending", "ntfy_row", "broken"} {
		if rows[name].Fingerprint != nil || rows[name].SharedWith != nil {
			testInstance.Fatalf("%s = fingerprint %v shared_with %#v, want null/null", name,
				rows[name].Fingerprint, rows[name].SharedWith)
		}
	}
}

func TestListDestinationsSharedWithPersonalEntries(testInstance *testing.T) {
	fixture := newServiceFixture(testInstance)
	match := fixture.digestOf(testDiscordURL)
	source := &fakeSharedSource{entries: []SharedURLEntry{
		{Digest: match, Name: "Zoe", Source: SharedSourcePersonal, Enabled: true, ID: 9},
		{Digest: match, Name: "Ann", Source: SharedSourcePersonal, Enabled: false, ID: 7},
		{Digest: match, Name: "Ann", Source: SharedSourcePersonal, Enabled: true, ID: 3},
		{Digest: fixture.digestOf(copyTestDiscordURLTwo), Name: "Other", Source: SharedSourcePersonal, Enabled: true, ID: 1},
	}}
	fixture.withSource(source)
	fixture.createOperatorDiscord(testInstance, "z_discord", testDiscordURL)
	fixture.createOperatorDiscord(testInstance, "m_discord", testDiscordURL)

	rows := fixture.listByName(testInstance)

	want := []SharedDestination{
		{Name: "z_discord", Source: SharedSourceDestination, Enabled: true},
		{Name: "Ann", Source: SharedSourcePersonal, Enabled: true},
		{Name: "Ann", Source: SharedSourcePersonal, Enabled: false},
		{Name: "Zoe", Source: SharedSourcePersonal, Enabled: true},
	}
	if got := rows["m_discord"].SharedWith; !reflect.DeepEqual(got, want) {
		testInstance.Fatalf("shared_with = %+v, want %+v", got, want)
	}
	if source.calls != 1 {
		testInstance.Fatalf("source called %d times, want 1", source.calls)
	}
}

func TestListDestinationsSourceErrorNullsSharedWith(testInstance *testing.T) {
	fixture := newServiceFixture(testInstance)
	source := &fakeSharedSource{err: errors.New("boom")}
	fixture.withSource(source)
	fixture.createOperatorDiscord(testInstance, "one", testDiscordURL)
	fixture.createOperatorDiscord(testInstance, "two", testDiscordURL)

	rows := fixture.listByName(testInstance)

	for name, row := range rows {
		if row.SharedWith != nil || row.Fingerprint == nil {
			testInstance.Fatalf("%s = %+v, want fingerprint kept and shared_with null", name, row)
		}
	}
	logs := fixture.logs.String()
	if source.calls != 1 || strings.Count(logs, "shared url lookup failed") != 1 || strings.Contains(logs, testDiscordURL) {
		testInstance.Fatalf("logs = %s", logs)
	}
}

func TestListDestinationsNoSourceNullsSharedWith(testInstance *testing.T) {
	fixture := newServiceFixture(testInstance)
	fixture.createOperatorDiscord(testInstance, "one", testDiscordURL)

	row := fixture.listByName(testInstance)["one"]

	if row.SharedWith != nil || row.Fingerprint == nil {
		testInstance.Fatalf("row = %+v", row)
	}
}

func TestNoKeyMeansNoFingerprintsAndNoSuggestions(testInstance *testing.T) {
	fixture := newServiceFixture(testInstance)
	source := &fakeSharedSource{}
	fixture.service = NewService(fixture.store, fixture.sealer, slog.New(slog.NewTextHandler(fixture.logs, nil)),
		WithSharedURLSource(source), WithURLChecker(&stubURLChecker{store: fixture.store}))
	fixture.createOperatorDiscord(testInstance, "one", testDiscordURL)
	fixture.createWaiting(testInstance, appA, "app_a_target", TypeDiscord)
	fixture.createAppDiscord(testInstance, appA, "app_a_source", true)

	rows := fixture.listByName(testInstance)
	suggestions, suggestErr := fixture.service.URLSuggestions(context.Background(), "app_a_target")

	if rows["one"].Fingerprint != nil || rows["one"].SharedWith != nil {
		testInstance.Fatalf("row = %+v", rows["one"])
	}
	if suggestErr != nil || len(suggestions) != 0 {
		testInstance.Fatalf("suggestions = %+v, err %v", suggestions, suggestErr)
	}
}

func TestSingleRowAdminViewsCarryFingerprintAndNullSharedWith(testInstance *testing.T) {
	fixture := newServiceFixture(testInstance)
	fixture.withSource(&fakeSharedSource{})
	ctx := context.Background()
	created, createErr := fixture.service.CreateDestination(ctx, DestinationInput{
		Name: "hook", Type: TypeWebhook,
		Secrets: map[string]string{"url": testWebhookURL, "signing_secret": testSigningSecret},
	})
	if createErr != nil {
		testInstance.Fatalf("create: %v", createErr)
	}
	got, getErr := fixture.service.GetDestination(ctx, "hook")
	if getErr != nil {
		testInstance.Fatalf("get: %v", getErr)
	}
	off := false
	patched, patchErr := fixture.service.UpdateDestination(ctx, "hook", DestinationPatch{Enabled: &off})
	if patchErr != nil {
		testInstance.Fatalf("patch: %v", patchErr)
	}
	rotated, _, rotateErr := fixture.service.RotateWebhookSecret(ctx, "hook", 1)
	if rotateErr != nil {
		testInstance.Fatalf("rotate: %v", rotateErr)
	}
	fallback := fixture.service.adminViewOf(ctx, fixture.store.destinations["hook"], ParkedSummary{})

	for label, view := range map[string]AdminDestinationView{
		"create": created, "get": got, "patch": patched, "rotate": rotated, "fallback": fallback,
	} {
		if view.Fingerprint == nil || !fingerprintPattern.MatchString(*view.Fingerprint) || view.SharedWith != nil {
			testInstance.Fatalf("%s view = fingerprint %v shared_with %#v", label, view.Fingerprint, view.SharedWith)
		}
	}
}

func TestAdminJSONHasNoPlaintextURLOrLongDigest(testInstance *testing.T) {
	fixture := newServiceFixture(testInstance)
	fixture.withSource(&fakeSharedSource{})
	fixture.createOperatorDiscord(testInstance, "one", testDiscordURL)
	fixture.createOperatorDiscord(testInstance, "two", testDiscordURL)

	views, listErr := fixture.service.ListDestinations(context.Background())
	if listErr != nil {
		testInstance.Fatalf("list: %v", listErr)
	}
	body, marshalErr := json.Marshal(views)
	if marshalErr != nil {
		testInstance.Fatalf("marshal: %v", marshalErr)
	}

	digest := fixture.digestOf(testDiscordURL)
	full := hex.EncodeToString(digest[:])
	for label, text := range map[string]string{"json": string(body), "logs": fixture.logs.String()} {
		if strings.Contains(text, testDiscordURL) || strings.Contains(text, testFingerprintKeyHex) ||
			strings.Contains(text, full[:9]) {
			testInstance.Fatalf("%s leaks a URL, key or long digest", label)
		}
	}
	if !strings.Contains(string(body), `"fingerprint":"`+digest.Display()+`"`) {
		testInstance.Fatalf("json lacks the fingerprint: %s", body)
	}
}

func TestURLSuggestionsCarryTheFingerprint(testInstance *testing.T) {
	fixture, _ := newPendingFixture(testInstance)
	fixture.createWaiting(testInstance, appA, "app_a_target", TypeDiscord)
	fixture.createAppDiscord(testInstance, appA, "app_a_one", true)
	fixture.createAppDiscord(testInstance, appA, "app_a_two", true)
	fixture.createAppRow(testInstance, appA, "app_a_zzz", TypeDiscord,
		map[string]string{"webhook_url": copyTestDiscordURLTwo}, true)

	suggestions, suggestErr := fixture.service.URLSuggestions(context.Background(), "app_a_target")

	if suggestErr != nil || len(suggestions) != 3 {
		testInstance.Fatalf("suggestions = %+v, err %v", suggestions, suggestErr)
	}
	if !fingerprintPattern.MatchString(suggestions[0].Fingerprint) || suggestions[0].Fingerprint != suggestions[1].Fingerprint ||
		suggestions[2].Fingerprint == suggestions[0].Fingerprint {
		testInstance.Fatalf("fingerprints = %q %q %q", suggestions[0].Fingerprint, suggestions[1].Fingerprint,
			suggestions[2].Fingerprint)
	}
}
