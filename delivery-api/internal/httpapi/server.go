// Package httpapi exposes the delivery service over HTTP: the liveness and
// readiness probes, the operator registry endpoints under /v1/admin, the app
// message endpoints (submit and status under /v1/messages), the operator
// delivery log and replay endpoints under /v1/admin/deliveries, and the
// per-app ntfy publisher endpoints under /v1/admin/apps, the app-facing
// heartbeat pings under /v1/heartbeats, the operator heartbeat check
// endpoints under /v1/admin/heartbeats, the app identity token exchange under
// /v1/app-identity and the operator identity endpoints under
// /v1/admin/app-identity, and the app-scoped destination endpoints under
// /v1/apps/{app_id}/destinations, the app-scoped personal destination endpoints under
// /v1/apps/{app_id}/personal-destinations, and the operator provisioning endpoints
// (/v1/admin/provision, /deprovision, /reset-password, /users, /users/{user_id}
// and /test-notify).
package httpapi

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/migrate"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
)

// Readiness status values reported in the /readyz body.
const (
	statusOK             = "ok"
	statusSchemaMismatch = "schema_mismatch"
	statusUnavailable    = "unavailable"
)

// Readiness is the database state /readyz reports.
type Readiness struct {
	// SchemaVersion is the highest migration applied to the database.
	SchemaVersion int
	// ExpectedSchemaVersion is the highest migration this binary embeds.
	ExpectedSchemaVersion int
	// LastMigrationFailure is the newest failure recorded for a version above
	// SchemaVersion, or nil.
	LastMigrationFailure *migrate.Failure
}

// ReadinessChecker reports database reachability and schema state.
type ReadinessChecker interface {
	Readiness(ctx context.Context) (Readiness, error)
}

// CheckerFreshness reports whether the heartbeat checker is still ticking.
// *heartbeat.Freshness satisfies it.
type CheckerFreshness interface {
	// Status returns the last successful tick (nil when the checker has never
	// ticked) and whether the checker is stale.
	Status() (lastTickAt *time.Time, stale bool)
}

// Registry is the destination and route management surface the /v1/admin
// endpoints call. *registry.Service satisfies it. Resolve is deliberately not
// part of it: resolution is for the delivery path, not the admin API.
type Registry interface {
	CreateDestination(ctx context.Context, input registry.DestinationInput) (registry.AdminDestinationView, error)
	ListDestinations(ctx context.Context) ([]registry.AdminDestinationView, error)
	GetDestination(ctx context.Context, name string) (registry.AdminDestinationView, error)
	UpdateDestination(ctx context.Context, name string, patch registry.DestinationPatch) (registry.AdminDestinationView, error)
	DeleteDestination(ctx context.Context, name string) (bool, error)
	RotateWebhookSecret(ctx context.Context, name string, overlapHours int) (registry.AdminDestinationView, string, error)
	URLSuggestions(ctx context.Context, target string) ([]registry.URLSuggestion, error)
	CopyDestinationURL(ctx context.Context, target, source string) (registry.AdminDestinationView, error)
	AddSharedApp(ctx context.Context, name, appID string) (registry.AdminDestinationView, error)
	RemoveSharedApp(ctx context.Context, name, appID string) (registry.AdminDestinationView, error)
	CreateRoute(ctx context.Context, input registry.RouteInput) (registry.RouteView, error)
	ListRoutes(ctx context.Context) ([]registry.RouteView, error)
	GetRoute(ctx context.Context, id int64) (registry.RouteView, error)
	UpdateRoute(ctx context.Context, id int64, patch registry.RoutePatch) (registry.RouteView, error)
	DeleteRoute(ctx context.Context, id int64) (bool, error)
}

// AppRegistry is the app-scoped destination and route surface the /v1/apps/{app_id}/destinations and
// /v1/apps/{app_id}/routes endpoints call. *registry.Service satisfies it. Every method takes the caller's
// app id (from its app key) and confines the call to destinations and routes that app owns: another
// owner's destination or route reads as not found.
type AppRegistry interface {
	CreateAppDestination(ctx context.Context, appID string, input registry.DestinationInput) (registry.DestinationView, error)
	ListAppDestinations(ctx context.Context, appID string) ([]registry.DestinationView, error)
	GetAppDestination(ctx context.Context, appID, name string) (registry.DestinationView, error)
	UpdateAppDestination(ctx context.Context, appID, name string, patch registry.DestinationPatch) (registry.DestinationView, error)
	DeleteAppDestination(ctx context.Context, appID, name string) error
	RotateAppWebhookSecret(ctx context.Context, appID, name string, overlapHours int) (registry.DestinationView, string, error)
	CreateAppRoute(ctx context.Context, appID string, input registry.RouteInput) (registry.RouteView, error)
	ListAppRoutes(ctx context.Context, appID string) ([]registry.RouteView, error)
	GetAppRoute(ctx context.Context, appID string, id int64) (registry.RouteView, error)
	UpdateAppRoute(ctx context.Context, appID string, id int64, patch registry.RoutePatch) (registry.RouteView, error)
	DeleteAppRoute(ctx context.Context, appID string, id int64) error
}

