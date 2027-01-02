// Command delivery-api is the generic delivery service for the 4IRL app
// family. With no arguments it serves HTTP. The subcommands run once and exit:
// "migrate" applies database migrations, "rotate-keys" re-seals every stored
// secret under DELIVERY_MASTER_KEY (opening old values with
// DELIVERY_MASTER_KEY_PREVIOUS) and "verify-keys" checks that every stored
// secret opens under DELIVERY_MASTER_KEY alone.
package main

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"time"
	// The alpine runtime image has no system tzdata and reminders resolve IANA zones.
	_ "time/tzdata"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/appidentity"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/apprename"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/appteardown"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/broadcastlimit"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/database"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/dispatch"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/heartbeat"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/httpapi"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/keyrotation"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/message"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/migrate"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/personal"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/personsvc"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/provisionclient"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/publisher"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/readiness"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders/engine"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/resetlimit"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/seal"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/secretenv"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/sink"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/testsinks"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/transport"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/urlfingerprint"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/watchdogreport"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/webpush"
	"github.com/4IRL/4irl-notifs/delivery-api/migrations"
	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	// ntfyURLEnv names the env var holding the internal ntfy origin (e.g. http://ntfy:80).
	ntfyURLEnv = "DELIVERY_NTFY_URL"
	// provisioningURLEnv names the env var holding the internal provisioning-api origin (e.g. http://provisioning-api:8080).
	provisioningURLEnv = "DELIVERY_PROVISIONING_URL"
	// internalProvisioningHost is the only host provisioningURLEnv may name: the compose service name of provisioning-api.
	internalProvisioningHost = "provisioning-api"
	// provisioningCredentialEnv names the secret holding the internal credential provisioning-api requires
	// (resolved through secretenv, so DELIVERY_PROVISIONING_CREDENTIAL_FILE works in production).
	provisioningCredentialEnv = "DELIVERY_PROVISIONING_CREDENTIAL"
	// watchdogReportTokenEnv names the secret holding the bearer token the watchdog Worker presents to
	// POST /v1/watchdog/report (resolved through secretenv, so DELIVERY_WATCHDOG_REPORT_TOKEN_FILE works).
	watchdogReportTokenEnv = "DELIVERY_WATCHDOG_REPORT_TOKEN"
	// minWatchdogReportTokenBytes is the shortest token accepted; a shorter one is treated as unset.
	minWatchdogReportTokenBytes = 32
	// personServiceURLEnv names the env var holding the person-service origin used to register an approved app.
	personServiceURLEnv = "PERSON_SERVICE_URL"
	// personServiceAccessIDEnv and personServiceAccessSecretEnv name the Cloudflare Access service token secrets
	// (resolved through secretenv, so the _FILE forms work in production).
	personServiceAccessIDEnv     = "PERSON_SERVICE_ACCESS_CLIENT_ID"
	personServiceAccessSecretEnv = "PERSON_SERVICE_ACCESS_CLIENT_SECRET"

	// vapidPrivateKeyEnv and vapidSubjectEnv name the optional Web Push VAPID key (base64url P-256 scalar) and
	// contact (mailto: or https URL), resolved through secretenv so the _FILE forms work. Web push is on only
	// when both are set and valid.
	vapidPrivateKeyEnv = "DELIVERY_VAPID_PRIVATE_KEY"
	vapidSubjectEnv    = "DELIVERY_VAPID_SUBJECT"

	defaultListenAddress = ":8080"
	readHeaderTimeout    = 10 * time.Second
	idleTimeout          = 60 * time.Second

	// shutdownTimeout is the HTTP drain budget. It is deliberately generous (the two drains below actually run
	// in parallel, since the background context is canceled the moment the signal arrives): it covers the
	// 10 s a ?wait request can hold Shutdown (httpapi.MaxWait) plus the 16 s an in-flight delivery attempt can
	// need to finish and be recorded (dispatch.MaxInFlightShutdown), so a SIGTERM never abandons either.
	shutdownTimeout = httpapi.MaxWait + dispatch.MaxInFlightShutdown
	// backgroundStopMargin is slack on top of dispatch.MaxInFlightShutdown for the worker, sweeper, releaser, heartbeat checker, heartbeat prober and OIDC replay cleanup to unwind.
	backgroundStopMargin = 4 * time.Second
	// backgroundStopTimeout bounds how long runServe waits for the worker, sweeper, releaser, heartbeat checker, heartbeat prober (heartbeat.MaxProberShutdown, pinned by
	// TestProberShutdownFitsBackgroundStopTimeout) and OIDC replay cleanup after HTTP has drained.
	// Worst-case total shutdown is shutdownTimeout + backgroundStopTimeout (46 s), which the compose
	// stop_grace_period must exceed (docker-compose.yml and docker-compose.prod.yml; pinned by
	// TestComposeStopGracePeriodCoversShutdown).
	backgroundStopTimeout = dispatch.MaxInFlightShutdown + backgroundStopMargin
)

// envOrDefault returns the environment value for key, or fallback when unset.
func envOrDefault(key string, fallback string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return fallback
}

// provisionInterfaces maps the provisioning client to the interfaces that consume it. Each is set only
// when the client exists: an untyped nil (never a typed-nil *provisionclient.Client) keeps the 503 /
// publisher.ErrMintUnavailable guards working.
func provisionInterfaces(client *provisionclient.Client) (publisher.Minter, httpapi.AppProvisioning, httpapi.AdminProvisioning) {
	if client == nil {
		return nil, nil, nil
	}
	return client, client, client
}

// buildProvisioningHealth returns the client as the GET /healthz/provisioning backend, or an untyped nil
// (never a typed-nil *provisionclient.Client) when there is no client, so the route answers 503.
func buildProvisioningHealth(client *provisionclient.Client) httpapi.ProvisioningHealth {
	if client == nil {
		return nil
	}
	return client
}

// buildAppTeardown wires the deprovision-app cascade. Without a provisioning client it returns an untyped
// nil (never a typed-nil *appteardown.Service), so the cascade route answers 503.
func buildAppTeardown(
	client *provisionclient.Client, binder appteardown.Binder, remover appteardown.PublisherRemover,
	store appteardown.ObjectStore, logger *slog.Logger,
) httpapi.AppTeardown {
	if client == nil {
		return nil
	}
	return appteardown.NewService(appteardown.ServiceConfig{
		Provisioner: client,
		Binder:      binder,
		Publisher:   remover,
		Store:       store,
		Logger:      logger,
	})
}

