//go:build integration

package dispatch_test

// In-process end-to-end tests of the delivery pipeline on real Postgres: the real
// registry.Service (with sealed secrets), message.Service and PGStore, the real
// dispatch.Worker and the real sink.WebhookSink over transport.New, talking to an
// httptest TLS receiver. Only the clock, the jitter source and (except in the
// guard test) the address policy are swapped, so every state transition in the
// plan is exercised for real rather than through fakes.

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/appidentity"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/dispatch"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/httpapi"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/message"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/personhash"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/pgtest"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/provisionclient"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/publisher"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/seal"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/sink"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/transport"
)

const (
	pipelineAppID           = "u4i"
	pipelineChannel         = "alerts"
	pipelineDestination     = "pipeline_hook"
	pipelineSigningSecret   = "pipeline-signing-secret-0123456789abcdef"
	pipelineTestTimeout     = 60 * time.Second
	pipelineWaitTimeout     = 15 * time.Second
	pipelinePollInterval    = 25 * time.Millisecond
	pipelineWorkerPoll      = 20 * time.Millisecond
	pipelineQuietPeriod     = 300 * time.Millisecond
	pipelineClockAdvance    = time.Minute
	pipelineGoneDisableText = "destination reported gone (410 or equivalent)"
)

// shiftedClock is the worker's clock: real time plus an offset a test advances to
// make a backed-off retry due without waiting.
type shiftedClock struct {
	offset atomic.Int64
}

func (clock *shiftedClock) Now() time.Time {
	return time.Now().Add(time.Duration(clock.offset.Load()))
}

func (clock *shiftedClock) Advance(duration time.Duration) {
	clock.offset.Add(int64(duration))
}

// receivedRequest is one request the receiver saw.
type receivedRequest struct {
	method string
	path   string
	header http.Header
	body   []byte
}

// receiver is a TLS webhook endpoint whose response status is chosen per request
// number (1-based) by respond.
type receiver struct {
	server   *httptest.Server
	mutex    sync.Mutex
	requests []receivedRequest
	respond  func(requestNumber int) int
}

func newReceiver(testInstance *testing.T, respond func(requestNumber int) int) *receiver {
	testInstance.Helper()
	webhook := &receiver{respond: respond}
	webhook.server = httptest.NewTLSServer(http.HandlerFunc(func(responseWriter http.ResponseWriter, request *http.Request) {
		body, readErr := io.ReadAll(request.Body)
		if readErr != nil {
			testInstance.Errorf("receiver: reading request body: %v", readErr)
		}
		webhook.mutex.Lock()
		webhook.requests = append(webhook.requests, receivedRequest{
			method: request.Method, path: request.URL.Path, header: request.Header.Clone(), body: body,
		})
		requestNumber := len(webhook.requests)
		respond := webhook.respond
		webhook.mutex.Unlock()
		responseWriter.WriteHeader(respond(requestNumber))
	}))
	testInstance.Cleanup(webhook.server.Close)
	return webhook
}

func (webhook *receiver) received() []receivedRequest {
	webhook.mutex.Lock()
	defer webhook.mutex.Unlock()
	return append([]receivedRequest(nil), webhook.requests...)
}

// trustedConfig returns a transport config that trusts the receiver's certificate
// and allows its loopback address. Only tests may build one.
func (webhook *receiver) trustedConfig() transport.Config {
	roots := x509.NewCertPool()
	roots.AddCert(webhook.server.Certificate())
	return transport.Config{
		AllowAddr: func(netip.Addr) bool { return true },
		TLSConfig: &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12},
	}
}

// pipeline is a running worker over an isolated, fully migrated schema with one
// webhook destination and a route to it.
type pipeline struct {
	ctx             context.Context
	registryService *registry.Service
	messages        *message.Service
	store           *message.PGStore
	receiver        *receiver
	worker          *dispatch.Worker
	clock           *shiftedClock
	appID           string // the app waitForDelivery reads messages under
	pool            *pgxpool.Pool
}

// startPipeline wires the real stack and starts the worker. guarded true uses the
// production transport (zero Config), so the SSRF guard applies to the receiver's
// loopback address; false uses receiver.trustedConfig.
func startPipeline(testInstance *testing.T, respond func(requestNumber int) int, guarded bool) *pipeline {
	testInstance.Helper()
	return startPipelineHolding(testInstance, respond, guarded, false)
}