// ServerConfig configures a Server. Logger defaults to slog.Default() when nil.
type ServerConfig struct {
	// Logger receives internal-error diagnostics; defaults to slog.Default().
	Logger *slog.Logger
	// Readiness backs GET /readyz. When nil, /readyz always reports unavailable.
	Readiness ReadinessChecker
	// HeartbeatChecker backs the heartbeat_checker field of GET /readyz. When
	// nil, /readyz reports the checker as never ticked and stale (fail closed).
	// Callers must leave this an untyped nil when no tracker exists.
	HeartbeatChecker CheckerFreshness
	// HeartbeatProber backs the heartbeat_prober field of GET /readyz. When nil,
	// /readyz reports the prober as never ticked and stale (fail closed). Callers
	// must leave this an untyped nil when no tracker exists.
	HeartbeatProber CheckerFreshness
	// RemindersLoop backs the optional reminders field of GET /readyz. When nil
	// the field is omitted (the loop is off). Callers must leave this an untyped
	// nil when the loop is not constructed: a typed nil pointer in the interface
	// would count as set and then panic. A stale loop is reported but never
	// changes the /readyz status or HTTP code.
	RemindersLoop CheckerFreshness
	// Held backs the held field of GET /readyz. Optional: when nil the block is
	// omitted. Callers must leave this an untyped nil when no reporter exists,
	// like HeartbeatChecker.
	Held HeldReporter
	// PendingHealth backs the pending_health field of GET /readyz. Optional:
	// when nil the block is omitted. Callers must leave this an untyped nil
	// when no reporter exists.
	PendingHealth PendingHealthReporter
	// Registry backs the /v1/admin endpoints. When nil, every admin route
	// answers 503 (fail closed). Callers must leave this an untyped nil when no
	// service exists: a typed-nil pointer stored here is a non-nil interface
	// and would bypass that guard.
	Registry Registry
	// AccessHosts backs the /v1/admin/access-hosts endpoints and the allowlist
	// reads. When nil, those routes answer 503 and the allowlist is empty. Callers
	// must leave this an untyped nil when no service exists.
	AccessHosts AccessHosts
	// AppRegistry backs the app-scoped /v1/apps/{app_id}/destinations endpoints. When
	// nil, every one of those routes answers 503 (fail closed). The same typed-nil
	// caveat as Registry applies.
	AppRegistry AppRegistry
	// AppHeartbeats backs the app-scoped /v1/apps/{app_id}/heartbeats endpoints. When
	// nil, every one of those routes answers 503 (fail closed). The same typed-nil
	// caveat as Registry applies.
	AppHeartbeats AppHeartbeats
	// AppReminders backs the app-scoped /v1/apps/{app_id}/reminders/catalog endpoints. When
	// nil, both routes answer 503 (fail closed). Callers must leave this an untyped nil when no
	// store exists: a typed-nil pointer stored here is not == nil and would be called.
	AppReminders AppReminders
	// AdminReminders backs the /v1/admin/reminders/apps routes. When nil (or when ReminderAppLookup or
	// ReminderDestinations is nil) every one of those routes answers 503 (fail closed). Callers must leave
	// this an untyped nil when no store exists: a typed-nil pointer stored here is not == nil and would be called.
	AdminReminders AdminReminders
	// ReminderAppLookup answers whether an admin reminders {app_id} is known (the hub's known-apps union). When
	// nil the admin reminders routes answer 503. Callers must leave this an untyped nil when no lookup exists.
	ReminderAppLookup ReminderAppLookup
	// ReminderDestinations resolves group destinations for the admin reminders groups route. When nil the
	// admin reminders routes answer 503. Callers must leave this an untyped nil when no service exists.
	ReminderDestinations ReminderDestinationLookup
	// PersonalDestinations backs the app-scoped /v1/apps/{app_id}/personal-destinations endpoints. When
	// nil, every one of those routes answers 503 (fail closed). Callers must leave this an untyped nil
	// when no service exists: a typed-nil pointer stored here is a non-nil interface and would bypass
	// that guard.
	PersonalDestinations PersonalDestinations
	// WebPushKey answers GET /v1/apps/{app_id}/personal-destinations/webpush-key. A nil value means web
	// push is off and the route answers the disabled body. Callers must leave this an untyped nil when no
	// VAPID keys are loaded: a typed-nil pointer here is a non-nil interface.
	WebPushKey WebPushPublicKey
	// AppProvisioning backs the app-scoped /v1/apps/{app_id}/provision, /deprovision,
	// /set-password and /reset-password endpoints. When nil, all answer 503 (fail closed).
	// Callers must leave this an untyped nil when no client exists: a typed-nil pointer
	// stored here is a non-nil interface and would bypass that guard.
	AppProvisioning AppProvisioning
	// ResetLimiter is the door limit of /v1/apps/{app_id}/reset-password. When nil, that
	// route answers 503 (fail closed). Callers must leave this an untyped nil when no
	// limiter exists: a typed-nil pointer stored here is a non-nil interface and would
	// bypass that guard.
	ResetLimiter ResetLimiter
	// AdminProvisioning backs the operator /v1/admin/provision, /deprovision, /reset-password,
	// /users, /users/{user_id} and /test-notify endpoints. When nil, all answer 503 (fail
	// closed). Callers must leave this an untyped nil when no client exists: a typed-nil
	// pointer stored here is a non-nil interface and would bypass that guard.
	AdminProvisioning AdminProvisioning
	// BindingChecker gates operator provision and test-notify on an approved binding. When
	// nil, those two routes answer 503 (fail closed). The same typed-nil caveat applies.
	BindingChecker BindingChecker
	// AppTeardown backs POST /v1/admin/apps/{app_id}/deprovision (the cascade). When nil, that
	// route answers 503 (fail closed). The same typed-nil caveat applies.
	AppTeardown AppTeardown
	// AppRename backs POST /v1/admin/apps/{app_id}/rename. When nil, that route answers 503
	// (fail closed). The same typed-nil caveat applies.
	AppRename AppRename
	// Messages backs the /v1/messages and /v1/admin/deliveries endpoints. When
	// nil, every one of those routes answers 503 (fail closed). The same typed-nil
	// caveat as Registry applies.
	Messages Messages
	// Publishers backs the /v1/admin/apps/{app_id}/ntfy-publisher endpoints. When
	// nil, both routes answer 503 (fail closed). Callers must leave this an
	// untyped nil when no service exists: a typed-nil pointer stored here is a
	// non-nil interface and would bypass that guard.
	Publishers Publishers
	// Heartbeats backs the /v1/heartbeats and /v1/admin/heartbeats endpoints. When
	// nil, every one of those routes answers 503 (fail closed). The same typed-nil
	// caveat as Registry applies.
	Heartbeats Heartbeats
	// AppIdentity backs POST /v1/app-identity/exchange, the /v1/admin/app-identity
	// endpoints and the app key check on every app-facing route (/v1/messages and the
	// heartbeat pings). When nil, every one of those routes answers 503 (fail closed;
	// there is no bypass). The same typed-nil caveat as Registry applies.
	AppIdentity AppIdentity
	// ProvisioningHealth backs GET /healthz/provisioning. When nil, that route answers 503
	// unavailable (fail closed). Callers must leave this an untyped nil when no provisioning client
	// exists: a typed-nil pointer stored here is a non-nil interface and would bypass that guard.
	ProvisioningHealth ProvisioningHealth
	// HeldSummary and UnassignedAlerts back GET /v1/admin/held-messages. Leave each an
	// untyped nil when absent (a typed-nil would bypass the guard); nil answers 503.
	HeldSummary      HeldMessageSummarizer
	UnassignedAlerts UnassignedAlertLister
	// WatchdogReports backs POST /v1/watchdog/report and GET /v1/admin/watchdog. When nil, both answer 503
	// (fail closed). Callers must leave this an untyped nil when no store exists: a typed-nil pointer is a
	// non-nil interface and would bypass that guard.
	WatchdogReports WatchdogReports
	// WatchdogReportToken is the shared secret the Worker presents as a bearer token. Empty means unset: the
	// POST route then answers 503 (fail closed). Only its SHA-256 digest is kept.
	WatchdogReportToken string
	// Now supplies the time the heartbeat views derive their state at; defaults to
	// time.Now. Tests set it to run on a fixed clock.
	Now func() time.Time
	// ParkedTTLDays is how many days a parked delivery waits for its destination; the
	// operator delivery list reports it so the admin UI never hardcodes it. Zero (unset)
	// is reported as 0 and the UI then states no number.
	ParkedTTLDays int
}

