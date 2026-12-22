//go:build integration

package integration

// End-to-end tests of app broadcast against the live compose stack: an app's dak_ key posts
// to.broadcast, delivery-api publishes once to the ntfy topic {app_id}-broadcast with the app's
// sealed publisher token, and every subscriber of that app (and nobody else) can read it. Each test
// owns fresh app ids from newPublisherApp because the 10/hour cap has no env override and the CI
// default pass shares one stack.

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"strconv"
	"testing"
	"time"
)

const (
	broadcastDestination = "@broadcast"
	broadcastTargetKind  = "broadcast"
	broadcastHourlyCap   = 10
	// broadcastReplayDeadReason is a dead_reason the table CHECK accepts.
	broadcastReplayDeadReason = "terminal_status"
	broadcastScheduledHorizon = 24 * time.Hour
)

func broadcastTopic(appID string) string { return appID + "-broadcast" }

func broadcastBody(appID, idempotencyKey, title string) map[string]any {
	return map[string]any{
		"app_id":          appID,
		"to":              map[string]any{"broadcast": true},
		"channel":         sinkChannel,
		"idempotency_key": idempotencyKey,
		"payload":         map[string]any{"n": 1},
		"display":         map[string]any{"title": title, "body": sinkMessageBody},
	}
}

// mintPublisherFor mints the app's sealed ntfy publisher through its own key.
func mintPublisherFor(testInstance *testing.T, appID, key string) {
	testInstance.Helper()
	status, _, body := mintJSON(testInstance, key, appID, map[string]any{})
	requireStatus(testInstance, "mint publisher", status, http.StatusOK, body)
}

func broadcastRowCount(testInstance *testing.T, appID string) string {
	testInstance.Helper()
	return psql(testInstance, fmt.Sprintf("select count(*) from app_broadcasts where app_id = '%s'", appID))
}

func messageRowCount(testInstance *testing.T, appID string) string {
	testInstance.Helper()
	return psql(testInstance, fmt.Sprintf("select count(*) from messages where app_id = '%s'", appID))
}

// ntfyTopicStatus returns the HTTP status of a token's poll of a topic.
func ntfyTopicStatus(testInstance *testing.T, topic, token string) int {
	testInstance.Helper()
	request, requestErr := http.NewRequestWithContext(
		context.Background(), http.MethodGet, ntfyBaseURL()+"/"+topic+"/json?poll=1&since=all", nil)
	if requestErr != nil {
		testInstance.Fatalf("building ntfy read request: %v", requestErr)
	}
	setNtfyVisitor(testInstance, request)
	request.Header.Set("Authorization", "Bearer "+token)
	response, doErr := sinkHTTPClient.Do(request)
	if doErr != nil {
		testInstance.Fatalf("reading ntfy topic %s: %v", topic, doErr)
	}
	if closeErr := response.Body.Close(); closeErr != nil {
		testInstance.Errorf("closing ntfy read body: %v", closeErr)
	}
	return response.StatusCode
}

// postBroadcast submits an immediate broadcast with ?wait and requires 202.
func postBroadcast(testInstance *testing.T, appID, idempotencyKey, title string) submitResponse {
	testInstance.Helper()
	status, body := apiRequest(testInstance, http.MethodPost,
		fmt.Sprintf("%s?wait=%d", messagesPath, submitWaitSeconds), broadcastBody(appID, idempotencyKey, title))
	requireStatus(testInstance, "POST broadcast", status, http.StatusAccepted, body)
	var submitted submitResponse
	decodeBody(testInstance, "POST broadcast", body, &submitted)
	return submitted
}

func requireBroadcastDelivered(testInstance *testing.T, submitted submitResponse) deliveryJSON {
	testInstance.Helper()
	if len(submitted.Message.Deliveries) != 1 {
		testInstance.Fatalf("deliveries = %+v, want exactly one", submitted.Message.Deliveries)
	}
	delivery := submitted.Message.Deliveries[0]
	if delivery.Destination != broadcastDestination || delivery.State != sinkDeliveredState {
		testInstance.Fatalf("delivery = %+v, want %s in state %s", delivery, broadcastDestination, sinkDeliveredState)
	}
	return delivery
}

