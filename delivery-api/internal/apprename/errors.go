// Package apprename moves every movable hub record of one app id to a new app id in one database
// transaction (the operator-only rename). It is a leaf like appteardown: it imports only appid, pgutil and
// pgx, and mirrors literals such as the delivery states instead of importing the message package.
package apprename

import "errors"

// Sentinels the store and the service return. The HTTP layer maps each to a fixed client message; the cause
// goes only to the server log.
var (
	// ErrInvalidAppID: the old app id fails appid.ValidateAppID.
	ErrInvalidAppID = errors.New("invalid app_id")
	// ErrInvalidNewAppID: the new app id fails appid.ValidateAppID (including empty).
	ErrInvalidNewAppID = errors.New("invalid new_app_id")
	// ErrSameAppID: the old and new ids are equal.
	ErrSameAppID = errors.New("new_app_id must differ from app_id")
	// ErrNotFound: neither id has a row in any moved table.
	ErrNotFound = errors.New("app_id has nothing to rename")
	// ErrTargetInUse: the old id has rows and the new id has a row, owns a destination or route, is named in
	// a route's app_pattern or has reminder rows.
	ErrTargetInUse = errors.New("new_app_id is already in use")
	// ErrOwnedObjects: the old id owns destinations or routes, is named in a route's app_pattern or has
	// reminder rows; none of those move.
	ErrOwnedObjects = errors.New("app owns destinations, routes or reminder data; rename unsupported")
	// ErrPendingDeliveries: a real run found a pending, scheduled or parked delivery or a still-held message.
	ErrPendingDeliveries = errors.New("app has undelivered messages")
	// ErrRegistrarPrefixMismatch: the binding has a registrar and the new id does not keep its prefix.
	ErrRegistrarPrefixMismatch = errors.New("new_app_id must keep the registrar prefix")
	// ErrReservedAppID: the new id sits in a reserved namespace (platform_, everyone) or another registrar's prefix.
	ErrReservedAppID = errors.New("new_app_id is in a reserved or foreign registrar namespace")
	// ErrDirectoryRowMissing: person-service has neither row (returned by the service).
	ErrDirectoryRowMissing = errors.New("no person-service row for app_id or new_app_id")
	// ErrDirectoryCleanup: the database commit succeeded but the old directory row was not deleted (returned
	// by the service).
	ErrDirectoryCleanup = errors.New("rename committed; directory cleanup failed")
	// ErrUnavailable: a dependency is nil or failed before anything committed (returned by the service).
	ErrUnavailable = errors.New("app rename unavailable")
)
