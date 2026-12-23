package heartbeat

import (
	"reflect"
	"testing"
	"time"
)

const testProbeInterval = 300

func probeCheck(state string, failures int) StoredCheck {
	check := newTestCheck(state)
	check.PeriodSeconds = testProbeInterval
	check.GraceSeconds = testProbeInterval * (ProbeFailureThreshold + 1)
	check.Probe = &ProbeState{
		Config: ProbeConfig{
			URL:              "https://example.com/health",
			ExpectedStatuses: []int{200},
			TimeoutSeconds:   5,
			IntervalSeconds:  testProbeInterval,
		},
		ConsecutiveFailures: failures,
		NextProbeAt:         baseTime,
		ConfigVersion:       4,
	}
	if state == StateDown {
		check.DownSince = timePointer(baseTime.Add(-time.Hour))
		check.DownReason = stringPointer(ReasonHTTPStatus)
		check.Probe.DownDetail = stringPointer("old detail")
	}
	return check
}

// downWithoutReason is a down probe check whose stored DownReason is nil.
func downWithoutReason(failures int) StoredCheck {
	check := probeCheck(StateDown, failures)
	check.DownReason = nil
	return check
}

func failResult(reason string, detail string) ProbeResult {
	return ProbeResult{Reason: stringPointer(reason), Detail: detail}
}

func intPointer(value int) *int { return &value }

func TestApplyProbeResultTable(t *testing.T) {
	now := baseTime.Add(time.Minute)
	noHoldOff := time.Time{}
	cases := []struct {
		name        string
		check       StoredCheck
		result      ProbeResult
		holdOff     time.Time
		wantApplied bool
		wantAlert   string
		wantState   string
		wantFails   int
		wantReason  string // expected DownReason, "" for nil
		wantDetail  string // expected Probe.DownDetail, "" for nil
	}{
		{"new success goes up silently", probeCheck(StateNew, 0), ProbeResult{}, noHoldOff, true, "", StateUp, 0, "", ""},
		{"up success stays up", probeCheck(StateUp, 2), ProbeResult{}, noHoldOff, true, "", StateUp, 0, "", ""},
		{"up failure below N stays up", probeCheck(StateUp, 0), failResult(ReasonTimeout, "x"), noHoldOff, true, "", StateUp, 1, "", ""},
		{"up failure N-1 to N goes down", probeCheck(StateUp, ProbeFailureThreshold-1), failResult(ReasonTimeout, "slow"), noHoldOff, true, AlertDown, StateDown, ProbeFailureThreshold, ReasonTimeout, "slow"},
		{"new failure Nth goes down", probeCheck(StateNew, ProbeFailureThreshold-1), failResult(ReasonNetwork, ""), noHoldOff, true, AlertDown, StateDown, ProbeFailureThreshold, ReasonNetwork, ""},
		{"new failure below N stays new", probeCheck(StateNew, 0), failResult(ReasonNetwork, ""), noHoldOff, true, "", StateNew, 1, "", ""},
		{"down success recovers", probeCheck(StateDown, 5), ProbeResult{}, noHoldOff, true, AlertRecovered, StateUp, 0, "", ""},
		{"down failure different reason keeps both", probeCheck(StateDown, 5), failResult(ReasonTimeout, "new"), noHoldOff, true, "", StateDown, 6, ReasonHTTPStatus, "old detail"},
		{"down failure same reason keeps both", probeCheck(StateDown, 5), failResult(ReasonHTTPStatus, "new"), noHoldOff, true, "", StateDown, 6, ReasonHTTPStatus, "old detail"},
		{"hold-off defers down", probeCheck(StateUp, ProbeFailureThreshold-1), failResult(ReasonTimeout, "x"), now.Add(time.Hour), true, "", StateUp, ProbeFailureThreshold, "", ""},
		{"hold-off boundary transitions", probeCheck(StateUp, ProbeFailureThreshold-1), failResult(ReasonTimeout, "x"), now, true, AlertDown, StateDown, ProbeFailureThreshold, ReasonTimeout, "x"},
		{"down nil reason failure keeps nil reason", downWithoutReason(5), failResult(ReasonTimeout, "new"), noHoldOff, true, "", StateDown, 6, "", "old detail"},
		{"down success inside hold-off still recovers", probeCheck(StateDown, 5), ProbeResult{}, now.Add(time.Hour), true, AlertRecovered, StateUp, 0, "", ""},
		{"hold-off success resets without transition", probeCheck(StateUp, ProbeFailureThreshold), ProbeResult{}, now.Add(time.Hour), true, "", StateUp, 0, "", ""},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			after, applied, emitted := ApplyProbeResult(testCase.check, testCase.result, now, testCase.holdOff)
			if applied != testCase.wantApplied {
				t.Fatalf("applied = %v, want %v", applied, testCase.wantApplied)
			}
			assertEmitted(t, testCase.check, after, emitted, testCase.wantAlert)
			if after.State != testCase.wantState {
				t.Fatalf("State = %q, want %q", after.State, testCase.wantState)
			}
			if after.Probe.ConsecutiveFailures != testCase.wantFails {
				t.Fatalf("failures = %d, want %d", after.Probe.ConsecutiveFailures, testCase.wantFails)
			}
			if got := derefString(after.DownReason); got != testCase.wantReason {
				t.Fatalf("DownReason = %q, want %q", got, testCase.wantReason)
			}
			if got := derefString(after.Probe.DownDetail); got != testCase.wantDetail {
				t.Fatalf("DownDetail = %q, want %q", got, testCase.wantDetail)
			}
			if !after.AnchorAt.Equal(now) {
				t.Fatalf("AnchorAt = %v, want %v", after.AnchorAt, now)
			}
			if after.Probe.LastResult == nil || !after.Probe.LastResult.At.Equal(now) {
				t.Fatalf("LastResult = %+v, want At %v", after.Probe.LastResult, now)
			}
			success := testCase.result.Reason == nil
			if success {
				if after.LastPingAt == nil || !after.LastPingAt.Equal(now) || derefString(after.LastPingKind) != PingSuccess {
					t.Fatalf("last ping = %v / %v, want success at now", after.LastPingAt, after.LastPingKind)
				}
			} else if !reflect.DeepEqual(after.LastPingAt, testCase.check.LastPingAt) {
				t.Fatalf("LastPingAt changed on a failure: %v", after.LastPingAt)
			}
			if testCase.wantAlert == AlertRecovered && after.DownSince == nil {
				t.Fatal("DownSince dropped on recovery")
			}
		})
	}
}

