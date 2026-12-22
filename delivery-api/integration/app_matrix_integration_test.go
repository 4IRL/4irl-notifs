//go:build integration

package integration

// Live tests of the app-key rule matrix on /v1/apps/{app_id}/destinations: each refusal is a 403 with its
// code and exact message, and the row, read back through the admin API, is byte-identical afterward.

import (
	"encoding/json"
	"net/http"
	"testing"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
)

const (
	matrixMsgKindImmutable        = "destination kind cannot be changed by an app key; ask the operator to change it"
	matrixMsgOperatorDisabled     = "destination was disabled by the operator; ask the operator to re-enable it"
	matrixMsgHealthSecretOperator = "health destination URL can only be set by the operator; ask the operator to set it in the admin UI"
	matrixMsgHealthDeleteOperator = "filled health destination can only be deleted by the operator; ask the operator to delete it"
	matrixOtherURL                = "https://8.8.4.4/matrix/OTHERPATHSECRET"
)

// createKind creates a webhook destination of the given kind as app (secrets nil makes a pending row) and
// registers its admin cleanup.
func (rig appDestinationsRig) createKind(app, name, kind string, secrets any) registry.DestinationView {
	rig.testInstance.Helper()
	body := map[string]any{"name": name, "type": registry.TypeWebhook, "kind": kind}
	if secrets != nil {
		body["secrets"] = secrets
	}
	status, answer := rig.as(app, http.MethodPost, "", body)
	if status == http.StatusCreated {
		cleanupDestination(rig.testInstance, name)
	}
	requireStatus(rig.testInstance, "POST "+name+" kind "+kind, status, http.StatusCreated, answer)
	var created destinationEnvelope
	decodeBody(rig.testInstance, "created destination", answer, &created)
	return created.Destination
}

// adminRow reads the destination through the admin API and returns the raw body.
func adminRow(testInstance *testing.T, name string) []byte {
	testInstance.Helper()
	status, body := adminRequest(testInstance, http.MethodGet, "/destinations/"+name, nil)
	requireStatus(testInstance, "admin GET "+name, status, http.StatusOK, body)
	return body
}

// requireCoded403 requires a 403 with the exact code and message.
func requireCoded403(testInstance *testing.T, label string, status int, body []byte, wantCode, wantMessage string) {
	testInstance.Helper()
	requireStatus(testInstance, label, status, http.StatusForbidden, body)
	var decoded errorEnvelope
	if err := json.Unmarshal(body, &decoded); err != nil {
		testInstance.Fatalf("%s: decoding %q: %v", label, body, err)
	}
	if decoded.Code != wantCode || decoded.Error != wantMessage {
		testInstance.Fatalf("%s: code %q message %q, want %q %q", label, decoded.Code, decoded.Error, wantCode, wantMessage)
	}
}

func requireRowUnchanged(testInstance *testing.T, name string, before []byte) {
	testInstance.Helper()
	if after := adminRow(testInstance, name); string(after) != string(before) {
		testInstance.Fatalf("the refused write changed the row:\nbefore %s\nafter  %s", before, after)
	}
}

func TestAppKindChangeIsRefusedWithKindImmutable(testInstance *testing.T) {
	testInstance.Parallel()
	rig := newAppDestinationsRig(testInstance)
	name := rig.appA + "_kind"
	rig.createKind(rig.appA, name, registry.KindBusiness, webhookBody(name, publicWebhookURL)["secrets"])
	before := adminRow(testInstance, name)

	status, body := rig.as(rig.appA, http.MethodPatch, "/"+name, map[string]any{"kind": registry.KindHealth})
	requireCoded403(testInstance, "PATCH kind", status, body, "kind_immutable", matrixMsgKindImmutable)
	requireRowUnchanged(testInstance, name, before)

	status, body = rig.as(rig.appA, http.MethodPatch, "/"+name, map[string]any{"kind": "bogus"})
	requireStatus(testInstance, "PATCH unknown kind", status, http.StatusBadRequest, body)
	var decoded errorEnvelope
	decodeBody(testInstance, "unknown kind body", body, &decoded)
	if decoded.Code != "" {
		testInstance.Fatalf("unknown kind carries code %q, want none", decoded.Code)
	}
	requireRowUnchanged(testInstance, name, before)
}

