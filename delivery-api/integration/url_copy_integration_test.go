//go:build integration

package integration

// End-to-end test of the operator URL suggestions and copy-url routes against the live compose stack: an app's
// waiting webhook is offered only that app's own filled webhook, the server-side copy fills it (releasing the
// parked message), the copied row is sealed at rest under its own name, and no response carries the source's
// plaintext URL or signing secret.

import (
	"bytes"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
)

const (
	urlCopyAlreadyFilledCode = "destination_already_filled"
	urlCopySourceBlockedCode = "copy_source_unavailable"
	urlCopyFilledByOperator  = registry.ActorOperator
	// urlCopySourceURL is a blocked loopback URL, so the released delivery can never leave the host.
	urlCopySourceURL = blockedWebhookURL + "/" + plaintextPathSecret
)

type urlSuggestionsEnvelope struct {
	Suggestions []registry.URLSuggestion `json:"suggestions"`
}

// urlCopySigningSecret is the signing secret every source row in this file is created with.
var urlCopySigningSecret = ("sign" + strings.Repeat("c", signingSecretLength))[:signingSecretLength]

// createAppOwnedBlockedWebhook creates an app-owned filled webhook through the app path (a public URL passes
// its SSRF check), then has the operator re-point it at a blocked loopback URL with the known signing secret,
// so a delivery released to a copy of it can never leave the host.
func createAppOwnedBlockedWebhook(rig appDestinationsRig, app, name string) {
	rig.testInstance.Helper()
	rig.create(app, name, publicWebhookURL)
	status, body := adminRequest(rig.testInstance, http.MethodPatch, "/destinations/"+name, map[string]any{
		"secrets": map[string]string{"url": urlCopySourceURL, "signing_secret": urlCopySigningSecret}})
	requireStatus(rig.testInstance, "operator re-point "+name, status, http.StatusOK, body)
}

// requireNoSourceSecret fails, without printing the body, when the raw bytes hold the source URL, its path
// secret or its signing secret.
func requireNoSourceSecret(testInstance *testing.T, label string, body []byte) {
	testInstance.Helper()
	for what, plaintext := range map[string]string{
		"source URL": urlCopySourceURL, "path secret": plaintextPathSecret, "signing secret": urlCopySigningSecret,
	} {
		if bytes.Contains(body, []byte(plaintext)) {
			testInstance.Fatalf("%s response contains the source %s", label, what)
		}
	}
}

// waitUntilLeftParked polls until the message's delivery is no longer parked and returns its id.
func waitUntilLeftParked(testInstance *testing.T, appID, idempotencyKey string) string {
	testInstance.Helper()
	deadline := time.Now().Add(parkedPollTimeout)
	var last string
	for time.Now().Before(deadline) {
		last = deliveryRowFor(testInstance, appID, idempotencyKey, "d.state || '|' || d.id")
		if state, deliveryID, found := strings.Cut(last, "|"); found && state != parkedStateName {
			return deliveryID
		}
		time.Sleep(parkedPollInterval)
	}
	testInstance.Fatalf("delivery of %s/%s never left parked; last = %q", appID, idempotencyKey, last)
	return ""
}