func derefString(value *string) string {
	if value == nil {
		return ""
	}
	return *value
}

func TestApplyProbeResultDownMissedIsOverwritten(t *testing.T) {
	check := probeCheck(StateDown, 0)
	check.DownReason = stringPointer(ReasonMissed)
	check.Probe.DownDetail = nil
	after, applied, emitted := ApplyProbeResult(check, failResult(ReasonTLS, "bad cert"), baseTime.Add(time.Minute), time.Time{})
	if !applied || emitted {
		t.Fatalf("applied/emitted = %v/%v, want true/false", applied, emitted)
	}
	if derefString(after.DownReason) != ReasonTLS || derefString(after.Probe.DownDetail) != "bad cert" {
		t.Fatalf("reason/detail = %q/%q", derefString(after.DownReason), derefString(after.Probe.DownDetail))
	}
}

func TestApplyProbeResultDownUnrecognisedReasonKept(t *testing.T) {
	check := probeCheck(StateDown, 0)
	check.DownReason = stringPointer("mystery")
	after, applied, emitted := ApplyProbeResult(check, failResult(ReasonTLS, "bad cert"), baseTime.Add(time.Minute), time.Time{})
	if !applied || emitted {
		t.Fatalf("applied/emitted = %v/%v, want true/false", applied, emitted)
	}
	if derefString(after.DownReason) != "mystery" || derefString(after.Probe.DownDetail) != "old detail" {
		t.Fatalf("reason/detail = %q/%q", derefString(after.DownReason), derefString(after.Probe.DownDetail))
	}
}

func TestApplyProbeResultStatusRange(t *testing.T) {
	cases := []struct {
		name   string
		status *int
		want   *int
	}{
		{"nil", nil, nil},
		{"100", intPointer(100), intPointer(100)},
		{"599", intPointer(599), intPointer(599)},
		{"600", intPointer(600), nil},
		{"999", intPointer(999), nil},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			result := ProbeResult{Status: testCase.status, Reason: stringPointer(ReasonHTTPStatus)}
			after, applied, _ := ApplyProbeResult(probeCheck(StateUp, 0), result, baseTime.Add(time.Minute), time.Time{})
			if !applied {
				t.Fatal("applied = false, want true")
			}
			if after.Probe.ConsecutiveFailures != 1 {
				t.Fatalf("failures = %d, want 1", after.Probe.ConsecutiveFailures)
			}
			if !reflect.DeepEqual(after.Probe.LastResult.Status, testCase.want) {
				t.Fatalf("Status = %v, want %v", after.Probe.LastResult.Status, testCase.want)
			}
		})
	}
}

