package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/heartbeat"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
)

// Error messages returned by the heartbeat endpoints.
const (
	errMsgHeartbeatsUnavailable  = "heartbeats unavailable"
	errMsgInvalidCheckID         = "invalid check id"
	errMsgCheckNotFound          = "check not found"
	errMsgCheckExists            = "check already exists"
	errMsgUnknownApp             = "unknown app"
	errMsgAppLookupUnavailable   = "app lookup unavailable"
	errMsgCheckIdentityImmutable = "app_id and name are immutable"
	errMsgProbeCheckPing         = "check is a probe check"
	errMsgCheckKindImmutable     = "check kind is immutable"
)

// Path value names of the heartbeat routes. The check id of the admin routes
// reuses pathValueID.
const (
	pathValueAppID = "app_id"
	pathValueName  = "name"
)

// Heartbeats is the heartbeat surface the /v1/heartbeats and
// /v1/admin/heartbeats endpoints call. *heartbeat.Service satisfies it.
type Heartbeats interface {
	// Create validates and persists a new check.
	Create(ctx context.Context, check heartbeat.NewCheck) (heartbeat.StoredCheck, error)
	// Get returns the check with that id, or heartbeat.ErrCheckNotFound.
	Get(ctx context.Context, id int64) (heartbeat.StoredCheck, error)
	// List returns every check ordered by app_id, then name.
	List(ctx context.Context) ([]heartbeat.StoredCheck, error)
	// Patch merges the patch into the check atomically (a nil field keeps its
	// current value) and validates the merged result.
	Patch(ctx context.Context, id int64, patch heartbeat.CheckPatch) (heartbeat.StoredCheck, error)
	// Delete removes the check and reports whether it existed.
	Delete(ctx context.Context, id int64) (bool, error)
	// Pause pauses the check; pausing a paused check is a no-op.
	Pause(ctx context.Context, id int64) (heartbeat.StoredCheck, error)
	// Resume resumes a paused check; resuming a running check is a no-op.
	Resume(ctx context.Context, id int64) (heartbeat.StoredCheck, error)
	// Ping records a success ping for the check named by app_id and name.
	Ping(ctx context.Context, appID string, name string) (heartbeat.StoredCheck, error)
	// Fail records a /fail ping for the check named by app_id and name.
	Fail(ctx context.Context, appID string, name string) (heartbeat.StoredCheck, error)
	// ListExternalProbes returns the unpaused probe checks opted in to outside probing.
	ListExternalProbes(ctx context.Context) ([]heartbeat.ExternalProbe, error)
}

// createCheckRequestBody is the POST /v1/admin/heartbeats body.
//
// PeriodSeconds, GraceSeconds and Probe are raw so that the handlers can tell an
// absent key from an explicit 0 or null: a probe check's schedule is derived, so
// supplying either key is a 400. The raw values are decoded by parseScheduleField
// and decodeCreateProbe, never left to the generic decoder, which would not apply
// DisallowUnknownFields inside them.
type createCheckRequestBody struct {
	AppID         string          `json:"app_id"`
	Name          string          `json:"name"`
	PeriodSeconds json.RawMessage `json:"period_seconds"`
	GraceSeconds  json.RawMessage `json:"grace_seconds"`
	Destinations  []string        `json:"destinations"`
	Probe         json.RawMessage `json:"probe"`
	// Label is raw so that absent, null, a string and any other type can be told
	// apart; admin routes decode it with decodeLabelField, app routes refuse any key.
	Label json.RawMessage `json:"label"`
}

// createProbeBody is the nested `probe` object of the create body.
type createProbeBody struct {
	URL              string                 `json:"url"`
	ExpectedStatuses []int                  `json:"expected_statuses"`
	BodyMatch        *string                `json:"body_match"`
	TimeoutSeconds   int                    `json:"timeout_seconds"`
	IntervalSeconds  int                    `json:"interval_seconds"`
	AccessToken      *createAccessTokenBody `json:"access_token"`
	External         *bool                  `json:"external"`
}