// startPipelineHolding is startPipeline with the message service's hold setting
// (the DELIVERY_HOLD_UNROUTED setting, off in a hand-built config) chosen by holdUnrouted.
func startPipelineHolding(
	testInstance *testing.T, respond func(requestNumber int) int, guarded, holdUnrouted bool,
) *pipeline {
	testInstance.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), pipelineTestTimeout)
	testInstance.Cleanup(cancel)
	pool := pgtest.IsolatedPool(ctx, testInstance)
	logger := slog.New(slog.DiscardHandler)

	sealer, sealErr := seal.New([]byte("0123456789abcdef0123456789abcdef"))
	if sealErr != nil {
		testInstance.Fatalf("seal.New: %v", sealErr)
	}
	registryService := registry.NewService(registry.NewPGStore(pool), sealer, logger)
	store := message.NewPGStore(pool)
	webhook := newReceiver(testInstance, respond)

	transportConfig := webhook.trustedConfig()
	if guarded {
		transportConfig = transport.Config{}
	}
	clock := &shiftedClock{}
	worker := dispatch.NewWorker(dispatch.WorkerConfig{
		Queue:        store,
		Resolver:     registryService,
		Sinks:        map[string]sink.Sink{registry.TypeWebhook: sink.NewWebhookSink(transport.New(transportConfig))},
		Logger:       logger,
		Concurrency:  2,
		PollInterval: pipelineWorkerPoll,
		Now:          clock.Now,
		Random:       func() float64 { return 0 },
	})
	messageService := message.NewService(message.ServiceConfig{
		Store:          store,
		Resolver:       registryService,
		SupportedTypes: map[string]bool{registry.TypeWebhook: true},
		Wake:           worker.Wake,
		Logger:         logger,
		HoldUnrouted:   holdUnrouted,
	})

	if _, createErr := registryService.CreateDestination(ctx, registry.DestinationInput{
		Name: pipelineDestination,
		Type: registry.TypeWebhook,
		Secrets: map[string]string{
			"url":            webhook.server.URL + "/hook",
			"signing_secret": pipelineSigningSecret,
		},
	}); createErr != nil {
		testInstance.Fatalf("create destination: %v", createErr)
	}
	if _, routeErr := registryService.CreateRoute(ctx, registry.RouteInput{
		AppPattern: "*", ChannelPattern: pipelineChannel, Destinations: []string{pipelineDestination},
	}); routeErr != nil {
		testInstance.Fatalf("create route: %v", routeErr)
	}

	workerCtx, stopWorker := context.WithCancel(ctx)
	workerDone := make(chan struct{})
	go func() {
		defer close(workerDone)
		worker.Run(workerCtx)
	}()
	// Registered after the pool's cleanup, so (LIFO) the worker stops before the pool closes.
	testInstance.Cleanup(func() {
		stopWorker()
		select {
		case <-workerDone:
		case <-time.After(pipelineWaitTimeout):
			testInstance.Error("worker did not stop")
		}
	})

	return &pipeline{
		ctx: ctx, registryService: registryService, messages: messageService, store: store,
		receiver: webhook, worker: worker, clock: clock, appID: pipelineAppID, pool: pool,
	}
}

// submit queues one message through the real service.
func (live *pipeline) submit(testInstance *testing.T, idempotencyKey string) message.StoredMessage {
	testInstance.Helper()
	stored, outcome, submitErr := live.messages.Submit(live.ctx, message.Envelope{
		AppID:          pipelineAppID,
		Channel:        pipelineChannel,
		IdempotencyKey: idempotencyKey,
		Critical:       true,
		Payload:        json.RawMessage(`{"order":42}`),
		Display:        &message.Display{Title: "Hello", Priority: "high"},
	})
	if submitErr != nil || outcome.Duplicate {
		testInstance.Fatalf("Submit = (outcome %+v, %v), want a new message", outcome, submitErr)
	}
	if len(stored.Deliveries) != 1 {
		testInstance.Fatalf("Submit queued %d deliveries, want 1", len(stored.Deliveries))
	}
	return stored
}

// waitForDelivery polls the message until its single delivery satisfies condition
// and returns that delivery.
func (live *pipeline) waitForDelivery(
	testInstance *testing.T, messageID, description string, condition func(message.Delivery) bool,
) message.Delivery {
	testInstance.Helper()
	deadline := time.Now().Add(pipelineWaitTimeout)
	var last message.Delivery
	for time.Now().Before(deadline) {
		stored, getErr := live.messages.Get(live.ctx, live.appID, messageID)
		if getErr != nil {
			testInstance.Fatalf("Get message: %v", getErr)
		}
		if len(stored.Deliveries) == 1 {
			last = stored.Deliveries[0]
			if condition(last) {
				return last
			}
		}
		time.Sleep(pipelinePollInterval)
	}
	testInstance.Fatalf("timed out waiting for %s; last delivery = %+v", description, last)
	return last
}