func TestApplyProbeResultOutOfRangeStatusCanGoDown(t *testing.T) {
	result := ProbeResult{Status: intPointer(999), Reason: stringPointer(ReasonHTTPStatus)}
	after, applied, emitted := ApplyProbeResult(probeCheck(StateUp, ProbeFailureThreshold-1), result, baseTime.Add(time.Minute), time.Time{})
	if !applied || !emitted || after.State != StateDown {
		t.Fatalf("applied/emitted/state = %v/%v/%q", applied, emitted, after.State)
	}
}

func TestApplyProbeResultEmptyDetailStoredAsNil(t *testing.T) {
	after, _, _ := ApplyProbeResult(probeCheck(StateUp, ProbeFailureThreshold-1), failResult(ReasonTimeout, ""), baseTime.Add(time.Minute), time.Time{})
	if after.Probe.LastResult.Detail != nil || after.Probe.DownDetail != nil {
		t.Fatalf("detail pointers = %v / %v, want nil", after.Probe.LastResult.Detail, after.Probe.DownDetail)
	}
	after, _, _ = ApplyProbeResult(probeCheck(StateUp, ProbeFailureThreshold-1), failResult(ReasonTimeout, "  \n "), baseTime.Add(time.Minute), time.Time{})
	if after.Probe.LastResult.Detail != nil || after.Probe.DownDetail != nil {
		t.Fatalf("blank detail pointers = %v / %v, want nil", after.Probe.LastResult.Detail, after.Probe.DownDetail)
	}
	after, _, _ = ApplyProbeResult(probeCheck(StateUp, ProbeFailureThreshold-1), failResult(ReasonTimeout, "boom"), baseTime.Add(time.Minute), time.Time{})
	if derefString(after.Probe.LastResult.Detail) != "boom" || derefString(after.Probe.DownDetail) != "boom" {
		t.Fatalf("detail = %q / %q, want boom", derefString(after.Probe.LastResult.Detail), derefString(after.Probe.DownDetail))
	}
}

func TestApplyProbeResultSanitisesDetail(t *testing.T) {
	after, _, _ := ApplyProbeResult(probeCheck(StateUp, 0), failResult(ReasonNetwork, "dial https://user:pw@host.example/path?q=1 failed"), baseTime.Add(time.Minute), time.Time{})
	got := derefString(after.Probe.LastResult.Detail)
	if got != SanitizeProbeDetail("dial https://user:pw@host.example/path?q=1 failed") || got == "" {
		t.Fatalf("detail = %q", got)
	}
}

func TestApplyProbeResultDenies(t *testing.T) {
	paused := probeCheck(StateUp, 0)
	paused.Paused = true
	cases := []struct {
		name   string
		check  StoredCheck
		result ProbeResult
	}{
		{"paused", paused, failResult(ReasonTimeout, "")},
		{"paused success", paused, ProbeResult{}},
		{"push check", newTestCheck(StateUp), failResult(ReasonTimeout, "")},
		{"unknown state", probeCheck("bogus", 0), failResult(ReasonTimeout, "")},
		{"missed reason", probeCheck(StateUp, 0), failResult(ReasonMissed, "")},
		{"fail reason", probeCheck(StateUp, 0), failResult(ReasonFail, "")},
		{"unknown reason", probeCheck(StateUp, 0), failResult("nope", "")},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			before := deepCopyCheck(testCase.check)
			after, applied, emitted := ApplyProbeResult(testCase.check, testCase.result, baseTime.Add(time.Minute), time.Time{})
			if applied || emitted {
				t.Fatalf("applied/emitted = %v/%v, want false/false", applied, emitted)
			}
			if !reflect.DeepEqual(after, before) || !reflect.DeepEqual(testCase.check, before) {
				t.Fatal("denied result changed the check")
			}
		})
	}
}

func deepCopyCheck(check StoredCheck) StoredCheck {
	copied := check
	if check.Probe != nil {
		copied.Probe = cloneProbe(check.Probe)
	}
	return copied
}