// Server wraps an *http.ServeMux exposing the delivery HTTP API.
type Server struct {
	logger    *slog.Logger
	readiness ReadinessChecker
	checker   CheckerFreshness
	prober    CheckerFreshness
	// remindersLoop backs the reminders block of GET /readyz; nil omits it.
	remindersLoop CheckerFreshness
	registry      Registry
	accessHosts   AccessHosts
	appRegistry   AppRegistry
	// appHeartbeats backs the app-scoped heartbeat check endpoints.
	appHeartbeats AppHeartbeats
	// appReminders backs the app-scoped reminder catalog endpoints.
	appReminders AppReminders
	// adminReminders, reminderAppLookup and reminderDestinations back the admin reminders routes.
	adminReminders       AdminReminders
	reminderAppLookup    ReminderAppLookup
	reminderDestinations ReminderDestinationLookup
	// personalDestinations backs the app-scoped personal destination endpoints.
	personalDestinations PersonalDestinations
	// webPushKey backs the webpush-key endpoint; nil means disabled.
	webPushKey WebPushPublicKey
	// appProvisioning backs the app-scoped provisioning endpoints (provision, deprovision, set and reset password).
	appProvisioning AppProvisioning
	// resetLimiter is the door limit of the app reset-password route.
	resetLimiter ResetLimiter
	// adminProvisioning backs the operator provisioning endpoints.
	adminProvisioning AdminProvisioning
	// bindingChecker gates operator provision and test-notify.
	bindingChecker BindingChecker
	// appTeardown backs the deprovision-app cascade.
	appTeardown AppTeardown
	// appRename backs the operator app rename.
	appRename   AppRename
	messages    Messages
	publishers  Publishers
	heartbeats  Heartbeats
	appIdentity AppIdentity
	// provisioningHealth backs GET /healthz/provisioning.
	provisioningHealth ProvisioningHealth
	// heldSummary and unassignedAlerts back GET /v1/admin/held-messages.
	heldSummary      HeldMessageSummarizer
	unassignedAlerts UnassignedAlertLister
	now              func() time.Time
	parkedTTLDays    int
	// watchdogReports backs the watchdog report routes; watchdogTokenDigest is the SHA-256 of the report
	// token (watchdogTokenSet false means unset). The Once values keep the unset-token and missing-check
	// Warns to one per process.
	watchdogReports         WatchdogReports
	watchdogTokenDigest     [sha256.Size]byte
	watchdogTokenSet        bool
	watchdogTokenUnsetLog   sync.Once
	watchdogCheckMissingLog sync.Once
	// held backs the held block of GET /readyz; nil omits the block.
	held HeldReporter
	// pendingHealth backs the pending_health block of GET /readyz; nil omits it.
	pendingHealth PendingHealthReporter
	mux           *http.ServeMux
}

