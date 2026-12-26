//go:build integration

package integration

// End-to-end tests of the reminder state routes under /v1/apps/{app_id}/reminders (batch, GETs, resync) against
// the live compose stack and its Postgres, with app keys from the dev token exchange: a batch pushes groups,
// items and preferences and reads them back, caps and the hard item ceiling refuse growth with nothing written,
// a resync replaces only the pushing app's mirror, and one app can never see or change another app's data.

import (
	"bytes"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"testing"
	"time"
)

const (
	stateSuffix       = "/reminders/state"
	snapshotsSuffix   = "/reminders/snapshots"
	stateTypeID       = "t1"
	overCapCode       = "over_cap"
	stateBodyCapBytes = 256 << 10
)

// Person hashes are 16 characters of [a-z2-7].
const (
	personOne   = "aaaaaaaaaaaaaaaa"
	personTwo   = "bbbbbbbbbbbbbbbb"
	personThree = "cccccccccccccccc"
)

var snapshotIDPattern = regexp.MustCompile(`^[0-9a-f]{32}$`)

type stateRig struct {
	testInstance *testing.T
	appA, appB   string
}

func newStateRig(testInstance *testing.T) stateRig {
	testInstance.Helper()
	waitForReady(testInstance)
	suffix := randomSuffix(testInstance)
	rig := stateRig{
		testInstance: testInstance,
		appA:         appDestinationsAppPrefix + "sa" + suffix,
		appB:         appDestinationsAppPrefix + "sb" + suffix,
	}
	for _, app := range []string{rig.appA, rig.appB} {
		appKeyFor(testInstance, app) // binds first, so the cleanup below runs before the unbind
		testInstance.Cleanup(func() {
			for _, table := range []string{"reminder_items", "reminder_groups", "reminder_preferences", "reminder_snapshots", "reminder_catalogs", "reminder_fires", "reminder_digest_cursors"} {
				psql(testInstance, fmt.Sprintf("DELETE FROM %s WHERE app_id = '%s'", table, app))
			}
		})
		rig.putCatalog(app, 2, 2, 3)
	}
	return rig
}

// putCatalog stores a one-type catalog whose type expires an item one hour (the minimum) after its last stage.
func (rig stateRig) putCatalog(app string, itemsCap, groupsCap, personsCap int) {
	rig.testInstance.Helper()
	document := catalogDocument(stateTypeID)
	document["caps"] = map[string]any{"items": itemsCap, "groups": groupsCap, "persons": personsCap}
	types, isTypes := document["types"].([]map[string]any)
	if !isTypes || len(types) != 1 {
		rig.testInstance.Fatalf("catalogDocument shape changed: %v", document["types"])
	}
	types[0]["expires_after_seconds"] = 3600
	status, body := rig.call(app, app, http.MethodPut, catalogPathSuffix, document)
	requireStatus(rig.testInstance, "PUT catalog for "+app, status, http.StatusOK, body)
}

// call sends one request as keyApp against pathApp's reminder route (suffix starts with /reminders).
func (rig stateRig) call(keyApp, pathApp, method, suffix string, body any) (int, []byte) {
	rig.testInstance.Helper()
	return apiRequestWithAuthorization(rig.testInstance, bearer(appKeyFor(rig.testInstance, keyApp)),
		method, "/v1/apps/"+pathApp+suffix, body)
}

func (rig stateRig) push(app string, body any) (int, []byte) {
	rig.testInstance.Helper()
	return rig.call(app, app, http.MethodPost, stateSuffix, body)
}

func (rig stateRig) get(app, resource, key string) (int, []byte) {
	rig.testInstance.Helper()
	return rig.call(app, app, http.MethodGet, "/reminders/"+resource+"/"+key, nil)
}

func (rig stateRig) requirePushOK(label, app string, body any) {
	rig.testInstance.Helper()
	status, responseBody := rig.push(app, body)
	requireStatus(rig.testInstance, label, status, http.StatusOK, responseBody)
}