func stateIs(state string) func(message.Delivery) bool {
	return func(delivery message.Delivery) bool { return delivery.State == state }
}

func pendingAfterAttempts(count int) func(message.Delivery) bool {
	return func(delivery message.Delivery) bool {
		return delivery.State == message.StatePending && delivery.AttemptCount == count
	}
}

func deliveredAfterAttempts(count int) func(message.Delivery) bool {
	return func(delivery message.Delivery) bool {
		return delivery.State == message.StateDelivered && delivery.AttemptCount == count
	}
}

func deadAfterAttempts(count int) func(message.Delivery) bool {
	return func(delivery message.Delivery) bool {
		return delivery.State == message.StateDead && delivery.AttemptCount == count
	}
}

func (live *pipeline) attempts(testInstance *testing.T, deliveryID int64) []message.Attempt {
	testInstance.Helper()
	attempts, listErr := live.messages.ListAttempts(live.ctx, deliveryID)
	if listErr != nil {
		testInstance.Fatalf("ListAttempts: %v", listErr)
	}
	return attempts
}

// requireAttemptOutcomes checks the delivery log's outcomes and status codes in
// order, and that attempt numbers are 1..n.
func requireAttemptOutcomes(testInstance *testing.T, attempts []message.Attempt, wantOutcomes []string, wantStatuses []int) {
	testInstance.Helper()
	if len(attempts) != len(wantOutcomes) {
		testInstance.Fatalf("attempts = %d, want %d", len(attempts), len(wantOutcomes))
	}
	for index, attempt := range attempts {
		if attempt.AttemptNumber != index+1 {
			testInstance.Fatalf("attempt %d number = %d, want %d", index, attempt.AttemptNumber, index+1)
		}
		if attempt.Outcome != wantOutcomes[index] {
			testInstance.Fatalf("attempt %d outcome = %q, want %q", index, attempt.Outcome, wantOutcomes[index])
		}
		if attempt.StatusCode == nil || *attempt.StatusCode != wantStatuses[index] {
			testInstance.Fatalf("attempt %d status = %v, want %d", index, attempt.StatusCode, wantStatuses[index])
		}
	}
}

// expectedSignature recomputes the webhook signature the receiver must see.
func expectedSignature(secret, timestamp string, body []byte) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(timestamp))
	mac.Write([]byte("."))
	mac.Write(body)
	return "v1=" + hex.EncodeToString(mac.Sum(nil))
}

func TestPipelineDeliversASignedWebhook(testInstance *testing.T) {
	live := startPipeline(testInstance, func(int) int { return http.StatusOK }, false)
	stored := live.submit(testInstance, "deliver-1")

	delivery := live.waitForDelivery(testInstance, stored.ID, "delivered", deliveredAfterAttempts(1))

	requests := live.receiver.received()
	if len(requests) != 1 {
		testInstance.Fatalf("receiver saw %d requests, want 1", len(requests))
	}
	request := requests[0]
	if request.method != http.MethodPost || request.path != "/hook" {
		testInstance.Fatalf("request = %s %s, want POST /hook", request.method, request.path)
	}
	wantHeaders := map[string]string{
		"Content-Type":               "application/json",
		"User-Agent":                 "4irl-delivery/1",
		"X-Delivery-Message-Id":      stored.ID,
		"X-Delivery-Idempotency-Key": "deliver-1",
	}
	for name, want := range wantHeaders {
		if got := request.header.Get(name); got != want {
			testInstance.Fatalf("header %s = %q, want %q", name, got, want)
		}
	}
	timestamp := request.header.Get("X-Delivery-Timestamp")
	if _, parseErr := strconv.ParseInt(timestamp, 10, 64); parseErr != nil {
		testInstance.Fatalf("X-Delivery-Timestamp = %q, want unix seconds", timestamp)
	}
	if got, want := request.header.Get("X-Delivery-Signature"), expectedSignature(pipelineSigningSecret, timestamp, request.body); got != want {
		testInstance.Fatalf("X-Delivery-Signature = %q, want %q (HMAC over timestamp.body with the destination secret)", got, want)
	}

	var body struct {
		MessageID      string          `json:"message_id"`
		AppID          string          `json:"app_id"`
		Channel        string          `json:"channel"`
		IdempotencyKey string          `json:"idempotency_key"`
		Critical       bool            `json:"critical"`
		Payload        json.RawMessage `json:"payload"`
		Display        message.Display `json:"display"`
	}
	if decodeErr := json.Unmarshal(request.body, &body); decodeErr != nil {
		testInstance.Fatalf("decoding webhook body %q: %v", request.body, decodeErr)
	}
	if body.MessageID != stored.ID || body.AppID != pipelineAppID || body.Channel != pipelineChannel ||
		body.IdempotencyKey != "deliver-1" || !body.Critical || string(body.Payload) != `{"order":42}` ||
		body.Display.Title != "Hello" || body.Display.Priority != "high" {
		testInstance.Fatalf("webhook body = %+v, want the submitted envelope", body)
	}

	requireAttemptOutcomes(testInstance, live.attempts(testInstance, delivery.ID),
		[]string{message.OutcomeSuccess}, []int{http.StatusOK})
}

