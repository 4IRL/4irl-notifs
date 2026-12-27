package reminders

import (
	"testing"
	"time"
)

// Contract cases for the loop's ledger reads and the UTC rekey.

// seedFire claims a fire at claimedAt with the given slot and leaves it in the
// given status ("claimed", "sent", "failed" or "skipped").
func seedFire(testInstance *testing.T, harness Harness, key FireKey, periodIndex int, slotAt, claimedAt time.Time,
	utcKeyed bool, status Status) Fire {
	testInstance.Helper()
	return seedFireOutcome(testInstance, harness, key, periodIndex, slotAt, claimedAt, utcKeyed, status, "")
}

// seedFireOutcome is seedFire with an explicit completion outcome for a sent
// row (empty keeps the default OutcomeSent; OutcomeSentFallback seeds a fallback).
func seedFireOutcome(testInstance *testing.T, harness Harness, key FireKey, periodIndex int, slotAt, claimedAt time.Time,
	utcKeyed bool, status Status, sentOutcome Outcome) Fire {
	testInstance.Helper()
	if sentOutcome == "" {
		sentOutcome = OutcomeSent
	}
	claim := claimFor(key, periodIndex)
	claim.SlotAt = slotAt
	claim.UTCKeyed = utcKeyed
	claim.Zone = ""
	if !utcKeyed {
		claim.Zone = "Pacific/Auckland"
	}
	claim.ReclaimBefore = claimedAt.Add(-time.Minute)
	result, err := harness.Store.ClaimFire(contractCtx, claim, claimedAt)
	mustNoError(testInstance, err, "seed claim")
	fire := result.Fire
	switch status {
	case StatusClaimed:
		return fire
	case StatusSent:
		fire, err = harness.Store.CompleteFire(contractCtx, completion(fire, StatusSent, sentOutcome, ""), claimedAt)
	case StatusFailed:
		fire, err = harness.Store.CompleteFire(contractCtx, completion(fire, StatusFailed, OutcomeFailed, ReasonSendFailed), claimedAt)
	case StatusSkipped:
		fire, err = harness.Store.CompleteFire(contractCtx, completion(fire, StatusSkipped, OutcomeSkipped, ReasonMuted), claimedAt)
	default:
		testInstance.Fatalf("unsupported seed status %q", status)
	}
	mustNoError(testInstance, err, "seed complete")
	return fire
}

func fireIDs(fires []Fire) []int64 {
	ids := make([]int64, 0, len(fires))
	for _, fire := range fires {
		ids = append(ids, fire.ID)
	}
	return ids
}

func mustEqualIDs(testInstance *testing.T, got []Fire, want []int64, what string) {
	testInstance.Helper()
	gotIDs := fireIDs(got)
	if len(gotIDs) != len(want) {
		testInstance.Fatalf("%s: ids = %v, want %v", what, gotIDs, want)
	}
	for index := range want {
		if gotIDs[index] != want[index] {
			testInstance.Fatalf("%s: ids = %v, want %v", what, gotIDs, want)
		}
	}
}

func contractFiresByPeriodKeys(testInstance *testing.T, harness Harness) {
	empty, err := harness.Store.FiresByPeriodKeys(contractCtx, contractApp, nil)
	mustNoError(testInstance, err, "fires by keys (nil)")
	if empty == nil || len(empty) != 0 {
		testInstance.Fatalf("empty input: %#v, want empty non-nil map", empty)
	}
	first := seedFire(testInstance, harness, personKey(contractApp, "g", "i1"), 1, contractNow, contractNow, false, StatusSent)
	second := seedFire(testInstance, harness, personKey(contractApp, "g", "i2"), 2, contractNow, contractNow, false, StatusFailed)
	seedFire(testInstance, harness, personKey(contractApp, "g", "i3"), 3, contractNow, contractNow, false, StatusSent)
	// Another app's row with a key the app also asks for is never returned.
	seedFire(testInstance, harness, personKey(contractOtherApp, "g", "i1"), 4, contractNow, contractNow, false, StatusSent)

	got, err := harness.Store.FiresByPeriodKeys(contractCtx, contractApp,
		[]string{contractPeriodKey(1), contractPeriodKey(2), contractPeriodKey(4), contractPeriodKey(99)})
	mustNoError(testInstance, err, "fires by keys")
	if len(got) != 2 {
		testInstance.Fatalf("got %d rows (%v), want 2", len(got), got)
	}
	if got[contractPeriodKey(1)].ID != first.ID || got[contractPeriodKey(2)].ID != second.ID {
		testInstance.Fatalf("rows = %+v", got)
	}
	if got[contractPeriodKey(2)].Status != StatusFailed {
		testInstance.Fatalf("status = %v, want failed", got[contractPeriodKey(2)].Status)
	}
}

