package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
)

const (
	errMsgAdminRemindersNoCatalog    = "app has no reminders catalog"
	errMsgAdminRemindersCapRange     = "cap_override out of range"
	errMsgAdminRemindersEmptyPatch   = "at least one of paused, cap_override is required"
	errMsgAdminRemindersInvalidPause = "invalid paused"
	errMsgAdminRemindersInvalidCap   = "invalid cap_override"
)

// AdminReminders is the operator reminders surface the /v1/admin/reminders routes call.
// *reminders.PGStore satisfies it.
type AdminReminders interface {
	GetCatalog(ctx context.Context, appID string) (reminders.StoredCatalog, error)
	GetAppSettings(ctx context.Context, appID string) (reminders.AppSettings, error)
	UpdateAppSettings(ctx context.Context, appID string, patch reminders.AppSettingsPatch, now time.Time) (reminders.AppSettings, error)
	CountAppState(ctx context.Context, appID string, now time.Time) (reminders.AppStateCounts, error)
	CountSentFallbacks(ctx context.Context, appID string, since time.Time) (map[string]int, error)
	ListGroupsPage(ctx context.Context, appID, afterKey string, limit int) ([]reminders.Group, error)
	ListItemsPage(ctx context.Context, appID, afterKey string, limit int, now time.Time) ([]reminders.ListedItem, error)
	ListPreferencesPage(ctx context.Context, appID, afterHash string, limit int) ([]reminders.Preference, error)
	ListFires(ctx context.Context, appID string, query reminders.FireQuery) ([]reminders.Fire, error)
}

var _ AdminReminders = (*reminders.PGStore)(nil)

// ReminderAppLookup answers whether an admin reminders {app_id} is a known app.
type ReminderAppLookup interface {
	Exists(ctx context.Context, appID string) (bool, error)
}

// ReminderDestinationLookup resolves the destinations an app owns by id; *registry.Service satisfies it.
type ReminderDestinationLookup interface {
	AppDestinationsByID(ctx context.Context, appID string, ids []int64) (map[int64]registry.AppDestination, error)
}

// adminCapBoundsBody is the inclusive send-cap range a catalog allows.
type adminCapBoundsBody struct {
	Min int `json:"min"`
	Max int `json:"max"`
}

// adminSettingsBody is the settings object shared by the summary and the PATCH response.
type adminSettingsBody struct {
	Paused       bool                `json:"paused"`
	CapOverride  *int                `json:"cap_override"`
	EffectiveCap int                 `json:"effective_cap"`
	CapSource    string              `json:"cap_source"`
	CapBounds    *adminCapBoundsBody `json:"cap_bounds"`
}

type adminRemindersLoopBody struct {
	Enabled   bool    `json:"enabled"`
	LastRunAt *string `json:"last_run_at"`
	Stale     bool    `json:"stale"`
}

type adminRemindersCountsBody struct {
	Groups      int `json:"groups"`
	Items       int `json:"items"`
	Preferences int `json:"preferences"`
}

type adminRemindersFallbacksBody struct {
	WindowDays int            `json:"window_days"`
	ByPerson   map[string]int `json:"by_person"`
}

type adminRemindersSummaryBody struct {
	AppID         string                      `json:"app_id"`
	CatalogExists bool                        `json:"catalog_exists"`
	Settings      adminSettingsBody           `json:"settings"`
	Loop          adminRemindersLoopBody      `json:"loop"`
	Counts        adminRemindersCountsBody    `json:"counts"`
	Fallbacks     adminRemindersFallbacksBody `json:"fallbacks"`
}

type adminSettingsResponseBody struct {
	Settings adminSettingsBody `json:"settings"`
}

// adminSettingsPatchBody keeps both fields raw so an absent key, a null and a value stay distinguishable.
type adminSettingsPatchBody struct {
	Paused      json.RawMessage `json:"paused"`
	CapOverride json.RawMessage `json:"cap_override"`
}

