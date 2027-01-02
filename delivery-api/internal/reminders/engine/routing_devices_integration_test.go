//go:build integration

package engine

// Several personal devices through the engine and the real message service on Postgres: one delivery per usable
// device, a device lost at the worst moment, a failed lookup, a crash reclaim and a sink that rejects one device.

import (
	"context"
	"errors"
	"maps"
	"reflect"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/dispatch"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/message"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/personal"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/sink"
)

const (
	sinkDrainBudget = 20 * time.Second
	sinkDrainPoll   = 25 * time.Millisecond
)

// aliceRoutingIDs seeds the group, one item and alice's opt-in naming every id for type st.
func (env *routingEnv) aliceRoutingIDs(routing string, ids ...int64) {
	env.t.Helper()
	sorted := slices.Clone(ids)
	slices.Sort(sorted)
	env.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{{key: "i1", typeID: "st", at: hourAgo()}},
		[]reminders.Preference{withTypeOverride(optedIn(hashAlice),
			reminders.PreferenceType{TypeID: "st", Routing: routing, PersonalDestinationIDs: sorted})})
}

func (env *routingEnv) webhooks(count int) []int64 {
	env.t.Helper()
	ids := make([]int64, 0, count)
	for range count {
		ids = append(ids, env.personalDestination(personal.TypeWebhook))
	}
	return ids
}

func (env *routingEnv) disable(id int64) {
	env.t.Helper()
	if changed, err := env.personal.DisableBySystem(env.ctx, id, "test"); err != nil || !changed {
		env.t.Fatalf("disable %d: changed=%v err=%v", id, changed, err)
	}
}

func (env *routingEnv) wantSentOnce(wantOutcome reminders.Outcome) string {
	env.t.Helper()
	row := env.wantFire(hashAlice, "st", reminders.StatusSent, "")
	if row.Outcome != wantOutcome {
		env.t.Fatalf("outcome = %s, want %s", row.Outcome, wantOutcome)
	}
	key := env.aliceKey()
	if env.messageCount(key) != 1 || env.totalMessages() != 1 {
		env.t.Fatalf("messages for key = %d, total = %d, want 1 and 1", env.messageCount(key), env.totalMessages())
	}
	return key
}

func TestRealSubmitSeveralDevicesGetOneDeliveryEach(t *testing.T) {
	for _, count := range []int{2, 3} {
		for _, routing := range []string{"personal", "both"} {
			t.Run(routing+"/"+string(rune('0'+count)), func(t *testing.T) {
				env := newRoutingEnv(t)
				ids := env.webhooks(count)
				env.aliceRoutingIDs(routing, ids...)

				env.tick()

				key := env.wantSentOnce(reminders.OutcomeSent)
				want := []string{}
				for _, id := range ids {
					want = append(want, personalDelivery(id, personal.TypeWebhook))
				}
				if routing == "both" {
					want = append(want, recipientDelivery)
				}
				env.wantDeliveries(key, want...)
			})
		}
	}
}

func TestRealSubmitOneDisabledDeviceTheOtherStillGetsIt(t *testing.T) {
	env := newRoutingEnv(t)
	ids := env.webhooks(2)
	env.disable(ids[0])
	env.aliceRoutingIDs("personal", ids...)

	env.tick()

	key := env.wantSentOnce(reminders.OutcomeSent)
	env.wantDeliveries(key, personalDelivery(ids[1], personal.TypeWebhook))
	env.wantVias(message.RecipientViaPersonal)
}

func TestRealSubmitPersonalAllDisabledStoresNothing(t *testing.T) {
	env := newRoutingEnv(t)
	ids := env.webhooks(2)
	env.disable(ids[0])
	env.disable(ids[1])
	env.aliceRoutingIDs("personal", ids...)

	env.tick()

	env.wantFire(hashAlice, "st", reminders.StatusFailed, reminders.ReasonDestinationUnavailable)
	// No id is usable, so the engine submits the named list and the real service refuses it.
	env.wantVias(message.RecipientViaPersonal)
	if env.totalMessages() != 0 {
		t.Fatalf("messages = %d, want 0", env.totalMessages())
	}
}

func TestRealSubmitBothOneOfTwoUnavailableIsNtfyPlusTheOther(t *testing.T) {
	env := newRoutingEnv(t)
	usable := env.personalDestination(personal.TypeWebhook)
	gone := env.personalDestination(personal.TypeWebhook)
	env.disable(gone)
	env.aliceRoutingIDs("both", usable, gone)

	env.tick()

	key := env.wantSentOnce(reminders.OutcomeSent)
	env.wantDeliveries(key, recipientDelivery, personalDelivery(usable, personal.TypeWebhook))
	env.wantVias(message.RecipientViaBoth)
}

// disablingLookup wraps the real lookup and disables one destination right after the first answer, so the engine
// submits an id that was usable a moment ago.
type disablingLookup struct {
	inner  PersonalDestinations
	env    *routingEnv
	victim int64
	once   sync.Once
}

