//go:build integration

package dispatch_test

// In-process end-to-end tests of a web push destination on real Postgres: the real personal.Service
// (registration through the real registry URL checker, sealing the subscription), message.Service,
// message.PGStore, dispatch.Worker and sink.WebPushSink. The push service is a fake sink.HTTPDoer, so
// no network is involved; the endpoint is an allowlisted FCM host string the fake never dials.

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/dispatch"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/message"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/personal"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/pgtest"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/seal"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/sink"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/webpush"
)

const (
	webPushApp      = "pipeapp"
	webPushEmail    = "dana@example.com"
	webPushEndpoint = "https://fcm.googleapis.com/fcm/send/fixture-token-0001"
	// webPushVAPIDKey and webPushSubject are the contract's test-only fixture key (scalar bytes 0x01..0x20).
	webPushVAPIDKey = "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA"
	webPushSubject  = "mailto:ops@example.com"
)

// pushRequest is one request the fake push service received.
type pushRequest struct {
	url    string
	header http.Header
	body   []byte
}

// fakePushDoer is a sink.HTTPDoer that records every request and answers a configured status.
type fakePushDoer struct {
	status   int
	mutex    sync.Mutex
	requests []pushRequest
}

func (doer *fakePushDoer) Do(request *http.Request) (*http.Response, error) {
	body, readErr := io.ReadAll(request.Body)
	if readErr != nil {
		return nil, readErr
	}
	doer.mutex.Lock()
	doer.requests = append(doer.requests, pushRequest{url: request.URL.String(), header: request.Header.Clone(), body: body})
	doer.mutex.Unlock()
	return &http.Response{
		StatusCode: doer.status,
		Header:     http.Header{},
		Body:       io.NopCloser(strings.NewReader("")),
		Request:    request,
	}, nil
}

func (doer *fakePushDoer) received() []pushRequest {
	doer.mutex.Lock()
	defer doer.mutex.Unlock()
	return append([]pushRequest(nil), doer.requests...)
}

// webPushTypes reports every type the in-process hub delivers, including webpush.
type webPushTypes map[string]bool

func (types webPushTypes) Supports(destinationType string) bool { return types[destinationType] }

type webPushPipeline struct {
	ctx             context.Context
	pool            *pgxpool.Pool
	store           *message.PGStore
	personalService *personal.Service
	messages        *message.Service
	push            *fakePushDoer
	browserKey      *ecdh.PrivateKey
	authSecret      []byte
	registered      personal.AppView
}

// startWebPushPipeline wires a wired-webpush hub whose fake push service answers pushStatus, and
// registers one device (a freshly generated browser key pair) for webPushEmail.
func startWebPushPipeline(testInstance *testing.T, pushStatus int) *webPushPipeline {
	testInstance.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), pipelineTestTimeout)
	testInstance.Cleanup(cancel)
	pool := pgtest.IsolatedPool(ctx, testInstance)
	logger := slog.New(slog.DiscardHandler)

	sealer, sealErr := seal.New([]byte("0123456789abcdef0123456789abcdef"))
	if sealErr != nil {
		testInstance.Fatalf("seal.New: %v", sealErr)
	}
	keys, keysErr := webpush.NewVAPIDKeys(webPushVAPIDKey, webPushSubject)
	if keysErr != nil {
		testInstance.Fatalf("NewVAPIDKeys: %v", keysErr)
	}
	live := &webPushPipeline{ctx: ctx, pool: pool, push: &fakePushDoer{status: pushStatus}}
	live.store = message.NewPGStore(pool)
	registryService := registry.NewService(registry.NewPGStore(pool), sealer, logger)
	supported := webPushTypes{
		registry.TypeNtfy: true, registry.TypeWebhook: true, registry.TypeDiscord: true, registry.TypeWebpush: true,
	}
	live.personalService = personal.NewService(personal.NewPGStore(pool, sealer), sealer, logger,
		personal.WithTypeSupport(supported), personal.WithURLChecker(registry.NewURLChecker(nil, logger)))

	worker := dispatch.NewWorker(dispatch.WorkerConfig{
		Queue:    live.store,
		Resolver: registryService,
		Personal: live.personalService,
		Sinks: map[string]sink.Sink{
			registry.TypeWebpush: sink.NewWebPushSink(live.push, keys, logger),
		},
		Logger:       logger,
		Concurrency:  2,
		PollInterval: pipelineWorkerPoll,
		Random:       func() float64 { return 0 },
	})
	live.messages = message.NewService(message.ServiceConfig{
		Store:           live.store,
		Resolver:        registryService,
		PersonalTargets: live.personalService,
		SupportedTypes:  map[string]bool{registry.TypeWebpush: true},
		Wake:            worker.Wake,
		Logger:          logger,
	})

	var keyErr error
	live.browserKey, keyErr = ecdh.P256().GenerateKey(rand.Reader)
	if keyErr != nil {
		testInstance.Fatalf("generate browser key: %v", keyErr)
	}
	live.authSecret = make([]byte, 16)
	if _, randErr := rand.Read(live.authSecret); randErr != nil {
		testInstance.Fatalf("generate auth secret: %v", randErr)
	}
	var createErr error
	live.registered, createErr = live.personalService.Create(ctx, webPushApp, personal.CreateInput{
		Person: personal.PersonRef{Email: webPushEmail}, Label: "Pixel", Type: personal.TypeWebpush,
		Config: map[string]string{"device": "Pixel"},
		Secrets: map[string]string{
			"endpoint": webPushEndpoint,
			"p256dh":   base64.RawURLEncoding.EncodeToString(live.browserKey.PublicKey().Bytes()),
			"auth":     base64.RawURLEncoding.EncodeToString(live.authSecret),
		},
	})
	if createErr != nil {
		testInstance.Fatalf("Create webpush destination: %v", createErr)
	}

	workerCtx, stopWorker := context.WithCancel(ctx)
	workerDone := make(chan struct{})
	go func() {
		defer close(workerDone)
		worker.Run(workerCtx)
	}()
	testInstance.Cleanup(func() {
		stopWorker()
		select {
		case <-workerDone:
		case <-time.After(pipelineWaitTimeout):
			testInstance.Error("worker did not stop")
		}
	})
	return live
}

