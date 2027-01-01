package reminders

import (
	"context"
	"maps"
	"slices"
	"sync"
	"time"
)

// MemStore is an in-memory Store for tests. It mirrors the Postgres store's
// semantics (all-or-nothing upserts, cascades, the stage-epoch and updated_at
// rules, claim/complete/reclaim, the cursor GREATEST, microsecond UTC instants)
// and returns deep copies. It is safe for concurrent use.
type MemStore struct {
	mutex sync.Mutex

	appDestinations map[string]map[int64]struct{}
	groups          map[string]map[string]*storedGroup
	items           map[string]map[string]*StoredItem
	fires           map[int64]*Fire
	firesByPeriod   map[string]int64
	cursors         map[CursorKey]DigestCursor
	catalogs        map[string]StoredCatalog
	preferences     map[string]map[string]*storedPreference
	snapshots       map[string]map[string]Snapshot
	settings        map[string]AppSettings
	nextFireID      int64
}

type storedPreference struct {
	preference Preference
	updatedAt  time.Time
	snapshotID string
}

type storedGroup struct {
	group      Group
	createdAt  time.Time
	updatedAt  time.Time
	snapshotID string
}

var _ Store = (*MemStore)(nil)

// NewMemStore returns an empty MemStore.
func NewMemStore() *MemStore {
	return &MemStore{
		appDestinations: map[string]map[int64]struct{}{},
		groups:          map[string]map[string]*storedGroup{},
		items:           map[string]map[string]*StoredItem{},
		fires:           map[int64]*Fire{},
		firesByPeriod:   map[string]int64{},
		cursors:         map[CursorKey]DigestCursor{},
		catalogs:        map[string]StoredCatalog{},
		preferences:     map[string]map[string]*storedPreference{},
		snapshots:       map[string]map[string]Snapshot{},
		settings:        map[string]AppSettings{},
		nextFireID:      1,
	}
}

// AddAppDestination records that destinationID is owned by appID, so a group
// of that app may reference it (the fake's stand-in for the destinations table).
func (store *MemStore) AddAppDestination(appID string, destinationID int64) {
	store.mutex.Lock()
	defer store.mutex.Unlock()
	if store.appDestinations[appID] == nil {
		store.appDestinations[appID] = map[int64]struct{}{}
	}
	store.appDestinations[appID][destinationID] = struct{}{}
}

// canonicalGroup returns a deep copy with sorted, non-nil collections.
func canonicalGroup(group Group) Group {
	canonical := group
	canonical.Members = sortedStrings(group.Members)
	canonical.Destinations = make([]GroupDestination, len(group.Destinations))
	for index, destination := range group.Destinations {
		canonical.Destinations[index] = GroupDestination{
			DestinationID: destination.DestinationID,
			SlotMinute:    destination.SlotMinute,
			EnabledTypes:  sortedStrings(destination.EnabledTypes),
		}
	}
	slices.SortFunc(canonical.Destinations, func(left, right GroupDestination) int {
		switch {
		case left.DestinationID < right.DestinationID:
			return -1
		case left.DestinationID > right.DestinationID:
			return 1
		}
		return 0
	})
	return canonical
}

func sortedStrings(values []string) []string {
	sorted := append([]string{}, values...)
	slices.Sort(sorted)
	return sorted
}

func canonicalItem(item Item) Item {
	canonical := item
	canonical.Audience = sortedStrings(item.Audience)
	canonical.Stages = make([]Stage, len(item.Stages))
	for index, stage := range item.Stages {
		canonical.Stages[index] = Stage{Name: stage.Name, At: normalizeTime(stage.At)}
	}
	canonical.ExpiresAt = normalizeTime(item.ExpiresAt)
	return canonical
}

func copyItem(stored StoredItem) StoredItem {
	copied := stored
	copied.Item = canonicalItem(stored.Item)
	copied.snapshotID = ""
	return copied
}

func groupsEqual(left, right Group) bool {
	return left.Label == right.Label && left.TimeZone == right.TimeZone && left.URL == right.URL &&
		slices.Equal(left.Members, right.Members) &&
		slices.EqualFunc(left.Destinations, right.Destinations, func(leftDest, rightDest GroupDestination) bool {
			return leftDest.DestinationID == rightDest.DestinationID && leftDest.SlotMinute == rightDest.SlotMinute &&
				slices.Equal(leftDest.EnabledTypes, rightDest.EnabledTypes)
		})
}

