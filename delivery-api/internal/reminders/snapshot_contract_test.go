package reminders

import (
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"
)

// Contract cases for snapshot open/commit and snapshot chunks in ApplyBatch.

func snapID(index int) string { return fmt.Sprintf("%032x", index) }

func openSnap(testInstance *testing.T, harness Harness, app string, index int, at time.Duration) Snapshot {
	testInstance.Helper()
	snapshot, err := harness.Store.OpenSnapshot(contractCtx, app, snapID(index), contractNow.Add(at))
	mustNoError(testInstance, err, "open snapshot")
	return snapshot
}

func commitSnap(harness Harness, app string, index int, at time.Duration) (SnapshotCommit, error) {
	return harness.Store.CommitSnapshot(contractCtx, app, snapID(index), contractNow.Add(at))
}

func commitSnapOK(testInstance *testing.T, harness Harness, app string, index int, at time.Duration) SnapshotCommit {
	testInstance.Helper()
	commit, err := commitSnap(harness, app, index, at)
	mustNoError(testInstance, err, "commit snapshot")
	return commit
}

func chunkAt(harness Harness, index int, batch Batch, at time.Duration) error {
	batch.SnapshotID = snapID(index)
	_, err := harness.Store.ApplyBatch(contractCtx, contractApp, batch, contractNow.Add(at))
	return err
}

func chunkOK(testInstance *testing.T, harness Harness, index int, batch Batch, at time.Duration) {
	testInstance.Helper()
	mustNoError(testInstance, chunkAt(harness, index, batch, at), "snapshot chunk")
}

func mustStamp(testInstance *testing.T, harness Harness, kind, key, want string) {
	testInstance.Helper()
	stamp, found, err := harness.RowSnapshotID(contractApp, kind, key)
	mustNoError(testInstance, err, kind+" stamp "+key)
	if !found || stamp != want {
		testInstance.Fatalf("%s %s stamp = %q found=%v, want %q", kind, key, stamp, found, want)
	}
}

// mustCommitCounts checks the counts of a commit of snapshot 1 (every case
// that asserts counts commits the first snapshot it opens).
func mustCommitCounts(testInstance *testing.T, got SnapshotCommit, groups, items, preferences int) {
	testInstance.Helper()
	want := SnapshotCommit{SnapshotID: snapID(1), DeletedGroups: groups, DeletedItems: items, DeletedPreferences: preferences}
	if got != want {
		testInstance.Fatalf("commit = %+v, want %+v", got, want)
	}
}

// seedMirror stores the "old" mirror: groups old and keep, items i_old and
// i_keep, preferences for persons 1 and 2.
func seedMirror(testInstance *testing.T, harness Harness) {
	testInstance.Helper()
	applyOK(testInstance, harness, contractApp, Batch{
		UpsertGroups: []Group{storeBatchGroup("old", testHash(1)), storeBatchGroup("keep", testHash(2))},
		UpsertItems:  []Item{storeBatchItem("i_old", "old", nil), storeBatchItem("i_keep", "keep", nil)},
		UpsertPreferences: []Preference{
			{PersonHash: testHash(1), Enabled: true}, {PersonHash: testHash(2), Enabled: true},
		},
	}, 0)
}

