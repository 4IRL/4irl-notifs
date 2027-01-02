package reminders

import (
	"errors"
	"fmt"
	"time"
)

// TargetKind says what a ledger or cursor target reference names.
type TargetKind string

// The target kinds.
const (
	// TargetPerson is a person; Target.Ref is the person hash.
	TargetPerson TargetKind = "person"
	// TargetGroupDestination is a group destination; Target.Ref is the
	// destination id in decimal.
	TargetGroupDestination TargetKind = "group_destination"
)

// Target is who a fire or digest cursor is for. It is a soft reference: it
// has no foreign key, so ledger rows never block or follow a delete.
type Target struct {
	Kind TargetKind
	Ref  string
}

// Group is a set of members plus the destinations that receive its reminders.
// Stores return Members and Destinations sorted (members ascending,
// destinations by id) and never nil. Each destination's EnabledTypes is a set:
// returned sorted and never nil, and a pure re-order is not a real difference.
type Group struct {
	Key          string
	Label        string
	TimeZone     string
	URL          string
	Members      []string
	Destinations []GroupDestination
}

// GroupDestination attaches an app-owned destination to a group at a slot.
type GroupDestination struct {
	DestinationID int64
	// SlotMinute is the minute of the local day, 0-1439.
	SlotMinute   int
	EnabledTypes []string
}

// Stage is one named instant of an item. Slice order is the stored position.
type Stage struct {
	Name string
	At   time.Time
}

// Item is something that reminders are sent about. It always belongs to a
// group. An empty Audience means every member of the group. Stores return
// Audience sorted and never nil.
type Item struct {
	Key             string
	GroupKey        string
	TypeID          string
	Label           string
	URL             string
	ActorPersonHash string
	Stages          []Stage
	Audience        []string
	ExpiresAt       time.Time
}

// StoredItem is an Item as stored, with the store-owned columns.
type StoredItem struct {
	Item
	StageEpoch int
	CreatedAt  time.Time
	UpdatedAt  time.Time

	// snapshotID is MemStore's raw snapshot stamp; reads zero it, so it never
	// reaches a caller (the Postgres store keeps the stamp only in its column).
	snapshotID string
}

// FireKey identifies what a ledger row is about. An empty ItemKey or GroupKey
// means "none" (SQL NULL).
type FireKey struct {
	AppID    string
	Target   Target
	TypeID   string
	ItemKey  string
	GroupKey string
}

// FireClaim asks to claim a fire period.
type FireClaim struct {
	Key         FireKey
	PeriodKey   string
	PeriodTuple string
	SlotAt      time.Time
	Zone        string
	UTCKeyed    bool
	// ReclaimBefore: an existing claimed row older than this may be re-taken.
	ReclaimBefore time.Time
}

// Fire is one fire-ledger row.
type Fire struct {
	ID          int64
	Key         FireKey
	PeriodKey   string
	PeriodTuple string
	Status      Status
	Outcome     Outcome
	Reason      Reason
	SlotAt      time.Time
	Zone        string
	Attempts    int
	UTCKeyed    bool
	ClaimedAt   time.Time
	CreatedAt   time.Time
}

// ClaimOutcome says what ClaimFire did.
type ClaimOutcome string

// The claim outcomes.
const (
	// ClaimNew: a new row was inserted as claimed.
	ClaimNew ClaimOutcome = "new"
	// ClaimReclaimed: a failed or stale claimed row was re-taken.
	ClaimReclaimed ClaimOutcome = "reclaimed"
	// ClaimHeld: another claim is still fresh; nothing changed.
	ClaimHeld ClaimOutcome = "held"
	// ClaimClosed: the period is finished (or in an unknown state); nothing changed.
	ClaimClosed ClaimOutcome = "closed"
)

// ClaimResult is the row after ClaimFire and what happened to it.
type ClaimResult struct {
	Fire    Fire
	Outcome ClaimOutcome
}

// Won says whether the caller now owns the period: a new row or a reclaim.
// Any other outcome (held, closed, or one added later) is not a win.
func (result ClaimResult) Won() bool {
	return result.Outcome == ClaimNew || result.Outcome == ClaimReclaimed
}

// FireCompletion finishes a claimed fire.
type FireCompletion struct {
	ID int64
	// ClaimedAt must equal the row's claimed_at, proving the claim is still ours.
	ClaimedAt time.Time
	Status    Status
	Outcome   Outcome
	Reason    Reason
	// CursorAt, when set, advances the digest cursor in the same transaction.
	CursorAt *time.Time
}

// LatestFires is the newest row and the newest sent row for a fire key.
type LatestFires struct {
	Latest     *Fire
	LatestSent *Fire
}

// CursorKey identifies a digest cursor.
type CursorKey struct {
	AppID    string
	Target   Target
	GroupKey string
	TypeID   string
}

// DigestCursor records when a digest last covered a group for a target.
type DigestCursor struct {
	Key          CursorKey
	LastDigestAt time.Time
	CreatedAt    time.Time
}