func TestCopyURLFillsAWaitingWebhookFromTheSameAppsRow(testInstance *testing.T) {
	testInstance.Parallel()
	rig := newAppDestinationsRig(testInstance)
	suffix := randomSuffix(testInstance)
	channel := "it_" + suffix
	idempotencyKey := "it-" + suffix
	sourceName := rig.appA + "_src"
	targetName := rig.appA + "_wait"
	discordName := rig.appA + "_chat"
	otherAppName := rig.appB + "_src"

	createAppOwnedBlockedWebhook(rig, rig.appA, sourceName)
	createAppOwnedBlockedWebhook(rig, rig.appB, otherAppName)
	status, body := rig.as(rig.appA, http.MethodPost, "", map[string]any{
		"name": discordName, "type": registry.TypeDiscord, "kind": registry.KindBusiness,
		"secrets": map[string]string{"webhook_url": "https://discord.com/api/webhooks/1/" + plaintextPathSecret},
	})
	if status == http.StatusCreated {
		cleanupDestination(testInstance, discordName)
	}
	requireStatus(testInstance, "app discord create", status, http.StatusCreated, body)

	status, body = rig.as(rig.appA, http.MethodPost, "", map[string]any{
		"name": targetName, "type": registry.TypeWebhook, "kind": registry.KindBusiness})
	requireStatus(testInstance, "app pending create", status, http.StatusCreated, body)
	testInstance.Cleanup(func() {
		adminRequest(testInstance, http.MethodDelete, "/destinations/"+targetName, nil)
	})
	status, body = rig.onCollection(rig.appA, rig.appA, "routes", http.MethodPost, "", map[string]any{
		"channel_pattern": channel, "destinations": []string{targetName},
	})
	requireStatus(testInstance, "POST route as "+rig.appA, status, http.StatusCreated, body)
	var createdRoute routeEnvelope
	decodeBody(testInstance, "created route", body, &createdRoute)
	routePath := fmt.Sprintf("/routes/%d", createdRoute.Route.ID)
	testInstance.Cleanup(func() {
		adminRequest(testInstance, http.MethodDelete, routePath, nil)
	})
	submitTo(testInstance, rig.appA, channel, idempotencyKey)
	deliveryID := waitUntilParked(testInstance, rig.appA, idempotencyKey)

	// Suggestions: exactly the same app's filled webhook of the same type.
	suggestionsPath := "/destinations/" + targetName + "/url-suggestions"
	status, body = adminRequest(testInstance, http.MethodGet, suggestionsPath, nil)
	requireNoSourceSecret(testInstance, "suggestions", body)
	requireStatus(testInstance, "GET url suggestions", status, http.StatusOK, body)
	var suggestions urlSuggestionsEnvelope
	decodeBody(testInstance, "url suggestions", body, &suggestions)
	if len(suggestions.Suggestions) != 1 || suggestions.Suggestions[0].Name != sourceName || !suggestions.Suggestions[0].Enabled {
		testInstance.Fatalf("suggestions for %s = %+v, want exactly %s with enabled true", targetName, suggestions.Suggestions, sourceName)
	}

	// Refusals before the copy: another app's row is unavailable as a source.
	copyPath := "/destinations/" + targetName + "/copy-url"
	status, body = adminRequest(testInstance, http.MethodPost, copyPath, map[string]string{"source": otherAppName})
	requireStatus(testInstance, "copy from another app's row", status, http.StatusConflict, body)
	requireErrorCode(testInstance, "copy from another app's row", body, urlCopySourceBlockedCode)
	if !readStoredRow(testInstance, targetName).pending {
		testInstance.Fatalf("target %s left pending state after a refused copy", targetName)
	}

	// The copy.
	status, body = adminRequest(testInstance, http.MethodPost, copyPath, map[string]string{"source": sourceName})
	requireNoSourceSecret(testInstance, "copy", body)
	requireStatus(testInstance, "copy from the same app's row", status, http.StatusOK, body)
	copied := decodeDestination(testInstance, "copy response", body)
	if copied.Pending || copied.FilledBy == nil || *copied.FilledBy != urlCopyFilledByOperator {
		testInstance.Fatalf("copied row pending = %v, filled_by = %v, want false and %s", copied.Pending, copied.FilledBy, urlCopyFilledByOperator)
	}
	stored := readStoredRow(testInstance, targetName)
	if stored.filledBy != urlCopyFilledByOperator || stored.pending {
		testInstance.Fatalf("stored target filled_by = %q, pending = %v, want %s and false", stored.filledBy, stored.pending, urlCopyFilledByOperator)
	}
	assertSecretsSealedAtRest(testInstance, targetName, urlCopySigningSecret)
	const sealedMD5Query = "select md5(sealed_secrets) from destinations where name = '%s'"
	if psql(testInstance, fmt.Sprintf(sealedMD5Query, targetName)) == psql(testInstance, fmt.Sprintf(sealedMD5Query, sourceName)) {
		testInstance.Fatalf("target sealed value equals the source's, want a separately sealed value")
	}

	// The parked message is released: it leaves parked, and the admin attempts endpoint answers 200 for the
	// delivery while it answers 404 for an id that does not exist (so the 200 proves the row exists).
	if releasedID := waitUntilLeftParked(testInstance, rig.appA, idempotencyKey); releasedID != deliveryID {
		testInstance.Fatalf("released delivery id = %s, want %s", releasedID, deliveryID)
	}
	status, body = apiRequest(testInstance, http.MethodGet, fmt.Sprintf("/v1/admin/deliveries/%s/attempts", deliveryID), nil)
	requireStatus(testInstance, "GET attempts of the released delivery", status, http.StatusOK, body)
	status, body = apiRequest(testInstance, http.MethodGet, "/v1/admin/deliveries/2000000000000/attempts", nil)
	requireStatus(testInstance, "GET attempts of an unknown delivery", status, http.StatusNotFound, body)

	// A second copy into the now-filled target is refused.
	status, body = adminRequest(testInstance, http.MethodPost, copyPath, map[string]string{"source": sourceName})
	requireStatus(testInstance, "second copy", status, http.StatusConflict, body)
	requireErrorCode(testInstance, "second copy", body, urlCopyAlreadyFilledCode)
}
