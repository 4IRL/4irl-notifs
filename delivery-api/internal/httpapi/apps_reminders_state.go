package httpapi

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/personhash"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
)

const (
	// maxReminderStateBodyBytes caps a state batch body.
	maxReminderStateBodyBytes = 256 << 10
	// maxReminderSnapshotBodyBytes caps the (empty or `{}`) body of the snapshot routes.
	maxReminderSnapshotBodyBytes = 1 << 10
	// reminderSnapshotIDBytes is the byte length of a generated snapshot id.
	reminderSnapshotIDBytes = 16
	// reminderSnapshotRouteFieldName is the field name reported for a bad snapshot path id.
	reminderSnapshotRouteFieldName = "snapshot_id"

	// errCodeInvalidReminderState is the `code` of every 400 the state routes answer.
	errCodeInvalidReminderState = "invalid_reminder_state"
	errCodeNotFound             = "not_found"
	errCodeNoCatalog            = "no_catalog"
	errCodeSnapshotNotFound     = "snapshot_not_found"
	errCodeSnapshotCommitted    = "snapshot_committed"
	errCodeSnapshotInconsistent = "snapshot_inconsistent"
	errCodeSnapshotExpired      = "snapshot_expired"
	errCodeOverCap              = "over_cap"
	errCodeTooManySnapshots     = "too_many_snapshots"
	errCodeUnknownApp           = "unknown_app"
	errCodeCapOutOfRange        = "cap_out_of_range"
	errCodeUnknownReason        = "unknown_reason"

	errMsgReminderMalformed      = "$: malformed JSON"
	errMsgReminderNotFound       = "not found"
	errMsgReminderUnknownGroup   = "unknown group"
	errMsgReminderNoCatalog      = "no catalog"
	errMsgSnapshotNotFound       = "snapshot not found"
	errMsgSnapshotCommitted      = "snapshot already committed"
	errMsgSnapshotExpired        = "snapshot expired"
	errMsgSnapshotInconsistent   = "snapshot inconsistent"
	errMsgTooManySnapshots       = "too many open snapshots"
	errMsgCapItems               = "items cap exceeded"
	errMsgCapItemsTotal          = "items hard ceiling exceeded"
	errMsgCapGroups              = "groups cap exceeded"
	errMsgCapPersons             = "persons cap exceeded"
	errMsgReminderStageAtInvalid = "must be an RFC3339 timestamp"
	errMsgPersonHashPathInvalid  = "must be a person hash"
)

// ---------------------------------------------------------------- wire request types

type wireStateBody struct {
	SnapshotID  string                        `json:"snapshot_id"`
	Groups      wireUpsertDelete[wireGroup]   `json:"groups"`
	Items       wireUpsertDelete[wireItem]    `json:"items"`
	Preferences wireUpsertDelete[wirePrefsIn] `json:"preferences"`
}

type wireUpsertDelete[T any] struct {
	Upsert []T      `json:"upsert"`
	Delete []string `json:"delete"`
}

type wireGroup struct {
	Key          string            `json:"key"`
	Label        string            `json:"label"`
	TimeZone     string            `json:"time_zone"`
	URL          string            `json:"url"`
	Members      []string          `json:"members"`
	Destinations []wireDestination `json:"destinations"`
}

type wireDestination struct {
	DestinationID int64    `json:"destination_id"`
	SlotMinute    *int     `json:"slot_minute"`
	EnabledTypes  []string `json:"enabled_types"`
}

type wireItem struct {
	Key             string      `json:"key"`
	GroupKey        string      `json:"group_key"`
	TypeID          string      `json:"type_id"`
	Label           string      `json:"label"`
	URL             string      `json:"url"`
	ActorPersonHash string      `json:"actor_person_hash"`
	Audience        []string    `json:"audience"`
	Stages          []wireStage `json:"stages"`
}

type wireStage struct {
	Name string `json:"name"`
	At   string `json:"at"`
}