// createAccessTokenBody is the nested `probe.access_token` object.
type createAccessTokenBody struct {
	ClientID     string `json:"client_id"`
	ClientSecret string `json:"client_secret"`
}

// jsonNull is the raw form of a JSON null.
const jsonNull = "null"

// parseScheduleField reads a raw period_seconds or grace_seconds: absent and null
// are 0 (the service then answers the existing invalid-field 400 for a push
// check), a whole number is itself, and anything else (string, fraction, bool,
// object) reports false.
func parseScheduleField(raw json.RawMessage) (int, bool) {
	if len(raw) == 0 {
		return 0, true
	}
	var value *int
	if err := json.Unmarshal(raw, &value); err != nil {
		return 0, false
	}
	if value == nil {
		return 0, true
	}
	return *value, true
}

// decodeCreateProbe strictly decodes the raw create `probe` value. An absent or
// null probe is a push check (nil, nil, true). A scalar, an array, an unknown key
// at any depth or a wrong-typed value reports false.
func decodeCreateProbe(raw json.RawMessage) (*heartbeat.ProbeConfig, *heartbeat.AccessToken, bool) {
	if len(raw) == 0 || string(raw) == jsonNull {
		return nil, nil, true
	}
	var body createProbeBody
	if !decodeStrictRaw(raw, &body) {
		return nil, nil, false
	}
	config := &heartbeat.ProbeConfig{
		URL:              body.URL,
		ExpectedStatuses: body.ExpectedStatuses,
		BodyMatch:        body.BodyMatch,
		TimeoutSeconds:   body.TimeoutSeconds,
		IntervalSeconds:  body.IntervalSeconds,
		External:         body.External != nil && *body.External,
	}
	if body.AccessToken == nil {
		return config, nil, true
	}
	return config, &heartbeat.AccessToken{
		ClientID:     body.AccessToken.ClientID,
		ClientSecret: body.AccessToken.ClientSecret,
	}, true
}

// decodeStrictRaw decodes raw into target, rejecting unknown fields at every
// depth and any data after the value. DisallowUnknownFields does not reach into a
// json.RawMessage, so nested raw values are decoded here.
func decodeStrictRaw(raw json.RawMessage, target any) bool {
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(target); err != nil {
		return false
	}
	_, err := decoder.Token()
	return errors.Is(err, io.EOF)
}

// patchCheckRequestBody is the PATCH /v1/admin/heartbeats/{id} body. Any subset
// of the schedule fields may be sent. AppID and Name are accepted by the decoder
// only so that sending either (even as null) is the dedicated immutability 400
// rather than an unknown-field 400. Probe is raw so that an absent key, null (a
// kind change, refused) and an object can be told apart; the object is decoded by
// decodePatchProbe.
type patchCheckRequestBody struct {
	AppID         json.RawMessage `json:"app_id"`
	Name          json.RawMessage `json:"name"`
	PeriodSeconds *int            `json:"period_seconds"`
	GraceSeconds  *int            `json:"grace_seconds"`
	Destinations  []string        `json:"destinations"`
	Probe         json.RawMessage `json:"probe"`
	// Label is raw: absent keeps, null, "" or whitespace clears, a string sets.
	Label json.RawMessage `json:"label"`
}

// decodeLabelField reads a raw admin `label`. An absent key is (nil, false, nil); null is a
// clear; a string is normalised (blank clears; an invalid one is a validation error); any other
// JSON type is the same validation error. The clear flag is what a PATCH acts on; a create
// ignores it, since no label and a cleared label are the same.
func decodeLabelField(raw json.RawMessage) (*string, bool, error) {
	if len(raw) == 0 {
		return nil, false, nil
	}
	if string(raw) == jsonNull {
		return nil, true, nil
	}
	var text string
	if err := json.Unmarshal(raw, &text); err != nil {
		return nil, false, &heartbeat.ValidationError{Message: heartbeat.MessageInvalidLabel}
	}
	label, err := heartbeat.NormalizeLabel(text)
	if err != nil {
		return nil, false, err
	}
	return label, label == nil, nil
}