// requireRefusal asserts a status and the error body's code, and that the message carries want.
func (rig stateRig) requireRefusal(label string, status int, body []byte, wantStatus int, wantCode, wantMessage string) {
	rig.testInstance.Helper()
	requireStatus(rig.testInstance, label, status, wantStatus, body)
	var refusal catalogErrorBody
	decodeBody(rig.testInstance, label, body, &refusal)
	if refusal.Code != wantCode || !strings.Contains(refusal.Error, wantMessage) {
		rig.testInstance.Fatalf("%s: refusal = %+v, want code %s with message containing %q", label, refusal, wantCode, wantMessage)
	}
}

func (rig stateRig) requireMissing(app, resource, key string) {
	rig.testInstance.Helper()
	status, body := rig.get(app, resource, key)
	requireStatus(rig.testInstance, fmt.Sprintf("GET %s/%s (expected absent)", resource, key), status, http.StatusNotFound, body)
}

func (rig stateRig) requirePresent(app, resource, key string) {
	rig.testInstance.Helper()
	status, body := rig.get(app, resource, key)
	requireStatus(rig.testInstance, fmt.Sprintf("GET %s/%s (expected present)", resource, key), status, http.StatusOK, body)
}

func stateGroup(key string, members ...string) map[string]any {
	return map[string]any{"key": key, "label": "Group " + key, "members": members}
}

func stateItem(key, groupKey string, stageAt time.Time) map[string]any {
	return map[string]any{
		"key": key, "group_key": groupKey, "type_id": stateTypeID, "label": "Item " + key,
		"stages": []map[string]any{{"name": "due", "at": stageAt.Format(time.RFC3339)}},
	}
}

func statePreference(personHash, groupKey, itemKey string) map[string]any {
	return map[string]any{
		"person_hash": personHash,
		"groups":      []map[string]any{{"group_key": groupKey, "opted_in": true}},
		"types":       []map[string]any{{"type_id": stateTypeID, "enabled": true, "routing": "ntfy"}},
		"items":       []map[string]any{{"item_key": itemKey, "muted": true}},
	}
}

func stateBatch(groups, items, preferences []map[string]any) map[string]any {
	return map[string]any{
		"groups":      map[string]any{"upsert": groups},
		"items":       map[string]any{"upsert": items},
		"preferences": map[string]any{"upsert": preferences},
	}
}

func stateDeletes(groupKeys, itemKeys, personHashes []string) map[string]any {
	return map[string]any{
		"groups":      map[string]any{"delete": groupKeys},
		"items":       map[string]any{"delete": itemKeys},
		"preferences": map[string]any{"delete": personHashes},
	}
}

type itemEnvelope struct {
	Item struct {
		Key        string   `json:"key"`
		Label      string   `json:"label"`
		Audience   []string `json:"audience"`
		StageEpoch int      `json:"stage_epoch"`
		ExpiresAt  string   `json:"expires_at"`
	} `json:"item"`
}

func (rig stateRig) readItem(app, key string) itemEnvelope {
	rig.testInstance.Helper()
	status, body := rig.get(app, "items", key)
	requireStatus(rig.testInstance, "GET item "+key, status, http.StatusOK, body)
	var envelope itemEnvelope
	decodeBody(rig.testInstance, "item "+key, body, &envelope)
	return envelope
}

func (rig stateRig) expiresAt(envelope itemEnvelope) time.Time {
	rig.testInstance.Helper()
	parsed, parseErr := time.Parse(time.RFC3339, envelope.Item.ExpiresAt)
	if parseErr != nil {
		rig.testInstance.Fatalf("item expires_at %q: %v", envelope.Item.ExpiresAt, parseErr)
	}
	return parsed
}

type openedSnapshot struct {
	SnapshotID string `json:"snapshot_id"`
	ExpiresAt  string `json:"expires_at"`
}

func (rig stateRig) openSnapshot(app string) string {
	rig.testInstance.Helper()
	status, body := rig.call(app, app, http.MethodPost, snapshotsSuffix, nil)
	requireStatus(rig.testInstance, "open snapshot", status, http.StatusCreated, body)
	var opened openedSnapshot
	decodeBody(rig.testInstance, "open snapshot", body, &opened)
	if !snapshotIDPattern.MatchString(opened.SnapshotID) || opened.ExpiresAt == "" {
		rig.testInstance.Fatalf("open snapshot = %+v, want a 32-hex id and an expiry", opened)
	}
	return opened.SnapshotID
}