// buildAppRename wires the operator app rename. Without a person-service client or a store it returns an
// untyped nil (never a typed-nil *apprename.Service, and never a Service holding a typed-nil *personsvc.Client),
// so the rename route answers 503.
func buildAppRename(client *personsvc.Client, store apprename.Store, logger *slog.Logger) httpapi.AppRename {
	if client == nil || store == nil {
		return nil
	}
	return apprename.NewService(apprename.ServiceConfig{Store: store, Directory: client, Logger: logger})
}

// buildProvisionClient returns the provisioning-api client, or a nil client when it is unavailable. It needs
// both the provisioning-api origin and the internal credential: with either missing it returns nil and logs
// one WARN naming the missing variable. A set URL whose host is not the compose service name of
// provisioning-api (internalProvisioningHost) is a startup error, so the credential is never sent to
// another origin. The credential value is never logged.
func buildProvisionClient(provisioningURL string, resolveSecret func(string) (string, error), logger *slog.Logger) (*provisionclient.Client, error) {
	if provisioningURL == "" {
		logger.Warn("publisher minting disabled: " + provisioningURLEnv + " unset")
		return nil, nil
	}
	if hostErr := checkInternalProvisioningURL(provisioningURL); hostErr != nil {
		return nil, hostErr
	}
	rawCredential, resolveErr := resolveSecret(provisioningCredentialEnv)
	if resolveErr != nil {
		// The resolver error names the variable and the file path, never the secret value.
		logger.Warn("publisher minting disabled: "+provisioningCredentialEnv+" unreadable", "error", resolveErr)
		return nil, nil
	}
	// A plain env var is not trimmed by secretenv; a stray space or newline would make every mint fail
	// with a header or 401 error that gives no hint of the cause.
	credential := strings.TrimSpace(rawCredential)
	if credential == "" {
		logger.Warn("publisher minting disabled: " + provisioningCredentialEnv + " unset or empty")
		return nil, nil
	}
	return provisionclient.New(provisionclient.Config{BaseURL: provisioningURL, Credential: credential}), nil
}

// resolveWatchdogReportToken returns the watchdog report token, or "" (unset: the route answers 503, fail
// closed) when it is unset, unreadable or shorter than minWatchdogReportTokenBytes. The value is never logged,
// only its length.
func resolveWatchdogReportToken(resolveSecret func(string) (string, error), logger *slog.Logger) string {
	raw, resolveErr := resolveSecret(watchdogReportTokenEnv)
	if resolveErr != nil {
		// The resolver error names the variable and the file path, never the secret value.
		logger.Error("watchdog report token unreadable; reports disabled", "error", resolveErr)
		return ""
	}
	token := strings.TrimSpace(raw)
	if token == "" {
		return ""
	}
	if len(token) < minWatchdogReportTokenBytes {
		logger.Error("watchdog report token too short; reports disabled",
			"env", watchdogReportTokenEnv, "length", len(token), "min_length", minWatchdogReportTokenBytes)
		return ""
	}
	return token
}

// RegistryReader is the person-service registry read the known-app lookup needs.
type RegistryReader interface {
	AppExists(ctx context.Context, appID string) (bool, error)
}

// BindingChecker is the approved-binding read the known-app lookup needs.
type BindingChecker interface {
	HasBinding(ctx context.Context, appID string) (bool, error)
}

// personServiceInterfaces derives the registrar and registry-reader interfaces from the one client,
// both nil interfaces (never a typed-nil *personsvc.Client) when the client is nil.
func personServiceInterfaces(client *personsvc.Client) (appidentity.AppRegistrar, RegistryReader) {
	if client == nil {
		return nil, nil
	}
	return client, client
}

// knownApps is the heartbeat.AppLookup: an app is known if ANY source answers true. Only when every
// source cleanly answered false is it unknown (false, nil); any error with no true answer is an error
// (fail closed). The binding check is local and goes first; the registry is called only when not bound.
type knownApps struct {
	bindings BindingChecker
	registry RegistryReader
}

var (
	errBindingsNotConfigured = errors.New("binding checker not configured")
	errRegistryNotConfigured = errors.New("person-service registry not configured")
)

func (lookup knownApps) Exists(ctx context.Context, appID string) (bool, error) {
	var bindErr error
	if lookup.bindings == nil {
		bindErr = errBindingsNotConfigured
	} else {
		bound, err := lookup.bindings.HasBinding(ctx, appID)
		if bound && err == nil {
			return true, nil
		}
		bindErr = err
	}
	var registryErr error
	if lookup.registry == nil {
		registryErr = errRegistryNotConfigured
	} else {
		registered, err := lookup.registry.AppExists(ctx, appID)
		if registered && err == nil {
			return true, nil
		}
		registryErr = err
	}
	if joined := errors.Join(bindErr, registryErr); joined != nil {
		return false, joined
	}
	return false, nil
}

// buildPersonsvcClient builds the person-service client once, or returns nil when PERSON_SERVICE_URL
// is unset. Unset disables app registration on approval (503) and makes a heartbeat create for an
// unbound app answer 503 app lookup unavailable.
func buildPersonsvcClient(personServiceURL string, resolveSecret func(string) (string, error), logger *slog.Logger) *personsvc.Client {
	personServiceURL = strings.TrimSpace(personServiceURL)
	if personServiceURL == "" {
		logger.Warn("app registration on approval disabled: " + personServiceURLEnv + " unset")
		logger.Warn("heartbeat create for an app without an approved binding answers 503 app lookup unavailable: " +
			personServiceURLEnv + " unset")
		return nil
	}
	// personsvc errors wrap the request URL (*url.Error) and are logged, so a value carrying userinfo, a
	// query or a fragment would leak into logs. Refuse it (fail closed) without echoing the value.
	if parsed, parseErr := url.Parse(personServiceURL); parseErr != nil || parsed.User != nil ||
		parsed.RawQuery != "" || parsed.Fragment != "" {
		logger.Warn(personServiceURLEnv + " must be a plain origin without credentials, query or fragment; person-service disabled")
		return nil
	}
	resolve := func(name string) string {
		raw, resolveErr := resolveSecret(name)
		if resolveErr != nil {
			// The resolver error names the variable and the file path, never the secret value.
			logger.Warn("person-service access credential unreadable: "+name, "error", resolveErr)
			return ""
		}
		return strings.TrimSpace(raw)
	}
	accessID := resolve(personServiceAccessIDEnv)
	accessSecret := resolve(personServiceAccessSecretEnv)
	if strings.HasPrefix(personServiceURL, "https://") && (accessID == "" || accessSecret == "") {
		logger.Warn("person-service URL is https but a Cloudflare Access credential is empty: " +
			personServiceAccessIDEnv + " / " + personServiceAccessSecretEnv)
	}
	client := personsvc.NewClient(personsvc.Config{
		BaseURL: personServiceURL, AccessClientID: accessID, AccessClientSecret: accessSecret, Logger: logger,
	})
	return client
}

