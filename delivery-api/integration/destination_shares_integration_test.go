//go:build integration

package integration

// End-to-end tests of the operator share endpoints (POST /v1/admin/destinations/{name}/shared-apps and
// DELETE .../shared-apps/{app_id}) against the live compose stack: a shared app can link the owner's
// destination from its own routes and checks but never reads or changes it, an app that was not shared with
// gets the exact bytes of an absent name, and the share cannot be withdrawn or the destination deleted while
// a link exists.

import (
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
)

const sharedAppsSubpath = "/shared-apps"

func (rig appDestinationsRig) share(name, appID string) {
	rig.testInstance.Helper()
	status, body := adminRequest(rig.testInstance, http.MethodPost, "/destinations/"+name+sharedAppsSubpath,
		map[string]string{"app_id": appID})
	requireStatus(rig.testInstance, "share "+name+" with "+appID, status, http.StatusOK, body)
}

func (rig appDestinationsRig) unshare(name, appID string) (int, []byte) {
	rig.testInstance.Helper()
	return adminRequest(rig.testInstance, http.MethodDelete, "/destinations/"+name+sharedAppsSubpath+"/"+appID, nil)
}

// namedSend is a to.destination submit as app, scheduled an hour ahead so the worker never dials the destination.
func (rig appDestinationsRig) namedSend(app, destination, idempotencyKey string) map[string]any {
	return map[string]any{
		"app_id":          app,
		"channel":         "it_" + randomSuffix(rig.testInstance),
		"idempotency_key": idempotencyKey,
		"payload":         map[string]any{"n": 1},
		"deliver_at":      future(time.Hour),
		"to":              map[string]string{"destination": destination},
	}
}

func TestSharedDestinationCanBeLinkedButNeverManagedBySharedApp(testInstance *testing.T) {
	rig := newAppDestinationsRig(testInstance)
	nameA := rig.appA + "_hook"
	absent := rig.appC + "_absent"
	// A business row: an app may not delete a filled health row (health_delete_operator_only).
	rig.createKind(rig.appA, nameA, registry.KindBusiness, webhookBody(nameA, publicWebhookURL)["secrets"])
	// Bind B and C so their keys exist.
	appKeyFor(testInstance, rig.appB)
	appKeyFor(testInstance, rig.appC)
	sweepChecksOfApps(testInstance, rig.appB)
	sweepRoutesOnChannels(testInstance, "shared_"+rig.appB)

	rig.share(nameA, rig.appB)

	// The operator view lists the share, the app view of the owner never does.
	status, body := adminRequest(testInstance, http.MethodGet, "/destinations/"+nameA, nil)
	requireStatus(testInstance, "operator GET", status, http.StatusOK, body)
	var view struct {
		Destination registry.AdminDestinationView "json:\"destination\""
	}
	decodeBody(testInstance, "operator GET", body, &view)
	if len(view.Destination.SharedApps) != 1 || view.Destination.SharedApps[0] != rig.appB {
		testInstance.Fatalf("shared_apps = %v, want [%s]", view.Destination.SharedApps, rig.appB)
	}
	status, body = rig.as(rig.appA, http.MethodGet, "/"+nameA, nil)
	requireStatus(testInstance, "owner GET", status, http.StatusOK, body)
	if strings.Contains(string(body), "shared_apps") {
		testInstance.Fatalf("the app view leaks shared_apps: %s", body)
	}

	// B links the destination from a route and a check.
	route := rig.createAppRoute(rig.appB, "shared_"+rig.appB, nameA)
	check := rig.createAppCheck(rig.appB, "nightly", nameA)

	// B still cannot read, change, rotate or delete it, nor see it in its list: the same bytes as an absent name.
	for _, request := range []struct {
		label, method, subpath string
		body                   any
	}{
		{"GET", http.MethodGet, "/%s", nil},
		{"PATCH", http.MethodPatch, "/%s", map[string]any{"enabled": false}},
		{"rotate", http.MethodPost, "/%s/rotate-secret", map[string]int{"overlap_hours": 24}},
		{"DELETE", http.MethodDelete, "/%s", nil},
	} {
		rig.requireSameNotFound(request.label, request.method, request.subpath, request.body, rig.appB,
			[]string{nameA}, rig.appB+"_absent")
	}
	status, body = rig.as(rig.appB, http.MethodGet, "", nil)
	requireStatus(testInstance, "list as B", status, http.StatusOK, body)
	if strings.Contains(string(body), nameA) {
		testInstance.Fatalf("B's list contains the shared destination: %s", body)
	}

	// C was not shared with: linking gets the same refusal as an absent destination name.
	cStatus, cBody := rig.onCollection(rig.appC, rig.appC, "routes", http.MethodPost, "", map[string]any{
		"channel_pattern": "c_" + rig.appC, "destinations": []string{nameA},
	})
	aStatus, aBody := rig.onCollection(rig.appC, rig.appC, "routes", http.MethodPost, "", map[string]any{
		"channel_pattern": "c_" + rig.appC, "destinations": []string{absent},
	})
	requireStatus(testInstance, "C links unshared", cStatus, http.StatusBadRequest, cBody)
	requireErrorMessage(testInstance, "C links unshared", cBody, unknownDestinationMessage)
	if string(cBody) != string(aBody) || cStatus != aStatus {
		testInstance.Fatalf("C's answer differs from the absent-name answer: %s vs %s", cBody, aBody)
	}

	// B can send to it with to.destination (scheduled far ahead so nothing is dialled); C gets the absent-name bytes.
	sendKey := "it-" + randomSuffix(testInstance)
	registerMessageCleanup(testInstance, rig.appB, sendKey)
	status, body = apiRequest(testInstance, http.MethodPost, messagesPath,
		rig.namedSend(rig.appB, nameA, sendKey))
	requireStatus(testInstance, "B sends to the shared destination", status, http.StatusAccepted, body)
	assertSameRefusal(testInstance, "C sends to an unshared destination", func(destination string) (int, []byte) {
		return apiRequest(testInstance, http.MethodPost, messagesPath,
			rig.namedSend(rig.appC, destination, "it-"+randomSuffix(testInstance)))
	}, nameA, absent, http.StatusBadRequest)

	// While B links it, the share cannot be withdrawn and the operator cannot delete the destination.
	status, body = rig.unshare(nameA, rig.appB)
	requireStatus(testInstance, "unshare in use", status, http.StatusConflict, body)
	requireErrorMessage(testInstance, "unshare in use", body, fmt.Sprintf(
		"%s still uses this destination in 1 heartbeat check(s) and 1 route(s)", rig.appB))
	status, body = adminRequest(testInstance, http.MethodDelete, "/destinations/"+nameA, nil)
	rig.requireRefused("operator DELETE while linked", status, body, http.StatusConflict, destinationInUseMsg)

	// With only B's route left (a linked check makes the owner delete answer a different refusal), the owner's
	// own delete is refused as in use too.
	status, body = rig.onCollection(rig.appB, rig.appB, "heartbeats", http.MethodDelete, routePath(check.ID), nil)
	requireStatus(testInstance, "delete B's check", status, http.StatusOK, body)
	status, body = rig.as(rig.appA, http.MethodDelete, "/"+nameA, nil)
	rig.requireRefused("owner DELETE while B's route links it", status, body, http.StatusConflict, destinationInUseMsg)

	// Drop B's last link, then the unshare succeeds and B's next create and send are refused.
	status, body = rig.onCollection(rig.appB, rig.appB, "routes", http.MethodDelete, routePath(route.ID), nil)
	requireStatus(testInstance, "delete B's route", status, http.StatusOK, body)
	status, body = rig.unshare(nameA, rig.appB)
	requireStatus(testInstance, "unshare after unlink", status, http.StatusOK, body)
	assertSameRefusal(testInstance, "B sends after the unshare", func(destination string) (int, []byte) {
		return apiRequest(testInstance, http.MethodPost, messagesPath,
			rig.namedSend(rig.appB, destination, "it-"+randomSuffix(testInstance)))
	}, nameA, rig.appB+"_absent", http.StatusBadRequest)
	status, body = rig.onCollection(rig.appB, rig.appB, "routes", http.MethodPost, "", map[string]any{
		"channel_pattern": "shared_" + rig.appB, "destinations": []string{nameA},
	})
	requireStatus(testInstance, "B links after the unshare", status, http.StatusBadRequest, body)
	requireErrorMessage(testInstance, "B links after the unshare", body, unknownDestinationMessage)
}

