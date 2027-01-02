package reminders

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"
)

// Harness is what RunStoreContract needs from a store under test.
// SeedAppDestination is a test hook (a conventional callback shape): it makes
// a destination owned by appID exist and returns its id.
type Harness struct {
	Store              Store
	SeedAppDestination func(appID string) int64
	// GroupTimes reads a group's created_at/updated_at, which Group does not
	// expose (a test hook; the Postgres harness reads the columns directly).
	GroupTimes func(appID, groupKey string) (createdAt, updatedAt time.Time, err error)
	// PreferenceUpdatedAt reads a preference's updated_at (the table has no
	// created_at).
	PreferenceUpdatedAt func(appID, personHash string) (updatedAt time.Time, err error)
	// ItemTimes reads an item's created_at/updated_at, same shape as GroupTimes.
	ItemTimes func(appID, itemKey string) (createdAt, updatedAt time.Time, err error)
	// RowSnapshotID reads a row's raw snapshot stamp; kind is "group", "item" or
	// "preference". An empty id means unstamped; found is false for a missing row.
	RowSnapshotID func(appID, kind, key string) (snapshotID string, found bool, err error)
	// SeedAppSettings writes an app's settings row (a test hook: the write path
	// belongs to a later phase).
	SeedAppSettings func(appID string, settings AppSettings) error
}

const (
	contractApp      = "app_one"
	contractOtherApp = "app_two"
)

var (
	// contractNow carries nanoseconds so microsecond truncation is visible.
	contractNow = time.Date(2026, 3, 1, 12, 0, 0, 123456789, time.UTC)
	// contractNowMicro is contractNow truncated to the microsecond, as a literal
	// so the expectation does not depend on the code under test.
	contractNowMicro = time.Date(2026, 3, 1, 12, 0, 0, 123456000, time.UTC)
	contractCtx      = context.Background()
)

// microNow is the expected stored form of contractNow+offset (offsets are whole
// microseconds or more).
func microNow(offset time.Duration) time.Time { return contractNowMicro.Add(offset) }

func contractPeriodKey(index int) string {
	return fmt.Sprintf("rem1:%064x", index)
}

func personKey(app string, group string, item string) FireKey {
	return FireKey{AppID: app, Target: Target{Kind: TargetPerson, Ref: testHash(1)}, TypeID: "chore", ItemKey: item, GroupKey: group}
}

func claimFor(key FireKey, periodIndex int) FireClaim {
	return FireClaim{
		Key: key, PeriodKey: contractPeriodKey(periodIndex), PeriodTuple: "tuple",
		SlotAt: contractNow.Add(time.Hour), Zone: "Pacific/Auckland",
		ReclaimBefore: contractNow.Add(-time.Minute),
	}
}

func completion(fire Fire, status Status, outcome Outcome, reason Reason) FireCompletion {
	return FireCompletion{ID: fire.ID, ClaimedAt: fire.ClaimedAt, Status: status, Outcome: outcome, Reason: reason}
}

func mustNoError(testInstance *testing.T, err error, what string) {
	testInstance.Helper()
	if err != nil {
		testInstance.Fatalf("%s: %v", what, err)
	}
}

func mustIs(testInstance *testing.T, err, want error, what string) {
	testInstance.Helper()
	if !errors.Is(err, want) {
		testInstance.Fatalf("%s: err = %v, want %v", what, err, want)
	}
}

func mustValidationError(testInstance *testing.T, err error, what string) {
	testInstance.Helper()
	var validationErr *ValidationError
	if !errors.As(err, &validationErr) {
		testInstance.Fatalf("%s: err = %v, want *ValidationError", what, err)
	}
}

func mustEqualTime(testInstance *testing.T, got, want time.Time, what string) {
	testInstance.Helper()
	if !got.Equal(want) || got.Location() != time.UTC {
		testInstance.Fatalf("%s: got %v (%v), want %v UTC", what, got, got.Location(), want)
	}
}

func mustEqualInt(testInstance *testing.T, got, want int, what string) {
	testInstance.Helper()
	if got != want {
		testInstance.Fatalf("%s: got %d, want %d", what, got, want)
	}
}

func putGroup(testInstance *testing.T, harness Harness, app, key string, members ...string) {
	testInstance.Helper()
	mustNoError(testInstance, harness.Store.UpsertGroups(contractCtx, app, []Group{{Key: key, Label: "Group " + key, Members: members}}, microNow(0)), "upsert group")
}

func itemWith(key, group string, change func(*Item)) Item {
	item := Item{
		Key: key, GroupKey: group, TypeID: "chore", Label: "Item " + key,
		Stages: []Stage{
			{Name: "start", At: contractNow.Add(time.Hour)},
			{Name: "due", At: contractNow.Add(2 * time.Hour)},
		},
		ExpiresAt: contractNow.Add(48 * time.Hour),
	}
	if change != nil {
		change(&item)
	}
	return item
}

func putItem(testInstance *testing.T, harness Harness, app string, item Item, at time.Duration) {
	testInstance.Helper()
	mustNoError(testInstance, harness.Store.UpsertItems(contractCtx, app, []Item{item}, microNow(at)), "upsert item")
}

func getItem(testInstance *testing.T, harness Harness, app, key string) StoredItem {
	testInstance.Helper()
	stored, err := harness.Store.GetItem(contractCtx, app, key)
	mustNoError(testInstance, err, "get item")
	return stored
}

// RunStoreContract runs the shared store contract suite. Each subtest gets a
// fresh harness, so the in-memory fake and the Postgres store are held to the
// same behaviour.
func RunStoreContract(testInstance *testing.T, newHarness func(*testing.T) Harness) {
	cases := []struct {
		name string
		run  func(*testing.T, Harness)
	}{
		{"claim_complete_lifecycle", contractClaimLifecycle},
		{"claim_held_reclaimed_and_claim_lost", contractHeldReclaimLost},
		{"period_key_conflict_and_app_isolation", contractConflictIsolation},
		{"illegal_pairings_refused_before_write", contractIllegalPairings},
		{"latest_fires", contractLatestFires},
		{"digest_cursor", contractCursor},
		{"upsert_validation_and_references", contractUpsertValidation},
		{"stage_epoch", contractStageEpoch},
		{"stage_reorder", contractStageReorder},
		{"updated_at_rules", contractUpdatedAt},
		{"delete_isolation", contractDeleteIsolation},
		{"unknown_fire_and_invalid_claim", contractUnknownFire},
		{"audience", contractAudience},
		{"reclaim_attempts_by_reason", contractReclaimAttempts},
		{"key_length_is_bytes", contractKeyBytes},
		{"delete_keeps_ledger_and_cursor", contractDeleteKeepsLedger},
		{"round_trip_instants", contractRoundTrip},
		{"catalog_basics", contractCatalogBasics},
		{"catalog_channel", contractCatalogChannel},
		{"catalog_updated_at", contractCatalogUpdatedAt},
		{"catalog_app_isolation", contractCatalogIsolation},
		{"catalog_orphaning", contractCatalogOrphaning},
		{"catalog_concurrency", contractCatalogConcurrency},
		{"catalog_copies", contractCatalogCopies},
		{"catalog_invalid_app_id_get", contractCatalogInvalidAppGet},
		{"catalog_put_input_copy", contractCatalogPutInputCopy},
		{"batch_requires_catalog", contractBatchRequiresCatalog},
		{"batch_catalog_rules", contractBatchCatalogRules},
		{"batch_expires_at", contractBatchExpiresAt},
		{"batch_order_and_same_batch_group", contractBatchOrderAndSameBatchGroup},
		{"batch_all_or_nothing", contractBatchAllOrNothing},
		{"batch_deletes_and_person_removal", contractBatchDeletesAndPersonRemoval},
		{"preferences_round_trip", contractPreferencesRoundTrip},
		{"preference_destination_ids", contractPreferenceDestinationIDs},
		{"batch_updated_at_rules", contractBatchUpdatedAtRules},
		{"batch_app_isolation", contractBatchAppIsolation},
		{"batch_keeps_ledger", contractBatchKeepsLedger},
		{"group_url", contractGroupURL},
		{"snapshot_commit_replaces_mirror", contractSnapshotCommitReplacesMirror},
		{"snapshot_never_committed_deletes_nothing", contractSnapshotNeverCommittedDeletesNothing},
		{"snapshot_expired_commit", contractSnapshotExpiredCommit},
		{"snapshot_unknown_id", contractSnapshotUnknownID},
		{"snapshot_second_commit", contractSnapshotSecondCommit},
		{"snapshot_app_isolation", contractSnapshotAppIsolation},
		{"snapshot_purge_on_open", contractSnapshotPurgeOnOpen},
		{"snapshot_open_limit", contractSnapshotOpenLimit},
		{"snapshot_stamp_is_not_a_change", contractSnapshotStampIsNotAChange},
		{"snapshot_commit_refuses_restamped_group", contractSnapshotCommitRefusesRestampedGroup},
		{"caps_snapshot_replaces_at_cap", contractCapsSnapshotReplacesAtCap},
		{"snapshot_hard_ceiling_counts_stamped_and_live", contractSnapshotHardCeilingCountsStampedAndLive},
		{"snapshot_committed_then_expired", contractSnapshotCommittedThenExpired},
		{"snapshot_check_precedence", contractSnapshotCheckPrecedence},
		{"snapshot_empty_commit_wipes_mirror", contractSnapshotEmptyCommitWipesMirror},
		{"snapshot_chunk_group_not_stamped", contractSnapshotChunkGroupNotStamped},
		{"snapshot_chunk_expired", contractSnapshotChunkExpired},
		{"snapshot_chunk_committed", contractSnapshotChunkCommitted},
		{"snapshot_non_snapshot_batch_keeps_stamps", contractSnapshotNonSnapshotBatchKeepsStamps},
		{"snapshot_chunk_all_or_nothing", contractSnapshotChunkAllOrNothing},
		{"snapshot_open_requires_catalog", contractSnapshotOpenRequiresCatalog},
		{"snapshot_malformed_batch_id", contractSnapshotMalformedBatchID},
		{"caps_at_limit", contractCapsAtLimit},
		{"caps_update_at_limit", contractCapsUpdateAtLimit},
		{"caps_mixed_batch", contractCapsMixedBatch},
		{"caps_lowered_never_evicts", contractCapsLoweredNeverEvicts},
		{"caps_expired_items_free", contractCapsExpiredItemsFree},
		{"caps_persons_union", contractCapsPersonsUnion},
		{"caps_net_zero_swap", contractCapsNetZeroSwap},
		{"caps_expired_upsert_at_limit", contractCapsExpiredUpsertAtLimit},
		{"caps_expired_excluded_both_counts", contractCapsExpiredExcludedBothCounts},
		{"caps_hard_item_ceiling", contractCapsHardItemCeiling},
		{"caps_ceiling_kind_precedence", contractCapsCeilingKindPrecedence},
		{"caps_hard_ceiling_never_evicts", contractCapsHardCeilingNeverEvicts},
		{"list_catalog_apps", contractListCatalogApps},
		{"app_settings", contractAppSettings},
		{"update_app_settings", contractUpdateAppSettings},
		{"load_app_state", contractLoadAppState},
		{"fires_by_period_keys", contractFiresByPeriodKeys},
		{"count_tick_sends", contractCountTickSends},
		{"count_sent_fallbacks", contractCountSentFallbacks},
		{"list_utc_keyed_fires", contractListUTCKeyedFires},
		{"rekey_utc_fire", contractRekeyUTCFire},
		{"list_aged_open_fires", contractListAgedOpenFires},
		{"list_groups_page", contractListGroupsPage},
		{"list_items_page", contractListItemsPage},
		{"list_preferences_page", contractListPreferencesPage},
		{"count_app_state", contractCountAppState},
		{"list_fires", contractListFires},
		{"list_fires_reclaim_between_pages", contractListFiresReclaimBetweenPages},
		{"purge_aged_fires_keep_rules", contractPurgeAgedFiresKeepRules},
		{"purge_aged_fires_cutoff_boundary", contractPurgeAgedFiresCutoffBoundary},
		{"purge_aged_fires_batches", contractPurgeAgedFiresBatches},
		{"purge_expired_items", contractPurgeExpiredItems},
		{"purge_expired_items_batches", contractPurgeExpiredItemsBatches},
	}
	for _, tc := range cases {
		testInstance.Run(tc.name, func(testInstance *testing.T) {
			harness := newHarness(testInstance)
			if harness.Store == nil || harness.SeedAppDestination == nil || harness.GroupTimes == nil ||
				harness.PreferenceUpdatedAt == nil || harness.ItemTimes == nil || harness.RowSnapshotID == nil || harness.SeedAppSettings == nil {
				testInstance.Fatal("harness must set Store, SeedAppDestination, GroupTimes, PreferenceUpdatedAt, ItemTimes, RowSnapshotID and SeedAppSettings")
			}
			tc.run(testInstance, harness)
		})
	}
}

