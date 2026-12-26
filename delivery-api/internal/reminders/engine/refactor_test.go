package engine

import (
	"context"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
)

func TestDigestClaimHasNoItemKeyAndKeepsDigestTuple(t *testing.T) {
	fix := newFixture(t)
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)},
		[]itemSpec{{key: "i1", typeID: "st", at: hourAgo()}}, []reminders.Preference{optedIn(hashAlice)})
	fix.tick()

	target := reminders.Target{Kind: reminders.TargetPerson, Ref: hashAlice}
	tuple := DigestTuple(testApp, target, testGroup, "st", testNow.Format(localDateLayout))
	row := fix.wantFireTuple(testApp, tuple, reminders.StatusSent, "")
	if row.Key.ItemKey != "" || row.PeriodKey != PeriodKey(tuple) || row.PeriodTuple != tuple {
		t.Fatalf("row = %+v", row)
	}
	// Every digest type of the catalog claims a row for today and yesterday.
	if got := fix.countFires(testApp); got != 8 {
		t.Fatalf("countFires = %d, want 8", got)
	}
	if got := fix.countFires("other_app"); got != 0 {
		t.Fatalf("countFires(other_app) = %d, want 0", got)
	}
}

func TestPingFixtureCatalogAndRepush(t *testing.T) {
	fix := newFixture(t)
	fix.putCatalog(testApp, pingCatalogDoc)
	pref := withItemOverride(withTypeOverride(withWeekday(withSlot(withZone(optedIn(hashAlice), "UTC"), 480), 3),
		reminders.PreferenceType{TypeID: "p_daily", Cadence: reminders.CatalogEveryDaily}),
		reminders.PreferenceItem{ItemKey: "i1", Muted: true})
	spec := itemSpec{key: "i1", typeID: "p_daily", url: "https://x.test/i1", stages: stagesAt("overdue", hourAgo())}
	fix.batch(testApp, []reminders.Group{group(testGroup, hashAlice)}, []itemSpec{spec}, []reminders.Preference{pref})

	first, err := fix.store.GetItem(context.Background(), testApp, "i1")
	if err != nil {
		t.Fatalf("get item: %v", err)
	}
	spec.stages = stagesAt("overdue", hourAgo().Add(-time.Hour))
	fix.repush(testApp, spec)
	second, err := fix.store.GetItem(context.Background(), testApp, "i1")
	if err != nil {
		t.Fatalf("get item: %v", err)
	}
	if second.StageEpoch <= first.StageEpoch || second.URL != spec.url {
		t.Fatalf("epoch %d -> %d, url %q", first.StageEpoch, second.StageEpoch, second.URL)
	}
	stored, err := fix.store.GetPreference(context.Background(), testApp, hashAlice)
	if err != nil {
		t.Fatalf("get preference: %v", err)
	}
	if stored.Weekday == nil || *stored.Weekday != 3 || stored.SlotMinute == nil || *stored.SlotMinute != 480 ||
		stored.TimeZone != "UTC" || len(stored.Types) != 1 || stored.Types[0].Cadence != reminders.CatalogEveryDaily ||
		len(stored.Items) != 1 || !stored.Items[0].Muted {
		t.Fatalf("stored preference = %+v", stored)
	}
}

func TestSortCandidatesOrder(t *testing.T) {
	at := testNow
	build := func(person, typeID, itemKey, groupKey string) candidate {
		return candidate{
			slot: Slot{At: at}, personHash: person, itemKey: itemKey,
			typ: reminders.CatalogType{ID: typeID}, group: reminders.Group{Key: groupKey},
		}
	}
	list := []candidate{
		build("b", "t1", "", "g1"),
		build("a", "t2", "", "g1"),
		build("a", "t1", "k2", "g1"),
		build("a", "t1", "k1", "g2"),
		build("a", "t1", "k1", "g1"),
		build("a", "t1", "", "g1"),
	}
	sortCandidates(list)
	want := [][4]string{
		{"a", "t1", "", "g1"}, {"a", "t1", "k1", "g1"}, {"a", "t1", "k1", "g2"},
		{"a", "t1", "k2", "g1"}, {"a", "t2", "", "g1"}, {"b", "t1", "", "g1"},
	}
	for index, cand := range list {
		got := [4]string{cand.personHash, cand.typ.ID, cand.itemKey, cand.group.Key}
		if got != want[index] {
			t.Fatalf("position %d = %v, want %v", index, got, want[index])
		}
	}
}