func TestPipelineRetriesAfterA503ThenDelivers(testInstance *testing.T) {
	live := startPipeline(testInstance, func(requestNumber int) int {
		if requestNumber == 1 {
			return http.StatusServiceUnavailable
		}
		return http.StatusOK
	}, false)
	stored := live.submit(testInstance, "retry-1")

	pending := live.waitForDelivery(testInstance, stored.ID, "one failed attempt", pendingAfterAttempts(1))
	if pending.LastStatusCode == nil || *pending.LastStatusCode != http.StatusServiceUnavailable {
		testInstance.Fatalf("last status after the first attempt = %v, want 503", pending.LastStatusCode)
	}
	if !pending.NextAttemptAt.After(live.clock.Now()) {
		testInstance.Fatalf("next_attempt_at = %s, want it in the future (backoff)", pending.NextAttemptAt)
	}

	// The retry is backed off, so it must not be sent before the clock passes next_attempt_at.
	time.Sleep(pipelineQuietPeriod)
	if got := len(live.receiver.received()); got != 1 {
		testInstance.Fatalf("receiver saw %d requests before the backoff elapsed, want 1", got)
	}

	live.clock.Advance(pipelineClockAdvance)
	live.worker.Wake()
	delivery := live.waitForDelivery(testInstance, stored.ID, "delivered after the retry", deliveredAfterAttempts(2))

	requests := live.receiver.received()
	if len(requests) != 2 {
		testInstance.Fatalf("receiver saw %d requests, want 2", len(requests))
	}
	for index, request := range requests {
		if got := request.header.Get("X-Delivery-Message-Id"); got != stored.ID {
			testInstance.Fatalf("request %d message id = %q, want %q", index, got, stored.ID)
		}
		if got := request.header.Get("X-Delivery-Idempotency-Key"); got != "retry-1" {
			testInstance.Fatalf("request %d idempotency key = %q, want retry-1 (receivers dedupe on it)", index, got)
		}
	}
	requireAttemptOutcomes(testInstance, live.attempts(testInstance, delivery.ID),
		[]string{message.OutcomeRetryable, message.OutcomeSuccess}, []int{http.StatusServiceUnavailable, http.StatusOK})
}

func TestPipelineGoneDeadLettersAndDisablesTheDestination(testInstance *testing.T) {
	live := startPipeline(testInstance, func(int) int { return http.StatusGone }, false)
	stored := live.submit(testInstance, "gone-1")

	delivery := live.waitForDelivery(testInstance, stored.ID, "dead after a 410", deadAfterAttempts(1))
	if delivery.DeadReason == nil || *delivery.DeadReason != message.DeadReasonGone {
		testInstance.Fatalf("dead_reason = %v, want %q", delivery.DeadReason, message.DeadReasonGone)
	}

	// The disable runs just after the attempt is recorded, so poll for it.
	deadline := time.Now().Add(pipelineWaitTimeout)
	for {
		view, getErr := live.registryService.GetDestination(live.ctx, pipelineDestination)
		if getErr != nil {
			testInstance.Fatalf("GetDestination: %v", getErr)
		}
		if !view.Enabled {
			if view.DisabledReason == nil || *view.DisabledReason != pipelineGoneDisableText {
				testInstance.Fatalf("disabled_reason = %v, want %q", view.DisabledReason, pipelineGoneDisableText)
			}
			break
		}
		if time.Now().After(deadline) {
			testInstance.Fatal("destination was not disabled after a 410")
		}
		time.Sleep(pipelinePollInterval)
	}
	requireAttemptOutcomes(testInstance, live.attempts(testInstance, delivery.ID),
		[]string{message.OutcomeGone}, []int{http.StatusGone})
}

