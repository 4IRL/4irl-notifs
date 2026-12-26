package reminders

import (
	"fmt"
	"sync"
	"testing"
	"time"
)

// groupTimes reads a group's created_at/updated_at for the contract suite.
func (store *MemStore) groupTimes(appID, groupKey string) (time.Time, time.Time, error) {
	store.mutex.Lock()
	defer store.mutex.Unlock()
	stored, found := store.groups[appID][groupKey]
	if !found {
		return time.Time{}, time.Time{}, ErrGroupNotFound
	}
	return stored.createdAt, stored.updatedAt, nil
}

// setAppSettings is the contract suite's hook for the settings write path,
// which a later phase owns.
func (store *MemStore) setAppSettings(appID string, settings AppSettings) {
	store.mutex.Lock()
	defer store.mutex.Unlock()
	settings.SendCapOverride = copyPointer(settings.SendCapOverride)
	store.settings[appID] = settings
}

// itemTimes reads an item's created_at/updated_at for the contract suite.
func (store *MemStore) itemTimes(appID, itemKey string) (time.Time, time.Time, error) {
	store.mutex.Lock()
	defer store.mutex.Unlock()
	stored, found := store.items[appID][itemKey]
	if !found {
		return time.Time{}, time.Time{}, ErrItemNotFound
	}
	return stored.CreatedAt, stored.UpdatedAt, nil
}

// preferenceUpdatedAt reads a preference's updated_at for the contract suite.
func (store *MemStore) preferenceUpdatedAt(appID, personHash string) (time.Time, error) {
	store.mutex.Lock()
	defer store.mutex.Unlock()
	stored, found := store.preferences[appID][personHash]
	if !found {
		return time.Time{}, ErrPreferenceNotFound
	}
	return stored.updatedAt, nil
}

// rowSnapshotID reads a row's raw snapshot stamp for the contract suite (empty
// means unstamped); found is false for a missing row.
func (store *MemStore) rowSnapshotID(appID, kind, key string) (string, bool, error) {
	store.mutex.Lock()
	defer store.mutex.Unlock()
	switch kind {
	case "group":
		stored, found := store.groups[appID][key]
		if !found {
			return "", false, nil
		}
		return stored.snapshotID, true, nil
	case "item":
		stored, found := store.items[appID][key]
		if !found {
			return "", false, nil
		}
		return stored.snapshotID, true, nil
	case "preference":
		stored, found := store.preferences[appID][key]
		if !found {
			return "", false, nil
		}
		return stored.snapshotID, true, nil
	}
	return "", false, fmt.Errorf("unknown row kind %q", kind)
}

func TestMemStoreDeepCopies(testInstance *testing.T) {
	store := NewMemStore()
	destination := int64(7)
	store.AddAppDestination(contractApp, destination)
	members := []string{testHash(1), testHash(2)}
	enabled := []string{"a", "b"}
	group := Group{Key: "g", Label: "G", Members: members, Destinations: []GroupDestination{{DestinationID: destination, EnabledTypes: enabled}}}
	mustNoError(testInstance, store.UpsertGroups(contractCtx, contractApp, []Group{group}, contractNow), "upsert group")
	audience := []string{testHash(1)}
	stages := []Stage{{Name: "s", At: contractNow}}
	item := itemWith("i", "g", func(item *Item) { item.Audience = audience; item.Stages = stages })
	mustNoError(testInstance, store.UpsertItems(contractCtx, contractApp, []Item{item}, contractNow), "upsert item")

	// Mutating the inputs after the write must not reach the store.
	members[0] = "mutated"
	enabled[0] = "mutated"
	audience[0] = "mutated"
	stages[0].Name = "mutated"

	// Mutating what a read returns must not reach the store either.
	gotGroup, err := store.GetGroup(contractCtx, contractApp, "g")
	mustNoError(testInstance, err, "get group")
	gotGroup.Members[0] = "mutated"
	gotGroup.Destinations[0].EnabledTypes[0] = "mutated"
	gotGroup.Destinations[0].SlotMinute = 99
	gotItem, err := store.GetItem(contractCtx, contractApp, "i")
	mustNoError(testInstance, err, "get item")
	gotItem.Audience[0] = "mutated"
	gotItem.Stages[0].Name = "mutated"

	again, err := store.GetGroup(contractCtx, contractApp, "g")
	mustNoError(testInstance, err, "re-get group")
	if again.Destinations[0].EnabledTypes[0] != "a" || again.Destinations[0].SlotMinute != 0 {
		testInstance.Fatalf("store state was aliased: %+v", again)
	}
	for _, member := range again.Members {
		if member == "mutated" {
			testInstance.Fatalf("members aliased: %v", again.Members)
		}
	}
	againItem, err := store.GetItem(contractCtx, contractApp, "i")
	mustNoError(testInstance, err, "re-get item")
	if againItem.Audience[0] != testHash(1) || againItem.Stages[0].Name != "s" {
		testInstance.Fatalf("item state was aliased: %+v", againItem)
	}
}

func TestMemStoreConcurrentClaims(testInstance *testing.T) {
	store := NewMemStore()
	claim := claimFor(personKey(contractApp, "g", ""), 1)
	const workers = 16
	outcomes := make(chan ClaimOutcome, workers)
	var group sync.WaitGroup
	for range workers {
		group.Add(1)
		go func() {
			defer group.Done()
			result, err := store.ClaimFire(contractCtx, claim, contractNow)
			if err != nil {
				testInstance.Errorf("claim: %v", err)
				return
			}
			outcomes <- result.Outcome
		}()
	}
	group.Wait()
	close(outcomes)
	counts := map[ClaimOutcome]int{}
	for outcome := range outcomes {
		counts[outcome]++
	}
	if counts[ClaimNew] != 1 || counts[ClaimHeld] != workers-1 {
		testInstance.Fatalf("outcomes = %v, want 1 new and %d held", counts, workers-1)
	}
}

func TestMemStoreContract(testInstance *testing.T) {
	RunStoreContract(testInstance, func(*testing.T) Harness {
		store := NewMemStore()
		var next int64 = 100
		return Harness{
			Store:               store,
			GroupTimes:          store.groupTimes,
			PreferenceUpdatedAt: store.preferenceUpdatedAt,
			ItemTimes:           store.itemTimes,
			RowSnapshotID:       store.rowSnapshotID,
			SeedAppSettings: func(appID string, settings AppSettings) error {
				store.setAppSettings(appID, settings)
				return nil
			},
			SeedAppDestination: func(appID string) int64 {
				next++
				store.AddAppDestination(appID, next)
				return next
			},
		}
	})
}
