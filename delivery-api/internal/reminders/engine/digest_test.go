package engine

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/message"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders/remindertest"
)

const (
	testApp    = "app1"
	testGroup  = "g1"
	hashAlice  = "aaaaaaaaaaaaaaaa"
	hashBob    = "bbbbbbbbbbbbbbbb"
	hashCarol  = "cccccccccccccccc"
	hashDave   = "dddddddddddddddd"
	hashLast   = "zzzzzzzzzzzzzzzz"
	catalogDoc = `{"version":1,"slot_minutes":15,"types":[
{"id":"st","kind":"digest","stages":["overdue"],"digest_window":"state","defaults":{"enabled":true},"templates":{"title":"{count} in {group}","body":"{list}{more}"}},
{"id":"sl","kind":"digest","stages":["overdue"],"digest_window":"since_last","defaults":{"enabled":true},"templates":{"title":"{count} in {group}","body":"{list}{more}"}},
{"id":"off","kind":"digest","stages":["overdue"],"digest_window":"state","defaults":{"enabled":false},"templates":{"title":"{count} in {group}","body":"{list}{more}"}},
{"id":"bad","kind":"digest","stages":["overdue"],"digest_window":"state","defaults":{"enabled":true},"templates":{"title":"{count} in {group}","body":"{more}"}}]}`
)

type lockedBuffer struct {
	mutex  sync.Mutex
	buffer bytes.Buffer
}

func (locked *lockedBuffer) Write(data []byte) (int, error) {
	locked.mutex.Lock()
	defer locked.mutex.Unlock()
	return locked.buffer.Write(data)
}

func (locked *lockedBuffer) String() string {
	locked.mutex.Lock()
	defer locked.mutex.Unlock()
	return locked.buffer.String()
}

type fakeClock struct {
	mutex sync.Mutex
	now   time.Time
}

func (clock *fakeClock) Now() time.Time {
	clock.mutex.Lock()
	defer clock.mutex.Unlock()
	return clock.now
}

func (clock *fakeClock) Advance(delta time.Duration) {
	clock.mutex.Lock()
	defer clock.mutex.Unlock()
	clock.now = clock.now.Add(delta)
}

// fakeMessages records envelopes and returns scripted outcomes.
type fakeMessages struct {
	mutex     sync.Mutex
	envelopes []message.Envelope
	deadlines []time.Duration
	script    func(call int, envelope message.Envelope) (message.SubmitOutcome, error)
}

func (fake *fakeMessages) Submit(ctx context.Context, envelope message.Envelope) (message.StoredMessage, message.SubmitOutcome, error) {
	fake.mutex.Lock()
	fake.envelopes = append(fake.envelopes, envelope)
	call := len(fake.envelopes)
	if deadline, ok := ctx.Deadline(); ok {
		fake.deadlines = append(fake.deadlines, time.Until(deadline))
	}
	script := fake.script
	fake.mutex.Unlock()
	if script == nil {
		return message.StoredMessage{}, message.SubmitOutcome{}, nil
	}
	outcome, err := script(call, envelope)
	return message.StoredMessage{}, outcome, err
}

func (fake *fakeMessages) calls() int {
	fake.mutex.Lock()
	defer fake.mutex.Unlock()
	return len(fake.envelopes)
}

type fixture struct {
	t         *testing.T
	store     *remindertest.Store
	recorder  *claimRecorder
	messages  *fakeMessages
	personals *fakePersonals
	clock     *fakeClock
	logs      *lockedBuffer
	engine    *Engine
}

// testNow is 10:00 UTC: the 08:00 slot is due (2 h old) and yesterday's is stale.
var testNow = time.Date(2026, 3, 10, 10, 0, 0, 0, time.UTC)

func newFixture(t *testing.T) *fixture {
	t.Helper()
	return newFixtureOn(t, reminders.NewMemStore())
}

// newFixtureOn is newFixture over any reminders.Store (the real-Postgres tests
// pass a PGStore).
func newFixtureOn(t *testing.T, inner reminders.Store) *fixture {
	t.Helper()
	recorder := &claimRecorder{Store: inner, keys: map[string]map[string]bool{}}
	fix := &fixture{
		t: t, store: remindertest.NewStore(recorder), recorder: recorder, messages: &fakeMessages{},
		clock: &fakeClock{now: testNow}, logs: &lockedBuffer{}, personals: &fakePersonals{},
	}
	engine, err := New(Config{
		Store: fix.store, Messages: fix.messages, Personal: fix.personals, Now: fix.clock.Now,
		Logger: slog.New(slog.NewTextHandler(fix.logs, nil)),
	})
	if err != nil {
		t.Fatalf("new engine: %v", err)
	}
	fix.engine = engine
	fix.putApp(testApp)
	return fix
}

func (fix *fixture) putApp(appID string) {
	fix.t.Helper()
	fix.putCatalog(appID, catalogDoc)
}

// putCatalog stores a catalog document for an app (catalogDoc or pingCatalogDoc).
func (fix *fixture) putCatalog(appID, doc string) {
	fix.t.Helper()
	catalog, err := reminders.ParseCatalog([]byte(doc))
	if err != nil {
		fix.t.Fatalf("catalog: %v", err)
	}
	if _, err := fix.store.PutCatalog(context.Background(), appID, catalog, testNow.Add(-72*time.Hour)); err != nil {
		fix.t.Fatalf("put catalog: %v", err)
	}
}

