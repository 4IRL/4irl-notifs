package engine

import (
	"context"
	"errors"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/message"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/personal"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
)

// fakePersonals is the engine's usable-destination lookup. With no script nothing is usable, so the engine
// submits the named list and lets the message fake answer (the pre-Step-4 behaviour of every routing test).
type fakePersonals struct {
	mutex     sync.Mutex
	asked     [][]int64
	deadlines []time.Duration
	script    func(call int, ids []int64) ([]personal.Target, error)
}

func (fake *fakePersonals) UsableTargets(ctx context.Context, _, _ string, ids []int64) ([]personal.Target, error) {
	fake.mutex.Lock()
	fake.asked = append(fake.asked, slices.Clone(ids))
	call := len(fake.asked)
	if deadline, ok := ctx.Deadline(); ok {
		fake.deadlines = append(fake.deadlines, time.Until(deadline))
	}
	script := fake.script
	fake.mutex.Unlock()
	if script == nil {
		return nil, nil
	}
	return script(call, ids)
}

func (fake *fakePersonals) calls() int {
	fake.mutex.Lock()
	defer fake.mutex.Unlock()
	return len(fake.asked)
}

// usableIDs builds a lookup result of discord targets.
func usableIDs(ids ...int64) []personal.Target {
	targets := make([]personal.Target, 0, len(ids))
	for _, id := range ids {
		targets = append(targets, personal.Target{ID: id, Type: personal.TypeDiscord})
	}
	return targets
}

// listPref is an opted-in preference whose "st" type names the given ids.
func listPref(hash, routing string, ids ...int64) reminders.Preference {
	return withTypeOverride(optedIn(hash), reminders.PreferenceType{TypeID: "st", Routing: routing, PersonalDestinationIDs: ids})
}

// refuseFirst refuses the first Submit with the personal sentinel and accepts the rest.
func refuseFirst(call int, _ message.Envelope) (message.SubmitOutcome, error) {
	if call == 1 {
		return message.SubmitOutcome{}, message.ErrPersonalDestinationUnavailable
	}
	return message.SubmitOutcome{}, nil
}

func (fix *fixture) submittedIDs() [][]int64 {
	var lists [][]int64
	for _, envelope := range fix.pingEnvelopes() {
		lists = append(lists, envelope.ToPersonalDestinationIDs)
	}
	return lists
}

func TestUsableSubsetIsSubmitted(t *testing.T) {
	fix := routedFixture(t, listPref(hashAlice, "personal", 1, 2, 3))
	fix.personals.script = func(int, []int64) ([]personal.Target, error) { return usableIDs(1, 3), nil }
	fix.tick()
	if got := fix.submittedIDs(); len(got) != 1 || !slices.Equal(got[0], []int64{1, 3}) {
		t.Fatalf("submitted = %v, want one submit with [1 3]", got)
	}
	if row := fix.wantFire(hashAlice, "st", reminders.StatusSent, ""); row.Outcome != reminders.OutcomeSent {
		t.Fatalf("outcome = %s", row.Outcome)
	}
	fix.wantLogFields("step=personal_dropped", "app="+testApp, "type=st", "person="+hashAlice, "dropped_ids=[2]")
	if fix.countLogs("step=personal_dropped") != 1 {
		t.Fatalf("logs: %s", fix.logs.String())
	}
}

func TestAllUsableLogsNoDroppedLine(t *testing.T) {
	fix := routedFixture(t, listPref(hashAlice, "personal", 1, 2))
	fix.personals.script = func(int, []int64) ([]personal.Target, error) { return usableIDs(1, 2), nil }
	fix.tick()
	if fix.countLogs("step=personal_dropped") != 0 {
		t.Fatalf("logs: %s", fix.logs.String())
	}
}