// Compile-time check that the production client satisfies the approval registrar.
var _ appidentity.AppRegistrar = (*personsvc.Client)(nil)
var _ apprename.Directory = (*personsvc.Client)(nil)

// checkInternalProvisioningURL accepts only an http(s) URL, without userinfo, whose host is the compose
// service name of provisioning-api. Plain http is allowed because the origin is on the compose network.
// The URL text is not echoed in the error, since a misconfigured value could carry userinfo.
func checkInternalProvisioningURL(rawURL string) error {
	parsed, parseErr := url.Parse(rawURL)
	if parseErr != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.User != nil {
		return fmt.Errorf("%s must be an http(s) origin without credentials", provisioningURLEnv)
	}
	if parsed.Hostname() != internalProvisioningHost {
		return fmt.Errorf("%s host must be %q so the internal credential is never sent to another origin",
			provisioningURLEnv, internalProvisioningHost)
	}
	return nil
}

// lateWake returns a wake callback that calls *target at call time, so a worker built after the
// service that needs to wake it can be wired in afterwards. A nil *target is a no-op.
func lateWake(target *func()) func() {
	return func() {
		if *target != nil {
			(*target)()
		}
	}
}

// buildSinks returns the delivery sinks and the destination types message
// submission accepts; both hold exactly the same types, so a type is never
// accepted at submit that the worker could not deliver. The ntfy sink is added
// only when ntfyURL is set; otherwise it is left out of both (fail closed: an
// ntfy destination is rejected at submit rather than dead-lettered later).
//
// The webpush sink is added only when webPushKeys is non-nil (loadVAPIDKeys returns an untyped nil
// interface on every failure, so a failed load never wires it).
func buildSinks(guardedClient *http.Client, ntfyURL string, webPushKeys webpush.VAPIDKeys, logger *slog.Logger) (map[string]sink.Sink, map[string]bool) {
	sinks := map[string]sink.Sink{
		registry.TypeWebhook: sink.NewWebhookSink(guardedClient),
		registry.TypeDiscord: sink.NewDiscordSink(guardedClient),
	}
	ntfySink := sink.NewNtfySink(sink.NtfyConfig{BaseURL: ntfyURL})
	if ntfySink.Configured() {
		sinks[registry.TypeNtfy] = ntfySink
	} else {
		logger.Warn("ntfy sink disabled: " + ntfyURLEnv + " unset")
	}
	if webPushKeys != nil {
		sinks[registry.TypeWebpush] = sink.NewWebPushSink(guardedClient, webPushKeys, logger)
	}

	supportedTypes := make(map[string]bool, len(sinks))
	for destinationType := range sinks {
		supportedTypes[destinationType] = true
	}
	return sinks, supportedTypes
}

// buildHeartbeat builds the heartbeat store and service from the one supportedTypes set the message
// service also receives, so the unassigned-alert count and the deliverable rule agree with submit.
func buildHeartbeat(
	pool *pgxpool.Pool, sealer *seal.Sealer, supportedTypes map[string]bool,
	messages heartbeat.Messages, probeClient *http.Client, apps heartbeat.AppLookup, logger *slog.Logger,
) (*heartbeat.PGStore, *heartbeat.Service) {
	store := heartbeat.NewPGStore(pool, sealer, supportedTypes, logger)
	service := heartbeat.NewService(heartbeat.ServiceConfig{
		Store:          store,
		Messages:       messages,
		Logger:         logger,
		SupportedTypes: supportedTypes,
		// ProbeClient is the SSRF-guarded client for the outside-probe opt-in's Access test request.
		ProbeClient: probeClient,
		// Apps decides which apps an operator may create a check for; nil would deny every admin create.
		Apps: apps,
		// AccessHosts is the operator's Cloudflare Access host allowlist (external checks on these hosts skip the Access refusal).
		AccessHosts: store,
	})
	return store, service
}

func main() {
	logger := slog.New(slog.NewJSONHandler(os.Stdout, nil))

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	runErr := run(ctx, logger, os.Args[1:])
	stop()

	if runErr != nil {
		logger.Error("delivery-api exited with an error", "error", runErr)
		os.Exit(1)
	}
}

// run dispatches on args: no arguments serves HTTP until ctx is canceled,
// "migrate" applies database migrations, and anything else is an error.
func run(ctx context.Context, logger *slog.Logger, args []string) error {
	if len(args) == 0 {
		return runServe(ctx, logger)
	}

	switch args[0] {
	case "migrate":
		return runMigrate(ctx, logger)
	case "rotate-keys", "verify-keys":
		// Keys come only from the environment or secret files; an argument is rejected without
		// being echoed, so a key mistakenly passed on the command line never reaches a log.
		if len(args) > 1 {
			return fmt.Errorf("%s takes no arguments", args[0])
		}
		if args[0] == "rotate-keys" {
			return runRotateKeys(ctx, logger)
		}
		return runVerifyKeys(ctx, logger)
	default:
		return fmt.Errorf("unknown command %q", args[0])
	}
}

// openDatabase loads the database config, opens the pool and loads the embedded
// migrations. The caller owns closing the returned pool.
func openDatabase(ctx context.Context) (*pgxpool.Pool, []migrate.Migration, error) {
	dbConfig, configErr := database.ConfigFromEnv(os.Getenv, secretenv.Resolve)
	if configErr != nil {
		return nil, nil, fmt.Errorf("load database config: %w", configErr)
	}

	pool, poolErr := database.NewPool(ctx, dbConfig)
	if poolErr != nil {
		return nil, nil, poolErr
	}

	loaded, loadErr := migrate.Load(migrations.FS)
	if loadErr != nil {
		pool.Close()
		return nil, nil, fmt.Errorf("load migrations: %w", loadErr)
	}
	return pool, loaded, nil
}

// holdSettings is the hold-and-release configuration read from the environment.
type holdSettings struct {
	holdUnrouted bool
	maxPerApp    int
	maxTotal     int
	ttl          time.Duration
}

