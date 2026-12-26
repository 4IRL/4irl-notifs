package engine

import (
	"fmt"
	"math/rand"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
)

var filterNow = time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)

func boolPtr(value bool) *bool { return &value }

func newItem(key, typeID string, stages ...reminders.Stage) reminders.StoredItem {
	return reminders.StoredItem{Item: reminders.Item{
		Key: key, GroupKey: "g1", TypeID: typeID, Label: "label " + key,
		Stages: stages, ExpiresAt: filterNow.Add(24 * time.Hour),
	}}
}

func TestPersonGate(t *testing.T) {
	typ := reminders.CatalogType{ID: "t", Defaults: reminders.TypeDefaults{Enabled: true}}
	offType := reminders.CatalogType{ID: "t", Defaults: reminders.TypeDefaults{Enabled: false}}
	cases := []struct {
		name string
		pref *reminders.Preference
		typ  reminders.CatalogType
		want reminders.Reason
	}{
		{"no row", nil, typ, reminders.ReasonNotOptedIn},
		{"master off", &reminders.Preference{Enabled: false}, typ, reminders.ReasonNotOptedIn},
		{"group opt-out", &reminders.Preference{Enabled: true, Groups: []reminders.PreferenceGroup{{GroupKey: "g1", OptedIn: false}}}, typ, reminders.ReasonNotOptedIn},
		{"missing group row passes", &reminders.Preference{Enabled: true, Groups: []reminders.PreferenceGroup{{GroupKey: "other", OptedIn: false}}}, typ, ""},
		{"nil type takes default on", &reminders.Preference{Enabled: true}, typ, ""},
		{"nil type takes default off", &reminders.Preference{Enabled: true}, offType, reminders.ReasonDisabled},
		{"explicit false", &reminders.Preference{Enabled: true, Types: []reminders.PreferenceType{{TypeID: "t", Enabled: boolPtr(false)}}}, typ, reminders.ReasonDisabled},
		{"explicit true beats default off", &reminders.Preference{Enabled: true, Types: []reminders.PreferenceType{{TypeID: "t", Enabled: boolPtr(true)}}}, offType, ""},
	}
	for _, testCase := range cases {
		if got := PersonGate(testCase.pref, "g1", testCase.typ); got != testCase.want {
			t.Errorf("%s: got %q want %q", testCase.name, got, testCase.want)
		}
	}
}

func TestItemExclusion(t *testing.T) {
	item := newItem("a", "t")
	if got := ItemExclusion(item, "p1", nil); got != "" {
		t.Errorf("empty audience: got %q", got)
	}
	item.Audience = []string{"p2"}
	if got := ItemExclusion(item, "p1", nil); got != reminders.ReasonNotAudience {
		t.Errorf("unlisted: got %q", got)
	}
	if got := ItemExclusion(item, "p2", nil); got != "" {
		t.Errorf("listed: got %q", got)
	}
	item.Audience = nil
	item.ActorPersonHash = "p1"
	if got := ItemExclusion(item, "p1", nil); got != reminders.ReasonActorExcluded {
		t.Errorf("actor: got %q", got)
	}
	if got := ItemExclusion(item, "p2", nil); got != "" {
		t.Errorf("other member: got %q", got)
	}
	item.ActorPersonHash = ""
	muted := &reminders.Preference{Items: []reminders.PreferenceItem{{ItemKey: "a", Muted: true}}}
	if got := ItemExclusion(item, "p1", muted); got != reminders.ReasonMuted {
		t.Errorf("muted: got %q", got)
	}
	disabled := &reminders.Preference{Items: []reminders.PreferenceItem{{ItemKey: "a", Enabled: boolPtr(false)}}}
	if got := ItemExclusion(item, "p1", disabled); got != reminders.ReasonDisabled {
		t.Errorf("disabled: got %q", got)
	}
	// Check order: audience before actor before mute.
	item.Audience = []string{"p2"}
	item.ActorPersonHash = "p1"
	if got := ItemExclusion(item, "p1", muted); got != reminders.ReasonNotAudience {
		t.Errorf("order: got %q", got)
	}
}