func TestBothWithOneOfTwoUnusableSendsNtfyPlusTheOther(t *testing.T) {
	fix := routedFixture(t, listPref(hashAlice, "both", 1, 2))
	fix.personals.script = func(int, []int64) ([]personal.Target, error) { return usableIDs(2), nil }
	fix.tick()
	envelopes := fix.pingEnvelopes()
	if len(envelopes) != 1 || envelopes[0].ToRecipientVia != message.RecipientViaBoth ||
		!slices.Equal(envelopes[0].ToPersonalDestinationIDs, []int64{2}) {
		t.Fatalf("envelopes = %+v", envelopes)
	}
	if row := fix.wantFire(hashAlice, "st", reminders.StatusSent, ""); row.Outcome != reminders.OutcomeSent {
		t.Fatalf("outcome = %s", row.Outcome)
	}
}

func TestNoneUsablePersonalIsDestinationUnavailable(t *testing.T) {
	fix := routedFixture(t, listPref(hashAlice, "personal", 1, 2))
	fix.messages.script = scriptSentinelUnlessNtfy
	fix.tick()
	if got := fix.submittedIDs(); len(got) != 1 || !slices.Equal(got[0], []int64{1, 2}) {
		t.Fatalf("submitted = %v, want the named list", got)
	}
	fix.wantFire(hashAlice, "st", reminders.StatusFailed, reminders.ReasonDestinationUnavailable)
}

func TestNoneUsableBothFallsBackToNtfy(t *testing.T) {
	fix := routedFixture(t, listPref(hashAlice, "both", 1, 2))
	fix.messages.script = scriptSentinelUnlessNtfy
	counts := fix.tick()
	if row := fix.wantFire(hashAlice, "st", reminders.StatusSent, ""); row.Outcome != reminders.OutcomeSentFallback || counts.Fallbacks != 1 {
		t.Fatalf("outcome = %s counts = %+v", row.Outcome, counts)
	}
}

func TestLookupErrorSendsNothingAndRetries(t *testing.T) {
	fix := routedFixture(t, listPref(hashAlice, "both", 1, 2))
	fix.personals.script = func(int, []int64) ([]personal.Target, error) { return nil, errors.New("db down") }
	counts := fix.tick()
	if fix.messages.calls() != 0 || counts.Failed != 1 {
		t.Fatalf("calls = %d counts = %+v", fix.messages.calls(), counts)
	}
	fix.wantFire(hashAlice, "st", reminders.StatusFailed, reminders.ReasonSendFailed)
	fix.wantLogFields("step=personal_lookup", "app="+testApp, "type=st", "db down")
	fix.personals.script = func(int, []int64) ([]personal.Target, error) { return usableIDs(1, 2), nil }
	fix.clock.Advance(time.Hour)
	fix.tick()
	if fix.messages.calls() != 1 {
		t.Fatalf("calls after retry = %d", fix.messages.calls())
	}
	fix.wantFire(hashAlice, "st", reminders.StatusSent, "")
}

func TestNilPersonalLookupIsSendFailed(t *testing.T) {
	fix := routedFixture(t, listPref(hashAlice, "personal", 1))
	fix.engine.config.Personal = nil
	fix.tick()
	if fix.messages.calls() != 0 {
		t.Fatalf("calls = %d, want none", fix.messages.calls())
	}
	fix.wantFire(hashAlice, "st", reminders.StatusFailed, reminders.ReasonSendFailed)
	fix.wantLogFields("step=personal_lookup", "app="+testApp, "type=st", "not configured")
}

func TestNtfyRoutingNeverLooksUp(t *testing.T) {
	fix := routedFixture(t, listPref(hashAlice, "ntfy", 1, 2))
	fix.tick()
	if fix.personals.calls() != 0 || fix.messages.calls() != 1 {
		t.Fatalf("lookups = %d submits = %d", fix.personals.calls(), fix.messages.calls())
	}
}