func TestRemindersStateBatchLifecycle(testInstance *testing.T) {
	rig := newStateRig(testInstance)
	stage := time.Now().UTC().Add(time.Hour).Truncate(time.Second)

	first := stateItem("i1", "g1", stage)
	second := stateItem("i2", "g1", stage) // no audience: every member of the group
	status, body := rig.push(rig.appA, stateBatch(
		[]map[string]any{stateGroup("g1", personOne, personTwo)},
		[]map[string]any{first, second},
		[]map[string]any{statePreference(personOne, "g1", "i1")},
	))
	requireStatus(testInstance, "first batch", status, http.StatusOK, body)
	for _, want := range []string{`"groups":{"upserted":1,"deleted":0}`, `"items":{"upserted":2,"deleted":0}`, `"preferences":{"upserted":1,"deleted":0}`} {
		if !strings.Contains(string(body), want) {
			testInstance.Errorf("applied counts lack %s: %s", want, body)
		}
	}

	status, body = rig.get(rig.appA, "groups", "g1")
	requireStatus(testInstance, "GET group", status, http.StatusOK, body)
	if !strings.Contains(string(body), personOne) || !strings.Contains(string(body), personTwo) {
		testInstance.Errorf("group lacks its members: %s", body)
	}

	itemOne := rig.readItem(rig.appA, "i1")
	wantExpiry := stage.Add(time.Hour)
	if got := rig.expiresAt(itemOne); !got.Equal(wantExpiry) {
		testInstance.Errorf("expires_at = %s, want last stage + 1h = %s", got, wantExpiry)
	}
	if audience := rig.readItem(rig.appA, "i2").Item.Audience; len(audience) != 0 {
		testInstance.Errorf("an item pushed without an audience reads back %v, want empty", audience)
	}

	// A preference pushed without `enabled` is enabled (the default), not disabled.
	rig.requirePushOK("bare preference", rig.appA, stateBatch(nil, nil, []map[string]any{{"person_hash": personTwo}}))
	status, body = rig.get(rig.appA, "preferences", personTwo)
	requireStatus(testInstance, "GET bare preference", status, http.StatusOK, body)
	var bare struct {
		Preference struct {
			Enabled *bool `json:"enabled"`
		} `json:"preference"`
	}
	decodeBody(testInstance, "bare preference", body, &bare)
	if bare.Preference.Enabled == nil || !*bare.Preference.Enabled {
		testInstance.Errorf("a preference pushed without enabled should read back enabled: %s", body)
	}
	status, body = rig.get(rig.appA, "preferences", personOne)
	requireStatus(testInstance, "GET preference", status, http.StatusOK, body)
	if !strings.Contains(string(body), `"muted":true`) {
		testInstance.Errorf("preference should read back with the muted item: %s", body)
	}

	// An identical re-push changes nothing; moving the stage bumps the epoch and recomputes expires_at.
	rig.requirePushOK("identical re-push", rig.appA, stateBatch(nil, []map[string]any{first}, nil))
	if again := rig.readItem(rig.appA, "i1"); again.Item.StageEpoch != itemOne.Item.StageEpoch {
		testInstance.Errorf("stage_epoch after an identical push = %d, want %d", again.Item.StageEpoch, itemOne.Item.StageEpoch)
	}
	later := stage.Add(2 * time.Hour)
	rig.requirePushOK("moved stage", rig.appA, stateBatch(nil, []map[string]any{stateItem("i1", "g1", later)}, nil))
	moved := rig.readItem(rig.appA, "i1")
	if moved.Item.StageEpoch <= itemOne.Item.StageEpoch {
		testInstance.Errorf("stage_epoch after moving a stage = %d, want more than %d", moved.Item.StageEpoch, itemOne.Item.StageEpoch)
	}
	if got := rig.expiresAt(moved); !got.Equal(later.Add(time.Hour)) {
		testInstance.Errorf("expires_at after moving the last stage = %s, want %s", got, later.Add(time.Hour))
	}

	// Deleting one item and the preference leaves the other rows.
	status, body = rig.push(rig.appA, stateDeletes(nil, []string{"i1", "missing"}, []string{personOne}))
	requireStatus(testInstance, "delete batch", status, http.StatusOK, body)
	if !strings.Contains(string(body), `"items":{"upserted":0,"deleted":1}`) {
		testInstance.Errorf("delete counts should count only the existing item: %s", body)
	}
	rig.requireMissing(rig.appA, "items", "i1")
	rig.requireMissing(rig.appA, "preferences", personOne)
	rig.requirePresent(rig.appA, "items", "i2")
	rig.requirePresent(rig.appA, "groups", "g1")
}