// itemSpec describes one test item. at is the instant of a single "overdue"
// stage; stages, when set, replaces it with named stages. url is optional.
type itemSpec struct {
	key, typeID, group, label, actor string
	audience                         []string
	at                               time.Time
	url                              string
	stages                           []reminders.Stage
}

func (fix *fixture) batch(appID string, groups []reminders.Group, items []itemSpec, prefs []reminders.Preference) {
	fix.t.Helper()
	batch := reminders.Batch{UpsertGroups: groups, UpsertPreferences: prefs}
	for _, spec := range items {
		group := spec.group
		if group == "" {
			group = testGroup
		}
		label := spec.label
		if label == "" {
			label = spec.key
		}
		stages := spec.stages
		if len(stages) == 0 {
			stages = []reminders.Stage{{Name: "overdue", At: spec.at}}
		}
		batch.UpsertItems = append(batch.UpsertItems, reminders.Item{
			Key: spec.key, GroupKey: group, TypeID: spec.typeID, Label: label, URL: spec.url,
			ActorPersonHash: spec.actor, Audience: spec.audience, Stages: stages,
		})
	}
	if _, err := fix.store.ApplyBatch(context.Background(), appID, batch, testNow.Add(-72*time.Hour)); err != nil {
		fix.t.Fatalf("apply batch: %v", err)
	}
}

func group(key string, members ...string) reminders.Group {
	return reminders.Group{Key: key, Label: "Home", TimeZone: "UTC", Members: members}
}

func optedIn(hash string) reminders.Preference {
	return reminders.Preference{PersonHash: hash, Enabled: true}
}

func (fix *fixture) tick() TickCounts {
	fix.t.Helper()
	counts, err := fix.engine.Tick(context.Background())
	if err != nil {
		fix.t.Fatalf("tick: %v", err)
	}
	return counts
}

func (fix *fixture) fire(appID, hash, typeID string, at time.Time) (reminders.Fire, bool) {
	fix.t.Helper()
	target := reminders.Target{Kind: reminders.TargetPerson, Ref: hash}
	date := at.Format(localDateLayout)
	key := PeriodKey(DigestTuple(appID, target, testGroup, typeID, date))
	rows, err := fix.store.FiresByPeriodKeys(context.Background(), appID, []string{key})
	if err != nil {
		fix.t.Fatalf("fires: %v", err)
	}
	row, ok := rows[key]
	return row, ok
}

func (fix *fixture) wantFire(hash, typeID string, status reminders.Status, reason reminders.Reason) reminders.Fire {
	fix.t.Helper()
	row, ok := fix.fire(testApp, hash, typeID, testNow)
	if !ok {
		fix.t.Fatalf("no row for %s/%s", hash, typeID)
	}
	if row.Status != status || row.Reason != reason {
		fix.t.Fatalf("row %s/%s = %s/%s, want %s/%s", hash, typeID, row.Status, row.Reason, status, reason)
	}
	return row
}

func (fix *fixture) cursor(typeID, groupKey string) time.Time {
	fix.t.Helper()
	cursor, err := fix.store.GetDigestCursor(context.Background(), reminders.CursorKey{
		AppID: testApp, Target: reminders.Target{Kind: reminders.TargetPerson, Ref: hashAlice}, GroupKey: groupKey, TypeID: typeID,
	})
	if err != nil {
		fix.t.Fatalf("cursor: %v", err)
	}
	return cursor.LastDigestAt
}

func (fix *fixture) hasCursor(hash, typeID, groupKey string) bool {
	_, err := fix.store.GetDigestCursor(context.Background(), reminders.CursorKey{
		AppID: testApp, Target: reminders.Target{Kind: reminders.TargetPerson, Ref: hash}, GroupKey: groupKey, TypeID: typeID,
	})
	return err == nil
}

func (fix *fixture) envelopeFor(hash string) message.Envelope {
	fix.t.Helper()
	fix.messages.mutex.Lock()
	defer fix.messages.mutex.Unlock()
	for _, envelope := range fix.messages.envelopes {
		if envelope.ToRecipient == hash {
			return envelope
		}
	}
	fix.t.Fatalf("no envelope for %s", hash)
	return message.Envelope{}
}

func (fix *fixture) countLogs(fragment string) int {
	return strings.Count(fix.logs.String(), fragment)
}

const truncationItems = 80

func hourAgo() time.Time { return testNow.Add(-time.Hour) }