func contractSnapshotCommitReplacesMirror(testInstance *testing.T, harness Harness) {
	batchSetup(testInstance, harness)
	seedMirror(testInstance, harness)
	openSnap(testInstance, harness, contractApp, 1, time.Minute)
	chunkOK(testInstance, harness, 1, Batch{
		UpsertGroups: []Group{storeBatchGroup("keep", testHash(2)), storeBatchGroup("new", testHash(3))},
	}, 2*time.Minute)
	chunkOK(testInstance, harness, 1, Batch{
		UpsertItems:       []Item{storeBatchItem("i_keep", "keep", nil), storeBatchItem("i_new", "new", nil)},
		UpsertPreferences: []Preference{{PersonHash: testHash(2), Enabled: true}},
	}, 3*time.Minute)
	mustStamp(testInstance, harness, "group", "keep", snapID(1))
	mustStamp(testInstance, harness, "group", "old", "")

	mustCommitCounts(testInstance, commitSnapOK(testInstance, harness, contractApp, 1, 4*time.Minute), 1, 1, 1)
	mustNoGroup(testInstance, harness, contractApp, "old")
	mustNoItem(testInstance, harness, contractApp, "i_old")
	mustNoPreference(testInstance, harness, contractApp, testHash(1))
	getItem(testInstance, harness, contractApp, "i_keep")
	getItem(testInstance, harness, contractApp, "i_new")
	mustPreference(testInstance, harness, contractApp, testHash(2))
	mustStamp(testInstance, harness, "item", "i_new", snapID(1))
}

func contractSnapshotNeverCommittedDeletesNothing(testInstance *testing.T, harness Harness) {
	batchSetup(testInstance, harness)
	seedMirror(testInstance, harness)
	openSnap(testInstance, harness, contractApp, 1, time.Minute)
	chunkOK(testInstance, harness, 1, Batch{UpsertGroups: []Group{storeBatchGroup("new")}}, 2*time.Minute)
	// The snapshot lapses and a later ordinary batch changes nothing it should not.
	applyOK(testInstance, harness, contractApp, Batch{UpsertGroups: []Group{storeBatchGroup("later")}}, 3*time.Hour)
	for _, key := range []string{"old", "keep", "new", "later"} {
		if _, err := harness.Store.GetGroup(contractCtx, contractApp, key); err != nil {
			testInstance.Fatalf("group %s: %v", key, err)
		}
	}
	getItem(testInstance, harness, contractApp, "i_old")
	mustPreference(testInstance, harness, contractApp, testHash(1))
	// The lapsed row is purged only by the app's next open.
	mustIs(testInstance, chunkAt(harness, 1, Batch{}, 3*time.Hour), ErrSnapshotExpired, "lapsed row not yet purged")
	openSnap(testInstance, harness, contractApp, 2, 3*time.Hour)
	mustIs(testInstance, chunkAt(harness, 1, Batch{}, 3*time.Hour), ErrSnapshotNotFound, "chunk after purge")
}

func contractSnapshotExpiredCommit(testInstance *testing.T, harness Harness) {
	batchSetup(testInstance, harness)
	seedMirror(testInstance, harness)
	openSnap(testInstance, harness, contractApp, 1, 0)
	openSnap(testInstance, harness, contractApp, 2, 0)
	chunkOK(testInstance, harness, 1, Batch{UpsertGroups: []Group{storeBatchGroup("keep", testHash(2))}}, time.Minute)

	_, err := commitSnap(harness, contractApp, 2, SnapshotTTL)
	mustIs(testInstance, err, ErrSnapshotExpired, "commit at expires_at")
	_, err = commitSnap(harness, contractApp, 2, SnapshotTTL+time.Hour)
	mustIs(testInstance, err, ErrSnapshotExpired, "repeat commit stays expired")
	getItem(testInstance, harness, contractApp, "i_old")
	mustPreference(testInstance, harness, contractApp, testHash(1))
	if _, groupErr := harness.Store.GetGroup(contractCtx, contractApp, "old"); groupErr != nil {
		testInstance.Fatalf("expired commit deleted a group: %v", groupErr)
	}

	// One microsecond before expiry the first snapshot commits.
	mustCommitCounts(testInstance, commitSnapOK(testInstance, harness, contractApp, 1, SnapshotTTL-time.Microsecond), 1, 2, 2)
}

func contractSnapshotUnknownID(testInstance *testing.T, harness Harness) {
	batchSetup(testInstance, harness)
	mustIs(testInstance, chunkAt(harness, 9, Batch{UpsertGroups: []Group{storeBatchGroup("g")}}, 0), ErrSnapshotNotFound, "chunk")
	_, err := commitSnap(harness, contractApp, 9, 0)
	mustIs(testInstance, err, ErrSnapshotNotFound, "commit")
	mustNoGroup(testInstance, harness, contractApp, "g")
}