func (lookup *disablingLookup) UsableTargets(ctx context.Context, appID, personHash string, ids []int64) ([]personal.Target, error) {
	targets, err := lookup.inner.UsableTargets(ctx, appID, personHash, ids)
	lookup.once.Do(func() { lookup.env.disable(lookup.victim) })
	return targets, err
}

func TestRealSubmitDeviceLostBetweenLookupAndSubmit(t *testing.T) {
	for _, routing := range []string{"personal", "both"} {
		t.Run(routing, func(t *testing.T) {
			env := newRoutingEnv(t)
			ids := env.webhooks(3)
			env.engine.config.Personal = &disablingLookup{inner: env.personalService, env: env, victim: ids[1]}
			env.aliceRoutingIDs(routing, ids...)

			env.tick()

			key := env.wantSentOnce(reminders.OutcomeSent)
			want := []string{personalDelivery(ids[0], personal.TypeWebhook), personalDelivery(ids[2], personal.TypeWebhook)}
			via := message.RecipientViaPersonal
			if routing == "both" {
				want = append(want, recipientDelivery)
				via = message.RecipientViaBoth
			}
			env.wantDeliveries(key, want...)
			// The first submit is refused whole and stores nothing; the resubmit reuses the period key.
			env.wantVias(via, via)
			if got := env.recorder.duplicates(); !reflect.DeepEqual(got, []bool{false, false}) {
				t.Fatalf("duplicates = %v, want [false false]", got)
			}
		})
	}
}

// failingLookup answers with an error until healed.
type failingLookup struct {
	inner  PersonalDestinations
	mutex  sync.Mutex
	failed bool
}

func (lookup *failingLookup) UsableTargets(ctx context.Context, appID, personHash string, ids []int64) ([]personal.Target, error) {
	lookup.mutex.Lock()
	failed := lookup.failed
	lookup.mutex.Unlock()
	if failed {
		return nil, errors.New("lookup down")
	}
	return lookup.inner.UsableTargets(ctx, appID, personHash, ids)
}

func TestRealSubmitFailedLookupSendsNothingThenOnce(t *testing.T) {
	env := newRoutingEnv(t)
	ids := env.webhooks(2)
	lookup := &failingLookup{inner: env.personalService, failed: true}
	env.engine.config.Personal = lookup
	env.aliceRoutingIDs("both", ids...)

	env.tick()

	env.wantFire(hashAlice, "st", reminders.StatusFailed, reminders.ReasonSendFailed)
	if env.totalMessages() != 0 || len(env.recorder.viaCalls()) != 0 {
		t.Fatalf("messages = %d submits = %d, want none", env.totalMessages(), len(env.recorder.viaCalls()))
	}

	lookup.mutex.Lock()
	lookup.failed = false
	lookup.mutex.Unlock()
	env.clock.Advance(time.Hour)
	env.tick()

	key := env.wantSentOnce(reminders.OutcomeSent)
	env.wantDeliveries(key, recipientDelivery, personalDelivery(ids[0], personal.TypeWebhook), personalDelivery(ids[1], personal.TypeWebhook))
}

// A crash between the send and the fire record, with only some of the named ids still usable: the reclaim looks
// the period key up first and adds no delivery.
func TestRealSubmitCrashReclaimWithSomeIDsUsableAddsNoDelivery(t *testing.T) {
	env := newRoutingEnv(t)
	ids := env.webhooks(2)
	env.disable(ids[1])
	seeded := env.reclaimAfterCrashIDs(ids...)

	env.wantReclaimedSentOnce(seeded)
}

// reclaimAfterCrashIDs is reclaimAfterCrash for a list of ids.
func (env *routingEnv) reclaimAfterCrashIDs(ids ...int64) reminders.Fire {
	env.t.Helper()
	env.aliceRoutingIDs("both", ids...)
	slot := time.Date(2026, 3, 10, 8, 0, 0, 0, time.UTC)
	seeded := env.seedClaimed(hashAlice, dateMar10, slot, false, testNow.Add(-time.Minute))
	_, _, preErr := env.service.Submit(env.ctx, message.Envelope{
		AppID: testApp, Channel: Channel, IdempotencyKey: seeded.PeriodKey, ToRecipient: hashAlice,
		ToRecipientVia: message.RecipientViaNtfy, Payload: []byte(`{"order":42}`),
		Display: &message.Display{Title: "Hello", Body: "Body"},
	})
	if preErr != nil {
		env.t.Fatalf("pre-store the ntfy-only message: %v", preErr)
	}
	env.clock.Advance(ReclaimTimeout)
	if _, tickErr := env.engine.Tick(env.ctx); tickErr != nil {
		env.t.Fatalf("tick: %v", tickErr)
	}
	return seeded
}

// rejectingSink accepts every delivery except the one to rejectName, which it refuses as permanently invalid.
type rejectingSink struct {
	rejectName string
	mutex      sync.Mutex
	attempts   map[string]int
}