func TestDigestSentOnceThenClosed(t *testing.T) {
	fix := newFixture(t)
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{{key: "i1", typeID: "st", at: hourAgo(), url: "https://example.com/i1"}}, []reminders.Preference{optedIn(hashAlice)})

	counts := fix.tick()
	if counts.Sent != 1 || counts.Candidates < 1 {
		t.Fatalf("counts = %+v", counts)
	}
	fix.clock.Advance(time.Minute)
	fix.tick()
	if fix.messages.calls() != 1 {
		t.Fatalf("calls = %d, want 1 (ClaimClosed)", fix.messages.calls())
	}
	envelope := fix.envelopeFor(hashAlice)
	row := fix.wantFire(hashAlice, "st", reminders.StatusSent, "")
	if envelope.IdempotencyKey != row.PeriodKey || envelope.Channel != Channel || envelope.ToRecipientVia != message.RecipientViaNtfy {
		t.Fatalf("envelope = %+v", envelope)
	}
	if envelope.Display == nil || envelope.Display.Priority != "default" || envelope.Display.URL != "" ||
		envelope.Display.Title != "1 in Home" || envelope.Display.Body != "- i1" {
		t.Fatalf("display = %+v", envelope.Display)
	}
	if envelope.DeliverAt != nil || envelope.Hold || envelope.AllowPendingDestination {
		t.Fatalf("envelope flags = %+v", envelope)
	}
	var payload digestPayload
	if err := json.Unmarshal(envelope.Payload, &payload); err != nil {
		t.Fatalf("payload: %v", err)
	}
	if payload.Reminder != (digestPayloadBody{Kind: "digest", Type: "st", Group: testGroup, Count: 1}) {
		t.Fatalf("payload = %+v", payload)
	}
	wantSlot := time.Date(2026, 3, 10, 8, 0, 0, 0, time.UTC)
	if !row.SlotAt.Equal(wantSlot) || row.Zone != "UTC" || row.UTCKeyed {
		t.Fatalf("slot/zone = %v %q %v", row.SlotAt, row.Zone, row.UTCKeyed)
	}
	if got := fix.cursor("st", testGroup); !got.Equal(testNow) {
		t.Fatalf("state cursor = %v, want first tick now", got)
	}
}

func TestDuplicateCompletesSentAndAdvancesCursor(t *testing.T) {
	fix := newFixture(t)
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{{key: "i1", typeID: "st", at: hourAgo()}}, []reminders.Preference{optedIn(hashAlice)})
	fix.messages.script = func(int, message.Envelope) (message.SubmitOutcome, error) {
		return message.SubmitOutcome{Duplicate: true}, nil
	}
	fix.tick()
	fix.wantFire(hashAlice, "st", reminders.StatusSent, "")
	if got := fix.cursor("st", testGroup); !got.Equal(testNow) {
		t.Fatalf("cursor = %v", got)
	}
	fix.clock.Advance(time.Minute)
	fix.tick()
	if fix.messages.calls() != 1 {
		t.Fatalf("calls = %d", fix.messages.calls())
	}
}

func TestSubmitErrorClasses(t *testing.T) {
	cases := []struct {
		name       string
		err        error
		status     reminders.Status
		reason     reminders.Reason
		wantAttemp int
	}{
		{"validation", &message.ValidationError{Message: "invalid x"}, reminders.StatusSkipped, reminders.ReasonInvalidMessage, 0},
		{"unsupported", message.ErrUnsupportedDestinationType, reminders.StatusSkipped, reminders.ReasonInvalidMessage, 0},
		{"no destination", message.ErrNoDestinationMatched, reminders.StatusSkipped, reminders.ReasonRecipientRefused, 0},
		{"generic", errors.New("boom"), reminders.StatusFailed, reminders.ReasonSendFailed, 1},
		{"no publisher", registry.ErrNoPublisher, reminders.StatusFailed, reminders.ReasonSendFailed, 1},
		{"personal unavailable on ntfy routing", message.ErrPersonalDestinationUnavailable, reminders.StatusFailed, reminders.ReasonSendFailed, 1},
		{"registry sentinel on a person candidate", registry.ErrDestinationDisabled, reminders.StatusFailed, reminders.ReasonSendFailed, 1},
		{"wrapped validation", fmt.Errorf("wrap: %w", &message.ValidationError{Message: "invalid y"}), reminders.StatusSkipped, reminders.ReasonInvalidMessage, 0},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			fix := newFixture(t)
			fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
				[]itemSpec{{key: "i1", typeID: "st", at: hourAgo()}}, []reminders.Preference{optedIn(hashAlice)})
			fix.messages.script = func(int, message.Envelope) (message.SubmitOutcome, error) {
				return message.SubmitOutcome{}, testCase.err
			}
			fix.tick()
			row := fix.wantFire(hashAlice, "st", testCase.status, testCase.reason)
			if row.Attempts != testCase.wantAttemp {
				t.Fatalf("attempts = %d, want %d", row.Attempts, testCase.wantAttemp)
			}
			if fix.hasCursor(hashAlice, "st", testGroup) && !fix.cursor("st", testGroup).Equal(testNow) {
				t.Fatalf("cursor moved on a refused send")
			}
			if testCase.status == reminders.StatusFailed && fix.countLogs("step=submit ") != 1 {
				t.Fatalf("missing step=submit log: %s", fix.logs.String())
			}
		})
	}
}

