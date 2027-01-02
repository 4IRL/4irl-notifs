package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
)

const (
	// AdminPageByteBudget caps the encoded rows array of one admin list page. A page ends at its limit or just
	// before the row that would push it past this size; the first row always goes in.
	AdminPageByteBudget = 1 << 20

	adminListDefaultLimit  = 25
	adminListMaxLimit      = 100
	adminFiresDefaultLimit = 50
	adminFiresMaxLimit     = 200

	errMsgAdminInvalidLimit  = "invalid limit"
	errMsgAdminInvalidCursor = "invalid cursor"
	errMsgAdminInvalidPerson = "invalid person"
	errMsgAdminUnknownReason = "unknown reason"

	// adminDestinationMissing is the status of a group destination with no registry row.
	adminDestinationMissing = "missing"
)

// adminPersonHashPattern is the shape of a person hash.
var adminPersonHashPattern = regexp.MustCompile(`^[a-z2-7]{16}$`)

type adminGroupDestinationBody struct {
	DestinationID int64   `json:"destination_id"`
	Name          *string `json:"name"`
	Status        string  `json:"status"`
}

type adminGroupBody struct {
	GroupKey     string                      `json:"group_key"`
	Label        string                      `json:"label"`
	Zone         *string                     `json:"zone"`
	Members      []string                    `json:"members"`
	Destinations []adminGroupDestinationBody `json:"destinations"`
	URL          *string                     `json:"url"`
}

type adminStageBody struct {
	Stage string `json:"stage"`
	At    string `json:"at"`
}

type adminItemBody struct {
	ItemID     string           `json:"item_id"`
	Type       string           `json:"type"`
	GroupKey   string           `json:"group_key"`
	Label      string           `json:"label"`
	URL        *string          `json:"url"`
	Actor      *string          `json:"actor"`
	Audience   []string         `json:"audience"`
	Zone       *string          `json:"zone"`
	StageEpoch int              `json:"stage_epoch"`
	ExpiresAt  string           `json:"expires_at"`
	Stages     []adminStageBody `json:"stages"`
}

type adminPreferenceTypeBody struct {
	Type                   string  `json:"type"`
	Enabled                *bool   `json:"enabled"`
	Routing                *string `json:"routing"`
	PersonalDestinationID  *int64  `json:"personal_destination_id"`
	PersonalDestinationIDs []int64 `json:"personal_destination_ids"`
}

type adminPreferenceBody struct {
	PersonHash   string                    `json:"person_hash"`
	Zone         *string                   `json:"zone"`
	Enabled      bool                      `json:"enabled"`
	Types        []adminPreferenceTypeBody `json:"types"`
	MutedItems   []string                  `json:"muted_items"`
	EnabledItems []string                  `json:"enabled_items"`
}

type adminFireBody struct {
	Status        string  `json:"status"`
	Outcome       *string `json:"outcome"`
	Reason        *string `json:"reason"`
	PersonHash    *string `json:"person_hash"`
	DestinationID *int64  `json:"destination_id"`
	GroupKey      *string `json:"group_key"`
	Type          string  `json:"type"`
	Item          *string `json:"item"`
	SlotAt        string  `json:"slot_at"`
	Zone          *string `json:"zone"`
}

// stringOrNil returns nil for an empty string, so an unset column is JSON null.
func stringOrNil(value string) *string {
	if value == "" {
		return nil
	}
	return &value
}

// adminPageSpec describes one list route for servePage.
type adminPageSpec[T any] struct {
	kind         string
	field        string
	defaultLimit int
	maxLimit     int
	// fetch returns at most limit rows after the cursor (nil on the first page).
	fetch func(ctx context.Context, after *adminCursor, limit int) ([]T, error)
	// render turns the rows into their wire bodies, one per row, in order.
	render func(ctx context.Context, rows []T) ([]any, error)
	// cursorFor returns the cursor that resumes after row.
	cursorFor func(row T) adminCursor
}

