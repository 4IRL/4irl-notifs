//go:build integration

package integration

// End-to-end tests of pending destinations (a destination with no URL yet) against the live compose stack:
// URL-less creates through the operator and app paths, the first-URL PATCH, who filled, disabled and last
// changed a row (asserted on the stored row), and the rotate-secret refusal for a pending row.

import (
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
)

const (
	pendingCode         = "destination_pending"
	pendingMessage      = "destination has no URL yet"
	invalidKindMessage  = "invalid kind"
	operatorFillURL     = "https://8.8.8.8/operator/" + plaintextPathSecret
	storedColumnSplit   = "|"
	storedRowColumns    = "coalesce(filled_by,'-'), coalesce(disabled_by,'-'), coalesce(disabled_reason,'-'), last_changed_by, kind, (sealed_secrets is null), last_changed_at::text, coalesce(md5(sealed_secrets),'-')"
	storedRowColumnsFmt = "select " + storedRowColumns + " from destinations where name = '%s'"
)

// storedPendingRow is the stored bookkeeping columns of one destination row, read straight from Postgres.
type storedPendingRow struct {
	filledBy, disabledBy, disabledReason, lastChangedBy, kind string
	lastChangedAt, sealedMD5                                  string
	pending                                                   bool
}

func readStoredRow(testInstance *testing.T, name string) storedPendingRow {
	testInstance.Helper()
	// name matches the slug rule, so interpolating it into SQL is safe.
	raw := psql(testInstance, fmt.Sprintf(storedRowColumnsFmt, name))
	columns := strings.Split(strings.TrimSpace(raw), storedColumnSplit)
	if len(columns) != 8 {
		testInstance.Fatalf("stored row of %s = %q, want 8 columns", name, raw)
	}
	return storedPendingRow{
		filledBy: columns[0], disabledBy: columns[1], disabledReason: columns[2], lastChangedBy: columns[3],
		kind: columns[4], pending: columns[5] == "t", lastChangedAt: columns[6], sealedMD5: columns[7],
	}
}

func decodeDestination(testInstance *testing.T, label string, body []byte) registry.DestinationView {
	testInstance.Helper()
	var envelope destinationEnvelope
	decodeBody(testInstance, label, body, &envelope)
	return envelope.Destination
}

func operatorPendingWebhook(testInstance *testing.T, extra map[string]any) string {
	testInstance.Helper()
	name := "itest_" + randomSuffix(testInstance)
	body := map[string]any{"name": name, "type": registry.TypeWebhook}
	for key, value := range extra {
		body[key] = value
	}
	status, answer := adminRequest(testInstance, http.MethodPost, "/destinations", body)
	if status == http.StatusCreated {
		cleanupDestination(testInstance, name)
	}
	requireStatus(testInstance, "POST pending destination", status, http.StatusCreated, answer)
	return name
}

// pendingFillSigningSecret is the signing secret every first-URL fill in this file sends.
var pendingFillSigningSecret = ("sign" + strings.Repeat("z", signingSecretLength))[:signingSecretLength]

func fillSecrets(url string) map[string]any {
	return map[string]any{"secrets": map[string]string{"url": url, "signing_secret": pendingFillSigningSecret}}
}