func TestPipelineReplayOfADeadDeliveryGoesBackToTheReceiver(testInstance *testing.T) {
	live := startPipeline(testInstance, func(requestNumber int) int {
		if requestNumber == 1 {
			return http.StatusBadRequest
		}
		return http.StatusOK
	}, false)
	stored := live.submit(testInstance, "replay-1")

	dead := live.waitForDelivery(testInstance, stored.ID, "dead after a 400", deadAfterAttempts(1))
	if dead.DeadReason == nil || *dead.DeadReason != message.DeadReasonTerminalStatus {
		testInstance.Fatalf("dead_reason = %v, want %q", dead.DeadReason, message.DeadReasonTerminalStatus)
	}
	if got := len(live.receiver.received()); got != 1 {
		testInstance.Fatalf("receiver saw %d requests for a terminal failure, want 1 (no retry)", got)
	}

	replayed, replayErr := live.messages.Replay(live.ctx, dead.ID)
	if replayErr != nil {
		testInstance.Fatalf("Replay: %v", replayErr)
	}
	if replayed.State != message.StatePending || replayed.AttemptCount != 1 {
		testInstance.Fatalf("replayed = %+v, want pending with the cumulative attempt count kept", replayed)
	}

	delivery := live.waitForDelivery(testInstance, stored.ID, "delivered after the replay", deliveredAfterAttempts(2))
	if got := len(live.receiver.received()); got != 2 {
		testInstance.Fatalf("receiver saw %d requests, want 2 (original + replay)", got)
	}
	requireAttemptOutcomes(testInstance, live.attempts(testInstance, delivery.ID),
		[]string{message.OutcomeTerminal, message.OutcomeSuccess}, []int{http.StatusBadRequest, http.StatusOK})
}

// TestPipelineDefaultTransportBlocksALoopbackReceiver runs the production
// transport (no test knobs) against a receiver on loopback: the SSRF guard must
// refuse the dial, the delivery must dead-letter as blocked_address, and the
// receiver must never see a request.
func TestPipelineDefaultTransportBlocksALoopbackReceiver(testInstance *testing.T) {
	live := startPipeline(testInstance, func(int) int { return http.StatusOK }, true)
	stored := live.submit(testInstance, "blocked-1")

	delivery := live.waitForDelivery(testInstance, stored.ID, "dead after the guard refused", deadAfterAttempts(1))
	if delivery.DeadReason == nil || *delivery.DeadReason != message.DeadReasonBlockedAddress {
		testInstance.Fatalf("dead_reason = %v, want %q", delivery.DeadReason, message.DeadReasonBlockedAddress)
	}
	if got := len(live.receiver.received()); got != 0 {
		testInstance.Fatalf("receiver saw %d requests, want 0 (the guard must refuse before any bytes are sent)", got)
	}

	attempts := live.attempts(testInstance, delivery.ID)
	if len(attempts) != 1 || attempts[0].Outcome != message.OutcomeBlocked || attempts[0].StatusCode != nil ||
		attempts[0].ResponseSnippet != nil {
		testInstance.Fatalf("attempts = %+v, want one blocked attempt with no status and no snippet", attempts)
	}
}

const (
	recipientAppID = "pipeapp"
	// recipientMintedToken has the shape provisioning-api mints: "tk_" + 29 lowercase alphanumerics.
	recipientMintedToken = "tk_abcdefghijklmnopqrstuvwxyz012"
	recipientEmail       = "Alice@Example.com"
)

// pipelineBound is a permissive publisher.BindingChecker: every app is bound.
type pipelineBound struct{}

func (pipelineBound) HasBinding(context.Context, string) (bool, error) { return true, nil }

// pipelineMinter is a publisher.Minter that returns a fixed grant.
type pipelineMinter struct{}

func (pipelineMinter) MintPublisher(_ context.Context, appID string, _ bool) (provisionclient.PublisherGrant, error) {
	return provisionclient.PublisherGrant{
		AppID: appID, PublisherUserID: "app-" + appID, TopicPattern: appID + "-*", Token: recipientMintedToken,
	}, nil
}

