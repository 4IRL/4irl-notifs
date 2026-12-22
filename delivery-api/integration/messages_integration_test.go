//go:build integration

package integration

// End-to-end test of the /v1/messages and /v1/admin/deliveries API against the
// live compose stack: the real built binary, its in-process worker and its
// SSRF-guarded production transport (no test knob can reach it). The
// destination's URL points at a loopback port, which the guard must refuse, so
// the whole submit -> queue -> worker -> sink -> transport -> dead-letter ->
// replay path runs without any external receiver.

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
)

const (
	messagesPath = "/v1/messages"
	// blockedWebhookURL is a loopback address: the production transport refuses to dial it.
	blockedWebhookURL = "https://127.0.0.1:9/hook"
	messageAppID      = "itest"
	// submitWaitSeconds is the server's maximum ?wait, so a loaded host cannot make the first attempt
	// outlast the wait and fail the dead-letter assertion.
	submitWaitSeconds   = 10
	replayPollTimeout   = 15 * time.Second
	replayPollInterval  = 250 * time.Millisecond
	deadStateName       = "dead"
	blockedAddressState = "blocked_address"
	blockedOutcome      = "blocked"
)

// mintGate lets one publisher mint through apiResponse at a time. publisher.MaxInFlightMints is a
// process-wide cap of 2 on the server, so parallel tests must not mint all at once; one slot stays
// free for a mint that bypasses the gate.
var mintGate = make(chan struct{}, 1)

// cleanupKeyPattern guards the SQL cleanup below against interpolating anything
// but the test's own generated idempotency key.
var cleanupKeyPattern = regexp.MustCompile(`^it-[0-9a-f]{16}$`)

// deliveryJSON, messageJSON and the response wrappers mirror the API's JSON.
type deliveryJSON struct {
	ID           int64   `json:"id"`
	Destination  string  `json:"destination"`
	State        string  `json:"state"`
	DeadReason   *string `json:"dead_reason"`
	AttemptCount int     `json:"attempt_count"`
	// NextAttemptAt is null unless the delivery is pending.
	NextAttemptAt *string `json:"next_attempt_at"`
}

type messageJSON struct {
	MessageID   string         `json:"message_id"`
	AppID       string         `json:"app_id"`
	Status      string         `json:"status"`
	DeliverAt   *string        `json:"deliver_at"`
	CancelledAt *string        `json:"cancelled_at"`
	Deliveries  []deliveryJSON `json:"deliveries"`
}

type submitResponse struct {
	Message   messageJSON `json:"message"`
	Duplicate bool        `json:"duplicate"`
	Replaced  bool        `json:"replaced"`
}

type messageResponse struct {
	Message messageJSON `json:"message"`
}

// adminDeliveryJSON is the operator delivery view: the app-facing fields plus the
// parent message's identity, the destination type and the row timestamps.
type adminDeliveryJSON struct {
	deliveryJSON
	MessageID       string `json:"message_id"`
	AppID           string `json:"app_id"`
	Channel         string `json:"channel"`
	DestinationType string `json:"destination_type"`
	TargetKind      string `json:"target_kind"`
	CreatedAt       string `json:"created_at"`
	UpdatedAt       string `json:"updated_at"`
}

type deliveriesResponse struct {
	Deliveries []adminDeliveryJSON `json:"deliveries"`
}

type deliveryResponse struct {
	Delivery adminDeliveryJSON `json:"delivery"`
}

type attemptJSON struct {
	AttemptNumber   int     `json:"attempt_number"`
	Outcome         string  `json:"outcome"`
	StatusCode      *int    `json:"status_code"`
	ResponseSnippet *string `json:"response_snippet"`
}

type attemptsResponse struct {
	Attempts []attemptJSON `json:"attempts"`
}

