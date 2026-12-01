package httpapi

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/heartbeat"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/watchdogreport"
)

const (
	// maxWatchdogReportBodyBytes caps the Worker's report body (16 targets of at most 500 characters fit).
	maxWatchdogReportBodyBytes = 16 << 10

	errMsgWatchdogUnavailable  = "watchdog reports unavailable"
	errMsgWatchdogTokenMissing = "watchdog token required"
	errMsgWatchdogTokenInvalid = "invalid watchdog token"
	errMsgWatchdogOKRequired   = "ok is required"
	errMsgWatchdogRunAtMissing = "run_at is required"
	errMsgWatchdogRunAtInvalid = "run_at must be an RFC3339 timestamp"

	// watchdogReportCheckAppID and watchdogReportCheckName name the manifest-managed heartbeat check each
	// newly stored report pings.
	watchdogReportCheckAppID = "notifs_ops"
	watchdogReportCheckName  = "watchdog_report"
	// watchdogPingTimeout bounds the in-process heartbeat ping.
	watchdogPingTimeout = 3 * time.Second
)

// WatchdogReports is the store behind the watchdog report routes. *watchdogreport.PGStore satisfies it.
type WatchdogReports interface {
	// Save stores the submission and reports whether it replaced the stored report (false when an
	// equal-or-newer run is already stored).
	Save(ctx context.Context, submission watchdogreport.Submission) (bool, error)
	// Latest returns the stored report; false means none has been stored yet.
	Latest(ctx context.Context) (watchdogreport.Report, bool, error)
}

// watchdogTargetRequestBody is one target of the POST body. OK is a pointer so a missing field is detected.
type watchdogTargetRequestBody struct {
	ID         string  `json:"id"`
	OK         *bool   `json:"ok"`
	Detail     *string `json:"detail"`
	HTTPStatus *int    `json:"http_status"`
	DurationMS *int    `json:"duration_ms"`
}

// watchdogReportRequestBody is the POST /v1/watchdog/report body.
type watchdogReportRequestBody struct {
	RunAt   string                      `json:"run_at"`
	Targets []watchdogTargetRequestBody `json:"targets"`
}

// watchdogReportResponseBody is the POST success body.
type watchdogReportResponseBody struct {
	Stored bool `json:"stored"`
}

// watchdogStatusResponseBody is the GET /v1/admin/watchdog body.
type watchdogStatusResponseBody struct {
	ReportedAt        *string                       `json:"reported_at"`
	RunAt             *string                       `json:"run_at"`
	Stale             bool                          `json:"stale"`
	StaleAfterSeconds int                           `json:"stale_after_seconds"`
	Targets           []watchdogreport.TargetResult `json:"targets"`
}

// requireWatchdogReports fails closed with 503 when no store is configured, and marks every response
// sensitive.
func (server *Server) requireWatchdogReports(handler http.HandlerFunc) http.HandlerFunc {
	return func(responseWriter http.ResponseWriter, request *http.Request) {
		setSensitiveHeaders(responseWriter)
		if server.watchdogReports == nil {
			writeError(responseWriter, http.StatusServiceUnavailable, errMsgWatchdogUnavailable)
			return
		}
		handler(responseWriter, request)
	}
}

// requireWatchdogToken answers 503 while no token is configured (even for a matching header) and 401 for a
// missing or wrong bearer token. Both digests are compared in constant time, so a length mismatch leaks no
// timing.
func (server *Server) requireWatchdogToken(handler http.HandlerFunc) http.HandlerFunc {
	return func(responseWriter http.ResponseWriter, request *http.Request) {
		if !server.watchdogTokenSet {
			server.watchdogTokenUnsetLog.Do(func() {
				server.logger.Warn("watchdog report token not configured")
			})
			writeError(responseWriter, http.StatusServiceUnavailable, errMsgWatchdogUnavailable)
			return
		}
		scheme, token, found := strings.Cut(request.Header.Get(authorizationHeader), " ")
		if !found || !strings.EqualFold(scheme, bearerScheme) {
			writeUnauthorized(responseWriter, errMsgWatchdogTokenMissing)
			return
		}
		presented := sha256.Sum256([]byte(strings.TrimSpace(token)))
		if subtle.ConstantTimeCompare(presented[:], server.watchdogTokenDigest[:]) != 1 {
			writeUnauthorized(responseWriter, errMsgWatchdogTokenInvalid)
			return
		}
		handler(responseWriter, request)
	}
}