// Serial: its ntfy publishes come from delivery-api, whose per-IP ntfy request bucket 429s when many run together.
func TestBroadcastReachesOnlyTheAppsSubscribers(testInstance *testing.T) {
	appA, keyA := newPublisherApp(testInstance)
	appB, keyB := newPublisherApp(testInstance)
	suffix := randomSuffix(testInstance)
	subscriberOne := provisionSubscriber(testInstance, appA, keyA, "it-bc1-"+suffix+"@example.com")
	subscriberTwo := provisionSubscriber(testInstance, appA, keyA, "it-bc2-"+suffix+"@example.com")
	subscriberOther := provisionSubscriber(testInstance, appB, keyB, "it-bc3-"+suffix+"@example.com")
	mintPublisherFor(testInstance, appA, keyA)

	title := "broadcast-it-" + suffix
	submitted := postBroadcast(testInstance, appA, "it-bc-"+suffix, title)
	requireBroadcastDelivered(testInstance, submitted)

	requireTitleOnTopic(testInstance, broadcastTopic(appA), subscriberOne.Token, title)
	requireTitleOnTopic(testInstance, broadcastTopic(appA), subscriberTwo.Token, title)
	if status := ntfyTopicStatus(testInstance, broadcastTopic(appA), subscriberOther.Token); status != http.StatusForbidden {
		testInstance.Fatalf("app B subscriber read of %s status = %d, want 403", broadcastTopic(appA), status)
	}
	if count := broadcastRowCount(testInstance, appA); count != "1" {
		testInstance.Fatalf("app_broadcasts rows = %s, want 1", count)
	}
}

func TestBroadcastRejections(testInstance *testing.T) {
	testInstance.Parallel()
	appID, key := newPublisherApp(testInstance)
	otherApp, _ := newPublisherApp(testInstance)
	suffix := randomSuffix(testInstance)

	// No publisher: fail closed with 422 and nothing stored.
	status, body := apiRequest(testInstance, http.MethodPost, messagesPath, broadcastBody(appID, "it-nopub-"+suffix, "t"))
	requireStatus(testInstance, "broadcast without publisher", status, http.StatusUnprocessableEntity, body)
	requireErrorMessage(testInstance, "broadcast without publisher", body, "app has no ntfy publisher")
	if count := messageRowCount(testInstance, appID); count != "0" {
		testInstance.Fatalf("messages after refused broadcast = %s, want 0", count)
	}
	if count := broadcastRowCount(testInstance, appID); count != "0" {
		testInstance.Fatalf("app_broadcasts after refused broadcast = %s, want 0", count)
	}

	mintPublisherFor(testInstance, appID, key)

	// Missing display.
	noDisplay := broadcastBody(appID, "it-nodisp-"+suffix, "t")
	delete(noDisplay, "display")
	status, body = apiRequest(testInstance, http.MethodPost, messagesPath, noDisplay)
	requireStatus(testInstance, "broadcast without display", status, http.StatusBadRequest, body)

	// Combinations with another target.
	combinations := map[string]map[string]any{
		"recipient":   {"broadcast": true, "recipient": "someone@example.com"},
		"destination": {"broadcast": true, "destination": "anywhere"},
		"via":         {"broadcast": true, "via": "ntfy"},
	}
	for name, target := range combinations {
		envelope := broadcastBody(appID, "it-combo-"+name+"-"+suffix, "t")
		envelope["to"] = target
		status, body = apiRequest(testInstance, http.MethodPost, messagesPath, envelope)
		requireStatus(testInstance, "broadcast combined with "+name, status, http.StatusBadRequest, body)
	}

	// A body app_id that does not match the key is 403.
	status, _, body = apiResponse(testInstance, bearer(key), http.MethodPost, messagesPath,
		broadcastBody(otherApp, "it-mismatch-"+suffix, "t"))
	requireStatus(testInstance, "broadcast with mismatched app_id", status, http.StatusForbidden, body)

	if count := messageRowCount(testInstance, appID); count != "0" {
		testInstance.Fatalf("messages after refused broadcasts = %s, want 0", count)
	}
	if count := messageRowCount(testInstance, otherApp); count != "0" {
		testInstance.Fatalf("messages of the other app after refused broadcasts = %s, want 0", count)
	}
}