// holdSettingsFromEnv reads DELIVERY_HOLD_UNROUTED, DELIVERY_MAX_HELD_PER_APP,
// DELIVERY_MAX_HELD_TOTAL and DELIVERY_HELD_TTL_DAYS through getenv; any invalid
// value is an error.
func holdSettingsFromEnv(getenv func(string) string) (holdSettings, error) {
	ttl, ttlErr := dispatch.HeldTTLFromEnv(getenv)
	if ttlErr != nil {
		return holdSettings{}, ttlErr
	}
	holdUnrouted, holdUnroutedErr := message.HoldUnroutedFromEnv(getenv)
	if holdUnroutedErr != nil {
		return holdSettings{}, holdUnroutedErr
	}
	maxPerApp, maxPerAppErr := message.MaxHeldPerAppFromEnv(getenv)
	if maxPerAppErr != nil {
		return holdSettings{}, maxPerAppErr
	}
	maxTotal, maxTotalErr := message.MaxHeldTotalFromEnv(getenv)
	if maxTotalErr != nil {
		return holdSettings{}, maxTotalErr
	}
	return holdSettings{holdUnrouted: holdUnrouted, maxPerApp: maxPerApp, maxTotal: maxTotal, ttl: ttl}, nil
}

// applyToService sets the hold fields of the message service config.
func (settings holdSettings) applyToService(config message.ServiceConfig) message.ServiceConfig {
	config.HoldUnrouted = settings.holdUnrouted
	config.MaxHeldPerApp = settings.maxPerApp
	config.MaxHeldTotal = settings.maxTotal
	return config
}

// applyToSweeper sets the held-message TTL of the sweeper config.
func (settings holdSettings) applyToSweeper(config dispatch.SweeperConfig) dispatch.SweeperConfig {
	config.HeldTTL = settings.ttl
	return config
}

// withReminderPurge adds the reminders phases to the sweeper config: the purger
// and a ledger retention of the message retention, floored at 35 days. The
// purges run whatever DELIVERY_REMINDERS_ENABLED says (it gates only the loop).
func withReminderPurge(config dispatch.SweeperConfig, purger dispatch.ReminderPurger) dispatch.SweeperConfig {
	config.Reminders = purger
	config.ReminderFireRetention = reminders.FireRetention(config.Retention)
	return config
}