// send submits one personal-only recipient message naming the registered device.
func (live *webPushPipeline) send(testInstance *testing.T, key string) message.StoredMessage {
	testInstance.Helper()
	stored, outcome, submitErr := live.messages.Submit(live.ctx, message.Envelope{
		AppID: webPushApp, Channel: pipelineChannel, IdempotencyKey: key, ToRecipient: webPushEmail,
		ToRecipientVia: message.RecipientViaPersonal, ToPersonalDestinationIDs: []int64{live.registered.ID},
		Payload: []byte(`{"order":42}`), Display: &message.Display{Title: "Reminder due", Body: "Bring the cake"},
	})
	if submitErr != nil || outcome.Duplicate {
		testInstance.Fatalf("Submit = (outcome %+v, %v), want a new message", outcome, submitErr)
	}
	return stored
}

func (live *webPushPipeline) waitForState(testInstance *testing.T, messageID, state string) message.Delivery {
	testInstance.Helper()
	deadline := time.Now().Add(pipelineWaitTimeout)
	var last message.Delivery
	for time.Now().Before(deadline) {
		stored, getErr := live.store.GetMessage(live.ctx, messageID)
		if getErr != nil {
			testInstance.Fatalf("GetMessage: %v", getErr)
		}
		if len(stored.Deliveries) == 1 {
			last = stored.Deliveries[0]
			if last.State == state {
				return last
			}
		}
		time.Sleep(pipelinePollInterval)
	}
	testInstance.Fatalf("timed out waiting for state %q; last = %+v", state, last)
	return last
}

// decryptAES128GCM is the browser side of RFC 8291, written independently of the production code.
func decryptAES128GCM(testInstance *testing.T, body []byte, browser *ecdh.PrivateKey, authSecret []byte) []byte {
	testInstance.Helper()
	const headerLength = 86
	if len(body) <= headerLength {
		testInstance.Fatalf("body is %d bytes, want more than the %d-byte header", len(body), headerLength)
	}
	salt := body[:16]
	if recordSize := binary.BigEndian.Uint32(body[16:20]); recordSize != 4096 {
		testInstance.Fatalf("record size = %d, want 4096", recordSize)
	}
	if body[20] != 65 {
		testInstance.Fatalf("key id length = %d, want 65", body[20])
	}
	senderBytes := body[21:headerLength]
	sender, senderErr := ecdh.P256().NewPublicKey(senderBytes)
	if senderErr != nil {
		testInstance.Fatalf("sender public key: %v", senderErr)
	}
	secret, ecdhErr := browser.ECDH(sender)
	if ecdhErr != nil {
		testInstance.Fatalf("ecdh: %v", ecdhErr)
	}
	prkKey, prkKeyErr := hkdf.Extract(sha256.New, secret, authSecret)
	if prkKeyErr != nil {
		testInstance.Fatalf("hkdf extract: %v", prkKeyErr)
	}
	keyInfo := append(append([]byte("WebPush: info\x00"), browser.PublicKey().Bytes()...), senderBytes...)
	ikm, ikmErr := hkdf.Expand(sha256.New, prkKey, string(keyInfo), 32)
	if ikmErr != nil {
		testInstance.Fatalf("hkdf expand ikm: %v", ikmErr)
	}
	prk, prkErr := hkdf.Extract(sha256.New, ikm, salt)
	if prkErr != nil {
		testInstance.Fatalf("hkdf extract: %v", prkErr)
	}
	contentKey, keyErr := hkdf.Expand(sha256.New, prk, "Content-Encoding: aes128gcm\x00", 16)
	if keyErr != nil {
		testInstance.Fatalf("hkdf expand cek: %v", keyErr)
	}
	nonce, nonceErr := hkdf.Expand(sha256.New, prk, "Content-Encoding: nonce\x00", 12)
	if nonceErr != nil {
		testInstance.Fatalf("hkdf expand nonce: %v", nonceErr)
	}
	block, blockErr := aes.NewCipher(contentKey)
	if blockErr != nil {
		testInstance.Fatalf("aes: %v", blockErr)
	}
	aead, aeadErr := cipher.NewGCM(block)
	if aeadErr != nil {
		testInstance.Fatalf("gcm: %v", aeadErr)
	}
	padded, openErr := aead.Open(nil, nonce, body[headerLength:], nil)
	if openErr != nil {
		testInstance.Fatalf("the body does not decrypt for the registered browser key: %v", openErr)
	}
	if len(padded) == 0 || padded[len(padded)-1] != 0x02 {
		testInstance.Fatalf("missing the record delimiter")
	}
	return padded[:len(padded)-1]
}