// handleWatchdogReport serves POST /v1/watchdog/report.
func (server *Server) handleWatchdogReport(responseWriter http.ResponseWriter, request *http.Request) {
	var body watchdogReportRequestBody
	if !decodeJSON(responseWriter, request, &body, maxWatchdogReportBodyBytes) {
		return
	}
	submission, message := watchdogSubmissionFromBody(body)
	if message != "" {
		writeError(responseWriter, http.StatusBadRequest, message)
		return
	}
	if validateErr := watchdogreport.Validate(submission, server.now()); validateErr != nil {
		var validation *watchdogreport.ValidationError
		if errors.As(validateErr, &validation) {
			writeError(responseWriter, http.StatusBadRequest, validation.Message)
			return
		}
		server.logger.Error("watchdog report validation error", "error", validateErr)
		writeError(responseWriter, http.StatusInternalServerError, errMsgInternalError)
		return
	}
	stored, saveErr := server.watchdogReports.Save(request.Context(), submission)
	if saveErr != nil {
		server.logger.Error("watchdog report save failed", "error", saveErr)
		writeError(responseWriter, http.StatusInternalServerError, errMsgInternalError)
		return
	}
	if stored {
		server.pingWatchdogHeartbeat(request.Context())
	}
	writeJSON(responseWriter, http.StatusOK, watchdogReportResponseBody{Stored: stored})
}

// watchdogSubmissionFromBody converts the wire body to a Submission, or returns a client-safe 400 message.
func watchdogSubmissionFromBody(body watchdogReportRequestBody) (watchdogreport.Submission, string) {
	if body.RunAt == "" {
		return watchdogreport.Submission{}, errMsgWatchdogRunAtMissing
	}
	runAt, parseErr := time.Parse(time.RFC3339, body.RunAt)
	if parseErr != nil {
		return watchdogreport.Submission{}, errMsgWatchdogRunAtInvalid
	}
	targets := make([]watchdogreport.TargetResult, 0, len(body.Targets))
	for _, target := range body.Targets {
		if target.OK == nil {
			return watchdogreport.Submission{}, errMsgWatchdogOKRequired
		}
		targets = append(targets, watchdogreport.TargetResult{
			ID:         target.ID,
			OK:         *target.OK,
			Detail:     target.Detail,
			HTTPStatus: target.HTTPStatus,
			DurationMS: target.DurationMS,
		})
	}
	return watchdogreport.Submission{RunAt: runAt, Targets: targets}, ""
}

// pingWatchdogHeartbeat checks in the notifs_ops watchdog_report heartbeat. Its outcome never changes the
// report response: every failure is only logged.
func (server *Server) pingWatchdogHeartbeat(ctx context.Context) {
	if server.heartbeats == nil {
		server.logger.Debug("watchdog report heartbeat skipped: heartbeats unavailable")
		return
	}
	// The report is already stored: a client that hangs up now must not also lose the heartbeat check-in.
	pingCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), watchdogPingTimeout)
	defer cancel()
	_, pingErr := server.heartbeats.Ping(pingCtx, watchdogReportCheckAppID, watchdogReportCheckName)
	switch {
	case pingErr == nil:
	case errors.Is(pingErr, heartbeat.ErrCheckNotFound):
		server.watchdogCheckMissingLog.Do(func() {
			server.logger.Warn("watchdog report heartbeat check missing",
				"app_id", watchdogReportCheckAppID, "name", watchdogReportCheckName)
		})
	default:
		server.logger.Error("watchdog report heartbeat ping failed", "error", pingErr)
	}
}

// handleWatchdogStatus serves GET /v1/admin/watchdog. No stored report is a 200 with stale:true.
func (server *Server) handleWatchdogStatus(responseWriter http.ResponseWriter, request *http.Request) {
	report, found, latestErr := server.watchdogReports.Latest(request.Context())
	if latestErr != nil {
		server.logger.Error("watchdog report read failed", "error", latestErr)
		writeError(responseWriter, http.StatusInternalServerError, errMsgInternalError)
		return
	}
	body := watchdogStatusResponseBody{
		Stale:             true,
		StaleAfterSeconds: int(watchdogreport.StaleAfter / time.Second),
		Targets:           []watchdogreport.TargetResult{},
	}
	if found {
		reportedAt := report.ReportedAt
		runAt := report.RunAt
		body.ReportedAt = formatUTC(&reportedAt)
		body.RunAt = formatUTC(&runAt)
		body.Stale = watchdogreport.IsStale(&reportedAt, server.now())
		body.Targets = report.Targets
	}
	writeJSON(responseWriter, http.StatusOK, body)
}