// TestPipelineDeliversARecipientMessageToTheNtfyTopic runs a to.recipient email
// through the real message.Service, worker and NtfySink: the service stores only
// the person hash and queues the synthetic ntfy delivery, and the worker publishes
// to {app_id}-{hash}-{channel} with the app's minted publisher token.
func TestPipelineDeliversARecipientMessageToTheNtfyTopic(testInstance *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), pipelineTestTimeout)
	testInstance.Cleanup(cancel)
	pool := pgtest.IsolatedPool(ctx, testInstance)
	logger := slog.New(slog.DiscardHandler)

	sealer, sealErr := seal.New([]byte("0123456789abcdef0123456789abcdef"))
	if sealErr != nil {
		testInstance.Fatalf("seal.New: %v", sealErr)
	}

	var ntfyMutex sync.Mutex
	var ntfyRequests []receivedRequest
	ntfyServer := httptest.NewServer(http.HandlerFunc(func(responseWriter http.ResponseWriter, request *http.Request) {
		body, readErr := io.ReadAll(request.Body)
		if readErr != nil {
			testInstance.Errorf("ntfy: reading request body: %v", readErr)
		}
		ntfyMutex.Lock()
		ntfyRequests = append(ntfyRequests, receivedRequest{
			method: request.Method, path: request.URL.Path, header: request.Header.Clone(), body: body,
		})
		ntfyMutex.Unlock()
		responseWriter.WriteHeader(http.StatusOK)
	}))
	testInstance.Cleanup(ntfyServer.Close)

	registryService := registry.NewService(registry.NewPGStore(pool), sealer, logger)
	store := message.NewPGStore(pool)
	publishers := publisher.NewService(publisher.NewPGStore(pool), pipelineMinter{}, sealer, pipelineBound{}, nil)
	if _, mintErr := publishers.Mint(ctx, recipientAppID, false); mintErr != nil {
		testInstance.Fatalf("Mint: %v", mintErr)
	}

	worker := dispatch.NewWorker(dispatch.WorkerConfig{
		Queue:        store,
		Resolver:     registryService,
		Recipients:   publishers,
		Sinks:        map[string]sink.Sink{registry.TypeNtfy: sink.NewNtfySink(sink.NtfyConfig{BaseURL: ntfyServer.URL})},
		Logger:       logger,
		Concurrency:  2,
		PollInterval: pipelineWorkerPoll,
		Random:       func() float64 { return 0 },
	})
	messageService := message.NewService(message.ServiceConfig{
		Store:          store,
		Resolver:       registryService,
		Publishers:     publishers,
		SupportedTypes: map[string]bool{registry.TypeNtfy: true},
		Wake:           worker.Wake,
		Logger:         logger,
	})

	workerCtx, stopWorker := context.WithCancel(ctx)
	workerDone := make(chan struct{})
	go func() {
		defer close(workerDone)
		worker.Run(workerCtx)
	}()
	// Registered after the pool's cleanup, so (LIFO) the worker stops before the pool closes.
	testInstance.Cleanup(func() {
		stopWorker()
		select {
		case <-workerDone:
		case <-time.After(pipelineWaitTimeout):
			testInstance.Error("worker did not stop")
		}
	})

	stored, outcome, submitErr := messageService.Submit(ctx, message.Envelope{
		AppID:          recipientAppID,
		Channel:        pipelineChannel,
		IdempotencyKey: "recipient-1",
		ToRecipient:    recipientEmail,
		Payload:        json.RawMessage(`{"order":42}`),
		Display:        &message.Display{Title: "Hello", Body: "Body"},
	})
	if submitErr != nil || outcome.Duplicate {
		testInstance.Fatalf("Submit = (outcome %+v, %v), want a new message", outcome, submitErr)
	}
	wantHash := personhash.Hash(recipientEmail)
	if stored.Envelope.ToRecipient != wantHash {
		testInstance.Fatalf("stored to_recipient = %q, want the hash %q", stored.Envelope.ToRecipient, wantHash)
	}
	if len(stored.Deliveries) != 1 || stored.Deliveries[0].DestinationID != nil ||
		stored.Deliveries[0].DestinationName != registry.RecipientDestinationName {
		testInstance.Fatalf("deliveries = %+v, want one synthetic recipient delivery with a NULL destination_id", stored.Deliveries)
	}

	live := &pipeline{ctx: ctx, messages: messageService, appID: recipientAppID}
	live.waitForDelivery(testInstance, stored.ID, "the recipient delivery to be delivered", deliveredAfterAttempts(1))

	ntfyMutex.Lock()
	requests := append([]receivedRequest(nil), ntfyRequests...)
	ntfyMutex.Unlock()
	if len(requests) != 1 {
		testInstance.Fatalf("ntfy saw %d requests, want 1", len(requests))
	}
	wantPath := "/" + recipientAppID + "-" + wantHash + "-" + pipelineChannel
	if requests[0].method != http.MethodPost || requests[0].path != wantPath {
		testInstance.Fatalf("request = %s %s, want POST %s", requests[0].method, requests[0].path, wantPath)
	}
	if got, want := requests[0].header.Get("Authorization"), "Bearer "+recipientMintedToken; got != want {
		testInstance.Fatalf("Authorization = %q, want the minted publisher token", got)
	}
}

