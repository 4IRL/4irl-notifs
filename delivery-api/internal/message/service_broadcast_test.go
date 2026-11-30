package message

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/broadcastlimit"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
)

// releaseCall records the context state a Release call saw.
type releaseCall struct {
	appID       string
	ctxErr      error
	hasDeadline bool
	remaining   time.Duration
}

// fakeBroadcastLimiter is a scripted BroadcastLimiter that records its calls.
type fakeBroadcastLimiter struct {
	reserveErr   error
	releaseErr   error
	reserveCalls []string
	releaseCalls []releaseCall
}

func (fake *fakeBroadcastLimiter) Reserve(_ context.Context, appID string) error {
	fake.reserveCalls = append(fake.reserveCalls, appID)
	return fake.reserveErr
}

func (fake *fakeBroadcastLimiter) Release(ctx context.Context, appID string) error {
	deadline, hasDeadline := ctx.Deadline()
	fake.releaseCalls = append(fake.releaseCalls, releaseCall{
		appID: appID, ctxErr: ctx.Err(), hasDeadline: hasDeadline, remaining: time.Until(deadline),
	})
	return fake.releaseErr
}

// scriptedPublishers answers HasPublisher from results, one per call (the last repeats).
type scriptedPublishers struct {
	results []bool
	calls   int
}

func (fake *scriptedPublishers) HasPublisher(context.Context, string) (bool, error) {
	fake.calls++
	return fake.results[min(fake.calls-1, len(fake.results)-1)], nil
}

type broadcastFixture struct {
	service    *Service
	store      *fakeServiceStore
	resolver   *fakeResolver
	publishers *fakePublishers
	limiter    *fakeBroadcastLimiter
	logs       *bytes.Buffer
	wakes      *wakeCounter
}

type broadcastFixtureOptions struct {
	publishers Publishers
	noLimiter  bool
	noNtfy     bool
}

func newBroadcastFixture(options broadcastFixtureOptions) broadcastFixture {
	store := &fakeServiceStore{}
	resolver := &fakeResolver{err: ErrNoDestinationMatched}
	publishers := &fakePublishers{has: true}
	limiter := &fakeBroadcastLimiter{}
	logs := &bytes.Buffer{}
	wakes := &wakeCounter{}
	supported := map[string]bool{registry.TypeWebhook: true, registry.TypeNtfy: !options.noNtfy}
	config := ServiceConfig{
		Store:          store,
		Resolver:       resolver,
		Publishers:     publishers,
		SupportedTypes: supported,
		Wake:           wakes.wake,
		PollInterval:   time.Millisecond,
		Now:            func() time.Time { return fixtureNow },
		HoldUnrouted:   true,
		Logger:         slog.New(slog.NewTextHandler(logs, &slog.HandlerOptions{Level: slog.LevelDebug})),
	}
	if options.publishers != nil {
		config.Publishers = options.publishers
	}
	if !options.noLimiter {
		config.BroadcastLimiter = limiter
	}
	return broadcastFixture{
		service: NewService(config), store: store, resolver: resolver,
		publishers: publishers, limiter: limiter, logs: logs, wakes: wakes,
	}
}

func broadcastEnvelope() Envelope {
	envelope := validEnvelope()
	envelope.ToBroadcast = true
	envelope.Display = &Display{Title: "T", Body: "B"}
	return envelope
}

func scheduledBroadcastEnvelope() Envelope {
	envelope := broadcastEnvelope()
	deliverAt := fixtureNow.Add(time.Hour)
	envelope.DeliverAt = &deliverAt
	return envelope
}

// scheduledNormalMessage is a stored scheduled non-broadcast message for the same key.
func scheduledNormalMessage() StoredMessage {
	envelope := validEnvelope()
	envelope.Display = &Display{Title: "old", Body: "old"}
	deliverAt := fixtureNow.Add(time.Hour)
	envelope.DeliverAt = &deliverAt
	return scheduledMessageFor(envelope, StateScheduled)
}

func storedScheduledBroadcast() StoredMessage {
	return scheduledMessageFor(scheduledBroadcastEnvelope(), StateScheduled)
}