func TestAppIsRefusedOnAnOperatorDisabledRow(testInstance *testing.T) {
	testInstance.Parallel()
	rig := newAppDestinationsRig(testInstance)
	name := rig.appA + "_opoff"
	rig.createKind(rig.appA, name, registry.KindBusiness, webhookBody(name, publicWebhookURL)["secrets"])
	status, body := adminRequest(testInstance, http.MethodPatch, "/destinations/"+name, map[string]any{"enabled": false})
	requireStatus(testInstance, "operator disables", status, http.StatusOK, body)
	before := adminRow(testInstance, name)

	status, body = rig.as(rig.appA, http.MethodPatch, "/"+name, map[string]any{"enabled": true})
	requireCoded403(testInstance, "app re-enable", status, body, "operator_disabled", matrixMsgOperatorDisabled)
	status, body = rig.as(rig.appA, http.MethodPatch, "/"+name, map[string]any{"enabled": false})
	requireCoded403(testInstance, "app disable", status, body, "operator_disabled", matrixMsgOperatorDisabled)
	status, body = rig.as(rig.appA, http.MethodPatch, "/"+name,
		map[string]any{"secrets": map[string]string{"url": matrixOtherURL}})
	requireCoded403(testInstance, "app URL replace", status, body, "operator_disabled", matrixMsgOperatorDisabled)
	status, body = rig.as(rig.appA, http.MethodPost, "/"+name+"/rotate-secret", map[string]int{"overlap_hours": 24})
	requireCoded403(testInstance, "app rotate", status, body, "operator_disabled", matrixMsgOperatorDisabled)
	requireRowUnchanged(testInstance, name, before)
}

func TestAppIsRefusedHealthSecretWritesOnPendingRows(testInstance *testing.T) {
	testInstance.Parallel()
	rig := newAppDestinationsRig(testInstance)
	secrets := map[string]string{"url": matrixOtherURL}

	pendingName := rig.appA + "_hpend"
	rig.createKind(rig.appA, pendingName, registry.KindHealth, nil)
	pendingBefore := adminRow(testInstance, pendingName)
	status, body := rig.as(rig.appA, http.MethodPatch, "/"+pendingName, map[string]any{"secrets": map[string]string{
		"url": matrixOtherURL, "signing_secret": webhookBody(pendingName, "")["secrets"].(map[string]string)["signing_secret"]}})
	requireCoded403(testInstance, "app fills pending health", status, body,
		"health_secret_operator_only", matrixMsgHealthSecretOperator)
	requireRowUnchanged(testInstance, pendingName, pendingBefore)

	// An operator-filled health row: the app can neither replace its URL nor rotate its secret.
	filledName := rig.appA + "_hfill"
	rig.createKind(rig.appA, filledName, registry.KindHealth, nil)
	status, body = adminRequest(testInstance, http.MethodPatch, "/destinations/"+filledName,
		map[string]any{"secrets": map[string]string{
			"url":            "https://8.8.8.8/operator/FILLED",
			"signing_secret": webhookBody(filledName, "")["secrets"].(map[string]string)["signing_secret"],
		}})
	requireStatus(testInstance, "operator fills", status, http.StatusOK, body)
	filledBefore := adminRow(testInstance, filledName)
	status, body = rig.as(rig.appA, http.MethodPatch, "/"+filledName, map[string]any{"secrets": secrets})
	requireCoded403(testInstance, "app replaces operator-filled health URL", status, body,
		"health_secret_operator_only", matrixMsgHealthSecretOperator)
	status, body = rig.as(rig.appA, http.MethodPost, "/"+filledName+"/rotate-secret", map[string]int{"overlap_hours": 24})
	requireCoded403(testInstance, "app rotates operator-filled health", status, body,
		"health_secret_operator_only", matrixMsgHealthSecretOperator)
	requireRowUnchanged(testInstance, filledName, filledBefore)
}

// operatorFilledHealthRow creates a pending health row as app and has the operator fill it.
func operatorFilledHealthRow(rig appDestinationsRig, name string) {
	rig.testInstance.Helper()
	rig.createKind(rig.appA, name, registry.KindHealth, nil)
	status, body := adminRequest(rig.testInstance, http.MethodPatch, "/destinations/"+name,
		map[string]any{"secrets": map[string]string{
			"url":            "https://8.8.8.8/operator/FILLED",
			"signing_secret": webhookBody(name, "")["secrets"].(map[string]string)["signing_secret"],
		}})
	requireStatus(rig.testInstance, "operator fills "+name, status, http.StatusOK, body)
}

func requireStoredRowUnchanged(testInstance *testing.T, name string, before storedPendingRow) {
	testInstance.Helper()
	if after := readStoredRow(testInstance, name); after != before {
		testInstance.Fatalf("the refused write changed the stored row:\nbefore %+v\nafter  %+v", before, after)
	}
}

func TestAppCannotCreateAHealthRowWithAURL(testInstance *testing.T) {
	testInstance.Parallel()
	rig := newAppDestinationsRig(testInstance)
	explicit := rig.appA + "_hcrex"
	omitted := rig.appA + "_hcrom"

	body := webhookBody(explicit, publicWebhookURL)
	body["kind"] = registry.KindHealth
	status, answer := rig.as(rig.appA, http.MethodPost, "", body)
	requireCoded403(testInstance, "app creates health with a URL", status, answer,
		"health_secret_operator_only", matrixMsgHealthSecretOperator)
	status, answer = adminRequest(testInstance, http.MethodGet, "/destinations/"+explicit, nil)
	requireStatus(testInstance, "admin GET refused health create", status, http.StatusNotFound, answer)

	body = webhookBody(omitted, publicWebhookURL)
	delete(body, "kind")
	status, answer = rig.as(rig.appA, http.MethodPost, "", body)
	requireCoded403(testInstance, "app creates kind-less destination with a URL", status, answer,
		"health_secret_operator_only", matrixMsgHealthSecretOperator)
	status, answer = adminRequest(testInstance, http.MethodGet, "/destinations/"+omitted, nil)
	requireStatus(testInstance, "admin GET refused kind-less create", status, http.StatusNotFound, answer)
}

