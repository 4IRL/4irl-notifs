//go:build integration

package integration

// End-to-end tests of GET/PUT /v1/apps/{app_id}/reminders/catalog against the live compose stack, with app
// keys from the dev token exchange: the absent catalog is 200 null, a valid PUT answers the canonical form,
// an invalid one is a 400 invalid_catalog that leaves the stored catalog alone, another app's key is a 403
// and never changes anything, and a PUT that drops a type replaces the document.

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
)

const (
	catalogPathSuffix  = "/reminders/catalog"
	invalidCatalogCode = "invalid_catalog"
)

type catalogEnvelope struct {
	Catalog json.RawMessage `json:"catalog"`
}

type catalogErrorBody struct {
	Error string `json:"error"`
	Code  string `json:"code"`
}

// catalogRig is two bound apps with a catalog-row cleanup registered for each.
type catalogRig struct {
	testInstance *testing.T
	appA, appB   string
}

func newCatalogRig(testInstance *testing.T) catalogRig {
	testInstance.Helper()
	waitForReady(testInstance)
	suffix := randomSuffix(testInstance)
	rig := catalogRig{
		testInstance: testInstance,
		appA:         appDestinationsAppPrefix + "ca" + suffix,
		appB:         appDestinationsAppPrefix + "cb" + suffix,
	}
	for _, app := range []string{rig.appA, rig.appB} {
		appKeyFor(testInstance, app) // binds first, so the cleanup below runs before the unbind
		testInstance.Cleanup(func() {
			psql(testInstance, fmt.Sprintf("DELETE FROM reminder_catalogs WHERE app_id = '%s'", app))
		})
	}
	return rig
}

// call sends one catalog request as keyApp against pathApp's catalog.
func (rig catalogRig) call(keyApp, pathApp, method string, body any) (int, []byte) {
	rig.testInstance.Helper()
	return apiRequestWithAuthorization(rig.testInstance, bearer(appKeyFor(rig.testInstance, keyApp)),
		method, "/v1/apps/"+pathApp+catalogPathSuffix, body)
}

// catalogOf decodes the catalog member of a 200 body as a compact string ("null" when absent).
func catalogOf(testInstance *testing.T, body []byte) string {
	testInstance.Helper()
	var envelope catalogEnvelope
	decodeBody(testInstance, "catalog envelope", body, &envelope)
	return string(envelope.Catalog)
}

func catalogDocument(typeIDs ...string) map[string]any {
	types := make([]map[string]any, 0, len(typeIDs))
	for _, typeID := range typeIDs {
		types = append(types, map[string]any{
			"id":        typeID,
			"kind":      "ping",
			"stages":    []string{"due"},
			"templates": map[string]any{"title": "{label} is due", "body": "Due in {group}"},
		})
	}
	return map[string]any{"version": 1, "slot_minutes": 15, "types": types}
}

func TestRemindersCatalogLifecycle(testInstance *testing.T) {
	rig := newCatalogRig(testInstance)

	status, body := rig.call(rig.appA, rig.appA, http.MethodGet, nil)
	requireStatus(testInstance, "GET absent catalog", status, http.StatusOK, body)
	if got := catalogOf(testInstance, body); got != "null" {
		testInstance.Fatalf("absent catalog = %s, want null", got)
	}

	status, putBody := rig.call(rig.appA, rig.appA, http.MethodPut, catalogDocument("t1"))
	requireStatus(testInstance, "PUT valid catalog", status, http.StatusOK, putBody)
	stored := catalogOf(testInstance, putBody)
	for _, want := range []string{`"sends_per_tick":100`, `"expires_after_seconds":604800`, `"routing":"ntfy"`, `"cadence":{"every":"once"}`} {
		if !strings.Contains(stored, want) {
			testInstance.Errorf("canonical catalog lacks default %s: %s", want, stored)
		}
	}

	status, body = rig.call(rig.appA, rig.appA, http.MethodGet, nil)
	requireStatus(testInstance, "GET stored catalog", status, http.StatusOK, body)
	if got := catalogOf(testInstance, body); got != stored {
		testInstance.Fatalf("GET = %s, want the PUT response %s", got, stored)
	}

	// A PUT of the GET response reproduces the same document.
	var echoed catalogEnvelope
	decodeBody(testInstance, "echo", body, &echoed)
	status, again := rig.call(rig.appA, rig.appA, http.MethodPut, echoed.Catalog)
	requireStatus(testInstance, "repeated PUT", status, http.StatusOK, again)
	if got := catalogOf(testInstance, again); got != stored {
		testInstance.Fatalf("repeated PUT = %s, want %s", got, stored)
	}
}