func stageInstants(stages []Stage) map[string]time.Time {
	instants := make(map[string]time.Time, len(stages))
	for _, stage := range stages {
		instants[stage.Name] = stage.At
	}
	return instants
}

// UpsertGroups implements Store.
func (store *MemStore) UpsertGroups(_ context.Context, appID string, groups []Group, now time.Time) error {
	if err := validateGroups(appID, groups); err != nil {
		return err
	}
	now = normalizeTime(now)
	store.mutex.Lock()
	defer store.mutex.Unlock()
	for _, group := range groups {
		for _, destination := range group.Destinations {
			if _, owned := store.appDestinations[appID][destination.DestinationID]; !owned {
				return ErrUnknownDestination
			}
		}
	}
	for _, group := range groups {
		store.putGroupLocked(appID, group, now)
	}
	return nil
}

// putGroupLocked writes one already-validated group; the caller holds the mutex.
func (store *MemStore) putGroupLocked(appID string, group Group, now time.Time) {
	if store.groups[appID] == nil {
		store.groups[appID] = map[string]*storedGroup{}
	}
	incoming := canonicalGroup(group)
	existing, found := store.groups[appID][group.Key]
	switch {
	case !found:
		store.groups[appID][group.Key] = &storedGroup{group: incoming, createdAt: now, updatedAt: now}
	case groupsEqual(existing.group, incoming):
		existing.group = incoming
	default:
		existing.group = incoming
		existing.updatedAt = now
	}
}

// putItemLocked writes one already-validated item whose group exists; the
// caller holds the mutex.
func (store *MemStore) putItemLocked(appID string, item Item, now time.Time) {
	if store.items[appID] == nil {
		store.items[appID] = map[string]*StoredItem{}
	}
	incoming := canonicalItem(item)
	existing, found := store.items[appID][item.Key]
	if !found {
		store.items[appID][item.Key] = &StoredItem{Item: incoming, StageEpoch: 0, CreatedAt: now, UpdatedAt: now}
		return
	}
	epoch, different := compareItems(existing.Item, incoming)
	existing.StageEpoch += epoch
	existing.Item = incoming
	if different {
		existing.UpdatedAt = now
	}
}

// DeleteGroups implements Store.
func (store *MemStore) DeleteGroups(_ context.Context, appID string, groupKeys []string) (int, error) {
	if err := validateAppID(appID); err != nil {
		return 0, err
	}
	store.mutex.Lock()
	defer store.mutex.Unlock()
	deleted := 0
	for _, groupKey := range slices.Compact(slices.Sorted(slices.Values(groupKeys))) {
		if _, found := store.groups[appID][groupKey]; !found {
			continue
		}
		delete(store.groups[appID], groupKey)
		deleted++
		for itemKey, item := range store.items[appID] {
			if item.GroupKey == groupKey {
				delete(store.items[appID], itemKey)
			}
		}
	}
	return deleted, nil
}

// GetGroup implements Store.
func (store *MemStore) GetGroup(_ context.Context, appID, groupKey string) (Group, error) {
	store.mutex.Lock()
	defer store.mutex.Unlock()
	stored, found := store.groups[appID][groupKey]
	if !found {
		return Group{}, ErrGroupNotFound
	}
	return canonicalGroup(stored.group), nil
}

// UpsertItems implements Store.
func (store *MemStore) UpsertItems(_ context.Context, appID string, items []Item, now time.Time) error {
	if err := validateItems(appID, items); err != nil {
		return err
	}
	now = normalizeTime(now)
	store.mutex.Lock()
	defer store.mutex.Unlock()
	for _, item := range items {
		if _, found := store.groups[appID][item.GroupKey]; !found {
			return ErrUnknownGroup
		}
	}
	for _, item := range items {
		store.putItemLocked(appID, item, now)
	}
	return nil
}

// compareItems returns the stage-epoch increment (0 or 1) and whether the item
// really differs. expires_at, stage order and snapshot_id do not count.
func compareItems(stored, incoming Item) (int, bool) {
	storedStages := stageInstants(stored.Stages)
	incomingStages := stageInstants(incoming.Stages)
	epoch := 0
	for name, storedAt := range storedStages {
		if incomingAt, both := incomingStages[name]; both && !incomingAt.Equal(storedAt) {
			epoch = 1
		}
	}
	different := epoch == 1 || !maps.EqualFunc(storedStages, incomingStages, time.Time.Equal) ||
		stored.GroupKey != incoming.GroupKey || stored.TypeID != incoming.TypeID ||
		stored.Label != incoming.Label || stored.URL != incoming.URL ||
		stored.ActorPersonHash != incoming.ActorPersonHash ||
		!slices.Equal(stored.Audience, incoming.Audience)
	return epoch, different
}