// patchProbeBody is the nested `probe` object of the PATCH body. A nil URL,
// statuses, timeout or interval keeps the stored value. BodyMatch and AccessToken
// are raw: absent keeps, null clears, a value sets.
type patchProbeBody struct {
	URL              *string         `json:"url"`
	ExpectedStatuses []int           `json:"expected_statuses"`
	BodyMatch        json.RawMessage `json:"body_match"`
	TimeoutSeconds   *int            `json:"timeout_seconds"`
	IntervalSeconds  *int            `json:"interval_seconds"`
	AccessToken      json.RawMessage `json:"access_token"`
	// External is raw so that an explicit null is a 400 rather than "absent".
	External json.RawMessage `json:"external"`
}

// decodePatchProbe strictly decodes the raw PATCH `probe` object (the caller has
// already refused absent and null) into the domain probe patch plus the token
// patch lifted out of it. A scalar, an array, an unknown key at any depth or a
// wrong-typed value reports false.
func decodePatchProbe(raw json.RawMessage) (*heartbeat.ProbePatch, heartbeat.AccessTokenPatch, bool) {
	var body patchProbeBody
	if !decodeStrictRaw(raw, &body) {
		return nil, heartbeat.AccessTokenPatch{}, false
	}
	patch := &heartbeat.ProbePatch{
		URL:              body.URL,
		ExpectedStatuses: body.ExpectedStatuses,
		TimeoutSeconds:   body.TimeoutSeconds,
		IntervalSeconds:  body.IntervalSeconds,
	}
	switch {
	case len(body.BodyMatch) == 0:
	case string(body.BodyMatch) == jsonNull:
		patch.ClearBodyMatch = true
	default:
		var bodyMatch string
		if !decodeStrictRaw(body.BodyMatch, &bodyMatch) {
			return nil, heartbeat.AccessTokenPatch{}, false
		}
		patch.BodyMatch = &bodyMatch
	}

	if len(body.External) > 0 {
		var external bool
		if string(body.External) == jsonNull || !decodeStrictRaw(body.External, &external) {
			return nil, heartbeat.AccessTokenPatch{}, false
		}
		patch.External = &external
	}

	var tokenPatch heartbeat.AccessTokenPatch
	switch {
	case len(body.AccessToken) == 0:
	case string(body.AccessToken) == jsonNull:
		tokenPatch.Action = heartbeat.AccessTokenClear
	default:
		var token createAccessTokenBody
		if !decodeStrictRaw(body.AccessToken, &token) {
			return nil, heartbeat.AccessTokenPatch{}, false
		}
		tokenPatch = heartbeat.AccessTokenPatch{
			Action: heartbeat.AccessTokenReplace,
			Token:  heartbeat.AccessToken{ClientID: token.ClientID, ClientSecret: token.ClientSecret},
		}
	}
	return patch, tokenPatch, true
}

// pingResponseBody is the 200 body of a ping: the check's derived state after it.
type pingResponseBody struct {
	AppID string `json:"app_id"`
	Name  string `json:"name"`
	State string `json:"state"`
}

// checkDestinationView is one destination a check alerts.
type checkDestinationView struct {
	Name    string `json:"name"`
	Type    string `json:"type"`
	Enabled bool   `json:"enabled"`
}

// checkView is the operator JSON form of one heartbeat check. Timestamps are
// RFC3339 UTC or null, and Destinations is never null. State is the derived
// state (new, up, late or down); Paused is reported separately.
type checkView struct {
	ID            int64                  `json:"id"`
	AppID         string                 `json:"app_id"`
	Name          string                 `json:"name"`
	PeriodSeconds int                    `json:"period_seconds"`
	GraceSeconds  int                    `json:"grace_seconds"`
	Paused        bool                   `json:"paused"`
	State         string                 `json:"state"`
	LastPingAt    *string                `json:"last_ping_at"`
	LastPingKind  *string                `json:"last_ping_kind"`
	DownSince     *string                `json:"down_since"`
	DownReason    *string                `json:"down_reason"`
	DeadlineAt    string                 `json:"deadline_at"`
	Destinations  []checkDestinationView `json:"destinations"`
	OwnerKind     string                 `json:"owner_kind"`
	OwnerAppID    *string                `json:"owner_app_id"`
	CreatedAt     string                 `json:"created_at"`
	UpdatedAt     string                 `json:"updated_at"`
	// Probe is set only for probe checks; push checks omit the key.
	Probe *checkProbeView `json:"probe,omitempty"`
}