// runServe loads the (mandatory) database config, master key and retention
// window first, so a missing or invalid value fails before any port is bound,
// then serves HTTP and runs the delivery worker and retention sweeper, scheduled-message releaser and heartbeat checker until ctx
// is canceled. The pool is opened and closed here, around serve and the
// background work: the deferred Close runs only after both have stopped.
func runServe(ctx context.Context, logger *slog.Logger) error {
	pool, loaded, openErr := openDatabase(ctx)
	if openErr != nil {
		return openErr
	}
	defer pool.Close()

	// The master key and retention window are resolved before net.Listen so a
	// missing or malformed value fails the process before any port is bound.
	sealer, sealErr := seal.FromEnv(secretenv.Resolve)
	if sealErr != nil {
		return sealErr
	}
	// Validated here so serve fails fast; handed to the registry service below.
	fingerprintKey, fingerprintKeyErr := loadFingerprintKey(secretenv.Resolve)
	if fingerprintKeyErr != nil {
		logger.Error("url fingerprint key is missing or invalid", "error", fingerprintKeyErr)
		return fingerprintKeyErr
	}
	retention, retentionErr := dispatch.RetentionFromEnv(os.Getenv)
	if retentionErr != nil {
		return retentionErr
	}
	maxScheduled, maxScheduledErr := message.MaxScheduledFromEnv(os.Getenv)
	if maxScheduledErr != nil {
		return maxScheduledErr
	}
	maxScheduledTotal, maxScheduledTotalErr := message.MaxScheduledTotalFromEnv(os.Getenv)
	if maxScheduledTotalErr != nil {
		return maxScheduledTotalErr
	}
	heartbeatCheckInterval, heartbeatCheckIntervalErr := heartbeat.CheckerIntervalFromEnv(os.Getenv)
	if heartbeatCheckIntervalErr != nil {
		return heartbeatCheckIntervalErr
	}
	hold, holdErr := holdSettingsFromEnv(os.Getenv)
	if holdErr != nil {
		return holdErr
	}
	remindersEnabled, remindersEnabledErr := engine.EnabledFromEnv(os.Getenv)
	if remindersEnabledErr != nil {
		return remindersEnabledErr
	}
	remindersTick, remindersTickErr := engine.TickFromEnv(os.Getenv)
	if remindersTickErr != nil {
		return remindersTickErr
	}
	// Fail-closed OIDC config: a static dev JWKS file without DELIVERY_OIDC_DEV_MODE=1 stops startup.
	oidcConfig, oidcErr := appidentity.ConfigFromEnv(os.Getenv)
	if oidcErr != nil {
		return oidcErr
	}
	// Test-only SSRF relaxation: a bad value stops startup before any port binds.
	testSinks, testSinksErr := testsinks.FromEnv(os.LookupEnv)
	if testSinksErr != nil {
		return testSinksErr
	}
	if testSinks.Enabled {
		logger.Warn("TEST SINKS ENABLED: SSRF guards relaxed for private test sinks; never set in production",
			"discord_host", testSinks.DiscordHost, "ca_file", testSinks.CAFile)
	}
	wiring, wiringErr := testSinks.Wire()
	if wiringErr != nil {
		return wiringErr
	}
	logger.Info("app identity configured",
		"oidc_audience", oidcConfig.Audience, "oidc_dev_mode", oidcConfig.DevMode, "oidc_static_jwks", oidcConfig.JWKSFile != "",
		"pending_request_ttl", oidcConfig.PendingRequestTTL)
	// Built before any port is bound so an unreadable dev JWKS file stops startup. In production no JWKS
	// file is set and the verifier fetches GitHub's keys lazily, on the first token it sees.
	oidcVerifier, verifierErr := appidentity.NewVerifier(appidentity.VerifierConfig{
		Audience: oidcConfig.Audience,
		JWKSFile: oidcConfig.JWKSFile,
		Logger:   logger,
	})
	if verifierErr != nil {
		return fmt.Errorf("build oidc verifier: %w", verifierErr)
	}
	appIdentityStore := appidentity.NewPGStore(pool)
	// The person-service client is built once; both interfaces are nil interfaces when unconfigured.
	personClient := buildPersonsvcClient(os.Getenv(personServiceURLEnv), secretenv.Resolve, logger)
	personRegistrar, personRegistry := personServiceInterfaces(personClient)
	appRename := buildAppRename(personClient, apprename.NewPGStore(pool), logger)
	appIdentityService := appidentity.NewService(appidentity.ServiceConfig{
		Store:    appIdentityStore,
		Admin:    appIdentityStore,
		Verifier: oidcVerifier,
		// A nil interface when unconfigured: approval fails closed with 503.
		Registrar: personRegistrar,
		Logger:    logger,
	})

	checker := readiness.NewChecker(pool, migrate.NewPGStore(pool), migrate.ExpectedVersion(loaded))
	// See ServerConfig.Registry for why it is set only here.
	// The URL checker is the registration-time SSRF check for app-scoped destination writes: it resolves an
	// app-supplied URL's host (net.DefaultResolver, 3 s timeout) and refuses any non-public address.
	// The worker is built after the registry service, so the parked-release wake goes through a variable
	// assigned right after dispatch.NewWorker; a write that releases nothing never calls it.
	var wakeWorker func()
	// Personal destinations share the registry's SSRF registration check. The sealer is mandatory at
	// startup (seal.FromEnv fails otherwise), so the service is always wired here. It is built first
	// because it is the registry's source for "shared with" (personal imports registry, not the reverse).
	// The VAPID load, the guarded client and the sinks come first so the personal service, the message
	// service and the heartbeat service all see the one supportedTypes answer.
	// Production passes the zero Config; DELIVERY_TEST_SINKS=1 swaps in the test wiring. The heartbeat prober
	// shares this client, so its dial guard relaxes too under the flag.
	guardedClient := transport.New(wiring.Transport)
	webPushKeys := loadVAPIDKeys(secretenv.Resolve, logger)
	sinks, supportedTypes := buildSinks(guardedClient, envOrDefault(ntfyURLEnv, ""), webPushKeys, logger)
	personalService := personal.NewService(personal.NewPGStore(pool, sealer), sealer, logger,
		personal.WithURLChecker(registry.NewURLChecker(nil, logger, registry.WithAddrPolicy(wiring.AddrPolicy))),
		personal.WithDiscordHostPolicy(wiring.DiscordHosts),
		personal.WithURLFingerprintKey(fingerprintKey),
		personal.WithTypeSupport(supportedTypeSet(supportedTypes)))
	registryService := registry.NewService(registry.NewPGStore(pool), sealer, logger,
		registry.WithURLChecker(registry.NewURLChecker(nil, logger, registry.WithAddrPolicy(wiring.AddrPolicy))),
		registry.WithDiscordHostPolicy(wiring.DiscordHosts),
		registry.WithURLFingerprintKey(fingerprintKey),
		registry.WithSharedURLSource(personalService),
		registry.WithParkedReleased(lateWake(&wakeWorker)),
		registry.WithAppLookup(knownApps{bindings: appIdentityService, registry: personRegistry}))

	// One transport client per process (guardedClient above): it owns the connection pool and the SSRF guard.
	messageStore := message.NewPGStore(pool)
	provisionClient, provisionClientErr := buildProvisionClient(envOrDefault(provisioningURLEnv, ""), secretenv.Resolve, logger)
	if provisionClientErr != nil {
		return provisionClientErr
	}
	minter, appProvisioning, adminProvisioning := provisionInterfaces(provisionClient)
	publisherStore := publisher.NewPGStore(pool)
	resetWired := newResetWiring(resetlimit.NewPGStore(pool))
	// broadcastWired.limiter feeds message.ServiceConfig.BroadcastLimiter; the same store backs the sweeper
	// below, so rows never accumulate.
	broadcastWired := newBroadcastWiring(broadcastlimit.NewPGStore(pool))
	publisherService := publisher.NewService(publisherStore, minter, sealer, appIdentityService, logger)
	appTeardown := buildAppTeardown(provisionClient, appIdentityService, publisherService, appteardown.NewPGStore(pool), logger)
	// Recipients is set only when the ntfy sink is configured: a nil interface (not a typed-nil
	// *publisher.Service) makes the worker dead-letter a recipient delivery as no_publisher instead of sending.
	var recipients dispatch.RecipientResolver
	if _, ntfyConfigured := sinks[registry.TypeNtfy]; ntfyConfigured {
		recipients = publisherService
	}
	worker := dispatch.NewWorker(dispatch.WorkerConfig{
		Queue:      messageStore,
		Resolver:   registryService,
		Recipients: recipients,
		// personalService is always wired (the sealer is mandatory), so this is never a typed nil.
		Personal: personalService,
		Sinks:    sinks,
		Logger:   logger,
	})
	wakeWorker = worker.Wake
	messageService := message.NewService(hold.applyToService(message.ServiceConfig{
		Store:              messageStore,
		Resolver:           registryService,
		Publishers:         publisherService,
		BroadcastLimiter:   broadcastWired.limiter,
		PersonalTargets:    personalService,
		SupportedTypes:     supportedTypes,
		Wake:               worker.Wake,
		Logger:             logger,
		MaxScheduledPerApp: maxScheduled,
		MaxScheduledTotal:  maxScheduledTotal,
	}))
	// The checker reads the message service as its alert sender, and its freshness tracker backs /readyz.
	heartbeatFreshness := heartbeat.NewFreshness(time.Now, heartbeat.CheckerStaleAfter)
	heartbeatStore, heartbeatService := buildHeartbeat(pool, sealer, supportedTypes, messageService, guardedClient,
		knownApps{bindings: appIdentityService, registry: personRegistry}, logger)
	prober := newProberWiring(heartbeatStore, heartbeatService.HoldOffUntil, guardedClient, sealer, heartbeatStore, logger)
	// One reminders store backs the app routes and, when enabled, the loop.
	remindersStore := reminders.NewPGStore(pool)
	remindersWired := newRemindersWiring(remindersEnabled, remindersTick, remindersStore, messageService, registryService, personalService, logger)
	// RemindersLoop stays an untyped nil interface when the loop is off, so /readyz omits the entry.
	var remindersLoop httpapi.CheckerFreshness
	if remindersWired != nil {
		remindersLoop = remindersWired.freshness
	}
	// See ServerConfig.Messages and ServerConfig.Publishers for why they are set only here.
	handler := httpapi.NewServer(httpapi.ServerConfig{
		Logger:               logger,
		Readiness:            checker,
		HeartbeatChecker:     heartbeatFreshness,
		HeartbeatProber:      prober.freshness,
		Held:                 readiness.NewHeldCache(readiness.HeldConfig{Messages: messageStore, Alerts: heartbeatStore, Logger: logger}),
		PendingHealth:        readiness.NewPendingHealthCache(readiness.PendingHealthConfig{Counter: registry.NewPGStore(pool), Logger: logger}),
		Registry:             registryService,
		AppRegistry:          registryService,
		Messages:             messageService,
		Publishers:           publisherService,
		Heartbeats:           heartbeatService,
		AccessHosts:          heartbeatService,
		AppHeartbeats:        heartbeatService,
		PersonalDestinations: personalService,
		WebPushKey:           webPushPublicKeyFrom(webPushKeys),
		AppProvisioning:      appProvisioning,
		ResetLimiter:         resetWired.limiter,
		AdminProvisioning:    adminProvisioning,
		BindingChecker:       appIdentityService,
		AppTeardown:          appTeardown,
		AppRename:            appRename,
		AppIdentity:          appIdentityService,
		ProvisioningHealth:   buildProvisioningHealth(provisionClient),
		HeldSummary:          messageStore,
		UnassignedAlerts:     heartbeatStore,
		ParkedTTLDays:        dispatch.DefaultHeldTTLDays,
		// AppReminders is always set: the pool is required to start, so the reminders routes are on in every
		// environment (the dark 503 state exists for tests only).
		AppReminders:  remindersStore,
		RemindersLoop: remindersLoop,
		// The operator reminders routes: the store, the hub's known-apps union and the destination registry.
		AdminReminders:       remindersStore,
		ReminderAppLookup:    knownApps{bindings: appIdentityService, registry: personRegistry},
		ReminderDestinations: registryService,
		WatchdogReports:      watchdogreport.NewPGStore(pool),
		WatchdogReportToken:  resolveWatchdogReportToken(secretenv.Resolve, logger),
	}).Handler()

	listenAddress := envOrDefault("LISTEN_ADDRESS", defaultListenAddress)
	listener, listenErr := net.Listen("tcp", listenAddress)
	if listenErr != nil {
		return fmt.Errorf("listen on %s: %w", listenAddress, listenErr)
	}

	runners := []func(context.Context){
		worker.Run,
		func(backgroundCtx context.Context) {
			dispatch.RunSweeper(backgroundCtx, withReminderPurge(hold.applyToSweeper(dispatch.SweeperConfig{
				Expirer:   messageStore,
				Retention: retention,
				Interval:  dispatch.DefaultSweepInterval,
				Logger:    logger,
			}), remindersStore))
		},
		func(backgroundCtx context.Context) {
			dispatch.RunReleaser(backgroundCtx, dispatch.ReleaserConfig{
				Releaser: messageStore,
				Interval: dispatch.DefaultReleaseInterval,
				Wake:     worker.Wake,
				Logger:   logger,
			})
		},
		// The held releaser runs whatever DELIVERY_HOLD_UNROUTED is set to, so turning the flag off
		// never strands already-held messages.
		func(backgroundCtx context.Context) {
			dispatch.RunReleaser(backgroundCtx, dispatch.ReleaserConfig{
				Kind:     "held",
				Releaser: dispatch.ReleaserFunc(messageService.ReleaseHeld),
				Interval: dispatch.DefaultHeldReleaseInterval,
				Wake:     worker.Wake,
				Logger:   logger,
			})
		},
		// Parked deliveries: the backstop release (wakes the worker) and the 7-day expiry (nothing to wake).
		func(backgroundCtx context.Context) {
			dispatch.RunReleaser(backgroundCtx, parkedReleaseConfig(messageStore, worker.Wake, logger))
		},
		func(backgroundCtx context.Context) {
			dispatch.RunReleaser(backgroundCtx, parkedExpiryConfig(messageStore, logger))
		},
		func(backgroundCtx context.Context) {
			heartbeat.RunChecker(backgroundCtx, heartbeat.CheckerConfig{
				Service:   heartbeatService,
				Interval:  heartbeatCheckInterval,
				Logger:    logger,
				Freshness: heartbeatFreshness,
			})
		},
		prober.run,
		// The OIDC replay cleanup loop hosts the identity-table sweeps and the publisher mint-attempt
		// sweep: different tables on different criteria than the message retention sweeper above.
		func(backgroundCtx context.Context) {
			appidentity.RunReplayCleanup(backgroundCtx, appidentity.ReplayCleanupConfig{
				Store:           appIdentityStore,
				RejectedStore:   appIdentityStore,
				PendingStore:    appIdentityStore,
				PendingTTL:      oidcConfig.PendingRequestTTL,
				MintStore:       publisherStore,
				MintWindow:      publisher.MintRateWindow,
				ResetStore:      resetWired.sweeper,
				ResetWindow:     resetWired.window,
				BroadcastStore:  broadcastWired.sweeper,
				BroadcastWindow: broadcastWired.window,
				Interval:        appidentity.DefaultReplayCleanupInterval,
				Logger:          logger,
			})
		},
	}
	if remindersWired != nil {
		runners = append(runners, remindersWired.run)
	}
	background := startBackground(ctx, runners...)

	logger.Info("delivery-api listening", "address", listener.Addr().String())
	serveErr := serve(ctx, logger, listener, handler, shutdownTimeout)
	// Stop the worker, sweeper, releaser, heartbeat checker and OIDC replay cleanup whether serve returned on cancellation or on a listener failure, and wait
	// for them before the deferred pool.Close so an in-flight attempt can still record its outcome.
	background.stop(logger, backgroundStopTimeout)
	return serveErr
}