// DeleteItems implements Store.
func (store *MemStore) DeleteItems(_ context.Context, appID string, itemKeys []string) (int, error) {
	if err := validateAppID(appID); err != nil {
		return 0, err
	}
	store.mutex.Lock()
	defer store.mutex.Unlock()
	deleted := 0
	for _, itemKey := range slices.Compact(slices.Sorted(slices.Values(itemKeys))) {
		if _, found := store.items[appID][itemKey]; found {
			delete(store.items[appID], itemKey)
			deleted++
		}
	}
	return deleted, nil
}

// GetItem implements Store.
func (store *MemStore) GetItem(_ context.Context, appID, itemKey string) (StoredItem, error) {
	store.mutex.Lock()
	defer store.mutex.Unlock()
	stored, found := store.items[appID][itemKey]
	if !found {
		return StoredItem{}, ErrItemNotFound
	}
	return copyItem(*stored), nil
}

func periodMapKey(appID, periodKey string) string { return appID + "\x00" + periodKey }

// ClaimFire implements Store.
func (store *MemStore) ClaimFire(_ context.Context, claim FireClaim, now time.Time) (ClaimResult, error) {
	if err := validateClaim(claim); err != nil {
		return ClaimResult{}, err
	}
	now = normalizeTime(now)
	reclaimBefore := normalizeTime(claim.ReclaimBefore)
	store.mutex.Lock()
	defer store.mutex.Unlock()

	mapKey := periodMapKey(claim.Key.AppID, claim.PeriodKey)
	fireID, found := store.firesByPeriod[mapKey]
	if !found {
		fire := &Fire{
			ID: store.nextFireID, Key: claim.Key, PeriodKey: claim.PeriodKey, PeriodTuple: claim.PeriodTuple,
			Status: StatusClaimed, SlotAt: normalizeTime(claim.SlotAt), Zone: claim.Zone,
			UTCKeyed: claim.UTCKeyed, ClaimedAt: now, CreatedAt: now,
		}
		store.nextFireID++
		store.fires[fire.ID] = fire
		store.firesByPeriod[mapKey] = fire.ID
		return ClaimResult{Fire: *fire, Outcome: ClaimNew}, nil
	}
	fire := store.fires[fireID]
	if fire.Key != claim.Key {
		return ClaimResult{}, ErrPeriodKeyConflict
	}
	reclaimable := fire.Status == StatusFailed ||
		(fire.Status == StatusClaimed && fire.ClaimedAt.Before(reclaimBefore))
	switch {
	case reclaimable:
		fire.Status = StatusClaimed
		fire.Outcome = ""
		fire.Reason = ""
		fire.ClaimedAt = now
		fire.SlotAt = normalizeTime(claim.SlotAt)
		fire.Zone = claim.Zone
		fire.PeriodTuple = claim.PeriodTuple
		fire.UTCKeyed = claim.UTCKeyed
		return ClaimResult{Fire: *fire, Outcome: ClaimReclaimed}, nil
	case fire.Status == StatusClaimed:
		return ClaimResult{Fire: *fire, Outcome: ClaimHeld}, nil
	default:
		return ClaimResult{Fire: *fire, Outcome: ClaimClosed}, nil
	}
}

