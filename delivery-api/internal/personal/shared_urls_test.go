package personal

import (
	"bytes"
	"context"
	"fmt"
	"log/slog"
	"strings"
	"testing"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/urlfingerprint"
)

const sharedURLTestKey = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff"

type sharedFixture struct {
	service *Service
	store   *fakeStore
	logs    *bytes.Buffer
	key     urlfingerprint.Key
}

func newSharedFixture(testInstance *testing.T, withKey bool) *sharedFixture {
	testInstance.Helper()
	key, keyErr := urlfingerprint.ParseHexKey(sharedURLTestKey)
	if keyErr != nil {
		testInstance.Fatalf("ParseHexKey: %v", keyErr)
	}
	sealer := testSealer(testInstance)
	store := newFakeStore(sealer)
	logs := &bytes.Buffer{}
	options := []Option{WithURLChecker(&stubChecker{})}
	if withKey {
		options = append(options, WithURLFingerprintKey(key))
	}
	service := NewService(store, sealer, slog.New(slog.NewTextHandler(logs, nil)), options...)
	return &sharedFixture{service: service, store: store, logs: logs, key: key}
}

func (fix *sharedFixture) create(testInstance *testing.T, destinationType, label, secretKey, rawURL string) AppView {
	testInstance.Helper()
	secrets := map[string]string{secretKey: rawURL}
	if destinationType == TypeWebhook {
		secrets["signing_secret"] = signingSecret
	}
	view, createErr := fix.service.Create(context.Background(), appA, CreateInput{
		Person: PersonRef{Email: aliceEmail}, Label: label, Type: destinationType, Secrets: secrets,
	})
	if createErr != nil {
		testInstance.Fatalf("Create: %v", createErr)
	}
	return view
}

func TestSharedURLEntriesDiscordAndWebhook(testInstance *testing.T) {
	fix := newSharedFixture(testInstance, true)
	discord := fix.create(testInstance, TypeDiscord, "Phone", "webhook_url", discordURL)
	webhook := fix.create(testInstance, TypeWebhook, "Hook", "url", webhookURL)
	entries, entriesErr := fix.service.SharedURLEntries(context.Background())
	if entriesErr != nil {
		testInstance.Fatalf("SharedURLEntries: %v", entriesErr)
	}
	want := []registry.SharedURLEntry{
		{Digest: fix.key.Digest(discordURL), Name: "Phone", Source: registry.SharedSourcePersonal, Enabled: true, ID: discord.ID},
		{Digest: fix.key.Digest(webhookURL), Name: "Hook", Source: registry.SharedSourcePersonal, Enabled: true, ID: webhook.ID},
	}
	if len(entries) != len(want) {
		testInstance.Fatalf("got %d entries, want %d", len(entries), len(want))
	}
	for index := range want {
		if entries[index] != want[index] {
			testInstance.Fatalf("entry %d = %+v, want %+v", index, entries[index], want[index])
		}
	}
}

func TestSharedURLEntriesReturnsDisabledRows(testInstance *testing.T) {
	fix := newSharedFixture(testInstance, true)
	created := fix.create(testInstance, TypeDiscord, "Phone", "webhook_url", discordURL)
	fix.store.rows[created.ID].Enabled = false
	entries, entriesErr := fix.service.SharedURLEntries(context.Background())
	if entriesErr != nil || len(entries) != 1 || entries[0].Enabled {
		testInstance.Fatalf("entries = %+v, err = %v; want one entry with Enabled false", entries, entriesErr)
	}
}

func TestSharedURLEntriesUnopenableRowFailsWithIDNotURL(testInstance *testing.T) {
	fix := newSharedFixture(testInstance, true)
	fix.create(testInstance, TypeDiscord, "Phone", "webhook_url", discordURL)
	broken := fix.create(testInstance, TypeDiscord, "Other", "webhook_url", otherDiscord)
	fix.store.rows[broken.ID].SealedSecrets = []byte("not a sealed value")
	_, entriesErr := fix.service.SharedURLEntries(context.Background())
	if entriesErr == nil {
		testInstance.Fatal("expected an error for an unopenable row")
	}
	assertNamesIDOnly(testInstance, entriesErr.Error()+fix.logs.String(), broken.ID)
}