func wantBroadcastTarget() []DeliveryTarget {
	return []DeliveryTarget{{
		DestinationID: nil, DestinationName: registry.BroadcastDestinationName, DestinationType: registry.TypeNtfy,
	}}
}

func TestSubmitBroadcastStoresOneBroadcastTarget(testInstance *testing.T) {
	fixture := newBroadcastFixture(broadcastFixtureOptions{})
	if _, outcome, err := fixture.service.Submit(context.Background(), broadcastEnvelope()); err != nil || outcome.Duplicate {
		testInstance.Fatalf("immediate Submit = (%v, %+v)", err, outcome)
	}
	if len(fixture.store.insertCalls) != 1 || !reflect.DeepEqual(fixture.store.insertCalls[0].targets, wantBroadcastTarget()) {
		testInstance.Fatalf("immediate insert calls = %+v", fixture.store.insertCalls)
	}
	if fixture.wakes.calls() != 1 || len(fixture.limiter.reserveCalls) != 1 || len(fixture.limiter.releaseCalls) != 0 {
		testInstance.Fatalf("wakes %d reserves %d releases %d", fixture.wakes.calls(),
			len(fixture.limiter.reserveCalls), len(fixture.limiter.releaseCalls))
	}
	if !strings.Contains(fixture.logs.String(), "target_kind=broadcast") {
		testInstance.Fatalf("message accepted log lacks target_kind=broadcast: %s", fixture.logs.String())
	}

	scheduled := newBroadcastFixture(broadcastFixtureOptions{})
	if _, outcome, err := scheduled.service.Submit(context.Background(), scheduledBroadcastEnvelope()); err != nil || !outcome.Scheduled {
		testInstance.Fatalf("scheduled Submit = (%v, %+v)", err, outcome)
	}
	if len(scheduled.store.scheduledInsertCalls) != 1 ||
		!reflect.DeepEqual(scheduled.store.scheduledInsertCalls[0].targets, wantBroadcastTarget()) {
		testInstance.Fatalf("scheduled insert calls = %+v", scheduled.store.scheduledInsertCalls)
	}
	if len(scheduled.limiter.reserveCalls) != 1 || scheduled.wakes.calls() != 0 {
		testInstance.Fatalf("scheduled reserves %d wakes %d", len(scheduled.limiter.reserveCalls), scheduled.wakes.calls())
	}
}

func TestSubmitBroadcastFailuresStoreNothingAndSkipLimiter(testInstance *testing.T) {
	storeErr := errors.New("publisher lookup failed")
	testCases := []struct {
		name       string
		options    broadcastFixtureOptions
		configure  func(fixture broadcastFixture)
		mutate     func(envelope *Envelope)
		wantErr    error
		wantFields string
	}{
		{name: "no publisher", configure: func(fixture broadcastFixture) { fixture.publishers.has = false }, wantErr: registry.ErrNoPublisher},
		{name: "publisher lookup error", configure: func(fixture broadcastFixture) { fixture.publishers.err = storeErr }, wantErr: storeErr},
		{name: "ntfy unsupported", options: broadcastFixtureOptions{noNtfy: true}, wantErr: ErrUnsupportedDestinationType},
		{
			name:       "63-character app id",
			mutate:     func(envelope *Envelope) { envelope.AppID = strings.Repeat("a", 63) },
			wantFields: `app_id is too long for a broadcast topic (app_id + "-broadcast" must be at most 64 characters)`,
		},
		{
			name:       "missing display",
			mutate:     func(envelope *Envelope) { envelope.Display = nil },
			wantFields: errMsgDisplayRequired,
		},
		{
			name:       "whitespace display",
			mutate:     func(envelope *Envelope) { envelope.Display = &Display{Title: " ", Body: "\n"} },
			wantFields: errMsgDisplayRequired,
		},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			fixture := newBroadcastFixture(testCase.options)
			if testCase.configure != nil {
				testCase.configure(fixture)
			}
			envelope := broadcastEnvelope()
			if testCase.mutate != nil {
				testCase.mutate(&envelope)
			}
			_, _, err := fixture.service.Submit(context.Background(), envelope)
			if testCase.wantFields != "" {
				wantValidationMessage(subTest, err, testCase.wantFields)
			} else if !errors.Is(err, testCase.wantErr) {
				subTest.Fatalf("error = %v, want %v", err, testCase.wantErr)
			}
			if len(fixture.store.insertCalls) != 0 || len(fixture.limiter.reserveCalls) != 0 || len(fixture.limiter.releaseCalls) != 0 {
				subTest.Fatalf("stored %d, reserved %d, released %d; want none",
					len(fixture.store.insertCalls), len(fixture.limiter.reserveCalls), len(fixture.limiter.releaseCalls))
			}
		})
	}
}