// parseAdminLimit reads ?limit=. A missing parameter is the default; a non-integer or a value below 1 is
// invalid; a value over max is clamped.
func parseAdminLimit(request *http.Request, defaultLimit, maxLimit int) (int, bool) {
	query := request.URL.Query()
	if !query.Has("limit") {
		return defaultLimit, true
	}
	// An out-of-range literal saturates in ParseInt, which clamps (or is below 1) the same way.
	parsed, err := strconv.ParseInt(query.Get("limit"), 10, 64)
	if err != nil && parsed == 0 {
		return 0, false
	}
	if parsed < 1 {
		return 0, false
	}
	return int(min(parsed, int64(maxLimit))), true
}

// servePage answers one cursor-paged list: it parses limit and cursor, fetches limit+1 rows, renders the
// first limit and keeps them while the encoded rows array stays within AdminPageByteBudget (the first row
// always stays). next_cursor is set when rows remain or the budget ended the page early.
func servePage[T any](
	server *Server, responseWriter http.ResponseWriter, request *http.Request, appID string, spec adminPageSpec[T],
) {
	limit, ok := parseAdminLimit(request, spec.defaultLimit, spec.maxLimit)
	if !ok {
		writeError(responseWriter, http.StatusBadRequest, errMsgAdminInvalidLimit)
		return
	}
	var after *adminCursor
	if request.URL.Query().Has("cursor") {
		decoded, err := decodeAdminCursor(request.URL.Query().Get("cursor"), appID, spec.kind)
		if err != nil {
			writeError(responseWriter, http.StatusBadRequest, errMsgAdminInvalidCursor)
			return
		}
		after = &decoded
	}

	ctx := request.Context()
	fetched, err := spec.fetch(ctx, after, limit+1)
	if err != nil {
		server.writeAdminRemindersFailure(responseWriter, request, err)
		return
	}
	more := len(fetched) > limit
	if more {
		fetched = fetched[:limit]
	}
	views, err := spec.render(ctx, fetched)
	if err != nil {
		server.writeAdminRemindersFailure(responseWriter, request, err)
		return
	}

	rows := make([]json.RawMessage, 0, len(views))
	size := len("[]")
	for index, view := range views {
		encoded, marshalErr := json.Marshal(view)
		if marshalErr != nil {
			server.writeAdminRemindersFailure(responseWriter, request, marshalErr)
			return
		}
		// The size check runs before the row is appended; the comma counts toward the next row.
		if index > 0 && size+1+len(encoded) > AdminPageByteBudget {
			more = true
			break
		}
		if index > 0 {
			size++
		}
		size += len(encoded)
		rows = append(rows, encoded)
	}

	var nextCursor *string
	if more && len(rows) > 0 {
		cursor := encodeAdminCursor(spec.cursorFor(fetched[len(rows)-1]))
		nextCursor = &cursor
	}
	writeJSON(responseWriter, http.StatusOK, map[string]any{spec.field: rows, "next_cursor": nextCursor})
}

// handleAdminListRemindersGroups serves GET /v1/admin/reminders/apps/{app_id}/groups.
func (server *Server) handleAdminListRemindersGroups(responseWriter http.ResponseWriter, request *http.Request) {
	appID, ok := server.adminReminderApp(responseWriter, request)
	if !ok {
		return
	}
	servePage(server, responseWriter, request, appID, adminPageSpec[reminders.Group]{
		kind: adminCursorKindGroups, field: "groups", defaultLimit: adminListDefaultLimit, maxLimit: adminListMaxLimit,
		fetch: func(ctx context.Context, after *adminCursor, limit int) ([]reminders.Group, error) {
			return server.adminReminders.ListGroupsPage(ctx, appID, after.keyOrEmpty(), limit)
		},
		render: func(ctx context.Context, groups []reminders.Group) ([]any, error) {
			return server.renderAdminGroups(ctx, appID, groups)
		},
		cursorFor: func(group reminders.Group) adminCursor {
			return adminCursor{App: appID, Kind: adminCursorKindGroups, Key: group.Key}
		},
	})
}