// requireAdminReminders answers 503 before anything else is looked at unless all three collaborators are
// configured (fail closed): the five routes go dark together.
func (server *Server) requireAdminReminders(handler http.HandlerFunc) http.HandlerFunc {
	return func(responseWriter http.ResponseWriter, request *http.Request) {
		setSensitiveHeaders(responseWriter)
		if server.adminReminders == nil || server.reminderAppLookup == nil || server.reminderDestinations == nil {
			writeError(responseWriter, http.StatusServiceUnavailable, errMsgRemindersUnavailable)
			return
		}
		handler(responseWriter, request)
	}
}

// adminReminderApp validates the {app_id} path value and checks that the app is known. It writes the 400,
// 404 or 503 itself and returns ok false when the handler must stop.
func (server *Server) adminReminderApp(responseWriter http.ResponseWriter, request *http.Request) (string, bool) {
	appID := request.PathValue("app_id")
	if !validAdminAppID(responseWriter, appID) {
		return "", false
	}
	known, err := server.reminderAppLookup.Exists(request.Context(), appID)
	if err != nil {
		server.logger.Error("reminders admin app lookup failed", "error", err, "app_id", appID)
		writeError(responseWriter, http.StatusServiceUnavailable, errMsgAppLookupUnavailable)
		return "", false
	}
	if !known {
		writeErrorCode(responseWriter, http.StatusNotFound, errCodeUnknownApp, errMsgUnknownApp)
		return "", false
	}
	return appID, true
}

// remindersLoopStatus reports the reminders loop: enabled is false when no loop is wired, otherwise the
// last tick time (nil when it never ticked) and whether it is stale.
func (server *Server) remindersLoopStatus() (enabled bool, lastRunAt *time.Time, stale bool) {
	if server.remindersLoop == nil {
		return false, nil, false
	}
	lastRunAt, stale = server.remindersLoop.Status()
	return true, lastRunAt, stale
}

// adminSettingsView builds the settings object from the stored settings and the catalog (nil when the app
// has none). The cap comes from reminders.ResolveSendCap, the rule the loop uses.
func adminSettingsView(settings reminders.AppSettings, catalog *reminders.Catalog) adminSettingsBody {
	effective, source := reminders.ResolveSendCap(settings, catalog)
	view := adminSettingsBody{
		Paused:       settings.Paused,
		CapOverride:  settings.SendCapOverride,
		EffectiveCap: effective,
		CapSource:    string(source),
	}
	if catalog != nil {
		view.CapBounds = &adminCapBoundsBody{Min: reminders.MinSendsPerTick, Max: reminders.MaxSendsPerTick}
	}
	return view
}