func contractSnapshotSecondCommit(testInstance *testing.T, harness Harness) {
	batchSetup(testInstance, harness)
	openSnap(testInstance, harness, contractApp, 1, 0)
	commitSnapOK(testInstance, harness, contractApp, 1, time.Minute)
	applyOK(testInstance, harness, contractApp, Batch{UpsertGroups: []Group{storeBatchGroup("after")}}, 2*time.Minute)
	_, err := commitSnap(harness, contractApp, 1, 3*time.Minute)
	mustIs(testInstance, err, ErrSnapshotCommitted, "second commit")
	if _, err = harness.Store.GetGroup(contractCtx, contractApp, "after"); err != nil {
		testInstance.Fatalf("second commit deleted a row: %v", err)
	}
}

func contractSnapshotAppIsolation(testInstance *testing.T, harness Harness) {
	batchSetup(testInstance, harness)
	putCatalog(testInstance, harness, contractOtherApp, contractCatalog(testInstance, nil), 0)
	seedMirror(testInstance, harness)
	openSnap(testInstance, harness, contractOtherApp, 1, time.Minute)
	// App A cannot use app B's id.
	mustIs(testInstance, chunkAt(harness, 1, Batch{}, time.Minute), ErrSnapshotNotFound, "chunk with another app's id")
	_, err := commitSnap(harness, contractApp, 1, time.Minute)
	mustIs(testInstance, err, ErrSnapshotNotFound, "commit with another app's id")
	// App B's commit deletes none of app A's rows.
	commitSnapOK(testInstance, harness, contractOtherApp, 1, 2*time.Minute)
	getItem(testInstance, harness, contractApp, "i_old")
	mustPreference(testInstance, harness, contractApp, testHash(1))
}

func contractSnapshotPurgeOnOpen(testInstance *testing.T, harness Harness) {
	batchSetup(testInstance, harness)
	openSnap(testInstance, harness, contractApp, 1, 0)
	// Refusals never purge: the expired row keeps answering 410.
	mustIs(testInstance, chunkAt(harness, 1, Batch{}, SnapshotTTL), ErrSnapshotExpired, "chunk at expiry")
	mustIs(testInstance, chunkAt(harness, 1, Batch{}, SnapshotTTL+time.Minute), ErrSnapshotExpired, "repeat chunk")
	// The next open purges it (expires_at <= now), so its id is unknown.
	openSnap(testInstance, harness, contractApp, 2, SnapshotTTL)
	mustIs(testInstance, chunkAt(harness, 1, Batch{}, SnapshotTTL), ErrSnapshotNotFound, "chunk after purge")
	_, err := commitSnap(harness, contractApp, 1, SnapshotTTL)
	mustIs(testInstance, err, ErrSnapshotNotFound, "commit after purge")
	// An open one one microsecond short of expiry survives an open.
	openSnap(testInstance, harness, contractApp, 3, SnapshotTTL+time.Minute)
	openSnap(testInstance, harness, contractApp, 4, 2*SnapshotTTL+time.Minute-time.Microsecond)
	chunkOK(testInstance, harness, 3, Batch{}, 2*SnapshotTTL+time.Minute-time.Microsecond)
}