// renderAdminGroups resolves every destination of the page with one registry call.
func (server *Server) renderAdminGroups(ctx context.Context, appID string, groups []reminders.Group) ([]any, error) {
	var ids []int64
	for _, group := range groups {
		for _, destination := range group.Destinations {
			if !slices.Contains(ids, destination.DestinationID) {
				ids = append(ids, destination.DestinationID)
			}
		}
	}
	known := map[int64]registry.AppDestination{}
	if len(ids) > 0 {
		resolved, err := server.reminderDestinations.AppDestinationsByID(ctx, appID, ids)
		if err != nil {
			return nil, err
		}
		known = resolved
	}
	views := make([]any, 0, len(groups))
	for _, group := range groups {
		destinations := make([]adminGroupDestinationBody, 0, len(group.Destinations))
		for _, destination := range group.Destinations {
			body := adminGroupDestinationBody{DestinationID: destination.DestinationID, Status: adminDestinationMissing}
			if found, exists := known[destination.DestinationID]; exists {
				name := found.Name
				body.Name = &name
				body.Status = found.State
			}
			destinations = append(destinations, body)
		}
		views = append(views, adminGroupBody{
			GroupKey: group.Key, Label: group.Label, Zone: stringOrNil(group.TimeZone), URL: stringOrNil(group.URL),
			Members: nonNil(group.Members), Destinations: destinations,
		})
	}
	return views, nil
}

// handleAdminListRemindersItems serves GET /v1/admin/reminders/apps/{app_id}/items.
func (server *Server) handleAdminListRemindersItems(responseWriter http.ResponseWriter, request *http.Request) {
	appID, ok := server.adminReminderApp(responseWriter, request)
	if !ok {
		return
	}
	servePage(server, responseWriter, request, appID, adminPageSpec[reminders.ListedItem]{
		kind: adminCursorKindItems, field: "items", defaultLimit: adminListDefaultLimit, maxLimit: adminListMaxLimit,
		fetch: func(ctx context.Context, after *adminCursor, limit int) ([]reminders.ListedItem, error) {
			return server.adminReminders.ListItemsPage(ctx, appID, after.keyOrEmpty(), limit, server.now())
		},
		render: func(_ context.Context, items []reminders.ListedItem) ([]any, error) {
			views := make([]any, 0, len(items))
			for _, listed := range items {
				stages := make([]adminStageBody, 0, len(listed.Stages))
				for _, stage := range listed.Stages {
					stages = append(stages, adminStageBody{Stage: stage.Name, At: formatReminderTime(stage.At)})
				}
				views = append(views, adminItemBody{
					ItemID: listed.Key, Type: listed.TypeID, GroupKey: listed.GroupKey, Label: listed.Label,
					URL: stringOrNil(listed.URL), Actor: stringOrNil(listed.ActorPersonHash),
					Audience: nonNil(listed.Audience), Zone: stringOrNil(listed.Zone),
					StageEpoch: listed.StageEpoch, ExpiresAt: formatReminderTime(listed.ExpiresAt), Stages: stages,
				})
			}
			return views, nil
		},
		cursorFor: func(listed reminders.ListedItem) adminCursor {
			return adminCursor{App: appID, Kind: adminCursorKindItems, Key: listed.Key}
		},
	})
}

// handleAdminListRemindersPreferences serves GET /v1/admin/reminders/apps/{app_id}/preferences.
func (server *Server) handleAdminListRemindersPreferences(responseWriter http.ResponseWriter, request *http.Request) {
	appID, ok := server.adminReminderApp(responseWriter, request)
	if !ok {
		return
	}
	servePage(server, responseWriter, request, appID, adminPageSpec[reminders.Preference]{
		kind: adminCursorKindPreferences, field: "preferences",
		defaultLimit: adminListDefaultLimit, maxLimit: adminListMaxLimit,
		fetch: func(ctx context.Context, after *adminCursor, limit int) ([]reminders.Preference, error) {
			return server.adminReminders.ListPreferencesPage(ctx, appID, after.keyOrEmpty(), limit)
		},
		render: func(_ context.Context, preferences []reminders.Preference) ([]any, error) {
			views := make([]any, 0, len(preferences))
			for _, preference := range preferences {
				types := make([]adminPreferenceTypeBody, 0, len(preference.Types))
				for _, prefType := range preference.Types {
					destinationIDs := prefType.PersonalDestinationIDs
					if destinationIDs == nil {
						destinationIDs = []int64{}
					}
					types = append(types, adminPreferenceTypeBody{
						Type: prefType.TypeID, Enabled: prefType.Enabled, Routing: stringOrNil(prefType.Routing),
						PersonalDestinationID:  singleDestinationID(prefType.PersonalDestinationIDs),
						PersonalDestinationIDs: destinationIDs,
					})
				}
				muted := []string{}
				enabledItems := []string{}
				for _, prefItem := range preference.Items {
					if prefItem.Muted {
						muted = append(muted, prefItem.ItemKey)
					}
					if prefItem.Enabled != nil && *prefItem.Enabled {
						enabledItems = append(enabledItems, prefItem.ItemKey)
					}
				}
				views = append(views, adminPreferenceBody{
					PersonHash: preference.PersonHash, Zone: stringOrNil(preference.TimeZone),
					Enabled: preference.Enabled, Types: types, MutedItems: muted, EnabledItems: enabledItems,
				})
			}
			return views, nil
		},
		cursorFor: func(preference reminders.Preference) adminCursor {
			return adminCursor{App: appID, Kind: adminCursorKindPreferences, Key: preference.PersonHash}
		},
	})
}

