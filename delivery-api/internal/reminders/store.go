package reminders

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/personhash"
)

// Store is the reminders storage contract. Every method that needs time takes
// now. Both stores normalise every stored instant to UTC truncated to the
// microsecond, and set created_at/updated_at from now (never a column default).
//
// Not yet present: admin-read and retention methods are absent on purpose; the
// phase that needs each extends this interface, PGStore and MemStore together
// with contract cases.
type Store interface {
	// ApplyBatch applies one mixed batch for an app in a single all-or-nothing
	// transaction, in this order: group upserts, item upserts, preference
	// upserts, item deletes, group deletes (cascading), preference deletes
	// (cascading). It first locks the app's catalog (none: ErrNoCatalog, nothing
	// written), then validates the whole batch against it (*ValidationError,
	// nothing written; an item naming a group missing after the group upserts is
	// ErrUnknownGroup, a destination the app does not own ErrUnknownDestination).
	// Items' expires_at is computed here (latest stage instant plus the type's
	// expires_after_seconds) and any caller value is ignored. Child rows of
	// groups, items and preferences are replaced wholesale; updated_at moves only
	// on a real difference. Counts are batch elements applied; Deleted counts
	// rows that existed (items removed only by a group cascade are not counted).
	//
	// A batch carrying a SnapshotID is a resync chunk. After the catalog lock
	// the id's shape is checked (*ValidationError, field snapshot_id), then the
	// snapshot's state (ErrSnapshotNotFound, ErrSnapshotCommitted,
	// ErrSnapshotExpired; nothing written), then the batch is validated (an item
	// whose group is not stamped with the same snapshot, in this chunk or an
	// earlier one, is a *ValidationError). Every upserted group, item and
	// preference is stamped with the id (a stamp never moves updated_at or
	// stage_epoch), and the cap counts cover only rows stamped with it. A batch
	// without a SnapshotID leaves existing stamps as they are and inserts new
	// rows unstamped.
	ApplyBatch(ctx context.Context, appID string, batch Batch, now time.Time) (BatchResult, error)

	// OpenSnapshot locks the app's catalog (none: ErrNoCatalog), purges the
	// app's snapshot rows whose expires_at <= now (the only purge), refuses with
	// ErrTooManySnapshots at MaxOpenSnapshots uncommitted unexpired snapshots,
	// and records snapshotID (32 lowercase hex, else *ValidationError) expiring
	// at now + SnapshotTTL.
	OpenSnapshot(ctx context.Context, appID, snapshotID string, now time.Time) (Snapshot, error)

	// CommitSnapshot locks the app's catalog (none: ErrNoCatalog). An unknown id
	// is ErrSnapshotNotFound, an already committed one ErrSnapshotCommitted
	// (checked before expiry), an uncommitted one with now >= expires_at
	// ErrSnapshotExpired (the row is kept); none of these delete anything. If an
	// item stamped with the id sits in a group not stamped with it, it returns
	// ErrSnapshotInconsistent and deletes nothing. Otherwise it deletes the app's
	// items, then groups, then preferences not stamped with the id, and sets
	// committed_at = now.
	CommitSnapshot(ctx context.Context, appID, snapshotID string, now time.Time) (SnapshotCommit, error)

	// GetPreference returns ErrPreferenceNotFound when the app has no such
	// preference. Children come back sorted by key and never nil.
	GetPreference(ctx context.Context, appID, personHash string) (Preference, error)

	// UpsertGroups validates every group first (*ValidationError, nothing
	// written) and writes all of them in one transaction. Members and
	// destinations are replaced wholesale (a destination's EnabledTypes is a set,
	// returned sorted; a duplicate key within one batch is a *ValidationError).
	// A destination not owned by appID
	// returns ErrUnknownDestination. updated_at is set to now only when the
	// group row, its member set or its destination set really differs from what
	// is stored; an identical re-push leaves updated_at unchanged. created_at
	// never changes after insert.
	UpsertGroups(ctx context.Context, appID string, groups []Group, now time.Time) error

	// DeleteGroups removes only that app's groups and cascades to their members,
	// destinations and items. Ledger rows and digest cursors are left intact.
	// It returns the number of groups deleted; missing keys are not an error.
	DeleteGroups(ctx context.Context, appID string, groupKeys []string) (int, error)

	// GetGroup returns ErrGroupNotFound when the app has no such group.
	GetGroup(ctx context.Context, appID, groupKey string) (Group, error)

	// UpsertItems validates every item first (*ValidationError, nothing
	// written) and writes all of them in one transaction. Stages and audience
	// are replaced wholesale. An item whose group is absent returns
	// ErrUnknownGroup.
	//
	// Audience: an empty audience means every member of the item's group;
	// "nobody" is not representable, and an empty audience round-trips as empty.
	//
	// Item updated_at is set to now only when the item row, its stage set or its
	// audience set really differs from what is stored; an identical re-push
	// leaves updated_at (and stage_epoch) unchanged. expires_at is excluded
	// from that check (DD-17): an expires_at-only change writes the new value
	// but leaves updated_at unchanged. A pure re-order of otherwise identical
	// stages is not a real difference (DD-12): no stage_epoch bump and no
	// updated_at change, while the stored positions are rewritten silently.
	// snapshot_id is excluded too (DD-13, a P4 rule: P1 has no stamping
	// method); stamping never bumps updated_at or stage_epoch.
	//
	// Stage epoch (DD-10): 0 on insert; bumped by one only when a stage name
	// present in both the stored and the incoming set has a different instant.
	// Adding or removing a stage leaves it unchanged (though it still counts as
	// a real difference for updated_at). Removing a stage and later re-adding it
	// in a separate push does not bump the epoch, so a once-ping already sent
	// for that stage stays suppressed; this is deliberate, matching the master
	// (DD-16).
	UpsertItems(ctx context.Context, appID string, items []Item, now time.Time) error

	// DeleteItems removes only that app's items and cascades to their stages and
	// audience. Ledger rows and digest cursors are left intact. It returns the
	// number of items deleted; missing keys are not an error.
	DeleteItems(ctx context.Context, appID string, itemKeys []string) (int, error)

	// GetItem returns ErrItemNotFound when the app has no such item.
	GetItem(ctx context.Context, appID, itemKey string) (StoredItem, error)

	// ClaimFire validates the claim (*ValidationError). With no row for
	// (app, period_key) it inserts one claimed with claimed_at = now
	// (ClaimNew). If the existing row's FireKey differs from the claim's it
	// returns ErrPeriodKeyConflict and changes nothing. An existing failed row,
	// or a claimed row with claimed_at < ReclaimBefore, is updated in place under
	// a row lock to claimed (outcome and reason cleared, claimed_at = now,
	// slot_at/zone/period_tuple/utc_keyed from the claim; attempts, id and
	// created_at kept): ClaimReclaimed. A claimed row not older than
	// ReclaimBefore is ClaimHeld. Sent, skipped or any other status is
	// ClaimClosed (fail closed). The catch-up window and retry spacing are the
	// caller's checks, not the store's.
	ClaimFire(ctx context.Context, claim FireClaim, now time.Time) (ClaimResult, error)

	// CompleteFire validates the status/outcome/reason pairing
	// (*ValidationError, before any write). The row must be claimed with exactly
	// ClaimedAt, else ErrClaimLost and nothing changes. failed + send_failed
	// increments attempts; other completions keep it. CursorAt is allowed only
	// for sent on a row with a non-empty GroupKey and an empty ItemKey (else
	// *ValidationError); it upserts the digest cursor in the same transaction,
	// never moving last_digest_at back. An unknown id is ErrFireNotFound.
	CompleteFire(ctx context.Context, completion FireCompletion, now time.Time) (Fire, error)

	// LatestFires returns the newest row (by created_at, then id) for the exact
	// key and the newest sent row for it; either may be nil. Nil-item, nil-group
	// and set-item keys are distinct, and other apps are ignored.
	LatestFires(ctx context.Context, key FireKey) (LatestFires, error)

	// EnsureDigestCursor creates the cursor with last_digest_at = created_at =
	// now if absent, and returns the stored row unchanged if present.
	EnsureDigestCursor(ctx context.Context, key CursorKey, now time.Time) (DigestCursor, error)

	// GetDigestCursor returns ErrCursorNotFound when absent.
	GetDigestCursor(ctx context.Context, key CursorKey) (DigestCursor, error)

	// GetCatalog returns ErrCatalogNotFound when the app has no catalog.
	GetCatalog(ctx context.Context, appID string) (StoredCatalog, error)

	// PutCatalog validates the app id and the catalog (ValidateCatalog:
	// *ValidationError, nothing written) and stores it as given; callers pass a
	// canonical catalog (from ParseCatalog), a non-canonical one is refused,
	// never filled. Insert sets created_at = updated_at = now. A differing
	// document sets only catalog and updated_at; an identical one writes
	// nothing and returns the stored row. Concurrent puts for one app
	// serialise and never surface a unique violation. It never touches items,
	// groups, preferences, fires or cursors.
	PutCatalog(ctx context.Context, appID string, catalog Catalog, now time.Time) (StoredCatalog, error)

	// ListCatalogApps returns the ids of the apps that have a catalog row,
	// sorted ascending (never nil).
	ListCatalogApps(ctx context.Context) ([]string, error)

	// GetAppSettings returns the app's pause and send-cap settings. An app
	// without a settings row gets AppSettings{} (not paused, no override).
	GetAppSettings(ctx context.Context, appID string) (AppSettings, error)

	// UpdateAppSettings merges patch into the app's settings row (created on
	// first write) and returns the merged settings. Only the supplied fields
	// change; a SetCapOverride patch with a nil CapOverride clears the override.
	// An empty patch, or an override outside [MinSendsPerTick, MaxSendsPerTick],
	// is a *ValidationError and writes nothing. Repeating a patch is idempotent.
	UpdateAppSettings(ctx context.Context, appID string, patch AppSettingsPatch, now time.Time) (AppSettings, error)

	// LoadAppState reads the app's groups, live items (expires_at > now) and
	// preferences as one consistent view (one REPEATABLE READ read-only
	// transaction in the Postgres store). Groups sort by key, items by key
	// (stages in position order, audience sorted), and Preferences is keyed by
	// person hash; every collection is non-nil. Another app's rows never appear.
	LoadAppState(ctx context.Context, appID string, now time.Time) (AppState, error)

	// FiresByPeriodKeys returns the app's ledger rows for the listed period keys,
	// keyed by period key. Unlisted keys and other apps' rows never appear; an
	// empty input returns an empty non-nil map without querying.
	FiresByPeriodKeys(ctx context.Context, appID string, periodKeys []string) (map[string]Fire, error)

	// ListUTCKeyedFires returns the app's failed, utc_keyed rows with
	// slot_at >= since, ordered (slot_at, id).
	ListUTCKeyedFires(ctx context.Context, appID string, since time.Time) ([]Fire, error)

	// ListAgedOpenFires returns the app's failed rows, and claimed rows with
	// claimed_at < claimedBefore, whose slot_at < slotBefore, strictly after the
	// cursor in (slot_at, id) order (the zero cursor starts from the beginning),
	// ordered (slot_at, id), at most limit rows.
	ListAgedOpenFires(ctx context.Context, appID string, slotBefore, claimedBefore time.Time, after AgedCursor, limit int) ([]Fire, error)

	// RekeyUTCFire runs in one transaction: it locks the row by ID and requires
	// status failed, utc_keyed and period_key = OldPeriodKey, else RekeyGone. If
	// (app, NewPeriodKey) already exists it deletes the UTC row (RekeyMerged);
	// otherwise it rewrites period_key, period_tuple, zone and utc_keyed = false
	// in place (RekeyRewritten). The unique (app_id, period_key) is never violated.
	RekeyUTCFire(ctx context.Context, rekey FireRekey, now time.Time) (RekeyOutcome, error)

	// CountTickSends counts the app's rows with claimed_at >= since whose status
	// is claimed or sent (skipped and failed rows never count).
	CountTickSends(ctx context.Context, appID string, since time.Time) (int, error)

	// CountSentFallbacks returns, per person hash, the app's person-target rows
	// with outcome sent_fallback and claimed_at >= since. Persons with none are
	// absent; group-destination rows and other apps' rows never count.
	CountSentFallbacks(ctx context.Context, appID string, since time.Time) (map[string]int, error)

	// ListGroupsPage returns at most limit of the app's groups with key strictly
	// after afterKey, in byte order of the key, with members and destinations
	// loaded as LoadAppState loads them (one query per child table). Never nil.
	ListGroupsPage(ctx context.Context, appID, afterKey string, limit int) ([]Group, error)

	// ListItemsPage returns at most limit of the app's live items (expires_at >
	// now) with key strictly after afterKey, in byte order of the key, with
	// stages and audience loaded as LoadAppState loads them and Zone set to the
	// owning group's time zone. Never nil.
	ListItemsPage(ctx context.Context, appID, afterKey string, limit int, now time.Time) ([]ListedItem, error)

	// ListPreferencesPage returns at most limit of the app's preferences with
	// person hash strictly after afterHash, in byte order of the hash, loaded as
	// LoadAppState loads them. Never nil.
	ListPreferencesPage(ctx context.Context, appID, afterHash string, limit int) ([]Preference, error)

	// ListFires returns the app's ledger rows newest first by (created_at, id),
	// strictly before query.Before when set, filtered by query.Reason and by
	// query.PersonHash (person-target rows only) when set, at most query.Limit
	// rows. Never nil.
	ListFires(ctx context.Context, appID string, query FireQuery) ([]Fire, error)

	// CountAppState counts the app's groups, live items (expires_at > now) and
	// preferences.
	CountAppState(ctx context.Context, appID string, now time.Time) (AppStateCounts, error)

	// PurgeExpiredItems deletes every item with expires_at <= now (stages and
	// audience go with them), in batches, and returns how many. It stops between
	// batches with ctx.Err() once ctx is done and after a bounded number of
	// batches (the next call continues).
	PurgeExpiredItems(ctx context.Context, now time.Time) (int64, error)

	// PurgeAgedFires deletes ledger rows with created_at < cutoff that are neither
	// the latest row of their key (app, target, type, item, group; created_at then
	// id order) nor the latest sent row of it. Digest cursors are never touched.
	// Batched like PurgeExpiredItems.
	PurgeAgedFires(ctx context.Context, cutoff time.Time) (int64, error)
}