func contractSnapshotOpenLimit(testInstance *testing.T, harness Harness) {
	batchSetup(testInstance, harness)
	for index := 1; index <= MaxOpenSnapshots; index++ {
		openSnap(testInstance, harness, contractApp, index, time.Duration(index)*time.Second)
	}
	_, err := harness.Store.OpenSnapshot(contractCtx, contractApp, snapID(5), contractNow.Add(time.Minute))
	mustIs(testInstance, err, ErrTooManySnapshots, "fifth open")
	// A committed snapshot frees its slot; so does expiry.
	commitSnapOK(testInstance, harness, contractApp, 1, 2*time.Minute)
	openSnap(testInstance, harness, contractApp, 5, 3*time.Minute)
	_, err = harness.Store.OpenSnapshot(contractCtx, contractApp, snapID(6), contractNow.Add(4*time.Minute))
	mustIs(testInstance, err, ErrTooManySnapshots, "full again")
	openSnap(testInstance, harness, contractApp, 6, 2*SnapshotTTL)
	// Another app has its own allowance.
	putCatalog(testInstance, harness, contractOtherApp, contractCatalog(testInstance, nil), 0)
	openSnap(testInstance, harness, contractOtherApp, 1, time.Minute)
}

func contractSnapshotStampIsNotAChange(testInstance *testing.T, harness Harness) {
	batchSetup(testInstance, harness)
	person := testHash(1)
	body := Batch{
		UpsertGroups:      []Group{storeBatchGroup("g", person)},
		UpsertItems:       []Item{storeBatchItem("i", "g", nil)},
		UpsertPreferences: []Preference{{PersonHash: person, Enabled: true}},
	}
	applyOK(testInstance, harness, contractApp, body, 0)
	itemBefore := getItem(testInstance, harness, contractApp, "i")
	_, groupUpdated, err := harness.GroupTimes(contractApp, "g")
	mustNoError(testInstance, err, "group times")
	prefUpdated, err := harness.PreferenceUpdatedAt(contractApp, person)
	mustNoError(testInstance, err, "preference updated_at")

	openSnap(testInstance, harness, contractApp, 1, time.Minute)
	chunkOK(testInstance, harness, 1, body, 2*time.Minute)
	mustStamp(testInstance, harness, "group", "g", snapID(1))
	mustStamp(testInstance, harness, "item", "i", snapID(1))
	mustStamp(testInstance, harness, "preference", person, snapID(1))

	itemAfter := getItem(testInstance, harness, contractApp, "i")
	mustEqualInt(testInstance, itemAfter.StageEpoch, itemBefore.StageEpoch, "stage_epoch")
	mustEqualTime(testInstance, itemAfter.UpdatedAt, itemBefore.UpdatedAt, "item updated_at")
	_, groupAfter, err := harness.GroupTimes(contractApp, "g")
	mustNoError(testInstance, err, "group times after")
	mustEqualTime(testInstance, groupAfter, groupUpdated, "group updated_at")
	prefAfter, err := harness.PreferenceUpdatedAt(contractApp, person)
	mustNoError(testInstance, err, "preference updated_at after")
	mustEqualTime(testInstance, prefAfter, prefUpdated, "preference updated_at")
}

func contractSnapshotCommitRefusesRestampedGroup(testInstance *testing.T, harness Harness) {
	batchSetup(testInstance, harness)
	seedMirror(testInstance, harness)
	openSnap(testInstance, harness, contractApp, 1, 0)
	openSnap(testInstance, harness, contractApp, 2, 0)
	group := storeBatchGroup("G")
	chunkOK(testInstance, harness, 1, Batch{UpsertGroups: []Group{group}, UpsertItems: []Item{storeBatchItem("I", "G", nil)}}, time.Minute)
	chunkOK(testInstance, harness, 2, Batch{UpsertGroups: []Group{group}}, 2*time.Minute)

	_, err := commitSnap(harness, contractApp, 1, 3*time.Minute)
	mustIs(testInstance, err, ErrSnapshotInconsistent, "commit with a re-stamped group")
	getItem(testInstance, harness, contractApp, "I")
	getItem(testInstance, harness, contractApp, "i_old")
	mustStamp(testInstance, harness, "group", "G", snapID(2))

	// The snapshot stays open: re-sending the group lets the commit succeed.
	chunkOK(testInstance, harness, 1, Batch{UpsertGroups: []Group{group}}, 4*time.Minute)
	commitSnapOK(testInstance, harness, contractApp, 1, 5*time.Minute)
	getItem(testInstance, harness, contractApp, "I")
	mustNoItem(testInstance, harness, contractApp, "i_old")

	// A non-snapshot batch moving a stamped item into an unstamped group is refused too.
	openSnap(testInstance, harness, contractApp, 3, 6*time.Minute)
	chunkOK(testInstance, harness, 3, Batch{UpsertGroups: []Group{group}, UpsertItems: []Item{storeBatchItem("I", "G", nil)}}, 7*time.Minute)
	applyOK(testInstance, harness, contractApp, Batch{
		UpsertGroups: []Group{storeBatchGroup("H")}, UpsertItems: []Item{storeBatchItem("I", "H", nil)},
	}, 8*time.Minute)
	_, err = commitSnap(harness, contractApp, 3, 9*time.Minute)
	mustIs(testInstance, err, ErrSnapshotInconsistent, "commit after a non-snapshot move")
	getItem(testInstance, harness, contractApp, "I")
}