func TestRemindersCatalogInvalidBodyLeavesStoredCatalog(testInstance *testing.T) {
	rig := newCatalogRig(testInstance)

	status, putBody := rig.call(rig.appA, rig.appA, http.MethodPut, catalogDocument("t1"))
	requireStatus(testInstance, "PUT valid catalog", status, http.StatusOK, putBody)
	stored := catalogOf(testInstance, putBody)

	invalid := catalogDocument("t1")
	invalid["slot_minutes"] = 7
	status, body := rig.call(rig.appA, rig.appA, http.MethodPut, invalid)
	requireStatus(testInstance, "PUT invalid catalog", status, http.StatusBadRequest, body)
	var refusal catalogErrorBody
	decodeBody(testInstance, "refusal", body, &refusal)
	if refusal.Code != invalidCatalogCode || !strings.HasPrefix(refusal.Error, "slot_minutes: ") {
		testInstance.Fatalf("refusal = %+v, want code %s on slot_minutes", refusal, invalidCatalogCode)
	}

	status, body = rig.call(rig.appA, rig.appA, http.MethodPut, []byte(`{"version":1,`))
	requireStatus(testInstance, "PUT malformed JSON", status, http.StatusBadRequest, body)

	status, body = rig.call(rig.appA, rig.appA, http.MethodGet, nil)
	requireStatus(testInstance, "GET after refusals", status, http.StatusOK, body)
	if got := catalogOf(testInstance, body); got != stored {
		testInstance.Fatalf("catalog after refused PUTs = %s, want %s", got, stored)
	}
}

func TestRemindersCatalogChannel(testInstance *testing.T) {
	rig := newCatalogRig(testInstance)
	withChannel := func(channel any) map[string]any {
		document := catalogDocument("t1")
		document["channel"] = channel
		return document
	}

	status, body := rig.call(rig.appA, rig.appA, http.MethodPut, withChannel("all"))
	requireStatus(testInstance, "PUT channel all", status, http.StatusOK, body)
	if stored := catalogOf(testInstance, body); !strings.Contains(stored, `"channel":"all"`) {
		testInstance.Fatalf("stored catalog lacks the channel: %s", stored)
	}
	status, body = rig.call(rig.appA, rig.appA, http.MethodGet, nil)
	requireStatus(testInstance, "GET channel all", status, http.StatusOK, body)
	stored := catalogOf(testInstance, body)
	if !strings.Contains(stored, `"channel":"all"`) {
		testInstance.Fatalf("GET lacks the channel: %s", stored)
	}

	// Every bad value is a 400 on channel and leaves the stored catalog alone.
	for _, bad := range []any{"", "All", "_x", "a-b", strings.Repeat("a", 33), nil, 7} {
		status, body = rig.call(rig.appA, rig.appA, http.MethodPut, withChannel(bad))
		requireStatus(testInstance, fmt.Sprintf("PUT channel %v", bad), status, http.StatusBadRequest, body)
		var refusal catalogErrorBody
		decodeBody(testInstance, "refusal", body, &refusal)
		if refusal.Code != invalidCatalogCode || !strings.HasPrefix(refusal.Error, "channel: ") {
			testInstance.Fatalf("refusal for %v = %+v, want code %s on channel", bad, refusal, invalidCatalogCode)
		}
	}

	// The topic {app}-{16}-{channel} may be 64 characters and no more.
	fits := 64 - len(rig.appA) - 18
	if fits < 1 || fits > 31 {
		testInstance.Fatalf("app id length %d leaves no room to test the topic limit", len(rig.appA))
	}
	status, body = rig.call(rig.appA, rig.appA, http.MethodPut, withChannel(strings.Repeat("c", fits)))
	requireStatus(testInstance, "PUT channel at the topic limit", status, http.StatusOK, body)
	status, body = rig.call(rig.appA, rig.appA, http.MethodPut, withChannel(strings.Repeat("c", fits+1)))
	requireStatus(testInstance, "PUT channel over the topic limit", status, http.StatusBadRequest, body)
	var refusal catalogErrorBody
	decodeBody(testInstance, "topic refusal", body, &refusal)
	if refusal.Code != invalidCatalogCode || !strings.HasPrefix(refusal.Error, "channel: ") {
		testInstance.Fatalf("topic refusal = %+v", refusal)
	}

	// The default channel, spelled out or omitted, reads back without the key.
	for _, explicit := range []bool{true, false} {
		document := catalogDocument("t1")
		if explicit {
			document["channel"] = "reminders"
		}
		status, body = rig.call(rig.appA, rig.appA, http.MethodPut, document)
		requireStatus(testInstance, "PUT default channel", status, http.StatusOK, body)
		if got := catalogOf(testInstance, body); strings.Contains(got, `"channel"`) {
			testInstance.Fatalf("default channel (explicit=%v) read back with a channel: %s", explicit, got)
		}
	}
}

