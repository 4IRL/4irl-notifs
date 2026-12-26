package engine

import (
	"context"
	"sync"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
)

// pingCatalogDoc is a second catalog: four ping types (one per cadence, plus a
// type that is off by default) and one lookahead type. Ping templates use the
// ping placeholder set ({group}, {label} and the stage names).
const pingCatalogDoc = `{"version":1,"slot_minutes":15,"types":[
{"id":"p_once","kind":"ping","stages":["overdue"],"defaults":{"enabled":true,"cadence":{"every":"once"}},"templates":{"title":"{label} overdue","body":"{label} in {group} since {overdue}"}},
{"id":"p_daily","kind":"ping","stages":["overdue"],"defaults":{"enabled":true,"cadence":{"every":"daily"}},"templates":{"title":"{label} overdue","body":"{label} in {group} since {overdue}"}},
{"id":"p_n3","kind":"ping","stages":["overdue"],"defaults":{"enabled":true,"cadence":{"every":"every_n_days","days":3}},"templates":{"title":"{label} overdue","body":"{label} in {group} since {overdue}"}},
{"id":"p_weekly","kind":"ping","stages":["overdue"],"defaults":{"enabled":true,"cadence":{"every":"weekly"}},"templates":{"title":"{label} overdue","body":"{label} in {group} since {overdue}"}},
{"id":"p_off","kind":"ping","stages":["overdue"],"defaults":{"enabled":false,"cadence":{"every":"once"}},"templates":{"title":"{label} overdue","body":"{label} in {group} since {overdue}"}},
{"id":"la","kind":"lookahead","stages":["overdue"],"lookahead_days":7,"defaults":{"enabled":true},"templates":{"title":"{count} coming up in {group}","body":"{list}{more}"}}]}`

// claimRecorder wraps a store and remembers the period key of every claim won,
// per app, so a test can count ledger rows without a store read method.
type claimRecorder struct {
	reminders.Store
	mutex sync.Mutex
	keys  map[string]map[string]bool
}

func (recorder *claimRecorder) ClaimFire(ctx context.Context, claim reminders.FireClaim, now time.Time) (reminders.ClaimResult, error) {
	result, err := recorder.Store.ClaimFire(ctx, claim, now)
	if err == nil && result.Won() {
		recorder.mutex.Lock()
		if recorder.keys[claim.Key.AppID] == nil {
			recorder.keys[claim.Key.AppID] = map[string]bool{}
		}
		recorder.keys[claim.Key.AppID][claim.PeriodKey] = true
		recorder.mutex.Unlock()
	}
	return result, err
}

// countFires is the number of distinct period keys an app has won a claim for
// through this fixture's store (one per ledger row it created).
func (fix *fixture) countFires(appID string) int {
	fix.recorder.mutex.Lock()
	defer fix.recorder.mutex.Unlock()
	return len(fix.recorder.keys[appID])
}

// stagesAt builds a stage list: the first stage, then any more.
func stagesAt(name string, at time.Time, more ...reminders.Stage) []reminders.Stage {
	return append([]reminders.Stage{{Name: name, At: at}}, more...)
}

// repush upserts one item again (for example with a changed stage instant,
// which bumps its stage_epoch) without touching groups or preferences.
func (fix *fixture) repush(appID string, spec itemSpec) {
	fix.t.Helper()
	fix.batch(appID, nil, []itemSpec{spec}, nil)
}

// fireByTuple reads the ledger row stored under a period tuple.
func (fix *fixture) fireByTuple(appID, tuple string) (reminders.Fire, bool) {
	fix.t.Helper()
	key := PeriodKey(tuple)
	rows, err := fix.store.FiresByPeriodKeys(context.Background(), appID, []string{key})
	if err != nil {
		fix.t.Fatalf("fires: %v", err)
	}
	row, ok := rows[key]
	return row, ok
}

// wantFireTuple fails unless the tuple's row exists with the status and reason.
func (fix *fixture) wantFireTuple(appID, tuple string, status reminders.Status, reason reminders.Reason) reminders.Fire {
	fix.t.Helper()
	row, ok := fix.fireByTuple(appID, tuple)
	if !ok {
		fix.t.Fatalf("no row for tuple %q", tuple)
	}
	if row.Status != status || row.Reason != reason {
		fix.t.Fatalf("row %q = %s/%s, want %s/%s", tuple, row.Status, row.Reason, status, reason)
	}
	return row
}

// Preference builders. Each returns a copy, so a base preference is reusable.

func withWeekday(pref reminders.Preference, weekday int) reminders.Preference {
	pref.Weekday = &weekday
	return pref
}

func withSlot(pref reminders.Preference, minute int) reminders.Preference {
	pref.SlotMinute = &minute
	return pref
}

func withZone(pref reminders.Preference, zone string) reminders.Preference {
	pref.TimeZone = zone
	return pref
}

func withTypeOverride(pref reminders.Preference, override reminders.PreferenceType) reminders.Preference {
	pref.Types = append(append([]reminders.PreferenceType{}, pref.Types...), override)
	return pref
}

func withItemOverride(pref reminders.Preference, override reminders.PreferenceItem) reminders.Preference {
	pref.Items = append(append([]reminders.PreferenceItem{}, pref.Items...), override)
	return pref
}