func TestSubmitTimeoutIsSendFailed(t *testing.T) {
	fix := newFixture(t)
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{{key: "i1", typeID: "st", at: hourAgo()}}, []reminders.Preference{optedIn(hashAlice)})
	fix.messages.script = func(int, message.Envelope) (message.SubmitOutcome, error) {
		return message.SubmitOutcome{}, context.DeadlineExceeded
	}
	fix.tick()
	fix.wantFire(hashAlice, "st", reminders.StatusFailed, reminders.ReasonSendFailed)
	if len(fix.messages.deadlines) != 1 || fix.messages.deadlines[0] > SubmitTimeout || fix.messages.deadlines[0] < SubmitTimeout-5*time.Second {
		t.Fatalf("deadline = %v, want about %v", fix.messages.deadlines, SubmitTimeout)
	}
}

func TestShutdownDuringSubmitCompletesNothing(t *testing.T) {
	fix := newFixture(t)
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{{key: "i1", typeID: "st", at: hourAgo()}}, []reminders.Preference{optedIn(hashAlice)})
	ctx, cancel := context.WithCancel(context.Background())
	fix.messages.script = func(int, message.Envelope) (message.SubmitOutcome, error) {
		cancel()
		return message.SubmitOutcome{}, context.Canceled
	}
	_, err := fix.engine.Tick(ctx)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("tick err = %v", err)
	}
	fix.wantFire(hashAlice, "st", reminders.StatusClaimed, "")
	if fix.countLogs("step=submit ") != 0 || fix.countLogs("level=ERROR") != 0 {
		t.Fatalf("shutdown logged a failure: %s", fix.logs.String())
	}
}

func TestCanceledErrorWithLiveContextIsSendFailed(t *testing.T) {
	fix := newFixture(t)
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{{key: "i1", typeID: "st", at: hourAgo()}}, []reminders.Preference{optedIn(hashAlice)})
	fix.messages.script = func(int, message.Envelope) (message.SubmitOutcome, error) {
		return message.SubmitOutcome{}, context.Canceled
	}
	fix.tick()
	fix.wantFire(hashAlice, "st", reminders.StatusFailed, reminders.ReasonSendFailed)
}

func TestPrecedenceAndFilters(t *testing.T) {
	fix := newFixture(t)
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice, hashBob, hashCarol, hashDave)},
		[]itemSpec{
			{key: "i1", typeID: "st", at: hourAgo(), audience: []string{hashAlice, hashCarol}},
			{key: "i2", typeID: "st", at: hourAgo(), actor: hashDave},
		},
		[]reminders.Preference{
			// alice sees both; bob has no row (not opted in); carol mutes i1; dave authored i2.
			optedIn(hashAlice),
			{PersonHash: hashCarol, Enabled: true, Items: []reminders.PreferenceItem{{ItemKey: "i1", Muted: true}}},
			optedIn(hashDave),
		})
	fix.tick()
	if body := fix.envelopeFor(hashAlice).Display.Body; body != "- i1\n- i2" {
		t.Fatalf("alice body = %q", body)
	}
	if body := fix.envelopeFor(hashCarol).Display.Body; body != "- i2" {
		t.Fatalf("carol body = %q", body)
	}
	fix.wantFire(hashBob, "st", reminders.StatusSkipped, reminders.ReasonNotOptedIn)
	fix.wantFire(hashDave, "st", reminders.StatusSkipped, reminders.ReasonEmpty)
	for _, envelope := range fix.messages.envelopes {
		if envelope.ToRecipient == hashBob || envelope.ToRecipient == hashDave {
			t.Fatalf("excluded person got an envelope: %+v", envelope)
		}
	}
	// Dave's audience-less item i1 is not for him (audience), i2 is his own.
	// Precedence: not opted in beats disabled; empty beats missing template.
	disabledOff := false
	fix.batch(testApp, nil, nil, []reminders.Preference{
		{PersonHash: hashBob, Enabled: false, Types: []reminders.PreferenceType{{TypeID: "off", Enabled: &disabledOff}}},
	})
	fix.clock.Advance(time.Minute)
	fix.tick()
	fix.wantFire(hashBob, "off", reminders.StatusSkipped, reminders.ReasonNotOptedIn)
	fix.wantFire(hashAlice, "off", reminders.StatusSkipped, reminders.ReasonDisabled)
	fix.wantFire(hashAlice, "bad", reminders.StatusSkipped, reminders.ReasonEmpty)
}

func TestBadTemplateWritesFailedMissingTemplate(t *testing.T) {
	fix := newFixture(t)
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{{key: "i1", typeID: "bad", at: hourAgo()}}, []reminders.Preference{optedIn(hashAlice)})
	counts := fix.tick()
	fix.wantFire(hashAlice, "bad", reminders.StatusFailed, reminders.ReasonMissingTemplate)
	if counts.Failed != 1 {
		t.Fatalf("counts = %+v", counts)
	}
	for _, envelope := range fix.messages.envelopes {
		if strings.Contains(string(envelope.Payload), `"bad"`) {
			t.Fatalf("envelope for a bad template: %+v", envelope)
		}
	}
	if fix.countLogs("step=compose") != 1 {
		t.Fatalf("compose log missing: %s", fix.logs.String())
	}
}

func manyMembers(count int) []string {
	const alphabet = "abcdefghijklmnopqrstuvwxyz234567"
	members := make([]string, count)
	for index := range members {
		members[index] = fmt.Sprintf("m%c%c%s", alphabet[index/32], alphabet[index%32], strings.Repeat("a", 13))
	}
	return members
}

