//go:build integration

package engine

// P7 routing against the real message.Service, registry.Service and personal.Service on one isolated
// Postgres schema (no fake Messages): the both-to-ntfy fallback, the personal and group
// destination_unavailable refusals, and the crash-reclaim Duplicate paths.

import (
	"context"
	"log/slog"
	"reflect"
	"slices"
	"sync"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/message"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/personal"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/seal"
)

const (
	// danglingPersonalID is a personal destination id no row has.
	danglingPersonalID = int64(987654)
	groupWebhookURL    = "https://hooks.example.com/room"
)

// typeSupport adapts a supported-type set to personal.TypeSupport.
type typeSupport map[string]bool

func (set typeSupport) Supports(destinationType string) bool { return set[destinationType] }

// publisherStub says every app has a publisher token.
type publisherStub struct{}

func (publisherStub) HasPublisher(context.Context, string) (bool, error) { return true, nil }

// urlCheckerStub accepts every app-supplied URL (no DNS in the test).
type urlCheckerStub struct{}

func (urlCheckerStub) CheckDestinationSecrets(context.Context, string, map[string]string) error {
	return nil
}

// recordingMessages passes every Submit through to the real service and records the envelope and the
// outcome, so a test can assert how many calls the engine made and in which shape.
type recordingMessages struct {
	inner Messages
	mutex sync.Mutex
	vias  []message.RecipientVia
	dups  []bool
}

func (recorder *recordingMessages) Submit(ctx context.Context, envelope message.Envelope) (message.StoredMessage, message.SubmitOutcome, error) {
	stored, outcome, err := recorder.inner.Submit(ctx, envelope)
	recorder.mutex.Lock()
	defer recorder.mutex.Unlock()
	recorder.vias = append(recorder.vias, envelope.ToRecipientVia)
	recorder.dups = append(recorder.dups, outcome.Duplicate)
	return stored, outcome, err
}

func (recorder *recordingMessages) viaCalls() []message.RecipientVia {
	recorder.mutex.Lock()
	defer recorder.mutex.Unlock()
	return slices.Clone(recorder.vias)
}

func (recorder *recordingMessages) duplicates() []bool {
	recorder.mutex.Lock()
	defer recorder.mutex.Unlock()
	return slices.Clone(recorder.dups)
}

// routingEnv is the unit fixture with its engine rewired to the real services.
type routingEnv struct {
	*fixture
	ctx      context.Context
	pool     *pgxpool.Pool
	personal *personal.PGStore
	registry *registry.Service
	service  *message.Service
	recorder *recordingMessages
	// personalService is the real usable-destination lookup and the dispatch worker's personal resolver.
	personalService *personal.Service
}

func newRoutingEnv(t *testing.T) *routingEnv {
	t.Helper()
	fix, pool, _ := newPGFixture(t)
	ctx, cancel := context.WithTimeout(context.Background(), pgEngineBudget)
	t.Cleanup(cancel)
	logger := slog.New(slog.DiscardHandler)
	sealer, sealErr := seal.New([]byte("0123456789abcdef0123456789abcdef"))
	if sealErr != nil {
		t.Fatalf("seal.New: %v", sealErr)
	}
	// ntfy and webhook have sinks; webpush does not, which is what makes a webpush personal destination
	// unavailable.
	supported := map[string]bool{registry.TypeNtfy: true, registry.TypeWebhook: true}
	personalStore := personal.NewPGStore(pool, sealer)
	registryService := registry.NewService(registry.NewPGStore(pool), sealer, logger, registry.WithURLChecker(urlCheckerStub{}))
	personalService := personal.NewService(personalStore, sealer, logger, personal.WithTypeSupport(typeSupport(supported)))
	service := message.NewService(message.ServiceConfig{
		Store:           message.NewPGStore(pool),
		Resolver:        registryService,
		PersonalTargets: personalService,
		Publishers:      publisherStub{},
		SupportedTypes:  supported,
		Logger:          logger,
	})
	recorder := &recordingMessages{inner: service}
	engine, newErr := New(Config{
		Store: fix.store, Messages: recorder, Destinations: registryService, Personal: personalService, Now: fix.clock.Now,
		Logger: slog.New(slog.NewTextHandler(fix.logs, nil)),
	})
	if newErr != nil {
		t.Fatalf("new engine: %v", newErr)
	}
	fix.engine = engine
	return &routingEnv{
		fixture: fix, ctx: ctx, pool: pool, personal: personalStore, registry: registryService,
		service: service, recorder: recorder, personalService: personalService,
	}
}