// readinessResponseBody is the /readyz JSON body when the database answered.
type readinessResponseBody struct {
	Status                string                `json:"status"`
	SchemaVersion         int                   `json:"schema_version"`
	ExpectedSchemaVersion int                   `json:"expected_schema_version"`
	LastMigrationFailure  *migrationFailureBody `json:"last_migration_failure"`
	HeartbeatChecker      heartbeatCheckerBody  `json:"heartbeat_checker"`
	HeartbeatProber       heartbeatCheckerBody  `json:"heartbeat_prober"`
	Reminders             *heartbeatCheckerBody `json:"reminders,omitempty"`
	Held                  *heldBody             `json:"held,omitempty"`
	PendingHealth         *pendingHealthBody    `json:"pending_health,omitempty"`
}

// heartbeatCheckerBody is the JSON form of the heartbeat checker's or prober's
// freshness (both loops share the shape).
// Staleness never changes the /readyz status or HTTP code: the compose
// healthcheck probes /readyz, and an unhealthy container is not the right
// reaction to a stalled checker. The watchdog interprets this field instead.
type heartbeatCheckerBody struct {
	LastTickAt *string `json:"last_tick_at"`
	Stale      bool    `json:"stale"`
}

// migrationFailureBody is the JSON form of a recorded migration failure.
type migrationFailureBody struct {
	Version  int    `json:"version"`
	Error    string `json:"error"`
	FailedAt string `json:"failed_at"`
}

// unavailableResponseBody is the /readyz JSON body when readiness cannot be
// determined; it deliberately carries no detail.
type unavailableResponseBody struct {
	Status string `json:"status"`
}

// NewServer builds a Server from config, applying production defaults and
// registering all routes.
func NewServer(config ServerConfig) *Server {
	logger := config.Logger
	if logger == nil {
		logger = slog.Default()
	}

	server := &Server{
		logger:               logger,
		readiness:            config.Readiness,
		checker:              config.HeartbeatChecker,
		prober:               config.HeartbeatProber,
		remindersLoop:        config.RemindersLoop,
		registry:             config.Registry,
		accessHosts:          config.AccessHosts,
		appRegistry:          config.AppRegistry,
		appHeartbeats:        config.AppHeartbeats,
		appReminders:         config.AppReminders,
		adminReminders:       config.AdminReminders,
		reminderAppLookup:    config.ReminderAppLookup,
		reminderDestinations: config.ReminderDestinations,
		personalDestinations: config.PersonalDestinations,
		webPushKey:           config.WebPushKey,
		appProvisioning:      config.AppProvisioning,
		resetLimiter:         config.ResetLimiter,
		adminProvisioning:    config.AdminProvisioning,
		bindingChecker:       config.BindingChecker,
		appTeardown:          config.AppTeardown,
		appRename:            config.AppRename,
		messages:             config.Messages,
		publishers:           config.Publishers,
		heartbeats:           config.Heartbeats,
		appIdentity:          config.AppIdentity,
		provisioningHealth:   config.ProvisioningHealth,
		heldSummary:          config.HeldSummary,
		unassignedAlerts:     config.UnassignedAlerts,
		now:                  config.Now,
		parkedTTLDays:        config.ParkedTTLDays,
		held:                 config.Held,
		pendingHealth:        config.PendingHealth,
		watchdogReports:      config.WatchdogReports,
		mux:                  http.NewServeMux(),
	}
	if config.WatchdogReportToken != "" {
		server.watchdogTokenDigest = sha256.Sum256([]byte(config.WatchdogReportToken))
		server.watchdogTokenSet = true
	}
	if server.now == nil {
		server.now = time.Now
	}
	server.routes()
	return server
}

// Handler returns the http.Handler serving the delivery API.
func (server *Server) Handler() http.Handler {
	return server.mux
}