func prefsFor(members []string) []reminders.Preference {
	prefs := make([]reminders.Preference, len(members))
	for index, member := range members {
		prefs[index] = optedIn(member)
	}
	return prefs
}

func TestAttemptBoundConsecutiveFailures(t *testing.T) {
	fix := newFixture(t)
	fix.putApp("app2")
	members := manyMembers(MaxConsecutiveSubmitFailures + 3)
	all := append(append([]string{}, members...), hashLast)
	fix.batch(testApp, []reminders.Group{group(testGroup, all...)},
		[]itemSpec{{key: "i1", typeID: "st", at: hourAgo()}}, prefsFor(members))
	fix.batch("app2", []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{{key: "i1", typeID: "st", at: hourAgo()}}, []reminders.Preference{optedIn(hashAlice)})
	fix.messages.script = func(_ int, envelope message.Envelope) (message.SubmitOutcome, error) {
		if envelope.AppID == testApp {
			return message.SubmitOutcome{}, errors.New("down")
		}
		return message.SubmitOutcome{}, nil
	}
	counts := fix.tick()
	appOneCalls := 0
	for _, envelope := range fix.messages.envelopes {
		if envelope.AppID == testApp {
			appOneCalls++
		}
	}
	if appOneCalls != MaxConsecutiveSubmitFailures {
		t.Fatalf("app1 submit calls = %d, want %d", appOneCalls, MaxConsecutiveSubmitFailures)
	}
	for _, member := range members[MaxConsecutiveSubmitFailures:] {
		if _, ok := fix.fire(testApp, member, "st", testNow); ok {
			t.Fatalf("bounded candidate %s has a row", member)
		}
	}
	fix.wantFire(hashLast, "st", reminders.StatusSkipped, reminders.ReasonNotOptedIn)
	if _, ok := fix.fire("app2", hashAlice, "st", testNow); !ok {
		t.Fatal("app2 was affected by app1's bound")
	}
	if counts.BoundedApps != 1 || fix.countLogs("step=submit_bound") != 1 || fix.countLogs("bounded_apps=1") != 1 {
		t.Fatalf("bounded accounting: %+v\n%s", counts, fix.logs.String())
	}
	if !strings.Contains(fix.logs.String(), "app=app1 attempts=5") {
		t.Fatalf("submit_bound log lacks app/count: %s", fix.logs.String())
	}

	// The next tick (past the retry spacing) picks the remaining candidates up.
	fix.messages.script = nil
	fix.clock.Advance(20 * time.Minute)
	counts = fix.tick()
	if counts.BoundedApps != 0 || fix.countLogs("bounded_apps=0") != 1 {
		t.Fatalf("second tick counts = %+v", counts)
	}
	for _, member := range members {
		fix.wantFire(member, "st", reminders.StatusSent, "")
	}
}

func TestInvalidMessageDoesNotCountTowardBreaker(t *testing.T) {
	fix := newFixture(t)
	members := manyMembers(MaxConsecutiveSubmitFailures + 4)
	fix.batch(testApp, []reminders.Group{group(testGroup, members...)},
		[]itemSpec{{key: "i1", typeID: "st", at: hourAgo()}}, prefsFor(members))
	fix.messages.script = func(call int, _ message.Envelope) (message.SubmitOutcome, error) {
		if call <= 4 {
			return message.SubmitOutcome{}, &message.ValidationError{Message: "invalid z"}
		}
		return message.SubmitOutcome{}, errors.New("down")
	}
	fix.tick()
	if got, want := fix.messages.calls(), 4+MaxConsecutiveSubmitFailures; got != want {
		t.Fatalf("calls = %d, want %d", got, want)
	}
}

func TestAlternatingFailuresStopAtMaxAttempts(t *testing.T) {
	fix := newFixture(t)
	members := manyMembers(MaxSubmitAttemptsPerAppTick + 5)
	bigCap := 1000
	fix.store.SetAppSettings(testApp, reminders.AppSettings{SendCapOverride: &bigCap})
	fix.batch(testApp, []reminders.Group{group(testGroup, members...)},
		[]itemSpec{{key: "i1", typeID: "st", at: hourAgo()}}, prefsFor(members))
	fix.messages.script = func(call int, _ message.Envelope) (message.SubmitOutcome, error) {
		if call%2 == 1 {
			return message.SubmitOutcome{}, errors.New("down")
		}
		return message.SubmitOutcome{}, nil
	}
	counts := fix.tick()
	if fix.messages.calls() != MaxSubmitAttemptsPerAppTick || counts.BoundedApps != 1 {
		t.Fatalf("calls = %d counts = %+v", fix.messages.calls(), counts)
	}
}

func TestTopicLengthWarning(t *testing.T) {
	fix := newFixture(t)
	fix.putApp(strings.Repeat("a", 37))
	fix.tick()
	if fix.countLogs("step=topic_length") != 0 {
		t.Fatalf("37-char id warned: %s", fix.logs.String())
	}
	fix.putApp(strings.Repeat("b", 38))
	fix.tick()
	if fix.countLogs("step=topic_length") != 1 {
		t.Fatalf("38-char id did not warn once: %s", fix.logs.String())
	}
}