func TestHoldOffDefersThenTransitionsOnce(t *testing.T) {
	holdOff := baseTime.Add(10 * time.Minute)
	check := probeCheck(StateUp, 0)
	for step := 1; step <= ProbeFailureThreshold+2; step++ {
		now := baseTime.Add(time.Duration(step) * time.Minute)
		after, applied, emitted := ApplyProbeResult(check, failResult(ReasonTimeout, "x"), now, holdOff)
		if !applied || emitted || after.State != StateUp {
			t.Fatalf("step %d inside hold-off: applied/emitted/state = %v/%v/%q", step, applied, emitted, after.State)
		}
		check = after
	}
	if check.Probe.ConsecutiveFailures != ProbeFailureThreshold+2 {
		t.Fatalf("failures = %d, want %d", check.Probe.ConsecutiveFailures, ProbeFailureThreshold+2)
	}
	first, _, emitted := ApplyProbeResult(check, failResult(ReasonTimeout, "x"), holdOff, holdOff)
	if !emitted || first.State != StateDown {
		t.Fatalf("first after hold-off: emitted/state = %v/%q", emitted, first.State)
	}
	second, applied, emitted := ApplyProbeResult(first, failResult(ReasonTimeout, "x"), holdOff.Add(time.Minute), holdOff)
	if !applied || emitted || second.AlertSeq != first.AlertSeq {
		t.Fatalf("second: applied/emitted = %v/%v, want true/false", applied, emitted)
	}
}

func TestDerivedStateProbeNeverLate(t *testing.T) {
	now := baseTime.Add(time.Duration(testProbeInterval*3) * time.Second)
	if got := DerivedState(probeCheck(StateUp, 0), now); got != StateUp {
		t.Fatalf("probe DerivedState = %q, want up", got)
	}
	push := newTestCheck(StateUp)
	if got := DerivedState(push, baseTime.Add(time.Duration(periodSeconds+1)*time.Second)); got != StateLate {
		t.Fatalf("push DerivedState = %q, want late", got)
	}
}

func TestApplyPingOnProbeIsNoOp(t *testing.T) {
	check := probeCheck(StateNew, 0)
	after, emitted := ApplyPing(check, PingFail, baseTime.Add(time.Minute))
	if emitted || !reflect.DeepEqual(after, check) {
		t.Fatalf("ApplyPing changed a probe check: emitted=%v", emitted)
	}
}

func TestApplyPauseProbeBumpsVersionOnce(t *testing.T) {
	check := probeCheck(StateUp, 0)
	paused := ApplyPause(check)
	if !paused.Paused || paused.Probe.ConfigVersion != check.Probe.ConfigVersion+1 {
		t.Fatalf("paused/version = %v/%d", paused.Paused, paused.Probe.ConfigVersion)
	}
	again := ApplyPause(paused)
	if again.Probe.ConfigVersion != paused.Probe.ConfigVersion {
		t.Fatalf("second pause bumped version to %d", again.Probe.ConfigVersion)
	}
}

func TestApplyResumeProbeResets(t *testing.T) {
	check := probeCheck(StateUp, 2)
	check.Paused = true
	check.Probe.LastResult = &ProbeResultRecord{At: baseTime, Reason: stringPointer(ReasonTimeout)}
	now := baseTime.Add(time.Hour)
	after := ApplyResume(check, now)
	if after.Paused || after.Probe.ConsecutiveFailures != 0 || after.Probe.LastResult != nil {
		t.Fatalf("resume did not reset: %+v", after.Probe)
	}
	if after.Probe.ConfigVersion != check.Probe.ConfigVersion+1 {
		t.Fatalf("version = %d", after.Probe.ConfigVersion)
	}
	if !after.Probe.NextProbeAt.Equal(now.Add(testProbeInterval*time.Second)) || !after.AnchorAt.Equal(now) {
		t.Fatalf("next/anchor = %v/%v", after.Probe.NextProbeAt, after.AnchorAt)
	}
}

func TestApplyResumeUnpausedProbeIsNoOp(t *testing.T) {
	check := probeCheck(StateUp, 2)
	after := ApplyResume(check, baseTime.Add(time.Hour))
	if !reflect.DeepEqual(after, check) {
		t.Fatal("resume of an unpaused probe changed it")
	}
}

