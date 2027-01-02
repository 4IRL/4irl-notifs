package engine

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/message"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
)

const personalID int64 = 77

// routedPref is an opted-in preference whose "st" type has the given override.
func routedPref(hash, routing string, id *int64) reminders.Preference {
	return withTypeOverride(optedIn(hash), reminders.PreferenceType{TypeID: "st", Routing: routing, PersonalDestinationIDs: idList(id)})
}

func ptrID(id int64) *int64 { return &id }

// idList turns an optional single id into the list the preference type stores.
func idList(id *int64) []int64 {
	if id == nil {
		return nil
	}
	return []int64{*id}
}

func ptrPref(pref reminders.Preference) *reminders.Preference { return &pref }

// routedFixture has one overdue item for Alice, whose "st" preference is pref.
func routedFixture(t *testing.T, pref reminders.Preference) *fixture {
	t.Helper()
	fix := newFixture(t)
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{{key: "i1", typeID: "st", at: hourAgo()}}, []reminders.Preference{pref})
	return fix
}

// routedMembersFixture has one overdue "st" item shared by every member.
func routedMembersFixture(t *testing.T, members []string, prefs []reminders.Preference) *fixture {
	t.Helper()
	fix := newFixture(t)
	fix.batch(testApp, []reminders.Group{group(testGroup, members...)},
		[]itemSpec{{key: "i1", typeID: "st", at: hourAgo()}}, prefs)
	return fix
}

// refusedMembers returns person hashes that sort after manyMembers' and before hashLast.
func refusedMembers(count int) []string {
	const alphabet = "abcdefghijklmnopqrstuvwxyz234567"
	members := make([]string, count)
	for index := range members {
		members[index] = fmt.Sprintf("q%c%c%s", alphabet[index/32], alphabet[index%32], strings.Repeat("a", 13))
	}
	return members
}

// scriptSentinelUnlessNtfy returns the sentinel for via-both and via-personal envelopes only.
func scriptSentinelUnlessNtfy(_ int, envelope message.Envelope) (message.SubmitOutcome, error) {
	if envelope.ToRecipientVia != message.RecipientViaNtfy {
		return message.SubmitOutcome{}, message.ErrPersonalDestinationUnavailable
	}
	return message.SubmitOutcome{}, nil
}

func viaList(fix *fixture) []message.RecipientVia {
	var vias []message.RecipientVia
	for _, envelope := range fix.pingEnvelopes() {
		vias = append(vias, envelope.ToRecipientVia)
	}
	return vias
}

// cursorAdvancedForAlice says whether Alice's "st" digest cursor in testGroup exists.
func (fix *fixture) cursorAdvancedForAlice() bool {
	fix.t.Helper()
	return fix.hasCursor(hashAlice, "st", testGroup)
}

// fireOutcomes counts every ledger row the engine claimed for testApp, keyed
// "status/reason" (a ping or lookahead row is found the same way as a digest).
func (fix *fixture) fireOutcomes() map[string]int {
	fix.t.Helper()
	fix.recorder.mutex.Lock()
	periodKeys := make([]string, 0, len(fix.recorder.keys[testApp]))
	for periodKey := range fix.recorder.keys[testApp] {
		periodKeys = append(periodKeys, periodKey)
	}
	fix.recorder.mutex.Unlock()
	rows, err := fix.store.FiresByPeriodKeys(context.Background(), testApp, periodKeys)
	if err != nil {
		fix.t.Fatalf("fires: %v", err)
	}
	outcomes := map[string]int{}
	for _, row := range rows {
		outcomes[fmt.Sprintf("%s/%s", row.Status, row.Reason)]++
	}
	return outcomes
}

func (fix *fixture) wantOutcomes(want map[string]int) {
	fix.t.Helper()
	got := fix.fireOutcomes()
	for key, count := range want {
		if got[key] != count {
			fix.t.Fatalf("rows %s = %d, want %d (all: %v)", key, got[key], count, got)
		}
	}
}

func (fix *fixture) wantLogFields(fragments ...string) {
	fix.t.Helper()
	logs := fix.logs.String()
	for _, fragment := range fragments {
		if !strings.Contains(logs, fragment) {
			fix.t.Fatalf("logs lack %q: %s", fragment, logs)
		}
	}
}

func TestEffectiveRouting(t *testing.T) {
	typeWith := func(routing string) reminders.CatalogType {
		return reminders.CatalogType{ID: "st", Defaults: reminders.TypeDefaults{Routing: routing}}
	}
	cases := []struct {
		name        string
		pref        *reminders.Preference
		typ         reminders.CatalogType
		routing     string
		wantHasID   bool
		wantIDValue int64
	}{
		{"nil pref default ntfy", nil, typeWith("ntfy"), "ntfy", false, 0},
		{"empty default is ntfy", nil, typeWith(""), "ntfy", false, 0},
		{"nil pref catalog both", nil, typeWith("both"), "both", false, 0},
		{"override beats default", ptrPref(routedPref(hashAlice, "personal", ptrID(5))), typeWith("ntfy"), "personal", true, 5},
		{"id only keeps default", ptrPref(routedPref(hashAlice, "", ptrID(5))), typeWith("both"), "both", true, 5},
		{"other type ignored", ptrPref(withTypeOverride(optedIn(hashAlice), reminders.PreferenceType{TypeID: "x", Routing: "personal"})), typeWith("ntfy"), "ntfy", false, 0},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			routing, id := EffectiveRouting(testCase.pref, testCase.typ)
			if routing != testCase.routing || (id != nil) != testCase.wantHasID || (id != nil && id[0] != testCase.wantIDValue) {
				t.Fatalf("got %q %v", routing, id)
			}
		})
	}
}