// Sentinel errors.
var (
	// ErrUnknownGroup: an item names a group that does not exist for the app.
	ErrUnknownGroup = errors.New("reminders: unknown group")
	// ErrUnknownDestination: a group destination is not owned by the app.
	ErrUnknownDestination = errors.New("reminders: unknown destination")
	// ErrGroupNotFound: no such group for the app.
	ErrGroupNotFound = errors.New("reminders: group not found")
	// ErrItemNotFound: no such item for the app.
	ErrItemNotFound = errors.New("reminders: item not found")
	// ErrFireNotFound: no such fire-ledger row.
	ErrFireNotFound = errors.New("reminders: fire not found")
	// ErrClaimLost: the row is no longer claimed with the given claimed_at.
	ErrClaimLost = errors.New("reminders: claim lost")
	// ErrPeriodKeyConflict: the period key exists for a different fire key.
	ErrPeriodKeyConflict = errors.New("reminders: period key conflict")
	// ErrCursorNotFound: no such digest cursor.
	ErrCursorNotFound = errors.New("reminders: digest cursor not found")
	// ErrNoCatalog: the app has no stored catalog, so state cannot be validated or capped.
	ErrNoCatalog = errors.New("reminders: no catalog")
	// ErrSnapshotNotFound: no such snapshot for the app.
	ErrSnapshotNotFound = errors.New("reminders: snapshot not found")
	// ErrSnapshotExpired: the snapshot is uncommitted and past its expiry.
	ErrSnapshotExpired = errors.New("reminders: snapshot expired")
	// ErrSnapshotCommitted: the snapshot was already committed.
	ErrSnapshotCommitted = errors.New("reminders: snapshot already committed")
	// ErrSnapshotInconsistent: a commit would cascade-delete an item stamped with the snapshot.
	ErrSnapshotInconsistent = errors.New("reminders: snapshot inconsistent")
	// ErrTooManySnapshots: the app has too many open snapshots.
	ErrTooManySnapshots = errors.New("reminders: too many open snapshots")
	// ErrPreferenceNotFound: no such preference for the app.
	ErrPreferenceNotFound = errors.New("reminders: preference not found")
)

// errDuplicateSnapshot: OpenSnapshot was given an id the app already has (the
// handler mints random ids, so this is a collision or a caller bug, never a 4xx).
var errDuplicateSnapshot = errors.New("reminders: snapshot id already exists")

// Snapshot limits.
const (
	// SnapshotTTL is how long an opened snapshot stays usable (fixed, not sliding).
	SnapshotTTL = time.Hour
	// MaxOpenSnapshots bounds uncommitted, unexpired snapshots per app.
	MaxOpenSnapshots = 4
)

// Cap kinds carried by CapError.
const (
	CapKindItems      = "items"
	CapKindItemsTotal = "items_total"
	CapKindGroups     = "groups"
	CapKindPersons    = "persons"
)

// CapError reports a per-app state cap that a batch would exceed.
type CapError struct {
	// Kind is one of the CapKind constants.
	Kind  string
	Count int
	Limit int
}

// Error implements error. The text carries no input.
func (capErr *CapError) Error() string {
	return fmt.Sprintf("reminders: %s cap exceeded (%d > %d)", capErr.Kind, capErr.Count, capErr.Limit)
}

// Preference is one person's reminder preferences for an app. Children replace
// the stored children wholesale.
type Preference struct {
	PersonHash string
	Enabled    bool
	TimeZone   string
	// SlotMinute and Weekday are pointers so an explicit wire value is distinct from omitted.
	SlotMinute *int
	Weekday    *int
	Groups     []PreferenceGroup
	Types      []PreferenceType
	Items      []PreferenceItem
}

// PreferenceGroup is a per-group opt-in. GroupKey is a soft reference.
type PreferenceGroup struct {
	GroupKey string
	OptedIn  bool
}

// PreferenceType is a per-type override. Pointers keep an explicit wire 0
// distinguishable from omitted so validation can refuse it.
type PreferenceType struct {
	TypeID  string
	Enabled *bool
	Routing string
	// PersonalDestinationIDs is the stored list of the person's destinations,
	// sorted ascending, nil when none. On input a non-nil empty slice means the
	// caller sent an explicit list, which validation needs to see.
	PersonalDestinationIDs []int64
	// LegacyPersonalDestinationID is the old single-id wire field. It is input
	// only: validation judges it against the list, canonicalPreference folds it
	// into PersonalDestinationIDs and clears it, so it is never stored or read.
	LegacyPersonalDestinationID *int64
	Cadence                     string
	CadenceDays                 *int
}

// MaxPersonalDestinationsPerType caps the list on one preference type; it
// mirrors message.MaxPersonalDestinationsPerMessage and the table check.
const MaxPersonalDestinationsPerType = 50

// PreferenceItem is a per-item override. ItemKey is a soft reference.
type PreferenceItem struct {
	ItemKey     string
	Muted       bool
	Enabled     *bool
	Cadence     string
	CadenceDays *int
}

// Batch is one all-or-nothing state change for an app.
type Batch struct {
	SnapshotID        string
	UpsertGroups      []Group
	DeleteGroups      []string
	UpsertItems       []Item
	DeleteItems       []string
	UpsertPreferences []Preference
	DeletePreferences []string
}

// BatchCounts counts batch elements applied for one resource.
type BatchCounts struct {
	Upserted int
	Deleted  int
}

// BatchResult is what a batch applied.
type BatchResult struct {
	Groups      BatchCounts
	Items       BatchCounts
	Preferences BatchCounts
}

// Snapshot is a resync snapshot row.
type Snapshot struct {
	ID          string
	CreatedAt   time.Time
	ExpiresAt   time.Time
	CommittedAt *time.Time
}

// SnapshotCommit is what a snapshot commit deleted.
type SnapshotCommit struct {
	SnapshotID         string
	DeletedGroups      int
	DeletedItems       int
	DeletedPreferences int
}

// ValidationError reports one invalid input field. Nothing is written when a
// store returns it.
type ValidationError struct {
	Field   string
	Problem string
}

// Error implements error.
func (validationErr *ValidationError) Error() string {
	return fmt.Sprintf("reminders: invalid %s: %s", validationErr.Field, validationErr.Problem)
}