func TestRemindersStateCapsAndAtomicity(testInstance *testing.T) {
	rig := newStateRig(testInstance)
	stage := time.Now().UTC().Add(time.Hour).Truncate(time.Second)

	// At the cap (items 2) is fine.
	rig.requirePushOK("up to the items cap", rig.appA, stateBatch(
		[]map[string]any{stateGroup("g1", personOne)},
		[]map[string]any{stateItem("i1", "g1", stage), stateItem("i2", "g1", stage)}, nil))

	// One more is a 429 and nothing of that batch is written.
	status, body := rig.push(rig.appA, stateBatch(nil, []map[string]any{stateItem("i3", "g1", stage)}, nil))
	rig.requireRefusal("items cap + 1", status, body, http.StatusTooManyRequests, overCapCode, "items cap exceeded")
	rig.requireMissing(rig.appA, "items", "i3")

	// An update at the cap succeeds.
	updated := stateItem("i1", "g1", stage)
	updated["label"] = "Renamed"
	rig.requirePushOK("update at the cap", rig.appA, stateBatch(nil, []map[string]any{updated}, nil))
	if label := rig.readItem(rig.appA, "i1").Item.Label; label != "Renamed" {
		testInstance.Errorf("label after the update = %q, want Renamed", label)
	}

	// Groups cap (2): g2 + g3 would make 3, so the batch writes neither.
	status, body = rig.push(rig.appA, stateBatch([]map[string]any{stateGroup("g2"), stateGroup("g3")}, nil, nil))
	rig.requireRefusal("groups cap + 1", status, body, http.StatusTooManyRequests, overCapCode, "groups cap exceeded")
	rig.requireMissing(rig.appA, "groups", "g2")
	rig.requireMissing(rig.appA, "groups", "g3")

	// An unknown type is a 400 and the valid group beside it is not written.
	unknownType := stateItem("i9", "g1", stage)
	unknownType["type_id"] = "nope"
	status, body = rig.push(rig.appA, stateBatch([]map[string]any{stateGroup("g2")}, []map[string]any{unknownType}, nil))
	rig.requireRefusal("unknown type", status, body, http.StatusBadRequest, "invalid_reminder_state", "items.upsert[0]")
	rig.requireMissing(rig.appA, "groups", "g2")
	rig.requireMissing(rig.appA, "items", "i9")

	// A preference naming an unknown type is a 400 too.
	badPreference := statePreference(personTwo, "g1", "i1")
	badPreference["types"] = []map[string]any{{"type_id": "nope", "routing": "ntfy"}}
	status, body = rig.push(rig.appA, stateBatch(nil, nil, []map[string]any{badPreference}))
	rig.requireRefusal("preference unknown type", status, body, http.StatusBadRequest, "invalid_reminder_state", "preferences.upsert[0]")
	rig.requireMissing(rig.appA, "preferences", personTwo)

	// Body cap: exactly 256 KiB of valid JSON is accepted, one byte more is a 413.
	padded := append([]byte("{}"), bytes.Repeat([]byte(" "), stateBodyCapBytes-2)...)
	rig.requirePushOK("body at exactly 256 KiB", rig.appA, padded)
	status, body = rig.push(rig.appA, append(padded, ' '))
	requireStatus(testInstance, "body over 256 KiB", status, http.StatusRequestEntityTooLarge, body)

	// Lowering the cap below the stored count never evicts: rows stay, updates work, growth is refused.
	rig.putCatalog(rig.appA, 1, 2, 3)
	rig.requirePresent(rig.appA, "items", "i1")
	rig.requirePresent(rig.appA, "items", "i2")
	rig.requirePushOK("update under a lowered cap", rig.appA, stateBatch(nil, []map[string]any{updated}, nil))
	status, body = rig.push(rig.appA, stateBatch(nil, []map[string]any{stateItem("i3", "g1", stage)}, nil))
	rig.requireRefusal("growth under a lowered cap", status, body, http.StatusTooManyRequests, overCapCode, "items cap exceeded")

	// Hard ceiling (2 x items cap) counts already-expired rows too. appB has cap 1 and live count 0.
	rig.putCatalog(rig.appB, 1, 2, 3)
	expiredAt := time.Now().UTC().Add(-3 * time.Hour).Truncate(time.Second)
	rig.requirePushOK("expired items up to the ceiling", rig.appB, stateBatch(
		[]map[string]any{stateGroup("g1", personOne)},
		[]map[string]any{stateItem("e1", "g1", expiredAt), stateItem("e2", "g1", expiredAt)}, nil))
	if got := rig.expiresAt(rig.readItem(rig.appB, "e1")); !got.Before(time.Now()) {
		testInstance.Errorf("expired item expires_at = %s, want in the past", got)
	}
	status, body = rig.push(rig.appB, stateBatch(nil, []map[string]any{stateItem("e3", "g1", expiredAt)}, nil))
	rig.requireRefusal("items hard ceiling", status, body, http.StatusTooManyRequests, overCapCode, "items hard ceiling exceeded")
	rig.requireMissing(rig.appB, "items", "e3")
}