func TestEffectiveRoutingReturnsTheWholeList(t *testing.T) {
	pref := withTypeOverride(optedIn(hashAlice),
		reminders.PreferenceType{TypeID: "st", Routing: "both", PersonalDestinationIDs: []int64{3, 9}})
	_, ids := EffectiveRouting(&pref, reminders.CatalogType{ID: "st"})
	if !slices.Equal(ids, []int64{3, 9}) {
		t.Fatalf("ids = %v, want [3 9]", ids)
	}
}

func TestEnvelopeCarriesEveryNamedDestination(t *testing.T) {
	pref := withTypeOverride(optedIn(hashAlice),
		reminders.PreferenceType{TypeID: "st", Routing: "personal", PersonalDestinationIDs: []int64{3, 9}})
	fix := routedFixture(t, pref)
	fix.tick()
	envelope := fix.envelopeFor(hashAlice)
	if envelope.ToRecipientVia != message.RecipientViaPersonal || !slices.Equal(envelope.ToPersonalDestinationIDs, []int64{3, 9}) {
		t.Fatalf("envelope = %+v", envelope)
	}
}

func TestIdOnlyOverrideKeepsNtfyEnvelope(t *testing.T) {
	fix := routedFixture(t, routedPref(hashAlice, "", ptrID(personalID)))
	fix.tick()
	envelope := fix.envelopeFor(hashAlice)
	if envelope.ToRecipientVia != message.RecipientViaNtfy || envelope.ToPersonalDestinationIDs != nil {
		t.Fatalf("envelope = %+v", envelope)
	}
	fix.wantFire(hashAlice, "st", reminders.StatusSent, "")
}

// An id-only override (empty Routing) keeps the catalog default routing and the
// envelope carries the id when that default is both or personal.
func TestIdOnlyOverrideCarriesIDUnderCatalogDefault(t *testing.T) {
	cases := []struct {
		defaultRouting string
		wantVia        message.RecipientVia
	}{
		{"both", message.RecipientViaBoth},
		{"personal", message.RecipientViaPersonal},
	}
	for _, testCase := range cases {
		t.Run(testCase.defaultRouting, func(t *testing.T) {
			fix := newFixture(t)
			fix.putCatalog(testApp, strings.Replace(catalogDoc, `"defaults":{"enabled":true}`,
				`"defaults":{"enabled":true,"routing":"`+testCase.defaultRouting+`"}`, 1))
			fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
				[]itemSpec{{key: "i1", typeID: "st", at: hourAgo()}},
				[]reminders.Preference{routedPref(hashAlice, "", ptrID(personalID))})
			fix.tick()
			envelope := fix.envelopeFor(hashAlice)
			if envelope.ToRecipientVia != testCase.wantVia || !slices.Equal(envelope.ToPersonalDestinationIDs, []int64{personalID}) {
				t.Fatalf("envelope = %+v", envelope)
			}
			fix.wantFire(hashAlice, "st", reminders.StatusSent, "")
		})
	}
}

func TestBothAvailableOneSubmit(t *testing.T) {
	fix := routedFixture(t, routedPref(hashAlice, "both", ptrID(personalID)))
	counts := fix.tick()
	if got := viaList(fix); !slices.Equal(got, []message.RecipientVia{message.RecipientViaBoth}) {
		t.Fatalf("vias = %v", got)
	}
	envelope := fix.envelopeFor(hashAlice)
	if !slices.Equal(envelope.ToPersonalDestinationIDs, []int64{personalID}) {
		t.Fatalf("ids = %v", envelope.ToPersonalDestinationIDs)
	}
	row := fix.wantFire(hashAlice, "st", reminders.StatusSent, "")
	if row.Outcome != reminders.OutcomeSent || counts.Fallbacks != 0 {
		t.Fatalf("outcome = %s fallbacks = %d", row.Outcome, counts.Fallbacks)
	}
}