// ListedItem is a stored item with its owning group's time zone ("" when the
// group has none).
type ListedItem struct {
	StoredItem
	Zone string
}

// FireQuery selects one page of ledger rows. Zero Reason and PersonHash mean no
// filter; a nil Before starts from the newest row.
type FireQuery struct {
	Reason     Reason
	PersonHash string
	Before     *FirePosition
	Limit      int
}

// FirePosition is the (created_at, id) of the last row of the previous page.
type FirePosition struct {
	CreatedAt time.Time
	ID        int64
}

// AppStateCounts is what CountAppState returns.
type AppStateCounts struct {
	Groups      int
	Items       int
	Preferences int
}

// FallbackWindow is the look-back the admin reads use for the per-person
// sent_fallback count.
const FallbackWindow = 7 * 24 * time.Hour

// AgedCursor is the resume bound of the aged-row sweep. The zero value starts
// from the beginning.
type AgedCursor struct {
	SlotAt time.Time
	ID     int64
}

// FireRekey moves a failed UTC-keyed row to its correct local period key.
type FireRekey struct {
	ID             int64
	OldPeriodKey   string
	NewPeriodKey   string
	NewPeriodTuple string
	Zone           string
}

// RekeyOutcome says what RekeyUTCFire did.
type RekeyOutcome int