func contractClaimLifecycle(testInstance *testing.T, harness Harness) {
	key := personKey(contractApp, "g", "")
	first, err := harness.Store.ClaimFire(contractCtx, claimFor(key, 1), contractNow)
	mustNoError(testInstance, err, "claim")
	if first.Outcome != ClaimNew || first.Fire.Status != StatusClaimed || first.Fire.Attempts != 0 {
		testInstance.Fatalf("first claim = %+v", first)
	}
	done, err := harness.Store.CompleteFire(contractCtx, completion(first.Fire, StatusSent, OutcomeSent, ""), contractNow)
	mustNoError(testInstance, err, "complete sent")
	if done.Status != StatusSent || done.Outcome != OutcomeSent || done.Reason != "" {
		testInstance.Fatalf("completed = %+v", done)
	}
	again, err := harness.Store.ClaimFire(contractCtx, claimFor(key, 1), contractNow)
	mustNoError(testInstance, err, "reclaim sent")
	if again.Outcome != ClaimClosed {
		testInstance.Fatalf("claim after sent = %v, want closed", again.Outcome)
	}

	skipKey := personKey(contractApp, "g", "i1")
	skip, err := harness.Store.ClaimFire(contractCtx, claimFor(skipKey, 2), contractNow)
	mustNoError(testInstance, err, "claim skip")
	_, err = harness.Store.CompleteFire(contractCtx, completion(skip.Fire, StatusSkipped, OutcomeSkipped, ReasonMuted), contractNow)
	mustNoError(testInstance, err, "complete skipped")
	closed, err := harness.Store.ClaimFire(contractCtx, claimFor(skipKey, 2), contractNow)
	mustNoError(testInstance, err, "claim after skip")
	if closed.Outcome != ClaimClosed || closed.Fire.Reason != ReasonMuted {
		testInstance.Fatalf("claim after skipped = %+v", closed)
	}

	failKey := personKey(contractApp, "g", "i2")
	fail, err := harness.Store.ClaimFire(contractCtx, claimFor(failKey, 3), contractNow)
	mustNoError(testInstance, err, "claim fail")
	failed, err := harness.Store.CompleteFire(contractCtx, completion(fail.Fire, StatusFailed, OutcomeFailed, ReasonSendFailed), contractNow)
	mustNoError(testInstance, err, "complete failed")
	mustEqualInt(testInstance, failed.Attempts, 1, "attempts after first failure")
	retryClaim := claimFor(failKey, 3)
	retryClaim.SlotAt = contractNow.Add(5 * time.Hour)
	retryClaim.Zone = "Europe/Paris"
	retryClaim.PeriodTuple = "tuple-retry"
	retryClaim.UTCKeyed = true
	retry, err := harness.Store.ClaimFire(contractCtx, retryClaim, contractNow.Add(time.Minute))
	mustNoError(testInstance, err, "reclaim failed")
	mustEqualTime(testInstance, retry.Fire.SlotAt, microNow(5*time.Hour), "reclaim rewrites slot_at")
	mustEqualTime(testInstance, retry.Fire.CreatedAt, microNow(0), "reclaim keeps created_at")
	if retry.Fire.Zone != "Europe/Paris" || retry.Fire.PeriodTuple != "tuple-retry" || !retry.Fire.UTCKeyed {
		testInstance.Fatalf("reclaim did not rewrite claim fields: %+v", retry.Fire)
	}
	stored, err := harness.Store.LatestFires(contractCtx, failKey)
	mustNoError(testInstance, err, "latest after reclaim")
	if stored.Latest == nil || stored.Latest.Zone != "Europe/Paris" || stored.Latest.PeriodTuple != "tuple-retry" || !stored.Latest.UTCKeyed {
		testInstance.Fatalf("stored reclaim fields = %+v", stored.Latest)
	}
	if retry.Outcome != ClaimReclaimed || retry.Fire.ID != fail.Fire.ID || retry.Fire.PeriodKey != fail.Fire.PeriodKey ||
		retry.Fire.Status != StatusClaimed || retry.Fire.Outcome != "" || retry.Fire.Reason != "" {
		testInstance.Fatalf("reclaim = %+v", retry)
	}
	mustEqualInt(testInstance, retry.Fire.Attempts, 1, "attempts kept on reclaim")
	mustEqualTime(testInstance, retry.Fire.ClaimedAt, microNow(time.Minute), "reclaimed claimed_at")
	second, err := harness.Store.CompleteFire(contractCtx, completion(retry.Fire, StatusFailed, OutcomeFailed, ReasonSendFailed), contractNow)
	mustNoError(testInstance, err, "second failure")
	mustEqualInt(testInstance, second.Attempts, 2, "attempts after second failure")
}