func TestBothSentinelFallsBackToNtfy(t *testing.T) {
	fix := routedFixture(t, routedPref(hashAlice, "both", ptrID(personalID)))
	fix.messages.script = scriptSentinelUnlessNtfy
	counts := fix.tick()
	if got := viaList(fix); !slices.Equal(got, []message.RecipientVia{message.RecipientViaBoth, message.RecipientViaNtfy}) {
		t.Fatalf("vias = %v", got)
	}
	envelopes := fix.pingEnvelopes()
	first, second := envelopes[0], envelopes[1]
	if first.IdempotencyKey != second.IdempotencyKey || second.ToPersonalDestinationIDs != nil {
		t.Fatalf("second = %+v", second)
	}
	row := fix.wantFire(hashAlice, "st", reminders.StatusSent, "")
	if row.Outcome != reminders.OutcomeSentFallback || counts.Fallbacks != 1 || counts.Sent != 1 {
		t.Fatalf("outcome = %s counts = %+v", row.Outcome, counts)
	}
	if !fix.cursorAdvancedForAlice() {
		t.Fatalf("fallback sent did not advance the cursor")
	}
	if fix.countLogs("step=fallback") != 1 {
		t.Fatalf("logs: %s", fix.logs.String())
	}
	fix.wantLogFields("step=fallback", "app="+testApp, "type=st", "person="+hashAlice, "group="+testGroup,
		"error=", message.ErrPersonalDestinationUnavailable.Error())
}

func TestBothNilIDSendsNtfyOnlyAsFallback(t *testing.T) {
	fix := routedFixture(t, routedPref(hashAlice, "both", nil))
	counts := fix.tick()
	if got := viaList(fix); !slices.Equal(got, []message.RecipientVia{message.RecipientViaNtfy}) {
		t.Fatalf("vias = %v", got)
	}
	row := fix.wantFire(hashAlice, "st", reminders.StatusSent, "")
	if row.Outcome != reminders.OutcomeSentFallback || counts.Fallbacks != 1 {
		t.Fatalf("outcome = %s fallbacks = %d", row.Outcome, counts.Fallbacks)
	}
	if fix.countLogs("step=fallback") != 1 {
		t.Fatalf("logs: %s", fix.logs.String())
	}
	fix.wantLogFields("no personal destination id", "person="+hashAlice)
}

func TestBothFirstCallOtherErrorDoesNotFallBack(t *testing.T) {
	fix := routedFixture(t, routedPref(hashAlice, "both", ptrID(personalID)))
	fix.messages.script = func(int, message.Envelope) (message.SubmitOutcome, error) {
		return message.SubmitOutcome{}, errors.New("boom")
	}
	counts := fix.tick()
	if fix.messages.calls() != 1 {
		t.Fatalf("calls = %d", fix.messages.calls())
	}
	row := fix.wantFire(hashAlice, "st", reminders.StatusFailed, reminders.ReasonSendFailed)
	if row.Attempts != 1 || counts.Fallbacks != 0 {
		t.Fatalf("attempts = %d fallbacks = %d", row.Attempts, counts.Fallbacks)
	}
}

func TestFallbackSecondCallErrorIsSendFailed(t *testing.T) {
	fix := routedFixture(t, routedPref(hashAlice, "both", ptrID(personalID)))
	fix.messages.script = func(_ int, envelope message.Envelope) (message.SubmitOutcome, error) {
		if envelope.ToRecipientVia == message.RecipientViaNtfy {
			return message.SubmitOutcome{}, errors.New("boom")
		}
		return message.SubmitOutcome{}, message.ErrPersonalDestinationUnavailable
	}
	counts := fix.tick()
	row := fix.wantFire(hashAlice, "st", reminders.StatusFailed, reminders.ReasonSendFailed)
	if row.Attempts != 1 || counts.Fallbacks != 0 {
		t.Fatalf("attempts = %d fallbacks = %d", row.Attempts, counts.Fallbacks)
	}
}

func TestFallbackSecondCallDuplicateIsSentFallback(t *testing.T) {
	fix := routedFixture(t, routedPref(hashAlice, "both", ptrID(personalID)))
	fix.messages.script = func(_ int, envelope message.Envelope) (message.SubmitOutcome, error) {
		if envelope.ToRecipientVia == message.RecipientViaNtfy {
			return message.SubmitOutcome{Duplicate: true}, nil
		}
		return message.SubmitOutcome{}, message.ErrPersonalDestinationUnavailable
	}
	fix.tick()
	row := fix.wantFire(hashAlice, "st", reminders.StatusSent, "")
	if row.Outcome != reminders.OutcomeSentFallback {
		t.Fatalf("outcome = %s", row.Outcome)
	}
}

// F6: a crashed claim is reclaimed and the first via-both call returns
// Duplicate (the earlier try was accepted): the row completes sent/sent with
// no second Submit, whether the destination is available or unavailable now.
func TestCrashReclaimDuplicateCompletesSent(t *testing.T) {
	cases := []struct {
		name                      string
		destinationUnavailableNow bool
	}{
		{"destination available", false},
		{"destination unavailable", true},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			fix := routedFixture(t, routedPref(hashAlice, "both", ptrID(personalID)))
			slot := time.Date(2026, 3, 10, 8, 0, 0, 0, time.UTC)
			seeded := fix.seedClaimed(hashAlice, dateMar10, slot, false, testNow.Add(-2*ReclaimTimeout))
			fix.messages.script = func(_ int, envelope message.Envelope) (message.SubmitOutcome, error) {
				if envelope.ToRecipientVia == message.RecipientViaBoth {
					return message.SubmitOutcome{Duplicate: true}, nil
				}
				t.Errorf("unexpected second submit via %s", envelope.ToRecipientVia)
				if testCase.destinationUnavailableNow {
					return message.SubmitOutcome{}, message.ErrPersonalDestinationUnavailable
				}
				return message.SubmitOutcome{}, nil
			}
			counts := fix.tick()
			if fix.messages.calls() != 1 {
				t.Fatalf("calls = %d", fix.messages.calls())
			}
			row := fix.wantFire(hashAlice, "st", reminders.StatusSent, "")
			if row.Outcome != reminders.OutcomeSent || row.ID != seeded.ID || counts.Fallbacks != 0 {
				t.Fatalf("row = %+v counts = %+v", row, counts)
			}
		})
	}
}