// routes registers every HTTP route on the server's mux.
func (server *Server) routes() {
	server.mux.HandleFunc("GET /healthz", server.handleHealthz)
	server.mux.HandleFunc("GET /readyz", server.handleReadyz)
	server.mux.HandleFunc("GET /healthz/provisioning", server.handleProvisioningHealth)

	server.mux.HandleFunc("POST /v1/admin/destinations", server.requireRegistry(server.handleCreateDestination))
	server.mux.HandleFunc("GET /v1/admin/destinations", server.requireRegistry(server.handleListDestinations))
	server.mux.HandleFunc("GET /v1/admin/destinations/{name}", server.requireRegistry(server.handleGetDestination))
	server.mux.HandleFunc("PATCH /v1/admin/destinations/{name}", server.requireRegistry(server.handleUpdateDestination))
	server.mux.HandleFunc("DELETE /v1/admin/destinations/{name}", server.requireRegistry(server.handleDeleteDestination))
	server.mux.HandleFunc("POST /v1/admin/destinations/{name}/rotate-secret", server.requireRegistry(server.handleRotateSecret))
	server.mux.HandleFunc("GET /v1/admin/destinations/{name}/url-suggestions", server.requireRegistry(server.handleURLSuggestions))
	server.mux.HandleFunc("POST /v1/admin/destinations/{name}/copy-url", server.requireRegistry(server.handleCopyURL))
	server.mux.HandleFunc("POST /v1/admin/destinations/{name}/shared-apps", server.requireRegistry(server.handleAddSharedApp))
	server.mux.HandleFunc("DELETE /v1/admin/destinations/{name}/shared-apps/{app_id}", server.requireRegistry(server.handleRemoveSharedApp))
	server.mux.HandleFunc("POST /v1/admin/access-hosts", server.requireAccessHosts(server.handleRegisterAccessHost))
	server.mux.HandleFunc("GET /v1/admin/access-hosts", server.requireAccessHosts(server.handleListAccessHosts))
	server.mux.HandleFunc("DELETE /v1/admin/access-hosts/{host}", server.requireAccessHosts(server.handleRemoveAccessHost))
	server.mux.HandleFunc("POST /v1/admin/routes", server.requireRegistry(server.handleCreateRoute))
	server.mux.HandleFunc("GET /v1/admin/routes", server.requireRegistry(server.handleListRoutes))
	server.mux.HandleFunc("GET /v1/admin/routes/{id}", server.requireRegistry(server.handleGetRoute))
	server.mux.HandleFunc("PATCH /v1/admin/routes/{id}", server.requireRegistry(server.handleUpdateRoute))
	server.mux.HandleFunc("DELETE /v1/admin/routes/{id}", server.requireRegistry(server.handleDeleteRoute))

	// App-scoped destination CRUD: the app key's app must be the {app_id} in the path, and every call
	// is confined to the destinations that app owns.
	server.mux.HandleFunc("POST /v1/apps/{app_id}/destinations", server.appScoped(server.handleAppCreateDestination))
	server.mux.HandleFunc("GET /v1/apps/{app_id}/destinations", server.appScoped(server.handleAppListDestinations))
	server.mux.HandleFunc("GET /v1/apps/{app_id}/destinations/{name}", server.appScoped(server.handleAppGetDestination))
	server.mux.HandleFunc("PATCH /v1/apps/{app_id}/destinations/{name}", server.appScoped(server.handleAppUpdateDestination))
	server.mux.HandleFunc("DELETE /v1/apps/{app_id}/destinations/{name}", server.appScoped(server.handleAppDeleteDestination))
	server.mux.HandleFunc("POST /v1/apps/{app_id}/destinations/{name}/rotate-secret", server.appScoped(server.handleAppRotateSecret))

	// App-scoped route CRUD: same gate, confined to the routes the app owns (each one's app_pattern is the
	// app's own id).
	server.mux.HandleFunc("POST /v1/apps/{app_id}/routes", server.appScoped(server.handleAppCreateRoute))
	server.mux.HandleFunc("GET /v1/apps/{app_id}/routes", server.appScoped(server.handleAppListRoutes))
	server.mux.HandleFunc("GET /v1/apps/{app_id}/routes/{id}", server.appScoped(server.handleAppGetRoute))
	server.mux.HandleFunc("PATCH /v1/apps/{app_id}/routes/{id}", server.appScoped(server.handleAppUpdateRoute))
	server.mux.HandleFunc("DELETE /v1/apps/{app_id}/routes/{id}", server.appScoped(server.handleAppDeleteRoute))

	// App-scoped heartbeat check CRUD: same gate, confined to the checks the app owns (each one's app_id
	// is the app's own id).
	server.mux.HandleFunc("POST /v1/apps/{app_id}/heartbeats", server.appHeartbeatScoped(server.handleAppCreateCheck))
	server.mux.HandleFunc("GET /v1/apps/{app_id}/heartbeats", server.appHeartbeatScoped(server.handleAppListChecks))
	server.mux.HandleFunc("GET /v1/apps/{app_id}/heartbeats/{id}", server.appHeartbeatScoped(server.handleAppGetCheck))
	server.mux.HandleFunc("PATCH /v1/apps/{app_id}/heartbeats/{id}", server.appHeartbeatScoped(server.handleAppUpdateCheck))
	server.mux.HandleFunc("DELETE /v1/apps/{app_id}/heartbeats/{id}", server.appHeartbeatScoped(server.handleAppDeleteCheck))
	server.mux.HandleFunc("POST /v1/apps/{app_id}/heartbeats/{id}/pause", server.appHeartbeatScoped(server.handleAppPauseCheck))
	server.mux.HandleFunc("POST /v1/apps/{app_id}/heartbeats/{id}/resume", server.appHeartbeatScoped(server.handleAppResumeCheck))
	server.mux.HandleFunc("GET /v1/apps/{app_id}/reminders/catalog", server.appRemindersScoped(server.handleAppGetReminderCatalog))
	server.mux.HandleFunc("PUT /v1/apps/{app_id}/reminders/catalog", server.appRemindersScoped(server.handleAppPutReminderCatalog))
	server.mux.HandleFunc("POST /v1/apps/{app_id}/reminders/state", server.appRemindersScoped(server.handleAppPostReminderState))
	server.mux.HandleFunc("GET /v1/apps/{app_id}/reminders/groups/{group_key}", server.appRemindersScoped(server.handleAppGetReminderGroup))
	server.mux.HandleFunc("GET /v1/apps/{app_id}/reminders/items/{item_key}", server.appRemindersScoped(server.handleAppGetReminderItem))
	server.mux.HandleFunc("GET /v1/apps/{app_id}/reminders/preferences/{person_hash}", server.appRemindersScoped(server.handleAppGetReminderPreference))
	server.mux.HandleFunc("POST /v1/apps/{app_id}/reminders/snapshots", server.appRemindersScoped(server.handleAppOpenReminderSnapshot))
	server.mux.HandleFunc("POST /v1/apps/{app_id}/reminders/snapshots/{snapshot_id}/commit", server.appRemindersScoped(server.handleAppCommitReminderSnapshot))

	// App-scoped personal destinations: the person is always in the body (never the URL), every app may
	// list and opt in, only the registering app edits or deletes.
	server.mux.HandleFunc("POST /v1/apps/{app_id}/personal-destinations", server.appPersonalScoped(server.handleAppCreatePersonal))
	server.mux.HandleFunc("POST /v1/apps/{app_id}/personal-destinations/lookup", server.appPersonalScoped(server.handleAppLookupPersonal))
	server.mux.HandleFunc("GET /v1/apps/{app_id}/personal-destinations/webpush-key", server.appPersonalScoped(server.handleAppGetWebPushKey))
	server.mux.HandleFunc("PATCH /v1/apps/{app_id}/personal-destinations/{id}", server.appPersonalScoped(server.handleAppUpdatePersonal))
	server.mux.HandleFunc("DELETE /v1/apps/{app_id}/personal-destinations/{id}", server.appPersonalScoped(server.handleAppDeletePersonal))
	server.mux.HandleFunc("PUT /v1/apps/{app_id}/personal-destinations/{id}/opt-in", server.appPersonalScoped(server.handleAppOptInPersonal))
	server.mux.HandleFunc("DELETE /v1/apps/{app_id}/personal-destinations/{id}/opt-in", server.appPersonalScoped(server.handleAppOptOutPersonal))

	server.mux.HandleFunc("GET /v1/admin/personal-destinations", server.requirePersonalDestinations(server.handleAdminListPersonal))
	server.mux.HandleFunc("PATCH /v1/admin/personal-destinations/{id}", server.requirePersonalDestinations(server.handleAdminPatchPersonal))
	server.mux.HandleFunc("DELETE /v1/admin/personal-destinations/{id}", server.requirePersonalDestinations(server.handleAdminDeletePersonal))

	server.mux.HandleFunc("POST /v1/apps/{app_id}/provision", server.appProvisioningScoped(server.handleAppProvision))
	server.mux.HandleFunc("POST /v1/apps/{app_id}/deprovision", server.appProvisioningScoped(server.handleAppDeprovision))
	server.mux.HandleFunc("POST /v1/apps/{app_id}/set-password", server.appProvisioningScoped(server.handleAppSetPassword))
	server.mux.HandleFunc("POST /v1/apps/{app_id}/reset-password", server.appResetScoped(server.handleAppResetPassword))
	server.mux.HandleFunc("POST /v1/apps/{app_id}/ntfy-publisher", server.appPublisherScoped(server.handleAppMintPublisher))

	server.mux.HandleFunc("POST /v1/admin/provision", server.requireAdminProvisioning(server.handleAdminProvision))
	server.mux.HandleFunc("POST /v1/admin/deprovision", server.requireAdminProvisioning(server.handleAdminDeprovision))
	server.mux.HandleFunc("POST /v1/admin/reset-password", server.requireAdminProvisioning(server.handleAdminResetPassword))
	server.mux.HandleFunc("GET /v1/admin/users", server.requireAdminProvisioning(server.handleAdminListUsers))
	server.mux.HandleFunc("DELETE /v1/admin/users/{user_id}", server.requireAdminProvisioning(server.handleAdminDeleteUser))
	server.mux.HandleFunc("POST /v1/admin/test-notify", server.requireAdminProvisioning(server.handleAdminTestNotify))
	server.mux.HandleFunc("POST /v1/admin/apps/{app_id}/deprovision", server.requireAppTeardown(server.handleAdminDeprovisionApp))
	server.mux.HandleFunc("POST /v1/admin/apps/{app_id}/rename", server.requireAppRename(server.handleAdminRenameApp))
	server.mux.HandleFunc("POST /v1/admin/apps/{app_id}/ntfy-publisher", server.requirePublishers(server.handleMintPublisher))
	server.mux.HandleFunc("GET /v1/admin/apps/{app_id}/ntfy-publisher", server.requirePublishers(server.handleGetPublisher))
	server.mux.HandleFunc("DELETE /v1/admin/apps/{app_id}/ntfy-publisher", server.requirePublishers(server.handleDeletePublisher))

	// App-facing pings sit outside /v1/admin, like POST /v1/messages, and take the app key: the
	// key's app must be the {app_id} the ping names.
	server.mux.HandleFunc("POST /v1/heartbeats/{app_id}/{name}",
		server.requireHeartbeats(server.requireAppKey(assertedAppIDFromPath, server.handlePingCheck)))
	server.mux.HandleFunc("POST /v1/heartbeats/{app_id}/{name}/fail",
		server.requireHeartbeats(server.requireAppKey(assertedAppIDFromPath, server.handleFailCheck)))
	server.mux.HandleFunc("GET /v1/admin/reminders/apps/{app_id}", server.requireAdminReminders(server.handleAdminGetRemindersSummary))
	server.mux.HandleFunc("PATCH /v1/admin/reminders/apps/{app_id}/settings", server.requireAdminReminders(server.handleAdminPatchRemindersSettings))
	server.mux.HandleFunc("GET /v1/admin/reminders/apps/{app_id}/groups", server.requireAdminReminders(server.handleAdminListRemindersGroups))
	server.mux.HandleFunc("GET /v1/admin/reminders/apps/{app_id}/items", server.requireAdminReminders(server.handleAdminListRemindersItems))
	server.mux.HandleFunc("GET /v1/admin/reminders/apps/{app_id}/preferences", server.requireAdminReminders(server.handleAdminListRemindersPreferences))
	server.mux.HandleFunc("GET /v1/admin/reminders/apps/{app_id}/fires", server.requireAdminReminders(server.handleAdminListRemindersFires))
	server.mux.HandleFunc("GET /v1/admin/heartbeats", server.requireHeartbeats(server.handleListChecks))
	server.mux.HandleFunc("POST /v1/admin/heartbeats", server.requireHeartbeats(server.handleCreateCheck))
	server.mux.HandleFunc("GET /v1/admin/heartbeats/{id}", server.requireHeartbeats(server.handleGetCheck))
	server.mux.HandleFunc("PATCH /v1/admin/heartbeats/{id}", server.requireHeartbeats(server.handleUpdateCheck))
	server.mux.HandleFunc("DELETE /v1/admin/heartbeats/{id}", server.requireHeartbeats(server.handleDeleteCheck))
	server.mux.HandleFunc("POST /v1/admin/heartbeats/{id}/pause", server.requireHeartbeats(server.handlePauseCheck))
	server.mux.HandleFunc("POST /v1/admin/heartbeats/{id}/resume", server.requireHeartbeats(server.handleResumeCheck))

	// The watchdog Worker's report and targets routes sit outside /v1/admin (the admin proxy never
	// exposes them) and take a dedicated bearer secret on top of the whole-host Access app; the admin
	// read route needs no secret.
	server.mux.HandleFunc("POST /v1/watchdog/report", server.requireWatchdogReports(server.requireWatchdogToken(server.handleWatchdogReport)))
	server.mux.HandleFunc("GET /v1/watchdog/targets", server.requireHeartbeats(server.requireWatchdogToken(server.handleWatchdogTargets)))
	server.mux.HandleFunc("GET /v1/admin/watchdog", server.requireWatchdogReports(server.handleWatchdogStatus))

	// The exchange is app-facing but takes no app key: its GitHub OIDC token is the credential.
	server.mux.HandleFunc("POST /v1/app-identity/exchange", server.requireAppIdentity(server.handleExchange))
	server.mux.HandleFunc("GET /v1/admin/app-identity/requests", server.requireAppIdentity(server.handleListIdentityRequests))
	server.mux.HandleFunc("POST /v1/admin/app-identity/requests/{id}/approve", server.requireAppIdentity(server.handleApproveIdentityRequest))
	server.mux.HandleFunc("POST /v1/admin/app-identity/requests/{id}/approve-registrar", server.requireAppIdentity(server.handleApproveRegistrarRequest))
	server.mux.HandleFunc("GET /v1/admin/app-identity/registrars", server.requireAppIdentity(server.handleListRegistrars))
	server.mux.HandleFunc("DELETE /v1/admin/app-identity/registrars/{id}", server.requireAppIdentity(server.handleDeleteRegistrar))
	server.mux.HandleFunc("POST /v1/admin/app-identity/bindings/acknowledge-all", server.requireAppIdentity(server.handleAcknowledgeAllBindings))
	server.mux.HandleFunc("POST /v1/admin/app-identity/bindings/{app_id}/acknowledge", server.requireAppIdentity(server.handleAcknowledgeBinding))
	server.mux.HandleFunc("POST /v1/admin/app-identity/requests/{id}/reject", server.requireAppIdentity(server.handleRejectIdentityRequest))
	server.mux.HandleFunc("GET /v1/admin/app-identity/bindings", server.requireAppIdentity(server.handleListIdentityBindings))
	server.mux.HandleFunc("POST /v1/admin/app-identity/keys/{id}/revoke", server.requireAppIdentity(server.handleRevokeIdentityKey))
	server.mux.HandleFunc("DELETE /v1/admin/app-identity/bindings/{app_id}", server.requireAppIdentity(server.handleUnbindApp))

	// The app-facing message routes take the app key: the key's app must be the app_id the
	// request asserts (in the body for a submit, in the query for a read or cancel).
	server.mux.HandleFunc("POST /v1/messages",
		server.requireMessages(server.requireAppKey(assertedAppIDFromBody, server.handleCreateMessage(true, true))))
	server.mux.HandleFunc("GET /v1/messages/{id}",
		server.requireMessages(server.requireAppKey(assertedAppIDFromQuery, server.handleGetMessage)))
	server.mux.HandleFunc("GET /v1/messages",
		server.requireMessages(server.requireAppKey(assertedAppIDFromQuery, server.handleGetMessageByKey)))
	server.mux.HandleFunc("DELETE /v1/messages/{id}",
		server.requireMessages(server.requireAppKey(assertedAppIDFromQuery, server.handleCancelMessage)))
	server.mux.HandleFunc("DELETE /v1/messages",
		server.requireMessages(server.requireAppKey(assertedAppIDFromQuery, server.handleCancelMessageByKey)))
	// Operator submit (the admin UI's send-test): the POST /v1/messages contract with no app key,
	// the operator asserting any app_id.
	server.mux.HandleFunc("POST /v1/admin/messages", server.requireMessages(server.handleCreateMessage(false, false)))
	server.mux.HandleFunc("GET /v1/admin/scheduled-messages", server.requireMessages(server.handleListScheduledMessages))
	server.mux.HandleFunc("DELETE /v1/admin/scheduled-messages/{id}", server.requireMessages(server.handleAdminCancelMessage))
	server.mux.HandleFunc("GET /v1/admin/held-failures", server.requireMessages(server.handleListHeldFailures))
	server.mux.HandleFunc("GET /v1/admin/held-messages", server.requireMessages(server.handleHeldMessages))
	server.mux.HandleFunc("GET /v1/admin/deliveries", server.requireMessages(server.handleListDeliveries))
	server.mux.HandleFunc("GET /v1/admin/deliveries/{id}/attempts", server.requireMessages(server.handleListAttempts))
	server.mux.HandleFunc("POST /v1/admin/deliveries/{id}/replay", server.requireMessages(server.handleReplayDelivery))
}