func contractHeldReclaimLost(testInstance *testing.T, harness Harness) {
	key := personKey(contractApp, "g", "")
	claim := claimFor(key, 1)
	first, err := harness.Store.ClaimFire(contractCtx, claim, contractNow)
	mustNoError(testInstance, err, "claim")

	// ReclaimBefore before the claim: the claim is still fresh.
	held, err := harness.Store.ClaimFire(contractCtx, claim, contractNow.Add(time.Second))
	mustNoError(testInstance, err, "held claim")
	if held.Outcome != ClaimHeld {
		testInstance.Fatalf("outcome = %v, want held", held.Outcome)
	}
	mustEqualTime(testInstance, held.Fire.ClaimedAt, first.Fire.ClaimedAt, "held claimed_at unchanged")

	// ReclaimBefore after the claim: stale, so re-taken.
	claim.ReclaimBefore = contractNow.Add(time.Minute)
	taken, err := harness.Store.ClaimFire(contractCtx, claim, contractNow.Add(2*time.Minute))
	mustNoError(testInstance, err, "stale reclaim")
	if taken.Outcome != ClaimReclaimed || taken.Fire.ID != first.Fire.ID {
		testInstance.Fatalf("reclaim = %+v", taken)
	}

	// The original owner completes with its stale claimed_at: lost, nothing changes.
	_, err = harness.Store.CompleteFire(contractCtx, completion(first.Fire, StatusSent, OutcomeSent, ""), contractNow.Add(3*time.Minute))
	mustIs(testInstance, err, ErrClaimLost, "stale completion")
	latest, err := harness.Store.LatestFires(contractCtx, key)
	mustNoError(testInstance, err, "latest")
	if latest.Latest == nil || latest.Latest.Status != StatusClaimed || latest.LatestSent != nil {
		testInstance.Fatalf("row changed by a lost claim: %+v", latest)
	}
	// Completing an already-completed claim is also lost.
	_, err = harness.Store.CompleteFire(contractCtx, completion(taken.Fire, StatusSent, OutcomeSent, ""), contractNow)
	mustNoError(testInstance, err, "current owner completes")
	_, err = harness.Store.CompleteFire(contractCtx, completion(taken.Fire, StatusSent, OutcomeSent, ""), contractNow)
	mustIs(testInstance, err, ErrClaimLost, "double completion")
}

func contractConflictIsolation(testInstance *testing.T, harness Harness) {
	key := personKey(contractApp, "g", "")
	original, err := harness.Store.ClaimFire(contractCtx, claimFor(key, 1), contractNow)
	mustNoError(testInstance, err, "claim")
	other := key
	other.TypeID = "different"
	conflict := claimFor(other, 1)
	_, err = harness.Store.ClaimFire(contractCtx, conflict, contractNow.Add(time.Minute))
	mustIs(testInstance, err, ErrPeriodKeyConflict, "different fire key")
	kept, err := harness.Store.LatestFires(contractCtx, key)
	mustNoError(testInstance, err, "latest original")
	if kept.Latest == nil || !reflect.DeepEqual(*kept.Latest, original.Fire) {
		testInstance.Fatalf("conflict changed the original row: %+v vs %+v", kept.Latest, original.Fire)
	}
	latest, err := harness.Store.LatestFires(contractCtx, other)
	mustNoError(testInstance, err, "latest other")
	if latest.Latest != nil {
		testInstance.Fatalf("conflict wrote a row: %+v", latest.Latest)
	}
	otherApp := key
	otherApp.AppID = contractOtherApp
	result, err := harness.Store.ClaimFire(contractCtx, claimFor(otherApp, 1), contractNow)
	mustNoError(testInstance, err, "same period key in another app")
	if result.Outcome != ClaimNew {
		testInstance.Fatalf("other app outcome = %v, want new", result.Outcome)
	}
}

func contractIllegalPairings(testInstance *testing.T, harness Harness) {
	key := personKey(contractApp, "g", "")
	claimed, err := harness.Store.ClaimFire(contractCtx, claimFor(key, 1), contractNow)
	mustNoError(testInstance, err, "claim")
	illegal := []FireCompletion{
		completion(claimed.Fire, StatusSent, OutcomeSent, ReasonMuted),
		completion(claimed.Fire, StatusSent, OutcomeFailed, ""),
		completion(claimed.Fire, StatusSent, OutcomeSent, Reason("sent")),
		completion(claimed.Fire, StatusFailed, OutcomeFailed, ReasonMuted),
		completion(claimed.Fire, StatusFailed, OutcomeSkipped, ReasonSendFailed),
		completion(claimed.Fire, StatusFailed, OutcomeFailed, ""),
		completion(claimed.Fire, StatusSkipped, OutcomeSkipped, ReasonSendFailed),
		completion(claimed.Fire, StatusSkipped, OutcomeSkipped, ""),
		completion(claimed.Fire, StatusSkipped, OutcomeFailed, ReasonMuted),
		completion(claimed.Fire, StatusClaimed, "", ""),
		completion(claimed.Fire, "bogus", OutcomeSent, ""),
		completion(claimed.Fire, StatusSent, "bogus", ""),
		completion(claimed.Fire, StatusSkipped, OutcomeSkipped, "bogus"),
	}
	for index, bad := range illegal {
		_, err := harness.Store.CompleteFire(contractCtx, bad, contractNow)
		mustValidationError(testInstance, err, fmt.Sprintf("illegal pairing %d", index))
	}
	latest, err := harness.Store.LatestFires(contractCtx, key)
	mustNoError(testInstance, err, "latest")
	if latest.Latest == nil || latest.Latest.Status != StatusClaimed || latest.Latest.Attempts != 0 {
		testInstance.Fatalf("an illegal pairing wrote: %+v", latest.Latest)
	}
}

func contractLatestFires(testInstance *testing.T, harness Harness) {
	nilNil := personKey(contractApp, "", "")
	groupOnly := personKey(contractApp, "g", "")
	withItem := personKey(contractApp, "g", "i1")
	otherApp := personKey(contractOtherApp, "", "")
	for index, key := range []FireKey{nilNil, groupOnly, withItem, otherApp} {
		result, err := harness.Store.ClaimFire(contractCtx, claimFor(key, index+1), contractNow.Add(time.Duration(index)*time.Second))
		mustNoError(testInstance, err, "claim")
		_, err = harness.Store.CompleteFire(contractCtx, completion(result.Fire, StatusSent, OutcomeSent, ""), contractNow)
		mustNoError(testInstance, err, "complete")
	}
	for _, key := range []FireKey{nilNil, groupOnly, withItem, otherApp} {
		latest, err := harness.Store.LatestFires(contractCtx, key)
		mustNoError(testInstance, err, "latest")
		if latest.Latest == nil || latest.Latest.Key != key || latest.LatestSent == nil || latest.LatestSent.Key != key {
			testInstance.Fatalf("latest for %+v = %+v", key, latest)
		}
	}

	// A newer failed row is the latest; the older sent row stays the latest sent.
	key := personKey(contractApp, "g", "i2")
	sent, err := harness.Store.ClaimFire(contractCtx, claimFor(key, 10), contractNow.Add(10*time.Second))
	mustNoError(testInstance, err, "claim sent")
	_, err = harness.Store.CompleteFire(contractCtx, completion(sent.Fire, StatusSent, OutcomeSentFallback, ""), contractNow)
	mustNoError(testInstance, err, "complete sent")
	failed, err := harness.Store.ClaimFire(contractCtx, claimFor(key, 11), contractNow.Add(20*time.Second))
	mustNoError(testInstance, err, "claim failed")
	_, err = harness.Store.CompleteFire(contractCtx, completion(failed.Fire, StatusFailed, OutcomeFailed, ReasonOverCap), contractNow)
	mustNoError(testInstance, err, "complete failed")
	latest, err := harness.Store.LatestFires(contractCtx, key)
	mustNoError(testInstance, err, "latest")
	if latest.Latest == nil || latest.Latest.ID != failed.Fire.ID || latest.LatestSent == nil || latest.LatestSent.ID != sent.Fire.ID {
		testInstance.Fatalf("latest = %+v", latest)
	}
	none, err := harness.Store.LatestFires(contractCtx, personKey(contractApp, "g", "never"))
	mustNoError(testInstance, err, "latest none")
	if none.Latest != nil || none.LatestSent != nil {
		testInstance.Fatalf("expected no rows, got %+v", none)
	}

	// created_at ties are broken by id: two reclaimable-distinct period keys for
	// the same fire key claimed at the same instant.
	tieKey := personKey(contractApp, "g", "tie")
	firstTie, err := harness.Store.ClaimFire(contractCtx, claimFor(tieKey, 30), contractNow.Add(time.Hour))
	mustNoError(testInstance, err, "claim tie 1")
	secondTie, err := harness.Store.ClaimFire(contractCtx, claimFor(tieKey, 31), contractNow.Add(time.Hour))
	mustNoError(testInstance, err, "claim tie 2")
	if secondTie.Fire.ID <= firstTie.Fire.ID {
		testInstance.Fatalf("ids not increasing: %d then %d", firstTie.Fire.ID, secondTie.Fire.ID)
	}
	tied, err := harness.Store.LatestFires(contractCtx, tieKey)
	mustNoError(testInstance, err, "latest tie")
	if tied.Latest == nil || tied.Latest.ID != secondTie.Fire.ID {
		testInstance.Fatalf("tie not broken by id: %+v", tied.Latest)
	}

	// A nil-group + set-item key is distinct from the nil-nil, group-only and
	// group+item keys.
	itemOnly := personKey(contractApp, "", "i1")
	itemOnlyClaim, err := harness.Store.ClaimFire(contractCtx, claimFor(itemOnly, 40), contractNow)
	mustNoError(testInstance, err, "claim item only")
	itemOnlyLatest, err := harness.Store.LatestFires(contractCtx, itemOnly)
	mustNoError(testInstance, err, "latest item only")
	if itemOnlyLatest.Latest == nil || itemOnlyLatest.Latest.ID != itemOnlyClaim.Fire.ID {
		testInstance.Fatalf("item-only latest = %+v", itemOnlyLatest.Latest)
	}
	nilNilLatest, err := harness.Store.LatestFires(contractCtx, nilNil)
	mustNoError(testInstance, err, "latest nil-nil")
	if nilNilLatest.Latest == nil || nilNilLatest.Latest.ID == itemOnlyClaim.Fire.ID {
		testInstance.Fatalf("nil-nil key merged with item-only: %+v", nilNilLatest.Latest)
	}
}