// proberWiring bundles the HTTP-probe prober's own freshness tracker (it backs /readyz separately from the
// checker's) with its configuration and background runner, so runServe wires both from one place.
type proberWiring struct {
	freshness *heartbeat.Freshness
	config    heartbeat.ProberConfig
	run       func(context.Context)
}

// remindersWiring bundles the reminders loop's own freshness tracker (it backs the /readyz reminders entry)
// with its background runner.
type remindersWiring struct {
	freshness *heartbeat.Freshness
	config    engine.Config
	run       func(context.Context)
}

// newRemindersWiring returns nil when the loop is off, so nothing is started and /readyz has no reminders
// entry. When on it builds a fresh tracker with the engine's stale limit and a runner that ticks every tick.
func newRemindersWiring(
	enabled bool, tick time.Duration, store reminders.Store, messages engine.Messages,
	destinations engine.Destinations, personals engine.PersonalDestinations, logger *slog.Logger,
) *remindersWiring {
	if !enabled {
		return nil
	}
	freshness := heartbeat.NewFreshness(time.Now, engine.FreshnessLimit)
	config := engine.Config{
		Store:        store,
		Messages:     messages,
		Destinations: destinations,
		Personal:     personals,
		Interval:     tick,
		Logger:       logger,
		Freshness:    freshness,
	}
	return &remindersWiring{
		freshness: freshness,
		config:    config,
		run: func(backgroundCtx context.Context) {
			engine.Run(backgroundCtx, config)
		},
	}
}