func contractCapsSnapshotReplacesAtCap(testInstance *testing.T, harness Harness) {
	capsSetup(testInstance, harness, 2, 2, 2, 0)
	applyOK(testInstance, harness, contractApp, Batch{
		UpsertGroups: []Group{storeBatchGroup("a", testHash(1)), storeBatchGroup("b", testHash(2))},
		UpsertItems:  capsItems("a", "old", 2),
	}, 0)
	openSnap(testInstance, harness, contractApp, 1, time.Minute)
	chunkOK(testInstance, harness, 1, Batch{
		UpsertGroups: []Group{storeBatchGroup("c", testHash(3)), storeBatchGroup("d", testHash(4))},
		UpsertItems:  capsItems("c", "new", 2),
	}, 2*time.Minute)
	// One more stamped row of any kind is refused.
	err := chunkAt(harness, 1, Batch{UpsertGroups: []Group{storeBatchGroup("e")}}, 3*time.Minute)
	mustCapError(testInstance, err, CapKindGroups, 3, 2, "stamped groups cap+1")
	mustNoGroup(testInstance, harness, contractApp, "e")
	err = chunkAt(harness, 1, Batch{UpsertItems: capsItems("c", "new", 3)}, 3*time.Minute)
	mustCapError(testInstance, err, CapKindItems, 3, 2, "stamped items cap+1")
	err = chunkAt(harness, 1, Batch{UpsertPreferences: []Preference{{PersonHash: testHash(5), Enabled: true}}}, 3*time.Minute)
	mustCapError(testInstance, err, CapKindPersons, 3, 2, "stamped persons cap+1")

	mustCommitCounts(testInstance, commitSnapOK(testInstance, harness, contractApp, 1, 4*time.Minute), 2, 2, 0)
	for _, key := range []string{"a", "b"} {
		mustNoGroup(testInstance, harness, contractApp, key)
	}
	getItem(testInstance, harness, contractApp, "new1")
	mustNoItem(testInstance, harness, contractApp, "old0")
}

func contractSnapshotHardCeilingCountsStampedAndLive(testInstance *testing.T, harness Harness) {
	capsSetup(testInstance, harness, 2, 5, 5, 0)
	// Unstamped: two live and two already-expired items (ceiling is 2 x 2 = 4).
	applyOK(testInstance, harness, contractApp, Batch{
		UpsertGroups: []Group{storeBatchGroup("g")},
		UpsertItems:  append(capsItems("g", "live", 2), expiredCapsItems("g", "dead", 2)...),
	}, 0)
	openSnap(testInstance, harness, contractApp, 1, time.Minute)
	// Stamped 2 + unstamped live 2 = 4: exactly the ceiling is fine, although the
	// expired unstamped rows push the physical total to 6.
	chunkOK(testInstance, harness, 1, Batch{
		UpsertGroups: []Group{storeBatchGroup("g")}, UpsertItems: expiredCapsItems("g", "stamped", 2),
	}, time.Minute)
	err := chunkAt(harness, 1, Batch{UpsertItems: expiredCapsItems("g", "stamped", 3)}, 2*time.Minute)
	mustCapError(testInstance, err, CapKindItemsTotal, 5, 4, "one over 2 x cap")
	mustNoItem(testInstance, harness, contractApp, "stamped2")

	commitSnapOK(testInstance, harness, contractApp, 1, 3*time.Minute)
	mustNoItem(testInstance, harness, contractApp, "live0")
	mustNoItem(testInstance, harness, contractApp, "dead0")
	getItem(testInstance, harness, contractApp, "stamped0")
}

