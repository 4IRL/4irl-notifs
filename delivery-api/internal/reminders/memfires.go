package reminders

import (
	"cmp"
	"context"
	"slices"
	"time"
)

// sortedFires orders fires by (slot_at, id), the Postgres read order.
func sortedFires(fires []Fire) []Fire {
	slices.SortFunc(fires, func(left, right Fire) int {
		return cmp.Or(left.SlotAt.Compare(right.SlotAt), cmp.Compare(left.ID, right.ID))
	})
	return fires
}

// FiresByPeriodKeys implements Store.
func (store *MemStore) FiresByPeriodKeys(_ context.Context, appID string, periodKeys []string) (map[string]Fire, error) {
	byKey := map[string]Fire{}
	store.mutex.Lock()
	defer store.mutex.Unlock()
	for _, periodKey := range periodKeys {
		if fireID, found := store.firesByPeriod[periodMapKey(appID, periodKey)]; found {
			byKey[periodKey] = *store.fires[fireID]
		}
	}
	return byKey, nil
}

// ListUTCKeyedFires implements Store.
func (store *MemStore) ListUTCKeyedFires(_ context.Context, appID string, since time.Time) ([]Fire, error) {
	since = normalizeTime(since)
	store.mutex.Lock()
	defer store.mutex.Unlock()
	fires := []Fire{}
	for _, fire := range store.fires {
		if fire.Key.AppID == appID && fire.Status == StatusFailed && fire.UTCKeyed && !fire.SlotAt.Before(since) {
			fires = append(fires, *fire)
		}
	}
	return sortedFires(fires), nil
}

// ListAgedOpenFires implements Store.
func (store *MemStore) ListAgedOpenFires(_ context.Context, appID string, slotBefore, claimedBefore time.Time,
	after AgedCursor, limit int) ([]Fire, error) {
	slotBefore = normalizeTime(slotBefore)
	claimedBefore = normalizeTime(claimedBefore)
	store.mutex.Lock()
	defer store.mutex.Unlock()
	fires := []Fire{}
	for _, fire := range store.fires {
		if fire.Key.AppID != appID || !fire.SlotAt.Before(slotBefore) || !agedAfter(*fire, after) {
			continue
		}
		open := fire.Status == StatusFailed ||
			(fire.Status == StatusClaimed && fire.ClaimedAt.Before(claimedBefore))
		if open {
			fires = append(fires, *fire)
		}
	}
	fires = sortedFires(fires)
	if limit < 0 {
		limit = 0
	}
	if len(fires) > limit {
		fires = fires[:limit]
	}
	return fires, nil
}

// ListFires implements Store.
func (store *MemStore) ListFires(_ context.Context, appID string, query FireQuery) ([]Fire, error) {
	store.mutex.Lock()
	defer store.mutex.Unlock()
	matched := []Fire{}
	for _, fire := range store.fires {
		if fire.Key.AppID != appID {
			continue
		}
		if query.Reason != "" && fire.Reason != query.Reason {
			continue
		}
		if query.PersonHash != "" &&
			(fire.Key.Target.Kind != TargetPerson || fire.Key.Target.Ref != query.PersonHash) {
			continue
		}
		if query.Before != nil && !firesBefore(*fire, *query.Before) {
			continue
		}
		matched = append(matched, *fire)
	}
	slices.SortFunc(matched, func(left, right Fire) int {
		return cmp.Or(right.CreatedAt.Compare(left.CreatedAt), cmp.Compare(right.ID, left.ID))
	})
	if query.Limit < 0 {
		query.Limit = 0
	}
	if len(matched) > query.Limit {
		matched = matched[:query.Limit]
	}
	return matched, nil
}

// firesBefore reports whether fire sorts strictly before position in the
// newest-first (created_at, id) order.
func firesBefore(fire Fire, position FirePosition) bool {
	createdAt := normalizeTime(position.CreatedAt)
	if fire.CreatedAt.Before(createdAt) {
		return true
	}
	return fire.CreatedAt.Equal(createdAt) && fire.ID < position.ID
}

// CountTickSends implements Store.
func (store *MemStore) CountTickSends(_ context.Context, appID string, since time.Time) (int, error) {
	since = normalizeTime(since)
	store.mutex.Lock()
	defer store.mutex.Unlock()
	count := 0
	for _, fire := range store.fires {
		if fire.Key.AppID == appID && !fire.ClaimedAt.Before(since) &&
			(fire.Status == StatusClaimed || fire.Status == StatusSent) {
			count++
		}
	}
	return count, nil
}

// CountSentFallbacks implements Store.
func (store *MemStore) CountSentFallbacks(_ context.Context, appID string, since time.Time) (map[string]int, error) {
	since = normalizeTime(since)
	store.mutex.Lock()
	defer store.mutex.Unlock()
	counts := map[string]int{}
	for _, fire := range store.fires {
		if fire.Key.AppID == appID && fire.Key.Target.Kind == TargetPerson &&
			fire.Outcome == OutcomeSentFallback && !fire.ClaimedAt.Before(since) {
			counts[fire.Key.Target.Ref]++
		}
	}
	return counts, nil
}

// RekeyUTCFire implements Store.
func (store *MemStore) RekeyUTCFire(_ context.Context, rekey FireRekey, _ time.Time) (RekeyOutcome, error) {
	if err := validateRekey(rekey); err != nil {
		return 0, err
	}
	store.mutex.Lock()
	defer store.mutex.Unlock()
	fire, found := store.fires[rekey.ID]
	if !found || fire.Status != StatusFailed || !fire.UTCKeyed || fire.PeriodKey != rekey.OldPeriodKey {
		return RekeyGone, nil
	}
	appID := fire.Key.AppID
	if _, exists := store.firesByPeriod[periodMapKey(appID, rekey.NewPeriodKey)]; exists {
		delete(store.firesByPeriod, periodMapKey(appID, fire.PeriodKey))
		delete(store.fires, fire.ID)
		return RekeyMerged, nil
	}
	delete(store.firesByPeriod, periodMapKey(appID, fire.PeriodKey))
	fire.PeriodKey = rekey.NewPeriodKey
	fire.PeriodTuple = rekey.NewPeriodTuple
	fire.Zone = rekey.Zone
	fire.UTCKeyed = false
	store.firesByPeriod[periodMapKey(appID, fire.PeriodKey)] = fire.ID
	return RekeyRewritten, nil
}
