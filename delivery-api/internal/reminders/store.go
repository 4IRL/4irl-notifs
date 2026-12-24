package reminders

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"slices"
	"time"
)

// Store is the reminders storage contract. Every method that needs time takes
// now. Both stores normalise every stored instant to UTC truncated to the
// microsecond, and set created_at/updated_at from now (never a column default).
//
// Not yet present: settings, due-candidate, admin-read
// and retention methods, and P5's UTC-keyed re-claim (the period_key rewrite)
// are absent on purpose; the phase that needs each extends this interface,
// PGStore and MemStore together with contract cases.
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
	return ValidateCatalog(catalog)
}