func contractCursor(testInstance *testing.T, harness Harness) {
	key := personKey(contractApp, "g", "")
	cursorKey := CursorKey{AppID: contractApp, Target: key.Target, GroupKey: "g", TypeID: key.TypeID}
	_, err := harness.Store.GetDigestCursor(contractCtx, cursorKey)
	mustIs(testInstance, err, ErrCursorNotFound, "absent cursor")

	created, err := harness.Store.EnsureDigestCursor(contractCtx, cursorKey, contractNow)
	mustNoError(testInstance, err, "ensure")
	mustEqualTime(testInstance, created.LastDigestAt, microNow(0), "cursor last_digest_at")
	mustEqualTime(testInstance, created.CreatedAt, microNow(0), "cursor created_at")
	again, err := harness.Store.EnsureDigestCursor(contractCtx, cursorKey, contractNow.Add(time.Hour))
	mustNoError(testInstance, err, "ensure again")
	if !reflect.DeepEqual(created, again) {
		testInstance.Fatalf("ensure not idempotent: %+v vs %+v", created, again)
	}

	claimed, err := harness.Store.ClaimFire(contractCtx, claimFor(key, 1), contractNow)
	mustNoError(testInstance, err, "claim")
	later := contractNow.Add(3 * time.Hour)
	completeWith := completion(claimed.Fire, StatusSent, OutcomeSent, "")
	completeWith.CursorAt = &later
	_, err = harness.Store.CompleteFire(contractCtx, completeWith, contractNow)
	mustNoError(testInstance, err, "complete with cursor")
	cursor, err := harness.Store.GetDigestCursor(contractCtx, cursorKey)
	mustNoError(testInstance, err, "get cursor")
	mustEqualTime(testInstance, cursor.LastDigestAt, microNow(3*time.Hour), "cursor advanced")
	mustEqualTime(testInstance, cursor.CreatedAt, microNow(0), "cursor created_at kept")

	// An earlier CursorAt never moves it back.
	second, err := harness.Store.ClaimFire(contractCtx, claimFor(key, 2), contractNow)
	mustNoError(testInstance, err, "claim 2")
	earlier := contractNow.Add(-time.Hour)
	completeWith = completion(second.Fire, StatusSent, OutcomeSent, "")
	completeWith.CursorAt = &earlier
	_, err = harness.Store.CompleteFire(contractCtx, completeWith, contractNow)
	mustNoError(testInstance, err, "complete earlier")
	cursor, err = harness.Store.GetDigestCursor(contractCtx, cursorKey)
	mustNoError(testInstance, err, "get cursor")
	mustEqualTime(testInstance, cursor.LastDigestAt, microNow(3*time.Hour), "cursor not moved back")

	// A cursor is created by the completion when absent.
	freshKey := personKey(contractApp, "g2", "")
	fresh, err := harness.Store.ClaimFire(contractCtx, claimFor(freshKey, 3), contractNow)
	mustNoError(testInstance, err, "claim fresh")
	completeWith = completion(fresh.Fire, StatusSent, OutcomeSent, "")
	completeWith.CursorAt = &later
	_, err = harness.Store.CompleteFire(contractCtx, completeWith, contractNow.Add(time.Minute))
	mustNoError(testInstance, err, "complete fresh")
	freshCursor, err := harness.Store.GetDigestCursor(contractCtx, CursorKey{AppID: contractApp, Target: freshKey.Target, GroupKey: "g2", TypeID: freshKey.TypeID})
	mustNoError(testInstance, err, "fresh cursor")
	mustEqualTime(testInstance, freshCursor.CreatedAt, microNow(time.Minute), "fresh cursor created_at")

	// CursorAt on failed/skipped or on an item row is refused and changes nothing.
	refused := []struct {
		name string
		key  FireKey
		with func(Fire) FireCompletion
	}{
		{"failed", personKey(contractApp, "g", "x1"), func(fire Fire) FireCompletion {
			return completion(fire, StatusFailed, OutcomeFailed, ReasonSendFailed)
		}},
		{"skipped", personKey(contractApp, "g", "x2"), func(fire Fire) FireCompletion {
			return completion(fire, StatusSkipped, OutcomeSkipped, ReasonMuted)
		}},
		{"item row", personKey(contractApp, "g", "x3"), func(fire Fire) FireCompletion {
			return completion(fire, StatusSent, OutcomeSent, "")
		}},
		{"no group", personKey(contractApp, "", ""), func(fire Fire) FireCompletion {
			return completion(fire, StatusSent, OutcomeSent, "")
		}},
	}
	for index, tc := range refused {
		claim, err := harness.Store.ClaimFire(contractCtx, claimFor(tc.key, 20+index), contractNow)
		mustNoError(testInstance, err, tc.name+" claim")
		bad := tc.with(claim.Fire)
		newer := later.Add(time.Hour) // strictly newer, so a wrongly accepted refusal would advance the cursor
		bad.CursorAt = &newer
		_, err = harness.Store.CompleteFire(contractCtx, bad, contractNow)
		mustValidationError(testInstance, err, tc.name+" cursor")
		latest, err := harness.Store.LatestFires(contractCtx, tc.key)
		mustNoError(testInstance, err, tc.name+" latest")
		if latest.Latest == nil || latest.Latest.Status != StatusClaimed || latest.Latest.Attempts != 0 {
			testInstance.Fatalf("%s: ledger changed: %+v", tc.name, latest.Latest)
		}
	}
	cursor, err = harness.Store.GetDigestCursor(contractCtx, cursorKey)
	mustNoError(testInstance, err, "get cursor")
	mustEqualTime(testInstance, cursor.LastDigestAt, microNow(3*time.Hour), "cursor unchanged after refusals")
}

func contractUpsertValidation(testInstance *testing.T, harness Harness) {
	putGroup(testInstance, harness, contractApp, "g", testHash(1))
	good := itemWith("good", "g", nil)
	bad := itemWith("bad", "g", func(item *Item) { item.Stages = nil })
	mustValidationError(testInstance, harness.Store.UpsertItems(contractCtx, contractApp, []Item{good, bad}, contractNow), "invalid item in batch")
	_, err := harness.Store.GetItem(contractCtx, contractApp, "good")
	mustIs(testInstance, err, ErrItemNotFound, "nothing written by an invalid batch")

	mustIs(testInstance, harness.Store.UpsertItems(contractCtx, contractApp, []Item{good, itemWith("orphan", "missing", nil)}, contractNow), ErrUnknownGroup, "unknown group")
	_, err = harness.Store.GetItem(contractCtx, contractApp, "good")
	mustIs(testInstance, err, ErrItemNotFound, "nothing written after unknown group")

	badGroup := Group{Key: "g3", Label: ""}
	mustValidationError(testInstance, harness.Store.UpsertGroups(contractCtx, contractApp, []Group{{Key: "g2", Label: "G2"}, badGroup}, contractNow), "invalid group in batch")
	_, err = harness.Store.GetGroup(contractCtx, contractApp, "g2")
	mustIs(testInstance, err, ErrGroupNotFound, "nothing written by an invalid group batch")

	// Destinations (DD-9): seeded for app A, used by app B's group.
	destination := harness.SeedAppDestination(contractApp)
	withDestination := Group{Key: "gd", Label: "GD", Destinations: []GroupDestination{{DestinationID: destination, SlotMinute: 540, EnabledTypes: []string{"chore"}}}}
	mustIs(testInstance, harness.Store.UpsertGroups(contractCtx, contractOtherApp, []Group{withDestination}, contractNow), ErrUnknownDestination, "another app's destination")
	_, err = harness.Store.GetGroup(contractCtx, contractOtherApp, "gd")
	mustIs(testInstance, err, ErrGroupNotFound, "nothing written for a foreign destination")
	mustIs(testInstance, harness.Store.UpsertGroups(contractCtx, contractApp, []Group{{Key: "gx", Label: "GX"}, {Key: "gy", Label: "GY", Destinations: []GroupDestination{{DestinationID: destination + 1000}}}}, contractNow), ErrUnknownDestination, "unseeded destination")
	_, err = harness.Store.GetGroup(contractCtx, contractApp, "gx")
	mustIs(testInstance, err, ErrGroupNotFound, "all-or-nothing group upsert")

	mustNoError(testInstance, harness.Store.UpsertGroups(contractCtx, contractApp, []Group{withDestination}, contractNow), "own destination")
	stored, err := harness.Store.GetGroup(contractCtx, contractApp, "gd")
	mustNoError(testInstance, err, "get group")
	if len(stored.Destinations) != 1 || stored.Destinations[0].SlotMinute != 540 || !reflect.DeepEqual(stored.Destinations[0].EnabledTypes, []string{"chore"}) {
		testInstance.Fatalf("stored destinations = %+v", stored.Destinations)
	}

	// Re-upserting replaces children wholesale.
	replaced := Group{Key: "gd", Label: "GD", Members: []string{testHash(2), testHash(3)}}
	mustNoError(testInstance, harness.Store.UpsertGroups(contractCtx, contractApp, []Group{replaced}, contractNow.Add(time.Second)), "replace")
	stored, err = harness.Store.GetGroup(contractCtx, contractApp, "gd")
	mustNoError(testInstance, err, "get replaced")
	if len(stored.Destinations) != 0 || len(stored.Members) != 2 {
		testInstance.Fatalf("children not replaced: %+v", stored)
	}
	putItem(testInstance, harness, contractApp, itemWith("i", "g", func(item *Item) { item.Audience = []string{testHash(1)} }), 0)
	putItem(testInstance, harness, contractApp, itemWith("i", "g", func(item *Item) {
		item.Stages = []Stage{{Name: "only", At: contractNow.Add(time.Hour)}}
		item.Audience = []string{testHash(2)}
	}), time.Second)
	item := getItem(testInstance, harness, contractApp, "i")
	if len(item.Stages) != 1 || item.Stages[0].Name != "only" || !reflect.DeepEqual(item.Audience, []string{testHash(2)}) {
		testInstance.Fatalf("item children not replaced: %+v", item)
	}
}

