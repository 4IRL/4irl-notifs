package httpapi

import (
	"errors"
	"net/http"
	"reflect"
	"strings"
	"testing"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
)

const (
	sharedAppsPath       = "/v1/admin/destinations/ops_ntfy/shared-apps"
	sharedAppDeletePath  = sharedAppsPath + "/other_app"
	invalidJSONBodyReply = `{"error":"invalid JSON body"}` + "\n"
)

func TestSharedAppsAddAndRemoveCallTheService(testInstance *testing.T) {
	fake := &fakeRegistry{sharedAppResult: sampleDestinationView()}

	added := serveAdmin(fake, nil, http.MethodPost, sharedAppsPath, validSharedAppBody)
	assertResponse(testInstance, added, http.StatusOK, `{"destination":`+sampleDestinationJSON+"}\n")
	removed := serveAdmin(fake, nil, http.MethodDelete, sharedAppDeletePath, "")
	assertResponse(testInstance, removed, http.StatusOK, `{"destination":`+sampleDestinationJSON+"}\n")

	want := []sharedAppCall{
		{action: "add", name: "ops_ntfy", appID: "other_app"},
		{action: "remove", name: "ops_ntfy", appID: "other_app"},
	}
	if !reflect.DeepEqual(fake.sharedAppCalls, want) {
		testInstance.Fatalf("calls = %+v, want %+v", fake.sharedAppCalls, want)
	}
}

func TestSharedAppsDecodeFailureNeverReachesTheService(testInstance *testing.T) {
	for _, body := range []string{``, `{`, `{"app_id":"other_app","extra":1}`, `{"app_id":"other_app"} {}`} {
		fake := &fakeRegistry{}
		recorder := serveAdmin(fake, nil, http.MethodPost, sharedAppsPath, body)
		assertResponse(testInstance, recorder, http.StatusBadRequest, invalidJSONBodyReply)
		if fake.totalCalls() != 0 {
			testInstance.Fatalf("body %q reached the service", body)
		}
	}
	fake := &fakeRegistry{}
	recorder := serveAdmin(fake, nil, http.MethodPost, "/v1/admin/destinations/BAD%20NAME/shared-apps", validSharedAppBody)
	if recorder.Code != http.StatusBadRequest || fake.totalCalls() != 0 {
		testInstance.Fatalf("a malformed destination name reached the service: %d", recorder.Code)
	}
}

func TestSharedAppsErrorMappingsAreByteExact(testInstance *testing.T) {
	testCases := []struct {
		name       string
		err        error
		wantStatus int
		wantBody   string
	}{
		{name: "invalid app id", err: &registry.ValidationError{Message: "invalid app_id"},
			wantStatus: http.StatusBadRequest, wantBody: `{"error":"invalid app_id"}` + "\n"},
		{name: "unknown app", err: registry.ErrUnknownApp,
			wantStatus: http.StatusBadRequest, wantBody: `{"error":"unknown app"}` + "\n"},
		{name: "lookup unavailable", err: registry.ErrAppLookupUnavailable,
			wantStatus: http.StatusServiceUnavailable, wantBody: `{"error":"app lookup unavailable"}` + "\n"},
		{name: "operator destination", err: registry.ErrOperatorDestinationNotShareable,
			wantStatus: http.StatusBadRequest,
			wantBody:   `{"error":"operator destinations are usable by every app","code":"operator_destination_not_shareable"}` + "\n"},
		{name: "owner app", err: registry.ErrSharedAppIsOwner,
			wantStatus: http.StatusBadRequest,
			wantBody:   `{"error":"the owner app already uses this destination","code":"shared_app_is_owner"}` + "\n"},
		{name: "too many", err: &registry.ValidationError{Message: "too many shared apps"},
			wantStatus: http.StatusBadRequest, wantBody: `{"error":"too many shared apps"}` + "\n"},
		{name: "not found", err: registry.ErrDestinationNotFound,
			wantStatus: http.StatusNotFound, wantBody: `{"error":"` + errMsgDestinationNotFound + `"}` + "\n"},
		{name: "in use", err: &registry.SharedAppInUseError{AppID: "other_app", Checks: 2, Routes: 1},
			wantStatus: http.StatusConflict,
			wantBody: `{"error":"other_app still uses this destination in 2 heartbeat check(s) and 1 route(s)",` +
				`"code":"shared_app_in_use"}` + "\n"},
		{name: "store error is not leaked", err: errors.New("pq: password=hunter2"),
			wantStatus: http.StatusInternalServerError, wantBody: `{"error":"internal error"}` + "\n"},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			for _, request := range []struct{ method, path, body string }{
				{http.MethodPost, sharedAppsPath, validSharedAppBody},
				{http.MethodDelete, sharedAppDeletePath, ""},
			} {
				fake := &fakeRegistry{sharedAppErr: testCase.err}
				recorder := serveAdmin(fake, nil, request.method, request.path, request.body)
				assertResponse(subTest, recorder, testCase.wantStatus, testCase.wantBody)
				if strings.Contains(recorder.Body.String(), "hunter2") {
					subTest.Fatalf("store error leaked: %s", recorder.Body.String())
				}
			}
		})
	}
}