// handleHealthz responds 200 with a plain-text "ok" body for liveness checks.
// It never touches the database, so it stays green while Postgres is down.
func (server *Server) handleHealthz(responseWriter http.ResponseWriter, request *http.Request) {
	responseWriter.Header().Set("Content-Type", "text/plain")
	responseWriter.WriteHeader(http.StatusOK)
	_, _ = responseWriter.Write([]byte("ok"))
}

// ProvisioningHealth reports whether provisioning-api answers its health check. The check applies its own
// deadline; it proves reachability only, not that the internal credential matches.
type ProvisioningHealth interface {
	Healthz(ctx context.Context) error
}

// handleProvisioningHealth answers GET /healthz/provisioning: 200 {"status":"ok"} when provisioning-api's
// /healthz answered 200, otherwise 503 {"status":"unavailable"} with no upstream detail. A failure is
// logged at WARN; a success is not (the watchdog polls this every few minutes).
func (server *Server) handleProvisioningHealth(responseWriter http.ResponseWriter, request *http.Request) {
	responseWriter.Header().Set("Content-Type", "application/json")
	responseWriter.Header().Set("Cache-Control", "no-store")
	if server.provisioningHealth == nil {
		responseWriter.WriteHeader(http.StatusServiceUnavailable)
		_, _ = responseWriter.Write([]byte(`{"status":"unavailable"}`))
		return
	}
	started := time.Now()
	if healthErr := server.provisioningHealth.Healthz(request.Context()); healthErr != nil {
		server.logger.Warn("provisioning health check failed",
			"duration_ms", time.Since(started).Milliseconds(), "error", healthErr.Error())
		responseWriter.WriteHeader(http.StatusServiceUnavailable)
		_, _ = responseWriter.Write([]byte(`{"status":"unavailable"}`))
		return
	}
	responseWriter.WriteHeader(http.StatusOK)
	_, _ = responseWriter.Write([]byte(`{"status":"ok"}`))
}