func TestSharedAppsKeyIsRefusedOnAppBodies(testInstance *testing.T) {
	rig := newAppDestinationsRig(testInstance)
	nameA := rig.appA + "_hook"
	body := webhookBody(nameA, publicWebhookURL)
	body["shared_apps"] = []string{rig.appB}
	status, answer := rig.as(rig.appA, http.MethodPost, "", body)
	requireStatus(testInstance, "app create with shared_apps", status, http.StatusBadRequest, answer)
	requireErrorMessage(testInstance, "app create with shared_apps", answer, "invalid JSON body")

	rig.create(rig.appA, nameA, publicWebhookURL)
	status, answer = rig.as(rig.appA, http.MethodPatch, "/"+nameA, map[string]any{"shared_apps": []string{rig.appB}})
	requireStatus(testInstance, "app patch with shared_apps", status, http.StatusBadRequest, answer)
	requireErrorMessage(testInstance, "app patch with shared_apps", answer, "invalid JSON body")
	status, answer = adminRequest(testInstance, http.MethodPatch, "/destinations/"+nameA,
		map[string]any{"shared_apps": []string{rig.appB}})
	requireStatus(testInstance, "admin patch with shared_apps", status, http.StatusBadRequest, answer)
	requireErrorMessage(testInstance, "admin patch with shared_apps", answer, "invalid JSON body")
}

func TestShareRefusalsOnTheLiveStack(testInstance *testing.T) {
	rig := newAppDestinationsRig(testInstance)
	nameA := rig.appA + "_hook"
	rig.create(rig.appA, nameA, publicWebhookURL)
	appKeyFor(testInstance, rig.appB)
	operatorName := rig.createOperatorWebhook()

	for _, refusal := range []struct {
		label, name, appID, code string
		status                   int
	}{
		{"operator destination", operatorName, rig.appB, "operator_destination_not_shareable", http.StatusBadRequest},
		{"the owner itself", nameA, rig.appA, "shared_app_is_owner", http.StatusBadRequest},
		{"missing destination", rig.appA + "_missing", rig.appB, "", http.StatusNotFound},
		{"invalid app id", nameA, "Bad-App", "", http.StatusBadRequest},
	} {
		status, body := adminRequest(testInstance, http.MethodPost, "/destinations/"+refusal.name+sharedAppsSubpath,
			map[string]string{"app_id": refusal.appID})
		requireStatus(testInstance, refusal.label, status, refusal.status, body)
		if refusal.code != "" && !strings.Contains(string(body), refusal.code) {
			testInstance.Fatalf("%s: body %s lacks code %s", refusal.label, body, refusal.code)
		}
	}

	// Idempotent add and remove.
	rig.share(nameA, rig.appB)
	rig.share(nameA, rig.appB)
	for attempt := 0; attempt < 2; attempt++ {
		status, body := rig.unshare(nameA, rig.appB)
		requireStatus(testInstance, "unshare attempt", status, http.StatusOK, body)
	}
}