// adminCheckView is checkView plus the operator-only display label, serialised last (string or
// null, never omitted). App-scoped routes keep using checkView, so they never carry the key.
type adminCheckView struct {
	checkView
	Label *string `json:"label"`
	// AccessHostAllowlisted is the host-level fact that the check's probe host is a registered
	// Access host (ignores external, scheme and own token). Operator-only, like Label.
	AccessHostAllowlisted bool `json:"access_host_allowlisted"`
}

// adminCheckResponseBody wraps one admin check view.
type adminCheckResponseBody struct {
	Check adminCheckView `json:"check"`
}

// adminChecksResponseBody wraps the admin check list; the slice is never nil.
type adminChecksResponseBody struct {
	Checks []adminCheckView `json:"checks"`
}

// checkProbeView is the probe block of a probe check's view. It never carries
// the sealed token, credentials, result detail, config version or next-probe
// time.
type checkProbeView struct {
	URL                 string                    `json:"url"`
	ExpectedStatuses    []int                     `json:"expected_statuses"`
	BodyMatch           *string                   `json:"body_match"`
	TimeoutSeconds      int                       `json:"timeout_seconds"`
	IntervalSeconds     int                       `json:"interval_seconds"`
	ConsecutiveFailures int                       `json:"consecutive_failures"`
	FailureThreshold    int                       `json:"failure_threshold"`
	HasAccessToken      bool                      `json:"has_access_token"`
	External            bool                      `json:"external"`
	LastResult          *checkProbeLastResultView `json:"last_result"`
}

// checkProbeLastResultView is the last accepted probe result; a null reason is
// a success and a null status is a transport failure.
type checkProbeLastResultView struct {
	At     string  `json:"at"`
	Status *int    `json:"status"`
	Reason *string `json:"reason"`
}

// checkResponseBody wraps one check view.
type checkResponseBody struct {
	Check checkView `json:"check"`
}

// checksResponseBody wraps the check list; the slice is never nil.
type checksResponseBody struct {
	Checks []checkView `json:"checks"`
}

// deleteCheckResponseBody is the idempotent check delete result.
type deleteCheckResponseBody struct {
	ID      int64 `json:"id"`
	Deleted bool  `json:"deleted"`
}

// requireHeartbeats wraps a heartbeat handler so that it fails closed: with no
// Heartbeats configured the request is answered 503 before anything else is
// looked at.
func (server *Server) requireHeartbeats(handler http.HandlerFunc) http.HandlerFunc {
	return func(responseWriter http.ResponseWriter, request *http.Request) {
		// Check state is operational data: never cache it or let a browser sniff it.
		setSensitiveHeaders(responseWriter)
		if server.heartbeats == nil {
			writeError(responseWriter, http.StatusServiceUnavailable, errMsgHeartbeatsUnavailable)
			return
		}
		handler(responseWriter, request)
	}
}

// handlePingCheck serves POST /v1/heartbeats/{app_id}/{name}. The body is
// ignored so a bare `curl -X POST` works.
func (server *Server) handlePingCheck(responseWriter http.ResponseWriter, request *http.Request) {
	check, err := server.heartbeats.Ping(request.Context(), request.PathValue(pathValueAppID), request.PathValue(pathValueName))
	server.writePingOutcome(responseWriter, request, check, err)
}

// handleFailCheck serves POST /v1/heartbeats/{app_id}/{name}/fail.
func (server *Server) handleFailCheck(responseWriter http.ResponseWriter, request *http.Request) {
	check, err := server.heartbeats.Fail(request.Context(), request.PathValue(pathValueAppID), request.PathValue(pathValueName))
	server.writePingOutcome(responseWriter, request, check, err)
}