// Serial: its ntfy publishes come from delivery-api, whose per-IP ntfy request bucket 429s when many run together.
func TestBroadcastCapIs10PerHour(testInstance *testing.T) {
	appID, key := newPublisherApp(testInstance)
	otherApp, otherKey := newPublisherApp(testInstance)
	mintPublisherFor(testInstance, appID, key)
	mintPublisherFor(testInstance, otherApp, otherKey)
	suffix := randomSuffix(testInstance)

	for index := range broadcastHourlyCap {
		postBroadcast(testInstance, appID, fmt.Sprintf("it-cap-%d-%s", index, suffix), "cap "+strconv.Itoa(index))
	}

	status, headers, body := apiResponse(testInstance, bearer(key), http.MethodPost, messagesPath,
		broadcastBody(appID, "it-cap-over-"+suffix, "over"))
	requireStatus(testInstance, "11th broadcast", status, http.StatusTooManyRequests, body)
	requireErrorMessage(testInstance, "11th broadcast", body, "broadcast rate limit exceeded")
	if seconds, parseErr := strconv.Atoi(headers.Get("Retry-After")); parseErr != nil || seconds <= 0 {
		testInstance.Fatalf("Retry-After = %q, want a positive integer", headers.Get("Retry-After"))
	}
	if count := broadcastRowCount(testInstance, appID); count != strconv.Itoa(broadcastHourlyCap) {
		testInstance.Fatalf("app_broadcasts rows = %s, want %d", count, broadcastHourlyCap)
	}

	// Replaying the first key at the cap is a duplicate, not a new broadcast.
	status, body = apiRequest(testInstance, http.MethodPost, messagesPath,
		broadcastBody(appID, "it-cap-0-"+suffix, "cap 0"))
	requireStatus(testInstance, "replay of key #1 at the cap", status, http.StatusAccepted, body)
	var duplicate submitResponse
	decodeBody(testInstance, "replay of key #1 at the cap", body, &duplicate)
	if !duplicate.Duplicate {
		testInstance.Fatalf("replay at the cap = %s, want duplicate: true", body)
	}
	if count := broadcastRowCount(testInstance, appID); count != strconv.Itoa(broadcastHourlyCap) {
		testInstance.Fatalf("app_broadcasts after the duplicate = %s, want %d", count, broadcastHourlyCap)
	}

	// Another app is unaffected.
	postBroadcast(testInstance, otherApp, "it-cap-other-"+suffix, "other app")
}