func TestOperatorPendingCreateThenFirstURLPatchAndResave(testInstance *testing.T) {
	waitForReady(testInstance)
	testInstance.Parallel()
	name := operatorPendingWebhook(testInstance, map[string]any{"kind": registry.KindBusiness})

	status, body := adminRequest(testInstance, http.MethodGet, "/destinations/"+name, nil)
	requireStatus(testInstance, "GET pending", status, http.StatusOK, body)
	view := decodeDestination(testInstance, "GET pending", body)
	if !view.Pending || view.State != registry.StatePending || len(view.Secrets) != 0 || view.FilledBy != nil {
		testInstance.Fatalf("pending view = %+v", view)
	}
	stored := readStoredRow(testInstance, name)
	if !stored.pending || stored.filledBy != "-" || stored.kind != registry.KindBusiness || stored.lastChangedBy != registry.ActorOperator {
		testInstance.Fatalf("stored pending row = %+v", stored)
	}

	// A config-only patch keeps the row pending.
	status, body = adminRequest(testInstance, http.MethodPatch, "/destinations/"+name, map[string]any{"config": map[string]string{}})
	requireStatus(testInstance, "PATCH config only", status, http.StatusOK, body)
	if !decodeDestination(testInstance, "PATCH config only", body).Pending {
		testInstance.Fatal("a config-only patch made the row non-pending")
	}

	status, body = adminRequest(testInstance, http.MethodPatch, "/destinations/"+name, fillSecrets(operatorFillURL))
	requireStatus(testInstance, "PATCH first URL", status, http.StatusOK, body)
	view = decodeDestination(testInstance, "PATCH first URL", body)
	if view.State != registry.StateActive || view.Pending {
		testInstance.Fatalf("filled view = %+v, want active", view)
	}
	if stored = readStoredRow(testInstance, name); stored.pending || stored.filledBy != registry.ActorOperator {
		testInstance.Fatalf("stored filled row = %+v", stored)
	}
	assertSecretsSealedAtRest(testInstance, name, pendingFillSigningSecret)

	// An operator PATCH may change the kind and records itself as the last changer.
	filledView := view
	status, body = adminRequest(testInstance, http.MethodPatch, "/destinations/"+name, map[string]string{"kind": registry.KindHealth})
	requireStatus(testInstance, "PATCH kind", status, http.StatusOK, body)
	changedView := decodeDestination(testInstance, "PATCH kind", body)
	if changedView.ID != filledView.ID || changedView.Kind != registry.KindHealth || changedView.LastChangedBy != registry.ActorOperator {
		testInstance.Fatalf("kind patch view = %+v, want id %d, kind health, last changed by operator", changedView, filledView.ID)
	}
	if len(changedView.Secrets) == 0 || len(changedView.Secrets) != len(filledView.Secrets) {
		testInstance.Fatalf("kind patch secrets = %v, want the masked secrets %v", changedView.Secrets, filledView.Secrets)
	}
	for key, masked := range filledView.Secrets {
		if changedView.Secrets[key] != masked {
			testInstance.Fatalf("kind patch changed masked secret %q: %q, want %q", key, changedView.Secrets[key], masked)
		}
	}
	if stored = readStoredRow(testInstance, name); stored.kind != registry.KindHealth || stored.lastChangedBy != registry.ActorOperator {
		testInstance.Fatalf("stored row after the kind patch = %+v", stored)
	}
}

func TestPendingCreateValidationAndKind(testInstance *testing.T) {
	waitForReady(testInstance)
	testInstance.Parallel()
	name := "itest_" + randomSuffix(testInstance)

	status, body := adminRequest(testInstance, http.MethodPost, "/destinations", map[string]any{
		"name": name, "type": registry.TypeNtfy})
	requireStatus(testInstance, "ntfy without topic", status, http.StatusBadRequest, body)
	status, body = adminRequest(testInstance, http.MethodPost, "/destinations", map[string]any{
		"name": name, "type": registry.TypeWebhook, "secrets": map[string]string{"signing_secret": strings.Repeat("s", 40)}})
	requireStatus(testInstance, "webhook with only a signing secret", status, http.StatusBadRequest, body)
	status, body = adminRequest(testInstance, http.MethodPost, "/destinations", map[string]any{
		"name": name, "type": registry.TypeWebhook, "kind": "weird"})
	requireStatus(testInstance, "unknown kind", status, http.StatusBadRequest, body)
	requireErrorMessage(testInstance, "unknown kind", body, invalidKindMessage)
	status, body = adminRequest(testInstance, http.MethodPost, "/destinations", map[string]any{
		"name": name, "type": registry.TypeWebhook, "manifest_declared": true})
	requireStatus(testInstance, "operator manifest_declared", status, http.StatusBadRequest, body)
}