func TestSubmitBroadcastNilPublishersFailsClosed(testInstance *testing.T) {
	store := &fakeServiceStore{}
	service := NewService(ServiceConfig{
		Store: store, Resolver: &fakeResolver{}, SupportedTypes: map[string]bool{registry.TypeNtfy: true},
		BroadcastLimiter: &fakeBroadcastLimiter{},
	})
	if _, _, err := service.Submit(context.Background(), broadcastEnvelope()); !errors.Is(err, registry.ErrNoPublisher) {
		testInstance.Fatalf("error = %v, want ErrNoPublisher", err)
	}
}

func TestSubmitBroadcastAppIDBoundary(testInstance *testing.T) {
	fixture := newBroadcastFixture(broadcastFixtureOptions{})
	envelope := broadcastEnvelope()
	envelope.AppID = strings.Repeat("a", 54)
	if _, _, err := fixture.service.Submit(context.Background(), envelope); err != nil {
		testInstance.Fatalf("54-character app id: %v", err)
	}
	if len(fixture.store.insertCalls) != 1 {
		testInstance.Fatalf("insert calls = %d, want 1", len(fixture.store.insertCalls))
	}
}

func TestSubmitBroadcastDuplicateShortCircuitsBeforeLimiter(testInstance *testing.T) {
	fixture := newBroadcastFixture(broadcastFixtureOptions{})
	original := scheduledMessageFor(broadcastEnvelope(), StateDelivered)
	fixture.store.getByKeyPresent = true
	fixture.store.getByKeyResult = original
	_, outcome, err := fixture.service.Submit(context.Background(), broadcastEnvelope())
	if err != nil || !outcome.Duplicate {
		testInstance.Fatalf("Submit = (%v, %+v), want a duplicate", err, outcome)
	}
	if len(fixture.limiter.reserveCalls) != 0 || len(fixture.limiter.releaseCalls) != 0 {
		testInstance.Fatalf("limiter calls reserve %d release %d, want 0", len(fixture.limiter.reserveCalls), len(fixture.limiter.releaseCalls))
	}
}

var errPlainStore = errors.New("db down")