// The rekey outcomes. The zero value is deliberately none of them.
const (
	// RekeyRewritten: the row now carries the new key, tuple and zone.
	RekeyRewritten RekeyOutcome = iota + 1
	// RekeyMerged: a row with the new key already existed; the UTC row was deleted.
	RekeyMerged
	// RekeyGone: the row is no longer failed and utc_keyed, or is missing.
	RekeyGone
)

// validateRekey is the shared pre-write check.
func validateRekey(rekey FireRekey) error {
	if rekey.ID <= 0 {
		return invalid("id", "must be set")
	}
	if !periodKeyPattern.MatchString(rekey.OldPeriodKey) {
		return invalid("old_period_key", "must match rem1:<64 hex>")
	}
	if !periodKeyPattern.MatchString(rekey.NewPeriodKey) {
		return invalid("new_period_key", "must match rem1:<64 hex>")
	}
	if rekey.OldPeriodKey == rekey.NewPeriodKey {
		return invalid("new_period_key", "must differ from the old key")
	}
	if len(rekey.NewPeriodTuple) < 1 || len(rekey.NewPeriodTuple) > maxTupleBytes {
		return invalid("new_period_tuple", "must be 1-%d bytes", maxTupleBytes)
	}
	if !utf8.ValidString(rekey.NewPeriodTuple) || strings.ContainsRune(rekey.NewPeriodTuple, 0) {
		return invalid("new_period_tuple", "must be valid UTF-8 without NUL")
	}
	return validateZone("zone", rekey.Zone)
}

