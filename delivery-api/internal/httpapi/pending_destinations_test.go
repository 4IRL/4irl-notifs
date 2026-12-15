package httpapi

import (
	"net/http"
	"reflect"
	"testing"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
)

const (
	pendingErrBody          = `{"error":"destination has no URL yet","code":"destination_pending"}` + "\n"
	manifestAppOnlyBody     = `{"error":"manifest_declared is set by app keys only"}` + "\n"
	manifestFormAppOnlyBody = `{"error":"manifest_form is set by app keys only"}` + "\n"
	manifestOnlyTrueBody    = `{"error":"manifest_declared can only be set to true"}` + "\n"
	adminDestinationsPath   = "/v1/admin/destinations"
	adminDestinationPath    = "/v1/admin/destinations/hook"
	adminPendingCreateBody  = `{"name":"hook","type":"webhook","kind":"business"}`
	adminKindPatchBody      = `{"kind":"business"}`
	adminManifestCreateBody = `{"name":"hook","type":"webhook","manifest_declared":true}`
	adminManifestPatchBody  = `{"manifest_declared":false}`
)

func TestAdminCreateAndPatchDecodeKind(testInstance *testing.T) {
	fake := &fakeRegistry{createDestinationResult: sampleDestinationView(), updateDestinationResult: sampleDestinationView()}

	createRecorder := serveAdmin(fake, nil, http.MethodPost, adminDestinationsPath, adminPendingCreateBody)
	patchRecorder := serveAdmin(fake, nil, http.MethodPatch, adminDestinationPath, adminKindPatchBody)

	if createRecorder.Code != http.StatusCreated || patchRecorder.Code != http.StatusOK {
		testInstance.Fatalf("create %d, patch %d: %s %s", createRecorder.Code, patchRecorder.Code,
			createRecorder.Body.String(), patchRecorder.Body.String())
	}
	wantCreate := []registry.DestinationInput{{Name: "hook", Type: "webhook", Kind: "business"}}
	if !reflect.DeepEqual(fake.createDestinationCalls, wantCreate) {
		testInstance.Fatalf("create calls = %+v, want %+v", fake.createDestinationCalls, wantCreate)
	}
	business := "business"
	if len(fake.updateDestinationCalls) != 1 || !reflect.DeepEqual(fake.updateDestinationCalls[0].patch.Kind, &business) {
		testInstance.Fatalf("update calls = %+v, want the kind decoded", fake.updateDestinationCalls)
	}
}

func TestAdminRefusesManifestDeclaredBeforeTheService(testInstance *testing.T) {
	fake := &fakeRegistry{createDestinationResult: sampleDestinationView(), updateDestinationResult: sampleDestinationView()}

	createRecorder := serveAdmin(fake, nil, http.MethodPost, adminDestinationsPath, adminManifestCreateBody)
	patchRecorder := serveAdmin(fake, nil, http.MethodPatch, adminDestinationPath, adminManifestPatchBody)

	assertResponse(testInstance, createRecorder, http.StatusBadRequest, manifestAppOnlyBody)
	assertResponse(testInstance, patchRecorder, http.StatusBadRequest, manifestAppOnlyBody)
	if len(fake.createDestinationCalls) != 0 || len(fake.updateDestinationCalls) != 0 {
		testInstance.Fatal("a refused manifest_declared reached the service")
	}
}

func TestAdminRefusesManifestFormBeforeTheService(testInstance *testing.T) {
	fake := &fakeRegistry{createDestinationResult: sampleDestinationView(), updateDestinationResult: sampleDestinationView()}

	createRecorder := serveAdmin(fake, nil, http.MethodPost, adminDestinationsPath, `{"name":"hook","type":"webhook","manifest_form":"env"}`)
	patchRecorder := serveAdmin(fake, nil, http.MethodPatch, adminDestinationPath, `{"manifest_form":"runtime"}`)

	assertResponse(testInstance, createRecorder, http.StatusBadRequest, manifestFormAppOnlyBody)
	assertResponse(testInstance, patchRecorder, http.StatusBadRequest, manifestFormAppOnlyBody)
	if len(fake.createDestinationCalls) != 0 || len(fake.updateDestinationCalls) != 0 {
		testInstance.Fatal("a refused manifest_form reached the service")
	}
}

func TestAppRoutesDecodeManifestForm(testInstance *testing.T) {
	apps := &fakeAppRegistry{createResult: sampleAppDestinationView(), updateResult: sampleAppDestinationView()}
	rig := newAppRig(apps)

	rig.serve(http.MethodPost, appDestinationsPath, `{"name":"urls4irl_hook","type":"webhook","manifest_form":"runtime"}`, bearerKey)
	rig.serve(http.MethodPatch, appDestinationPath, `{"manifest_form":"env"}`, bearerKey)

	runtimeForm, envForm := "runtime", "env"
	wantCreate := []appCreateCall{{appID: keyApp, input: registry.DestinationInput{
		Name: "urls4irl_hook", Type: "webhook", ManifestForm: &runtimeForm,
	}}}
	if !reflect.DeepEqual(apps.createCalls, wantCreate) {
		testInstance.Fatalf("create calls = %+v, want %+v", apps.createCalls, wantCreate)
	}
	if len(apps.updateCalls) != 1 || !reflect.DeepEqual(apps.updateCalls[0].patch, registry.DestinationPatch{ManifestForm: &envForm}) {
		testInstance.Fatalf("update calls = %+v, want a form-only patch", apps.updateCalls)
	}
}