// resetWiring ties one reset-attempt store to both of its consumers: the reset-password door limit and the
// cleanup sweep, with the window the limit counts over.
type resetWiring struct {
	limiter httpapi.ResetLimiter
	sweeper appidentity.ResetAttemptSweeper
	window  time.Duration
}

// parkedStore is the slice of the message store the parked-delivery loops call.
type parkedStore interface {
	ReleaseParked(ctx context.Context, now time.Time, limit int) (int64, error)
	ExpireParked(ctx context.Context, now time.Time, limit int) (int64, error)
}

// parkedReleaseConfig is the backstop loop that releases parked deliveries whose destination is already
// filled and enabled (after a crash or a direct write); it wakes the worker.
func parkedReleaseConfig(store parkedStore, wake func(), logger *slog.Logger) dispatch.ReleaserConfig {
	return dispatch.ReleaserConfig{
		Kind:     "parked",
		Releaser: dispatch.ReleaserFunc(store.ReleaseParked),
		Interval: dispatch.DefaultHeldReleaseInterval,
		Wake:     wake,
		Logger:   logger,
	}
}

// parkedExpiryConfig is the loop that dead-letters parked deliveries past their 7 days; it has nothing to
// wake because it only writes dead rows.
func parkedExpiryConfig(store parkedStore, logger *slog.Logger) dispatch.ReleaserConfig {
	return dispatch.ReleaserConfig{
		Kind:     "parked-expiry",
		Releaser: dispatch.ReleaserFunc(store.ExpireParked),
		Interval: dispatch.DefaultHeldReleaseInterval,
		Logger:   logger,
	}
}

// newResetWiring hands the same store to the route's limiter and to the sweeper, so the sweep never prunes a
// window shorter than the one the limit counts over.
func newResetWiring(store *resetlimit.PGStore) resetWiring {
	return resetWiring{limiter: store, sweeper: store, window: resetlimit.Window}
}

// broadcastWiring ties one broadcast counter to both of its consumers: the per-app broadcast cap and the
// cleanup sweep, with the window the cap counts over.
type broadcastWiring struct {
	limiter message.BroadcastLimiter
	sweeper appidentity.BroadcastSweeper
	window  time.Duration
}

// newBroadcastWiring hands the same store to the limiter and to the sweeper, so the sweep never prunes a
// window shorter than the one the cap counts over.
func newBroadcastWiring(store *broadcastlimit.PGStore) broadcastWiring {
	return broadcastWiring{limiter: store, sweeper: store, window: broadcastlimit.Window}
}

// newProberWiring builds the prober configuration with the production interval and concurrency and a fresh
// freshness tracker.
func newProberWiring(
	store heartbeat.ProbeStore,
	holdOffUntil func() time.Time,
	client *http.Client,
	sealer *seal.Sealer,
	accessHosts heartbeat.AccessHostLookup,
	logger *slog.Logger,
) proberWiring {
	freshness := heartbeat.NewFreshness(time.Now, heartbeat.CheckerStaleAfter)
	config := heartbeat.ProberConfig{
		Store:        store,
		HoldOffUntil: holdOffUntil,
		Client:       client,
		Sealer:       sealer,
		AccessHosts:  accessHosts,
		Interval:     heartbeat.DefaultProberInterval,
		Concurrency:  heartbeat.DefaultProberConcurrency,
		Logger:       logger,
		Freshness:    freshness,
	}
	return proberWiring{
		freshness: freshness,
		config:    config,
		run: func(backgroundCtx context.Context) {
			heartbeat.RunProber(backgroundCtx, config)
		},
	}
}

// backgroundTasks tracks goroutines started by startBackground so they can be canceled and awaited together.
type backgroundTasks struct {
	cancel context.CancelFunc
	group  sync.WaitGroup
}

// startBackground runs every function in its own goroutine with a context derived from ctx, so canceling
// ctx (a signal) or calling stop cancels them all. The WaitGroup Add happens here, before each goroutine
// launches: adding inside the goroutine would race with stop's Wait.
func startBackground(ctx context.Context, runners ...func(context.Context)) *backgroundTasks {
	backgroundCtx, cancel := context.WithCancel(ctx)
	started := &backgroundTasks{cancel: cancel}
	for _, runner := range runners {
		started.group.Add(1)
		go func() {
			defer started.group.Done()
			runner(backgroundCtx)
		}()
	}
	return started
}

// stop cancels the background context and waits up to timeout for every goroutine to return, logging an
// error instead of blocking forever when one does not. Calling it more than once is safe.
func (started *backgroundTasks) stop(logger *slog.Logger, timeout time.Duration) {
	started.cancel()

	stopped := make(chan struct{})
	go func() {
		started.group.Wait()
		close(stopped)
	}()

	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case <-stopped:
	case <-timer.C:
		logger.Error("background workers did not stop in time", "timeout", timeout.String())
	}
}

// supportedTypeSet adapts the supported-types map to personal.TypeSupport.
type supportedTypeSet map[string]bool

// Supports reports whether the destination type's sink is wired.
func (set supportedTypeSet) Supports(destinationType string) bool { return set[destinationType] }

// loadVAPIDKeys resolves the optional Web Push VAPID key and contact and logs one startup line. Every
// failure returns an untyped nil interface (never a typed nil pointer, which would pass a != nil gate) so
// web push stays off and the hub still starts. No log line carries the key or the subject.
func loadVAPIDKeys(resolve func(string) (string, error), logger *slog.Logger) webpush.VAPIDKeys {
	privateKey, keyErr := resolve(vapidPrivateKeyEnv)
	subject, subjectErr := resolve(vapidSubjectEnv)
	if keyErr != nil || subjectErr != nil {
		logger.Error("webpush", "state", "disabled", "reason", "read_error")
		return nil
	}
	switch {
	case privateKey == "" && subject == "":
		logger.Info("webpush", "state", "disabled", "reason", "unset")
		return nil
	case privateKey == "":
		logger.Warn("webpush", "state", "disabled", "reason", "incomplete", "missing", vapidPrivateKeyEnv)
		return nil
	case subject == "":
		logger.Warn("webpush", "state", "disabled", "reason", "incomplete", "missing", vapidSubjectEnv)
		return nil
	}
	keys, newErr := webpush.NewVAPIDKeys(privateKey, subject)
	if newErr != nil {
		reason := "invalid_key"
		if errors.Is(newErr, webpush.ErrInvalidVAPIDSubject) {
			reason = "invalid_subject"
		}
		logger.Error("webpush", "state", "disabled", "reason", reason)
		return nil
	}
	logger.Info("webpush", "state", "enabled")
	return keys
}