// writePingOutcome answers a ping with the check's derived state, or maps err. A
// ping on a paused check is a normal 200: it is recorded and reports the state.
func (server *Server) writePingOutcome(
	responseWriter http.ResponseWriter, request *http.Request, check heartbeat.StoredCheck, err error,
) {
	if err != nil {
		server.writeHeartbeatError(responseWriter, request, err)
		return
	}
	writeJSON(responseWriter, http.StatusOK, pingResponseBody{
		AppID: check.AppID,
		Name:  check.Name,
		State: heartbeat.DerivedState(check, server.now()),
	})
}

// handleListChecks serves GET /v1/admin/heartbeats.
func (server *Server) handleListChecks(responseWriter http.ResponseWriter, request *http.Request) {
	checks, err := server.heartbeats.List(request.Context())
	if err != nil {
		server.writeHeartbeatError(responseWriter, request, err)
		return
	}
	now := server.now()
	hosts := server.adminAccessHostSet(request)
	views := make([]adminCheckView, 0, len(checks))
	for _, check := range checks {
		views = append(views, newAdminCheckView(check, now, hosts))
	}
	writeJSON(responseWriter, http.StatusOK, adminChecksResponseBody{Checks: views})
}

// handleCreateCheck serves POST /v1/admin/heartbeats (201).
func (server *Server) handleCreateCheck(responseWriter http.ResponseWriter, request *http.Request) {
	var body createCheckRequestBody
	if !decodeJSON(responseWriter, request, &body, maxAdminBodyBytes) {
		return
	}

	// The label is judged first, right after decoding: an invalid label wins over any
	// other 400 and never reaches the service.
	label, _, labelErr := decodeLabelField(body.Label)
	if labelErr != nil {
		server.writeHeartbeatError(responseWriter, request, labelErr)
		return
	}

	periodSeconds, periodOK := parseScheduleField(body.PeriodSeconds)
	graceSeconds, graceOK := parseScheduleField(body.GraceSeconds)
	probeConfig, accessToken, probeOK := decodeCreateProbe(body.Probe)
	if !periodOK || !graceOK || !probeOK {
		writeError(responseWriter, http.StatusBadRequest, errMsgInvalidJSONBody)
		return
	}

	// The handler judges the label before the service, as above. It does not judge
	// schedule presence on a probe create: it records it and ValidateNewCheck answers,
	// so app_id and name errors keep their precedence over the schedule rules.
	check, err := server.heartbeats.Create(request.Context(), heartbeat.NewCheck{
		AppID:            body.AppID,
		Name:             body.Name,
		PeriodSeconds:    periodSeconds,
		GraceSeconds:     graceSeconds,
		DestinationNames: body.Destinations,
		OwnerKind:        registry.OwnerOperator,
		Probe:            probeConfig,
		AccessToken:      accessToken,
		ScheduleSupplied: len(body.PeriodSeconds) > 0 || len(body.GraceSeconds) > 0,
		Label:            label,
	})
	if err != nil {
		server.writeHeartbeatError(responseWriter, request, err)
		return
	}
	hosts := server.adminAccessHostSet(request)
	writeJSON(responseWriter, http.StatusCreated, adminCheckResponseBody{Check: newAdminCheckView(check, server.now(), hosts)})
}

// handleGetCheck serves GET /v1/admin/heartbeats/{id}.
func (server *Server) handleGetCheck(responseWriter http.ResponseWriter, request *http.Request) {
	id, ok := parseCheckID(responseWriter, request)
	if !ok {
		return
	}

	check, err := server.heartbeats.Get(request.Context(), id)
	server.writeAdminCheckOutcome(responseWriter, request, check, err)
}