func TestRemindersStateResync(testInstance *testing.T) {
	rig := newStateRig(testInstance)
	stage := time.Now().UTC().Add(time.Hour).Truncate(time.Second)

	// The old mirror, pushed outside any snapshot.
	rig.requirePushOK("old mirror", rig.appA, stateBatch(
		[]map[string]any{stateGroup("g_old", personOne)},
		[]map[string]any{stateItem("i_old", "g_old", stage)},
		[]map[string]any{statePreference(personOne, "g_old", "i_old")}))
	// Another app's row that no commit of appA may touch.
	rig.requirePushOK("other app's mirror", rig.appB, stateBatch([]map[string]any{stateGroup("g_other")}, nil, nil))

	snapshotID := rig.openSnapshot(rig.appA)
	chunkPath := stateSuffix

	// A chunk is a state batch carrying the snapshot id; a group goes before its items.
	groupChunk := stateBatch([]map[string]any{stateGroup("g_new", personTwo)}, nil, nil)
	groupChunk["snapshot_id"] = snapshotID
	status, body := rig.call(rig.appA, rig.appA, http.MethodPost, chunkPath, groupChunk)
	requireStatus(testInstance, "chunk 1", status, http.StatusOK, body)
	itemChunk := stateBatch(nil, []map[string]any{stateItem("i_new", "g_new", stage)},
		[]map[string]any{statePreference(personTwo, "g_new", "i_new")})
	itemChunk["snapshot_id"] = snapshotID
	status, body = rig.call(rig.appA, rig.appA, http.MethodPost, chunkPath, itemChunk)
	requireStatus(testInstance, "chunk 2", status, http.StatusOK, body)

	// Nothing is deleted before the commit.
	rig.requirePresent(rig.appA, "groups", "g_old")
	rig.requirePresent(rig.appA, "items", "i_old")

	commitPath := snapshotsSuffix + "/" + snapshotID + "/commit"
	status, body = rig.call(rig.appA, rig.appA, http.MethodPost, commitPath, nil)
	requireStatus(testInstance, "commit", status, http.StatusOK, body)
	if !strings.Contains(string(body), `"deleted":{"groups":1,"items":1,"preferences":1}`) {
		testInstance.Errorf("commit should delete the one unstamped row of each kind: %s", body)
	}
	for _, gone := range [][2]string{{"groups", "g_old"}, {"items", "i_old"}, {"preferences", personOne}} {
		rig.requireMissing(rig.appA, gone[0], gone[1])
	}
	for _, kept := range [][2]string{{"groups", "g_new"}, {"items", "i_new"}, {"preferences", personTwo}} {
		rig.requirePresent(rig.appA, kept[0], kept[1])
	}
	rig.requirePresent(rig.appB, "groups", "g_other")

	status, body = rig.call(rig.appA, rig.appA, http.MethodPost, commitPath, nil)
	rig.requireRefusal("second commit", status, body, http.StatusConflict, "snapshot_committed", "already committed")
	status, body = rig.call(rig.appA, rig.appA, http.MethodPost, chunkPath, groupChunk)
	rig.requireRefusal("chunk after commit", status, body, http.StatusConflict, "snapshot_committed", "already committed")
}

