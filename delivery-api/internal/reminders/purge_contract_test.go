package reminders

import (
	"context"
	"errors"
	"testing"
	"time"
)

const purgeDay = 24 * time.Hour

// withPurgeBatchSize overrides the purge batch size for one test.
func withPurgeBatchSize(testInstance *testing.T, size int) {
	testInstance.Helper()
	previous := purgeBatchSize
	purgeBatchSize = size
	testInstance.Cleanup(func() { purgeBatchSize = previous })
}

func firesOf(testInstance *testing.T, harness Harness, appID string) map[int64]bool {
	testInstance.Helper()
	fires, err := harness.Store.ListFires(contractCtx, appID, FireQuery{Limit: 500})
	mustNoError(testInstance, err, "list fires")
	present := map[int64]bool{}
	for _, fire := range fires {
		present[fire.ID] = true
	}
	return present
}

func mustHaveFires(testInstance *testing.T, present map[int64]bool, want map[string]Fire, kept bool) {
	testInstance.Helper()
	for name, fire := range want {
		if present[fire.ID] != kept {
			testInstance.Fatalf("fire %s (id %d): present = %v, want %v", name, fire.ID, present[fire.ID], kept)
		}
	}
}

func contractPurgeAgedFiresKeepRules(testInstance *testing.T, harness Harness) {
	cutoff := contractNow.Add(-35 * purgeDay)
	at := func(daysAgo int) time.Time { return contractNow.Add(-time.Duration(daysAgo) * purgeDay) }
	key := personKey(contractApp, "g", "")
	oldSent := seedFire(testInstance, harness, key, 1, at(50), at(50), false, StatusSent)
	latestSent := seedFire(testInstance, harness, key, 2, at(49), at(49), false, StatusSent)
	oldSkip := seedFire(testInstance, harness, key, 3, at(48), at(48), false, StatusSkipped)
	recentSkip := seedFire(testInstance, harness, key, 4, at(10), at(10), false, StatusSkipped)

	// A key whose only row is old keeps it (it is the latest row), as does a key
	// differing only in the item key (nil and set item keys are distinct keys).
	soloOld := seedFire(testInstance, harness, personKey(contractApp, "g", "i"), 5, at(60), at(60), false, StatusSkipped)
	// The other app's rows are judged by their own keys: the same key shape with
	// its own newer row loses its older one, a lone old row stays.
	otherOld := seedFire(testInstance, harness, personKey(contractOtherApp, "g", ""), 1, at(60), at(60), false, StatusSkipped)
	otherNew := seedFire(testInstance, harness, personKey(contractOtherApp, "g", ""), 2, at(50), at(50), false, StatusSkipped)
	otherSolo := seedFire(testInstance, harness, personKey(contractOtherApp, "h", ""), 3, at(60), at(60), false, StatusSent)

	cursorKey := CursorKey{AppID: contractApp, Target: key.Target, GroupKey: "g", TypeID: key.TypeID}
	_, err := harness.Store.EnsureDigestCursor(contractCtx, cursorKey, at(60))
	mustNoError(testInstance, err, "ensure cursor")

	deleted, err := harness.Store.PurgeAgedFires(contractCtx, cutoff)
	mustNoError(testInstance, err, "purge")
	mustEqualInt(testInstance, int(deleted), 3, "deleted rows (old sent, old skip, other app's older row)")

	present := firesOf(testInstance, harness, contractApp)
	mustHaveFires(testInstance, present, map[string]Fire{"old sent": oldSent, "old skip": oldSkip}, false)
	mustHaveFires(testInstance, present, map[string]Fire{
		"latest sent (older than a recent skip)": latestSent, "recent skip": recentSkip, "solo old": soloOld,
	}, true)
	otherPresent := firesOf(testInstance, harness, contractOtherApp)
	mustHaveFires(testInstance, otherPresent, map[string]Fire{"other old": otherOld}, false)
	mustHaveFires(testInstance, otherPresent, map[string]Fire{"other new": otherNew, "other solo sent": otherSolo}, true)

	_, err = harness.Store.GetDigestCursor(contractCtx, cursorKey)
	mustNoError(testInstance, err, "digest cursor survives the purge")

	again, err := harness.Store.PurgeAgedFires(contractCtx, cutoff)
	mustNoError(testInstance, err, "purge again")
	mustEqualInt(testInstance, int(again), 0, "second purge deletes nothing")
}