// apiRequest sends one request to an absolute API path (query string included)
// with an optional JSON body and returns the status code and raw body. A request to an
// app-facing path (/v1/messages, the heartbeat pings) is authenticated as the app the
// request itself names, with a delivery key obtained through the dev token exchange (see
// app_key_integration_test.go); every other path is sent with no Authorization header.
func apiRequest(testInstance *testing.T, method, path string, body any) (int, []byte) {
	testInstance.Helper()
	authorization := ""
	if isAppFacingPath(path) {
		authorization = bearer(appKeyFor(testInstance, assertedAppID(path, body)))
	}
	return apiRequestWithAuthorization(testInstance, authorization, method, path, body)
}

// apiRequestWithAuthorization is apiRequest with the Authorization header chosen by the
// caller, sent exactly as given (omitted when empty), for tests of the key check itself.
func apiRequestWithAuthorization(
	testInstance *testing.T, authorization, method, path string, body any,
) (int, []byte) {
	testInstance.Helper()
	status, _, responseBody := apiResponse(testInstance, authorization, method, path, body)
	return status, responseBody
}

// apiResponse is apiRequestWithAuthorization that also returns the response headers. A body
// that is a []byte is sent as is (to send malformed or oversized JSON).
func apiResponse(
	testInstance *testing.T, authorization, method, path string, body any,
) (int, http.Header, []byte) {
	testInstance.Helper()
	var requestBody io.Reader
	if raw, isRaw := body.([]byte); isRaw {
		requestBody = bytes.NewReader(raw)
	} else if body != nil {
		encoded, marshalErr := json.Marshal(body)
		if marshalErr != nil {
			testInstance.Fatalf("encoding %s %s body: %v", method, path, marshalErr)
		}
		requestBody = bytes.NewReader(encoded)
	}
	request, requestErr := http.NewRequestWithContext(context.Background(), method, deliveryURL()+path, requestBody)
	if requestErr != nil {
		testInstance.Fatalf("building %s %s request: %v", method, path, requestErr)
	}
	if body != nil {
		request.Header.Set("Content-Type", "application/json")
	}
	if method == http.MethodPost && strings.HasSuffix(path, "/ntfy-publisher") {
		// The server allows 2 mints in flight process-wide and answers 503 beyond that, so parallel
		// tests take turns here. The tests that fire concurrent mints on purpose do not use this path.
		mintGate <- struct{}{}
		defer func() { <-mintGate }()
	}
	if authorization != "" {
		request.Header.Set("Authorization", authorization)
	}
	// The wait=5 submit holds the connection for up to five seconds, so the shared admin
	// client (5 s) is too tight; give it explicit headroom.
	client := &http.Client{Timeout: httpRequestTimeout + submitWaitSeconds*time.Second}
	response, doErr := client.Do(request)
	if doErr != nil {
		testInstance.Fatalf("%s %s: %v", method, path, doErr)
	}
	defer func() {
		if closeErr := response.Body.Close(); closeErr != nil {
			testInstance.Errorf("closing %s %s body: %v", method, path, closeErr)
		}
	}()
	responseBody, readErr := io.ReadAll(response.Body)
	if readErr != nil {
		testInstance.Fatalf("reading %s %s body: %v", method, path, readErr)
	}
	return response.StatusCode, response.Header, responseBody
}

func decodeBody(testInstance *testing.T, label string, body []byte, target any) {
	testInstance.Helper()
	if decodeErr := json.Unmarshal(body, target); decodeErr != nil {
		testInstance.Fatalf("%s: decoding %q: %v", label, body, decodeErr)
	}
}

// createDestination creates a destination through the admin API and registers
// its cleanup.
func createDestination(testInstance *testing.T, name string, input map[string]any) {
	testInstance.Helper()
	input["name"] = name
	status, body := adminRequest(testInstance, http.MethodPost, "/destinations", input)
	if status == http.StatusCreated {
		cleanupDestination(testInstance, name)
	}
	requireStatus(testInstance, "POST destination "+name, status, http.StatusCreated, body)
}

