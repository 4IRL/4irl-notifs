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
)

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