type wirePrefsIn struct {
	PersonHash string              `json:"person_hash"`
	Enabled    *bool               `json:"enabled"`
	TimeZone   string              `json:"time_zone"`
	SlotMinute *int                `json:"slot_minute"`
	Weekday    *int                `json:"weekday"`
	Groups     []wirePrefGroup     `json:"groups"`
	Types      []wirePrefTypeIn    `json:"types"`
	Items      []wirePrefItemInput `json:"items"`
}

type wirePrefGroup struct {
	GroupKey string `json:"group_key"`
	OptedIn  bool   `json:"opted_in"`
}

type wirePrefTypeIn struct {
	TypeID                 string  `json:"type_id"`
	Enabled                *bool   `json:"enabled"`
	Routing                string  `json:"routing"`
	PersonalDestinationID  *int64  `json:"personal_destination_id"`
	PersonalDestinationIDs []int64 `json:"personal_destination_ids"`
	Cadence                string  `json:"cadence"`
	CadenceDays            *int    `json:"cadence_days"`
}

type wirePrefItemInput struct {
	ItemKey     string `json:"item_key"`
	Muted       bool   `json:"muted"`
	Enabled     *bool  `json:"enabled"`
	Cadence     string `json:"cadence"`
	CadenceDays *int   `json:"cadence_days"`
}

// ---------------------------------------------------------------- wire response types

type wireGroupOut struct {
	Key          string               `json:"key"`
	Label        string               `json:"label"`
	TimeZone     string               `json:"time_zone,omitempty"`
	URL          string               `json:"url,omitempty"`
	Members      []string             `json:"members"`
	Destinations []wireDestinationOut `json:"destinations"`
}

type wireDestinationOut struct {
	DestinationID int64    `json:"destination_id"`
	SlotMinute    int      `json:"slot_minute"`
	EnabledTypes  []string `json:"enabled_types"`
}

type wireItemOut struct {
	Key             string      `json:"key"`
	GroupKey        string      `json:"group_key"`
	TypeID          string      `json:"type_id"`
	Label           string      `json:"label"`
	URL             string      `json:"url,omitempty"`
	ActorPersonHash string      `json:"actor_person_hash,omitempty"`
	Audience        []string    `json:"audience"`
	Stages          []wireStage `json:"stages"`
	StageEpoch      int         `json:"stage_epoch"`
	ExpiresAt       string      `json:"expires_at"`
}

type wirePrefOut struct {
	PersonHash string            `json:"person_hash"`
	Enabled    bool              `json:"enabled"`
	TimeZone   string            `json:"time_zone,omitempty"`
	SlotMinute *int              `json:"slot_minute,omitempty"`
	Weekday    *int              `json:"weekday,omitempty"`
	Groups     []wirePrefGroup   `json:"groups"`
	Types      []wirePrefTypeOut `json:"types"`
	Items      []wirePrefItemOut `json:"items"`
}

type wirePrefTypeOut struct {
	TypeID                 string  `json:"type_id"`
	Enabled                *bool   `json:"enabled,omitempty"`
	Routing                string  `json:"routing,omitempty"`
	PersonalDestinationID  *int64  `json:"personal_destination_id,omitempty"`
	PersonalDestinationIDs []int64 `json:"personal_destination_ids,omitempty"`
	Cadence                string  `json:"cadence,omitempty"`
	CadenceDays            *int    `json:"cadence_days,omitempty"`
}

// singleDestinationID is the old single-id wire value: the id when the type
// names exactly one destination, nil otherwise.
func singleDestinationID(ids []int64) *int64 {
	if len(ids) != 1 {
		return nil
	}
	only := ids[0]
	return &only
}

type wirePrefItemOut struct {
	ItemKey     string `json:"item_key"`
	Muted       bool   `json:"muted"`
	Enabled     *bool  `json:"enabled,omitempty"`
	Cadence     string `json:"cadence,omitempty"`
	CadenceDays *int   `json:"cadence_days,omitempty"`
}

type wireCounts struct {
	Upserted int `json:"upserted"`
	Deleted  int `json:"deleted"`
}

type wireAppliedBody struct {
	Applied struct {
		Groups      wireCounts `json:"groups"`
		Items       wireCounts `json:"items"`
		Preferences wireCounts `json:"preferences"`
	} `json:"applied"`
}