func contractSnapshotCommittedThenExpired(testInstance *testing.T, harness Harness) {
	batchSetup(testInstance, harness)
	openSnap(testInstance, harness, contractApp, 1, 0)
	commitSnapOK(testInstance, harness, contractApp, 1, time.Minute)
	late := SnapshotTTL + time.Hour
	_, err := commitSnap(harness, contractApp, 1, late)
	mustIs(testInstance, err, ErrSnapshotCommitted, "repeat commit past expiry")
	mustIs(testInstance, chunkAt(harness, 1, Batch{UpsertGroups: []Group{storeBatchGroup("g")}}, late), ErrSnapshotCommitted, "chunk past expiry")
	mustNoGroup(testInstance, harness, contractApp, "g")

	openSnap(testInstance, harness, contractApp, 2, late)
	_, err = commitSnap(harness, contractApp, 1, late)
	mustIs(testInstance, err, ErrSnapshotNotFound, "commit after purge")
	mustIs(testInstance, chunkAt(harness, 1, Batch{}, late), ErrSnapshotNotFound, "chunk after purge")
}

func contractSnapshotCheckPrecedence(testInstance *testing.T, harness Harness) {
	capsSetup(testInstance, harness, 1, 5, 5, 0)
	bodyError := Batch{UpsertGroups: []Group{storeBatchGroup("g")}, UpsertItems: []Item{storeBatchItem("bad", "g", func(item *Item) { item.TypeID = "nope" })}}
	openSnap(testInstance, harness, contractApp, 1, 0)
	openSnap(testInstance, harness, contractApp, 2, 0)
	commitSnapOK(testInstance, harness, contractApp, 2, time.Minute)

	mustIs(testInstance, chunkAt(harness, 1, bodyError, SnapshotTTL), ErrSnapshotExpired, "expired hides the body error")
	mustIs(testInstance, chunkAt(harness, 2, bodyError, time.Minute), ErrSnapshotCommitted, "committed hides the body error")
	mustIs(testInstance, chunkAt(harness, 7, bodyError, time.Minute), ErrSnapshotNotFound, "unknown hides the body error")

	// No catalog comes first, even for a malformed id.
	for _, id := range []string{snapID(1), "zz"} {
		_, err := harness.Store.ApplyBatch(contractCtx, contractOtherApp, Batch{SnapshotID: id, UpsertGroups: []Group{storeBatchGroup("g")}}, contractNow)
		mustIs(testInstance, err, ErrNoCatalog, "no catalog "+id)
	}

	// A live snapshot with a body error and an over-cap element reports the body error.
	overCapAndBad := bodyError
	overCapAndBad.UpsertItems = append(capsItems("g", "i", 2), bodyError.UpsertItems...)
	mustValidationError(testInstance, chunkAt(harness, 1, overCapAndBad, time.Minute), "body error before caps")
}