func contractCountTickSends(testInstance *testing.T, harness Harness) {
	since := contractNow
	// Counted: claimed and sent rows at or after since.
	seedFire(testInstance, harness, personKey(contractApp, "g", "a"), 1, contractNow, since, false, StatusClaimed)
	seedFire(testInstance, harness, personKey(contractApp, "g", "b"), 2, contractNow, since.Add(time.Second), false, StatusSent)
	// Not counted: skipped, failed, older, and another app's row.
	seedFire(testInstance, harness, personKey(contractApp, "g", "c"), 3, contractNow, since.Add(time.Second), false, StatusSkipped)
	seedFire(testInstance, harness, personKey(contractApp, "g", "d"), 4, contractNow, since.Add(time.Second), false, StatusFailed)
	seedFire(testInstance, harness, personKey(contractApp, "g", "e"), 5, contractNow, since.Add(-time.Microsecond), false, StatusSent)
	seedFire(testInstance, harness, personKey(contractOtherApp, "g", "f"), 6, contractNow, since.Add(time.Second), false, StatusSent)

	count, err := harness.Store.CountTickSends(contractCtx, contractApp, since)
	mustNoError(testInstance, err, "count tick sends")
	mustEqualInt(testInstance, count, 2, "count")
	none, err := harness.Store.CountTickSends(contractCtx, "app_nobody", since)
	mustNoError(testInstance, err, "count tick sends (none)")
	mustEqualInt(testInstance, none, 0, "count for unknown app")
}

func contractCountSentFallbacks(testInstance *testing.T, harness Harness) {
	since := contractNow
	seedPersonRow := func(app string, ref string, item string, index int, claimedAt time.Time, outcome Outcome) {
		key := personKey(app, "g", item)
		key.Target = Target{Kind: TargetPerson, Ref: ref}
		seedFireOutcome(testInstance, harness, key, index, contractNow, claimedAt, false, StatusSent, outcome)
	}
	personX, personY := testHash(1), testHash(2)
	// Counted for X: at since and after.
	seedPersonRow(contractApp, personX, "a", 1, since, OutcomeSentFallback)
	seedPersonRow(contractApp, personX, "b", 2, since.Add(time.Hour), OutcomeSentFallback)
	// Not counted: one microsecond before since, plain sent, another app.
	seedPersonRow(contractApp, personX, "c", 3, since.Add(-time.Microsecond), OutcomeSentFallback)
	seedPersonRow(contractApp, personY, "d", 4, since.Add(time.Hour), OutcomeSent)
	seedPersonRow(contractOtherApp, personY, "e", 5, since.Add(time.Hour), OutcomeSentFallback)
	// Not counted: a group-destination row.
	groupKey := personKey(contractApp, "g", "f")
	groupKey.Target = Target{Kind: TargetGroupDestination, Ref: "12"}
	seedFireOutcome(testInstance, harness, groupKey, 6, contractNow, since.Add(time.Hour), false, StatusSent, OutcomeSentFallback)

	counts, err := harness.Store.CountSentFallbacks(contractCtx, contractApp, since)
	mustNoError(testInstance, err, "count sent fallbacks")
	if len(counts) != 1 {
		testInstance.Fatalf("counts = %v, want only person X", counts)
	}
	mustEqualInt(testInstance, counts[personX], 2, "person X")
	if _, present := counts[personY]; present {
		testInstance.Fatalf("person Y present in %v, want absent", counts)
	}
	none, err := harness.Store.CountSentFallbacks(contractCtx, "app_nobody", since)
	mustNoError(testInstance, err, "count sent fallbacks (none)")
	mustEqualInt(testInstance, len(none), 0, "unknown app")
}