func TestRemindersCatalogIsPerAppAndKeyProtected(testInstance *testing.T) {
	rig := newCatalogRig(testInstance)

	status, putBody := rig.call(rig.appA, rig.appA, http.MethodPut, catalogDocument("t1"))
	requireStatus(testInstance, "PUT as A", status, http.StatusOK, putBody)
	stored := catalogOf(testInstance, putBody)

	status, body := rig.call(rig.appB, rig.appA, http.MethodGet, nil)
	requireStatus(testInstance, "GET A's catalog with B's key", status, http.StatusForbidden, body)
	status, body = rig.call(rig.appB, rig.appA, http.MethodPut, catalogDocument("intruder"))
	requireStatus(testInstance, "PUT A's catalog with B's key", status, http.StatusForbidden, body)

	status, body = rig.call(rig.appA, rig.appA, http.MethodGet, nil)
	requireStatus(testInstance, "GET A after the refusals", status, http.StatusOK, body)
	if got := catalogOf(testInstance, body); got != stored {
		testInstance.Fatalf("A's catalog after B's attempts = %s, want %s", got, stored)
	}
	status, body = rig.call(rig.appB, rig.appB, http.MethodGet, nil)
	requireStatus(testInstance, "GET B's own catalog", status, http.StatusOK, body)
	if got := catalogOf(testInstance, body); got != "null" {
		testInstance.Fatalf("B's catalog = %s, want null", got)
	}

	for _, method := range []string{http.MethodGet, http.MethodPut} {
		status, body = apiRequestWithAuthorization(testInstance, "", method, "/v1/apps/"+rig.appA+catalogPathSuffix, nil)
		requireStatus(testInstance, method+" without a key", status, http.StatusUnauthorized, body)
	}
}

func TestRemindersCatalogPutDroppingATypeReplacesTheDocument(testInstance *testing.T) {
	rig := newCatalogRig(testInstance)

	status, body := rig.call(rig.appA, rig.appA, http.MethodPut, catalogDocument("t1", "t2"))
	requireStatus(testInstance, "PUT with t1 and t2", status, http.StatusOK, body)

	status, putBody := rig.call(rig.appA, rig.appA, http.MethodPut, catalogDocument("t2"))
	requireStatus(testInstance, "PUT dropping t1", status, http.StatusOK, putBody)
	second := catalogOf(testInstance, putBody)
	if strings.Contains(second, `"t1"`) || !strings.Contains(second, `"t2"`) {
		testInstance.Fatalf("second catalog should hold t2 and not t1: %s", second)
	}

	status, body = rig.call(rig.appA, rig.appA, http.MethodGet, nil)
	requireStatus(testInstance, "GET after the drop", status, http.StatusOK, body)
	if got := catalogOf(testInstance, body); got != second {
		testInstance.Fatalf("GET = %s, want the second catalog %s", got, second)
	}
}