func TestManifestFormIsAppOnlyAndReadsBackOnBothSurfaces(testInstance *testing.T) {
	testInstance.Parallel()
	rig := newAppDestinationsRig(testInstance)

	// An operator create carrying manifest_form is refused before the service.
	status, body := adminRequest(testInstance, http.MethodPost, "/destinations", map[string]any{
		"name": "itest_" + randomSuffix(testInstance), "type": registry.TypeWebhook, "manifest_form": registry.ManifestFormEnv})
	requireStatus(testInstance, "operator manifest_form", status, http.StatusBadRequest, body)
	requireErrorMessage(testInstance, "operator manifest_form", body, "manifest_form is set by app keys only")

	name := rig.appA + "_form"
	status, body = rig.as(rig.appA, http.MethodPost, "", map[string]any{
		"name": name, "type": registry.TypeWebhook, "kind": registry.KindBusiness, "manifest_form": registry.ManifestFormRuntime})
	if status == http.StatusCreated {
		cleanupDestination(testInstance, name)
	}
	requireStatus(testInstance, "app create with runtime", status, http.StatusCreated, body)
	requireManifestForm(testInstance, "app create", decodeDestination(testInstance, "app create", body), registry.ManifestFormRuntime)

	status, body = rig.as(rig.appA, http.MethodGet, "/"+name, nil)
	requireStatus(testInstance, "app GET", status, http.StatusOK, body)
	requireManifestForm(testInstance, "app GET", decodeDestination(testInstance, "app GET", body), registry.ManifestFormRuntime)
	status, body = adminRequest(testInstance, http.MethodGet, "/destinations/"+name, nil)
	requireStatus(testInstance, "admin GET", status, http.StatusOK, body)
	requireManifestForm(testInstance, "admin GET", decodeDestination(testInstance, "admin GET", body), registry.ManifestFormRuntime)
	status, body = adminRequest(testInstance, http.MethodGet, "/destinations", nil)
	requireStatus(testInstance, "admin list", status, http.StatusOK, body)
	var envelope adminDestinationsEnvelope
	decodeBody(testInstance, "admin list", body, &envelope)
	listed, found := findListed(envelope.Destinations, name)
	if !found {
		testInstance.Fatalf("admin list is missing %s", name)
	}
	requireManifestForm(testInstance, "admin list", listed.DestinationView, registry.ManifestFormRuntime)

	// An invalid form is a 400 and stores nothing.
	status, body = rig.as(rig.appA, http.MethodPatch, "/"+name, map[string]any{"manifest_form": "bogus"})
	requireStatus(testInstance, "app invalid form", status, http.StatusBadRequest, body)
	requireErrorMessage(testInstance, "app invalid form", body, "invalid manifest_form")

	// A form-only PATCH converges the form and leaves the last-changed bookkeeping alone.
	changedBefore := psql(testInstance, "select last_changed_by || '/' || last_changed_at from destinations where name = '"+name+"'")
	status, body = rig.as(rig.appA, http.MethodPatch, "/"+name, map[string]any{"manifest_form": registry.ManifestFormEnv})
	requireStatus(testInstance, "app PATCH to env", status, http.StatusOK, body)
	requireManifestForm(testInstance, "app PATCH", decodeDestination(testInstance, "app PATCH", body), registry.ManifestFormEnv)
	changedAfter := psql(testInstance, "select last_changed_by || '/' || last_changed_at from destinations where name = '"+name+"'")
	if changedAfter != changedBefore {
		testInstance.Fatalf("last_changed after a form-only PATCH = %q, want unchanged %q", changedAfter, changedBefore)
	}
}

func requireManifestForm(testInstance *testing.T, label string, view registry.DestinationView, want string) {
	testInstance.Helper()
	if view.ManifestForm == nil || *view.ManifestForm != want {
		testInstance.Fatalf("%s manifest_form = %v, want %q", label, view.ManifestForm, want)
	}
}

func TestCreateDisabledRecordsTheCreatingActorOnBothPaths(testInstance *testing.T) {
	testInstance.Parallel()
	rig := newAppDestinationsRig(testInstance)
	operatorName := operatorPendingWebhook(testInstance, map[string]any{"enabled": false})
	appName := rig.appA + "_off"

	status, body := rig.as(rig.appA, http.MethodPost, "", map[string]any{
		"name": appName, "type": registry.TypeWebhook, "enabled": false, "kind": registry.KindBusiness})
	if status == http.StatusCreated {
		cleanupDestination(testInstance, appName)
	}
	requireStatus(testInstance, "app create disabled", status, http.StatusCreated, body)

	if view := decodeDestination(testInstance, "app create", body); view.State != registry.StateDisabled || view.DisabledReason != nil {
		testInstance.Fatalf("app view = %+v, want disabled with no reason", view)
	}
	if stored := readStoredRow(testInstance, operatorName); stored.disabledBy != registry.ActorOperator || stored.disabledReason != "-" {
		testInstance.Fatalf("operator stored row = %+v", stored)
	}
	if stored := readStoredRow(testInstance, appName); stored.disabledBy != registry.ActorApp || stored.disabledReason != "-" {
		testInstance.Fatalf("app stored row = %+v", stored)
	}

	// The first URL fills a disabled pending row and it stays disabled.
	status, body = rig.as(rig.appA, http.MethodPatch, "/"+appName, fillSecrets(publicWebhookURL))
	requireStatus(testInstance, "app first URL on a disabled row", status, http.StatusOK, body)
	if view := decodeDestination(testInstance, "app fill", body); view.State != registry.StateDisabled || view.Pending {
		testInstance.Fatalf("filled disabled view = %+v", view)
	}
}