func TestSubmitBroadcastLimiterErrors(testInstance *testing.T) {
	rateLimited := &broadcastlimit.RateLimitedError{RetryAfter: 90 * time.Second}
	testCases := []struct {
		name       string
		reserveErr error
		noLimiter  bool
		wantRate   bool
		wantCause  error
		wantLog    string
		wantLogs   int
	}{
		{name: "rate limited", reserveErr: rateLimited, wantRate: true, wantLog: "broadcast rate limited"},
		{name: "wrapped rate limited", reserveErr: errors.Join(errors.New("ctx"), rateLimited), wantRate: true, wantLog: "broadcast rate limited"},
		{name: "store error", reserveErr: errPlainStore, wantCause: errPlainStore, wantLog: "broadcast limit unavailable", wantLogs: 1},
		{name: "deadline", reserveErr: context.DeadlineExceeded, wantCause: context.DeadlineExceeded, wantLog: "broadcast limit unavailable", wantLogs: 1},
		{name: "canceled", reserveErr: context.Canceled, wantCause: context.Canceled},
		{name: "nil limiter", noLimiter: true, wantLog: "broadcast limit unavailable", wantLogs: 1},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			fixture := newBroadcastFixture(broadcastFixtureOptions{noLimiter: testCase.noLimiter})
			fixture.limiter.reserveErr = testCase.reserveErr
			_, _, err := fixture.service.Submit(context.Background(), broadcastEnvelope())
			var gotRate *broadcastlimit.RateLimitedError
			if testCase.wantRate {
				if !errors.As(err, &gotRate) || gotRate.RetryAfter != 90*time.Second {
					subTest.Fatalf("error = %v, want the RateLimitedError", err)
				}
			} else {
				if !errors.Is(err, ErrBroadcastUnavailable) {
					subTest.Fatalf("error = %v, want ErrBroadcastUnavailable", err)
				}
				if testCase.wantCause != nil && !errors.Is(err, testCase.wantCause) {
					subTest.Fatalf("error %v lost its cause %v", err, testCase.wantCause)
				}
			}
			if len(fixture.store.insertCalls) != 0 || len(fixture.limiter.releaseCalls) != 0 {
				subTest.Fatalf("stored %d released %d, want none", len(fixture.store.insertCalls), len(fixture.limiter.releaseCalls))
			}
			logs := fixture.logs.String()
			if testCase.wantLog == "" {
				if strings.Contains(logs, "broadcast") {
					subTest.Fatalf("expected no broadcast log line, got %s", logs)
				}
				return
			}
			if !strings.Contains(logs, testCase.wantLog) || !strings.Contains(logs, "app_id=urls4irl") {
				subTest.Fatalf("logs lack %q with app_id: %s", testCase.wantLog, logs)
			}
			if testCase.wantRate && !strings.Contains(logs, "retry_after=") {
				subTest.Fatalf("rate limited log lacks retry_after: %s", logs)
			}
			if got := strings.Count(logs, "level=ERROR msg=\"broadcast limit unavailable\""); got != testCase.wantLogs {
				subTest.Fatalf("error-level unavailable lines = %d, want %d: %s", got, testCase.wantLogs, logs)
			}
			if testCase.noLimiter && !strings.Contains(logs, `cause="limiter not configured"`) {
				subTest.Fatalf("nil limiter log lacks its cause: %s", logs)
			}
		})
	}
}

func TestSubmitInvalidBroadcastWithNilLimiterKeepsItsOwnError(testInstance *testing.T) {
	testCases := []struct {
		name       string
		configure  func(fixture broadcastFixture)
		mutate     func(envelope *Envelope)
		wantErr    error
		wantFields string
	}{
		{name: "no publisher", configure: func(fixture broadcastFixture) { fixture.publishers.has = false }, wantErr: registry.ErrNoPublisher},
		{
			name:       "63-character app id",
			mutate:     func(envelope *Envelope) { envelope.AppID = strings.Repeat("a", 63) },
			wantFields: `app_id is too long for a broadcast topic (app_id + "-broadcast" must be at most 64 characters)`,
		},
		{name: "missing display", mutate: func(envelope *Envelope) { envelope.Display = nil }, wantFields: errMsgDisplayRequired},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			fixture := newBroadcastFixture(broadcastFixtureOptions{noLimiter: true})
			if testCase.configure != nil {
				testCase.configure(fixture)
			}
			envelope := broadcastEnvelope()
			if testCase.mutate != nil {
				testCase.mutate(&envelope)
			}
			_, _, err := fixture.service.Submit(context.Background(), envelope)
			if testCase.wantFields != "" {
				wantValidationMessage(subTest, err, testCase.wantFields)
			} else if !errors.Is(err, testCase.wantErr) {
				subTest.Fatalf("error = %v, want %v", err, testCase.wantErr)
			}
			if errors.Is(err, ErrBroadcastUnavailable) || strings.Contains(fixture.logs.String(), "broadcast limit unavailable") {
				subTest.Fatalf("invalid broadcast reported the limiter: %v / %s", err, fixture.logs.String())
			}
		})
	}
}