// createRoute creates an app "*" route for channel to destinationName and
// registers its cleanup.
func createRoute(testInstance *testing.T, channel, destinationName string) {
	testInstance.Helper()
	status, body := adminRequest(testInstance, http.MethodPost, "/routes", map[string]any{
		"app_pattern":     "*",
		"channel_pattern": channel,
		"destinations":    []string{destinationName},
	})
	requireStatus(testInstance, "POST route "+channel, status, http.StatusCreated, body)
	var decoded routeEnvelope
	decodeBody(testInstance, "created route", body, &decoded)
	cleanupRoute(testInstance, decoded.Route.ID)
}

// registerMessageCleanup deletes the message the test submits as appID under
// idempotencyKey (its deliveries and attempts cascade). Keyed by the
// test-generated key rather than the response's id, so it still cleans up when
// the submit response is lost after the server committed. It is registered
// before the destination and route cleanups, so (LIFO) it runs after them.
func registerMessageCleanup(testInstance *testing.T, appID, idempotencyKey string) {
	testInstance.Helper()
	testInstance.Cleanup(func() {
		if !cleanupKeyPattern.MatchString(idempotencyKey) {
			testInstance.Errorf("cleanup: refusing to delete messages for malformed key %q", idempotencyKey)
			return
		}
		psql(testInstance, fmt.Sprintf(
			"delete from messages where app_id = '%s' and idempotency_key = '%s'", appID, idempotencyKey))
	})
}

// submitBody builds a submit as the shared default app. Tests that may run in parallel use
// submitBodyAs with a private app id instead, because the shared app's key is unbound by the first
// test that finishes.
func submitBody(channel, idempotencyKey string) map[string]any {
	return submitBodyAs(messageAppID, channel, idempotencyKey)
}

func submitBodyAs(appID, channel, idempotencyKey string) map[string]any {
	return map[string]any{
		"app_id":          appID,
		"channel":         channel,
		"idempotency_key": idempotencyKey,
		"payload":         map[string]any{"n": 1},
	}
}

func getMessage(testInstance *testing.T, appID, messageID string) messageJSON {
	testInstance.Helper()
	status, body := apiRequest(testInstance, http.MethodGet,
		fmt.Sprintf("%s/%s?app_id=%s", messagesPath, messageID, appID), nil)
	requireStatus(testInstance, "GET message", status, http.StatusOK, body)
	var decoded messageResponse
	decodeBody(testInstance, "GET message", body, &decoded)
	return decoded.Message
}