func TestAppCannotWriteSecretsOrRotateAnOperatorFilledHealthRow(testInstance *testing.T) {
	testInstance.Parallel()
	rig := newAppDestinationsRig(testInstance)
	name := rig.appA + "_hopf"
	operatorFilledHealthRow(rig, name)
	before := adminRow(testInstance, name)
	storedBefore := readStoredRow(testInstance, name)

	status, body := rig.as(rig.appA, http.MethodPatch, "/"+name,
		map[string]any{"secrets": map[string]string{"url": matrixOtherURL}})
	requireCoded403(testInstance, "app patches health secrets", status, body,
		"health_secret_operator_only", matrixMsgHealthSecretOperator)
	status, body = rig.as(rig.appA, http.MethodPost, "/"+name+"/rotate-secret", map[string]int{"overlap_hours": 24})
	requireCoded403(testInstance, "app rotates health secret", status, body,
		"health_secret_operator_only", matrixMsgHealthSecretOperator)
	requireRowUnchanged(testInstance, name, before)
	requireStoredRowUnchanged(testInstance, name, storedBefore)
}

func TestAppCanReEnableAHealthRowButNotWriteSecretsWithIt(testInstance *testing.T) {
	testInstance.Parallel()
	rig := newAppDestinationsRig(testInstance)
	for _, disabler := range []string{registry.ActorApp, registry.ActorSystem} {
		name := rig.appA + "_hen" + disabler[:3]
		operatorFilledHealthRow(rig, name)
		if disabler == registry.ActorApp {
			status, body := rig.as(rig.appA, http.MethodPatch, "/"+name, map[string]any{"enabled": false})
			requireStatus(testInstance, "app disables health", status, http.StatusOK, body)
		} else {
			psql(testInstance, "update destinations set enabled = false, disabled_by = 'system', "+
				"disabled_reason = 'worker 410' where name = '"+name+"'")
		}
		storedBefore := readStoredRow(testInstance, name)
		rowBefore := adminRow(testInstance, name)

		status, body := rig.as(rig.appA, http.MethodPatch, "/"+name,
			map[string]any{"enabled": true, "secrets": map[string]string{"url": matrixOtherURL}})
		requireCoded403(testInstance, disabler+"-disabled enable plus secrets", status, body,
			"health_secret_operator_only", matrixMsgHealthSecretOperator)
		requireRowUnchanged(testInstance, name, rowBefore)
		requireStoredRowUnchanged(testInstance, name, storedBefore)

		status, body = rig.as(rig.appA, http.MethodPatch, "/"+name, map[string]any{"enabled": true})
		requireStatus(testInstance, disabler+"-disabled enabled-only", status, http.StatusOK, body)
		storedAfter := readStoredRow(testInstance, name)
		if storedAfter.disabledBy != "-" {
			testInstance.Fatalf("%s re-enable left disabled_by = %q, want none", disabler, storedAfter.disabledBy)
		}
		if storedAfter.sealedMD5 != storedBefore.sealedMD5 || storedAfter.filledBy != registry.ActorOperator {
			testInstance.Fatalf("%s re-enable changed ciphertext or filled_by: before %+v after %+v",
				disabler, storedBefore, storedAfter)
		}
	}
}

func TestAppCannotDeleteAFilledHealthRowButCanDeleteAPendingOne(testInstance *testing.T) {
	testInstance.Parallel()
	rig := newAppDestinationsRig(testInstance)
	filledName := rig.appA + "_hdel"
	rig.createKind(rig.appA, filledName, registry.KindHealth, nil)
	status, body := adminRequest(testInstance, http.MethodPatch, "/destinations/"+filledName,
		map[string]any{"secrets": webhookBody(filledName, publicWebhookURL)["secrets"]})
	requireStatus(testInstance, "operator fills health", status, http.StatusOK, body)
	before := adminRow(testInstance, filledName)

	status, body = rig.as(rig.appA, http.MethodDelete, "/"+filledName, nil)
	requireCoded403(testInstance, "app deletes filled health", status, body,
		"health_delete_operator_only", matrixMsgHealthDeleteOperator)
	requireRowUnchanged(testInstance, filledName, before)

	pendingName := rig.appA + "_hpdel"
	rig.createKind(rig.appA, pendingName, registry.KindHealth, nil)
	status, body = rig.as(rig.appA, http.MethodDelete, "/"+pendingName, nil)
	requireStatus(testInstance, "app deletes pending health", status, http.StatusOK, body)
}
