package httpapi

import (
	"context"
	"net/http"
	"strconv"
	"time"
)

// watchdogTargetsStoreTimeout bounds the store read, like the report store call.
const watchdogTargetsStoreTimeout = 3 * time.Second

// watchdogTargetResponseBody is one outside-probe target. It carries no credentials and no
// has-credentials flag.
type watchdogTargetResponseBody struct {
	ID               string  `json:"id"`
	Label            string  `json:"label"`
	URL              string  `json:"url"`
	ExpectedStatuses []int   `json:"expected_statuses"`
	BodyMatch        *string `json:"body_match"`
	TimeoutSeconds   int     `json:"timeout_seconds"`
}

// watchdogTargetsResponseBody is the GET /v1/watchdog/targets body.
type watchdogTargetsResponseBody struct {
	Targets []watchdogTargetResponseBody `json:"targets"`
}

// handleWatchdogTargets serves GET /v1/watchdog/targets: the unpaused probe checks opted in to
// outside probing, for the watchdog Worker.
func (server *Server) handleWatchdogTargets(responseWriter http.ResponseWriter, request *http.Request) {
	ctx, cancel := context.WithTimeout(request.Context(), watchdogTargetsStoreTimeout)
	defer cancel()
	probes, listErr := server.heartbeats.ListExternalProbes(ctx)
	if listErr != nil {
		server.logger.Error("watchdog targets read failed", "path", request.URL.Path, "error", listErr)
		writeError(responseWriter, http.StatusInternalServerError, errMsgInternalError)
		return
	}
	body := watchdogTargetsResponseBody{Targets: make([]watchdogTargetResponseBody, 0, len(probes))}
	for _, probe := range probes {
		statuses := probe.ExpectedStatuses
		if statuses == nil {
			statuses = []int{}
		}
		body.Targets = append(body.Targets, watchdogTargetResponseBody{
			ID:               "probe-" + strconv.FormatInt(probe.CheckID, 10),
			Label:            probe.AppID + "/" + probe.Name,
			URL:              probe.URL,
			ExpectedStatuses: statuses,
			BodyMatch:        probe.BodyMatch,
			TimeoutSeconds:   probe.TimeoutSeconds,
		})
	}
	writeJSON(responseWriter, http.StatusOK, body)
}