// F2 and F6 accounting: a fallback takes one send slot, so with a cap of one
// the next person is over_cap.
func TestFallbackConsumesOneSendSlot(t *testing.T) {
	fix := routedMembersFixture(t, []string{hashAlice, hashBob}, []reminders.Preference{
		routedPref(hashAlice, "both", ptrID(personalID)), routedPref(hashBob, "both", ptrID(personalID)),
	})
	oneSend := 1
	fix.store.SetAppSettings(testApp, reminders.AppSettings{SendCapOverride: &oneSend})
	fix.messages.script = func(_ int, envelope message.Envelope) (message.SubmitOutcome, error) {
		if envelope.ToRecipient == hashAlice {
			return scriptSentinelUnlessNtfy(0, envelope)
		}
		return message.SubmitOutcome{}, nil
	}
	counts := fix.tick()
	if fix.messages.calls() != 2 {
		t.Fatalf("calls = %d", fix.messages.calls())
	}
	row := fix.wantFire(hashAlice, "st", reminders.StatusSent, "")
	if row.Outcome != reminders.OutcomeSentFallback {
		t.Fatalf("outcome = %s", row.Outcome)
	}
	fix.wantFire(hashBob, "st", reminders.StatusFailed, reminders.ReasonOverCap)
	if counts.Sent != 1 || counts.Fallbacks != 1 {
		t.Fatalf("counts = %+v", counts)
	}
}

// Each fallback costs two Submit attempts: half the attempt bound of fallback
// people exhausts it and the next person is bounded.
func TestFallbackCostsTwoAttempts(t *testing.T) {
	members := manyMembers(MaxSubmitAttemptsPerAppTick / 2)
	prefs := make([]reminders.Preference, 0, len(members)+1)
	for _, member := range members {
		prefs = append(prefs, routedPref(member, "both", ptrID(personalID)))
	}
	prefs = append(prefs, optedIn(hashLast))
	fix := routedMembersFixture(t, append(slices.Clone(members), hashLast), prefs)
	bigCap := 1000
	fix.store.SetAppSettings(testApp, reminders.AppSettings{SendCapOverride: &bigCap})
	fix.messages.script = scriptSentinelUnlessNtfy
	counts := fix.tick()
	if fix.messages.calls() != MaxSubmitAttemptsPerAppTick || counts.BoundedApps != 1 {
		t.Fatalf("calls = %d counts = %+v", fix.messages.calls(), counts)
	}
	if counts.Fallbacks != len(members) || counts.Sent != len(members) {
		t.Fatalf("counts = %+v", counts)
	}
	if _, ok := fix.fire(testApp, hashLast, "st", testNow); ok {
		t.Fatalf("bounded person has a row")
	}
}

// A fallback success resets the consecutive-failure streak: four failures, a
// fallback, four more failures never reach the breaker, so the last person sends.
func TestFallbackSuccessResetsFailureStreak(t *testing.T) {
	members := manyMembers(9)
	fallbackPerson := members[4]
	failing := map[string]bool{}
	prefs := make([]reminders.Preference, 0, len(members)+1)
	for index, member := range members {
		if index == 4 {
			prefs = append(prefs, routedPref(member, "both", ptrID(personalID)))
			continue
		}
		failing[member] = true
		prefs = append(prefs, optedIn(member))
	}
	prefs = append(prefs, optedIn(hashLast))
	fix := routedMembersFixture(t, append(slices.Clone(members), hashLast), prefs)
	fix.messages.script = func(_ int, envelope message.Envelope) (message.SubmitOutcome, error) {
		if failing[envelope.ToRecipient] {
			return message.SubmitOutcome{}, errors.New("down")
		}
		if envelope.ToRecipient == fallbackPerson && envelope.ToRecipientVia == message.RecipientViaBoth {
			return message.SubmitOutcome{}, message.ErrPersonalDestinationUnavailable
		}
		return message.SubmitOutcome{}, nil
	}
	counts := fix.tick()
	if want := 8 + 2 + 1; fix.messages.calls() != want || counts.BoundedApps != 0 {
		t.Fatalf("calls = %d (want %d) counts = %+v", fix.messages.calls(), want, counts)
	}
	fix.wantFire(hashLast, "st", reminders.StatusSent, "")
}