func contractSnapshotEmptyCommitWipesMirror(testInstance *testing.T, harness Harness) {
	batchSetup(testInstance, harness)
	putCatalog(testInstance, harness, contractOtherApp, contractCatalog(testInstance, nil), 0)
	seedMirror(testInstance, harness)
	applyOK(testInstance, harness, contractOtherApp, Batch{
		UpsertGroups: []Group{storeBatchGroup("g")}, UpsertItems: []Item{storeBatchItem("i", "g", nil)},
		UpsertPreferences: []Preference{{PersonHash: testHash(1), Enabled: true}},
	}, 0)
	openSnap(testInstance, harness, contractApp, 1, time.Minute)
	mustCommitCounts(testInstance, commitSnapOK(testInstance, harness, contractApp, 1, 2*time.Minute), 2, 2, 2)
	mustNoGroup(testInstance, harness, contractApp, "keep")
	mustNoItem(testInstance, harness, contractApp, "i_keep")
	mustNoPreference(testInstance, harness, contractApp, testHash(2))
	if _, err := harness.Store.GetItem(contractCtx, contractOtherApp, "i"); err != nil {
		testInstance.Fatalf("another app's item: %v", err)
	}
}

func contractSnapshotChunkGroupNotStamped(testInstance *testing.T, harness Harness) {
	batchSetup(testInstance, harness)
	applyOK(testInstance, harness, contractApp, Batch{UpsertGroups: []Group{storeBatchGroup("plain"), storeBatchGroup("other")}}, 0)
	openSnap(testInstance, harness, contractApp, 1, time.Minute)
	openSnap(testInstance, harness, contractApp, 2, time.Minute)
	chunkOK(testInstance, harness, 2, Batch{UpsertGroups: []Group{storeBatchGroup("other")}}, time.Minute)

	for _, group := range []string{"plain", "other", "ghost"} {
		err := chunkAt(harness, 1, Batch{
			UpsertGroups: []Group{storeBatchGroup("fresh")}, UpsertItems: []Item{storeBatchItem("i", group, nil)},
		}, 2*time.Minute)
		var validationErr *ValidationError
		if !errors.As(err, &validationErr) || !strings.Contains(validationErr.Problem, "group not in snapshot") {
			testInstance.Fatalf("group %s: err = %v, want group not in snapshot", group, err)
		}
		mustNoItem(testInstance, harness, contractApp, "i")
		mustNoGroup(testInstance, harness, contractApp, "fresh")
	}

	// A group from this chunk, or from an earlier chunk of the same snapshot, is fine.
	chunkOK(testInstance, harness, 1, Batch{UpsertGroups: []Group{storeBatchGroup("mine")}, UpsertItems: []Item{storeBatchItem("a", "mine", nil)}}, 3*time.Minute)
	chunkOK(testInstance, harness, 1, Batch{UpsertItems: []Item{storeBatchItem("b", "mine", nil)}}, 4*time.Minute)
	getItem(testInstance, harness, contractApp, "b")
}

func contractSnapshotChunkExpired(testInstance *testing.T, harness Harness) {
	batchSetup(testInstance, harness)
	openSnap(testInstance, harness, contractApp, 1, 0)
	batch := Batch{UpsertGroups: []Group{storeBatchGroup("g")}}
	mustIs(testInstance, chunkAt(harness, 1, batch, SnapshotTTL), ErrSnapshotExpired, "chunk")
	mustNoGroup(testInstance, harness, contractApp, "g")
	mustIs(testInstance, chunkAt(harness, 1, batch, SnapshotTTL+time.Hour), ErrSnapshotExpired, "repeat chunk")
	_, err := commitSnap(harness, contractApp, 1, SnapshotTTL+2*time.Hour)
	mustIs(testInstance, err, ErrSnapshotExpired, "commit after the refusals")
}

func contractSnapshotChunkCommitted(testInstance *testing.T, harness Harness) {
	batchSetup(testInstance, harness)
	openSnap(testInstance, harness, contractApp, 1, 0)
	commitSnapOK(testInstance, harness, contractApp, 1, time.Minute)
	mustIs(testInstance, chunkAt(harness, 1, Batch{UpsertGroups: []Group{storeBatchGroup("g")}}, 2*time.Minute), ErrSnapshotCommitted, "chunk")
	mustNoGroup(testInstance, harness, contractApp, "g")
}