func contractListUTCKeyedFires(testInstance *testing.T, harness Harness) {
	since := contractNow
	late := seedFire(testInstance, harness, personKey(contractApp, "g", "a"), 1, since.Add(2*time.Hour), contractNow, true, StatusFailed)
	atSince := seedFire(testInstance, harness, personKey(contractApp, "g", "b"), 2, since, contractNow, true, StatusFailed)
	// Excluded: before since, not utc_keyed, claimed, sent, other app.
	seedFire(testInstance, harness, personKey(contractApp, "g", "c"), 3, since.Add(-time.Microsecond), contractNow, true, StatusFailed)
	seedFire(testInstance, harness, personKey(contractApp, "g", "d"), 4, since.Add(time.Hour), contractNow, false, StatusFailed)
	seedFire(testInstance, harness, personKey(contractApp, "g", "e"), 5, since.Add(time.Hour), contractNow, true, StatusClaimed)
	seedFire(testInstance, harness, personKey(contractApp, "g", "f"), 6, since.Add(time.Hour), contractNow, true, StatusSent)
	seedFire(testInstance, harness, personKey(contractOtherApp, "g", "g"), 7, since.Add(time.Hour), contractNow, true, StatusFailed)

	got, err := harness.Store.ListUTCKeyedFires(contractCtx, contractApp, since)
	mustNoError(testInstance, err, "list utc-keyed")
	mustEqualIDs(testInstance, got, []int64{atSince.ID, late.ID}, "utc-keyed rows")
	none, err := harness.Store.ListUTCKeyedFires(contractCtx, "app_nobody", since)
	mustNoError(testInstance, err, "list utc-keyed (none)")
	if none == nil || len(none) != 0 {
		testInstance.Fatalf("none = %#v, want empty non-nil", none)
	}
}

