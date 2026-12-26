//go:build integration && harness

package integration

// End-to-end tests against a running local acceptance harness stack (make harness-up). They read the
// Cross-phase contract's output block from NOTIFS_HARNESS_OUT and never skip: a missing block fails.
// They do not use the default-URL integration helpers, which hard-code the default stack and key.

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"
)

const (
	harnessOutEnv        = "NOTIFS_HARNESS_OUT"
	harnessAppID         = "apps_dates"
	harnessDeadline      = 30 * time.Second
	harnessPollInterval  = 250 * time.Millisecond
	harnessDeliveredName = "delivered"
	harnessWaitSeconds   = 10
)

var harnessHTTPClient = &http.Client{Timeout: 20 * time.Second}

// harnessBlock holds the output-block keys these tests use.
type harnessBlock struct {
	HubURL          string `json:"hub_url"`
	DakKey          string `json:"dak_key"`
	RecorderURL     string `json:"recorder_url"`
	SinkDiscordBase string `json:"sink_discord_base"`
	SinkWebhookBase string `json:"sink_webhook_base"`
}

type harnessRecord struct {
	Seq     int               `json:"seq"`
	Kind    string            `json:"kind"`
	Path    string            `json:"path"`
	Headers map[string]string `json:"headers"`
	Body    string            `json:"body"`
}

func loadHarnessBlock(testInstance *testing.T) harnessBlock {
	testInstance.Helper()
	path := os.Getenv(harnessOutEnv)
	if path == "" {
		testInstance.Fatalf("%s is unset: run via make harness-test (a harness test never skips)", harnessOutEnv)
	}
	raw, readErr := os.ReadFile(path)
	if readErr != nil {
		testInstance.Fatalf("read %s: %v", path, readErr)
	}
	var block harnessBlock
	if decodeErr := json.Unmarshal(raw, &block); decodeErr != nil {
		testInstance.Fatalf("decode %s: %v", path, decodeErr)
	}
	if block.HubURL == "" || block.DakKey == "" || block.RecorderURL == "" ||
		block.SinkDiscordBase == "" || block.SinkWebhookBase == "" {
		testInstance.Fatalf("%s is missing a required key", path)
	}
	// Start every test from an empty recorder.
	status, _ := harnessDo(testInstance, block, http.MethodDelete, block.RecorderURL+"/records", nil)
	if status != http.StatusNoContent {
		testInstance.Fatalf("DELETE /records status = %d, want 204", status)
	}
	return block
}

func harnessRandomHex(testInstance *testing.T, byteCount int) string {
	testInstance.Helper()
	buffer := make([]byte, byteCount)
	if _, readErr := rand.Read(buffer); readErr != nil {
		testInstance.Fatalf("random: %v", readErr)
	}
	return hex.EncodeToString(buffer)
}

func harnessRandomDigits(testInstance *testing.T, count int) string {
	testInstance.Helper()
	buffer := make([]byte, count)
	if _, readErr := rand.Read(buffer); readErr != nil {
		testInstance.Fatalf("random: %v", readErr)
	}
	digits := make([]byte, count)
	for index, value := range buffer {
		digits[index] = '0' + value%10
	}
	return string(digits)
}

// harnessDo sends one request; the delivery key is attached for any hub URL.
func harnessDo(testInstance *testing.T, block harnessBlock, method, target string, body any) (int, []byte) {
	testInstance.Helper()
	var reader io.Reader
	if body != nil {
		encoded, encodeErr := json.Marshal(body)
		if encodeErr != nil {
			testInstance.Fatalf("encode body: %v", encodeErr)
		}
		reader = bytes.NewReader(encoded)
	}
	request, requestErr := http.NewRequest(method, target, reader)
	if requestErr != nil {
		testInstance.Fatalf("build %s %s: %v", method, target, requestErr)
	}
	if strings.HasPrefix(target, block.HubURL+"/") {
		request.Header.Set("Authorization", "Bearer "+block.DakKey)
	}
	if body != nil {
		request.Header.Set("Content-Type", "application/json")
	}
	response, doErr := harnessHTTPClient.Do(request)
	if doErr != nil {
		testInstance.Fatalf("%s %s: %v", method, target, doErr)
	}
	defer response.Body.Close()
	payload, readErr := io.ReadAll(response.Body)
	if readErr != nil {
		testInstance.Fatalf("read %s %s: %v", method, target, readErr)
	}
	return response.StatusCode, payload
}

