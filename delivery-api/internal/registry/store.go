package registry

import "context"

// ParkedDeleteMode is what a destination delete does with the destination's parked deliveries. The zero
// value refuses (fail closed); only a caller that means to fail them passes ParkedDeadLetter.
type ParkedDeleteMode int

const (
	// ParkedRefuse (zero value) refuses the delete with ErrDestinationInUse while a parked delivery exists.
	ParkedRefuse ParkedDeleteMode = iota
	// ParkedDeadLetter dead-letters the parked deliveries as destination_deleted, then deletes.
	ParkedDeadLetter
)

// Store persists destinations and routes. Implementations return the sentinel
// errors from types.go and never expose sealed secrets through an error.
type Store interface {
	// InsertDestination persists a new destination and returns it with its id and
	// timestamps. A duplicate name returns ErrDestinationExists. A CHECK-constraint
	// violation (SQLSTATE 23514) returns ErrCheckViolation.
	InsertDestination(ctx context.Context, destination StoredDestination) (StoredDestination, error)
	// ListDestinations returns every destination ordered by name, never nil.
	ListDestinations(ctx context.Context) ([]StoredDestination, error)
	// GetDestination returns the named destination or ErrDestinationNotFound.
	GetDestination(ctx context.Context, name string) (StoredDestination, error)
	// GetDestinationsByID returns the destinations with the given ids, ordered by
	// name. Ids that match no row are omitted. Service.Resolve re-sorts by name
	// anyway so ordering does not depend on the Store implementation.
	GetDestinationsByID(ctx context.Context, ids []int64) ([]StoredDestination, error)
	// UpdateDestination runs mutate on the locked row and persists the row it
	// returns. A mutate error rolls back and is returned unchanged. A
	// CHECK-constraint violation (SQLSTATE 23514) returns ErrCheckViolation. The
	// int64 is the number of parked deliveries the write released in the same
	// transaction (non-zero only when the saved row is enabled and has a URL).
	UpdateDestination(
		ctx context.Context, name string, mutate func(StoredDestination) (StoredDestination, error),
	) (StoredDestination, int64, error)
	// ParkedSummaries returns the parked-delivery summary of each destination id in one query. A
	// destination with no parked delivery is absent from the map (callers read the zero value). Reused
	// by master Steps 5 and 6.
	ParkedSummaries(ctx context.Context, destinationIDs []int64) (map[int64]ParkedSummary, error)
	// DeleteDestinationLocked is the one destination delete seam. In one transaction it locks the
	// named row (absent returns false, nil), runs guard on it (a guard error aborts with the row
	// unchanged; nil guard allows it), then deletes it and reports true. A destination a route,
	// heartbeat check or reminder group still references returns ErrDestinationInUse. mode decides
	// what happens to the destination's parked deliveries: ParkedRefuse (zero value) returns
	// ErrDestinationInUse when any exist, ParkedDeadLetter dead-letters them as destination_deleted
	// in the same transaction.
	DeleteDestinationLocked(
		ctx context.Context, name string, guard func(StoredDestination) error, mode ParkedDeleteMode,
	) (bool, error)
	// ListDestinationsByOwner returns the destinations owned by the app appID
	// (owner_kind 'app', owner_app_id appID), ordered by name, never nil.
	ListDestinationsByOwner(ctx context.Context, appID string) ([]StoredDestination, error)
	// InsertRoute persists a route, resolving route.DestinationNames to ids. An
	// unknown name, or a destination route.AppPattern may not use (see
	// DestinationUsableBy), returns ErrUnknownDestination and inserts nothing. A
	// CHECK-constraint violation (SQLSTATE 23514) returns ErrCheckViolation.
	InsertRoute(ctx context.Context, route StoredRoute) (StoredRoute, error)
	// ListRoutes returns every route ordered by id, never nil.
	ListRoutes(ctx context.Context) ([]StoredRoute, error)
	// GetRoute returns the route or ErrRouteNotFound.
	GetRoute(ctx context.Context, id int64) (StoredRoute, error)
	// UpdateRoute runs mutate on the locked route and persists the result,
	// replacing the destination set from DestinationNames atomically. The mutated
	// route's AppPattern must be allowed to use every destination, else
	// ErrUnknownDestination. A CHECK-constraint violation (SQLSTATE 23514)
	// returns ErrCheckViolation.
	UpdateRoute(
		ctx context.Context, id int64, mutate func(StoredRoute) (StoredRoute, error),
	) (StoredRoute, error)
	// DeleteRoute removes the route and reports whether a row existed.
	DeleteRoute(ctx context.Context, id int64) (bool, error)
	// ListEnabledRoutes returns only the enabled routes, ordered by id.
	ListEnabledRoutes(ctx context.Context) ([]StoredRoute, error)
	// ListRoutesByOwner returns the routes owned by the app appID (owner_kind
	// 'app', owner_app_id appID), ordered by id, never nil.
	ListRoutesByOwner(ctx context.Context, appID string) ([]StoredRoute, error)
	// AddSharedApp adds appID to the named app-owned destination's share list in one transaction: the
	// app-level advisory lock first, then the destination row FOR UPDATE. appKnown runs inside it after both
	// locks are held and only for a genuinely new share. Errors: ErrDestinationNotFound,
	// ErrOperatorDestinationNotShareable, ErrSharedAppIsOwner, *ValidationError (cap), or appKnown's error.
	// An already-shared app is a no-op success. It returns the destination with its updated share list.
	AddSharedApp(
		ctx context.Context, name, appID string, appKnown func(context.Context) error,
	) (StoredDestination, error)
	// RemoveSharedApp removes appID from the share list under the destination row lock. It returns
	// *SharedAppInUseError (nothing changed) while appID's checks or routes link the destination; an absent
	// share is a no-op success.
	RemoveSharedApp(ctx context.Context, name, appID string) (StoredDestination, error)
	// DeleteRouteOwnedBy removes the route only when it is owned by the app appID,
	// in the one statement, and reports whether a row was removed: another
	// owner's route and an absent one both report false and are never touched.
	DeleteRouteOwnedBy(ctx context.Context, id int64, appID string) (bool, error)
}
