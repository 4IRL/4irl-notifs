package httpapi

import (
	"context"
	"net/http"
	"strconv"
	"time"
)

// watchdogTargetsStoreTimeout bounds the store read, like the report store call.
const watchdogTargetsStoreTimeout = 3 * time.Second

// watchdogTargetResponseBody is one outside-probe target. It carries no credentials;
// send_access_token is a server decision (the shared send condition), never a stored flag.
// It is the last field and is always present, false included.
type watchdogTargetResponseBody struct {
	ID               string  `json:"id"`
	Label            string  `json:"label"`
	DisplayLabel     *string `json:"display_label"`
	URL              string  `json:"url"`
	ExpectedStatuses []int   `json:"expected_statuses"`
	BodyMatch        *string `json:"body_match"`
	TimeoutSeconds   int     `json:"timeout_seconds"`
	SendAccessToken  bool    `json:"send_access_token"`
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
	hosts, hostsErr := server.loadAccessHostSet(ctx)
	if hostsErr != nil {
		server.logger.Error("watchdog targets read failed", "path", request.URL.Path, "error", hostsErr)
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
			DisplayLabel:     probe.Label,
			URL:              probe.URL,
			ExpectedStatuses: statuses,
			BodyMatch:        probe.BodyMatch,
			TimeoutSeconds:   probe.TimeoutSeconds,
			SendAccessToken:  hosts.SendsAccessToken(probe.URL, true, probe.HasAccessToken),
		})
	}
	writeJSON(responseWriter, http.StatusOK, body)
}