func (stub *rejectingSink) Deliver(_ context.Context, destination registry.ResolvedDestination, _ sink.Request) sink.Outcome {
	stub.mutex.Lock()
	stub.attempts[destination.Name]++
	stub.mutex.Unlock()
	if destination.Name == stub.rejectName {
		return sink.Outcome{Err: sink.ErrInvalidDelivery}
	}
	return sink.Outcome{StatusCode: 204}
}

func (env *routingEnv) deliveryStates(key string) map[string]string {
	env.t.Helper()
	rows, err := env.pool.Query(env.ctx, `SELECT d.destination_name, d.state FROM message_deliveries d
JOIN messages m ON m.id = d.message_id WHERE m.app_id = $1 AND m.idempotency_key = $2`, testApp, key)
	if err != nil {
		env.t.Fatalf("list delivery states: %v", err)
	}
	defer rows.Close()
	states := map[string]string{}
	for rows.Next() {
		var name, state string
		if scanErr := rows.Scan(&name, &state); scanErr != nil {
			env.t.Fatalf("scan delivery state: %v", scanErr)
		}
		states[name] = state
	}
	if rows.Err() != nil {
		env.t.Fatalf("delivery state rows: %v", rows.Err())
	}
	return states
}

func TestRealSubmitSinkRejectingOneDeviceLeavesTheOthersDelivered(t *testing.T) {
	env := newRoutingEnv(t)
	ids := env.webhooks(3)
	env.aliceRoutingIDs("personal", ids...)
	env.tick()
	key := env.wantSentOnce(reminders.OutcomeSent)
	rejected := personal.PersonalDeliveryName(ids[1])
	stub := &rejectingSink{rejectName: rejected, attempts: map[string]int{}}

	worker := dispatch.NewWorker(dispatch.WorkerConfig{
		Queue: message.NewPGStore(env.pool), Resolver: env.registry, Personal: env.personalService,
		Sinks:  map[string]sink.Sink{registry.TypeWebhook: stub},
		Logger: env.engine.config.Logger, Concurrency: 2, PollInterval: sinkDrainPoll,
	})
	workerCtx, stopWorker := context.WithCancel(env.ctx)
	workerDone := make(chan struct{})
	go func() {
		defer close(workerDone)
		worker.Run(workerCtx)
	}()
	defer func() {
		stopWorker()
		<-workerDone
	}()

	want := map[string]string{
		personal.PersonalDeliveryName(ids[0]): message.StateDelivered,
		rejected:                              message.StateDead,
		personal.PersonalDeliveryName(ids[2]): message.StateDelivered,
	}
	deadline := time.Now().Add(sinkDrainBudget)
	var got map[string]string
	for time.Now().Before(deadline) {
		got = env.deliveryStates(key)
		if reflect.DeepEqual(got, want) {
			break
		}
		time.Sleep(sinkDrainPoll)
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("delivery states = %v, want %v", got, want)
	}

	// Each device was attempted exactly once: the rejection is not retried and no sibling is sent twice.
	stub.mutex.Lock()
	attempts := maps.Clone(stub.attempts)
	stub.mutex.Unlock()
	wantAttempts := map[string]int{
		personal.PersonalDeliveryName(ids[0]): 1, rejected: 1, personal.PersonalDeliveryName(ids[2]): 1,
	}
	if !reflect.DeepEqual(attempts, wantAttempts) {
		t.Fatalf("sink attempts = %v, want %v", attempts, wantAttempts)
	}

	// Nothing is sent in the rejected device's place: no new message, no new submit, no new delivery.
	env.clock.Advance(time.Hour)
	env.tick()
	if env.totalMessages() != 1 || len(env.recorder.viaCalls()) != 1 {
		t.Fatalf("messages = %d submits = %d, want 1 and 1", env.totalMessages(), len(env.recorder.viaCalls()))
	}
	env.wantDeliveries(key, personalDelivery(ids[0], personal.TypeWebhook), personalDelivery(ids[1], personal.TypeWebhook), personalDelivery(ids[2], personal.TypeWebhook))
}

// A submit refused with the personal sentinel stores no message row for the period key.
func TestRealSubmitRefusedForUnavailableStoresNoMessageRow(t *testing.T) {
	env := newRoutingEnv(t)
	ids := env.webhooks(1)
	env.disable(ids[0])
	key := env.aliceKey()

	_, _, err := env.service.Submit(env.ctx, message.Envelope{
		AppID: testApp, Channel: Channel, IdempotencyKey: key, ToRecipient: hashAlice,
		ToRecipientVia: message.RecipientViaPersonal, ToPersonalDestinationIDs: ids,
		Payload: []byte(`{"order":42}`), Display: &message.Display{Title: "Hello", Body: "Body"},
	})
	if !errors.Is(err, message.ErrPersonalDestinationUnavailable) {
		t.Fatalf("submit error = %v, want ErrPersonalDestinationUnavailable", err)
	}
	if env.messageCount(key) != 0 || env.totalMessages() != 0 {
		t.Fatalf("messages for key = %d, total = %d, want 0 and 0", env.messageCount(key), env.totalMessages())
	}
}