func contractSnapshotNonSnapshotBatchKeepsStamps(testInstance *testing.T, harness Harness) {
	batchSetup(testInstance, harness)
	openSnap(testInstance, harness, contractApp, 1, 0)
	chunkOK(testInstance, harness, 1, Batch{
		UpsertGroups: []Group{storeBatchGroup("G")}, UpsertItems: []Item{storeBatchItem("I", "G", nil)},
	}, time.Minute)
	applyOK(testInstance, harness, contractApp, Batch{
		UpsertGroups: []Group{{Key: "G", Label: "Renamed"}, storeBatchGroup("H")},
		UpsertItems:  []Item{storeBatchItem("I", "G", func(item *Item) { item.Label = "Changed" }), storeBatchItem("J", "H", nil)},
	}, 2*time.Minute)
	mustStamp(testInstance, harness, "group", "G", snapID(1))
	mustStamp(testInstance, harness, "item", "I", snapID(1))
	mustStamp(testInstance, harness, "group", "H", "")
	mustStamp(testInstance, harness, "item", "J", "")

	mustCommitCounts(testInstance, commitSnapOK(testInstance, harness, contractApp, 1, 3*time.Minute), 1, 1, 0)
	mustNoGroup(testInstance, harness, contractApp, "H")
	mustNoItem(testInstance, harness, contractApp, "J")
	if got := getItem(testInstance, harness, contractApp, "I").Label; got != "Changed" {
		testInstance.Fatalf("label = %q, want the non-snapshot update kept", got)
	}
}

func contractSnapshotChunkAllOrNothing(testInstance *testing.T, harness Harness) {
	capsSetup(testInstance, harness, 1, 5, 5, 0)
	applyOK(testInstance, harness, contractApp, Batch{UpsertGroups: []Group{storeBatchGroup("g")}}, 0)
	openSnap(testInstance, harness, contractApp, 1, time.Minute)

	// A validation failure on the last element applies no row and no stamp.
	err := chunkAt(harness, 1, Batch{
		UpsertGroups: []Group{storeBatchGroup("g"), storeBatchGroup("n")},
		UpsertItems:  []Item{storeBatchItem("ok", "g", nil), storeBatchItem("bad", "g", func(item *Item) { item.TypeID = "nope" })},
	}, 2*time.Minute)
	mustValidationError(testInstance, err, "last element")
	mustStamp(testInstance, harness, "group", "g", "")
	mustNoGroup(testInstance, harness, contractApp, "n")
	mustNoItem(testInstance, harness, contractApp, "ok")

	// A cap refusal rolls the writes and the stamps back.
	err = chunkAt(harness, 1, Batch{UpsertGroups: []Group{storeBatchGroup("g")}, UpsertItems: capsItems("g", "i", 2)}, 3*time.Minute)
	mustCapError(testInstance, err, CapKindItems, 2, 1, "over the items cap")
	mustStamp(testInstance, harness, "group", "g", "")
	mustNoItem(testInstance, harness, contractApp, "i0")
}

func contractSnapshotOpenRequiresCatalog(testInstance *testing.T, harness Harness) {
	_, err := harness.Store.OpenSnapshot(contractCtx, contractApp, snapID(1), contractNow)
	mustIs(testInstance, err, ErrNoCatalog, "open")
	_, err = commitSnap(harness, contractApp, 1, 0)
	mustIs(testInstance, err, ErrNoCatalog, "commit")
}

func contractSnapshotMalformedBatchID(testInstance *testing.T, harness Harness) {
	batchSetup(testInstance, harness)
	_, err := harness.Store.ApplyBatch(contractCtx, contractApp, Batch{SnapshotID: "zz", UpsertGroups: []Group{storeBatchGroup("g")}}, contractNow)
	var validationErr *ValidationError
	if !errors.As(err, &validationErr) || validationErr.Field != "snapshot_id" {
		testInstance.Fatalf("err = %v, want a snapshot_id validation error", err)
	}
	mustNoGroup(testInstance, harness, contractApp, "g")
}