// TestPipelineRefusesADestinationTypeWithNoSinkAt422 pins the submit-time refusal
// end to end: with a message service that supports only the webhook type, a route
// that resolves to a real ntfy destination in the registry is refused before
// anything is stored, and the HTTP API maps it to 422 "destination type not yet
// supported". (The stack-level integration tests register every sink, so they
// cannot reach this refusal.)
func TestPipelineRefusesADestinationTypeWithNoSinkAt422(testInstance *testing.T) {
	const (
		ntfyDestinationName = "pipeline_ntfy"
		ntfyChannel         = "ntfy_only"
		wantStatus          = http.StatusUnprocessableEntity
		wantErrorBody       = `{"error":"destination type not yet supported"}` + "\n"
	)
	live := startPipeline(testInstance, func(int) int { return http.StatusOK }, false)
	if _, createErr := live.registryService.CreateDestination(live.ctx, registry.DestinationInput{
		Name: ntfyDestinationName, Type: registry.TypeNtfy, Config: map[string]string{"topic": "pipeline_topic"},
	}); createErr != nil {
		testInstance.Fatalf("create ntfy destination: %v", createErr)
	}
	if _, routeErr := live.registryService.CreateRoute(live.ctx, registry.RouteInput{
		AppPattern: "*", ChannelPattern: ntfyChannel, Destinations: []string{ntfyDestinationName},
	}); routeErr != nil {
		testInstance.Fatalf("create ntfy route: %v", routeErr)
	}
	envelope := message.Envelope{
		AppID: pipelineAppID, Channel: ntfyChannel, IdempotencyKey: "unsupported-1",
		Payload: json.RawMessage(`{"order":42}`), Display: &message.Display{Title: "Hello", Body: "Body"},
	}

	if _, _, submitErr := live.messages.Submit(live.ctx, envelope); !errors.Is(submitErr, message.ErrUnsupportedDestinationType) {
		testInstance.Fatalf("Submit error = %v, want ErrUnsupportedDestinationType", submitErr)
	}

	server := httpapi.NewServer(httpapi.ServerConfig{
		Messages: live.messages, AppIdentity: pipelineAppKeys{}, Logger: slog.New(slog.DiscardHandler),
	})
	requestBody := `{"app_id":"` + pipelineAppID + `","channel":"` + ntfyChannel + `","idempotency_key":"unsupported-2",` +
		`"payload":{"order":42},"display":{"title":"Hello","body":"Body"}}`
	request := httptest.NewRequest(http.MethodPost, "/v1/messages", strings.NewReader(requestBody))
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Authorization", "Bearer "+pipelineAppKey)
	recorder := httptest.NewRecorder()
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != wantStatus || recorder.Body.String() != wantErrorBody {
		testInstance.Fatalf("POST /v1/messages = %d %q, want %d %q", recorder.Code, recorder.Body.String(), wantStatus, wantErrorBody)
	}
}

// pipelineAppKey is a well-formed (made-up) app key; pipelineAppKeys resolves it to
// pipelineAppID. It embeds the interface so only the one method the HTTP server's key check
// calls needs stating: any other identity method would panic on the nil embedded value, which is
// right for a test that must never reach it.
const pipelineAppKey = "dak_abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ"

type pipelineAppKeys struct{ httpapi.AppIdentity }

func (pipelineAppKeys) ResolveKey(_ context.Context, key string) (appidentity.ResolvedKey, error) {
	if key != pipelineAppKey {
		return appidentity.ResolvedKey{}, appidentity.ErrInvalidKey
	}
	return appidentity.ResolvedKey{ID: 1, AppID: pipelineAppID, Hint: "dak_abcd"}, nil
}

// callSignalingReleaser reports every finished ReleaseDue call, so a test can
// tell when a releaser run has done its work.
type callSignalingReleaser struct {
	inner    dispatch.DueReleaser
	finished chan struct{}
}

func (releaser *callSignalingReleaser) ReleaseDue(ctx context.Context, now time.Time, limit int) (int64, error) {
	released, releaseErr := releaser.inner.ReleaseDue(ctx, now, limit)
	select {
	case releaser.finished <- struct{}{}:
	default:
	}
	return released, releaseErr
}