// personalDestination stores an enabled, opted-in personal destination of destinationType for alice.
func (env *routingEnv) personalDestination(destinationType string) int64 {
	env.t.Helper()
	input := personal.NewDestination{
		PersonHash: hashAlice, RegisteredByAppID: testApp, Label: destinationType, Type: destinationType, OptIn: true,
	}
	switch destinationType {
	case personal.TypeWebpush:
		input.Config = map[string]string{"device": "Pixel"}
		input.Secrets = map[string]string{
			"endpoint": "https://fcm.googleapis.com/fcm/send/fixture-token-0001",
			"p256dh":   "BFFcPW6545a5BNP-yn9U_c0MwemXvzddylFa0KbDtANfRTa-OlDzGPv5pUdZAqIhUCvvDVfgjFOyzApW8X2fk1Q",
			"auth":     "AAECAwQFBgcICQoLDA0ODw",
		}
	default:
		input.Secrets = map[string]string{
			"url": "https://hooks.example.com/alice", "signing_secret": "personal-signing-secret-0123456789abcdef",
		}
	}
	row, err := env.personal.Insert(env.ctx, input)
	if err != nil {
		env.t.Fatalf("insert %s personal destination: %v", destinationType, err)
	}
	return row.ID
}

// aliceRouting seeds the group, one item and alice's opt-in with the routing override for type st.
func (env *routingEnv) aliceRouting(routing string, personalID *int64) {
	env.t.Helper()
	env.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{{key: "i1", typeID: "st", at: hourAgo()}},
		[]reminders.Preference{withTypeOverride(optedIn(hashAlice),
			reminders.PreferenceType{TypeID: "st", Routing: routing, PersonalDestinationIDs: idList(personalID)})})
}

func (env *routingEnv) aliceKey() string {
	_, key := digestKeys(testApp, hashAlice, "st", dateMar10)
	return key
}

func (env *routingEnv) messageCount(key string) int {
	env.t.Helper()
	var rows int
	if err := env.pool.QueryRow(env.ctx, `SELECT count(*) FROM messages WHERE app_id = $1 AND idempotency_key = $2`,
		testApp, key).Scan(&rows); err != nil {
		env.t.Fatalf("count messages: %v", err)
	}
	return rows
}

func (env *routingEnv) totalMessages() int {
	env.t.Helper()
	var rows int
	if err := env.pool.QueryRow(env.ctx, `SELECT count(*) FROM messages`).Scan(&rows); err != nil {
		env.t.Fatalf("count all messages: %v", err)
	}
	return rows
}

// deliveries lists "name/type" of every delivery of the message stored under key, sorted.
func (env *routingEnv) deliveries(key string) []string {
	env.t.Helper()
	rows, err := env.pool.Query(env.ctx, `SELECT d.destination_name, d.destination_type FROM message_deliveries d
JOIN messages m ON m.id = d.message_id WHERE m.app_id = $1 AND m.idempotency_key = $2`, testApp, key)
	if err != nil {
		env.t.Fatalf("list deliveries: %v", err)
	}
	defer rows.Close()
	found := []string{}
	for rows.Next() {
		var name, destinationType string
		if scanErr := rows.Scan(&name, &destinationType); scanErr != nil {
			env.t.Fatalf("scan delivery: %v", scanErr)
		}
		found = append(found, name+"/"+destinationType)
	}
	if rows.Err() != nil {
		env.t.Fatalf("deliveries rows: %v", rows.Err())
	}
	slices.Sort(found)
	return found
}

func (env *routingEnv) wantDeliveries(key string, want ...string) {
	env.t.Helper()
	want = slices.Sorted(slices.Values(want))
	if got := env.deliveries(key); !reflect.DeepEqual(got, want) {
		env.t.Fatalf("deliveries = %v, want %v", got, want)
	}
}

func (env *routingEnv) wantVias(want ...message.RecipientVia) {
	env.t.Helper()
	if got := env.recorder.viaCalls(); !reflect.DeepEqual(got, want) {
		env.t.Fatalf("submit vias = %v, want %v", got, want)
	}
}

const recipientDelivery = registry.RecipientDestinationName + "/" + registry.TypeNtfy

func personalDelivery(id int64, destinationType string) string {
	return personal.PersonalDeliveryName(id) + "/" + destinationType
}

func TestRealSubmitBothWithUnwiredWebPushFallsBackToNtfy(t *testing.T) {
	env := newRoutingEnv(t)
	id := env.personalDestination(personal.TypeWebpush)
	env.aliceRouting("both", &id)

	env.tick()

	row := env.wantFire(hashAlice, "st", reminders.StatusSent, "")
	if row.Outcome != reminders.OutcomeSentFallback {
		t.Fatalf("outcome = %s, want sent_fallback", row.Outcome)
	}
	// The first (both) call is refused whole and stores nothing; the ntfy-only retry stores one message.
	env.wantVias(message.RecipientViaBoth, message.RecipientViaNtfy)
	key := env.aliceKey()
	if env.messageCount(key) != 1 || env.totalMessages() != 1 {
		t.Fatalf("messages for key = %d, total = %d, want 1 and 1", env.messageCount(key), env.totalMessages())
	}
	env.wantDeliveries(key, recipientDelivery)
}

