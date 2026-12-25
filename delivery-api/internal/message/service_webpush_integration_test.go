//go:build integration

package message_test

// Recipient messages that name a web push destination, on real Postgres with the real
// personal.Service as the message service's PersonalTargets: accepted when webpush has a sink, refused
// whole (ErrPersonalDestinationUnavailable, nothing stored) when it has none, and a resend naming only
// the surviving destination is accepted.

import (
	"context"
	"errors"
	"log/slog"
	"testing"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/message"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/personal"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/personhash"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/seal"
)

const (
	webPushMessageApp   = "pipeapp"
	webPushMessageEmail = "erin@example.com"
)

type webPushMessageFixture struct {
	ctx          context.Context
	service      *message.Service
	webpushID    int64
	webhookID    int64
	messageCount func() int
}

// newWebPushMessageFixture stores one webpush and one webhook destination for the same person and
// builds a message service whose supported types are exactly those given.
func newWebPushMessageFixture(testInstance *testing.T, supported map[string]bool) webPushMessageFixture {
	testInstance.Helper()
	ctx, store, _, pool := newMessageStore(testInstance)
	logger := slog.New(slog.DiscardHandler)
	sealer, sealErr := seal.New([]byte("0123456789abcdef0123456789abcdef"))
	if sealErr != nil {
		testInstance.Fatalf("seal.New: %v", sealErr)
	}
	personalStore := personal.NewPGStore(pool, sealer)
	person := personhash.Hash(webPushMessageEmail)
	webpushRow, webpushErr := personalStore.Insert(ctx, personal.NewDestination{
		PersonHash: person, RegisteredByAppID: webPushMessageApp, Label: "Pixel", Type: personal.TypeWebpush,
		Config: map[string]string{"device": "Pixel"},
		Secrets: map[string]string{
			"endpoint": "https://fcm.googleapis.com/fcm/send/fixture-token-0001",
			"p256dh":   "BFFcPW6545a5BNP-yn9U_c0MwemXvzddylFa0KbDtANfRTa-OlDzGPv5pUdZAqIhUCvvDVfgjFOyzApW8X2fk1Q",
			"auth":     "AAECAwQFBgcICQoLDA0ODw",
		},
		OptIn: true,
	})
	if webpushErr != nil {
		testInstance.Fatalf("insert webpush destination: %v", webpushErr)
	}
	webhookRow, webhookErr := personalStore.Insert(ctx, personal.NewDestination{
		PersonHash: person, RegisteredByAppID: webPushMessageApp, Label: "Hook", Type: personal.TypeWebhook,
		Secrets: map[string]string{
			"url": "https://hooks.example.com/dana", "signing_secret": "personal-signing-secret-0123456789abcdef",
		},
		OptIn: true,
	})
	if webhookErr != nil {
		testInstance.Fatalf("insert webhook destination: %v", webhookErr)
	}
	personalService := personal.NewService(personalStore, sealer, logger,
		personal.WithTypeSupport(typeSet(supported)))
	service := message.NewService(message.ServiceConfig{
		Store:           store,
		Resolver:        registry.NewService(registry.NewPGStore(pool), sealer, logger),
		PersonalTargets: personalService,
		SupportedTypes:  supported,
		Logger:          logger,
	})
	return webPushMessageFixture{
		ctx: ctx, service: service, webpushID: webpushRow.ID, webhookID: webhookRow.ID,
		messageCount: func() int {
			var rows int
			if scanErr := pool.QueryRow(ctx, `SELECT count(*) FROM messages`).Scan(&rows); scanErr != nil {
				testInstance.Fatalf("count messages: %v", scanErr)
			}
			return rows
		},
	}
}

// typeSet adapts a supported-type map to personal.TypeSupport.
type typeSet map[string]bool

func (set typeSet) Supports(destinationType string) bool { return set[destinationType] }

func webPushMessageEnvelope(key string, ids ...int64) message.Envelope {
	return message.Envelope{
		AppID: webPushMessageApp, Channel: "alerts", IdempotencyKey: key, ToRecipient: webPushMessageEmail,
		ToRecipientVia: message.RecipientViaPersonal, ToPersonalDestinationIDs: ids,
		Payload: []byte(`{"order":42}`), Display: &message.Display{Title: "Hello", Body: "Body"},
	}
}

func TestSubmitRecipientNamingAWebPushIDIsQueuedWhenWired(testInstance *testing.T) {
	fixture := newWebPushMessageFixture(testInstance,
		map[string]bool{registry.TypeWebhook: true, registry.TypeWebpush: true})

	stored, outcome, submitErr := fixture.service.Submit(fixture.ctx, webPushMessageEnvelope("wired-1", fixture.webpushID))
	if submitErr != nil || outcome.Duplicate {
		testInstance.Fatalf("Submit = (outcome %+v, %v), want a queued new message", outcome, submitErr)
	}
	if len(stored.Deliveries) != 1 || stored.Deliveries[0].DestinationType != registry.TypeWebpush ||
		stored.Deliveries[0].DestinationName != personal.PersonalDeliveryName(fixture.webpushID) {
		testInstance.Fatalf("deliveries = %+v, want one @personal_<id> webpush delivery", stored.Deliveries)
	}
}

func TestSubmitRecipientNamingAWebPushIDFailsWholeWhenUnwired(testInstance *testing.T) {
	fixture := newWebPushMessageFixture(testInstance, map[string]bool{registry.TypeWebhook: true})

	_, _, onlyErr := fixture.service.Submit(fixture.ctx, webPushMessageEnvelope("unwired-1", fixture.webpushID))
	if !errors.Is(onlyErr, message.ErrPersonalDestinationUnavailable) {
		testInstance.Fatalf("Submit(webpush) error = %v, want ErrPersonalDestinationUnavailable", onlyErr)
	}
	_, _, mixedErr := fixture.service.Submit(fixture.ctx, webPushMessageEnvelope("unwired-2", fixture.webpushID, fixture.webhookID))
	if !errors.Is(mixedErr, message.ErrPersonalDestinationUnavailable) {
		testInstance.Fatalf("Submit(webpush + webhook) error = %v, want ErrPersonalDestinationUnavailable (the whole send fails)", mixedErr)
	}
	if rows := fixture.messageCount(); rows != 0 {
		testInstance.Fatalf("messages rows after the refused sends = %d, want 0", rows)
	}

	// Apps stale the unavailable row and resend to the survivors: that send is accepted.
	stored, outcome, resendErr := fixture.service.Submit(fixture.ctx, webPushMessageEnvelope("unwired-3", fixture.webhookID))
	if resendErr != nil || outcome.Duplicate {
		testInstance.Fatalf("Submit(webhook only) = (outcome %+v, %v), want accepted", outcome, resendErr)
	}
	if len(stored.Deliveries) != 1 || stored.Deliveries[0].DestinationType != registry.TypeWebhook {
		testInstance.Fatalf("deliveries = %+v, want the one webhook delivery", stored.Deliveries)
	}
}