func contractRekeyUTCFire(testInstance *testing.T, harness Harness) {
	slot := contractNow.Add(time.Hour)
	rewrite := seedFire(testInstance, harness, personKey(contractApp, "g", "a"), 1, slot, contractNow, true, StatusFailed)

	outcome, err := harness.Store.RekeyUTCFire(contractCtx, FireRekey{
		ID: rewrite.ID, OldPeriodKey: contractPeriodKey(1), NewPeriodKey: contractPeriodKey(11),
		NewPeriodTuple: "local-tuple", Zone: "Pacific/Auckland",
	}, contractNow)
	mustNoError(testInstance, err, "rekey rewrite")
	if outcome != RekeyRewritten {
		testInstance.Fatalf("outcome = %v, want RekeyRewritten", outcome)
	}
	rows, err := harness.Store.FiresByPeriodKeys(contractCtx, contractApp, []string{contractPeriodKey(1), contractPeriodKey(11)})
	mustNoError(testInstance, err, "read rewritten")
	moved, found := rows[contractPeriodKey(11)]
	if !found || len(rows) != 1 {
		testInstance.Fatalf("rows after rewrite = %+v", rows)
	}
	if moved.ID != rewrite.ID || moved.Attempts != rewrite.Attempts || moved.UTCKeyed ||
		moved.PeriodTuple != "local-tuple" || moved.Zone != "Pacific/Auckland" || moved.Status != StatusFailed {
		testInstance.Fatalf("rewritten row = %+v (was %+v)", moved, rewrite)
	}

	// Already rewritten: the old key is stale.
	outcome, err = harness.Store.RekeyUTCFire(contractCtx, FireRekey{
		ID: rewrite.ID, OldPeriodKey: contractPeriodKey(1), NewPeriodKey: contractPeriodKey(12),
		NewPeriodTuple: "local-tuple", Zone: "Pacific/Auckland",
	}, contractNow)
	mustNoError(testInstance, err, "rekey stale")
	if outcome != RekeyGone {
		testInstance.Fatalf("stale outcome = %v, want RekeyGone", outcome)
	}

	// Merge: a row with the new key exists; the UTC row goes, the other stays.
	utcRow := seedFire(testInstance, harness, personKey(contractApp, "g", "m"), 2, slot, contractNow, true, StatusFailed)
	existing := seedFire(testInstance, harness, personKey(contractApp, "g", "m"), 22, slot, contractNow, false, StatusSent)
	outcome, err = harness.Store.RekeyUTCFire(contractCtx, FireRekey{
		ID: utcRow.ID, OldPeriodKey: contractPeriodKey(2), NewPeriodKey: contractPeriodKey(22),
		NewPeriodTuple: "local-tuple", Zone: "Pacific/Auckland",
	}, contractNow)
	mustNoError(testInstance, err, "rekey merge")
	if outcome != RekeyMerged {
		testInstance.Fatalf("merge outcome = %v, want RekeyMerged", outcome)
	}
	rows, err = harness.Store.FiresByPeriodKeys(contractCtx, contractApp, []string{contractPeriodKey(2), contractPeriodKey(22)})
	mustNoError(testInstance, err, "read merged")
	if _, stillThere := rows[contractPeriodKey(2)]; stillThere || len(rows) != 1 {
		testInstance.Fatalf("rows after merge = %+v", rows)
	}
	if kept := rows[contractPeriodKey(22)]; kept.ID != existing.ID || kept.Status != StatusSent {
		testInstance.Fatalf("existing row changed: %+v, want %+v", kept, existing)
	}

	// A claimed UTC-keyed row is never rekeyed.
	claimedRow := seedFire(testInstance, harness, personKey(contractApp, "g", "c"), 3, slot, contractNow, true, StatusClaimed)
	outcome, err = harness.Store.RekeyUTCFire(contractCtx, FireRekey{
		ID: claimedRow.ID, OldPeriodKey: contractPeriodKey(3), NewPeriodKey: contractPeriodKey(33),
		NewPeriodTuple: "local-tuple", Zone: "Pacific/Auckland",
	}, contractNow)
	mustNoError(testInstance, err, "rekey claimed")
	if outcome != RekeyGone {
		testInstance.Fatalf("claimed outcome = %v, want RekeyGone", outcome)
	}
	rows, err = harness.Store.FiresByPeriodKeys(contractCtx, contractApp, []string{contractPeriodKey(3), contractPeriodKey(33)})
	mustNoError(testInstance, err, "read claimed")
	if untouched, found := rows[contractPeriodKey(3)]; !found || len(rows) != 1 || !untouched.UTCKeyed || untouched.Status != StatusClaimed {
		testInstance.Fatalf("claimed row changed: %+v", rows)
	}

	// An unknown id is gone, and a bad rekey is a validation error.
	outcome, err = harness.Store.RekeyUTCFire(contractCtx, FireRekey{
		ID: 987654, OldPeriodKey: contractPeriodKey(4), NewPeriodKey: contractPeriodKey(44),
		NewPeriodTuple: "local-tuple", Zone: "Pacific/Auckland",
	}, contractNow)
	mustNoError(testInstance, err, "rekey unknown")
	if outcome != RekeyGone {
		testInstance.Fatalf("unknown outcome = %v, want RekeyGone", outcome)
	}
	_, err = harness.Store.RekeyUTCFire(contractCtx, FireRekey{
		ID: rewrite.ID, OldPeriodKey: contractPeriodKey(4), NewPeriodKey: contractPeriodKey(4),
		NewPeriodTuple: "local-tuple", Zone: "Pacific/Auckland",
	}, contractNow)
	mustValidationError(testInstance, err, "rekey to the same key")
}