// ---------------------------------------------------------------- conversion

// convertStateBody maps the wire body to a reminders.Batch. A failure is the fixed-text *ValidationError the
// 400 reports (never echoing input).
func convertStateBody(wire wireStateBody) (reminders.Batch, error) {
	batch := reminders.Batch{
		SnapshotID:        wire.SnapshotID,
		DeleteGroups:      wire.Groups.Delete,
		DeleteItems:       wire.Items.Delete,
		DeletePreferences: wire.Preferences.Delete,
	}
	for groupIndex, group := range wire.Groups.Upsert {
		converted := reminders.Group{Key: group.Key, Label: group.Label, TimeZone: group.TimeZone, URL: group.URL, Members: group.Members}
		for destinationIndex, destination := range group.Destinations {
			if destination.SlotMinute == nil {
				// Required: an omitted slot must not silently schedule at midnight (fail closed).
				return reminders.Batch{}, &reminders.ValidationError{
					Field: "groups.upsert[" + strconv.Itoa(groupIndex) + "].destinations[" +
						strconv.Itoa(destinationIndex) + "].slot_minute",
					Problem: "is required",
				}
			}
			converted.Destinations = append(converted.Destinations, reminders.GroupDestination{
				DestinationID: destination.DestinationID,
				SlotMinute:    *destination.SlotMinute,
				EnabledTypes:  destination.EnabledTypes,
			})
		}
		batch.UpsertGroups = append(batch.UpsertGroups, converted)
	}
	for index, item := range wire.Items.Upsert {
		converted := reminders.Item{
			Key: item.Key, GroupKey: item.GroupKey, TypeID: item.TypeID, Label: item.Label,
			URL: item.URL, ActorPersonHash: item.ActorPersonHash, Audience: item.Audience,
		}
		for stageIndex, stage := range item.Stages {
			at, err := time.Parse(time.RFC3339, stage.At)
			if err != nil {
				return reminders.Batch{}, &reminders.ValidationError{
					Field:   "items.upsert[" + strconv.Itoa(index) + "].stages[" + strconv.Itoa(stageIndex) + "].at",
					Problem: errMsgReminderStageAtInvalid,
				}
			}
			converted.Stages = append(converted.Stages, reminders.Stage{Name: stage.Name, At: at})
		}
		batch.UpsertItems = append(batch.UpsertItems, converted)
	}
	for _, preference := range wire.Preferences.Upsert {
		batch.UpsertPreferences = append(batch.UpsertPreferences, convertPreference(preference))
	}
	return batch, nil
}

func convertPreference(wire wirePrefsIn) reminders.Preference {
	// An omitted (or null) enabled means the person is on; only an explicit false turns them off.
	enabled := wire.Enabled == nil || *wire.Enabled
	preference := reminders.Preference{
		PersonHash: wire.PersonHash, Enabled: enabled, TimeZone: wire.TimeZone,
		SlotMinute: wire.SlotMinute, Weekday: wire.Weekday,
	}
	for _, group := range wire.Groups {
		preference.Groups = append(preference.Groups, reminders.PreferenceGroup{GroupKey: group.GroupKey, OptedIn: group.OptedIn})
	}
	for _, prefType := range wire.Types {
		preference.Types = append(preference.Types, reminders.PreferenceType{
			TypeID: prefType.TypeID, Enabled: prefType.Enabled, Routing: prefType.Routing,
			PersonalDestinationIDs:      prefType.PersonalDestinationIDs,
			LegacyPersonalDestinationID: prefType.PersonalDestinationID, Cadence: prefType.Cadence, CadenceDays: prefType.CadenceDays,
		})
	}
	for _, prefItem := range wire.Items {
		preference.Items = append(preference.Items, reminders.PreferenceItem{
			ItemKey: prefItem.ItemKey, Muted: prefItem.Muted, Enabled: prefItem.Enabled,
			Cadence: prefItem.Cadence, CadenceDays: prefItem.CadenceDays,
		})
	}
	return preference
}

func formatReminderTime(instant time.Time) string {
	return instant.UTC().Format(time.RFC3339Nano)
}