func TestPipelineDeliversAWebPushEncryptedAndSigned(testInstance *testing.T) {
	live := startWebPushPipeline(testInstance, http.StatusCreated)
	if !live.registered.Enabled {
		testInstance.Fatalf("registered view enabled = false, want true when wired")
	}
	stored := live.send(testInstance, "webpush-1")

	live.waitForState(testInstance, stored.ID, message.StateDelivered)

	requests := live.push.received()
	if len(requests) != 1 {
		testInstance.Fatalf("fake push service saw %d requests, want 1", len(requests))
	}
	request := requests[0]
	if request.url != webPushEndpoint {
		testInstance.Fatalf("request url = %q, want the registered endpoint", request.url)
	}
	for header, want := range map[string]string{
		"TTL": "86400", "Urgency": "high", "Content-Encoding": "aes128gcm",
	} {
		if got := request.header.Get(header); got != want {
			testInstance.Fatalf("%s = %q, want %q", header, got, want)
		}
	}
	if authorization := request.header.Get("Authorization"); !strings.HasPrefix(authorization, "vapid t=") {
		testInstance.Fatalf("Authorization = %q, want a vapid t= header", authorization)
	}
	plaintext := string(decryptAES128GCM(testInstance, request.body, live.browserKey, live.authSecret))
	if !strings.Contains(plaintext, "Reminder due") || !strings.Contains(plaintext, "Bring the cake") {
		testInstance.Fatalf("decrypted payload = %q, want the display title and body", plaintext)
	}
}

func TestPipelineWebPushGoneDisablesTheRowWithoutA410Reason(testInstance *testing.T) {
	live := startWebPushPipeline(testInstance, http.StatusNotFound)
	stored := live.send(testInstance, "webpush-gone")

	delivery := live.waitForState(testInstance, stored.ID, message.StateDead)
	if delivery.DeadReason == nil || *delivery.DeadReason != message.DeadReasonGone {
		testInstance.Fatalf("dead_reason = %v, want %q", delivery.DeadReason, message.DeadReasonGone)
	}

	var enabled bool
	var disabledBy, disabledReason *string
	deadline := time.Now().Add(pipelineWaitTimeout)
	for time.Now().Before(deadline) {
		if scanErr := live.pool.QueryRow(live.ctx,
			`SELECT enabled, disabled_by, disabled_reason FROM personal_destinations WHERE id = $1`,
			live.registered.ID).Scan(&enabled, &disabledBy, &disabledReason); scanErr != nil {
			testInstance.Fatalf("read personal destination: %v", scanErr)
		}
		if !enabled {
			break
		}
		time.Sleep(pipelinePollInterval)
	}
	if enabled || disabledBy == nil || *disabledBy != "system" || disabledReason == nil || *disabledReason == "" {
		testInstance.Fatalf("personal destination = (enabled %v, by %v, reason %v), want system-disabled with a reason",
			enabled, disabledBy, disabledReason)
	}
	if strings.Contains(*disabledReason, "410") {
		testInstance.Fatalf("disabled_reason = %q, want no mention of 410 for a 404", *disabledReason)
	}
	if requests := live.push.received(); len(requests) != 1 {
		testInstance.Fatalf("fake push service saw %d requests, want 1 (a gone endpoint is not retried)", len(requests))
	}
}