func contractListAgedOpenFires(testInstance *testing.T, harness Harness) {
	slotBefore := contractNow
	claimedBefore := contractNow
	staleClaim := claimedBefore.Add(-time.Hour)
	oldSlot := slotBefore.Add(-2 * time.Hour)

	failed := seedFire(testInstance, harness, personKey(contractApp, "g", "a"), 1, oldSlot, contractNow, false, StatusFailed)
	stale := seedFire(testInstance, harness, personKey(contractApp, "g", "b"), 2, oldSlot.Add(time.Minute), staleClaim, false, StatusClaimed)
	tieLow := seedFire(testInstance, harness, personKey(contractApp, "g", "c"), 3, oldSlot.Add(2*time.Minute), contractNow, false, StatusFailed)
	tieHigh := seedFire(testInstance, harness, personKey(contractApp, "g", "d"), 4, oldSlot.Add(2*time.Minute), contractNow, false, StatusFailed)
	// Excluded rows.
	seedFire(testInstance, harness, personKey(contractApp, "g", "e"), 5, oldSlot, claimedBefore, false, StatusClaimed)                // fresh claim
	seedFire(testInstance, harness, personKey(contractApp, "g", "f"), 6, oldSlot, staleClaim, false, StatusSent)                      // sent
	seedFire(testInstance, harness, personKey(contractApp, "g", "g"), 7, oldSlot, staleClaim, false, StatusSkipped)                   // skipped
	seedFire(testInstance, harness, personKey(contractApp, "g", "h"), 8, slotBefore, contractNow, false, StatusFailed)                // slot not before
	seedFire(testInstance, harness, personKey(contractApp, "g", "i"), 9, slotBefore.Add(time.Hour), contractNow, false, StatusFailed) // newer slot
	seedFire(testInstance, harness, personKey(contractOtherApp, "g", "j"), 10, oldSlot, contractNow, false, StatusFailed)             // other app

	all, err := harness.Store.ListAgedOpenFires(contractCtx, contractApp, slotBefore, claimedBefore, AgedCursor{}, 100)
	mustNoError(testInstance, err, "list aged")
	mustEqualIDs(testInstance, all, []int64{failed.ID, stale.ID, tieLow.ID, tieHigh.ID}, "aged rows")

	limited, err := harness.Store.ListAgedOpenFires(contractCtx, contractApp, slotBefore, claimedBefore, AgedCursor{}, 2)
	mustNoError(testInstance, err, "list aged (limit)")
	mustEqualIDs(testInstance, limited, []int64{failed.ID, stale.ID}, "limited rows")

	// Strictly after the cursor: the cursor's own row and earlier rows are skipped,
	// a row with the same slot and a larger id is returned.
	afterTie, err := harness.Store.ListAgedOpenFires(contractCtx, contractApp, slotBefore, claimedBefore,
		AgedCursor{SlotAt: tieLow.SlotAt, ID: tieLow.ID}, 100)
	mustNoError(testInstance, err, "list aged (cursor)")
	mustEqualIDs(testInstance, afterTie, []int64{tieHigh.ID}, "rows after cursor")
	afterStale, err := harness.Store.ListAgedOpenFires(contractCtx, contractApp, slotBefore, claimedBefore,
		AgedCursor{SlotAt: stale.SlotAt, ID: stale.ID}, 100)
	mustNoError(testInstance, err, "list aged (cursor at stale)")
	mustEqualIDs(testInstance, afterStale, []int64{tieLow.ID, tieHigh.ID}, "rows after stale cursor")
	afterLast, err := harness.Store.ListAgedOpenFires(contractCtx, contractApp, slotBefore, claimedBefore,
		AgedCursor{SlotAt: tieHigh.SlotAt, ID: tieHigh.ID}, 100)
	mustNoError(testInstance, err, "list aged (cursor at end)")
	mustEqualIDs(testInstance, afterLast, nil, "rows after the last cursor")
}