func TestUnknownPreferenceOverridesChangeNothing(t *testing.T) {
	fix := newFixture(t)
	enabled := true
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{{key: "i1", typeID: "st", at: hourAgo()}},
		[]reminders.Preference{{
			PersonHash: hashAlice, Enabled: true,
			Types: []reminders.PreferenceType{{TypeID: "bad", Enabled: &enabled}},
			Items: []reminders.PreferenceItem{{ItemKey: "nosuch", Enabled: &enabled}},
		}})
	// The type override was valid at ingest; the catalog later drops the type.
	catalog, err := reminders.ParseCatalog([]byte(catalogDoc))
	if err != nil {
		t.Fatal(err)
	}
	catalog.Types = catalog.Types[:3]
	if _, err := fix.store.PutCatalog(context.Background(), testApp, catalog, testNow.Add(-time.Hour)); err != nil {
		t.Fatal(err)
	}
	fix.tick()
	fix.wantFire(hashAlice, "st", reminders.StatusSent, "")
	if _, ok := fix.fire(testApp, hashAlice, "bad", testNow); ok {
		t.Fatal("unknown type override wrote a row")
	}
	fix.wantFire(hashAlice, "off", reminders.StatusSkipped, reminders.ReasonDisabled)
}

func TestSinceLastWindows(t *testing.T) {
	fix := newFixture(t)
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{{key: "old", typeID: "sl", at: hourAgo()}}, []reminders.Preference{optedIn(hashAlice)})

	// First evaluation: cursor created now, window empty, no envelope, no advance.
	fix.tick()
	fix.wantFire(hashAlice, "sl", reminders.StatusSkipped, reminders.ReasonEmpty)
	if fix.hasEnvelopeType("sl") {
		t.Fatal("first since_last digest sent")
	}
	if got := fix.cursor("sl", testGroup); !got.Equal(testNow) {
		t.Fatalf("cursor after empty = %v", got)
	}

	// Next local date: lists only items whose stage instant is after the cursor.
	fix.clock.Advance(24 * time.Hour)
	later := testNow.Add(2 * time.Hour)
	fix.batch(testApp, nil, []itemSpec{{key: "new", typeID: "sl", at: later}}, nil)
	fix.tick()
	var body string
	for _, envelope := range fix.messages.envelopes {
		if strings.Contains(string(envelope.Payload), `"type":"sl"`) {
			body = envelope.Display.Body
		}
	}
	if body != "- new" {
		t.Fatalf("since_last body = %q, want only the item after the cursor", body)
	}
	if got := fix.cursor("sl", testGroup); !got.Equal(fix.clock.Now()) {
		t.Fatalf("cursor after sent = %v", got)
	}
}

func (fix *fixture) hasEnvelopeType(typeID string) bool {
	fix.messages.mutex.Lock()
	defer fix.messages.mutex.Unlock()
	for _, envelope := range fix.messages.envelopes {
		if strings.Contains(string(envelope.Payload), `"type":"`+typeID+`"`) {
			return true
		}
	}
	return false
}

func TestSinceLastClampAndNoAdvanceOnFailure(t *testing.T) {
	fix := newFixture(t)
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{
			{key: "ancient", typeID: "sl", at: testNow.Add(-10 * 24 * time.Hour)},
			{key: "recent", typeID: "sl", at: testNow.Add(-3 * 24 * time.Hour)},
		}, []reminders.Preference{optedIn(hashAlice)})
	if _, err := fix.store.EnsureDigestCursor(context.Background(), reminders.CursorKey{
		AppID: testApp, Target: reminders.Target{Kind: reminders.TargetPerson, Ref: hashAlice}, GroupKey: testGroup, TypeID: "sl",
	}, testNow.Add(-30*24*time.Hour)); err != nil {
		t.Fatal(err)
	}
	fix.messages.script = func(int, message.Envelope) (message.SubmitOutcome, error) {
		return message.SubmitOutcome{}, errors.New("down")
	}
	fix.tick()
	slEnvelope := message.Envelope{}
	for _, envelope := range fix.messages.envelopes {
		if strings.Contains(string(envelope.Payload), `"type":"sl"`) {
			slEnvelope = envelope
		}
	}
	if slEnvelope.Display == nil || slEnvelope.Display.Body != "- recent" {
		t.Fatalf("clamped body = %+v", slEnvelope.Display)
	}
	fix.wantFire(hashAlice, "sl", reminders.StatusFailed, reminders.ReasonSendFailed)
	if got := fix.cursor("sl", testGroup); !got.Equal(testNow.Add(-30 * 24 * time.Hour)) {
		t.Fatalf("cursor moved on failure: %v", got)
	}
}

// longLabel is 100 runes, so a body of about 40 lines overflows 4096 bytes.
func longLabel(index int) string {
	return fmt.Sprintf("%03d", index) + strings.Repeat("x", 97)
}