func TestAppFirstURLPatchFillsAndOperatorResaveTakesOverFilledBy(testInstance *testing.T) {
	testInstance.Parallel()
	rig := newAppDestinationsRig(testInstance)
	name := rig.appA + "_hook"
	status, body := rig.as(rig.appA, http.MethodPost, "", map[string]any{
		"name": name, "type": registry.TypeWebhook, "kind": registry.KindBusiness})
	if status == http.StatusCreated {
		cleanupDestination(testInstance, name)
	}
	requireStatus(testInstance, "app pending create", status, http.StatusCreated, body)
	if stored := readStoredRow(testInstance, name); !stored.pending || stored.lastChangedBy != registry.ActorApp {
		testInstance.Fatalf("stored pending app row = %+v", stored)
	}

	// An app-supplied private URL is refused on the first fill, the row stays pending.
	status, body = rig.as(rig.appA, http.MethodPatch, "/"+name, fillSecrets(privateWebhookURL))
	rig.requireRefused("fill with a private URL", status, body, http.StatusBadRequest, notPublicMessage)
	if !readStoredRow(testInstance, name).pending {
		testInstance.Fatal("a refused fill made the row non-pending")
	}

	status, body = rig.as(rig.appA, http.MethodPatch, "/"+name, fillSecrets(publicWebhookURL))
	requireStatus(testInstance, "app first URL", status, http.StatusOK, body)
	if view := decodeDestination(testInstance, "app fill", body); view.State != registry.StateActive {
		testInstance.Fatalf("filled view = %+v", view)
	}
	if stored := readStoredRow(testInstance, name); stored.filledBy != registry.ActorApp {
		testInstance.Fatalf("stored row after the app fill = %+v", stored)
	}

	status, body = adminRequest(testInstance, http.MethodPatch, "/destinations/"+name, map[string]any{
		"secrets": map[string]string{"url": publicWebhookURL}})
	requireStatus(testInstance, "operator re-save", status, http.StatusOK, body)
	if stored := readStoredRow(testInstance, name); stored.filledBy != registry.ActorOperator || stored.lastChangedBy != registry.ActorOperator {
		testInstance.Fatalf("stored row after the operator re-save = %+v", stored)
	}
}

func TestDisablingADisabledRowKeepsTheDisablerUnlessTheOperatorTakesOver(testInstance *testing.T) {
	testInstance.Parallel()
	rig := newAppDestinationsRig(testInstance)
	name := rig.appA + "_hook"
	status, body := rig.as(rig.appA, http.MethodPost, "", map[string]any{
		"name": name, "type": registry.TypeWebhook, "kind": registry.KindBusiness})
	if status == http.StatusCreated {
		cleanupDestination(testInstance, name)
	}
	requireStatus(testInstance, "app pending create", status, http.StatusCreated, body)

	status, body = rig.as(rig.appA, http.MethodPatch, "/"+name, map[string]any{"enabled": false})
	requireStatus(testInstance, "app disable", status, http.StatusOK, body)
	status, body = rig.as(rig.appA, http.MethodPatch, "/"+name, map[string]any{"enabled": false})
	requireStatus(testInstance, "app disable again", status, http.StatusOK, body)
	if stored := readStoredRow(testInstance, name); stored.disabledBy != registry.ActorApp {
		testInstance.Fatalf("app re-disable changed disabled_by: %+v", stored)
	}

	status, body = adminRequest(testInstance, http.MethodPatch, "/destinations/"+name, map[string]any{"enabled": false})
	requireStatus(testInstance, "operator disable", status, http.StatusOK, body)
	if stored := readStoredRow(testInstance, name); stored.disabledBy != registry.ActorOperator || stored.disabledReason != "-" {
		testInstance.Fatalf("operator takeover = %+v", stored)
	}

	status, body = adminRequest(testInstance, http.MethodPatch, "/destinations/"+name, map[string]any{"enabled": true})
	requireStatus(testInstance, "operator enable", status, http.StatusOK, body)
	if stored := readStoredRow(testInstance, name); stored.disabledBy != "-" || stored.disabledReason != "-" {
		testInstance.Fatalf("enable left a disabler: %+v", stored)
	}
}

func TestRotateOfAPendingWebhookIs409WithACodeAndDiscordStays422(testInstance *testing.T) {
	waitForReady(testInstance)
	testInstance.Parallel()
	hook := operatorPendingWebhook(testInstance, nil)
	discord := "itest_" + randomSuffix(testInstance)
	status, body := adminRequest(testInstance, http.MethodPost, "/destinations", map[string]any{
		"name": discord, "type": registry.TypeDiscord})
	if status == http.StatusCreated {
		cleanupDestination(testInstance, discord)
	}
	requireStatus(testInstance, "pending discord create", status, http.StatusCreated, body)

	status, body = adminRequest(testInstance, http.MethodPost, "/destinations/"+hook+"/rotate-secret", map[string]int{"overlap_hours": 24})
	requireStatus(testInstance, "rotate pending webhook", status, http.StatusConflict, body)
	requireErrorMessage(testInstance, "rotate pending webhook", body, pendingMessage)
	requireErrorCode(testInstance, "rotate pending webhook", body, pendingCode)
	if !readStoredRow(testInstance, hook).pending {
		testInstance.Fatal("a refused rotate changed the row")
	}

	status, body = adminRequest(testInstance, http.MethodPost, "/destinations/"+discord+"/rotate-secret", map[string]int{"overlap_hours": 24})
	requireStatus(testInstance, "rotate pending discord", status, http.StatusUnprocessableEntity, body)
	requireErrorMessage(testInstance, "rotate pending discord", body, "destination type does not support rotation")
}