func contractStageEpoch(testInstance *testing.T, harness Harness) {
	putGroup(testInstance, harness, contractApp, "g")
	putItem(testInstance, harness, contractApp, itemWith("i", "g", nil), 0)
	mustEqualInt(testInstance, getItem(testInstance, harness, contractApp, "i").StageEpoch, 0, "epoch on insert")

	putItem(testInstance, harness, contractApp, itemWith("i", "g", nil), time.Second)
	mustEqualInt(testInstance, getItem(testInstance, harness, contractApp, "i").StageEpoch, 0, "epoch on identical re-push")

	moved := itemWith("i", "g", func(item *Item) { item.Stages[1].At = item.Stages[1].At.Add(time.Hour) })
	putItem(testInstance, harness, contractApp, moved, 2*time.Second)
	stored := getItem(testInstance, harness, contractApp, "i")
	mustEqualInt(testInstance, stored.StageEpoch, 1, "epoch after a moved instant")
	mustEqualTime(testInstance, stored.UpdatedAt, microNow(2*time.Second), "updated_at after a moved instant")

	added := itemWith("i", "g", func(item *Item) {
		item.Stages = append(append([]Stage{}, moved.Stages...), Stage{Name: "extra", At: contractNow.Add(5 * time.Hour)})
	})
	putItem(testInstance, harness, contractApp, added, 3*time.Second)
	stored = getItem(testInstance, harness, contractApp, "i")
	mustEqualInt(testInstance, stored.StageEpoch, 1, "epoch after an added stage")
	mustEqualTime(testInstance, stored.UpdatedAt, microNow(3*time.Second), "updated_at moves for an added stage")

	// Removed, then re-added in a separate push (DD-16): no bump.
	removed := itemWith("i", "g", func(item *Item) { item.Stages = moved.Stages })
	putItem(testInstance, harness, contractApp, removed, 4*time.Second)
	stored = getItem(testInstance, harness, contractApp, "i")
	mustEqualInt(testInstance, stored.StageEpoch, 1, "epoch after a removed stage")
	mustEqualTime(testInstance, stored.UpdatedAt, microNow(4*time.Second), "updated_at moves for a removed stage")
	putItem(testInstance, harness, contractApp, added, 5*time.Second)
	mustEqualInt(testInstance, getItem(testInstance, harness, contractApp, "i").StageEpoch, 1, "epoch after re-adding a removed stage")

	// Two stages moved at once bump the epoch by exactly one.
	twoMoved := itemWith("i", "g", func(item *Item) {
		item.Stages = append([]Stage{}, added.Stages...)
		item.Stages[0].At = item.Stages[0].At.Add(time.Hour)
		item.Stages[1].At = item.Stages[1].At.Add(time.Hour)
	})
	putItem(testInstance, harness, contractApp, twoMoved, 6*time.Second)
	mustEqualInt(testInstance, getItem(testInstance, harness, contractApp, "i").StageEpoch, 2, "epoch after two moved stages")
}

func contractStageReorder(testInstance *testing.T, harness Harness) {
	putGroup(testInstance, harness, contractApp, "g")
	original := itemWith("i", "g", nil)
	putItem(testInstance, harness, contractApp, original, 0)
	reordered := itemWith("i", "g", func(item *Item) { item.Stages = []Stage{original.Stages[1], original.Stages[0]} })
	putItem(testInstance, harness, contractApp, reordered, time.Hour)
	stored := getItem(testInstance, harness, contractApp, "i")
	mustEqualInt(testInstance, stored.StageEpoch, 0, "epoch after a pure re-order")
	mustEqualTime(testInstance, stored.UpdatedAt, microNow(0), "updated_at after a pure re-order")
	if len(stored.Stages) != 2 || stored.Stages[0].Name != "due" || stored.Stages[1].Name != "start" {
		testInstance.Fatalf("positions not rewritten: %+v", stored.Stages)
	}
}

func contractUpdatedAt(testInstance *testing.T, harness Harness) {
	destination := harness.SeedAppDestination(contractApp)
	group := Group{Key: "g", Label: "G", TimeZone: "UTC", Members: []string{testHash(1)}, Destinations: []GroupDestination{{DestinationID: destination, SlotMinute: 60, EnabledTypes: []string{"a"}}}}
	mustNoError(testInstance, harness.Store.UpsertGroups(contractCtx, contractApp, []Group{group}, microNow(0)), "insert group")
	stored, err := harness.Store.GetGroup(contractCtx, contractApp, "g")
	mustNoError(testInstance, err, "get group")
	if !reflect.DeepEqual(stored, group) {
		testInstance.Fatalf("group round trip = %+v, want %+v", stored, group)
	}

	// Identical re-push: unchanged. Real differences: moved to the later now.
	groupChanges := []struct {
		name   string
		change func(*Group)
	}{
		{"label", func(group *Group) { group.Label = "G2" }},
		{"member added", func(group *Group) { group.Members = append(group.Members, testHash(2)) }},
		{"slot", func(group *Group) { group.Destinations[0].SlotMinute = 61 }},
		{"enabled type", func(group *Group) { group.Destinations[0].EnabledTypes = []string{"a", "b"} }},
		{"time zone", func(group *Group) { group.TimeZone = "Pacific/Auckland" }},
	}
	step := time.Hour
	mustNoError(testInstance, harness.Store.UpsertGroups(contractCtx, contractApp, []Group{group}, microNow(step)), "identical re-push")
	assertGroupUpdated(testInstance, harness, microNow(0), "identical group re-push")
	current := group
	for _, change := range groupChanges {
		step += time.Hour
		next := canonicalGroup(current)
		change.change(&next)
		mustNoError(testInstance, harness.Store.UpsertGroups(contractCtx, contractApp, []Group{next}, microNow(step)), change.name)
		assertGroupUpdated(testInstance, harness, microNow(step), "group "+change.name)
		current = next
	}
	// EnabledTypes is a set: a pure re-order is not a real difference.
	reordered := canonicalGroup(current)
	reordered.Destinations[0].EnabledTypes = []string{"b", "a"}
	mustNoError(testInstance, harness.Store.UpsertGroups(contractCtx, contractApp, []Group{reordered}, microNow(step+time.Hour)), "enabled types re-order")
	assertGroupUpdated(testInstance, harness, microNow(step), "group enabled types re-order")
	storedReordered, err := harness.Store.GetGroup(contractCtx, contractApp, "g")
	mustNoError(testInstance, err, "get reordered group")
	if got := storedReordered.Destinations[0].EnabledTypes; !reflect.DeepEqual(got, []string{"a", "b"}) {
		testInstance.Fatalf("enabled types = %v, want sorted [a b]", got)
	}

	// Items.
	putItem(testInstance, harness, contractApp, itemWith("i", "g", nil), 0)
	putItem(testInstance, harness, contractApp, itemWith("i", "g", nil), time.Hour)
	unchanged := getItem(testInstance, harness, contractApp, "i")
	mustEqualTime(testInstance, unchanged.UpdatedAt, microNow(0), "identical item re-push")
	mustEqualTime(testInstance, unchanged.CreatedAt, microNow(0), "item created_at")
	itemChanges := []struct {
		name   string
		change func(*Item)
	}{
		{"label", func(item *Item) { item.Label = "new" }},
		{"stage", func(item *Item) { item.Stages[0].At = item.Stages[0].At.Add(time.Minute) }},
		{"audience member", func(item *Item) { item.Audience = []string{testHash(1)} }},
		{"url", func(item *Item) { item.URL = "https://example.com/x" }},
		{"actor", func(item *Item) { item.ActorPersonHash = testHash(3) }},
		{"type", func(item *Item) { item.TypeID = "other" }},
	}
	itemStep := 2 * time.Hour
	for _, change := range itemChanges {
		itemStep += time.Hour
		item := getItem(testInstance, harness, contractApp, "i").Item
		change.change(&item)
		putItem(testInstance, harness, contractApp, item, itemStep)
		stored := getItem(testInstance, harness, contractApp, "i")
		mustEqualTime(testInstance, stored.UpdatedAt, microNow(itemStep), "item "+change.name)
		mustEqualTime(testInstance, stored.CreatedAt, microNow(0), "item created_at after "+change.name)
	}

	// expires_at alone (DD-17): written, but updated_at stays.
	before := getItem(testInstance, harness, contractApp, "i")
	expiring := before.Item
	expiring.ExpiresAt = expiring.ExpiresAt.Add(24 * time.Hour)
	putItem(testInstance, harness, contractApp, expiring, itemStep+time.Hour)
	after := getItem(testInstance, harness, contractApp, "i")
	mustEqualTime(testInstance, after.ExpiresAt, microNow(72*time.Hour), "expires_at written")
	mustEqualTime(testInstance, after.UpdatedAt, before.UpdatedAt, "expires_at-only change leaves updated_at")
	mustEqualInt(testInstance, after.StageEpoch, before.StageEpoch, "expires_at-only change leaves stage_epoch")
}