func TestCurrentStage(t *testing.T) {
	item := newItem("a", "t",
		reminders.Stage{Name: "early", At: filterNow.Add(-2 * time.Hour)},
		reminders.Stage{Name: "late", At: filterNow.Add(time.Hour)},
	)
	stage, ok := CurrentStage(item, filterNow)
	if !ok || stage.Name != "early" {
		t.Fatalf("got %v %v", stage, ok)
	}
	if _, ok := CurrentStage(item, filterNow.Add(-3*time.Hour)); ok {
		t.Fatal("no stage entered yet should be false")
	}
	stage, _ = CurrentStage(item, filterNow.Add(time.Hour))
	if stage.Name != "late" {
		t.Fatalf("boundary instant is entered: %v", stage)
	}
}

func TestDigestItemsStateAndSinceLast(t *testing.T) {
	typ := reminders.CatalogType{ID: "t", Stages: []string{"due"}}
	inDue := newItem("in", "t", reminders.Stage{Name: "due", At: filterNow.Add(-time.Hour)})
	moved := newItem("moved", "t",
		reminders.Stage{Name: "due", At: filterNow.Add(-2 * time.Hour)},
		reminders.Stage{Name: "done", At: filterNow.Add(-time.Minute)})
	otherType := newItem("ot", "x", reminders.Stage{Name: "due", At: filterNow.Add(-time.Hour)})
	otherGroup := newItem("og", "t", reminders.Stage{Name: "due", At: filterNow.Add(-time.Hour)})
	otherGroup.GroupKey = "g2"
	expired := newItem("exp", "t", reminders.Stage{Name: "due", At: filterNow.Add(-time.Hour)})
	expired.ExpiresAt = filterNow
	old := newItem("old", "t", reminders.Stage{Name: "due", At: filterNow.Add(-10 * time.Hour)})
	own := newItem("own", "t", reminders.Stage{Name: "due", At: filterNow.Add(-time.Hour)})
	own.ActorPersonHash = "p1"
	state := reminders.AppState{Items: []reminders.StoredItem{inDue, moved, otherType, otherGroup, expired, old, own}}

	got := DigestItems(state, typ, "g1", "p1", nil, nil, filterNow)
	if keys := itemKeys(got); keys != "old,in" {
		t.Fatalf("state: %s", keys)
	}
	start := filterNow.Add(-5 * time.Hour)
	got = DigestItems(state, typ, "g1", "p1", nil, &start, filterNow)
	if keys := itemKeys(got); keys != "in" {
		t.Fatalf("since_last: %s", keys)
	}
	got = DigestItems(state, typ, "g1", "p2", nil, nil, filterNow)
	if keys := itemKeys(got); keys != "old,in,own" {
		t.Fatalf("other member sees own item: %s", keys)
	}
}

func itemKeys(items []reminders.StoredItem) string {
	keys := ""
	for index, item := range items {
		if index > 0 {
			keys += ","
		}
		keys += item.Key
	}
	return keys
}

func TestDigestItemsSortedForShuffledInput(t *testing.T) {
	typ := reminders.CatalogType{ID: "t", Stages: []string{"due"}}
	var items []reminders.StoredItem
	for index := 0; index < 20; index++ {
		at := filterNow.Add(-time.Duration(index/4+1) * time.Hour) // ties of four
		items = append(items, newItem(fmt.Sprintf("k%02d", index), "t", reminders.Stage{Name: "due", At: at}))
	}
	rand.New(rand.NewSource(1)).Shuffle(len(items), func(left, right int) { items[left], items[right] = items[right], items[left] })
	got := DigestItems(reminders.AppState{Items: items}, typ, "g1", "p", nil, nil, filterNow)
	if len(got) != 20 {
		t.Fatalf("len %d", len(got))
	}
	for index := 1; index < len(got); index++ {
		previous, _ := CurrentStage(got[index-1], filterNow)
		current, _ := CurrentStage(got[index], filterNow)
		if previous.At.After(current.At) || (previous.At.Equal(current.At) && got[index-1].Key >= got[index].Key) {
			t.Fatalf("order broken at %d: %s", index, itemKeys(got))
		}
	}
}