func TestSharedURLEntriesRowWithoutURLFailsWithIDNotURL(testInstance *testing.T) {
	fix := newSharedFixture(testInstance, true)
	created := fix.create(testInstance, TypeDiscord, "Phone", "webhook_url", discordURL)
	sealed, sealErr := SealSecrets(fix.store.sealer, created.ID, map[string]string{"webhook_url": ""})
	if sealErr != nil {
		testInstance.Fatalf("SealSecrets: %v", sealErr)
	}
	fix.store.rows[created.ID].SealedSecrets = sealed
	_, entriesErr := fix.service.SharedURLEntries(context.Background())
	if entriesErr == nil {
		testInstance.Fatal("expected an error for a row without a URL")
	}
	assertNamesIDOnly(testInstance, entriesErr.Error()+fix.logs.String(), created.ID)
}

func TestSharedURLEntriesWithoutKeyFails(testInstance *testing.T) {
	fix := newSharedFixture(testInstance, false)
	fix.create(testInstance, TypeDiscord, "Phone", "webhook_url", discordURL)
	if _, entriesErr := fix.service.SharedURLEntries(context.Background()); entriesErr == nil {
		testInstance.Fatal("expected an error without a fingerprint key")
	}
}

func TestSharedURLEntriesLogsCountOnly(testInstance *testing.T) {
	const rowCount = 3
	fix := newSharedFixture(testInstance, true)
	urls := []string{discordURL, otherDiscord, "https://discord.com/api/webhooks/789/ghi"}
	for index := range rowCount {
		fix.create(testInstance, TypeDiscord, fmt.Sprintf("Label %d", index), "webhook_url", urls[index])
	}
	fix.logs.Reset()
	if _, entriesErr := fix.service.SharedURLEntries(context.Background()); entriesErr != nil {
		testInstance.Fatalf("SharedURLEntries: %v", entriesErr)
	}
	lines := strings.Split(strings.TrimSpace(fix.logs.String()), "\n")
	if len(lines) != 1 || !strings.Contains(lines[0], "level=INFO") || !strings.Contains(lines[0], fmt.Sprintf("count=%d", rowCount)) {
		testInstance.Fatalf("log output = %q, want exactly one INFO line with count=%d", fix.logs.String(), rowCount)
	}
	for _, rawURL := range urls {
		if strings.Contains(fix.logs.String(), rawURL) {
			testInstance.Fatalf("log output holds a plaintext URL: %q", fix.logs.String())
		}
	}
	if strings.Contains(lines[0], "id=") || strings.Contains(lines[0], "Label ") {
		testInstance.Fatalf("log line names a row id or label: %q", lines[0])
	}
}

func TestSharedURLEntriesSeesMoreThanTheAdminListCap(testInstance *testing.T) {
	fix := newSharedFixture(testInstance, true)
	const rowCount = AdminListLimit + 1
	for index := range rowCount {
		fix.create(testInstance, TypeDiscord, fmt.Sprintf("Row %d", index), "webhook_url",
			fmt.Sprintf("https://discord.com/api/webhooks/%d/abc", index))
	}
	entries, entriesErr := fix.service.SharedURLEntries(context.Background())
	if entriesErr != nil || len(entries) != rowCount {
		testInstance.Fatalf("SharedURLEntries = (%d entries, %v), want %d", len(entries), entriesErr, rowCount)
	}
}

func assertNamesIDOnly(testInstance *testing.T, text string, id int64) {
	testInstance.Helper()
	if !strings.Contains(text, fmt.Sprintf("personal destination %d ", id)) &&
		!strings.Contains(text, fmt.Sprintf("id=%d ", id)) {
		testInstance.Fatalf("output does not name row id %d: %q", id, text)
	}
	for _, rawURL := range []string{discordURL, otherDiscord, webhookURL} {
		if strings.Contains(text, rawURL) {
			testInstance.Fatalf("output holds a plaintext URL: %q", text)
		}
	}
}