func harnessRecords(testInstance *testing.T, block harnessBlock, path string) []harnessRecord {
	testInstance.Helper()
	status, body := harnessDo(testInstance, block, http.MethodGet,
		block.RecorderURL+"/records?path="+url.QueryEscape(path), nil)
	if status != http.StatusOK {
		testInstance.Fatalf("GET /records status = %d (body: %s)", status, body)
	}
	var decoded struct {
		Records []harnessRecord `json:"records"`
	}
	if decodeErr := json.Unmarshal(body, &decoded); decodeErr != nil {
		testInstance.Fatalf("decode records: %v (body: %s)", decodeErr, body)
	}
	return decoded.Records
}

// harnessSubmitAndAwait submits to /v1/messages?wait=10 and polls the message to delivered (30 s).
func harnessSubmitAndAwait(testInstance *testing.T, block harnessBlock, to map[string]any, idempotencyKey, title, text string) {
	testInstance.Helper()
	status, body := harnessDo(testInstance, block, http.MethodPost,
		fmt.Sprintf("%s/v1/messages?wait=%d", block.HubURL, harnessWaitSeconds), map[string]any{
			"app_id":          harnessAppID,
			"to":              to,
			"channel":         "all",
			"idempotency_key": idempotencyKey,
			"payload":         map[string]any{"n": 1},
			"display":         map[string]any{"title": title, "body": text},
		})
	if status != http.StatusAccepted {
		testInstance.Fatalf("POST message status = %d, want 202 (body: %s)", status, body)
	}
	lookup := fmt.Sprintf("%s/v1/messages?app_id=%s&idempotency_key=%s",
		block.HubURL, harnessAppID, url.QueryEscape(idempotencyKey))
	deadline := time.Now().Add(harnessDeadline)
	var last string
	for time.Now().Before(deadline) {
		lookupStatus, lookupBody := harnessDo(testInstance, block, http.MethodGet, lookup, nil)
		if lookupStatus != http.StatusOK {
			testInstance.Fatalf("GET message status = %d (body: %s)", lookupStatus, lookupBody)
		}
		var decoded messageResponse
		if decodeErr := json.Unmarshal(lookupBody, &decoded); decodeErr != nil {
			testInstance.Fatalf("decode message: %v (body: %s)", decodeErr, lookupBody)
		}
		deliveries := decoded.Message.Deliveries
		if len(deliveries) == 1 && deliveries[0].State == harnessDeliveredName {
			return
		}
		last = string(lookupBody)
		time.Sleep(harnessPollInterval)
	}
	testInstance.Fatalf("message %s not delivered within %s (last: %s)", idempotencyKey, harnessDeadline, last)
}

// harnessRegisterPersonal registers a personal destination as the harness app and returns its id.
func harnessRegisterPersonal(testInstance *testing.T, block harnessBlock, email, label, destType string, secrets map[string]string) int64 {
	testInstance.Helper()
	status, body := harnessDo(testInstance, block, http.MethodPost,
		block.HubURL+"/v1/apps/"+harnessAppID+"/personal-destinations", map[string]any{
			"email": email, "label": label, "opt_in": true, "type": destType,
			"config": map[string]any{}, "secrets": secrets,
		})
	if status != http.StatusCreated {
		testInstance.Fatalf("register personal %s status = %d, want 201 (body: %s)", destType, status, body)
	}
	var created personalEnvelopeJSON
	if decodeErr := json.Unmarshal(body, &created); decodeErr != nil {
		testInstance.Fatalf("decode personal destination: %v (body: %s)", decodeErr, body)
	}
	return created.PersonalDestination.ID
}