// handleUpdateCheck serves PATCH /v1/admin/heartbeats/{id}. A field the body
// omits keeps the check's current value; the service validates the merged
// result. A body naming no mutable field changes nothing.
func (server *Server) handleUpdateCheck(responseWriter http.ResponseWriter, request *http.Request) {
	id, ok := parseCheckID(responseWriter, request)
	if !ok {
		return
	}

	var body patchCheckRequestBody
	if !decodeJSON(responseWriter, request, &body, maxAdminBodyBytes) {
		return
	}
	if len(body.AppID) > 0 || len(body.Name) > 0 {
		writeError(responseWriter, http.StatusBadRequest, errMsgCheckIdentityImmutable)
		return
	}

	// A probe is never removed or added by a PATCH, whatever the stored kind: the
	// answer needs no lookup, so it precedes the service (an unknown id is 400 too).
	if string(body.Probe) == jsonNull {
		writeError(responseWriter, http.StatusBadRequest, errMsgCheckKindImmutable)
		return
	}
	// The label is judged after the two immutability 400s and before the probe object.
	label, clearLabel, labelErr := decodeLabelField(body.Label)
	if labelErr != nil {
		server.writeHeartbeatError(responseWriter, request, labelErr)
		return
	}
	var probePatch *heartbeat.ProbePatch
	var tokenPatch heartbeat.AccessTokenPatch
	if len(body.Probe) > 0 {
		var probeOK bool
		probePatch, tokenPatch, probeOK = decodePatchProbe(body.Probe)
		if !probeOK {
			writeError(responseWriter, http.StatusBadRequest, errMsgInvalidJSONBody)
			return
		}
	}

	// The merge of omitted fields happens inside the service, under the check's row
	// lock: merging here would read the check unlocked and let a concurrent PATCH
	// of other fields be reverted.
	patched, err := server.heartbeats.Patch(request.Context(), id, heartbeat.CheckPatch{
		PeriodSeconds:    body.PeriodSeconds,
		GraceSeconds:     body.GraceSeconds,
		DestinationNames: body.Destinations,
		Probe:            probePatch,
		AccessToken:      tokenPatch,
		Label:            label,
		ClearLabel:       clearLabel,
	})
	server.writeAdminCheckOutcome(responseWriter, request, patched, err)
}

// handleDeleteCheck serves DELETE /v1/admin/heartbeats/{id}, idempotently: a
// check that is already gone answers 200 with deleted false.
func (server *Server) handleDeleteCheck(responseWriter http.ResponseWriter, request *http.Request) {
	id, ok := parseCheckID(responseWriter, request)
	if !ok {
		return
	}

	deleted, err := server.heartbeats.Delete(request.Context(), id)
	if err != nil {
		server.writeHeartbeatError(responseWriter, request, err)
		return
	}
	writeJSON(responseWriter, http.StatusOK, deleteCheckResponseBody{ID: id, Deleted: deleted})
}

// handlePauseCheck serves POST /v1/admin/heartbeats/{id}/pause, idempotently.
func (server *Server) handlePauseCheck(responseWriter http.ResponseWriter, request *http.Request) {
	id, ok := parseCheckID(responseWriter, request)
	if !ok {
		return
	}

	check, err := server.heartbeats.Pause(request.Context(), id)
	server.writeAdminCheckOutcome(responseWriter, request, check, err)
}

// handleResumeCheck serves POST /v1/admin/heartbeats/{id}/resume, idempotently.
func (server *Server) handleResumeCheck(responseWriter http.ResponseWriter, request *http.Request) {
	id, ok := parseCheckID(responseWriter, request)
	if !ok {
		return
	}

	check, err := server.heartbeats.Resume(request.Context(), id)
	server.writeAdminCheckOutcome(responseWriter, request, check, err)
}

// writeAdminCheckOutcome answers with the 200 {"check":...} body carrying the operator
// label, or maps err.
func (server *Server) writeAdminCheckOutcome(
	responseWriter http.ResponseWriter, request *http.Request, check heartbeat.StoredCheck, err error,
) {
	if err != nil {
		server.writeHeartbeatError(responseWriter, request, err)
		return
	}
	hosts := server.adminAccessHostSet(request)
	writeJSON(responseWriter, http.StatusOK, adminCheckResponseBody{Check: newAdminCheckView(check, server.now(), hosts)})
}