func assertGroupUpdated(testInstance *testing.T, harness Harness, want time.Time, what string) {
	testInstance.Helper()
	createdAt, updatedAt, err := harness.GroupTimes(contractApp, "g")
	mustNoError(testInstance, err, what)
	mustEqualTime(testInstance, updatedAt, want, what+" updated_at")
	mustEqualTime(testInstance, createdAt, microNow(0), what+" created_at")
}

func contractDeleteIsolation(testInstance *testing.T, harness Harness) {
	for _, app := range []string{contractApp, contractOtherApp} {
		putGroup(testInstance, harness, app, "g", testHash(1))
		putGroup(testInstance, harness, app, "keep", testHash(1))
		putItem(testInstance, harness, app, itemWith("i", "g", func(item *Item) { item.Audience = []string{testHash(1)} }), 0)
		putItem(testInstance, harness, app, itemWith("kept", "keep", nil), 0)
	}
	deleted, err := harness.Store.DeleteItems(contractCtx, contractApp, []string{"i", "nope"})
	mustNoError(testInstance, err, "delete items")
	mustEqualInt(testInstance, deleted, 1, "items deleted")
	_, err = harness.Store.GetItem(contractCtx, contractApp, "i")
	mustIs(testInstance, err, ErrItemNotFound, "deleted item")
	other := getItem(testInstance, harness, contractOtherApp, "i")
	if len(other.Stages) != 2 || len(other.Audience) != 1 {
		testInstance.Fatalf("other app's item children damaged: %+v", other)
	}

	deleted, err = harness.Store.DeleteGroups(contractCtx, contractApp, []string{"g", "keep", "missing"})
	mustNoError(testInstance, err, "delete groups")
	mustEqualInt(testInstance, deleted, 2, "groups deleted")
	_, err = harness.Store.GetGroup(contractCtx, contractApp, "g")
	mustIs(testInstance, err, ErrGroupNotFound, "deleted group")
	_, err = harness.Store.GetItem(contractCtx, contractApp, "kept")
	mustIs(testInstance, err, ErrItemNotFound, "deleting a group removes its items")
	group, err := harness.Store.GetGroup(contractCtx, contractOtherApp, "g")
	mustNoError(testInstance, err, "other app's group")
	mustEqualInt(testInstance, len(group.Members), 1, "other app's members")
	getItem(testInstance, harness, contractOtherApp, "kept")

	deleted, err = harness.Store.DeleteGroups(contractCtx, contractApp, []string{"g"})
	mustNoError(testInstance, err, "delete again")
	mustEqualInt(testInstance, deleted, 0, "second delete count")

	// Cascade proof: re-creating the deleted keys with no children shows the old
	// children were removed, not resurrected.
	putGroup(testInstance, harness, contractApp, "g")
	recreated, err := harness.Store.GetGroup(contractCtx, contractApp, "g")
	mustNoError(testInstance, err, "recreated group")
	mustEqualInt(testInstance, len(recreated.Members), 0, "members after group delete and recreate")
	putItem(testInstance, harness, contractApp, itemWith("i", "g", func(item *Item) { item.Stages = []Stage{{Name: "fresh", At: contractNow.Add(time.Hour)}} }), time.Hour)
	recreatedItem := getItem(testInstance, harness, contractApp, "i")
	if len(recreatedItem.Stages) != 1 || recreatedItem.Stages[0].Name != "fresh" || len(recreatedItem.Audience) != 0 {
		testInstance.Fatalf("old item children survived a delete: %+v", recreatedItem)
	}
	mustEqualInt(testInstance, recreatedItem.StageEpoch, 0, "recreated item epoch")
}

func contractUnknownFire(testInstance *testing.T, harness Harness) {
	_, err := harness.Store.CompleteFire(contractCtx, FireCompletion{ID: 999999, ClaimedAt: contractNow, Status: StatusSent, Outcome: OutcomeSent}, contractNow)
	mustIs(testInstance, err, ErrFireNotFound, "unknown id")

	key := personKey(contractApp, "g", "")
	badKey := claimFor(key, 1)
	badKey.PeriodKey = "rem1:short"
	_, err = harness.Store.ClaimFire(contractCtx, badKey, contractNow)
	mustValidationError(testInstance, err, "bad period key")
	zeroSlot := claimFor(key, 1)
	zeroSlot.SlotAt = time.Time{}
	_, err = harness.Store.ClaimFire(contractCtx, zeroSlot, contractNow)
	mustValidationError(testInstance, err, "zero slot")
	latest, err := harness.Store.LatestFires(contractCtx, key)
	mustNoError(testInstance, err, "latest")
	if latest.Latest != nil {
		testInstance.Fatalf("an invalid claim wrote a row: %+v", latest.Latest)
	}
}

func contractAudience(testInstance *testing.T, harness Harness) {
	putGroup(testInstance, harness, contractApp, "g", testHash(1), testHash(2))
	putItem(testInstance, harness, contractApp, itemWith("everyone", "g", nil), 0)
	everyone := getItem(testInstance, harness, contractApp, "everyone")
	if len(everyone.Audience) != 0 {
		testInstance.Fatalf("empty audience came back as %v", everyone.Audience)
	}
	want := []string{testHash(1), testHash(2)}
	putItem(testInstance, harness, contractApp, itemWith("some", "g", func(item *Item) { item.Audience = want }), 0)
	if got := getItem(testInstance, harness, contractApp, "some").Audience; !reflect.DeepEqual(got, sortedStrings(want)) {
		testInstance.Fatalf("audience = %v, want %v", got, want)
	}

	// Non-empty -> empty replacement is a real difference and round-trips empty.
	putItem(testInstance, harness, contractApp, itemWith("some", "g", nil), time.Hour)
	cleared := getItem(testInstance, harness, contractApp, "some")
	if len(cleared.Audience) != 0 {
		testInstance.Fatalf("audience after clearing = %v, want empty", cleared.Audience)
	}
	mustEqualTime(testInstance, cleared.UpdatedAt, microNow(time.Hour), "clearing the audience moves updated_at")
}

func contractReclaimAttempts(testInstance *testing.T, harness Harness) {
	for index, reason := range []Reason{ReasonOverCap, ReasonMissingTimezone, ReasonMissingTemplate, ReasonDestinationUnavailable} {
		key := personKey(contractApp, "g", fmt.Sprintf("i%d", index))
		first, err := harness.Store.ClaimFire(contractCtx, claimFor(key, index+1), contractNow)
		mustNoError(testInstance, err, "claim")
		_, err = harness.Store.CompleteFire(contractCtx, completion(first.Fire, StatusFailed, OutcomeFailed, reason), contractNow)
		mustNoError(testInstance, err, "fail")
		again, err := harness.Store.ClaimFire(contractCtx, claimFor(key, index+1), contractNow.Add(time.Minute))
		mustNoError(testInstance, err, "reclaim")
		if again.Outcome != ClaimReclaimed {
			testInstance.Fatalf("%s: outcome = %v, want reclaimed", reason, again.Outcome)
		}
		mustEqualInt(testInstance, again.Fire.Attempts, 0, string(reason)+" attempts")
	}
}

func contractKeyBytes(testInstance *testing.T, harness Harness) {
	putGroup(testInstance, harness, contractApp, strings.Repeat("a", 128))
	mustValidationError(testInstance, harness.Store.UpsertGroups(contractCtx, contractApp, []Group{{Key: strings.Repeat("a", 129), Label: "x"}}, contractNow), "129-byte group key")
	multibyte := strings.Repeat("é", 64)
	putGroup(testInstance, harness, contractApp, multibyte)
	mustValidationError(testInstance, harness.Store.UpsertGroups(contractCtx, contractApp, []Group{{Key: strings.Repeat("€", 43), Label: "x"}}, contractNow), "129-byte multibyte key")
	putItem(testInstance, harness, contractApp, itemWith(strings.Repeat("b", 128), multibyte, nil), 0)
	getItem(testInstance, harness, contractApp, strings.Repeat("b", 128))
	mustValidationError(testInstance, harness.Store.UpsertItems(contractCtx, contractApp, []Item{itemWith(strings.Repeat("b", 129), multibyte, nil)}, contractNow), "129-byte item key")
	if _, err := harness.Store.GetGroup(contractCtx, contractApp, multibyte); err != nil {
		testInstance.Fatalf("multibyte group: %v", err)
	}
}