// webPushKeyAdapter serves the loaded VAPID public key to the webpush-key endpoint.
type webPushKeyAdapter struct {
	publicKey string
}

// PublicKey returns the base64url (unpadded) public point and true.
func (adapter webPushKeyAdapter) PublicKey() (string, bool) { return adapter.publicKey, true }

// webPushPublicKeyFrom returns an untyped nil interface when keys is nil (never a typed nil adapter), so
// the endpoint answers the disabled body.
func webPushPublicKeyFrom(keys webpush.VAPIDKeys) httpapi.WebPushPublicKey {
	if keys == nil {
		return nil
	}
	return webPushKeyAdapter{publicKey: base64.RawURLEncoding.EncodeToString(keys.PublicKeyBytes())}
}

// loadFingerprintKey resolves the URL fingerprint key and refuses one equal to
// the master key or the previous master key. Only serve calls it.
func loadFingerprintKey(resolve func(string) (string, error)) (urlfingerprint.Key, error) {
	forbidden := make([][]byte, 0, 2)
	for _, name := range []string{seal.EnvMasterKey, seal.EnvMasterKeyPrevious} {
		value, resolveErr := resolve(name)
		if resolveErr != nil {
			return urlfingerprint.Key{}, fmt.Errorf("resolve %s: %w", name, resolveErr)
		}
		if value == "" {
			continue
		}
		decoded, parseErr := seal.ParseHexKey(value)
		if parseErr != nil {
			// Fail closed; never include the value in the error.
			return urlfingerprint.Key{}, fmt.Errorf("%s is not a valid hex key", name)
		}
		forbidden = append(forbidden, decoded)
	}
	return urlfingerprint.FromEnv(resolve, forbidden...)
}

// runMigrate applies the embedded migrations and returns the error, so the
// process exit code reflects a failed migration.
func runMigrate(ctx context.Context, logger *slog.Logger) error {
	pool, loaded, openErr := openDatabase(ctx)
	if openErr != nil {
		return openErr
	}
	defer pool.Close()

	applied, runErr := migrate.Run(ctx, migrate.NewPGStore(pool), loaded, logger)
	if runErr != nil {
		return runErr
	}
	logger.Info("migrations complete", "applied", applied, "schema_version", migrate.ExpectedVersion(loaded))
	return nil
}

// runRotateKeys re-seals every stored secret under the new master key. The keys
// are resolved before the database is opened, so a missing or bad key fails
// without any database work.
func runRotateKeys(ctx context.Context, logger *slog.Logger) error {
	sealer, sealErr := seal.FromEnv(secretenv.Resolve)
	if sealErr != nil {
		return sealErr
	}
	if !sealer.HasPrevious() {
		return errors.New("rotate-keys requires " + seal.EnvMasterKeyPrevious + " (the old key)")
	}

	pool, _, openErr := openDatabase(ctx)
	if openErr != nil {
		return openErr
	}
	defer pool.Close()

	return rotateKeysOn(ctx, logger, pool, sealer)
}

// rotateKeysOn runs the rotation against an already-open pool; the returned error
// (including keyrotation.ErrIncomplete) is the process exit status. It is split
// out so tests can point the subcommand at an isolated pool.
func rotateKeysOn(ctx context.Context, logger *slog.Logger, pool *pgxpool.Pool, sealer *seal.Sealer) error {
	_, rotateErr := keyrotation.Rotate(ctx, pool, keyrotation.Options{Sealer: sealer, Logger: logger})
	return rotateErr
}

// runVerifyKeys checks, read-only, that every stored secret opens under the
// current master key alone. A previous key may be set but is never used.
func runVerifyKeys(ctx context.Context, logger *slog.Logger) error {
	sealer, sealErr := seal.FromEnv(secretenv.Resolve)
	if sealErr != nil {
		return sealErr
	}

	pool, _, openErr := openDatabase(ctx)
	if openErr != nil {
		return openErr
	}
	defer pool.Close()

	return verifyKeysOn(ctx, logger, pool, sealer)
}

// verifyKeysOn runs the verification against an already-open pool; see rotateKeysOn.
func verifyKeysOn(ctx context.Context, logger *slog.Logger, pool *pgxpool.Pool, sealer *seal.Sealer) error {
	_, verifyErr := keyrotation.Verify(ctx, pool, sealer, logger)
	return verifyErr
}

// serve serves handler on listener until it fails or ctx is canceled. On
// cancellation it shuts the server down gracefully, giving in-flight requests
// up to shutdownTimeout to finish, and returns nil on a clean shutdown or the
// Shutdown error (wrapping context.DeadlineExceeded on a timeout) otherwise.
// The listener and timeout are injected so the function is testable without
// binding LISTEN_ADDRESS or waiting out the production timeout.
func serve(
	ctx context.Context,
	logger *slog.Logger,
	listener net.Listener,
	handler http.Handler,
	shutdownTimeout time.Duration,
) error {
	httpServer := &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: readHeaderTimeout,
		IdleTimeout:       idleTimeout,
	}

	// Buffered so the Serve goroutine can always deliver its final result,
	// even after the ctx.Done() branch has already returned.
	serveErr := make(chan error, 1)
	go func() {
		serveErr <- httpServer.Serve(listener)
	}()

	select {
	case <-ctx.Done():
		logger.Info("shutting down", "timeout", shutdownTimeout.String())
		// Rooted in Background, not ctx: ctx is already canceled, and a
		// context derived from it would give Shutdown no grace period.
		shutdownCtx, cancelShutdown := context.WithTimeout(context.Background(), shutdownTimeout)
		defer cancelShutdown()
		shutdownErr := httpServer.Shutdown(shutdownCtx)
		if shutdownErr != nil {
			// Shutdown gave up waiting (e.g. the grace period elapsed) but
			// leaves lingering connections open; force-drop them so none
			// outlive serve. The Shutdown error is still returned unchanged.
			_ = httpServer.Close()
		}
		return shutdownErr
	case serveResultErr := <-serveErr:
		// Serve stopped on its own, independent of ctx, so there is nothing
		// to shut down.
		if errors.Is(serveResultErr, http.ErrServerClosed) {
			return nil
		}
		return serveResultErr
	}
}