func contractPurgeAgedFiresCutoffBoundary(testInstance *testing.T, harness Harness) {
	cutoff := contractNow.Add(-35 * purgeDay)
	key := personKey(contractApp, "g", "")
	atCutoff := seedFire(testInstance, harness, key, 1, cutoff, cutoff, false, StatusSkipped)
	before := seedFire(testInstance, harness, key, 2, cutoff.Add(-time.Hour), cutoff.Add(-time.Hour), false, StatusSkipped)
	newest := seedFire(testInstance, harness, key, 3, contractNow, contractNow, false, StatusSkipped)
	deleted, err := harness.Store.PurgeAgedFires(contractCtx, cutoff)
	mustNoError(testInstance, err, "purge")
	mustEqualInt(testInstance, int(deleted), 1, "only the row strictly before the cutoff goes")
	present := firesOf(testInstance, harness, contractApp)
	mustHaveFires(testInstance, present, map[string]Fire{"before": before}, false)
	mustHaveFires(testInstance, present, map[string]Fire{"at cutoff": atCutoff, "newest": newest}, true)
}

func contractPurgeAgedFiresBatches(testInstance *testing.T, harness Harness) {
	withPurgeBatchSize(testInstance, 2)
	oldAt := contractNow.Add(-60 * purgeDay)
	key := personKey(contractApp, "g", "")
	for index := 1; index <= 5; index++ {
		seedFire(testInstance, harness, key, index, oldAt.Add(time.Duration(index)*time.Minute),
			oldAt.Add(time.Duration(index)*time.Minute), false, StatusSkipped)
	}
	newest := seedFire(testInstance, harness, key, 6, contractNow, contractNow, false, StatusSkipped)

	cancelled, cancel := context.WithCancel(contractCtx)
	cancel()
	deleted, err := harness.Store.PurgeAgedFires(cancelled, contractNow.Add(-35*purgeDay))
	if !errors.Is(err, context.Canceled) || deleted != 0 {
		testInstance.Fatalf("cancelled purge = (%d, %v), want (0, context.Canceled)", deleted, err)
	}
	mustEqualInt(testInstance, len(firesOf(testInstance, harness, contractApp)), 6, "a cancelled purge deletes nothing")

	deleted, err = harness.Store.PurgeAgedFires(contractCtx, contractNow.Add(-35*purgeDay))
	mustNoError(testInstance, err, "purge across batches")
	mustEqualInt(testInstance, int(deleted), 5, "every candidate across three batches")
	present := firesOf(testInstance, harness, contractApp)
	mustEqualInt(testInstance, len(present), 1, "rows left")
	if !present[newest.ID] {
		testInstance.Fatalf("newest row %d was deleted", newest.ID)
	}

	// A candidate count that is an exact multiple of the batch size ends cleanly.
	for index := 7; index <= 10; index++ {
		seedFire(testInstance, harness, key, index, oldAt.Add(time.Duration(index)*time.Minute),
			oldAt.Add(time.Duration(index)*time.Minute), false, StatusSkipped)
	}
	deleted, err = harness.Store.PurgeAgedFires(contractCtx, contractNow.Add(-35*purgeDay))
	mustNoError(testInstance, err, "purge exact multiple")
	mustEqualInt(testInstance, int(deleted), 4, "exact-multiple purge")
}

