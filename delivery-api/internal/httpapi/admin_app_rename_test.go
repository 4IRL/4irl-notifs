package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/apprename"
)

// The production service must satisfy the handler's interface.
var _ AppRename = (*apprename.Service)(nil)

type fakeAppRename struct {
	result apprename.Result
	err    error
	calls  []apprename.Request
}

func (fake *fakeAppRename) Rename(_ context.Context, request apprename.Request) (apprename.Result, error) {
	fake.calls = append(fake.calls, request)
	return fake.result, fake.err
}

func renameServer(fake *fakeAppRename) *Server {
	config := ServerConfig{}
	if fake != nil {
		config.AppRename = fake
	}
	return NewServer(config)
}

func postRename(server *Server, appID, body string) *httptest.ResponseRecorder {
	request := httptest.NewRequest(http.MethodPost, "/v1/admin/apps/"+appID+"/rename", strings.NewReader(body))
	recorder := httptest.NewRecorder()
	server.Handler().ServeHTTP(recorder, request)
	return recorder
}

const validRenameBody = `{"app_id":"apps_birthdays","new_app_id":"apps_dates","dry_run":true}`

func TestAdminRenameAppBadBodiesNeverReachTheService(testInstance *testing.T) {
	cases := []struct {
		name string
		body string
	}{
		{"empty body", ``},
		{"empty object", `{}`},
		{"body id mismatch", `{"app_id":"other","new_app_id":"apps_dates","dry_run":true}`},
		{"unknown field", `{"app_id":"apps_birthdays","new_app_id":"apps_dates","dryrun":true}`},
		{"missing dry_run", `{"app_id":"apps_birthdays","new_app_id":"apps_dates"}`},
		{"null dry_run", `{"app_id":"apps_birthdays","new_app_id":"apps_dates","dry_run":null}`},
		{"not json", `nope`},
	}
	for _, testCase := range cases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			fake := &fakeAppRename{}
			recorder := postRename(renameServer(fake), "apps_birthdays", testCase.body)
			if recorder.Code != http.StatusBadRequest || len(fake.calls) != 0 {
				subTest.Fatalf("status = %d calls = %v, want 400 and no calls", recorder.Code, fake.calls)
			}
		})
	}
	fake := &fakeAppRename{}
	recorder := postRename(renameServer(fake), "apps_birthdays", `{"app_id":"apps_birthdays","new_app_id":"apps_dates"}`)
	if !strings.Contains(recorder.Body.String(), errMsgRenameDryRunRequired) {
		testInstance.Fatalf("body = %q, want the dry_run message", recorder.Body.String())
	}
	recorder = postRename(renameServer(fake), "apps_birthdays", `{"app_id":"other","new_app_id":"apps_dates","dry_run":true}`)
	if !strings.Contains(recorder.Body.String(), errMsgRenameConfirm) {
		testInstance.Fatalf("body = %q, want the confirm message", recorder.Body.String())
	}
}

func TestAdminRenameAppOversizedBodyIs413(testInstance *testing.T) {
	fake := &fakeAppRename{}
	body := `{"app_id":"apps_birthdays","new_app_id":"` + strings.Repeat("a", maxAdminBodyBytes+10) + `","dry_run":true}`
	recorder := postRename(renameServer(fake), "apps_birthdays", body)
	if recorder.Code != http.StatusRequestEntityTooLarge || len(fake.calls) != 0 {
		testInstance.Fatalf("status = %d calls = %v, want 413 and no calls", recorder.Code, fake.calls)
	}
	if !strings.Contains(recorder.Body.String(), errMsgBodyTooLarge) {
		testInstance.Fatalf("body = %q, want %q", recorder.Body.String(), errMsgBodyTooLarge)
	}
}

func TestAdminRenameAppInvalidPathIDIs400WithNoCall(testInstance *testing.T) {
	for _, appID := range []string{"Bad-App", "_platform", "-x", strings.Repeat("a", 64)} {
		fake := &fakeAppRename{}
		recorder := postRename(renameServer(fake), appID, `{"app_id":"`+appID+`","new_app_id":"apps_dates","dry_run":true}`)
		if recorder.Code != http.StatusBadRequest || len(fake.calls) != 0 {
			testInstance.Fatalf("app %q: status = %d calls = %v, want 400 and no calls", appID, recorder.Code, fake.calls)
		}
	}
}