func TestShutdownBetweenFallbackCallsCompletesNothing(t *testing.T) {
	fix := routedFixture(t, routedPref(hashAlice, "both", ptrID(personalID)))
	ctx, cancel := context.WithCancel(context.Background())
	fix.messages.script = func(_ int, _ message.Envelope) (message.SubmitOutcome, error) {
		cancel()
		return message.SubmitOutcome{}, message.ErrPersonalDestinationUnavailable
	}
	_, err := fix.engine.Tick(ctx)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("tick error = %v, want context canceled", err)
	}
	if fix.messages.calls() != 1 {
		t.Fatalf("calls = %d", fix.messages.calls())
	}
	fix.wantFire(hashAlice, "st", reminders.StatusClaimed, "")
}

func TestPersonalSentinelIsDestinationUnavailableThenRetries(t *testing.T) {
	fix := routedFixture(t, routedPref(hashAlice, "personal", ptrID(personalID)))
	fix.messages.script = scriptSentinelUnlessNtfy
	counts := fix.tick()
	if got := viaList(fix); !slices.Equal(got, []message.RecipientVia{message.RecipientViaPersonal}) {
		t.Fatalf("vias = %v", got)
	}
	first := fix.wantFire(hashAlice, "st", reminders.StatusFailed, reminders.ReasonDestinationUnavailable)
	if first.Attempts != 0 || counts.Failed != 1 {
		t.Fatalf("attempts = %d counts = %+v", first.Attempts, counts)
	}
	// Next tick: the destination is back; the same row is re-claimed and sent once.
	fix.messages.script = nil
	fix.clock.Advance(time.Minute)
	fix.tick()
	second := fix.wantFire(hashAlice, "st", reminders.StatusSent, "")
	if second.ID != first.ID {
		t.Fatalf("row id changed %d -> %d", first.ID, second.ID)
	}
	if fix.messages.calls() != 2 {
		t.Fatalf("calls = %d", fix.messages.calls())
	}
	if fix.countLogs("step=destination_unavailable") != 1 {
		t.Fatalf("logs: %s", fix.logs.String())
	}
	fix.wantLogFields("step=destination_unavailable", "app="+testApp, "type=st", "person="+hashAlice,
		"group="+testGroup, "slot_at=2026-03-10T08:00:00Z", "cause=personal_unavailable")
}

// The sentinel keeps coming back for two ticks: each tick still counts the
// re-claimed row as failed, but the log line is emitted once (F12).
func TestPersonalSentinelLogsOncePerPeriodAcrossTicks(t *testing.T) {
	fix := routedFixture(t, routedPref(hashAlice, "personal", ptrID(personalID)))
	fix.messages.script = scriptSentinelUnlessNtfy
	first := fix.tick()
	fix.clock.Advance(time.Minute)
	second := fix.tick()
	if first.Failed != 1 || second.Failed != 1 {
		t.Fatalf("failed = %d then %d", first.Failed, second.Failed)
	}
	if fix.countLogs("step=destination_unavailable") != 1 {
		t.Fatalf("logs: %s", fix.logs.String())
	}
	fix.wantFire(hashAlice, "st", reminders.StatusFailed, reminders.ReasonDestinationUnavailable)
}

// A personal id the registry no longer holds (dangling) makes only that person's
// both send fall back; a sibling with a live id is delivered normally.
func TestDanglingPersonalIDFallsBackWhileSiblingDelivers(t *testing.T) {
	const danglingID int64 = 999
	fix := routedMembersFixture(t, []string{hashAlice, hashBob}, []reminders.Preference{
		routedPref(hashAlice, "both", ptrID(danglingID)), routedPref(hashBob, "both", ptrID(personalID)),
	})
	fix.messages.script = func(_ int, envelope message.Envelope) (message.SubmitOutcome, error) {
		if slices.Contains(envelope.ToPersonalDestinationIDs, danglingID) {
			return message.SubmitOutcome{}, message.ErrPersonalDestinationUnavailable
		}
		return message.SubmitOutcome{}, nil
	}
	counts := fix.tick()
	if fix.messages.calls() != 3 || counts.Fallbacks != 1 || counts.Sent != 2 {
		t.Fatalf("calls = %d counts = %+v", fix.messages.calls(), counts)
	}
	if row := fix.wantFire(hashAlice, "st", reminders.StatusSent, ""); row.Outcome != reminders.OutcomeSentFallback {
		t.Fatalf("alice outcome = %s", row.Outcome)
	}
	if row := fix.wantFire(hashBob, "st", reminders.StatusSent, ""); row.Outcome != reminders.OutcomeSent {
		t.Fatalf("bob outcome = %s", row.Outcome)
	}
}

// A personal sentinel with a set id counts toward the attempt bound (it is a
// real Submit): after the bound's worth of them, a healthy person is bounded.
func TestPersonalSentinelCountsTowardAttemptBound(t *testing.T) {
	members := manyMembers(MaxSubmitAttemptsPerAppTick)
	prefs := make([]reminders.Preference, 0, len(members)+1)
	for _, member := range members {
		prefs = append(prefs, routedPref(member, "personal", ptrID(personalID)))
	}
	prefs = append(prefs, optedIn(hashLast))
	fix := routedMembersFixture(t, append(slices.Clone(members), hashLast), prefs)
	fix.messages.script = scriptSentinelUnlessNtfy
	counts := fix.tick()
	if fix.messages.calls() != MaxSubmitAttemptsPerAppTick || counts.BoundedApps != 1 || counts.Failed != len(members) {
		t.Fatalf("calls = %d counts = %+v", fix.messages.calls(), counts)
	}
	if _, ok := fix.fire(testApp, hashLast, "st", testNow); ok {
		t.Fatalf("bounded person has a row")
	}
	fix.wantOutcomes(map[string]int{"failed/destination_unavailable": len(members)})
}