// runReleaserOnce starts the real releaser on the pipeline's shifted clock and
// worker wake, waits for its immediate first run to finish, then stops it and
// waits for it to return, so the run's wake has happened when this returns.
func (live *pipeline) runReleaserOnce(testInstance *testing.T) {
	testInstance.Helper()
	signaling := &callSignalingReleaser{inner: live.store, finished: make(chan struct{}, 1)}
	ctx, cancel := context.WithCancel(live.ctx)
	defer cancel()
	done := make(chan struct{})
	go func() {
		defer close(done)
		// A long interval keeps this to the immediate first run.
		dispatch.RunReleaser(ctx, dispatch.ReleaserConfig{
			Releaser: signaling, Interval: time.Hour, BatchSize: dispatch.DefaultReleaseBatchSize,
			Now: live.clock.Now, Wake: live.worker.Wake, Logger: slog.New(slog.DiscardHandler),
		})
	}()
	select {
	case <-signaling.finished:
	case <-time.After(pipelineWaitTimeout):
		testInstance.Fatal("the releaser did not run")
	}
	// A short batch ends the run, so no further call follows; cancel only after
	// the run has wound down (done is closed when RunReleaser returns).
	cancel()
	select {
	case <-done:
	case <-time.After(pipelineWaitTimeout):
		testInstance.Fatal("the releaser did not stop")
	}
}

// submitScheduled queues one message held until deliverAt.
func (live *pipeline) submitScheduled(testInstance *testing.T, idempotencyKey string, deliverAt time.Time) message.StoredMessage {
	testInstance.Helper()
	stored, outcome, submitErr := live.messages.Submit(live.ctx, message.Envelope{
		AppID:          pipelineAppID,
		Channel:        pipelineChannel,
		IdempotencyKey: idempotencyKey,
		DeliverAt:      &deliverAt,
		Payload:        json.RawMessage(`{"order":42}`),
		Display:        &message.Display{Title: "Hello", Priority: "high"},
	})
	if submitErr != nil || outcome.Duplicate {
		testInstance.Fatalf("Submit = (outcome %+v, %v), want a new scheduled message", outcome, submitErr)
	}
	if len(stored.Deliveries) != 1 || stored.Deliveries[0].State != message.StateScheduled {
		testInstance.Fatalf("Submit stored deliveries %+v, want one scheduled delivery", stored.Deliveries)
	}
	return stored
}

func TestPipelineDeliversAScheduledMessageOnceTheClockPassesDeliverAt(testInstance *testing.T) {
	live := startPipeline(testInstance, func(int) int { return http.StatusOK }, false)
	stored := live.submitScheduled(testInstance, "scheduled-1", time.Now().Add(time.Hour))

	// Not due yet: a releaser run must leave it scheduled, and nothing is sent.
	live.runReleaserOnce(testInstance)
	time.Sleep(pipelineQuietPeriod)
	if got := len(live.receiver.received()); got != 0 {
		testInstance.Fatalf("receiver saw %d requests before deliver_at, want 0", got)
	}
	live.waitForDelivery(testInstance, stored.ID, "still scheduled", stateIs(message.StateScheduled))

	live.clock.Advance(2 * time.Hour)
	live.runReleaserOnce(testInstance)
	live.waitForDelivery(testInstance, stored.ID, "delivered after deliver_at", deliveredAfterAttempts(1))

	// A second run finds nothing due, so the message is delivered exactly once.
	live.runReleaserOnce(testInstance)
	live.worker.Wake()
	time.Sleep(pipelineQuietPeriod)
	requests := live.receiver.received()
	if len(requests) != 1 {
		testInstance.Fatalf("receiver saw %d requests, want exactly 1", len(requests))
	}
	if got := requests[0].header.Get("X-Delivery-Message-Id"); got != stored.ID {
		testInstance.Fatalf("request message id = %q, want %q", got, stored.ID)
	}
}

func TestPipelineNeverSendsAScheduledMessageCancelledBeforeDeliverAt(testInstance *testing.T) {
	live := startPipeline(testInstance, func(int) int { return http.StatusOK }, false)
	stored := live.submitScheduled(testInstance, "scheduled-cancel-1", time.Now().Add(time.Hour))

	outcome, cancelErr := live.messages.Cancel(live.ctx, pipelineAppID, stored.ID)
	if cancelErr != nil || !outcome.Cancelled || !outcome.Transitioned {
		testInstance.Fatalf("Cancel = (%+v, %v), want a cancelled transition", outcome, cancelErr)
	}

	live.clock.Advance(2 * time.Hour)
	live.runReleaserOnce(testInstance)
	live.worker.Wake()
	time.Sleep(pipelineQuietPeriod)
	if got := len(live.receiver.received()); got != 0 {
		testInstance.Fatalf("receiver saw %d requests for a cancelled message, want 0", got)
	}
	live.waitForDelivery(testInstance, stored.ID, "still cancelled", stateIs(message.StateCancelled))
}