// Serial: it finds its delivery in the global dead-deliveries list (GET /v1/admin/deliveries?state=dead&limit=200, no app
// filter), which parallel tests would flood with their own dead rows.
func TestMessagesBlockedAddressReplayAndRejections(testInstance *testing.T) {
	waitForReady(testInstance)

	suffix := randomSuffix(testInstance)
	appID := "itmsg_" + suffix
	channel := "it_" + suffix
	idempotencyKey := "it-" + suffix
	destinationName := "itest_" + suffix
	registerMessageCleanup(testInstance, appID, idempotencyKey)
	createDestination(testInstance, destinationName, map[string]any{
		"type": registry.TypeWebhook,
		"secrets": map[string]string{
			"url":            blockedWebhookURL,
			"signing_secret": ("sign" + suffix + "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx")[:signingSecretLength],
		},
	})
	createRoute(testInstance, channel, destinationName)

	// Submit and wait for the first attempt: the production transport refuses the
	// loopback address, so the delivery dead-letters as blocked_address.
	status, body := apiRequest(testInstance, http.MethodPost,
		fmt.Sprintf("%s?wait=%d", messagesPath, submitWaitSeconds), submitBodyAs(appID, channel, idempotencyKey))
	requireStatus(testInstance, "POST message", status, http.StatusAccepted, body)
	var submitted submitResponse
	decodeBody(testInstance, "POST message", body, &submitted)
	messageID := submitted.Message.MessageID
	if submitted.Duplicate {
		testInstance.Fatal("first submit reported duplicate: true")
	}
	if len(submitted.Message.Deliveries) != 1 {
		testInstance.Fatalf("deliveries = %d, want 1 (body: %s)", len(submitted.Message.Deliveries), body)
	}
	delivery := submitted.Message.Deliveries[0]
	if delivery.State != deadStateName || delivery.DeadReason == nil || *delivery.DeadReason != blockedAddressState ||
		delivery.AttemptCount != 1 || delivery.Destination != destinationName {
		testInstance.Fatalf("delivery after wait = %+v, want dead/%s after 1 attempt to %s",
			delivery, blockedAddressState, destinationName)
	}
	if submitted.Message.Status != deadStateName {
		testInstance.Fatalf("message status = %q, want %q", submitted.Message.Status, deadStateName)
	}

	// The same key is a duplicate of the same message.
	status, body = apiRequest(testInstance, http.MethodPost, messagesPath, submitBodyAs(appID, channel, idempotencyKey))
	requireStatus(testInstance, "POST duplicate message", status, http.StatusAccepted, body)
	var duplicate submitResponse
	decodeBody(testInstance, "POST duplicate message", body, &duplicate)
	if !duplicate.Duplicate || duplicate.Message.MessageID != messageID {
		testInstance.Fatalf("re-submit = (duplicate %v, id %q), want (true, %q)",
			duplicate.Duplicate, duplicate.Message.MessageID, messageID)
	}

	// Lookups: by idempotency key, and by id (which requires the calling app_id).
	status, body = apiRequest(testInstance, http.MethodGet,
		fmt.Sprintf("%s?app_id=%s&idempotency_key=%s", messagesPath, appID, idempotencyKey), nil)
	requireStatus(testInstance, "GET message by key", status, http.StatusOK, body)
	var byKey messageResponse
	decodeBody(testInstance, "GET message by key", body, &byKey)
	if byKey.Message.MessageID != messageID {
		testInstance.Fatalf("lookup by key id = %q, want %q", byKey.Message.MessageID, messageID)
	}
	status, body = apiRequest(testInstance, http.MethodGet, fmt.Sprintf("%s/%s", messagesPath, messageID), nil)
	requireStatus(testInstance, "GET message without app_id", status, http.StatusBadRequest, body)
	status, body = apiRequest(testInstance, http.MethodGet,
		fmt.Sprintf("%s/%s?app_id=someotherapp", messagesPath, messageID), nil)
	requireStatus(testInstance, "GET message as another app", status, http.StatusNotFound, body)

	// The operator dead-letter list includes the delivery.
	status, body = apiRequest(testInstance, http.MethodGet, "/v1/admin/deliveries?state=dead&limit=200", nil)
	requireStatus(testInstance, "GET dead deliveries", status, http.StatusOK, body)
	var dead deliveriesResponse
	decodeBody(testInstance, "GET dead deliveries", body, &dead)
	listed, found := findAdminDelivery(dead.Deliveries, delivery.ID)
	if !found {
		testInstance.Fatalf("dead-letter list does not include delivery %d (body: %s)", delivery.ID, body)
	}
	requireAdminFields(testInstance, "dead list", appID, listed, messageID, destinationName)

	// The delivery log shows a blocked attempt and stores no response snippet.
	attemptsPath := fmt.Sprintf("/v1/admin/deliveries/%d/attempts", delivery.ID)
	status, body = apiRequest(testInstance, http.MethodGet, attemptsPath, nil)
	requireStatus(testInstance, "GET attempts", status, http.StatusOK, body)
	var attempts attemptsResponse
	decodeBody(testInstance, "GET attempts", body, &attempts)
	if len(attempts.Attempts) != 1 || attempts.Attempts[0].Outcome != blockedOutcome ||
		attempts.Attempts[0].ResponseSnippet != nil || attempts.Attempts[0].StatusCode != nil {
		testInstance.Fatalf("attempts = %s, want one blocked attempt with null status and snippet", body)
	}

	// Replay: the delivery is requeued, retried by the worker and dead-letters again.
	status, body = apiRequest(testInstance, http.MethodPost,
		fmt.Sprintf("/v1/admin/deliveries/%d/replay", delivery.ID), nil)
	requireStatus(testInstance, "POST replay", status, http.StatusOK, body)
	var replayed deliveryResponse
	decodeBody(testInstance, "POST replay", body, &replayed)
	if replayed.Delivery.ID != delivery.ID {
		testInstance.Fatalf("replayed delivery id = %d, want %d", replayed.Delivery.ID, delivery.ID)
	}
	if replayed.Delivery.State != "pending" {
		testInstance.Fatalf("replayed delivery state = %q, want pending", replayed.Delivery.State)
	}
	requireAdminFields(testInstance, "replay", appID, replayed.Delivery, messageID, destinationName)
	waitForSecondAttempt(testInstance, appID, messageID, delivery.ID)

	status, body = apiRequest(testInstance, http.MethodGet, attemptsPath, nil)
	requireStatus(testInstance, "GET attempts after replay", status, http.StatusOK, body)
	var afterReplay attemptsResponse
	decodeBody(testInstance, "GET attempts after replay", body, &afterReplay)
	if len(afterReplay.Attempts) != 2 || afterReplay.Attempts[0].AttemptNumber != 1 ||
		afterReplay.Attempts[1].AttemptNumber != 2 || afterReplay.Attempts[1].Outcome != blockedOutcome {
		testInstance.Fatalf("attempts after replay = %s, want attempt numbers 1 and 2, both blocked", body)
	}

	// A replay of a delivery that does not exist is a 404.
	status, body = apiRequest(testInstance, http.MethodPost,
		fmt.Sprintf("/v1/admin/deliveries/%d/replay", delivery.ID+1_000_000_000), nil)
	requireStatus(testInstance, "POST replay of an absent delivery", status, http.StatusNotFound, body)

	assertSubmitRejections(testInstance, appID, channel)
}