func TestSubmitBroadcastIsNeverHeld(testInstance *testing.T) {
	fixture := newBroadcastFixture(broadcastFixtureOptions{})
	// Make the hold branch reachable (the resolution error is "no destination
	// matched" and holding is on); a broadcast must still not be held.
	fixture.publishers.err = ErrNoDestinationMatched
	envelope := broadcastEnvelope()
	envelope.Hold = true
	_, outcome, err := fixture.service.Submit(context.Background(), envelope)
	if !errors.Is(err, ErrNoDestinationMatched) || outcome.Held {
		testInstance.Fatalf("Submit = (%v, %+v), want ErrNoDestinationMatched and not held", err, outcome)
	}
	if len(fixture.store.heldInsertCalls) != 0 {
		testInstance.Fatalf("a broadcast was held")
	}
}

func TestSubmitReplaceReservationRules(testInstance *testing.T) {
	testCases := []struct {
		name         string
		existing     StoredMessage
		envelope     Envelope
		wantReserves int
	}{
		{"non-broadcast to broadcast reserves once", scheduledNormalMessage(), scheduledBroadcastEnvelope(), 1},
		{"broadcast content replace reserves none", storedScheduledBroadcast(), changedBroadcast(), 0},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			fixture := newBroadcastFixture(broadcastFixtureOptions{})
			fixture.store.getByKeyPresent = true
			fixture.store.getByKeyResult = testCase.existing
			fixture.store.replaceReplaced = true
			_, outcome, err := fixture.service.Submit(context.Background(), testCase.envelope)
			if err != nil || !outcome.Replaced {
				subTest.Fatalf("Submit = (%v, %+v), want replaced", err, outcome)
			}
			if len(fixture.limiter.reserveCalls) != testCase.wantReserves || len(fixture.limiter.releaseCalls) != 0 {
				subTest.Fatalf("reserves %d releases %d, want %d and 0",
					len(fixture.limiter.reserveCalls), len(fixture.limiter.releaseCalls), testCase.wantReserves)
			}
		})
	}
}

func changedBroadcast() Envelope {
	envelope := scheduledBroadcastEnvelope()
	envelope.Display = &Display{Title: "other", Body: "other"}
	return envelope
}

func TestSubmitBroadcastFlipCostsOneSlotPerFlipToBroadcast(testInstance *testing.T) {
	fixture := newBroadcastFixture(broadcastFixtureOptions{})
	fixture.store.getByKeyPresent = true
	fixture.store.replaceReplaced = true
	fixture.resolver.err = nil
	fixture.resolver.result = []registry.ResolvedDestination{webhookDestination}

	// broadcast -> non-broadcast: no reserve, no release.
	fixture.store.getByKeyResult = storedScheduledBroadcast()
	normal := scheduledNormalMessage().Envelope
	if _, outcome, err := fixture.service.Submit(context.Background(), normal); err != nil || !outcome.Replaced {
		testInstance.Fatalf("flip to normal = (%v, %+v), want replaced", err, outcome)
	}
	if len(fixture.limiter.reserveCalls) != 0 || len(fixture.limiter.releaseCalls) != 0 {
		testInstance.Fatalf("flip to normal reserves %d releases %d", len(fixture.limiter.reserveCalls), len(fixture.limiter.releaseCalls))
	}
	// and back to broadcast: one reserve, still no release.
	fixture.store.getByKeyResult = scheduledNormalMessage()
	if _, outcome, err := fixture.service.Submit(context.Background(), scheduledBroadcastEnvelope()); err != nil || !outcome.Replaced {
		testInstance.Fatalf("flip to broadcast = (%v, %+v), want replaced", err, outcome)
	}
	if len(fixture.store.replaceCalls) != 2 {
		testInstance.Fatalf("replace calls = %d, want 2", len(fixture.store.replaceCalls))
	}
	if len(fixture.limiter.reserveCalls) != 1 || len(fixture.limiter.releaseCalls) != 0 {
		testInstance.Fatalf("flip back reserves %d releases %d, want 1 and 0", len(fixture.limiter.reserveCalls), len(fixture.limiter.releaseCalls))
	}
}