func TestRemindersStateIsPerAppAndKeyProtected(testInstance *testing.T) {
	rig := newStateRig(testInstance)
	stage := time.Now().UTC().Add(time.Hour).Truncate(time.Second)

	rig.requirePushOK("A's state", rig.appA, stateBatch(
		[]map[string]any{stateGroup("g1", personOne)},
		[]map[string]any{stateItem("i1", "g1", stage)},
		[]map[string]any{statePreference(personOne, "g1", "i1")}))
	snapshotID := rig.openSnapshot(rig.appA)

	type route struct {
		name, method, suffix string
		body                 any
	}
	routes := []route{
		{"batch", http.MethodPost, stateSuffix, stateDeletes(nil, []string{"i1"}, nil)},
		{"group", http.MethodGet, "/reminders/groups/g1", nil},
		{"item", http.MethodGet, "/reminders/items/i1", nil},
		{"preference", http.MethodGet, "/reminders/preferences/" + personOne, nil},
		{"open snapshot", http.MethodPost, snapshotsSuffix, nil},
		{"commit", http.MethodPost, snapshotsSuffix + "/" + snapshotID + "/commit", nil},
	}
	for _, each := range routes {
		status, body := rig.call(rig.appB, rig.appA, each.method, each.suffix, each.body)
		requireStatus(testInstance, each.name+" with B's key on A's path", status, http.StatusForbidden, body)
		status, body = apiRequestWithAuthorization(testInstance, "", each.method, "/v1/apps/"+rig.appA+each.suffix, each.body)
		requireStatus(testInstance, each.name+" without a key", status, http.StatusUnauthorized, body)
	}

	// B on its own path sees none of A's rows and cannot commit A's snapshot.
	rig.requireMissing(rig.appB, "groups", "g1")
	rig.requireMissing(rig.appB, "items", "i1")
	rig.requireMissing(rig.appB, "preferences", personOne)
	status, body := rig.call(rig.appB, rig.appB, http.MethodPost, snapshotsSuffix+"/"+snapshotID+"/commit", nil)
	rig.requireRefusal("B commits A's snapshot id", status, body, http.StatusNotFound, "snapshot_not_found", "snapshot not found")
	status, body = rig.push(rig.appB, stateDeletes([]string{"g1"}, []string{"i1"}, []string{personOne}))
	requireStatus(testInstance, "B deletes A's keys on B's path", status, http.StatusOK, body)
	if strings.Count(string(body), `"deleted":0`) != 3 {
		testInstance.Errorf("B's delete of A's keys should delete nothing: %s", body)
	}

	// A's rows are untouched, and its snapshot still commits.
	rig.requirePresent(rig.appA, "groups", "g1")
	rig.requirePresent(rig.appA, "items", "i1")
	rig.requirePresent(rig.appA, "preferences", personOne)
	status, body = rig.call(rig.appA, rig.appA, http.MethodPost, snapshotsSuffix+"/"+snapshotID+"/commit", nil)
	requireStatus(testInstance, "A commits its own snapshot", status, http.StatusOK, body)
}