func TestAdminRenameAppPassesTheRequestAndReturnsTheResult(testInstance *testing.T) {
	fake := &fakeAppRename{result: apprename.Result{
		AppID: "apps_birthdays", NewAppID: "apps_dates", DryRun: false, Outcome: apprename.OutcomeRenamed,
		Moved:     apprename.Moved{Bindings: 1, Keys: 4, PersonalDestinations: 2, PersonalOptIns: 2, HeartbeatChecks: 1, SharedDestinations: 1, Messages: 17},
		Directory: apprename.DirectoryResult{Created: true, Deleted: true},
	}}

	recorder := postRename(renameServer(fake), "apps_birthdays", `{"app_id":"apps_birthdays","new_app_id":"apps_dates","dry_run":false}`)

	if recorder.Code != http.StatusOK {
		testInstance.Fatalf("status = %d, want 200", recorder.Code)
	}
	if fmt.Sprint(fake.calls) != fmt.Sprint([]apprename.Request{{AppID: "apps_birthdays", NewAppID: "apps_dates", DryRun: false}}) {
		testInstance.Fatalf("calls = %v", fake.calls)
	}
	var got map[string]any
	if err := json.Unmarshal(recorder.Body.Bytes(), &got); err != nil {
		testInstance.Fatalf("body: %v", err)
	}
	for _, key := range []string{"app_id", "new_app_id", "dry_run", "outcome", "moved", "pending_deliveries", "held_messages", "directory", "leftover_on_old_id"} {
		if _, ok := got[key]; !ok {
			testInstance.Fatalf("response lacks %q: %s", key, recorder.Body.String())
		}
	}
	if got["outcome"] != "renamed" || got["dry_run"] != false {
		testInstance.Fatalf("outcome/dry_run = %v/%v", got["outcome"], got["dry_run"])
	}
	moved, _ := got["moved"].(map[string]any)
	if moved["keys"] != float64(4) || moved["messages"] != float64(17) {
		testInstance.Fatalf("moved = %v", moved)
	}
	if !strings.Contains(recorder.Header().Get("Cache-Control"), "no-store") {
		testInstance.Fatalf("Cache-Control = %q, want no-store", recorder.Header().Get("Cache-Control"))
	}
}

func TestAdminRenameAppMapsEveryErrorToFixedMessages(testInstance *testing.T) {
	cases := []struct {
		name    string
		err     error
		status  int
		code    string
		message string
	}{
		{"invalid app id", apprename.ErrInvalidAppID, 400, "", "invalid app_id"},
		{"invalid new app id", apprename.ErrInvalidNewAppID, 400, "", "invalid new_app_id"},
		{"same app id", apprename.ErrSameAppID, 400, "", "new_app_id must differ from app_id"},
		{"not found", apprename.ErrNotFound, 404, "app_not_found", "app_id has nothing to rename"},
		{"target in use", apprename.ErrTargetInUse, 409, "target_in_use", "new_app_id is already in use"},
		{"owned objects", apprename.ErrOwnedObjects, 409, "owned_objects", "app owns destinations, routes or reminder data; rename unsupported"},
		{"reserved", apprename.ErrReservedAppID, 409, "reserved_app_id", "new_app_id is in a reserved or foreign registrar namespace"},
		{"pending", apprename.ErrPendingDeliveries, 409, "pending_deliveries", "app has undelivered messages; retry when the queue is empty"},
		{"prefix mismatch", apprename.ErrRegistrarPrefixMismatch, 409, "registrar_prefix_mismatch", "new_app_id must keep the registrar prefix"},
		{"directory missing", apprename.ErrDirectoryRowMissing, 409, "directory_row_missing", "no person-service row for app_id or new_app_id"},
		{"directory cleanup", apprename.ErrDirectoryCleanup, 503, "directory_cleanup_failed", "rename committed; directory cleanup failed, repeat the call"},
		{"unavailable", apprename.ErrUnavailable, 503, "", "app rename unavailable"},
		{"unclassified fails closed", errors.New("boom secret-detail"), 503, "", "app rename unavailable"},
		{"raw postgres unique violation fails closed", errors.New("ERROR: duplicate key value violates unique constraint (SQLSTATE 23505) secret-detail"), 503, "", "app rename unavailable"},
	}
	for _, testCase := range cases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			wrapped := fmt.Errorf("%w: secret-detail", testCase.err)
			if strings.Contains(testCase.err.Error(), "secret-detail") {
				wrapped = testCase.err
			}
			recorder := postRename(renameServer(&fakeAppRename{err: wrapped}), "apps_birthdays", validRenameBody)
			if recorder.Code != testCase.status {
				subTest.Fatalf("status = %d, want %d", recorder.Code, testCase.status)
			}
			var got map[string]any
			if err := json.Unmarshal(recorder.Body.Bytes(), &got); err != nil {
				subTest.Fatalf("body: %v", err)
			}
			if got["error"] != testCase.message {
				subTest.Fatalf("error = %v, want %q", got["error"], testCase.message)
			}
			gotCode, _ := got["code"].(string)
			if gotCode != testCase.code {
				subTest.Fatalf("code = %q, want %q", gotCode, testCase.code)
			}
			if strings.Contains(recorder.Body.String(), "secret-detail") {
				subTest.Fatalf("body leaks the cause: %q", recorder.Body.String())
			}
		})
	}
}

func TestAdminRenameAppRejectsGet(testInstance *testing.T) {
	fake := &fakeAppRename{}
	request := httptest.NewRequest(http.MethodGet, "/v1/admin/apps/x/rename", nil)
	recorder := httptest.NewRecorder()

	renameServer(fake).Handler().ServeHTTP(recorder, request)

	if recorder.Code != http.StatusMethodNotAllowed || len(fake.calls) != 0 {
		testInstance.Fatalf("status = %d calls = %v, want 405 and no calls", recorder.Code, fake.calls)
	}
}

func TestAdminRenameAppNilServiceIs503(testInstance *testing.T) {
	recorder := postRename(renameServer(nil), "apps_birthdays", validRenameBody)

	if recorder.Code != http.StatusServiceUnavailable || !strings.Contains(recorder.Body.String(), errMsgRenameUnavailable) {
		testInstance.Fatalf("status = %d body = %q, want 503 unavailable", recorder.Code, recorder.Body.String())
	}
	if !strings.Contains(recorder.Header().Get("Cache-Control"), "no-store") {
		testInstance.Fatalf("Cache-Control = %q, want no-store", recorder.Header().Get("Cache-Control"))
	}
}