func TestHarnessDiscordDelivered(testInstance *testing.T) {
	block := loadHarnessBlock(testInstance)
	suffix := harnessRandomHex(testInstance, 6)
	email := "harness-discord-" + suffix + "@example.com"
	digits, token := harnessRandomDigits(testInstance, 18), harnessRandomHex(testInstance, 12)
	path := "/api/webhooks/" + digits + "/" + token
	id := harnessRegisterPersonal(testInstance, block, email, "harness discord", "discord",
		map[string]string{"webhook_url": block.SinkDiscordBase + path})

	title, text := "Harness title "+suffix, "Harness body "+suffix
	harnessSubmitAndAwait(testInstance, block,
		map[string]any{"recipient": email, "via": "personal", "personal_destination_ids": []int64{id}},
		"harness-"+suffix, title, text)

	records := harnessRecords(testInstance, block, path)
	if len(records) != 1 {
		testInstance.Fatalf("records for %s = %d, want 1", path, len(records))
	}
	var posted struct {
		Content string `json:"content"`
	}
	if decodeErr := json.Unmarshal([]byte(records[0].Body), &posted); decodeErr != nil {
		testInstance.Fatalf("decode recorded body: %v (body: %s)", decodeErr, records[0].Body)
	}
	if want := "**" + title + "**\n" + text; posted.Content != want {
		testInstance.Fatalf("recorded content = %q, want %q", posted.Content, want)
	}
}

func TestHarnessWebhookDelivered(testInstance *testing.T) {
	block := loadHarnessBlock(testInstance)
	suffix := harnessRandomHex(testInstance, 6)
	email := "harness-webhook-" + suffix + "@example.com"
	path := "/hook/" + harnessRandomHex(testInstance, 10)
	signing := "harness-signing-secret-" + harnessRandomHex(testInstance, 12)
	id := harnessRegisterPersonal(testInstance, block, email, "harness webhook", "webhook",
		map[string]string{"url": block.SinkWebhookBase + path, "signing_secret": signing})

	idempotencyKey := "harness-" + suffix
	harnessSubmitAndAwait(testInstance, block,
		map[string]any{"recipient": email, "via": "personal", "personal_destination_ids": []int64{id}},
		idempotencyKey, "Harness webhook "+suffix, "body "+suffix)

	records := harnessRecords(testInstance, block, path)
	if len(records) != 1 {
		testInstance.Fatalf("records for %s = %d, want 1", path, len(records))
	}
	if signature := records[0].Headers["X-Delivery-Signature"]; !strings.HasPrefix(signature, "v1=") {
		testInstance.Fatalf("X-Delivery-Signature = %q, want a v1= prefix (headers: %v)", signature, records[0].Headers)
	}
	var posted struct {
		IdempotencyKey string `json:"idempotency_key"`
	}
	if decodeErr := json.Unmarshal([]byte(records[0].Body), &posted); decodeErr != nil {
		testInstance.Fatalf("decode recorded body: %v (body: %s)", decodeErr, records[0].Body)
	}
	if posted.IdempotencyKey != idempotencyKey {
		testInstance.Fatalf("recorded idempotency_key = %q, want %q (body: %s)",
			posted.IdempotencyKey, idempotencyKey, records[0].Body)
	}
}

// TestHarnessRegistryDiscordDelivered covers the registry-side URLChecker and Discord host policy wiring.
func TestHarnessRegistryDiscordDelivered(testInstance *testing.T) {
	block := loadHarnessBlock(testInstance)
	suffix := harnessRandomHex(testInstance, 6)
	// An app-scoped destination name must start with the app id and an underscore.
	name := harnessAppID + "_harness_" + suffix
	digits, token := harnessRandomDigits(testInstance, 18), harnessRandomHex(testInstance, 12)
	path := "/api/webhooks/" + digits + "/" + token

	status, body := harnessDo(testInstance, block, http.MethodPost,
		block.HubURL+"/v1/apps/"+harnessAppID+"/destinations", map[string]any{
			"name": name, "type": "discord", "kind": "business",
			"secrets": map[string]string{"webhook_url": block.SinkDiscordBase + path},
		})
	if status != http.StatusCreated {
		testInstance.Fatalf("create registry destination status = %d, want 201 (body: %s)", status, body)
	}

	harnessSubmitAndAwait(testInstance, block, map[string]any{"destination": name},
		"harness-"+suffix, "Registry title "+suffix, "Registry body "+suffix)

	if records := harnessRecords(testInstance, block, path); len(records) != 1 {
		testInstance.Fatalf("records for %s = %d, want 1", path, len(records))
	}
}