func TestRealSubmitPersonalWithUnwiredWebPushStoresNothing(t *testing.T) {
	env := newRoutingEnv(t)
	id := env.personalDestination(personal.TypeWebpush)
	env.aliceRouting("personal", &id)

	env.tick()

	row := env.wantFire(hashAlice, "st", reminders.StatusFailed, reminders.ReasonDestinationUnavailable)
	if row.Outcome != reminders.OutcomeFailed {
		t.Fatalf("outcome = %s, want failed", row.Outcome)
	}
	env.wantVias(message.RecipientViaPersonal)
	if env.totalMessages() != 0 {
		t.Fatalf("messages = %d, want 0 (no ntfy send for personal)", env.totalMessages())
	}
}

func TestRealSubmitBothWithAvailablePersonalSendsOnceToBothLegs(t *testing.T) {
	env := newRoutingEnv(t)
	id := env.personalDestination(personal.TypeWebhook)
	env.aliceRouting("both", &id)

	env.tick()

	row := env.wantFire(hashAlice, "st", reminders.StatusSent, "")
	if row.Outcome != reminders.OutcomeSent {
		t.Fatalf("outcome = %s, want sent", row.Outcome)
	}
	env.wantVias(message.RecipientViaBoth)
	key := env.aliceKey()
	if env.messageCount(key) != 1 || env.totalMessages() != 1 {
		t.Fatalf("messages for key = %d, total = %d, want 1 and 1 (no double send)", env.messageCount(key), env.totalMessages())
	}
	env.wantDeliveries(key, recipientDelivery, personalDelivery(id, personal.TypeWebhook))
}

// One usable and one unusable device: the engine sends to the usable one only, with no fallback and one message.
func TestRealSubmitBothWithOneUnusableDeviceSendsToTheOther(t *testing.T) {
	env := newRoutingEnv(t)
	usable := env.personalDestination(personal.TypeWebhook)
	unusable := env.personalDestination(personal.TypeWebpush)
	ids := []int64{usable, unusable}
	slices.Sort(ids)
	env.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{{key: "i1", typeID: "st", at: hourAgo()}},
		[]reminders.Preference{withTypeOverride(optedIn(hashAlice),
			reminders.PreferenceType{TypeID: "st", Routing: "both", PersonalDestinationIDs: ids})})

	env.tick()

	row := env.wantFire(hashAlice, "st", reminders.StatusSent, "")
	if row.Outcome != reminders.OutcomeSent {
		t.Fatalf("outcome = %s, want sent", row.Outcome)
	}
	env.wantVias(message.RecipientViaBoth)
	key := env.aliceKey()
	if env.messageCount(key) != 1 || env.totalMessages() != 1 {
		t.Fatalf("messages for key = %d, total = %d, want 1 and 1", env.messageCount(key), env.totalMessages())
	}
	env.wantDeliveries(key, recipientDelivery, personalDelivery(usable, personal.TypeWebhook))
}

// A dangling personal id is refused by the real Submit with the same sentinel as an unwired type, so
// both falls back and personal writes destination_unavailable.
func TestRealSubmitBothWithDanglingPersonalIDFallsBack(t *testing.T) {
	env := newRoutingEnv(t)
	id := danglingPersonalID
	env.aliceRouting("both", &id)

	env.tick()

	row := env.wantFire(hashAlice, "st", reminders.StatusSent, "")
	if row.Outcome != reminders.OutcomeSentFallback {
		t.Fatalf("outcome = %s, want sent_fallback", row.Outcome)
	}
	env.wantVias(message.RecipientViaBoth, message.RecipientViaNtfy)
	key := env.aliceKey()
	if env.messageCount(key) != 1 || env.totalMessages() != 1 {
		t.Fatalf("messages for key = %d, total = %d, want 1 and 1", env.messageCount(key), env.totalMessages())
	}
	env.wantDeliveries(key, recipientDelivery)
}

func TestRealSubmitPersonalWithDanglingPersonalIDStoresNothing(t *testing.T) {
	env := newRoutingEnv(t)
	id := danglingPersonalID
	env.aliceRouting("personal", &id)

	env.tick()

	env.wantFire(hashAlice, "st", reminders.StatusFailed, reminders.ReasonDestinationUnavailable)
	env.wantVias(message.RecipientViaPersonal)
	if env.totalMessages() != 0 {
		t.Fatalf("messages = %d, want 0", env.totalMessages())
	}
}