func contractPurgeExpiredItems(testInstance *testing.T, harness Harness) {
	for _, app := range []string{contractApp, contractOtherApp} {
		putGroup(testInstance, harness, app, "g", testHash(1))
	}
	expiry := contractNow.Add(3 * time.Hour)
	withExpiry := func(at time.Time) func(*Item) {
		return func(item *Item) { item.ExpiresAt = at }
	}
	putItem(testInstance, harness, contractApp, itemWith("at_now", "g", withExpiry(expiry)), 0)
	putItem(testInstance, harness, contractApp, itemWith("a_microsecond_later", "g", withExpiry(expiry.Add(time.Microsecond))), 0)
	putItem(testInstance, harness, contractApp, itemWith("long_lived", "g", nil), 0)
	putItem(testInstance, harness, contractOtherApp, itemWith("other_expired", "g", withExpiry(expiry.Add(-time.Hour))), 0)
	putItem(testInstance, harness, contractOtherApp, itemWith("other_live", "g", nil), 0)
	ledger := seedFire(testInstance, harness, personKey(contractApp, "g", "at_now"), 1, contractNow, contractNow, false, StatusSkipped)
	cursorKey := CursorKey{AppID: contractApp, Target: ledger.Key.Target, GroupKey: "g", TypeID: ledger.Key.TypeID}
	_, err := harness.Store.EnsureDigestCursor(contractCtx, cursorKey, contractNow)
	mustNoError(testInstance, err, "ensure cursor")

	deleted, err := harness.Store.PurgeExpiredItems(contractCtx, expiry)
	mustNoError(testInstance, err, "purge")
	mustEqualInt(testInstance, int(deleted), 2, "items expiring at or before now, across apps")
	for _, gone := range []struct{ app, key string }{{contractApp, "at_now"}, {contractOtherApp, "other_expired"}} {
		_, getErr := harness.Store.GetItem(contractCtx, gone.app, gone.key)
		mustIs(testInstance, getErr, ErrItemNotFound, "purged item "+gone.key)
	}
	for _, kept := range []struct{ app, key string }{
		{contractApp, "a_microsecond_later"}, {contractApp, "long_lived"}, {contractOtherApp, "other_live"},
	} {
		getItem(testInstance, harness, kept.app, kept.key)
	}
	if !firesOf(testInstance, harness, contractApp)[ledger.ID] {
		testInstance.Fatal("an item purge must not delete ledger rows")
	}
	_, err = harness.Store.GetDigestCursor(contractCtx, cursorKey)
	mustNoError(testInstance, err, "digest cursor survives the item purge")
	state, err := harness.Store.CountAppState(contractCtx, contractApp, expiry)
	mustNoError(testInstance, err, "count")
	mustEqualInt(testInstance, state.Items, 2, "live items agree with the purge boundary")
}

func contractPurgeExpiredItemsBatches(testInstance *testing.T, harness Harness) {
	withPurgeBatchSize(testInstance, 2)
	putGroup(testInstance, harness, contractApp, "g", testHash(1))
	expiry := contractNow.Add(3 * time.Hour)
	for _, key := range []string{"i1", "i2", "i3", "i4", "i5"} {
		putItem(testInstance, harness, contractApp, itemWith(key, "g", func(item *Item) { item.ExpiresAt = expiry }), 0)
	}
	putItem(testInstance, harness, contractApp, itemWith("live", "g", nil), 0)

	cancelled, cancel := context.WithCancel(contractCtx)
	cancel()
	deleted, err := harness.Store.PurgeExpiredItems(cancelled, expiry)
	if !errors.Is(err, context.Canceled) || deleted != 0 {
		testInstance.Fatalf("cancelled purge = (%d, %v), want (0, context.Canceled)", deleted, err)
	}
	deleted, err = harness.Store.PurgeExpiredItems(contractCtx, expiry)
	mustNoError(testInstance, err, "purge across batches")
	mustEqualInt(testInstance, int(deleted), 5, "every expired item across three batches")
	getItem(testInstance, harness, contractApp, "live")
}