// writeAppCheckOutcome is the app-scoped variant: the body never carries the label.
func (server *Server) writeAppCheckOutcome(
	responseWriter http.ResponseWriter, request *http.Request, check heartbeat.StoredCheck, err error,
) {
	if err != nil {
		server.writeHeartbeatError(responseWriter, request, err)
		return
	}
	writeJSON(responseWriter, http.StatusOK, checkResponseBody{Check: newCheckView(check, server.now())})
}

// newAdminCheckView is newCheckView plus the operator label and the host-level allowlist fact.
func newAdminCheckView(check heartbeat.StoredCheck, now time.Time, hosts heartbeat.AccessHostSet) adminCheckView {
	return adminCheckView{
		checkView:             newCheckView(check, now),
		Label:                 check.Label,
		AccessHostAllowlisted: check.Probe != nil && hosts.Matches(check.Probe.Config.URL),
	}
}

// adminAccessHostSet loads the registered Access hosts once for an admin response. A read
// error is logged and answered with an empty set (the field reports false), never failing
// the request.
func (server *Server) adminAccessHostSet(request *http.Request) heartbeat.AccessHostSet {
	ctx, cancel := context.WithTimeout(request.Context(), heartbeat.AccessHostReadTimeout)
	defer cancel()
	hosts, err := server.loadAccessHostSet(ctx)
	if err != nil {
		server.logger.Error("access host allowlist read failed", "path", request.URL.Path, "error", err)
		return heartbeat.NewAccessHostSet(nil)
	}
	return hosts
}

// parseCheckID reads the {id} path value as a canonical positive integer (no
// sign, no leading zeros, so each check has exactly one URL). On failure it
// writes 400 "invalid check id" and returns false.
func parseCheckID(responseWriter http.ResponseWriter, request *http.Request) (int64, bool) {
	return parsePositiveID(responseWriter, request, errMsgInvalidCheckID)
}

// newCheckView converts a stored check into its JSON view as of now. Times are
// UTC, the state is the derived one, down_since is set only while the check is
// down, and the destinations slice is never nil.
func newCheckView(check heartbeat.StoredCheck, now time.Time) checkView {
	destinations := make([]checkDestinationView, 0, len(check.Destinations))
	for _, destination := range check.Destinations {
		destinations = append(destinations, checkDestinationView{
			Name:    destination.Name,
			Type:    destination.Type,
			Enabled: destination.Enabled,
		})
	}
	// A stale reason is never shown on a non-down check (fail closed).
	var downReason *string
	if check.State == heartbeat.StateDown {
		downReason = check.DownReason
	}
	return checkView{
		ID:            check.ID,
		AppID:         check.AppID,
		Name:          check.Name,
		PeriodSeconds: check.PeriodSeconds,
		GraceSeconds:  check.GraceSeconds,
		Paused:        check.Paused,
		State:         heartbeat.DerivedState(check, now),
		LastPingAt:    formatUTC(check.LastPingAt),
		LastPingKind:  check.LastPingKind,
		DownSince:     formatUTC(heartbeat.ActiveDownSince(check)),
		DownReason:    downReason,
		DeadlineAt:    heartbeat.Deadline(check).UTC().Format(time.RFC3339),
		Destinations:  destinations,
		OwnerKind:     check.OwnerKind,
		OwnerAppID:    check.OwnerAppID,
		CreatedAt:     check.CreatedAt.UTC().Format(time.RFC3339),
		UpdatedAt:     check.UpdatedAt.UTC().Format(time.RFC3339),
		Probe:         newCheckProbeView(check.Probe),
	}
}