// handleReadyz reports database reachability and schema state. A missing
// checker or a checker error is 503 "unavailable" with the error logged but
// never leaked; a schema version that differs from the binary's embedded
// expectation (in either direction) is 503 "schema_mismatch"; otherwise 200.
// A recorded newer-migration failure is reported in either non-error case. Both
// bodies carry heartbeat_checker and heartbeat_prober, which never change the
// status or HTTP code.
func (server *Server) handleReadyz(responseWriter http.ResponseWriter, request *http.Request) {
	if server.readiness == nil {
		writeJSON(responseWriter, http.StatusServiceUnavailable, unavailableResponseBody{Status: statusUnavailable})
		return
	}

	readiness, checkErr := server.readiness.Readiness(request.Context())
	if checkErr != nil {
		server.logger.Error("readiness check failed", "error", checkErr)
		writeJSON(responseWriter, http.StatusServiceUnavailable, unavailableResponseBody{Status: statusUnavailable})
		return
	}

	statusCode := http.StatusServiceUnavailable
	status := statusSchemaMismatch
	if readiness.SchemaVersion == readiness.ExpectedSchemaVersion {
		statusCode = http.StatusOK
		status = statusOK
	}

	body := readinessResponseBody{
		Status:                status,
		SchemaVersion:         readiness.SchemaVersion,
		ExpectedSchemaVersion: readiness.ExpectedSchemaVersion,
		HeartbeatChecker:      server.checkerStatus(),
		HeartbeatProber:       server.proberStatus(),
	}
	if enabled, lastTickAt, stale := server.remindersLoopStatus(); enabled {
		body.Reminders = &heartbeatCheckerBody{Stale: stale, LastTickAt: formatUTC(lastTickAt)}
	}
	server.fillReporterBlocks(request.Context(), &body)
	if failure := readiness.LastMigrationFailure; failure != nil {
		body.LastMigrationFailure = &migrationFailureBody{
			Version:  failure.Version,
			Error:    failure.Error,
			FailedAt: failure.FailedAt.UTC().Format(time.RFC3339),
		}
	}
	writeJSON(responseWriter, statusCode, body)
}