func TestSubmitReplaceRefusedByLimiterLeavesOriginal(testInstance *testing.T) {
	rateLimited := &broadcastlimit.RateLimitedError{RetryAfter: time.Minute}
	storeErr := errors.New("db down")
	for _, testCase := range []struct {
		name       string
		reserveErr error
		wantErr    error
	}{
		{"rate limited", rateLimited, rateLimited},
		{"store error", storeErr, ErrBroadcastUnavailable},
	} {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			fixture := newBroadcastFixture(broadcastFixtureOptions{})
			fixture.store.getByKeyPresent = true
			fixture.store.getByKeyResult = scheduledNormalMessage()
			fixture.limiter.reserveErr = testCase.reserveErr
			_, _, err := fixture.service.Submit(context.Background(), scheduledBroadcastEnvelope())
			if !errors.Is(err, testCase.wantErr) || !errors.Is(err, testCase.reserveErr) {
				subTest.Fatalf("error = %v, want %v wrapping %v", err, testCase.wantErr, testCase.reserveErr)
			}
			if len(fixture.limiter.reserveCalls) != 1 || len(fixture.store.replaceCalls) != 0 ||
				len(fixture.store.scheduledInsertCalls) != 0 || len(fixture.limiter.releaseCalls) != 0 {
				subTest.Fatalf("reserves %d replaces %d inserts %d releases %d, want 1, 0, 0, 0",
					len(fixture.limiter.reserveCalls), len(fixture.store.replaceCalls),
					len(fixture.store.scheduledInsertCalls), len(fixture.limiter.releaseCalls))
			}
		})
	}
}