func truncationFixture(t *testing.T, stageAt func(index int) time.Time) *fixture {
	t.Helper()
	fix := newFixture(t)
	created := testNow.Add(-48 * time.Hour)
	var specs []itemSpec
	for index := 0; index < truncationItems; index++ {
		specs = append(specs, itemSpec{
			key: fmt.Sprintf("i%03d", index), typeID: "sl", label: longLabel(index), at: stageAt(index),
		})
	}
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)}, specs, []reminders.Preference{optedIn(hashAlice)})
	if _, err := fix.store.EnsureDigestCursor(context.Background(), reminders.CursorKey{
		AppID: testApp, Target: reminders.Target{Kind: reminders.TargetPerson, Ref: hashAlice}, GroupKey: testGroup, TypeID: "sl",
	}, created); err != nil {
		t.Fatal(err)
	}
	return fix
}

func keptFor(t *testing.T, fix *fixture) int {
	t.Helper()
	body := fix.envelopeFor(hashAlice).Display.Body
	if !strings.Contains(body, "more") {
		t.Fatalf("body did not truncate")
	}
	return strings.Count(body, "\n- ") + 1
}

func TestTruncatedSinceLastCursorStrictlyLater(t *testing.T) {
	fix := truncationFixture(t, func(index int) time.Time {
		return testNow.Add(-24*time.Hour + time.Duration(index)*time.Minute)
	})
	fix.tick()
	kept := keptFor(t, fix)
	want := testNow.Add(-24*time.Hour + time.Duration(kept-1)*time.Minute)
	if got := fix.cursor("sl", testGroup); !got.Equal(want) {
		t.Fatalf("cursor = %v, want boundary %v (kept %d)", got, want, kept)
	}
	if fix.countLogs("step=digest_cursor_tie") != 0 {
		t.Fatal("unexpected tie warning")
	}
	// Next date lists the remainder.
	fix.clock.Advance(24 * time.Hour)
	fix.messages.mutex.Lock()
	fix.messages.envelopes = nil
	fix.messages.mutex.Unlock()
	fix.tick()
	next := fix.envelopeFor(hashAlice).Display.Body
	if !strings.Contains(next, longLabel(kept)) || strings.Contains(next, longLabel(kept-1)) {
		t.Fatalf("next digest did not resume after the boundary: %.200q", next)
	}
}

func TestTruncatedSinceLastTieAcrossCut(t *testing.T) {
	// Find kept first with distinct instants, then tie the cut pair.
	probe := truncationFixture(t, func(index int) time.Time {
		return testNow.Add(-24*time.Hour + time.Duration(index)*time.Minute)
	})
	probe.tick()
	kept := keptFor(t, probe)

	fix := truncationFixture(t, func(index int) time.Time {
		step := index
		if index >= kept {
			step = kept - 1 // the first dropped item ties with the last listed one
		}
		return testNow.Add(-24*time.Hour + time.Duration(step)*time.Minute)
	})
	fix.tick()
	want := testNow.Add(-24*time.Hour + time.Duration(kept-2)*time.Minute)
	if got := fix.cursor("sl", testGroup); !got.Equal(want) {
		t.Fatalf("cursor = %v, want the greatest instant below the tie %v", got, want)
	}
	if fix.countLogs("step=digest_cursor_tie") != 0 {
		t.Fatal("unexpected tie warning")
	}
}

func TestTruncatedSinceLastAllTied(t *testing.T) {
	same := testNow.Add(-24 * time.Hour)
	fix := truncationFixture(t, func(int) time.Time { return same })
	fix.tick()
	if got := fix.cursor("sl", testGroup); !got.Equal(same) {
		t.Fatalf("cursor = %v, want the tied instant", got)
	}
	if fix.countLogs("step=digest_cursor_tie") != 1 {
		t.Fatalf("tie warnings = %d", fix.countLogs("step=digest_cursor_tie"))
	}
}

func TestTruncatedStateDigestAdvancesToNow(t *testing.T) {
	fix := newFixture(t)
	var specs []itemSpec
	for index := 0; index < 80; index++ {
		specs = append(specs, itemSpec{key: fmt.Sprintf("i%03d", index), typeID: "st", label: longLabel(index), at: hourAgo()})
	}
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)}, specs, []reminders.Preference{optedIn(hashAlice)})
	fix.tick()
	keptFor(t, fix)
	if got := fix.cursor("st", testGroup); !got.Equal(testNow) {
		t.Fatalf("state cursor = %v, want now", got)
	}
	if fix.countLogs("step=digest_cursor_tie") != 0 {
		t.Fatal("unexpected tie warning")
	}
}