func TestApplyResumeDownProbeKeepsDownFields(t *testing.T) {
	check := probeCheck(StateDown, 5)
	check.Paused = true
	after := ApplyResume(check, baseTime.Add(time.Hour))
	if after.State != StateDown || derefString(after.DownReason) != ReasonHTTPStatus || derefString(after.Probe.DownDetail) != "old detail" {
		t.Fatalf("down fields changed: %q %q %q", after.State, derefString(after.DownReason), derefString(after.Probe.DownDetail))
	}
}

func TestApplyProbeResetPushUnchangedAndDownKept(t *testing.T) {
	push := newTestCheck(StateUp)
	if after := ApplyProbeReset(push, baseTime.Add(time.Hour)); !reflect.DeepEqual(after, push) {
		t.Fatal("reset changed a push check")
	}
	down := probeCheck(StateDown, 5)
	after := ApplyProbeReset(down, baseTime.Add(time.Hour))
	if after.State != StateDown || derefString(after.DownReason) != ReasonHTTPStatus || derefString(after.Probe.DownDetail) != "old detail" {
		t.Fatal("reset changed down fields")
	}
}

func TestAdvanceTickProbeMissedClearsDetail(t *testing.T) {
	check := probeCheck(StateUp, 1)
	check.Probe.DownDetail = stringPointer("stale")
	now := Deadline(check).Add(time.Second)
	after, changed := AdvanceTick(check, now)
	if !changed || after.State != StateDown || derefString(after.DownReason) != ReasonMissed || after.Probe.DownDetail != nil {
		t.Fatalf("changed/state/detail = %v/%q/%v", changed, after.State, after.Probe.DownDetail)
	}
}

func TestAdvanceTickProbeFreshAnchorStaysUp(t *testing.T) {
	check := probeCheck(StateUp, ProbeFailureThreshold-1)
	after, changed := AdvanceTick(check, check.AnchorAt.Add(time.Duration(testProbeInterval)*time.Second))
	if changed || after.State != StateUp {
		t.Fatalf("changed/state = %v/%q", changed, after.State)
	}
}

func outsideWatchDown(reason string) StoredCheck {
	check := richProbeCheck(StateDown, 5)
	check.DownReason = stringPointer(reason)
	check.AlertSeq = 7
	check.PendingAlert = stringPointer(AlertDown)
	check.LastPingAt = timePointer(baseTime.Add(-2 * time.Hour))
	check.LastPingKind = stringPointer(PingSuccess)
	return check
}

func TestApplyOutsideWatchDeliveredDownResetsWithRecovery(t *testing.T) {
	for _, reason := range []string{ReasonMissed, ReasonNetwork, ReasonHTTPStatus} {
		check := outsideWatchDown(reason)
		check.PendingAlert = nil
		wantProbe := *cloneProbe(check.Probe)
		wantAnchor := check.AnchorAt
		now := check.AnchorAt.Add(24 * time.Hour)
		after, changed := ApplyOutsideWatch(check, now)
		if !changed {
			t.Fatalf("%s: not changed", reason)
		}
		if after.State != StateNew || after.DownReason != nil {
			t.Fatalf("%s: down fields not cleared: state=%q", reason, after.State)
		}
		if after.PendingAlert == nil || *after.PendingAlert != AlertRecovered || after.AlertSeq != check.AlertSeq+1 {
			t.Fatalf("%s: pending/alertseq = %v/%d", reason, after.PendingAlert, after.AlertSeq)
		}
		if !reflect.DeepEqual(after.DownSince, check.DownSince) {
			t.Fatalf("%s: DownSince not retained", reason)
		}
		if after.Probe.DownDetail != nil || after.Probe.ConsecutiveFailures != 0 {
			t.Fatalf("%s: probe not cleared: failures=%d", reason, after.Probe.ConsecutiveFailures)
		}
		if !after.AnchorAt.Equal(now) {
			t.Fatalf("%s: anchor = %v", reason, after.AnchorAt)
		}
		if !reflect.DeepEqual(after.LastPingAt, check.LastPingAt) || !reflect.DeepEqual(after.LastPingKind, check.LastPingKind) {
			t.Fatalf("%s: last ping changed", reason)
		}
		if !reflect.DeepEqual(after.Probe.LastResult, wantProbe.LastResult) {
			t.Fatalf("%s: last result changed", reason)
		}
		if !after.Probe.NextProbeAt.Equal(wantProbe.NextProbeAt) {
			t.Fatalf("%s: next probe changed", reason)
		}
		if after.Probe == check.Probe {
			t.Fatalf("%s: result aliases input probe", reason)
		}
		if !reflect.DeepEqual(*check.Probe, wantProbe) || !check.AnchorAt.Equal(wantAnchor) || check.State != StateDown {
			t.Fatalf("%s: input mutated", reason)
		}
	}
}