// waitForSecondAttempt polls until the replayed delivery is dead again with two
// attempts logged.
func waitForSecondAttempt(testInstance *testing.T, appID, messageID string, deliveryID int64) {
	testInstance.Helper()
	deadline := time.Now().Add(replayPollTimeout)
	var last deliveryJSON
	for time.Now().Before(deadline) {
		for _, candidate := range getMessage(testInstance, appID, messageID).Deliveries {
			if candidate.ID == deliveryID {
				last = candidate
			}
		}
		if last.State == deadStateName && last.AttemptCount == 2 {
			return
		}
		time.Sleep(replayPollInterval)
	}
	testInstance.Fatalf("replayed delivery never dead-lettered again after 2 attempts; last = %+v", last)
}

func findAdminDelivery(deliveries []adminDeliveryJSON, deliveryID int64) (adminDeliveryJSON, bool) {
	for _, candidate := range deliveries {
		if candidate.ID == deliveryID {
			return candidate, true
		}
	}
	return adminDeliveryJSON{}, false
}

// requireAdminFields asserts the enriched operator fields of a webhook delivery
// of the test's own message.
func requireAdminFields(testInstance *testing.T, label, appID string, view adminDeliveryJSON, messageID, destinationName string) {
	testInstance.Helper()
	if view.MessageID != messageID || view.AppID != appID || view.DestinationType != registry.TypeWebhook ||
		view.Destination != destinationName || view.Channel == "" {
		testInstance.Fatalf("%s: admin fields = %+v, want message %s, app %s, type %s, destination %s and a channel",
			label, view, messageID, appID, registry.TypeWebhook, destinationName)
	}
	for field, value := range map[string]string{"created_at": view.CreatedAt, "updated_at": view.UpdatedAt} {
		if _, parseErr := time.Parse(time.RFC3339, value); parseErr != nil {
			testInstance.Fatalf("%s: %s = %q is not RFC3339: %v", label, field, value, parseErr)
		}
	}
}