func TestLostRaceResubmitsTheNewUsableSet(t *testing.T) {
	fix := routedFixture(t, listPref(hashAlice, "personal", 1, 2))
	fix.personals.script = func(call int, _ []int64) ([]personal.Target, error) {
		if call == 1 {
			return usableIDs(1, 2), nil
		}
		return usableIDs(2), nil
	}
	fix.messages.script = refuseFirst
	fix.tick()
	got := fix.submittedIDs()
	if len(got) != 2 || !slices.Equal(got[0], []int64{1, 2}) || !slices.Equal(got[1], []int64{2}) {
		t.Fatalf("submitted = %v", got)
	}
	if row := fix.wantFire(hashAlice, "st", reminders.StatusSent, ""); row.Outcome != reminders.OutcomeSent {
		t.Fatalf("outcome = %s", row.Outcome)
	}
}

func TestLostRaceTwiceIsSendFailedThenSendsOnce(t *testing.T) {
	fix := routedFixture(t, listPref(hashAlice, "both", 1, 2))
	fix.personals.script = func(call int, _ []int64) ([]personal.Target, error) {
		if call == 1 {
			return usableIDs(1, 2), nil
		}
		return usableIDs(2), nil
	}
	fix.messages.script = func(call int, _ message.Envelope) (message.SubmitOutcome, error) {
		if call <= 2 {
			return message.SubmitOutcome{}, message.ErrPersonalDestinationUnavailable
		}
		return message.SubmitOutcome{}, nil
	}
	fix.tick()
	if fix.messages.calls() != 2 {
		t.Fatalf("calls = %d, want the two refused submits and no ntfy fallback", fix.messages.calls())
	}
	fix.wantFire(hashAlice, "st", reminders.StatusFailed, reminders.ReasonSendFailed)
	if got := fix.submittedIDs(); !slices.Equal(got[0], []int64{1, 2}) || !slices.Equal(got[1], []int64{2}) {
		t.Fatalf("submitted = %v", got)
	}
	fix.wantLogFields("step=personal_lost_race")
	fix.personals.script = func(int, []int64) ([]personal.Target, error) { return usableIDs(2), nil }
	fix.clock.Advance(time.Hour)
	fix.tick()
	if fix.messages.calls() != 3 {
		t.Fatalf("calls after retry = %d, want exactly one more", fix.messages.calls())
	}
	fix.wantFire(hashAlice, "st", reminders.StatusSent, "")
}

func lostThenNoneUsable(call int, _ []int64) ([]personal.Target, error) {
	if call == 1 {
		return usableIDs(1), nil
	}
	return nil, nil
}

func TestLostRaceThenNoneUsableBothSendsNtfyOnly(t *testing.T) {
	fix := routedFixture(t, listPref(hashAlice, "both", 1, 2))
	fix.personals.script = lostThenNoneUsable
	fix.messages.script = scriptSentinelUnlessNtfy
	counts := fix.tick()
	got := fix.submittedIDs()
	if len(got) != 3 || !slices.Equal(got[0], []int64{1}) || !slices.Equal(got[1], []int64{1, 2}) || len(got[2]) != 0 {
		t.Fatalf("submitted = %v", got)
	}
	if row := fix.wantFire(hashAlice, "st", reminders.StatusSent, ""); row.Outcome != reminders.OutcomeSentFallback || counts.Fallbacks != 1 {
		t.Fatalf("outcome = %s counts = %+v", row.Outcome, counts)
	}
}

func TestLostRaceThenNoneUsablePersonalIsDestinationUnavailable(t *testing.T) {
	fix := routedFixture(t, listPref(hashAlice, "personal", 1, 2))
	fix.personals.script = lostThenNoneUsable
	fix.messages.script = scriptSentinelUnlessNtfy
	fix.tick()
	fix.wantFire(hashAlice, "st", reminders.StatusFailed, reminders.ReasonDestinationUnavailable)
}

