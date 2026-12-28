package reminders

import (
	"cmp"
	"context"
	"fmt"
	"slices"
	"time"
)

// PurgeExpiredItems implements Store. Stages and audience live inside the item,
// so deleting it removes them too.
func (store *MemStore) PurgeExpiredItems(ctx context.Context, now time.Time) (int64, error) {
	now = normalizeTime(now)
	type itemRef struct{ appID, itemKey string }
	return purgeInBatches(ctx, store, "purge expired reminder items",
		func() []itemRef {
			refs := []itemRef{}
			for appID, items := range store.items {
				for itemKey, stored := range items {
					if !stored.ExpiresAt.After(now) {
						refs = append(refs, itemRef{appID, itemKey})
					}
				}
			}
			slices.SortFunc(refs, func(left, right itemRef) int {
				return cmp.Or(cmp.Compare(left.appID, right.appID), cmp.Compare(left.itemKey, right.itemKey))
			})
			return refs
		},
		func(ref itemRef) { delete(store.items[ref.appID], ref.itemKey) })
}

// PurgeAgedFires implements Store: rows with created_at < cutoff that are neither
// the latest row of their key nor the latest sent row of it.
func (store *MemStore) PurgeAgedFires(ctx context.Context, cutoff time.Time) (int64, error) {
	cutoff = normalizeTime(cutoff)
	return purgeInBatches(ctx, store, "purge aged reminder fires",
		func() []int64 {
			latest := map[FireKey]*Fire{}
			latestSent := map[FireKey]*Fire{}
			for _, fire := range store.fires {
				if current, found := latest[fire.Key]; !found || fireNewer(fire, current) {
					latest[fire.Key] = fire
				}
				if fire.Status != StatusSent {
					continue
				}
				if current, found := latestSent[fire.Key]; !found || fireNewer(fire, current) {
					latestSent[fire.Key] = fire
				}
			}
			candidates := []*Fire{}
			for _, fire := range store.fires {
				if fire.CreatedAt.Before(cutoff) && latest[fire.Key] != fire && latestSent[fire.Key] != fire {
					candidates = append(candidates, fire)
				}
			}
			slices.SortFunc(candidates, func(left, right *Fire) int {
				return cmp.Or(left.CreatedAt.Compare(right.CreatedAt), cmp.Compare(left.ID, right.ID))
			})
			ids := make([]int64, len(candidates))
			for index, fire := range candidates {
				ids[index] = fire.ID
			}
			return ids
		},
		func(fireID int64) {
			if fire, found := store.fires[fireID]; found {
				delete(store.firesByPeriod, periodMapKey(fire.Key.AppID, fire.PeriodKey))
				delete(store.fires, fireID)
			}
		})
}

// fireNewer reports whether candidate sorts after current by (created_at, id).
func fireNewer(candidate, current *Fire) bool {
	return cmp.Or(candidate.CreatedAt.Compare(current.CreatedAt), cmp.Compare(candidate.ID, current.ID)) > 0
}

// purgeInBatches mirrors the Postgres batching: candidates are selected once
// under the lock, then removed purgeBatchSize at a time with a ctx check before
// each batch, for at most maxPurgeBatches batches.
func purgeInBatches[T any](ctx context.Context, store *MemStore, operation string,
	candidates func() []T, remove func(T)) (int64, error) {
	store.mutex.Lock()
	defer store.mutex.Unlock()
	pending := candidates()
	var total int64
	for range maxPurgeBatches {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return total, fmt.Errorf("%s: %w", operation, ctxErr)
		}
		take := min(purgeBatchSize, len(pending))
		for _, candidate := range pending[:take] {
			remove(candidate)
		}
		pending = pending[take:]
		total += int64(take)
		if take < purgeBatchSize {
			return total, nil
		}
	}
	return total, nil
}