func staged(key string, offset time.Duration) reminders.StoredItem {
	return newItem(key, "t", reminders.Stage{Name: "due", At: filterNow.Add(offset)})
}

func TestCursorAfterTruncation(t *testing.T) {
	items := []reminders.StoredItem{
		staged("a", -5*time.Hour), staged("b", -4*time.Hour), staged("c", -3*time.Hour), staged("d", -2*time.Hour),
	}
	if got, warn := CursorAfterTruncation(items, 4, filterNow); !got.Equal(filterNow) || warn {
		t.Errorf("no drop: %v %v", got, warn)
	}
	if got, warn := CursorAfterTruncation(items, 2, filterNow); !got.Equal(filterNow.Add(-4*time.Hour)) || warn {
		t.Errorf("clean cut: %v %v", got, warn)
	}
	tied := []reminders.StoredItem{
		staged("a", -5*time.Hour), staged("b", -3*time.Hour), staged("c", -3*time.Hour), staged("d", -3*time.Hour),
	}
	if got, warn := CursorAfterTruncation(tied, 2, filterNow); !got.Equal(filterNow.Add(-5*time.Hour)) || warn {
		t.Errorf("tie across cut: %v %v", got, warn)
	}
	allTied := []reminders.StoredItem{staged("a", -3*time.Hour), staged("b", -3*time.Hour), staged("c", -3*time.Hour)}
	if got, warn := CursorAfterTruncation(allTied, 2, filterNow); !got.Equal(filterNow.Add(-3*time.Hour)) || !warn {
		t.Errorf("all tied: %v %v", got, warn)
	}
	for _, kept := range []int{0, 5} {
		if got, warn := CursorAfterTruncation(items, kept, filterNow); !got.Equal(filterNow) || warn {
			t.Errorf("precondition kept=%d: %v %v", kept, got, warn)
		}
	}
}

// Draining a backlog bigger than one body by repeated evaluation terminates.
func TestCursorDrainsBacklog(t *testing.T) {
	typ := reminders.CatalogType{
		ID: "t", Stages: []string{"due"},
		Templates: reminders.Templates{Title: "{count} due", Body: "{list}"},
	}
	var all []reminders.StoredItem
	for index := 0; index < 200; index++ {
		item := newItem(fmt.Sprintf("k%03d", index), "t", reminders.Stage{Name: "due", At: filterNow.Add(-time.Duration(index/3+1) * time.Minute)})
		item.Label = fmt.Sprintf("%0100d", index)
		all = append(all, item)
	}
	state := reminders.AppState{Items: all}
	window := filterNow.Add(-24 * time.Hour)
	seen := map[string]bool{}
	for round := 0; round < 100; round++ {
		items := DigestItems(state, typ, "g1", "p", nil, &window, filterNow)
		if len(items) == 0 {
			break
		}
		_, _, kept, err := ComposeDigest(typ, "G", items)
		if err != nil || kept < 1 {
			t.Fatalf("compose: %v kept %d", err, kept)
		}
		for _, item := range items[:kept] {
			seen[item.Key] = true
		}
		cursor, _ := CursorAfterTruncation(items, kept, filterNow)
		if !cursor.After(window) {
			t.Fatalf("cursor did not advance: %v <= %v", cursor, window)
		}
		window = cursor
	}
	if len(seen) != 200 {
		t.Fatalf("listed %d of 200", len(seen))
	}
}