// A personal sentinel is not a send failure: it does not advance the breaker,
// so more of them than the breaker allows still leaves the next person to send.
func TestPersonalSentinelDoesNotAdvanceBreaker(t *testing.T) {
	members := manyMembers(MaxConsecutiveSubmitFailures + 2)
	prefs := make([]reminders.Preference, 0, len(members)+1)
	for _, member := range members {
		prefs = append(prefs, routedPref(member, "personal", ptrID(personalID)))
	}
	prefs = append(prefs, optedIn(hashLast))
	fix := routedMembersFixture(t, append(slices.Clone(members), hashLast), prefs)
	fix.messages.script = scriptSentinelUnlessNtfy
	counts := fix.tick()
	if fix.messages.calls() != len(members)+1 || counts.BoundedApps != 0 || counts.Failed != len(members) {
		t.Fatalf("calls = %d counts = %+v", fix.messages.calls(), counts)
	}
	fix.wantFire(hashLast, "st", reminders.StatusSent, "")
	if fix.countLogs("step=submit_bound") != 0 {
		t.Fatalf("logs: %s", fix.logs.String())
	}
}

// A personal sentinel leaves the failure streak unchanged (neither advances nor
// resets it): three failures, a sentinel, then more failures still trip the
// breaker at five failures in total.
func TestPersonalSentinelLeavesFailureStreakIntact(t *testing.T) {
	members := manyMembers(7)
	sentinelPerson := members[3]
	prefs := make([]reminders.Preference, 0, len(members))
	for _, member := range members {
		if member == sentinelPerson {
			prefs = append(prefs, routedPref(member, "personal", ptrID(personalID)))
			continue
		}
		prefs = append(prefs, optedIn(member))
	}
	fix := routedMembersFixture(t, members, prefs)
	fix.messages.script = func(_ int, envelope message.Envelope) (message.SubmitOutcome, error) {
		if envelope.ToRecipient == sentinelPerson {
			return message.SubmitOutcome{}, message.ErrPersonalDestinationUnavailable
		}
		return message.SubmitOutcome{}, errors.New("down")
	}
	counts := fix.tick()
	// Failures on members 0-2, the sentinel on 3, failures on 4-5 reach five; member 6 is bounded.
	if fix.messages.calls() != 6 || counts.BoundedApps != 1 {
		t.Fatalf("calls = %d counts = %+v", fix.messages.calls(), counts)
	}
	if _, ok := fix.fire(testApp, members[6], "st", testNow); ok {
		t.Fatalf("bounded person has a row")
	}
}

func TestPersonalAvailableOneSubmit(t *testing.T) {
	fix := routedFixture(t, routedPref(hashAlice, "personal", ptrID(personalID)))
	fix.tick()
	if got := viaList(fix); !slices.Equal(got, []message.RecipientVia{message.RecipientViaPersonal}) {
		t.Fatalf("vias = %v", got)
	}
	fix.wantFire(hashAlice, "st", reminders.StatusSent, "")
}

func TestPersonalWindowClosesStale(t *testing.T) {
	fix := routedFixture(t, routedPref(hashAlice, "personal", ptrID(personalID)))
	fix.messages.script = scriptSentinelUnlessNtfy
	fix.tick()
	fix.clock.Advance(CatchUpWindow + time.Hour)
	fix.tick()
	// The 08:00 slot is now stale: the open failed row is closed skipped/stale.
	fix.wantFire(hashAlice, "st", reminders.StatusSkipped, reminders.ReasonStale)
	if fix.messages.calls() != 1 {
		t.Fatalf("calls = %d, want no Submit after the window closed", fix.messages.calls())
	}
}

// bypassCatalogDoc is pingCatalogDoc plus one digest type, so one catalog
// carries a digest ("dg"), a lookahead ("la") and a ping ("p_once") type.
var bypassCatalogDoc = strings.Replace(pingCatalogDoc, `{"id":"la"`,
	`{"id":"dg","kind":"digest","stages":["overdue"],"digest_window":"state","defaults":{"enabled":true},"templates":{"title":"{count} in {group}","body":"{list}{more}"}},
{"id":"la"`, 1)

type bypassKind struct {
	name   string
	typeID string
	at     time.Time
}

