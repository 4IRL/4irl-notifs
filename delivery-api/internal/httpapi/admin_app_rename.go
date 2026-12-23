package httpapi

import (
	"context"
	"errors"
	"net/http"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/apprename"
)

// Client-safe messages of the operator app rename.
const (
	errMsgRenameConfirm          = "body app_id must repeat the path app_id"
	errMsgRenameInvalidNewAppID  = "invalid new_app_id"
	errMsgRenameSameAppID        = "new_app_id must differ from app_id"
	errMsgRenameDryRunRequired   = "dry_run is required"
	errMsgRenameNotFound         = "app_id has nothing to rename"
	errMsgRenameTargetInUse      = "new_app_id is already in use"
	errMsgRenameOwnedObjects     = "app owns destinations, routes or reminder data; rename unsupported"
	errMsgRenameReserved         = "new_app_id is in a reserved or foreign registrar namespace"
	errMsgRenamePending          = "app has undelivered messages; retry when the queue is empty"
	errMsgRenamePrefixMismatch   = "new_app_id must keep the registrar prefix"
	errMsgRenameDirectoryMissing = "no person-service row for app_id or new_app_id"
	errMsgRenameDirectoryCleanup = "rename committed; directory cleanup failed, repeat the call"
	errMsgRenameUnavailable      = "app rename unavailable"
)

// Machine-readable codes of the operator app rename refusals.
const (
	codeRenameNotFound         = "app_not_found"
	codeRenameTargetInUse      = "target_in_use"
	codeRenameOwnedObjects     = "owned_objects"
	codeRenameReserved         = "reserved_app_id"
	codeRenamePending          = "pending_deliveries"
	codeRenamePrefixMismatch   = "registrar_prefix_mismatch"
	codeRenameDirectoryMissing = "directory_row_missing"
	codeRenameDirectoryCleanup = "directory_cleanup_failed"
)

// adminRenameAppRequestBody is the body of the rename. DryRun is a pointer so a missing field is a 400, never
// a silent real run.
type adminRenameAppRequestBody struct {
	AppID    string `json:"app_id"`
	NewAppID string `json:"new_app_id"`
	DryRun   *bool  `json:"dry_run"`
}

// AppRename moves an app id to a new id. *apprename.Service satisfies it.
type AppRename interface {
	Rename(ctx context.Context, request apprename.Request) (apprename.Result, error)
}

// requireAppRename answers 503 when no AppRename is configured (fail closed), and marks every response
// non-cacheable.
func (server *Server) requireAppRename(handler http.HandlerFunc) http.HandlerFunc {
	return func(responseWriter http.ResponseWriter, request *http.Request) {
		setSensitiveHeaders(responseWriter)
		if server.appRename == nil {
			writeError(responseWriter, http.StatusServiceUnavailable, errMsgRenameUnavailable)
			return
		}
		handler(responseWriter, request)
	}
}

// handleAdminRenameApp serves POST /v1/admin/apps/{app_id}/rename. The path id, the body shape (including the
// repeated app_id and a present dry_run) are checked before the service is called. Errors map to fixed
// client-safe messages; an unclassified error fails closed as 503, never as success.
func (server *Server) handleAdminRenameApp(responseWriter http.ResponseWriter, request *http.Request) {
	appID := request.PathValue("app_id")
	if !validAdminAppID(responseWriter, appID) {
		return
	}
	var body adminRenameAppRequestBody
	if !decodeJSON(responseWriter, request, &body, maxAdminBodyBytes) {
		return
	}
	if body.AppID != appID {
		writeError(responseWriter, http.StatusBadRequest, errMsgRenameConfirm)
		return
	}
	if body.DryRun == nil {
		writeError(responseWriter, http.StatusBadRequest, errMsgRenameDryRunRequired)
		return
	}
	result, renameErr := server.appRename.Rename(request.Context(), apprename.Request{
		AppID: appID, NewAppID: body.NewAppID, DryRun: *body.DryRun,
	})
	if renameErr == nil {
		writeJSON(responseWriter, http.StatusOK, result)
		return
	}
	server.logger.Error("app rename failed", "app_id", appID, "new_app_id", body.NewAppID, "error", renameErr)
	writeRenameError(responseWriter, renameErr)
}

// writeRenameError maps a rename error to its Contract status, code and fixed message. The default is 503.
func writeRenameError(responseWriter http.ResponseWriter, renameErr error) {
	switch {
	case errors.Is(renameErr, apprename.ErrInvalidAppID):
		writeError(responseWriter, http.StatusBadRequest, errMsgInvalidAppID)
	case errors.Is(renameErr, apprename.ErrInvalidNewAppID):
		writeError(responseWriter, http.StatusBadRequest, errMsgRenameInvalidNewAppID)
	case errors.Is(renameErr, apprename.ErrSameAppID):
		writeError(responseWriter, http.StatusBadRequest, errMsgRenameSameAppID)
	case errors.Is(renameErr, apprename.ErrNotFound):
		writeErrorCode(responseWriter, http.StatusNotFound, codeRenameNotFound, errMsgRenameNotFound)
	case errors.Is(renameErr, apprename.ErrTargetInUse):
		writeErrorCode(responseWriter, http.StatusConflict, codeRenameTargetInUse, errMsgRenameTargetInUse)
	case errors.Is(renameErr, apprename.ErrOwnedObjects):
		writeErrorCode(responseWriter, http.StatusConflict, codeRenameOwnedObjects, errMsgRenameOwnedObjects)
	case errors.Is(renameErr, apprename.ErrReservedAppID):
		writeErrorCode(responseWriter, http.StatusConflict, codeRenameReserved, errMsgRenameReserved)
	case errors.Is(renameErr, apprename.ErrPendingDeliveries):
		writeErrorCode(responseWriter, http.StatusConflict, codeRenamePending, errMsgRenamePending)
	case errors.Is(renameErr, apprename.ErrRegistrarPrefixMismatch):
		writeErrorCode(responseWriter, http.StatusConflict, codeRenamePrefixMismatch, errMsgRenamePrefixMismatch)
	case errors.Is(renameErr, apprename.ErrDirectoryRowMissing):
		writeErrorCode(responseWriter, http.StatusConflict, codeRenameDirectoryMissing, errMsgRenameDirectoryMissing)
	case errors.Is(renameErr, apprename.ErrDirectoryCleanup):
		writeErrorCode(responseWriter, http.StatusServiceUnavailable, codeRenameDirectoryCleanup, errMsgRenameDirectoryCleanup)
	default:
		// ErrUnavailable and anything unclassified (including a raw database error) fail closed as 503.
		writeError(responseWriter, http.StatusServiceUnavailable, errMsgRenameUnavailable)
	}
}