func contractDeleteKeepsLedger(testInstance *testing.T, harness Harness) {
	putGroup(testInstance, harness, contractApp, "g", testHash(1))
	putItem(testInstance, harness, contractApp, itemWith("i", "g", nil), 0)
	itemKey := personKey(contractApp, "g", "i")
	groupKey := personKey(contractApp, "g", "")
	for index, key := range []FireKey{itemKey, groupKey} {
		claimed, err := harness.Store.ClaimFire(contractCtx, claimFor(key, index+1), contractNow)
		mustNoError(testInstance, err, "claim")
		sent := completion(claimed.Fire, StatusSent, OutcomeSent, "")
		if key.ItemKey == "" {
			cursorAt := contractNow
			sent.CursorAt = &cursorAt
		}
		_, err = harness.Store.CompleteFire(contractCtx, sent, contractNow)
		mustNoError(testInstance, err, "complete")
	}
	_, err := harness.Store.DeleteItems(contractCtx, contractApp, []string{"i"})
	mustNoError(testInstance, err, "delete item")
	_, err = harness.Store.DeleteGroups(contractCtx, contractApp, []string{"g"})
	mustNoError(testInstance, err, "delete group")
	for _, key := range []FireKey{itemKey, groupKey} {
		latest, err := harness.Store.LatestFires(contractCtx, key)
		mustNoError(testInstance, err, "latest")
		if latest.LatestSent == nil {
			testInstance.Fatalf("ledger row for %+v vanished", key)
		}
	}
	_, err = harness.Store.GetDigestCursor(contractCtx, CursorKey{AppID: contractApp, Target: groupKey.Target, GroupKey: "g", TypeID: "chore"})
	mustNoError(testInstance, err, "cursor survives")
}

func contractRoundTrip(testInstance *testing.T, harness Harness) {
	zone := time.FixedZone("plus9", 9*3600)
	local := contractNow.In(zone)
	putGroup(testInstance, harness, contractApp, "g")
	item := itemWith("i", "g", func(item *Item) {
		item.Stages = []Stage{{Name: "s", At: local}}
		item.ExpiresAt = local.Add(time.Hour)
	})
	putItem(testInstance, harness, contractApp, item, 0)
	stored := getItem(testInstance, harness, contractApp, "i")
	mustEqualTime(testInstance, stored.Stages[0].At, microNow(0), "stage instant")
	mustEqualTime(testInstance, stored.ExpiresAt, microNow(time.Hour), "expires_at")
	mustEqualTime(testInstance, stored.CreatedAt, microNow(0), "created_at is the injected now")
	mustEqualTime(testInstance, stored.UpdatedAt, microNow(0), "updated_at is the injected now")

	claim := claimFor(personKey(contractApp, "g", ""), 1)
	claim.SlotAt = local
	claim.UTCKeyed = true
	result, err := harness.Store.ClaimFire(contractCtx, claim, contractNow)
	mustNoError(testInstance, err, "claim")
	mustEqualTime(testInstance, result.Fire.SlotAt, microNow(0), "slot_at")
	mustEqualTime(testInstance, result.Fire.ClaimedAt, microNow(0), "claimed_at")
	mustEqualTime(testInstance, result.Fire.CreatedAt, microNow(0), "fire created_at")
	if !result.Fire.UTCKeyed || result.Fire.Zone != "Pacific/Auckland" {
		testInstance.Fatalf("claim fields lost: %+v", result.Fire)
	}
}

const contractCatalogJSON = `{"version":1,"slot_minutes":15,"types":[
{"id":"t1","kind":"ping","stages":["due"],"templates":{"title":"{label} is due","body":"Due in {group}"}},
{"id":"t2","kind":"digest","stages":["overdue"],"digest_window":"state","templates":{"title":"{count} in {group}","body":"{list}{more}"}}]}`

// contractCatalog builds a canonical catalog through the parser; change edits
// the canonical value before it is returned.
func contractCatalog(testInstance *testing.T, change func(*Catalog)) Catalog {
	testInstance.Helper()
	catalog, err := ParseCatalog([]byte(contractCatalogJSON))
	mustNoError(testInstance, err, "parse contract catalog")
	if change != nil {
		change(&catalog)
	}
	return catalog
}

func putCatalog(testInstance *testing.T, harness Harness, app string, catalog Catalog, at time.Duration) StoredCatalog {
	testInstance.Helper()
	stored, err := harness.Store.PutCatalog(contractCtx, app, catalog, contractNow.Add(at))
	mustNoError(testInstance, err, "put catalog")
	return stored
}

func catalogJSON(testInstance *testing.T, catalog Catalog) string {
	testInstance.Helper()
	encoded, err := json.Marshal(catalog)
	mustNoError(testInstance, err, "encode catalog")
	return string(encoded)
}

func contractCatalogBasics(testInstance *testing.T, harness Harness) {
	_, err := harness.Store.GetCatalog(contractCtx, contractApp)
	mustIs(testInstance, err, ErrCatalogNotFound, "absent catalog")

	catalog := contractCatalog(testInstance, nil)
	first := putCatalog(testInstance, harness, contractApp, catalog, 0)
	mustEqualTime(testInstance, first.CreatedAt, microNow(0), "created_at")
	mustEqualTime(testInstance, first.UpdatedAt, microNow(0), "updated_at")
	got, err := harness.Store.GetCatalog(contractCtx, contractApp)
	mustNoError(testInstance, err, "get")
	if !reflect.DeepEqual(got.Catalog, catalog) {
		testInstance.Fatalf("round trip changed the catalog: %s", catalogJSON(testInstance, got.Catalog))
	}

	// A hand-built catalog with a zero default is refused and writes nothing.
	zeroCap := contractCatalog(testInstance, func(changed *Catalog) { changed.Caps.Items = 0 })
	_, err = harness.Store.PutCatalog(contractCtx, contractApp, zeroCap, contractNow.Add(time.Hour))
	mustValidationError(testInstance, err, "zero cap")
	noTypes := contractCatalog(testInstance, func(changed *Catalog) { changed.Types = nil })
	_, err = harness.Store.PutCatalog(contractCtx, contractApp, noTypes, contractNow.Add(time.Hour))
	mustValidationError(testInstance, err, "no types")
	_, err = harness.Store.PutCatalog(contractCtx, "Bad App", catalog, contractNow.Add(time.Hour))
	mustValidationError(testInstance, err, "bad app id")
	zeroSends := contractCatalog(testInstance, func(changed *Catalog) { changed.Caps.SendsPerTick = 0 })
	_, err = harness.Store.PutCatalog(contractCtx, contractOtherApp, zeroSends, contractNow.Add(time.Hour))
	mustValidationError(testInstance, err, "zero sends per tick on an absent app")
	_, err = harness.Store.GetCatalog(contractCtx, contractOtherApp)
	mustIs(testInstance, err, ErrCatalogNotFound, "refused put on an absent app wrote nothing")
	after, err := harness.Store.GetCatalog(contractCtx, contractApp)
	mustNoError(testInstance, err, "get after refusals")
	if catalogJSON(testInstance, after.Catalog) != catalogJSON(testInstance, catalog) {
		testInstance.Fatal("a refused put changed the stored catalog")
	}
	mustEqualTime(testInstance, after.UpdatedAt, microNow(0), "updated_at after refusals")
}

func contractCatalogChannel(testInstance *testing.T, harness Harness) {
	// A chosen channel is stored and read back; dropping it later is a change.
	withChannel := contractCatalog(testInstance, func(changed *Catalog) { changed.Channel = "all" })
	putCatalog(testInstance, harness, contractApp, withChannel, 0)
	got, err := harness.Store.GetCatalog(contractCtx, contractApp)
	mustNoError(testInstance, err, "get with channel")
	if got.Catalog.Channel != "all" {
		testInstance.Fatalf("channel = %q, want all", got.Catalog.Channel)
	}
	changed := putCatalog(testInstance, harness, contractApp, contractCatalog(testInstance, nil), time.Hour)
	mustEqualTime(testInstance, changed.UpdatedAt, microNow(time.Hour), "removing the channel is a change")
	got, err = harness.Store.GetCatalog(contractCtx, contractApp)
	mustNoError(testInstance, err, "get after removal")
	if got.Catalog.Channel != "" {
		testInstance.Fatalf("channel = %q after removal, want none", got.Catalog.Channel)
	}

	// The topic "{app}-{16}-{channel}" may be 64 characters and no more.
	for _, testCase := range []struct {
		appLen  int
		channel string
		refused bool
	}{
		{43, "all", false},
		{44, "all", true},
		{14, strings.Repeat("c", 32), false},
		{15, strings.Repeat("c", 32), true},
	} {
		app := strings.Repeat("a", testCase.appLen)
		catalog := contractCatalog(testInstance, func(changed *Catalog) { changed.Channel = testCase.channel })
		_, err := harness.Store.PutCatalog(contractCtx, app, catalog, contractNow.Add(2*time.Hour))
		if !testCase.refused {
			mustNoError(testInstance, err, "topic at the limit")
			continue
		}
		mustValidationError(testInstance, err, "topic over the limit")
		var validationErr *ValidationError
		if !errors.As(err, &validationErr) || validationErr.Field != "channel" || validationErr.Problem != problemTopicTooLong {
			testInstance.Fatalf("err = %v, want channel / topic too long", err)
		}
		_, err = harness.Store.GetCatalog(contractCtx, app)
		mustIs(testInstance, err, ErrCatalogNotFound, "refused put wrote nothing")
	}

	// No channel: any valid app id is accepted however long.
	long := strings.Repeat("b", 50)
	_, err = harness.Store.PutCatalog(contractCtx, long, contractCatalog(testInstance, nil), contractNow.Add(2*time.Hour))
	mustNoError(testInstance, err, "long app id without a channel")
}