func TestApplyOutsideWatchUnsentDownIsDroppedSilently(t *testing.T) {
	check := outsideWatchDown(ReasonNetwork)
	after, changed := ApplyOutsideWatch(check, check.AnchorAt.Add(time.Hour))
	if !changed || after.State != StateNew || after.PendingAlert != nil || after.AlertSeq != check.AlertSeq {
		t.Fatalf("changed/state/pending/seq = %v/%q/%v/%d", changed, after.State, after.PendingAlert, after.AlertSeq)
	}
}

func TestApplyOutsideWatchRecoveredPendingOnEntryTreatedLikeDelivered(t *testing.T) {
	check := outsideWatchDown(ReasonNetwork)
	check.PendingAlert = stringPointer(AlertRecovered)
	after, changed := ApplyOutsideWatch(check, check.AnchorAt.Add(time.Hour))
	if !changed || after.PendingAlert == nil || *after.PendingAlert != AlertRecovered || after.AlertSeq != check.AlertSeq+1 {
		t.Fatalf("changed/pending/seq = %v/%v/%d", changed, after.PendingAlert, after.AlertSeq)
	}
}

func TestApplyOutsideWatchSecondPassEmitsNothing(t *testing.T) {
	for _, pending := range []*string{nil, stringPointer(AlertDown)} {
		check := outsideWatchDown(ReasonMissed)
		check.PendingAlert = pending
		now := check.AnchorAt.Add(time.Hour)
		first, _ := ApplyOutsideWatch(check, now)
		again, changed := ApplyOutsideWatch(first, now)
		if changed || !reflect.DeepEqual(again, first) {
			t.Fatalf("same-instant second pass changed = %v", changed)
		}
		later, laterChanged := ApplyOutsideWatch(first, now.Add(time.Duration(first.PeriodSeconds)*time.Second+time.Second))
		if !laterChanged || later.AlertSeq != first.AlertSeq || !reflect.DeepEqual(later.PendingAlert, first.PendingAlert) {
			t.Fatalf("later pass changed = %v seq %d (want %d)", laterChanged, later.AlertSeq, first.AlertSeq)
		}
	}
}

func TestApplyOutsideWatchNewUpAndPausedNeverEmit(t *testing.T) {
	for _, state := range []string{StateNew, StateUp} {
		for _, seq := range []int{0, 3, 9} {
			check := probeCheck(state, 0)
			check.AlertSeq = seq
			after, _ := ApplyOutsideWatch(check, check.AnchorAt.Add(1000*time.Hour))
			if after.AlertSeq != seq || after.PendingAlert != nil {
				t.Fatalf("%s seq %d: emitted (seq %d, pending %v)", state, seq, after.AlertSeq, after.PendingAlert)
			}
		}
	}
	paused := outsideWatchDown(ReasonMissed)
	paused.Paused = true
	paused.PendingAlert = nil
	after, _ := ApplyOutsideWatch(paused, paused.AnchorAt.Add(time.Hour))
	if after.AlertSeq != paused.AlertSeq || after.PendingAlert != nil {
		t.Fatal("paused down emitted")
	}
	push := outsideWatchDown(ReasonMissed)
	push.Probe = nil
	push.PendingAlert = nil
	pushAfter, pushChanged := ApplyOutsideWatch(push, push.AnchorAt.Add(time.Hour))
	if pushChanged || pushAfter.State != StateDown || pushAfter.AlertSeq != push.AlertSeq || pushAfter.PendingAlert != nil {
		t.Fatalf("push down = changed %v state %s seq %d pending %v, want untouched", pushChanged, pushAfter.State, pushAfter.AlertSeq, pushAfter.PendingAlert)
	}
	unknown := outsideWatchDown(ReasonMissed)
	unknown.State = "unknown"
	unknown.PendingAlert = nil
	unknownAfter, unknownChanged := ApplyOutsideWatch(unknown, unknown.AnchorAt.Add(time.Hour))
	if unknownChanged || unknownAfter.AlertSeq != unknown.AlertSeq || unknownAfter.PendingAlert != nil {
		t.Fatalf("unknown state = changed %v seq %d pending %v, want untouched", unknownChanged, unknownAfter.AlertSeq, unknownAfter.PendingAlert)
	}
}