func TestSubmitBroadcastRefundsAndSingleRelease(testInstance *testing.T) {
	genericErr := errors.New("store broke")
	findErr := errors.New("lookup broke")
	existingNormal := scheduledNormalMessage()
	testCases := []struct {
		name         string
		envelope     Envelope
		options      broadcastFixtureOptions
		setup        func(fixture broadcastFixture)
		wantErr      error
		wantDup      bool
		wantReserves int
	}{
		{
			name: "exit1 ErrTooManyScheduled", envelope: scheduledBroadcastEnvelope(),
			setup:   func(fixture broadcastFixture) { fixture.store.scheduledInsertErr = ErrTooManyScheduled },
			wantErr: ErrTooManyScheduled, wantReserves: 1,
		},
		{
			name: "exit1 ErrScheduledCapacityReached", envelope: scheduledBroadcastEnvelope(),
			setup:   func(fixture broadcastFixture) { fixture.store.scheduledInsertErr = ErrScheduledCapacityReached },
			wantErr: ErrScheduledCapacityReached, wantReserves: 1,
		},
		{
			name: "exit2 InsertMessage error", envelope: broadcastEnvelope(),
			setup:   func(fixture broadcastFixture) { fixture.store.insertErr = genericErr },
			wantErr: genericErr, wantReserves: 1,
		},
		{
			name: "exit3 replace error", envelope: scheduledBroadcastEnvelope(),
			setup: func(fixture broadcastFixture) {
				fixture.store.getByKeyPresent, fixture.store.getByKeyResult = true, existingNormal
				fixture.store.replaceErr = genericErr
			},
			wantErr: genericErr, wantReserves: 1,
		},
		{
			name: "exit4 not found then lookup error", envelope: scheduledBroadcastEnvelope(),
			setup: func(fixture broadcastFixture) {
				fixture.store.replaceErr = ErrMessageNotFound
				fixture.store.getByKeySeq = []getByKeyStep{{message: existingNormal}, {err: findErr}}
			},
			wantErr: findErr, wantReserves: 1,
		},
		{
			name: "exit5 fell through then resolveTargets fails", envelope: scheduledBroadcastEnvelope(),
			options: broadcastFixtureOptions{publishers: &scriptedPublishers{results: []bool{true, false}}},
			setup: func(fixture broadcastFixture) {
				fixture.store.replaceErr = ErrMessageNotFound
				fixture.store.getByKeySeq = []getByKeyStep{{message: existingNormal}, {err: ErrMessageNotFound}}
			},
			wantErr: registry.ErrNoPublisher, wantReserves: 1,
		},
		{
			name: "exit5 fell through then insert fails", envelope: scheduledBroadcastEnvelope(),
			setup: func(fixture broadcastFixture) {
				fixture.store.replaceErr = ErrMessageNotFound
				fixture.store.getByKeySeq = []getByKeyStep{{message: existingNormal}, {err: ErrMessageNotFound}}
				fixture.store.scheduledInsertErr = genericErr
			},
			wantErr: genericErr, wantReserves: 1,
		},
		{
			name: "exit5 fell through then ErrTooManyScheduled", envelope: scheduledBroadcastEnvelope(),
			setup: func(fixture broadcastFixture) {
				fixture.store.replaceErr = ErrMessageNotFound
				fixture.store.getByKeySeq = []getByKeyStep{{message: existingNormal}, {err: ErrMessageNotFound}}
				fixture.store.scheduledInsertErr = ErrTooManyScheduled
			},
			wantErr: ErrTooManyScheduled, wantReserves: 1,
		},
		{
			name: "exit5 fell through then duplicate insert", envelope: scheduledBroadcastEnvelope(),
			setup: func(fixture broadcastFixture) {
				fixture.store.replaceErr = ErrMessageNotFound
				fixture.store.getByKeySeq = []getByKeyStep{{message: existingNormal}, {err: ErrMessageNotFound}}
				fixture.store.scheduledInsertDuplicate = true
			},
			wantDup: true, wantReserves: 1,
		},
		{
			name: "exit6 immediate duplicate", envelope: broadcastEnvelope(),
			setup: func(fixture broadcastFixture) { fixture.store.insertDuplicate = true }, wantDup: true, wantReserves: 1,
		},
		{
			name: "exit6 scheduled duplicate", envelope: scheduledBroadcastEnvelope(),
			setup: func(fixture broadcastFixture) { fixture.store.scheduledInsertDuplicate = true }, wantDup: true, wantReserves: 1,
		},
		{
			name: "exit7 replaced=false", envelope: scheduledBroadcastEnvelope(),
			setup: func(fixture broadcastFixture) {
				fixture.store.getByKeyPresent, fixture.store.getByKeyResult = true, existingNormal
				fixture.store.replaceReplaced = false
			},
			wantDup: true, wantReserves: 1,
		},
		{
			name: "exit8 not found then row found", envelope: scheduledBroadcastEnvelope(),
			setup: func(fixture broadcastFixture) {
				fixture.store.replaceErr = ErrMessageNotFound
				fixture.store.getByKeySeq = []getByKeyStep{{message: existingNormal}, {message: existingNormal}}
			},
			wantDup: true, wantReserves: 1,
		},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			fixture := newBroadcastFixture(testCase.options)
			testCase.setup(fixture)
			ctx, cancel := context.WithCancel(context.Background())
			cancel() // the request is already over; Release must still run
			stored, outcome, err := fixture.service.Submit(ctx, testCase.envelope)
			if testCase.wantErr != nil {
				if !errors.Is(err, testCase.wantErr) {
					subTest.Fatalf("error = %v, want %v", err, testCase.wantErr)
				}
			} else if err != nil || outcome.Duplicate != testCase.wantDup {
				subTest.Fatalf("Submit = (%v, %+v), want a duplicate and no error", err, outcome)
			}
			if testCase.name == "exit8 not found then row found" && !reflect.DeepEqual(stored, existingNormal) {
				subTest.Fatalf("exit 8 returned %+v, want the found row unchanged", stored)
			}
			if len(fixture.limiter.reserveCalls) != testCase.wantReserves {
				subTest.Fatalf("reserves = %d, want %d", len(fixture.limiter.reserveCalls), testCase.wantReserves)
			}
			if len(fixture.limiter.releaseCalls) != 1 {
				subTest.Fatalf("releases = %d, want exactly 1", len(fixture.limiter.releaseCalls))
			}
			release := fixture.limiter.releaseCalls[0]
			if release.appID != "urls4irl" || release.ctxErr != nil || !release.hasDeadline ||
				release.remaining <= 0 || release.remaining > broadcastlimit.ReleaseTimeout {
				subTest.Fatalf("release call = %+v, want a live ctx with a deadline", release)
			}
		})
	}
}