// checkerStatus reports the checker's freshness; with no tracker it
// reports a checker that never ticked and is stale.
func (server *Server) checkerStatus() heartbeatCheckerBody {
	if server.checker == nil {
		return heartbeatCheckerBody{Stale: true}
	}
	lastTickAt, stale := server.checker.Status()
	body := heartbeatCheckerBody{Stale: stale}
	body.LastTickAt = formatUTC(lastTickAt)
	return body
}

// proberStatus reports the prober's freshness; with no tracker it reports a
// prober that never ticked and is stale.
func (server *Server) proberStatus() heartbeatCheckerBody {
	if server.prober == nil {
		return heartbeatCheckerBody{Stale: true}
	}
	lastTickAt, stale := server.prober.Status()
	body := heartbeatCheckerBody{Stale: stale}
	body.LastTickAt = formatUTC(lastTickAt)
	return body
}

// setSensitiveHeaders marks a response as carrying data that must never be
// cached or content-sniffed by a browser.
func setSensitiveHeaders(responseWriter http.ResponseWriter) {
	responseWriter.Header().Set("Cache-Control", "no-store")
	responseWriter.Header().Set("X-Content-Type-Options", "nosniff")
}

// writeJSON encodes body as JSON with the given status code and
// application/json Content-Type.
func writeJSON(responseWriter http.ResponseWriter, statusCode int, body any) {
	responseWriter.Header().Set("Content-Type", "application/json")
	responseWriter.WriteHeader(statusCode)
	_ = json.NewEncoder(responseWriter).Encode(body)
}