func TestApplyOutsideWatchRetainedDownSinceIsNotActiveAndRenewsOnRealDown(t *testing.T) {
	check := outsideWatchDown(ReasonNetwork)
	check.PendingAlert = nil
	now := check.AnchorAt.Add(time.Hour)
	reset, _ := ApplyOutsideWatch(check, now)
	if reset.DownSince == nil || ActiveDownSince(reset) != nil {
		t.Fatalf("retained/active = %v/%v", reset.DownSince, ActiveDownSince(reset))
	}
	failAt := now.Add(time.Minute)
	current := reset
	for attempt := 0; attempt < ProbeFailureThreshold; attempt++ {
		current, _, _ = ApplyProbeResult(current, ProbeResult{Reason: stringPointer(ReasonNetwork)}, failAt, time.Time{})
	}
	if current.State != StateDown || current.DownSince == nil || !current.DownSince.Equal(failAt) {
		t.Fatalf("state/downSince = %q/%v, want fresh %v", current.State, current.DownSince, failAt)
	}
}

func TestApplyOutsideWatchKeepAliveBoundaries(t *testing.T) {
	base := probeCheck(StateNew, 0)
	period := time.Duration(base.PeriodSeconds) * time.Second
	for _, state := range []string{StateNew, StateUp} {
		for _, age := range []time.Duration{0, period / 2, period} {
			check := probeCheck(state, 0)
			now := check.AnchorAt.Add(age)
			after, changed := ApplyOutsideWatch(check, now)
			if changed || !reflect.DeepEqual(after, check) {
				t.Fatalf("%s age %v: changed = %v", state, age, changed)
			}
		}
		for _, age := range []time.Duration{period + time.Second, 100 * period} {
			check := probeCheck(state, 0)
			check.AlertSeq = 3
			now := check.AnchorAt.Add(age)
			wantAnchor := check.AnchorAt
			after, changed := ApplyOutsideWatch(check, now)
			if !check.AnchorAt.Equal(wantAnchor) {
				t.Fatalf("%s age %v: input anchor mutated", state, age)
			}
			if !changed || !after.AnchorAt.Equal(now) || after.State != state || after.PendingAlert != nil || after.AlertSeq != 3 {
				t.Fatalf("%s age %v: changed/anchor/state = %v/%v/%q", state, age, changed, after.AnchorAt, after.State)
			}
		}
	}
}

func TestApplyOutsideWatchNeverDue(t *testing.T) {
	period := time.Duration(probeCheck(StateNew, 0).PeriodSeconds) * time.Second
	for _, state := range []string{StateNew, StateUp} {
		for _, age := range []time.Duration{0, period, period + time.Second, 1000 * period} {
			check := probeCheck(state, 0)
			now := check.AnchorAt.Add(age)
			after, _ := ApplyOutsideWatch(check, now)
			if now.After(Deadline(after)) {
				t.Fatalf("%s age %v: still due", state, age)
			}
		}
	}
	down := outsideWatchDown(ReasonMissed)
	now := down.AnchorAt.Add(1000 * period)
	after, _ := ApplyOutsideWatch(down, now)
	if now.After(Deadline(after)) {
		t.Fatal("reset check still due")
	}
}

func TestApplyOutsideWatchUnchangedCases(t *testing.T) {
	for _, state := range []string{StateNew, StateUp, StateDown} {
		check := outsideWatchDown(ReasonMissed)
		check.State = state
		check.Paused = true
		now := check.AnchorAt.Add(1000 * time.Hour)
		after, changed := ApplyOutsideWatch(check, now)
		if changed || !reflect.DeepEqual(after, check) {
			t.Fatalf("paused %s: changed", state)
		}
	}
	for _, state := range []string{StateNew, StateUp, StateDown} {
		push := newTestCheck(state)
		after, changed := ApplyOutsideWatch(push, push.AnchorAt.Add(1000*time.Hour))
		if changed || !reflect.DeepEqual(after, push) {
			t.Fatalf("push %s check changed", state)
		}
	}
	unknown := outsideWatchDown(ReasonMissed)
	unknown.State = "unknown_state"
	after, changed := ApplyOutsideWatch(unknown, unknown.AnchorAt.Add(1000*time.Hour))
	if changed || !reflect.DeepEqual(after, unknown) {
		t.Fatalf("unknown state check changed")
	}
}