// handleAdminListRemindersFires serves GET /v1/admin/reminders/apps/{app_id}/fires.
func (server *Server) handleAdminListRemindersFires(responseWriter http.ResponseWriter, request *http.Request) {
	appID, ok := server.adminReminderApp(responseWriter, request)
	if !ok {
		return
	}
	query := request.URL.Query()
	var reason reminders.Reason
	if query.Has("reason") {
		raw := query.Get("reason")
		if !slices.Contains(reminders.KnownReasons(), reminders.Reason(raw)) {
			writeErrorCode(responseWriter, http.StatusUnprocessableEntity, errCodeUnknownReason, errMsgAdminUnknownReason)
			return
		}
		reason = reminders.Reason(raw)
	}
	person := ""
	if query.Has("person") {
		person = query.Get("person")
		if !adminPersonHashPattern.MatchString(person) {
			writeError(responseWriter, http.StatusBadRequest, errMsgAdminInvalidPerson)
			return
		}
	}
	servePage(server, responseWriter, request, appID, adminPageSpec[reminders.Fire]{
		kind: adminCursorKindFires, field: "fires", defaultLimit: adminFiresDefaultLimit, maxLimit: adminFiresMaxLimit,
		fetch: func(ctx context.Context, after *adminCursor, limit int) ([]reminders.Fire, error) {
			fireQuery := reminders.FireQuery{Reason: reason, PersonHash: person, Limit: limit}
			if after != nil {
				fireQuery.Before = &reminders.FirePosition{CreatedAt: time.UnixMicro(after.At).UTC(), ID: after.ID}
			}
			return server.adminReminders.ListFires(ctx, appID, fireQuery)
		},
		render: func(_ context.Context, fires []reminders.Fire) ([]any, error) {
			views := make([]any, 0, len(fires))
			for _, fire := range fires {
				views = append(views, adminFireView(fire))
			}
			return views, nil
		},
		cursorFor: func(fire reminders.Fire) adminCursor {
			return adminCursor{App: appID, Kind: adminCursorKindFires, At: fire.CreatedAt.UnixMicro(), ID: fire.ID}
		},
	})
}

// adminFireView maps a ledger row: a person target sets person_hash, a group-destination target sets
// destination_id (the decimal target_ref).
func adminFireView(fire reminders.Fire) adminFireBody {
	body := adminFireBody{
		Status: string(fire.Status), Outcome: stringOrNil(string(fire.Outcome)), Reason: stringOrNil(string(fire.Reason)),
		GroupKey: stringOrNil(fire.Key.GroupKey), Type: fire.Key.TypeID, Item: stringOrNil(fire.Key.ItemKey),
		SlotAt: formatReminderTime(fire.SlotAt), Zone: stringOrNil(fire.Zone),
	}
	switch fire.Key.Target.Kind {
	case reminders.TargetPerson:
		body.PersonHash = stringOrNil(fire.Key.Target.Ref)
	case reminders.TargetGroupDestination:
		if destinationID, err := strconv.ParseInt(fire.Key.Target.Ref, 10, 64); err == nil {
			body.DestinationID = &destinationID
		}
	}
	return body
}