func nonNil(values []string) []string {
	if values == nil {
		return []string{}
	}
	return values
}

// ---------------------------------------------------------------- shared request plumbing

// readReminderBody reads the whole body under the given cap; on failure it has already answered.
func (server *Server) readReminderBody(responseWriter http.ResponseWriter, request *http.Request, limit int64) ([]byte, bool) {
	defer boundBodyRead(responseWriter)()
	raw, err := io.ReadAll(http.MaxBytesReader(responseWriter, request.Body, limit))
	if err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			writeError(responseWriter, http.StatusRequestEntityTooLarge, errMsgBodyTooLarge)
			return nil, false
		}
		writeErrorCode(responseWriter, http.StatusBadRequest, errCodeInvalidReminderState, errMsgReminderMalformed)
		return nil, false
	}
	return raw, true
}

// decodeStrictReminderJSON decodes exactly one JSON value, refusing unknown keys. Any failure is the fixed
// malformed-JSON text, never the decoder's own (which can echo a key).
func decodeStrictReminderJSON(raw []byte, destination any) bool {
	// The body must be a JSON object: a bare `null` would otherwise decode to the zero value.
	if !bytes.HasPrefix(bytes.TrimSpace(raw), []byte("{")) {
		return false
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(destination); err != nil {
		return false
	}
	var extra json.RawMessage
	return errors.Is(decoder.Decode(&extra), io.EOF)
}

func writeReminderInvalid(responseWriter http.ResponseWriter, field, problem string) {
	writeErrorCode(responseWriter, http.StatusBadRequest, errCodeInvalidReminderState, field+": "+problem)
}

// writeReminderValidationError answers any *ValidationError (a path key or a convertStateBody
// failure) as the invalid_reminder_state 400, and any other error as the malformed text.
func writeReminderValidationError(responseWriter http.ResponseWriter, err error) {
	var validationErr *reminders.ValidationError
	if errors.As(err, &validationErr) {
		writeReminderInvalid(responseWriter, validationErr.Field, validationErr.Problem)
		return
	}
	writeErrorCode(responseWriter, http.StatusBadRequest, errCodeInvalidReminderState, errMsgReminderMalformed)
}

// writeReminderStateError is the one chokepoint mapping a store error to the error table. Anything it does
// not recognise fails closed to a 500 (path-only log).
func (server *Server) writeReminderStateError(responseWriter http.ResponseWriter, request *http.Request, appID string, err error) {
	var validationErr *reminders.ValidationError
	var capErr *reminders.CapError
	switch {
	case errors.As(err, &validationErr):
		writeReminderInvalid(responseWriter, validationErr.Field, validationErr.Problem)
	case errors.Is(err, reminders.ErrUnknownGroup):
		writeErrorCode(responseWriter, http.StatusBadRequest, errCodeInvalidReminderState, errMsgReminderUnknownGroup)
	case errors.Is(err, reminders.ErrUnknownDestination):
		writeErrorCode(responseWriter, http.StatusBadRequest, errCodeInvalidReminderState, errMsgUnknownDestination)
	case errors.Is(err, reminders.ErrGroupNotFound), errors.Is(err, reminders.ErrItemNotFound), errors.Is(err, reminders.ErrPreferenceNotFound):
		writeErrorCode(responseWriter, http.StatusNotFound, errCodeNotFound, errMsgReminderNotFound)
	case errors.Is(err, reminders.ErrNoCatalog):
		writeErrorCode(responseWriter, http.StatusConflict, errCodeNoCatalog, errMsgReminderNoCatalog)
	case errors.Is(err, reminders.ErrSnapshotNotFound):
		writeErrorCode(responseWriter, http.StatusNotFound, errCodeSnapshotNotFound, errMsgSnapshotNotFound)
	case errors.Is(err, reminders.ErrSnapshotCommitted):
		writeErrorCode(responseWriter, http.StatusConflict, errCodeSnapshotCommitted, errMsgSnapshotCommitted)
	case errors.Is(err, reminders.ErrSnapshotInconsistent):
		writeErrorCode(responseWriter, http.StatusConflict, errCodeSnapshotInconsistent, errMsgSnapshotInconsistent)
	case errors.Is(err, reminders.ErrSnapshotExpired):
		writeErrorCode(responseWriter, http.StatusGone, errCodeSnapshotExpired, errMsgSnapshotExpired)
	case errors.Is(err, reminders.ErrTooManySnapshots):
		server.logger.Warn("reminder snapshot open refused", "app_id", appID, "kind", "snapshots",
			"count", reminders.MaxOpenSnapshots, "limit", reminders.MaxOpenSnapshots)
		writeErrorCode(responseWriter, http.StatusTooManyRequests, errCodeTooManySnapshots, errMsgTooManySnapshots)
	case errors.As(err, &capErr):
		message, known := capMessage(capErr.Kind)
		if !known {
			server.logReminderStateFailure(request, err)
			writeError(responseWriter, http.StatusInternalServerError, errMsgInternalError)
			return
		}
		server.logger.Warn("reminder state cap exceeded", "app_id", appID, "kind", capErr.Kind,
			"count", capErr.Count, "limit", capErr.Limit)
		writeErrorCode(responseWriter, http.StatusTooManyRequests, errCodeOverCap, message)
	default:
		server.logReminderStateFailure(request, err)
		writeError(responseWriter, http.StatusInternalServerError, errMsgInternalError)
	}
}

func (server *Server) logReminderStateFailure(request *http.Request, err error) {
	server.logger.Error("reminder state request failed", "error", err, "path", request.URL.Path)
}

func capMessage(kind string) (string, bool) {
	switch kind {
	case reminders.CapKindItems:
		return errMsgCapItems, true
	case reminders.CapKindItemsTotal:
		return errMsgCapItemsTotal, true
	case reminders.CapKindGroups:
		return errMsgCapGroups, true
	case reminders.CapKindPersons:
		return errMsgCapPersons, true
	}
	return "", false
}

// ---------------------------------------------------------------- handlers

// handleAppPostReminderState serves POST /v1/apps/{app_id}/reminders/state.
func (server *Server) handleAppPostReminderState(responseWriter http.ResponseWriter, request *http.Request) {
	appID, ok := server.authenticatedAppID(responseWriter, request)
	if !ok {
		return
	}
	raw, ok := server.readReminderBody(responseWriter, request, maxReminderStateBodyBytes)
	if !ok {
		return
	}
	var wire wireStateBody
	if !decodeStrictReminderJSON(raw, &wire) {
		writeErrorCode(responseWriter, http.StatusBadRequest, errCodeInvalidReminderState, errMsgReminderMalformed)
		return
	}
	batch, err := convertStateBody(wire)
	if err != nil {
		writeReminderValidationError(responseWriter, err)
		return
	}
	result, err := server.appReminders.ApplyBatch(request.Context(), appID, batch, server.now())
	if err != nil {
		server.writeReminderStateError(responseWriter, request, appID, err)
		return
	}
	var body wireAppliedBody
	body.Applied.Groups = wireCounts{Upserted: result.Groups.Upserted, Deleted: result.Groups.Deleted}
	body.Applied.Items = wireCounts{Upserted: result.Items.Upserted, Deleted: result.Items.Deleted}
	body.Applied.Preferences = wireCounts{Upserted: result.Preferences.Upserted, Deleted: result.Preferences.Deleted}
	writeJSON(responseWriter, http.StatusOK, body)
}

// handleAppGetReminderGroup serves GET /v1/apps/{app_id}/reminders/groups/{group_key}.
func (server *Server) handleAppGetReminderGroup(responseWriter http.ResponseWriter, request *http.Request) {
	appID, ok := server.authenticatedAppID(responseWriter, request)
	if !ok {
		return
	}
	key := request.PathValue("group_key")
	if err := reminders.ValidateKey("group_key", key); err != nil {
		writeReminderValidationError(responseWriter, err)
		return
	}
	group, err := server.appReminders.GetGroup(request.Context(), appID, key)
	if err != nil {
		server.writeReminderStateError(responseWriter, request, appID, err)
		return
	}
	out := wireGroupOut{
		Key: group.Key, Label: group.Label, TimeZone: group.TimeZone, URL: group.URL,
		Members: nonNil(group.Members), Destinations: []wireDestinationOut{},
	}
	for _, destination := range group.Destinations {
		out.Destinations = append(out.Destinations, wireDestinationOut{
			DestinationID: destination.DestinationID, SlotMinute: destination.SlotMinute,
			EnabledTypes: nonNil(destination.EnabledTypes),
		})
	}
	writeJSON(responseWriter, http.StatusOK, map[string]any{"group": out})
}

// handleAppGetReminderItem serves GET /v1/apps/{app_id}/reminders/items/{item_key}.
func (server *Server) handleAppGetReminderItem(responseWriter http.ResponseWriter, request *http.Request) {
	appID, ok := server.authenticatedAppID(responseWriter, request)
	if !ok {
		return
	}
	key := request.PathValue("item_key")
	if err := reminders.ValidateKey("item_key", key); err != nil {
		writeReminderValidationError(responseWriter, err)
		return
	}
	item, err := server.appReminders.GetItem(request.Context(), appID, key)
	if err != nil {
		server.writeReminderStateError(responseWriter, request, appID, err)
		return
	}
	out := wireItemOut{
		Key: item.Key, GroupKey: item.GroupKey, TypeID: item.TypeID, Label: item.Label, URL: item.URL,
		ActorPersonHash: item.ActorPersonHash, Audience: nonNil(item.Audience), Stages: []wireStage{},
		StageEpoch: item.StageEpoch, ExpiresAt: formatReminderTime(item.ExpiresAt),
	}
	for _, stage := range item.Stages {
		out.Stages = append(out.Stages, wireStage{Name: stage.Name, At: formatReminderTime(stage.At)})
	}
	writeJSON(responseWriter, http.StatusOK, map[string]any{"item": out})
}

// handleAppGetReminderPreference serves GET /v1/apps/{app_id}/reminders/preferences/{person_hash}.
func (server *Server) handleAppGetReminderPreference(responseWriter http.ResponseWriter, request *http.Request) {
	appID, ok := server.authenticatedAppID(responseWriter, request)
	if !ok {
		return
	}
	hash := request.PathValue("person_hash")
	if !personhash.IsHash(hash) {
		writeReminderInvalid(responseWriter, "person_hash", errMsgPersonHashPathInvalid)
		return
	}
	preference, err := server.appReminders.GetPreference(request.Context(), appID, hash)
	if err != nil {
		server.writeReminderStateError(responseWriter, request, appID, err)
		return
	}
	out := wirePrefOut{
		PersonHash: preference.PersonHash, Enabled: preference.Enabled, TimeZone: preference.TimeZone,
		SlotMinute: preference.SlotMinute, Weekday: preference.Weekday,
		Groups: []wirePrefGroup{}, Types: []wirePrefTypeOut{}, Items: []wirePrefItemOut{},
	}
	for _, group := range preference.Groups {
		out.Groups = append(out.Groups, wirePrefGroup{GroupKey: group.GroupKey, OptedIn: group.OptedIn})
	}
	for _, prefType := range preference.Types {
		out.Types = append(out.Types, wirePrefTypeOut{
			TypeID: prefType.TypeID, Enabled: prefType.Enabled, Routing: prefType.Routing,
			PersonalDestinationID:  singleDestinationID(prefType.PersonalDestinationIDs),
			PersonalDestinationIDs: prefType.PersonalDestinationIDs, Cadence: prefType.Cadence, CadenceDays: prefType.CadenceDays,
		})
	}
	for _, prefItem := range preference.Items {
		out.Items = append(out.Items, wirePrefItemOut{
			ItemKey: prefItem.ItemKey, Muted: prefItem.Muted, Enabled: prefItem.Enabled,
			Cadence: prefItem.Cadence, CadenceDays: prefItem.CadenceDays,
		})
	}
	writeJSON(responseWriter, http.StatusOK, map[string]any{"preference": out})
}

// readEmptyObjectBody reads the 1 KiB body of a snapshot route, which must be empty or `{}`.
func (server *Server) readEmptyObjectBody(responseWriter http.ResponseWriter, request *http.Request) bool {
	raw, ok := server.readReminderBody(responseWriter, request, maxReminderSnapshotBodyBytes)
	if !ok {
		return false
	}
	if len(bytes.TrimSpace(raw)) == 0 {
		return true
	}
	var empty struct{}
	if !decodeStrictReminderJSON(raw, &empty) {
		writeErrorCode(responseWriter, http.StatusBadRequest, errCodeInvalidReminderState, errMsgReminderMalformed)
		return false
	}
	return true
}

// handleAppOpenReminderSnapshot serves POST /v1/apps/{app_id}/reminders/snapshots.
func (server *Server) handleAppOpenReminderSnapshot(responseWriter http.ResponseWriter, request *http.Request) {
	appID, ok := server.authenticatedAppID(responseWriter, request)
	if !ok {
		return
	}
	if !server.readEmptyObjectBody(responseWriter, request) {
		return
	}
	idBytes := make([]byte, reminderSnapshotIDBytes)
	if _, err := rand.Read(idBytes); err != nil {
		server.logReminderStateFailure(request, err)
		writeError(responseWriter, http.StatusInternalServerError, errMsgInternalError)
		return
	}
	snapshot, err := server.appReminders.OpenSnapshot(request.Context(), appID, hex.EncodeToString(idBytes), server.now())
	if err != nil {
		server.writeReminderStateError(responseWriter, request, appID, err)
		return
	}
	writeJSON(responseWriter, http.StatusCreated, wireOpenBody{
		SnapshotID: snapshot.ID,
		ExpiresAt:  formatReminderTime(snapshot.ExpiresAt),
	})
}

// handleAppCommitReminderSnapshot serves POST /v1/apps/{app_id}/reminders/snapshots/{snapshot_id}/commit.
func (server *Server) handleAppCommitReminderSnapshot(responseWriter http.ResponseWriter, request *http.Request) {
	appID, ok := server.authenticatedAppID(responseWriter, request)
	if !ok {
		return
	}
	snapshotID := request.PathValue("snapshot_id")
	if err := reminders.ValidateSnapshotID(reminderSnapshotRouteFieldName, snapshotID); err != nil {
		writeReminderValidationError(responseWriter, err)
		return
	}
	if !server.readEmptyObjectBody(responseWriter, request) {
		return
	}
	began := time.Now()
	commit, err := server.appReminders.CommitSnapshot(request.Context(), appID, snapshotID, server.now())
	duration := time.Since(began)
	if err != nil {
		if errors.Is(err, reminders.ErrSnapshotInconsistent) {
			server.logger.Info("reminder snapshot commit refused", "app_id", appID, "snapshot_id", snapshotID,
				"deleted_groups", 0, "deleted_items", 0, "deleted_preferences", 0, "duration", duration)
		}
		server.writeReminderStateError(responseWriter, request, appID, err)
		return
	}
	server.logger.Info("reminder snapshot committed", "app_id", appID, "snapshot_id", commit.SnapshotID,
		"deleted_groups", commit.DeletedGroups, "deleted_items", commit.DeletedItems,
		"deleted_preferences", commit.DeletedPreferences, "duration", duration)
	writeJSON(responseWriter, http.StatusOK, wireCommitBody{
		SnapshotID: commit.SnapshotID,
		Deleted: wireCommitDeleted{
			Groups: commit.DeletedGroups, Items: commit.DeletedItems, Preferences: commit.DeletedPreferences,
		},
	})
}

// wireCommitBody is the commit response; a struct (not a map) keeps snapshot_id first.
type wireCommitBody struct {
	SnapshotID string            `json:"snapshot_id"`
	Deleted    wireCommitDeleted `json:"deleted"`
}

type wireCommitDeleted struct {
	Groups      int `json:"groups"`
	Items       int `json:"items"`
	Preferences int `json:"preferences"`
}

type wireOpenBody struct {
	SnapshotID string `json:"snapshot_id"`
	ExpiresAt  string `json:"expires_at"`
}
