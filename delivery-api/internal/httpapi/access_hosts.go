package httpapi

import (
	"context"
	"errors"
	"net/http"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/heartbeat"
)

const (
	// pathValueHost is the {host} path wildcard of the access-host routes.
	pathValueHost = "host"

	errMsgAccessHostsUnavailable = "access hosts unavailable"
	errMsgAccessHostExists       = "access host already registered"
	errMsgAccessHostNotFound     = "access host not found"
)

// AccessHosts is the operator-registered Cloudflare Access hostname allowlist
// the admin routes and the heartbeat views read. *heartbeat.Service implements it.
type AccessHosts interface {
	RegisterAccessHost(ctx context.Context, raw string) (heartbeat.AccessHostSummary, error)
	ListAccessHosts(ctx context.Context) ([]heartbeat.AccessHostSummary, error)
	RemoveAccessHost(ctx context.Context, raw string) (int, error)
	AccessHostSet(ctx context.Context) (heartbeat.AccessHostSet, error)
}

var _ AccessHosts = (*heartbeat.Service)(nil)

// accessHostRequestBody is the POST /v1/admin/access-hosts body.
type accessHostRequestBody struct {
	Host string `json:"host"`
}

// accessHostResponseBody is one registered host with its outside-probed check count.
type accessHostResponseBody struct {
	Host               string `json:"host"`
	ExternalCheckCount int    `json:"external_check_count"`
}

// accessHostsResponseBody wraps the host list; the slice is never nil.
type accessHostsResponseBody struct {
	Hosts []accessHostResponseBody `json:"hosts"`
}

// deleteAccessHostResponseBody is the DELETE /v1/admin/access-hosts/{host} body.
type deleteAccessHostResponseBody struct {
	Removed                bool `json:"removed"`
	AffectedExternalChecks int  `json:"affected_external_checks"`
}

// requireAccessHosts fails closed: with no AccessHosts configured the request is
// answered 503 before anything else is looked at.
func (server *Server) requireAccessHosts(handler http.HandlerFunc) http.HandlerFunc {
	return func(responseWriter http.ResponseWriter, request *http.Request) {
		setSensitiveHeaders(responseWriter)
		if server.accessHosts == nil {
			writeError(responseWriter, http.StatusServiceUnavailable, errMsgAccessHostsUnavailable)
			return
		}
		handler(responseWriter, request)
	}
}

// loadAccessHostSet reads the registered Access hosts as a match set. With no
// AccessHosts configured it returns an empty set and a nil error (feature off).
func (server *Server) loadAccessHostSet(ctx context.Context) (heartbeat.AccessHostSet, error) {
	if server.accessHosts == nil {
		return heartbeat.NewAccessHostSet(nil), nil
	}
	return server.accessHosts.AccessHostSet(ctx)
}

// handleRegisterAccessHost serves POST /v1/admin/access-hosts (201).
func (server *Server) handleRegisterAccessHost(responseWriter http.ResponseWriter, request *http.Request) {
	var body accessHostRequestBody
	if !decodeJSON(responseWriter, request, &body, maxAdminBodyBytes) {
		return
	}
	summary, err := server.accessHosts.RegisterAccessHost(request.Context(), body.Host)
	if err != nil {
		server.writeAccessHostError(responseWriter, request, err)
		return
	}
	writeJSON(responseWriter, http.StatusCreated, accessHostResponseBody{
		Host:               summary.Host,
		ExternalCheckCount: summary.ExternalCheckCount,
	})
}

// handleListAccessHosts serves GET /v1/admin/access-hosts.
func (server *Server) handleListAccessHosts(responseWriter http.ResponseWriter, request *http.Request) {
	summaries, err := server.accessHosts.ListAccessHosts(request.Context())
	if err != nil {
		server.writeAccessHostError(responseWriter, request, err)
		return
	}
	hosts := make([]accessHostResponseBody, 0, len(summaries))
	for _, summary := range summaries {
		hosts = append(hosts, accessHostResponseBody{Host: summary.Host, ExternalCheckCount: summary.ExternalCheckCount})
	}
	writeJSON(responseWriter, http.StatusOK, accessHostsResponseBody{Hosts: hosts})
}

// handleRemoveAccessHost serves DELETE /v1/admin/access-hosts/{host}. The raw
// path value goes to the service, which normalises it; an invalid or absent host
// is 404, never 400.
func (server *Server) handleRemoveAccessHost(responseWriter http.ResponseWriter, request *http.Request) {
	affected, err := server.accessHosts.RemoveAccessHost(request.Context(), request.PathValue(pathValueHost))
	if err != nil {
		var validationErr *heartbeat.ValidationError
		if errors.As(err, &validationErr) {
			// DELETE never answers 400: an invalid form can match no row.
			err = heartbeat.ErrAccessHostNotFound
		}
		server.writeAccessHostError(responseWriter, request, err)
		return
	}
	writeJSON(responseWriter, http.StatusOK, deleteAccessHostResponseBody{Removed: true, AffectedExternalChecks: affected})
}

// writeAccessHostError maps an access-host service error to an HTTP response.
// Anything unrecognised is logged and answered with a generic 500.
func (server *Server) writeAccessHostError(responseWriter http.ResponseWriter, request *http.Request, err error) {
	var validationErr *heartbeat.ValidationError
	switch {
	case errors.As(err, &validationErr):
		writeError(responseWriter, http.StatusBadRequest, validationErr.Message)
	case errors.Is(err, heartbeat.ErrAccessHostExists):
		writeError(responseWriter, http.StatusConflict, errMsgAccessHostExists)
	case errors.Is(err, heartbeat.ErrAccessHostNotFound):
		writeError(responseWriter, http.StatusNotFound, errMsgAccessHostNotFound)
	case errors.Is(err, heartbeat.ErrAccessHostsUnavailable):
		writeError(responseWriter, http.StatusServiceUnavailable, errMsgAccessHostsUnavailable)
	case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
		server.logger.Warn("access host request ended early", "path", request.URL.Path, "error", err)
		writeError(responseWriter, http.StatusInternalServerError, errMsgInternalError)
	default:
		server.logger.Error("access host service error", "path", request.URL.Path, "error", err)
		writeError(responseWriter, http.StatusInternalServerError, errMsgInternalError)
	}
}