// loadAdminCatalog returns the app's catalog, or nil when it has none.
func (server *Server) loadAdminCatalog(ctx context.Context, appID string) (*reminders.Catalog, error) {
	stored, err := server.adminReminders.GetCatalog(ctx, appID)
	if errors.Is(err, reminders.ErrCatalogNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &stored.Catalog, nil
}

// writeAdminRemindersFailure logs a store failure (path only) and answers 500.
func (server *Server) writeAdminRemindersFailure(responseWriter http.ResponseWriter, request *http.Request, err error) {
	server.logger.Error("reminders admin request failed", "error", err, "path", request.URL.Path)
	writeError(responseWriter, http.StatusInternalServerError, errMsgInternalError)
}

// handleAdminGetRemindersSummary serves GET /v1/admin/reminders/apps/{app_id}.
func (server *Server) handleAdminGetRemindersSummary(responseWriter http.ResponseWriter, request *http.Request) {
	appID, ok := server.adminReminderApp(responseWriter, request)
	if !ok {
		return
	}
	ctx := request.Context()
	now := server.now()

	catalog, err := server.loadAdminCatalog(ctx, appID)
	if err != nil {
		server.writeAdminRemindersFailure(responseWriter, request, err)
		return
	}
	settings, err := server.adminReminders.GetAppSettings(ctx, appID)
	if err != nil {
		server.writeAdminRemindersFailure(responseWriter, request, err)
		return
	}
	counts, err := server.adminReminders.CountAppState(ctx, appID, now)
	if err != nil {
		server.writeAdminRemindersFailure(responseWriter, request, err)
		return
	}
	fallbacks, err := server.adminReminders.CountSentFallbacks(ctx, appID, now.Add(-reminders.FallbackWindow))
	if err != nil {
		server.writeAdminRemindersFailure(responseWriter, request, err)
		return
	}
	byPerson := make(map[string]int, len(fallbacks))
	for person, count := range fallbacks {
		if count > 0 {
			byPerson[person] = count
		}
	}

	enabled, lastRunAt, stale := server.remindersLoopStatus()
	loop := adminRemindersLoopBody{Enabled: enabled}
	if enabled {
		loop.LastRunAt = formatUTC(lastRunAt)
		loop.Stale = stale
	}
	writeJSON(responseWriter, http.StatusOK, adminRemindersSummaryBody{
		AppID:         appID,
		CatalogExists: catalog != nil,
		Settings:      adminSettingsView(settings, catalog),
		Loop:          loop,
		Counts: adminRemindersCountsBody{
			Groups: counts.Groups, Items: counts.Items, Preferences: counts.Preferences,
		},
		Fallbacks: adminRemindersFallbacksBody{
			WindowDays: int(reminders.FallbackWindow / (24 * time.Hour)), // 24 hours per day
			ByPerson:   byPerson,
		},
	})
}

// handleAdminPatchRemindersSettings serves PATCH /v1/admin/reminders/apps/{app_id}/settings.
func (server *Server) handleAdminPatchRemindersSettings(responseWriter http.ResponseWriter, request *http.Request) {
	appID, ok := server.adminReminderApp(responseWriter, request)
	if !ok {
		return
	}
	var body adminSettingsPatchBody
	if !decodeJSON(responseWriter, request, &body, maxAdminBodyBytes) {
		return
	}
	if len(body.Paused) == 0 && len(body.CapOverride) == 0 {
		writeError(responseWriter, http.StatusBadRequest, errMsgAdminRemindersEmptyPatch)
		return
	}

	var patch reminders.AppSettingsPatch
	if len(body.Paused) > 0 {
		var paused bool
		if string(body.Paused) == jsonNull || !decodeStrictRaw(body.Paused, &paused) {
			writeError(responseWriter, http.StatusBadRequest, errMsgAdminRemindersInvalidPause)
			return
		}
		patch.Paused = &paused
	}
	if len(body.CapOverride) > 0 {
		patch.SetCapOverride = true
		if string(body.CapOverride) != jsonNull {
			// The body is already valid JSON, so ParseInt rejects floats, exponents, strings and
			// booleans. A literal beyond int64 saturates (ErrRange), which is out of range below.
			parsed, parseErr := strconv.ParseInt(string(body.CapOverride), 10, 64)
			if parseErr != nil && !errors.Is(parseErr, strconv.ErrRange) {
				writeError(responseWriter, http.StatusBadRequest, errMsgAdminRemindersInvalidCap)
				return
			}
			// The no-catalog 422 wins over the range one, so load the catalog first.
			catalog, err := server.loadAdminCatalog(request.Context(), appID)
			if err != nil {
				server.writeAdminRemindersFailure(responseWriter, request, err)
				return
			}
			if catalog == nil {
				writeErrorCode(responseWriter, http.StatusUnprocessableEntity, errCodeNoCatalog, errMsgAdminRemindersNoCatalog)
				return
			}
			if parsed < reminders.MinSendsPerTick || parsed > reminders.MaxSendsPerTick {
				writeErrorCode(responseWriter, http.StatusUnprocessableEntity, errCodeCapOutOfRange, errMsgAdminRemindersCapRange)
				return
			}
			capOverride := int(parsed)
			patch.CapOverride = &capOverride
		}
	}

	settings, err := server.adminReminders.UpdateAppSettings(request.Context(), appID, patch, server.now())
	if err != nil {
		server.writeAdminRemindersFailure(responseWriter, request, err)
		return
	}
	server.logger.Info("reminders settings updated", "app_id", appID, "paused", settings.Paused,
		"cap_override", settings.SendCapOverride, "cap_override_cleared", settings.SendCapOverride == nil)
	catalog, err := server.loadAdminCatalog(request.Context(), appID)
	if err != nil {
		server.writeAdminRemindersFailure(responseWriter, request, err)
		return
	}
	writeJSON(responseWriter, http.StatusOK, adminSettingsResponseBody{Settings: adminSettingsView(settings, catalog)})
}