func TestSubmitBroadcastNoRefundOnSuccessOrReplay(testInstance *testing.T) {
	fixture := newBroadcastFixture(broadcastFixtureOptions{})
	if _, _, err := fixture.service.Submit(context.Background(), scheduledBroadcastEnvelope()); err != nil {
		testInstance.Fatalf("Submit: %v", err)
	}
	replay := newBroadcastFixture(broadcastFixtureOptions{})
	replay.store.getByKeyPresent = true
	replay.store.getByKeyResult = storedScheduledBroadcast()
	if _, outcome, err := replay.service.Submit(context.Background(), scheduledBroadcastEnvelope()); err != nil || !outcome.Duplicate {
		testInstance.Fatalf("replay = (%v, %+v)", err, outcome)
	}
	if len(fixture.limiter.releaseCalls) != 0 || len(replay.limiter.reserveCalls) != 0 || len(replay.limiter.releaseCalls) != 0 {
		testInstance.Fatalf("unexpected limiter traffic")
	}
}

func TestSubmitBroadcastReleaseFailureIsLoggedAndOriginalErrorKept(testInstance *testing.T) {
	fixture := newBroadcastFixture(broadcastFixtureOptions{})
	fixture.limiter.releaseErr = errors.New("release broke")
	fixture.store.scheduledInsertErr = ErrTooManyScheduled
	_, _, err := fixture.service.Submit(context.Background(), scheduledBroadcastEnvelope())
	if !errors.Is(err, ErrTooManyScheduled) {
		testInstance.Fatalf("error = %v, want ErrTooManyScheduled", err)
	}
	logs := fixture.logs.String()
	if strings.Count(logs, `level=ERROR msg="broadcast slot release failed"`) != 1 ||
		!strings.Contains(logs, "app_id=urls4irl") || !strings.Contains(logs, "error=\"release broke\"") {
		testInstance.Fatalf("release failure log wrong: %s", logs)
	}
}

func TestSubmitReplaceVanishedReservesExactlyOnce(testInstance *testing.T) {
	fixture := newBroadcastFixture(broadcastFixtureOptions{})
	fixture.store.replaceErr = ErrMessageNotFound
	fixture.store.getByKeySeq = []getByKeyStep{{message: scheduledNormalMessage()}, {err: ErrMessageNotFound}}
	_, outcome, err := fixture.service.Submit(context.Background(), scheduledBroadcastEnvelope())
	if err != nil || outcome.Duplicate {
		testInstance.Fatalf("Submit = (%v, %+v), want a fresh insert", err, outcome)
	}
	if len(fixture.limiter.reserveCalls) != 1 || len(fixture.limiter.releaseCalls) != 0 ||
		len(fixture.store.scheduledInsertCalls) != 1 {
		testInstance.Fatalf("reserves %d releases %d inserts %d, want 1, 0, 1",
			len(fixture.limiter.reserveCalls), len(fixture.limiter.releaseCalls), len(fixture.store.scheduledInsertCalls))
	}
}

func TestSubmitTargetKindInAcceptedLog(testInstance *testing.T) {
	cases := map[string]func(*Envelope){
		"route":       func(*Envelope) {},
		"destination": func(envelope *Envelope) { envelope.ToDestination = "ops_webhook" },
		"recipient": func(envelope *Envelope) {
			envelope.ToRecipient = "alice@example.com"
			envelope.Display = &Display{Title: "T"}
		},
	}
	for want, mutate := range cases {
		fixture := newBroadcastFixture(broadcastFixtureOptions{})
		fixture.resolver.err = nil
		fixture.resolver.result = []registry.ResolvedDestination{webhookDestination}
		envelope := validEnvelope()
		mutate(&envelope)
		if _, _, err := fixture.service.Submit(context.Background(), envelope); err != nil {
			testInstance.Fatalf("%s: %v", want, err)
		}
		if !strings.Contains(fixture.logs.String(), "target_kind="+want) {
			testInstance.Fatalf("%s: log lacks target_kind: %s", want, fixture.logs.String())
		}
	}
}