// CompleteFire implements Store.
func (store *MemStore) CompleteFire(_ context.Context, completion FireCompletion, now time.Time) (Fire, error) {
	if err := validateCompletion(completion); err != nil {
		return Fire{}, err
	}
	now = normalizeTime(now)
	store.mutex.Lock()
	defer store.mutex.Unlock()

	fire, found := store.fires[completion.ID]
	if !found {
		return Fire{}, ErrFireNotFound
	}
	if fire.Status != StatusClaimed || !fire.ClaimedAt.Equal(normalizeTime(completion.ClaimedAt)) {
		return Fire{}, ErrClaimLost
	}
	if completion.CursorAt != nil && (fire.Key.GroupKey == "" || fire.Key.ItemKey != "") {
		return Fire{}, invalid("cursor_at", "only a group-level fire (group key, no item key) may advance the cursor")
	}
	fire.Status = completion.Status
	fire.Outcome = completion.Outcome
	fire.Reason = completion.Reason
	if completion.Status == StatusFailed && completion.Reason == ReasonSendFailed {
		fire.Attempts++
	}
	if completion.CursorAt != nil {
		cursorAt := normalizeTime(*completion.CursorAt)
		key := CursorKey{AppID: fire.Key.AppID, Target: fire.Key.Target, GroupKey: fire.Key.GroupKey, TypeID: fire.Key.TypeID}
		cursor, exists := store.cursors[key]
		switch {
		case !exists:
			store.cursors[key] = DigestCursor{Key: key, LastDigestAt: cursorAt, CreatedAt: now}
		case cursorAt.After(cursor.LastDigestAt):
			cursor.LastDigestAt = cursorAt
			store.cursors[key] = cursor
		}
	}
	return *fire, nil
}

// LatestFires implements Store.
func (store *MemStore) LatestFires(_ context.Context, key FireKey) (LatestFires, error) {
	if err := validateFireKey(key); err != nil {
		return LatestFires{}, err
	}
	store.mutex.Lock()
	defer store.mutex.Unlock()
	var latest, latestSent *Fire
	newer := func(candidate, current *Fire) bool {
		if current == nil || candidate.CreatedAt.After(current.CreatedAt) {
			return true
		}
		return candidate.CreatedAt.Equal(current.CreatedAt) && candidate.ID > current.ID
	}
	for _, fire := range store.fires {
		if fire.Key != key {
			continue
		}
		if newer(fire, latest) {
			latest = fire
		}
		if fire.Status == StatusSent && newer(fire, latestSent) {
			latestSent = fire
		}
	}
	var result LatestFires
	if latest != nil {
		copied := *latest
		result.Latest = &copied
	}
	if latestSent != nil {
		copied := *latestSent
		result.LatestSent = &copied
	}
	return result, nil
}

// EnsureDigestCursor implements Store.
func (store *MemStore) EnsureDigestCursor(_ context.Context, key CursorKey, now time.Time) (DigestCursor, error) {
	if err := validateCursorKey(key); err != nil {
		return DigestCursor{}, err
	}
	now = normalizeTime(now)
	store.mutex.Lock()
	defer store.mutex.Unlock()
	cursor, found := store.cursors[key]
	if !found {
		cursor = DigestCursor{Key: key, LastDigestAt: now, CreatedAt: now}
		store.cursors[key] = cursor
	}
	return cursor, nil
}

// GetDigestCursor implements Store.
func (store *MemStore) GetDigestCursor(_ context.Context, key CursorKey) (DigestCursor, error) {
	if err := validateCursorKey(key); err != nil {
		return DigestCursor{}, err
	}
	store.mutex.Lock()
	defer store.mutex.Unlock()
	cursor, found := store.cursors[key]
	if !found {
		return DigestCursor{}, ErrCursorNotFound
	}
	return cursor, nil
}

// GetCatalog implements Store.
func (store *MemStore) GetCatalog(_ context.Context, appID string) (StoredCatalog, error) {
	store.mutex.Lock()
	defer store.mutex.Unlock()
	stored, found := store.catalogs[appID]
	if !found {
		return StoredCatalog{}, ErrCatalogNotFound
	}
	stored.Catalog = copyCatalog(stored.Catalog)
	return stored, nil
}

// PutCatalog implements Store.
func (store *MemStore) PutCatalog(_ context.Context, appID string, catalog Catalog, now time.Time) (StoredCatalog, error) {
	if err := validateCatalogPut(appID, catalog); err != nil {
		return StoredCatalog{}, err
	}
	now = normalizeTime(now)
	store.mutex.Lock()
	defer store.mutex.Unlock()
	stored, found := store.catalogs[appID]
	if !found {
		stored = StoredCatalog{Catalog: copyCatalog(catalog), CreatedAt: now, UpdatedAt: now}
	} else {
		same, err := catalogsEqual(stored.Catalog, catalog)
		if err != nil {
			return StoredCatalog{}, err
		}
		if !same {
			stored.Catalog = copyCatalog(catalog)
			stored.UpdatedAt = now
		}
	}
	store.catalogs[appID] = stored
	stored.Catalog = copyCatalog(stored.Catalog)
	return stored, nil
}