// Serial: its ntfy publishes come from delivery-api, whose per-IP ntfy request bucket 429s when many run together.
func TestBroadcastScheduledLifecycle(testInstance *testing.T) {
	appID, key := newPublisherApp(testInstance)
	mintPublisherFor(testInstance, appID, key)
	suffix := randomSuffix(testInstance)
	idempotencyKey := "it-sched-" + suffix
	deliverAt := future(broadcastScheduledHorizon)

	scheduled := broadcastBody(appID, idempotencyKey, "first")
	scheduled["deliver_at"] = deliverAt
	status, body := apiRequest(testInstance, http.MethodPost, messagesPath, scheduled)
	requireStatus(testInstance, "POST scheduled broadcast", status, http.StatusAccepted, body)
	var created submitResponse
	decodeBody(testInstance, "POST scheduled broadcast", body, &created)
	requireScheduledView(testInstance, "scheduled broadcast", created.Message, deliverAt)
	if created.Message.Deliveries[0].Destination != broadcastDestination {
		testInstance.Fatalf("scheduled delivery destination = %q, want %q",
			created.Message.Deliveries[0].Destination, broadcastDestination)
	}
	if count := broadcastRowCount(testInstance, appID); count != "1" {
		testInstance.Fatalf("app_broadcasts after scheduling = %s, want 1 (counted at accept time)", count)
	}

	// Re-posting the key with changed display replaces it in place.
	scheduled = broadcastBody(appID, idempotencyKey, "second")
	scheduled["deliver_at"] = deliverAt
	status, body = apiRequest(testInstance, http.MethodPost, messagesPath, scheduled)
	requireStatus(testInstance, "replace scheduled broadcast", status, http.StatusAccepted, body)
	var replaced submitResponse
	decodeBody(testInstance, "replace scheduled broadcast", body, &replaced)
	if !replaced.Replaced || replaced.Message.MessageID != created.Message.MessageID {
		testInstance.Fatalf("replace = %+v, want replaced in place of %s", replaced, created.Message.MessageID)
	}
	if count := broadcastRowCount(testInstance, appID); count != "1" {
		testInstance.Fatalf("app_broadcasts after replace = %s, want 1 (a replace reserves nothing)", count)
	}

	// The operator's scheduled list flags it.
	entry, found := findScheduled(listScheduled(testInstance, "limit=200"), created.Message.MessageID)
	if !found || !entry.Broadcast || entry.Recipient {
		testInstance.Fatalf("scheduled list entry = %+v (found %v), want broadcast: true", entry, found)
	}

	// Cancelling leaves the cap row in place: no refund on cancel.
	requireCancelOutcome(testInstance, "cancel scheduled broadcast",
		cancel(testInstance, "DELETE scheduled broadcast", cancelByKeyPath(appID, idempotencyKey)),
		cancelJSON{MessageID: created.Message.MessageID, Cancelled: true, Status: statusCancelledName})
	if count := broadcastRowCount(testInstance, appID); count != "1" {
		testInstance.Fatalf("app_broadcasts after cancel = %s, want 1 (no refund on cancel)", count)
	}
}

// TestBroadcastScheduledCapRefundsItsSlot needs a stack with a small
// DELIVERY_MAX_SCHEDULED_PER_APP (CI uses 2); on the default stack it skips.
func TestBroadcastScheduledCapRefundsItsSlot(testInstance *testing.T) {
	testInstance.Parallel()
	capText := os.Getenv(maxScheduledEnv)
	capValue, parseErr := strconv.Atoi(capText)
	if parseErr != nil || capValue < minCapForLiveTest || capValue > maxCapForLiveTest {
		testInstance.Skipf("%s=%q: needs a stack with %d <= DELIVERY_MAX_SCHEDULED_PER_APP <= %d",
			maxScheduledEnv, capText, minCapForLiveTest, maxCapForLiveTest)
	}
	appID, key := newPublisherApp(testInstance)
	mintPublisherFor(testInstance, appID, key)
	suffix := randomSuffix(testInstance)
	deliverAt := future(broadcastScheduledHorizon)

	for index := range capValue {
		scheduled := broadcastBody(appID, fmt.Sprintf("it-schedcap-%d-%s", index, suffix), "scheduled")
		scheduled["deliver_at"] = deliverAt
		status, body := apiRequest(testInstance, http.MethodPost, messagesPath, scheduled)
		requireStatus(testInstance, "scheduled broadcast within the cap", status, http.StatusAccepted, body)
	}
	if count := broadcastRowCount(testInstance, appID); count != strconv.Itoa(capValue) {
		testInstance.Fatalf("app_broadcasts after filling = %s, want %d", count, capValue)
	}

	over := broadcastBody(appID, "it-schedcap-over-"+suffix, "over")
	over["deliver_at"] = deliverAt
	status, body := apiRequest(testInstance, http.MethodPost, messagesPath, over)
	requireStatus(testInstance, "scheduled broadcast over the scheduled cap", status, http.StatusTooManyRequests, body)
	requireErrorMessage(testInstance, "scheduled broadcast over the scheduled cap", body, tooManyScheduledMsg)
	if count := broadcastRowCount(testInstance, appID); count != strconv.Itoa(capValue) {
		testInstance.Fatalf("app_broadcasts after the refused submit = %s, want %d (slot refunded)", count, capValue)
	}
}