// A group with a pending app-owned destination and a healthy one: the pending one is refused before
// Submit and stores nothing, the healthy one stores one message addressed to its destination.
func TestRealSubmitGroupPendingDestinationRefusedHealthyOneSends(t *testing.T) {
	env := newRoutingEnv(t)
	pending, pendingErr := env.registry.CreateAppDestination(env.ctx, testApp, registry.DestinationInput{
		Name: testApp + "_room_pending", Type: registry.TypeWebhook, Kind: registry.KindBusiness,
	})
	if pendingErr != nil {
		t.Fatalf("create pending destination: %v", pendingErr)
	}
	healthy, healthyErr := env.registry.CreateAppDestination(env.ctx, testApp, registry.DestinationInput{
		Name: testApp + "_room_ready", Type: registry.TypeWebhook, Kind: registry.KindBusiness,
		Secrets: map[string]string{"url": groupWebhookURL, "signing_secret": "group-signing-secret-0123456789abcdef"},
	})
	if healthyErr != nil {
		t.Fatalf("create healthy destination: %v", healthyErr)
	}
	if !pending.Pending || healthy.Pending {
		t.Fatalf("pending flags = %v / %v, want true / false", pending.Pending, healthy.Pending)
	}
	env.batch(testApp, []reminders.Group{withDests(group(testGroup, hashAlice), gdest(pending.ID, "st"), gdest(healthy.ID, "st"))},
		[]itemSpec{{key: "i1", typeID: "st", at: hourAgo()}}, nil)

	env.tick()

	env.wantGroupFire(pending.ID, testGroup, "st", reminders.StatusFailed, reminders.ReasonDestinationUnavailable)
	env.wantGroupFire(healthy.ID, testGroup, "st", reminders.StatusSent, "")
	pendingKey := PeriodKey(DigestTuple(testApp, groupTarget(pending.ID), testGroup, "st", dateMar10))
	healthyKey := PeriodKey(DigestTuple(testApp, groupTarget(healthy.ID), testGroup, "st", dateMar10))
	if env.messageCount(pendingKey) != 0 || env.messageCount(healthyKey) != 1 || env.totalMessages() != 1 {
		t.Fatalf("messages pending/healthy/total = %d/%d/%d, want 0/1/1",
			env.messageCount(pendingKey), env.messageCount(healthyKey), env.totalMessages())
	}
	env.wantDeliveries(healthyKey, healthy.Name+"/"+registry.TypeWebhook)
	var toDestination string
	if err := env.pool.QueryRow(env.ctx, `SELECT to_destination FROM messages WHERE app_id = $1 AND idempotency_key = $2`,
		testApp, healthyKey).Scan(&toDestination); err != nil || toDestination != healthy.Name {
		t.Fatalf("to_destination = %q (err %v), want %q", toDestination, err, healthy.Name)
	}
	if got := env.recorder.viaCalls(); len(got) != 1 {
		t.Fatalf("submits = %d, want 1 (the pending group is refused before Submit)", len(got))
	}
}

// reclaimAfterCrash seeds alice's period as claimed by a tick that died after Submit stored the ntfy-only
// message (the F4 fallback outcome) but before the ledger write, then lets the reclaim timeout pass.
func (env *routingEnv) reclaimAfterCrash(personalID int64) reminders.Fire {
	env.t.Helper()
	return env.reclaimAfterCrashIDs(personalID)
}

func (env *routingEnv) wantReclaimedSentOnce(seeded reminders.Fire) {
	env.t.Helper()
	row := env.agedRow(seeded)
	if row.Status != reminders.StatusSent || row.Outcome != reminders.OutcomeSent || row.ID != seeded.ID {
		env.t.Fatalf("row = %+v, want the seeded row completed sent/sent", row)
	}
	// Submit looked the key up before resolving targets: exactly one call, a Duplicate, no fallback call.
	env.wantVias(message.RecipientViaBoth)
	if got := env.recorder.duplicates(); !reflect.DeepEqual(got, []bool{true}) {
		env.t.Fatalf("duplicates = %v, want [true]", got)
	}
	if env.messageCount(seeded.PeriodKey) != 1 || env.totalMessages() != 1 {
		env.t.Fatalf("messages for key = %d, total = %d, want 1 and 1", env.messageCount(seeded.PeriodKey), env.totalMessages())
	}
	env.wantDeliveries(seeded.PeriodKey, recipientDelivery)
}

func TestRealSubmitCrashReclaimDestinationNowAvailableCompletesSent(t *testing.T) {
	env := newRoutingEnv(t)
	seeded := env.reclaimAfterCrash(env.personalDestination(personal.TypeWebhook))
	env.wantReclaimedSentOnce(seeded)
}

func TestRealSubmitCrashReclaimDestinationStillUnavailableCompletesSent(t *testing.T) {
	env := newRoutingEnv(t)
	seeded := env.reclaimAfterCrash(env.personalDestination(personal.TypeWebpush))
	env.wantReclaimedSentOnce(seeded)
}