// The early routing refusal (personal with no id) is decided before the send cap
// and the attempt and breaker bounds, for every candidate kind. The unknown
// routing cause cannot be reached through the store (catalog and preference
// validation refuse it), so TestUnknownRoutingFailsClosed covers it on the decision.
func TestEarlyRoutingOutcomesBypassCapAndBound(t *testing.T) {
	kinds := []bypassKind{
		{"digest", "dg", hourAgo()},
		{"lookahead", "la", testNow.Add(24 * time.Hour)},
		{"ping", "p_once", testNow.Add(-3 * time.Hour)},
	}
	refusedCount := MaxConsecutiveSubmitFailures + 2
	zeroSendCap, bigCap := 0, 1000
	cases := []struct {
		name         string
		healthyCount int
		sendCap      *int
		healthyFails bool
		withLater    bool
		wantCalls    int
		wantOutcomes map[string]int
	}{
		{"no bound reached", 0, nil, false, true, 1,
			map[string]int{"failed/destination_unavailable": refusedCount, "sent/": 1}},
		{"zero send cap", 0, &zeroSendCap, false, true, 0,
			map[string]int{"failed/destination_unavailable": refusedCount, "failed/over_cap": 1}},
		{"attempt bound reached", MaxSubmitAttemptsPerAppTick, &bigCap, false, false, MaxSubmitAttemptsPerAppTick,
			map[string]int{"failed/destination_unavailable": refusedCount, "sent/": MaxSubmitAttemptsPerAppTick}},
		{"breaker bound reached", MaxConsecutiveSubmitFailures, nil, true, false, MaxConsecutiveSubmitFailures,
			map[string]int{"failed/destination_unavailable": refusedCount, "failed/send_failed": MaxConsecutiveSubmitFailures}},
	}
	for _, kind := range kinds {
		for _, testCase := range cases {
			t.Run(kind.name+"/"+testCase.name, func(t *testing.T) {
				healthy := manyMembers(testCase.healthyCount)
				refused := refusedMembers(refusedCount)
				var members []string
				var prefs []reminders.Preference
				for _, hash := range healthy {
					members = append(members, hash)
					prefs = append(prefs, withWeekday(optedIn(hash), 2))
				}
				for _, hash := range refused {
					members = append(members, hash)
					prefs = append(prefs, withTypeOverride(withWeekday(optedIn(hash), 2),
						reminders.PreferenceType{TypeID: kind.typeID, Routing: "personal"}))
				}
				if testCase.withLater {
					members = append(members, hashLast)
					prefs = append(prefs, withWeekday(optedIn(hashLast), 2))
				}
				fix := newFixture(t)
				fix.putCatalog(testApp, bypassCatalogDoc)
				fix.batch(testApp, []reminders.Group{group(testGroup, members...)},
					[]itemSpec{{key: "i1", typeID: kind.typeID, at: kind.at}}, prefs)
				if testCase.sendCap != nil {
					fix.store.SetAppSettings(testApp, reminders.AppSettings{SendCapOverride: testCase.sendCap})
				}
				if testCase.healthyFails {
					fix.messages.script = func(int, message.Envelope) (message.SubmitOutcome, error) {
						return message.SubmitOutcome{}, errors.New("down")
					}
				}
				counts := fix.tick()
				if fix.messages.calls() != testCase.wantCalls {
					t.Fatalf("calls = %d, want %d", fix.messages.calls(), testCase.wantCalls)
				}
				if counts.BoundedApps != 0 || fix.countLogs("step=submit_bound") != 0 {
					t.Fatalf("bounded: counts = %+v logs: %s", counts, fix.logs.String())
				}
				if fix.countLogs("cause=no_personal_id") != refusedCount {
					t.Fatalf("cause logs = %d, want %d", fix.countLogs("cause=no_personal_id"), refusedCount)
				}
				fix.wantOutcomes(testCase.wantOutcomes)
			})
		}
	}
}

// The store refuses an unknown routing, so the fail-closed branch is checked on
// the decision itself.
func TestUnknownRoutingFailsClosed(t *testing.T) {
	pref := routedPref(hashAlice, "carrier_pigeon", nil)
	cand := candidate{pref: &pref, typ: reminders.CatalogType{ID: "st"}}
	if got := earlyRoutingCause(cand); got != causeUnknownRouting {
		t.Fatalf("cause = %q", got)
	}
}

// Personal routing with no id: the row is written without a Submit, the log is
// emitted once per period across ticks, and the re-claimed row still counts.
func TestEarlyRoutingNilIDLogsOnceAndCountsEachTick(t *testing.T) {
	fix := routedFixture(t, routedPref(hashAlice, "personal", nil))
	counts := fix.tick()
	if fix.messages.calls() != 0 {
		t.Fatalf("calls = %d", fix.messages.calls())
	}
	row := fix.wantFire(hashAlice, "st", reminders.StatusFailed, reminders.ReasonDestinationUnavailable)
	if row.Attempts != 0 || counts.Failed != 1 || counts.BoundedApps != 0 {
		t.Fatalf("row = %+v counts = %+v", row, counts)
	}
	fix.wantLogFields("step=destination_unavailable", "app="+testApp, "type=st", "person="+hashAlice,
		"group="+testGroup, "cause=no_personal_id")
	fix.clock.Advance(time.Minute)
	counts = fix.tick()
	if fix.countLogs("cause=no_personal_id") != 1 || counts.Failed != 1 {
		t.Fatalf("logs: %s counts = %+v", fix.logs.String(), counts)
	}
}