// agedAfter reports whether a row sorts strictly after the cursor.
func agedAfter(fire Fire, cursor AgedCursor) bool {
	if cursor.SlotAt.IsZero() && cursor.ID == 0 {
		return true
	}
	cursorSlot := normalizeTime(cursor.SlotAt)
	if fire.SlotAt.After(cursorSlot) {
		return true
	}
	return fire.SlotAt.Equal(cursorSlot) && fire.ID > cursor.ID
}

// AppSettings are an app's operator-set reminder controls. SendCapOverride is
// nil when the app uses the default per-tick cap.
type AppSettings struct {
	Paused          bool
	SendCapOverride *int
}

// AppState is everything the loop needs to evaluate one app in one tick.
type AppState struct {
	Groups      []Group
	Items       []StoredItem
	Preferences map[string]Preference
}

// ErrCatalogNotFound means the app has no stored catalog.
var ErrCatalogNotFound = errors.New("reminders: catalog not found")

// StoredCatalog is a catalog with its row times.
type StoredCatalog struct {
	Catalog   Catalog
	CreatedAt time.Time
	UpdatedAt time.Time
}

// copyCatalog returns a deep copy, so a caller mutating one never changes the other.
func copyCatalog(catalog Catalog) Catalog {
	copied := catalog
	copied.Types = make([]CatalogType, len(catalog.Types))
	for index, catalogType := range catalog.Types {
		copiedType := catalogType
		copiedType.Stages = slices.Clone(catalogType.Stages)
		if catalogType.Defaults.Cadence != nil {
			cadence := *catalogType.Defaults.Cadence
			copiedType.Defaults.Cadence = &cadence
		}
		copied.Types[index] = copiedType
	}
	return copied
}

// catalogsEqual compares canonical documents by their JSON form.
func catalogsEqual(left, right Catalog) (bool, error) {
	leftJSON, err := json.Marshal(left)
	if err != nil {
		return false, err
	}
	rightJSON, err := json.Marshal(right)
	if err != nil {
		return false, err
	}
	return bytes.Equal(leftJSON, rightJSON), nil
}

// validateCatalogPut is the shared pre-write check.
func validateCatalogPut(appID string, catalog Catalog) error {
	if err := validateAppID(appID); err != nil {
		return err
	}
	if err := ValidateCatalog(catalog); err != nil {
		return err
	}
	if catalog.Channel != "" && personhash.PersonTopicTooLong(appID, catalog.Channel) {
		return invalid("channel", problemTopicTooLong)
	}
	return nil
}