// richProbeCheck is probeCheck with every pointer and slice field of the probe state populated,
// so copy-on-write tests would notice a transition writing through any of them.
func richProbeCheck(state string, failures int) StoredCheck {
	check := probeCheck(state, failures)
	check.Probe.Config.ExpectedStatuses = []int{200, 204}
	check.Probe.Config.BodyMatch = stringPointer("ok")
	check.Probe.SealedAccessToken = []byte{1, 2, 3}
	check.Probe.LastResult = &ProbeResultRecord{
		At:     baseTime,
		Status: intPointer(503),
		Reason: stringPointer(ReasonHTTPStatus),
		Detail: stringPointer("bad gateway"),
	}
	check.Probe.DownDetail = stringPointer("stale detail")
	return check
}

func TestCloneProbeSharesNothing(t *testing.T) {
	original := richProbeCheck(StateDown, 3).Probe
	want := *cloneProbe(original)
	clone := cloneProbe(original)
	if clone == original {
		t.Fatal("clone is the same pointer")
	}
	clone.Config.ExpectedStatuses[0] = 500
	*clone.Config.BodyMatch = "changed"
	clone.SealedAccessToken[0] = 9
	*clone.LastResult.Status = 500
	*clone.LastResult.Reason = "changed"
	*clone.LastResult.Detail = "changed"
	clone.LastResult.At = baseTime.Add(time.Hour)
	*clone.DownDetail = "changed"
	clone.ConsecutiveFailures = 99
	if !reflect.DeepEqual(*original, want) {
		t.Fatalf("mutating the clone changed the original: %+v", *original)
	}
}

func TestCloneProbePreservesNilSlices(t *testing.T) {
	clone := cloneProbe(&ProbeState{})
	if clone.Config.ExpectedStatuses != nil || clone.SealedAccessToken != nil || clone.LastResult != nil {
		t.Fatalf("nil fields became non-nil: %+v", clone)
	}
}

func TestProbeTransitionsAreCopyOnWrite(t *testing.T) {
	resultNow := baseTime.Add(time.Minute)
	pausedCheck := richProbeCheck(StateUp, 2)
	pausedCheck.Paused = true
	cases := []struct {
		name  string
		check StoredCheck
		apply func(StoredCheck) StoredCheck
	}{
		{"pause", richProbeCheck(StateUp, 0), ApplyPause},
		{"resume", pausedCheck, func(check StoredCheck) StoredCheck { return ApplyResume(check, resultNow) }},
		{"reset", richProbeCheck(StateUp, 2), func(check StoredCheck) StoredCheck { return ApplyProbeReset(check, resultNow) }},
		{"tick", richProbeCheck(StateUp, 1), func(check StoredCheck) StoredCheck {
			next, _ := AdvanceTick(check, Deadline(check).Add(time.Second))
			return next
		}},
		{"result failure", richProbeCheck(StateUp, 1), func(check StoredCheck) StoredCheck {
			next, _, _ := ApplyProbeResult(check, failResult(ReasonTimeout, "x"), resultNow, time.Time{})
			return next
		}},
		{"result going down", richProbeCheck(StateUp, ProbeFailureThreshold-1), func(check StoredCheck) StoredCheck {
			next, _, _ := ApplyProbeResult(check, failResult(ReasonTimeout, "x"), resultNow, time.Time{})
			return next
		}},
		{"result recovery", richProbeCheck(StateDown, 4), func(check StoredCheck) StoredCheck {
			next, _, _ := ApplyProbeResult(check, ProbeResult{}, resultNow, time.Time{})
			return next
		}},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			before := deepCopyCheck(testCase.check)
			original := testCase.check.Probe
			after := testCase.apply(testCase.check)
			if !reflect.DeepEqual(testCase.check, before) {
				t.Fatal("input StoredCheck was mutated")
			}
			if !reflect.DeepEqual(*original, *before.Probe) {
				t.Fatal("input ProbeState was mutated")
			}
			if after.Probe == original {
				t.Fatal("returned Probe is the same pointer as the input's")
			}
		})
	}
}