// newCheckProbeView converts probe state into its view, or nil for a push check.
func newCheckProbeView(probe *heartbeat.ProbeState) *checkProbeView {
	if probe == nil {
		return nil
	}
	var lastResult *checkProbeLastResultView
	if probe.LastResult != nil {
		lastResult = &checkProbeLastResultView{
			At:     probe.LastResult.At.UTC().Format(time.RFC3339),
			Status: probe.LastResult.Status,
			Reason: probe.LastResult.Reason,
		}
	}
	return &checkProbeView{
		URL:                 probe.Config.URL,
		ExpectedStatuses:    append([]int{}, probe.Config.ExpectedStatuses...),
		BodyMatch:           probe.Config.BodyMatch,
		TimeoutSeconds:      probe.Config.TimeoutSeconds,
		IntervalSeconds:     probe.Config.IntervalSeconds,
		ConsecutiveFailures: probe.ConsecutiveFailures,
		FailureThreshold:    heartbeat.ProbeFailureThreshold,
		HasAccessToken:      probe.HasAccessToken,
		External:            probe.Config.External,
		LastResult:          lastResult,
	}
}

// formatUTC renders a timestamp as RFC3339 UTC, or nil for a nil time.
func formatUTC(value *time.Time) *string {
	if value == nil {
		return nil
	}
	formatted := value.UTC().Format(time.RFC3339)
	return &formatted
}

// writeHeartbeatError is the single chokepoint mapping a heartbeat-service
// error to an HTTP response. Validation errors carry a client-safe message;
// known sentinels map to fixed messages; anything else is logged (path only,
// never the request body) and answered with a generic 500 so no internal detail
// leaks.
func (server *Server) writeHeartbeatError(responseWriter http.ResponseWriter, request *http.Request, err error) {
	var validationErr *heartbeat.ValidationError
	switch {
	case errors.As(err, &validationErr):
		writeError(responseWriter, http.StatusBadRequest, validationErr.Message)
	case errors.Is(err, heartbeat.ErrCheckNotFound):
		writeError(responseWriter, http.StatusNotFound, errMsgCheckNotFound)
	case errors.Is(err, heartbeat.ErrCheckExists):
		writeError(responseWriter, http.StatusConflict, errMsgCheckExists)
	case errors.Is(err, heartbeat.ErrUnknownApp):
		writeError(responseWriter, http.StatusBadRequest, errMsgUnknownApp)
	case errors.Is(err, heartbeat.ErrAppLookupUnavailable):
		writeError(responseWriter, http.StatusServiceUnavailable, errMsgAppLookupUnavailable)
	case errors.Is(err, heartbeat.ErrProbeCheckPing):
		writeError(responseWriter, http.StatusConflict, errMsgProbeCheckPing)
	case errors.Is(err, registry.ErrUnknownDestination):
		writeError(responseWriter, http.StatusBadRequest, errMsgUnknownDestination)
	case errors.Is(err, registry.ErrCheckViolation):
		// A CHECK the database enforces (an app-owned check's app_id must stay its owner's id) is a
		// request the client can correct, not a server fault. The error text names the operation and the
		// constraint (never row data), so a Go validator that drifts from a CHECK is not a silent 400.
		server.logger.Warn("heartbeat request violated a data constraint", "error", err, "path", request.URL.Path)
		writeError(responseWriter, http.StatusBadRequest, errMsgConstraintViolation)
	case errors.Is(err, context.Canceled):
		// The client went away: not a server fault, and a client that can
		// disconnect at will must not be able to flood the error log. The response
		// is moot, but stays the generic 500.
		server.logger.Debug("heartbeat request canceled", "path", request.URL.Path)
		writeError(responseWriter, http.StatusInternalServerError, errMsgInternalError)
	case errors.Is(err, context.DeadlineExceeded):
		// A deadline is ambiguous (a client-supplied one or a server/driver one such
		// as a saturated pool), so it is logged where an operator can see it. The
		// body stays the generic 500.
		server.logger.Warn("heartbeat request deadline exceeded", "error", err, "path", request.URL.Path)
		writeError(responseWriter, http.StatusInternalServerError, errMsgInternalError)
	default:
		server.logger.Error("heartbeat service error", "error", err, "path", request.URL.Path)
		writeError(responseWriter, http.StatusInternalServerError, errMsgInternalError)
	}
}