func TestPerGroupCursor(t *testing.T) {
	fix := newFixture(t)
	created := testNow.Add(-48 * time.Hour)
	fix.batch(testApp, []reminders.Group{group("ga", hashAlice), group("gb", hashAlice)},
		[]itemSpec{
			{key: "a1", group: "ga", typeID: "sl", at: hourAgo()},
			{key: "b1", group: "gb", typeID: "sl", at: hourAgo()},
		}, []reminders.Preference{optedIn(hashAlice)})
	for _, groupKey := range []string{"ga", "gb"} {
		if _, err := fix.store.EnsureDigestCursor(context.Background(), reminders.CursorKey{
			AppID: testApp, Target: reminders.Target{Kind: reminders.TargetPerson, Ref: hashAlice}, GroupKey: groupKey, TypeID: "sl",
		}, created); err != nil {
			t.Fatal(err)
		}
	}
	// Group gb's digest fails; ga's is sent. gb's cursor stays put.
	fix.messages.script = func(_ int, envelope message.Envelope) (message.SubmitOutcome, error) {
		if strings.Contains(string(envelope.Payload), `"group":"gb"`) {
			return message.SubmitOutcome{}, errors.New("down")
		}
		return message.SubmitOutcome{}, nil
	}
	fix.tick()
	if got := fix.cursor("sl", "ga"); !got.Equal(testNow) {
		t.Fatalf("ga cursor = %v", got)
	}
	if got := fix.cursor("sl", "gb"); !got.Equal(created) {
		t.Fatalf("gb cursor = %v, want untouched", got)
	}
	// After A's send, B's pre-send item is still listed on the next date.
	fix.messages.script = nil
	fix.messages.mutex.Lock()
	fix.messages.envelopes = nil
	fix.messages.mutex.Unlock()
	fix.clock.Advance(24 * time.Hour)
	fix.tick()
	listed := false
	for _, envelope := range fix.messages.envelopes {
		if strings.Contains(string(envelope.Payload), `"group":"gb"`) && envelope.Display.Body == "- b1" {
			listed = true
		}
	}
	if !listed {
		t.Fatal("group B did not list its item after A's send")
	}
}

// lostClaimStore makes the first CompleteFire report a lost claim.
type lostClaimStore struct {
	reminders.Store
	mutex sync.Mutex
	lost  bool
}

func (store *lostClaimStore) CompleteFire(ctx context.Context, completion reminders.FireCompletion, now time.Time) (reminders.Fire, error) {
	store.mutex.Lock()
	first := !store.lost
	store.lost = true
	store.mutex.Unlock()
	if first {
		return reminders.Fire{}, reminders.ErrClaimLost
	}
	return store.Store.CompleteFire(ctx, completion, now)
}

// conflictStore makes the first ClaimFire or CompleteFire (per the flags)
// report a period key conflict.
type conflictStore struct {
	reminders.Store
	mutex         sync.Mutex
	conflictClaim bool
	spent         bool
}

func (store *conflictStore) firstCall() bool {
	store.mutex.Lock()
	defer store.mutex.Unlock()
	first := !store.spent
	store.spent = true
	return first
}

func (store *conflictStore) ClaimFire(ctx context.Context, claim reminders.FireClaim, now time.Time) (reminders.ClaimResult, error) {
	if store.conflictClaim && store.firstCall() {
		return reminders.ClaimResult{}, reminders.ErrPeriodKeyConflict
	}
	return store.Store.ClaimFire(ctx, claim, now)
}

func (store *conflictStore) CompleteFire(ctx context.Context, completion reminders.FireCompletion, now time.Time) (reminders.Fire, error) {
	if !store.conflictClaim && store.firstCall() {
		return reminders.Fire{}, reminders.ErrPeriodKeyConflict
	}
	return store.Store.CompleteFire(ctx, completion, now)
}

func TestPeriodKeyConflictIsTolerated(t *testing.T) {
	for name, conflictClaim := range map[string]bool{"claim": true, "complete": false} {
		t.Run(name, func(t *testing.T) {
			fix := newFixture(t)
			fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice, hashBob)},
				[]itemSpec{{key: "i1", typeID: "st", at: hourAgo()}},
				[]reminders.Preference{optedIn(hashAlice), optedIn(hashBob)})
			engine, err := New(Config{
				Store: &conflictStore{Store: fix.store, conflictClaim: conflictClaim}, Messages: fix.messages, Now: fix.clock.Now,
				Logger: slog.New(slog.NewTextHandler(fix.logs, nil)),
			})
			if err != nil {
				t.Fatal(err)
			}
			if _, err := engine.Tick(context.Background()); err != nil {
				t.Fatal(err)
			}
			if fix.countLogs("reminders row changed under us") != 1 {
				t.Fatalf("missing warning: %s", fix.logs.String())
			}
			fix.wantFire(hashBob, "st", reminders.StatusSent, "")
			if fix.countLogs("level=ERROR") != 0 {
				t.Fatalf("conflict logged an app failure: %s", fix.logs.String())
			}
		})
	}
}

func TestAgedCursorsPrunedForRemovedApps(t *testing.T) {
	fix := newFixture(t)
	fix.engine.agedCursors["gone_app"] = reminders.AgedCursor{}
	fix.tick()
	if _, ok := fix.engine.agedCursors["gone_app"]; ok {
		t.Fatal("aged cursor for an app no longer in the catalog list was kept")
	}
}

func TestLostClaimDoesNotBlockLaterCandidates(t *testing.T) {
	fix := newFixture(t)
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice, hashBob)},
		[]itemSpec{{key: "i1", typeID: "st", at: hourAgo()}},
		[]reminders.Preference{optedIn(hashAlice), optedIn(hashBob)})
	engine, err := New(Config{
		Store: &lostClaimStore{Store: fix.store}, Messages: fix.messages, Now: fix.clock.Now,
		Logger: slog.New(slog.NewTextHandler(fix.logs, nil)),
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := engine.Tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	fix.wantFire(hashBob, "st", reminders.StatusSent, "")
	if fix.countLogs("level=ERROR") != 0 {
		t.Fatalf("lost claim logged an app failure: %s", fix.logs.String())
	}
}