// assertSubmitRejections covers the submit-time refusals: an invalid recipient, a channel
// with no route and a destination whose type has no sink yet. None stores a message.
func assertSubmitRejections(testInstance *testing.T, appID, routedChannel string) {
	testInstance.Helper()

	recipientBody := submitBodyAs(appID, routedChannel, "it-recipient-"+randomSuffix(testInstance))
	recipientBody["to"] = map[string]string{"recipient": "not-an-email"}
	status, body := apiRequest(testInstance, http.MethodPost, messagesPath, recipientBody)
	requireStatus(testInstance, "POST message with an invalid recipient", status, http.StatusBadRequest, body)
	requireErrorMessage(testInstance, "POST message with an invalid recipient", body,
		"to.recipient must be an email or person_hash")

	emptyViaBody := submitBodyAs(appID, routedChannel, "it-empty-via-"+randomSuffix(testInstance))
	emptyViaBody["to"] = map[string]any{"recipient": "someone@example.com", "via": ""}
	status, body = apiRequest(testInstance, http.MethodPost, messagesPath, emptyViaBody)
	requireStatus(testInstance, "POST message with an empty to.via", status, http.StatusBadRequest, body)
	requireErrorMessage(testInstance, "POST message with an empty to.via", body, "invalid to.via")

	badViaBody := submitBodyAs(appID, routedChannel, "it-bad-via-"+randomSuffix(testInstance))
	badViaBody["to"] = map[string]any{"recipient": "someone@example.com", "via": "sms"}
	status, body = apiRequest(testInstance, http.MethodPost, messagesPath, badViaBody)
	requireStatus(testInstance, "POST message with an unknown to.via", status, http.StatusBadRequest, body)
	requireErrorMessage(testInstance, "POST message with an unknown to.via", body, "invalid to.via")

	missingIDsBody := submitBodyAs(appID, routedChannel, "it-missing-ids-"+randomSuffix(testInstance))
	missingIDsBody["to"] = map[string]any{"recipient": "someone@example.com", "via": "personal"}
	status, body = apiRequest(testInstance, http.MethodPost, messagesPath, missingIDsBody)
	requireStatus(testInstance, "POST via=personal without ids", status, http.StatusBadRequest, body)
	requireErrorMessage(testInstance, "POST via=personal without ids", body,
		"to.personal_destination_ids required for to.via")

	ntfySuffix := randomSuffix(testInstance)
	ntfyChannel := "it_" + ntfySuffix
	ntfyName := "itest_" + ntfySuffix
	createDestination(testInstance, ntfyName, map[string]any{
		"type":   registry.TypeNtfy,
		"config": map[string]string{"topic": "itest_" + ntfySuffix},
	})
	createRoute(testInstance, ntfyChannel, ntfyName)
	status, body = apiRequest(testInstance, http.MethodPost, messagesPath,
		submitBodyAs(appID, ntfyChannel, "it-ntfy-"+randomSuffix(testInstance)))
	// ntfy is a supported type, so a message without display text is refused by
	// validation (400) before any destination is resolved. The 422 "destination type not
	// yet supported" refusal needs a service without the type; it is pinned by
	// TestPipelineRefusesADestinationTypeWithNoSinkAt422 in internal/dispatch.
	requireStatus(testInstance, "POST message without display to an ntfy destination", status, http.StatusBadRequest, body)
	requireErrorMessage(testInstance, "POST message without display to an ntfy destination", body,
		"display.title or display.body is required for ntfy and discord destinations")
}

// TestUnroutedSubmitIsRefusedWhenHoldOff pins the flag-off refusal of an app-key message that
// matches no route (a flag-on stack holds it instead; see TestHoldUnroutedSubmitIsAcceptedAsUnrouted).
func TestUnroutedSubmitIsRefusedWhenHoldOff(testInstance *testing.T) {
	requireHoldOffStack(testInstance)
	unroutedChannel := "it_" + randomSuffix(testInstance)
	status, body := apiRequest(testInstance, http.MethodPost, messagesPath,
		submitBody(unroutedChannel, "it-unrouted-"+randomSuffix(testInstance)))
	requireStatus(testInstance, "POST message with no route", status, http.StatusUnprocessableEntity, body)
	requireErrorMessage(testInstance, "POST message with no route", body, "no destination matched")
}