func contractCatalogUpdatedAt(testInstance *testing.T, harness Harness) {
	catalog := contractCatalog(testInstance, nil)
	first := putCatalog(testInstance, harness, contractApp, catalog, 0)
	var got StoredCatalog
	same := putCatalog(testInstance, harness, contractApp, contractCatalog(testInstance, nil), time.Hour)
	mustEqualTime(testInstance, same.UpdatedAt, first.UpdatedAt, "identical put updated_at")
	mustEqualTime(testInstance, same.CreatedAt, first.CreatedAt, "identical put created_at")
	stillStored, err := harness.Store.GetCatalog(contractCtx, contractApp)
	mustNoError(testInstance, err, "get after identical put")
	mustEqualTime(testInstance, stillStored.UpdatedAt, microNow(0), "stored updated_at after identical put")

	changed := putCatalog(testInstance, harness, contractApp,
		contractCatalog(testInstance, func(edit *Catalog) { edit.SlotMinutes = 30 }), 2*time.Hour)
	mustEqualTime(testInstance, changed.UpdatedAt, microNow(2*time.Hour), "changed put updated_at")
	mustEqualTime(testInstance, changed.CreatedAt, microNow(0), "changed put created_at")
	if changed.Catalog.SlotMinutes != 30 {
		testInstance.Fatalf("slot_minutes = %d, want 30", changed.Catalog.SlotMinutes)
	}
	got, err = harness.Store.GetCatalog(contractCtx, contractApp)
	mustNoError(testInstance, err, "get")
	mustEqualTime(testInstance, got.UpdatedAt, microNow(2*time.Hour), "stored updated_at")
	mustEqualTime(testInstance, got.CreatedAt, microNow(0), "stored created_at")
}

func contractCatalogIsolation(testInstance *testing.T, harness Harness) {
	putCatalog(testInstance, harness, contractApp, contractCatalog(testInstance, nil), 0)
	_, err := harness.Store.GetCatalog(contractCtx, contractOtherApp)
	mustIs(testInstance, err, ErrCatalogNotFound, "other app get")
	other := contractCatalog(testInstance, func(edit *Catalog) { edit.SlotMinutes = 60 })
	putCatalog(testInstance, harness, contractOtherApp, other, time.Minute)
	one, err := harness.Store.GetCatalog(contractCtx, contractApp)
	mustNoError(testInstance, err, "app one get")
	mustEqualInt(testInstance, one.Catalog.SlotMinutes, 15, "app one slot_minutes")
	mustEqualTime(testInstance, one.UpdatedAt, microNow(0), "app one updated_at")
}

func contractCatalogOrphaning(testInstance *testing.T, harness Harness) {
	putGroup(testInstance, harness, contractApp, "g")
	putItem(testInstance, harness, contractApp, itemWith("i", "g", func(item *Item) { item.TypeID = "t1" }), 0)
	itemBefore := getItem(testInstance, harness, contractApp, "i")
	groupBefore, err := harness.Store.GetGroup(contractCtx, contractApp, "g")
	mustNoError(testInstance, err, "get group")

	putCatalog(testInstance, harness, contractApp, contractCatalog(testInstance, nil), 0)
	smaller := contractCatalog(testInstance, func(edit *Catalog) {
		edit.Types = edit.Types[1:]
		edit.Caps = CatalogCaps{Items: MinItems, Groups: MinGroups, Persons: MinPersons, SendsPerTick: MinSendsPerTick}
	})
	putCatalog(testInstance, harness, contractApp, smaller, time.Minute)

	if !reflect.DeepEqual(getItem(testInstance, harness, contractApp, "i"), itemBefore) {
		testInstance.Fatal("a catalog put changed an item")
	}
	groupAfter, err := harness.Store.GetGroup(contractCtx, contractApp, "g")
	mustNoError(testInstance, err, "get group after")
	if !reflect.DeepEqual(groupAfter, groupBefore) {
		testInstance.Fatal("a catalog put changed a group")
	}
}

func contractCatalogConcurrency(testInstance *testing.T, harness Harness) {
	const workers = 6
	runRound := func(catalogs []Catalog, offset int) {
		errs := make([]error, len(catalogs))
		start := make(chan struct{})
		var group sync.WaitGroup
		for index := range catalogs {
			group.Add(1)
			go func() {
				defer group.Done()
				<-start
				_, errs[index] = harness.Store.PutCatalog(contractCtx, contractApp, catalogs[index],
					contractNow.Add(time.Duration(offset+index)*time.Second))
			}()
		}
		close(start)
		group.Wait()
		for index, err := range errs {
			mustNoError(testInstance, err, fmt.Sprintf("concurrent put %d", index))
		}
	}

	identical := make([]Catalog, workers)
	for index := range identical {
		identical[index] = contractCatalog(testInstance, nil)
	}
	runRound(identical, 0)
	first, err := harness.Store.GetCatalog(contractCtx, contractApp)
	mustNoError(testInstance, err, "get after identical round")
	matched := false
	for index := range workers {
		if first.CreatedAt.Equal(microNow(time.Duration(index) * time.Second)) {
			matched = true
		}
	}
	if !matched {
		testInstance.Fatalf("created_at %v is none of the passed nows", first.CreatedAt)
	}
	mustEqualTime(testInstance, first.UpdatedAt, first.CreatedAt, "updated_at after identical round")

	left := contractCatalog(testInstance, func(edit *Catalog) { edit.SlotMinutes = 30 })
	right := contractCatalog(testInstance, func(edit *Catalog) { edit.SlotMinutes = 60 })
	runRound([]Catalog{left, right}, 100)
	second, err := harness.Store.GetCatalog(contractCtx, contractApp)
	mustNoError(testInstance, err, "get after differing round")
	mustEqualTime(testInstance, second.CreatedAt, first.CreatedAt, "created_at never changes")
	switch second.Catalog.SlotMinutes {
	case 30:
		mustEqualTime(testInstance, second.UpdatedAt, microNow(100*time.Second), "updated_at of the left put")
	case 60:
		mustEqualTime(testInstance, second.UpdatedAt, microNow(101*time.Second), "updated_at of the right put")
	default:
		testInstance.Fatalf("stored slot_minutes = %d, want one of the two puts", second.Catalog.SlotMinutes)
	}
}

func contractCatalogInvalidAppGet(testInstance *testing.T, harness Harness) {
	putCatalog(testInstance, harness, contractApp, contractCatalog(testInstance, nil), 0)
	_, err := harness.Store.GetCatalog(contractCtx, "Bad App")
	mustIs(testInstance, err, ErrCatalogNotFound, "get with an invalid app id")
}

func contractCatalogPutInputCopy(testInstance *testing.T, harness Harness) {
	input := contractCatalog(testInstance, func(edit *Catalog) {
		edit.Types[0].Defaults.Cadence = &Cadence{Every: "every_n_days", Days: 3}
	})
	want := catalogJSON(testInstance, input)
	putCatalog(testInstance, harness, contractApp, input, 0)
	input.Types[0].Stages[0] = "mutated"
	input.Types[0].Defaults.Cadence.Days = 99
	input.Types[0].Defaults.Cadence.Every = "mutated"
	input.Types[1].Stages[0] = "mutated"
	input.Types = append(input.Types, CatalogType{ID: "extra"})
	got, err := harness.Store.GetCatalog(contractCtx, contractApp)
	mustNoError(testInstance, err, "get")
	if catalogJSON(testInstance, got.Catalog) != want {
		testInstance.Fatal("an edit to the caller's input after PutCatalog reached the store")
	}
}

func contractCatalogCopies(testInstance *testing.T, harness Harness) {
	withCadence := contractCatalog(testInstance, func(edit *Catalog) {
		edit.Types[0].Defaults.Cadence = &Cadence{Every: "every_n_days", Days: 3}
	})
	stored := putCatalog(testInstance, harness, contractApp, withCadence, 0)
	stored.Catalog.Types = append(stored.Catalog.Types, CatalogType{ID: "extra"})
	stored.Catalog.Types[0].Stages[0] = "mutated"
	stored.Catalog.Types[0].Defaults.Cadence.Days = 99
	got, err := harness.Store.GetCatalog(contractCtx, contractApp)
	mustNoError(testInstance, err, "get")
	mustEqualInt(testInstance, len(got.Catalog.Types), 2, "stored type count")
	if got.Catalog.Types[0].Stages[0] != "due" {
		testInstance.Fatalf("stage = %q, a caller's edit reached the store", got.Catalog.Types[0].Stages[0])
	}
	if got.Catalog.Types[0].Defaults.Cadence.Days != 3 {
		testInstance.Fatal("an edit to a returned cadence reached the store")
	}
	got.Catalog.Types[1].Stages[0] = "mutated"
	again, err := harness.Store.GetCatalog(contractCtx, contractApp)
	mustNoError(testInstance, err, "get again")
	if again.Catalog.Types[1].Stages[0] != "overdue" {
		testInstance.Fatal("an edit to a returned catalog reached the store")
	}
}