func TestAppRoutesAnswer400ForAnInvalidManifestForm(testInstance *testing.T) {
	apps := failingAppRegistry(&registry.ValidationError{Message: "invalid manifest_form"})
	rig := newAppRig(apps)

	createRecorder := rig.serve(http.MethodPost, appDestinationsPath,
		`{"name":"urls4irl_hook","type":"webhook","manifest_form":"bogus"}`, bearerKey)
	patchRecorder := rig.serve(http.MethodPatch, appDestinationPath, `{"manifest_form":"bogus"}`, bearerKey)

	assertResponse(testInstance, createRecorder, http.StatusBadRequest, `{"error":"invalid manifest_form"}`+"\n")
	assertResponse(testInstance, patchRecorder, http.StatusBadRequest, `{"error":"invalid manifest_form"}`+"\n")
}

func TestAppPatchOfAForeignRowStill404sWithAManifestForm(testInstance *testing.T) {
	rig := newAppRig(failingAppRegistry(registry.ErrDestinationNotFound))

	recorder := rig.serve(http.MethodPatch, appDestinationPath, `{"manifest_form":"bogus"}`, bearerKey)

	if recorder.Code != http.StatusNotFound {
		testInstance.Fatalf("status = %d, want 404: %s", recorder.Code, recorder.Body.String())
	}
}

func TestAdminMapsDestinationPendingWithACode(testInstance *testing.T) {
	fake := failingRegistry(registry.ErrDestinationPending)

	recorder := serveAdmin(fake, nil, http.MethodPost, adminDestinationPath+"/rotate-secret", `{"overlap_hours":24}`)

	assertResponse(testInstance, recorder, http.StatusConflict, pendingErrBody)
}

func TestAdminExistingErrorBodiesCarryNoCode(testInstance *testing.T) {
	conflict := serveAdmin(failingRegistry(registry.ErrDestinationExists), nil, http.MethodPost,
		adminDestinationsPath, adminPendingCreateBody)
	invalid := serveAdmin(failingRegistry(&registry.ValidationError{Message: "invalid kind"}), nil, http.MethodPost,
		adminDestinationsPath, adminPendingCreateBody)

	assertResponse(testInstance, conflict, http.StatusConflict, `{"error":"destination already exists"}`+"\n")
	assertResponse(testInstance, invalid, http.StatusBadRequest, `{"error":"invalid kind"}`+"\n")
}

func TestAppRoutesDecodeKindAndManifestDeclared(testInstance *testing.T) {
	apps := &fakeAppRegistry{createResult: sampleAppDestinationView(), updateResult: sampleAppDestinationView()}
	rig := newAppRig(apps)

	rig.serve(http.MethodPost, appDestinationsPath,
		`{"name":"urls4irl_hook","type":"webhook","kind":"business","manifest_declared":true}`, bearerKey)
	rig.serve(http.MethodPatch, appDestinationPath, `{"kind":"business","manifest_declared":true}`, bearerKey)

	wantCreate := []appCreateCall{{appID: keyApp, input: registry.DestinationInput{
		Name: "urls4irl_hook", Type: "webhook", Kind: "business", ManifestDeclared: true,
	}}}
	if !reflect.DeepEqual(apps.createCalls, wantCreate) {
		testInstance.Fatalf("create calls = %+v, want %+v", apps.createCalls, wantCreate)
	}
	business, declared := "business", true
	wantPatch := registry.DestinationPatch{Kind: &business, ManifestDeclared: &declared}
	if len(apps.updateCalls) != 1 || !reflect.DeepEqual(apps.updateCalls[0].patch, wantPatch) {
		testInstance.Fatalf("update calls = %+v, want patch %+v", apps.updateCalls, wantPatch)
	}
}

func TestAppPatchDecodesMarkerOnlyBodyToAPatchWithNoOtherField(testInstance *testing.T) {
	apps := &fakeAppRegistry{updateResult: sampleAppDestinationView()}
	rig := newAppRig(apps)

	rig.serve(http.MethodPatch, appDestinationPath, `{"manifest_declared":true}`, bearerKey)

	if len(apps.updateCalls) != 1 {
		testInstance.Fatalf("update calls = %d, want 1", len(apps.updateCalls))
	}
	patch := apps.updateCalls[0].patch
	declared := true
	if !reflect.DeepEqual(patch, registry.DestinationPatch{ManifestDeclared: &declared}) {
		testInstance.Fatalf("patch = %+v, want only ManifestDeclared set", patch)
	}
	if patch.Kind != nil || patch.Enabled != nil || patch.Config != nil || patch.Secrets != nil {
		testInstance.Fatalf("marker-only patch carried another field: %+v", patch)
	}
}

func TestAppPatchRefusesManifestDeclaredFalseBeforeTheService(testInstance *testing.T) {
	apps := &fakeAppRegistry{updateResult: sampleAppDestinationView()}
	rig := newAppRig(apps)

	recorder := rig.serve(http.MethodPatch, appDestinationPath, `{"manifest_declared":false}`, bearerKey)

	assertResponse(testInstance, recorder, http.StatusBadRequest, manifestOnlyTrueBody)
	if len(apps.updateCalls) != 0 {
		testInstance.Fatal("manifest_declared false reached the service")
	}
}

func TestAppRoutesMapDestinationPendingWithACode(testInstance *testing.T) {
	rig := newAppRig(failingAppRegistry(registry.ErrDestinationPending))

	recorder := rig.serve(http.MethodPost, appDestinationPath+"/rotate-secret", `{"overlap_hours":24}`, bearerKey)

	assertResponse(testInstance, recorder, http.StatusConflict, pendingErrBody)
}