func TestBroadcastAdminRefusalAndReplay(testInstance *testing.T) {
	testInstance.Parallel()
	appID, key := newPublisherApp(testInstance)
	mintPublisherFor(testInstance, appID, key)
	suffix := randomSuffix(testInstance)

	// The operator route refuses broadcast and stores nothing.
	status, body := apiRequest(testInstance, http.MethodPost, "/v1/admin/messages",
		broadcastBody(appID, "it-admin-"+suffix, "admin"))
	requireStatus(testInstance, "admin broadcast", status, http.StatusBadRequest, body)
	requireErrorMessage(testInstance, "admin broadcast", body,
		"to.broadcast is only accepted on POST /v1/messages with an app key")
	if count := messageRowCount(testInstance, appID); count != "0" {
		testInstance.Fatalf("messages after the admin refusal = %s, want 0", count)
	}
	if count := broadcastRowCount(testInstance, appID); count != "0" {
		testInstance.Fatalf("app_broadcasts after the admin refusal = %s, want 0", count)
	}

	// A real broadcast, forced dead, replays through the operator route and is delivered.
	submitted := postBroadcast(testInstance, appID, "it-replay-"+suffix, "replay-it-"+suffix)
	delivery := requireBroadcastDelivered(testInstance, submitted)
	psql(testInstance, fmt.Sprintf(
		"update message_deliveries set state = 'dead', dead_reason = '%s' where id = %d",
		broadcastReplayDeadReason, delivery.ID))

	status, body = apiRequest(testInstance, http.MethodPost,
		fmt.Sprintf("/v1/admin/deliveries/%d/replay", delivery.ID), nil)
	requireStatus(testInstance, "replay dead broadcast", status, http.StatusOK, body)
	var replayed deliveryResponse
	decodeBody(testInstance, "replay dead broadcast", body, &replayed)
	if replayed.Delivery.TargetKind != broadcastTargetKind || replayed.Delivery.Destination != broadcastDestination {
		testInstance.Fatalf("replayed delivery = %+v, want target_kind %q on %s",
			replayed.Delivery, broadcastTargetKind, broadcastDestination)
	}

	deadline := time.Now().Add(replayPollTimeout)
	for {
		view := getAs(testInstance, appID, submitted.Message.MessageID)
		if len(view.Deliveries) == 1 && view.Deliveries[0].State == sinkDeliveredState {
			break
		}
		if time.Now().After(deadline) {
			testInstance.Fatalf("replayed broadcast never delivered; last = %+v", view)
		}
		time.Sleep(replayPollInterval)
	}

	// The replay does not count toward the cap.
	if count := broadcastRowCount(testInstance, appID); count != "1" {
		testInstance.Fatalf("app_broadcasts after replay = %s, want 1", count)
	}

	// The admin delivery log shows the row as a broadcast.
	status, body = apiRequest(testInstance, http.MethodGet, "/v1/admin/deliveries?state=delivered&limit=200", nil)
	requireStatus(testInstance, "GET deliveries", status, http.StatusOK, body)
	var listed deliveriesResponse
	decodeBody(testInstance, "GET deliveries", body, &listed)
	row, found := findAdminDelivery(listed.Deliveries, delivery.ID)
	if !found || row.TargetKind != broadcastTargetKind {
		testInstance.Fatalf("admin delivery log row = %+v (found %v), want target_kind %q", row, found, broadcastTargetKind)
	}
}