// An app (or onboarding) can never set shares: the admin PATCH and every app-key destination body refuse a
// shared_apps key through the strict decoder, before any service call.
func TestSharedAppsKeyIsRejectedOnEveryOtherWriteBody(testInstance *testing.T) {
	fake := &fakeRegistry{}
	patch := serveAdmin(fake, nil, http.MethodPatch, "/v1/admin/destinations/ops_ntfy", `{"shared_apps":["other_app"]}`)
	assertResponse(testInstance, patch, http.StatusBadRequest, invalidJSONBodyReply)
	create := serveAdmin(fake, nil, http.MethodPost, "/v1/admin/destinations",
		`{"name":"ops_ntfy","type":"ntfy","shared_apps":["other_app"]}`)
	assertResponse(testInstance, create, http.StatusBadRequest, invalidJSONBodyReply)
	if fake.totalCalls() != 0 {
		testInstance.Fatalf("the admin registry was called for a shared_apps body")
	}

	for _, request := range []struct{ method, path, body string }{
		{http.MethodPost, appDestinationsPath, `{"name":"urls4irl_hook","type":"webhook","shared_apps":["other_app"]}`},
		{http.MethodPatch, appDestinationPath, `{"shared_apps":["other_app"]}`},
	} {
		apps := &fakeAppRegistry{}
		rig := newAppRig(apps)
		recorder := rig.serve(request.method, request.path, request.body, bearerKey)
		assertResponse(testInstance, recorder, http.StatusBadRequest, invalidJSONBodyReply)
		if apps.totalCalls() != 0 {
			testInstance.Fatalf("%s %s reached the app registry with shared_apps", request.method, request.path)
		}
	}
}

// No app-key route exposes the share endpoints.
func TestAppRoutesDoNotExposeSharedApps(testInstance *testing.T) {
	for _, request := range []struct{ method, path string }{
		{http.MethodPost, appDestinationPath + "/shared-apps"},
		{http.MethodDelete, appDestinationPath + "/shared-apps/other_app"},
	} {
		apps := &fakeAppRegistry{}
		rig := newAppRig(apps)
		recorder := rig.serve(request.method, request.path, validSharedAppBody, bearerKey)
		if recorder.Code != http.StatusNotFound && recorder.Code != http.StatusMethodNotAllowed {
			testInstance.Fatalf("%s %s status = %d, want 404 or 405", request.method, request.path, recorder.Code)
		}
		if apps.totalCalls() != 0 {
			testInstance.Fatalf("%s %s reached the app registry", request.method, request.path)
		}
	}
}