func TestLostRaceThenSecondLookupErrorIsSendFailed(t *testing.T) {
	fix := routedFixture(t, listPref(hashAlice, "both", 1, 2))
	fix.personals.script = func(call int, _ []int64) ([]personal.Target, error) {
		if call == 1 {
			return usableIDs(1), nil
		}
		return nil, errors.New("db down")
	}
	fix.messages.script = refuseFirst
	fix.tick()
	if fix.messages.calls() != 1 {
		t.Fatalf("calls = %d, want only the refused submit", fix.messages.calls())
	}
	fix.wantFire(hashAlice, "st", reminders.StatusFailed, reminders.ReasonSendFailed)
	if fix.countLogs("step=personal_lookup") != 1 {
		t.Fatalf("logs: %s", fix.logs.String())
	}
}

func TestLookupGetsItsOwnSubmitTimeoutDeadline(t *testing.T) {
	fix := routedFixture(t, listPref(hashAlice, "personal", 1, 2))
	fix.personals.script = func(call int, _ []int64) ([]personal.Target, error) {
		if call == 1 {
			return usableIDs(1, 2), nil
		}
		return usableIDs(2), nil
	}
	fix.messages.script = refuseFirst
	fix.tick()
	deadlines := fix.personals.deadlines
	if len(deadlines) != 2 {
		t.Fatalf("deadlines = %v, want both lookups bounded", deadlines)
	}
	for _, deadline := range deadlines {
		if deadline > SubmitTimeout || deadline < SubmitTimeout-5*time.Second {
			t.Fatalf("deadlines = %v, want about %v", deadlines, SubmitTimeout)
		}
	}
}

func TestLookupDeadlineExceededIsSendFailedAndLogged(t *testing.T) {
	fix := routedFixture(t, listPref(hashAlice, "personal", 1))
	fix.personals.script = func(int, []int64) ([]personal.Target, error) { return nil, context.DeadlineExceeded }
	fix.tick()
	fix.wantFire(hashAlice, "st", reminders.StatusFailed, reminders.ReasonSendFailed)
	fix.wantLogFields("step=personal_lookup", "deadline exceeded")
}

func TestRepeatedLookupFailuresTripTheBreaker(t *testing.T) {
	members := manyMembers(MaxConsecutiveSubmitFailures + 3)
	prefs := make([]reminders.Preference, 0, len(members))
	for _, member := range members {
		prefs = append(prefs, listPref(member, "personal", 1))
	}
	fix := routedMembersFixture(t, members, prefs)
	fix.personals.script = func(int, []int64) ([]personal.Target, error) { return nil, errors.New("db down") }
	counts := fix.tick()
	if fix.personals.calls() != MaxConsecutiveSubmitFailures || counts.BoundedApps != 1 {
		t.Fatalf("lookups = %d counts = %+v, want the breaker at %d", fix.personals.calls(), counts, MaxConsecutiveSubmitFailures)
	}
}

func TestShutdownDuringLookupCompletesNothing(t *testing.T) {
	for _, shutdownCall := range []int{1, 2} {
		fix := routedFixture(t, listPref(hashAlice, "both", 1, 2))
		ctx, cancel := context.WithCancel(context.Background())
		fix.personals.script = func(call int, _ []int64) ([]personal.Target, error) {
			if call == shutdownCall {
				cancel()
				return nil, context.Canceled
			}
			return usableIDs(1), nil
		}
		fix.messages.script = refuseFirst
		_, err := fix.engine.Tick(ctx)
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("call %d: tick err = %v", shutdownCall, err)
		}
		if want := shutdownCall - 1; fix.messages.calls() != want {
			t.Fatalf("call %d: submits = %d, want %d", shutdownCall, fix.messages.calls(), want)
		}
		fix.wantFire(hashAlice, "st", reminders.StatusClaimed, "")
		if fix.countLogs("step=personal_lookup") != 0 || fix.countLogs("level=ERROR") != 0 {
			t.Fatalf("call %d: shutdown logged a failure: %s", shutdownCall, fix.logs.String())
		}
	}
}