func TestEarlyRoutingDoesNotTripBreaker(t *testing.T) {
	members := manyMembers(MaxConsecutiveSubmitFailures + 2)
	prefs := make([]reminders.Preference, 0, len(members)+1)
	for _, member := range members {
		prefs = append(prefs, routedPref(member, "personal", nil))
	}
	prefs = append(prefs, optedIn(hashLast))
	fix := routedMembersFixture(t, append(slices.Clone(members), hashLast), prefs)
	counts := fix.tick()
	if fix.messages.calls() != 1 {
		t.Fatalf("calls = %d, want only the healthy one", fix.messages.calls())
	}
	fix.wantFire(hashLast, "st", reminders.StatusSent, "")
	if counts.BoundedApps != 0 || counts.Failed != len(members) {
		t.Fatalf("counts = %+v", counts)
	}
}

func TestSentinelOnNtfyRoutingStaysSendFailed(t *testing.T) {
	fix := routedFixture(t, routedPref(hashAlice, "ntfy", nil))
	fix.messages.script = func(int, message.Envelope) (message.SubmitOutcome, error) {
		return message.SubmitOutcome{}, message.ErrPersonalDestinationUnavailable
	}
	fix.tick()
	row := fix.wantFire(hashAlice, "st", reminders.StatusFailed, reminders.ReasonSendFailed)
	if row.Attempts != 1 || fix.messages.calls() != 1 {
		t.Fatalf("attempts = %d calls = %d", row.Attempts, fix.messages.calls())
	}
}

func TestDestUnavailableDedupPruning(t *testing.T) {
	fix := newFixture(t)
	old := testNow.Add(-CatchUpWindow - time.Minute)
	fresh := testNow.Add(-time.Minute)
	fix.engine.destUnavailLogged[destUnavailKey{app: testApp, periodKey: "old", cause: "c"}] = old
	fix.engine.destUnavailLogged[destUnavailKey{app: testApp, periodKey: "new", cause: "c"}] = fresh
	fix.engine.destUnavailLogged[destUnavailKey{app: "gone", periodKey: "new", cause: "c"}] = fresh
	fix.tick()
	if len(fix.engine.destUnavailLogged) != 1 {
		t.Fatalf("dedup = %v", fix.engine.destUnavailLogged)
	}
	if _, kept := fix.engine.destUnavailLogged[destUnavailKey{app: testApp, periodKey: "new", cause: "c"}]; !kept {
		t.Fatalf("fresh entry dropped")
	}
}

// A real refusal's dedup entry is pruned once its period is past the catch-up
// window (the period is closed stale then), so the dedup map does not grow.
func TestRefusedPeriodEntryPrunedAfterCatchUpWindow(t *testing.T) {
	fix := routedFixture(t, routedPref(hashAlice, "personal", nil))
	fix.tick()
	if len(fix.engine.destUnavailLogged) != 1 {
		t.Fatalf("dedup = %v", fix.engine.destUnavailLogged)
	}
	var firstKey destUnavailKey
	for key := range fix.engine.destUnavailLogged {
		firstKey = key
	}
	fix.clock.Advance(CatchUpWindow + time.Hour)
	fix.tick()
	if _, stillThere := fix.engine.destUnavailLogged[firstKey]; stillThere {
		t.Fatalf("old period entry not pruned: %v", fix.engine.destUnavailLogged)
	}
	if len(fix.engine.destUnavailLogged) != 0 || fix.countLogs("cause=no_personal_id") != 1 {
		t.Fatalf("logs: %s", fix.logs.String())
	}
	fix.wantFire(hashAlice, "st", reminders.StatusSkipped, reminders.ReasonStale)
}

func TestPingAndLookaheadUseRoutedEnvelope(t *testing.T) {
	fix := newFixture(t)
	fix.putCatalog(testApp, pingCatalogDoc)
	pref := withWeekday(optedIn(hashAlice), 2)
	for _, typeID := range []string{"p_once", "la"} {
		pref = withTypeOverride(pref, reminders.PreferenceType{TypeID: typeID, Routing: "both", PersonalDestinationIDs: []int64{personalID}})
	}
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{
			{key: "pi", typeID: "p_once", at: testNow.Add(-3 * time.Hour)},
			{key: "li", typeID: "la", at: testNow.Add(24 * time.Hour)},
		}, []reminders.Preference{pref})
	fix.tick()
	if fix.messages.calls() != 2 {
		t.Fatalf("calls = %d", fix.messages.calls())
	}
	pingSeen, lookaheadSeen := 0, 0
	for _, envelope := range fix.pingEnvelopes() {
		if envelope.ToRecipientVia != message.RecipientViaBoth || !slices.Equal(envelope.ToPersonalDestinationIDs, []int64{personalID}) {
			t.Fatalf("envelope = %+v", envelope)
		}
		switch {
		case strings.Contains(envelope.Display.Title, "overdue"):
			pingSeen++
		case strings.Contains(envelope.Display.Title, "coming up"):
			lookaheadSeen++
		}
	}
	if pingSeen != 1 || lookaheadSeen != 1 {
		t.Fatalf("pings = %d lookaheads = %d", pingSeen, lookaheadSeen)
	}
}
