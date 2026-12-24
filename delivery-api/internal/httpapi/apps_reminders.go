package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
)

const (
	// errMsgRemindersUnavailable is the dark-launch 503 body for the reminders routes.
	errMsgRemindersUnavailable = "reminders unavailable"

	// errCodeInvalidCatalog is the `code` of every 400 a catalog PUT body earns.
	errCodeInvalidCatalog = "invalid_catalog"

	// errMsgCatalogMalformed is the 400 for a body that could not be read or is not JSON.
	errMsgCatalogMalformed = "$: malformed JSON"

	// maxCatalogBodyBytes caps a catalog PUT body. The largest rule-valid catalog is about 390 KB as raw
	// UTF-8 JSON, so the admin 64 KiB cap does not fit it; maxAdminBodyBytes stays for every other route.
	maxCatalogBodyBytes = 512 << 10
)

// AppReminders is the app-scoped reminders surface the /v1/apps/{app_id}/reminders endpoints call.
// *reminders.PGStore satisfies it.
type AppReminders interface {
	GetCatalog(ctx context.Context, appID string) (reminders.StoredCatalog, error)
	PutCatalog(ctx context.Context, appID string, catalog reminders.Catalog, now time.Time) (reminders.StoredCatalog, error)
	ApplyBatch(ctx context.Context, appID string, batch reminders.Batch, now time.Time) (reminders.BatchResult, error)
	GetGroup(ctx context.Context, appID, groupKey string) (reminders.Group, error)
	GetItem(ctx context.Context, appID, itemKey string) (reminders.StoredItem, error)
	GetPreference(ctx context.Context, appID, personHash string) (reminders.Preference, error)
	OpenSnapshot(ctx context.Context, appID, snapshotID string, now time.Time) (reminders.Snapshot, error)
	CommitSnapshot(ctx context.Context, appID, snapshotID string, now time.Time) (reminders.SnapshotCommit, error)
}

var _ AppReminders = (*reminders.PGStore)(nil)

// catalogResponseBody is the single-noun envelope for the catalog routes; a nil Catalog is JSON null.
type catalogResponseBody struct {
	Catalog *reminders.Catalog `json:"catalog"`
}

// appRemindersScoped wraps an app-scoped reminders handler: the response is marked non-cacheable, the
// request answers 503 when no AppReminders is configured, and the app key must resolve to the {app_id} in
// the path (a different asserted app is a 403) before the handler runs.
func (server *Server) appRemindersScoped(handler http.HandlerFunc) http.HandlerFunc {
	return server.requireAppReminders(server.requireAppKey(assertedAppIDFromPath, handler))
}

// requireAppReminders answers 503 before anything else is looked at when no AppReminders is configured
// (fail closed).
func (server *Server) requireAppReminders(handler http.HandlerFunc) http.HandlerFunc {
	return func(responseWriter http.ResponseWriter, request *http.Request) {
		setSensitiveHeaders(responseWriter)
		if server.appReminders == nil {
			writeError(responseWriter, http.StatusServiceUnavailable, errMsgRemindersUnavailable)
			return
		}
		handler(responseWriter, request)
	}
}

// writeCatalogJSON writes a 200 catalog envelope with HTML escaping off, so `<`, `>` and `&` stay literal
// and a GET response always fits back into the PUT cap.
func writeCatalogJSON(responseWriter http.ResponseWriter, catalog *reminders.Catalog) {
	responseWriter.Header().Set("Content-Type", "application/json")
	responseWriter.WriteHeader(http.StatusOK)
	encoder := json.NewEncoder(responseWriter)
	encoder.SetEscapeHTML(false)
	// The status line is already sent, so an encode failure (a gone client) cannot change the response;
	// like writeJSON, it is ignored.
	_ = encoder.Encode(catalogResponseBody{Catalog: catalog})
}

// writeCatalogInvalid writes the 400 invalid_catalog body for field and problem.
func writeCatalogInvalid(responseWriter http.ResponseWriter, field, problem string) {
	writeErrorCode(responseWriter, http.StatusBadRequest, errCodeInvalidCatalog, field+": "+problem)
}

// writeCatalogError maps a store error: a ValidationError is the invalid_catalog 400, anything else is
// logged (path only) and answered 500.
func (server *Server) writeCatalogError(responseWriter http.ResponseWriter, request *http.Request, err error) {
	var validationErr *reminders.ValidationError
	if errors.As(err, &validationErr) {
		writeCatalogInvalid(responseWriter, validationErr.Field, validationErr.Problem)
		return
	}
	server.logger.Error("reminder catalog request failed", "error", err, "path", request.URL.Path)
	writeError(responseWriter, http.StatusInternalServerError, errMsgInternalError)
}

// handleAppGetReminderCatalog serves GET /v1/apps/{app_id}/reminders/catalog: 200 with the stored
// canonical catalog, or `{"catalog": null}` when the app has none.
func (server *Server) handleAppGetReminderCatalog(responseWriter http.ResponseWriter, request *http.Request) {
	appID, ok := server.authenticatedAppID(responseWriter, request)
	if !ok {
		return
	}
	stored, err := server.appReminders.GetCatalog(request.Context(), appID)
	if errors.Is(err, reminders.ErrCatalogNotFound) {
		writeCatalogJSON(responseWriter, nil)
		return
	}
	if err != nil {
		server.writeCatalogError(responseWriter, request, err)
		return
	}
	writeCatalogJSON(responseWriter, &stored.Catalog)
}

// handleAppPutReminderCatalog serves PUT /v1/apps/{app_id}/reminders/catalog: the body is the bare catalog
// object, parsed strictly by reminders.ParseCatalog, and replaces the app's whole document.
func (server *Server) handleAppPutReminderCatalog(responseWriter http.ResponseWriter, request *http.Request) {
	appID, ok := server.authenticatedAppID(responseWriter, request)
	if !ok {
		return
	}

	defer boundBodyRead(responseWriter)()
	raw, err := io.ReadAll(http.MaxBytesReader(responseWriter, request.Body, maxCatalogBodyBytes))
	if err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			writeError(responseWriter, http.StatusRequestEntityTooLarge, errMsgBodyTooLarge)
			return
		}
		writeErrorCode(responseWriter, http.StatusBadRequest, errCodeInvalidCatalog, errMsgCatalogMalformed)
		return
	}

	catalog, err := reminders.ParseCatalog(raw)
	if err != nil {
		// ParseCatalog returns only *ValidationError; anything else fails closed as a 500.
		var validationErr *reminders.ValidationError
		if !errors.As(err, &validationErr) {
			server.writeCatalogError(responseWriter, request, err)
			return
		}
		writeCatalogInvalid(responseWriter, validationErr.Field, validationErr.Problem)
		return
	}

	stored, err := server.appReminders.PutCatalog(request.Context(), appID, catalog, server.now())
	if err != nil {
		server.writeCatalogError(responseWriter, request, err)
		return
	}
	writeCatalogJSON(responseWriter, &stored.Catalog)
}
