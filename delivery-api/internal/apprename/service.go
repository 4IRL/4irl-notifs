package apprename

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"
)

// renameTimeout bounds every phase after validation. The phases run on a context detached from the request so
// a client disconnect cannot cut the run between the commit and the directory delete; the deadline also bounds
// the store's advisory-lock wait (the store has no statement timeout of its own).
const renameTimeout = 30 * time.Second

// Outcome values of a Result.
const (
	OutcomeDryRun         = "dry_run"
	OutcomeRenamed        = "renamed"
	OutcomeAlreadyRenamed = "already_renamed"
)

// Store is the database half of a rename. *PGStore satisfies it.
type Store interface {
	Rename(ctx context.Context, fromAppID, toAppID string, dryRun bool) (StoreResult, error)
	CountOldRows(ctx context.Context, fromAppID string) (Moved, error)
}

// Directory is the person-service app directory. *personsvc.Client satisfies it.
type Directory interface {
	LookupApp(ctx context.Context, appID string) (string, *string, bool, error)
	CreateAppWithDescription(ctx context.Context, appID string, displayName string, description *string) error
	DeleteApp(ctx context.Context, appID string) error
}

// Request is one rename call.
type Request struct {
	AppID    string
	NewAppID string
	DryRun   bool
}

// DirectoryResult reports which directory steps this call performed.
type DirectoryResult struct {
	Created bool `json:"created"`
	Deleted bool `json:"deleted"`
}

// Result is what a completed (or dry-run) rename reports.
type Result struct {
	AppID             string          `json:"app_id"`
	NewAppID          string          `json:"new_app_id"`
	DryRun            bool            `json:"dry_run"`
	Outcome           string          `json:"outcome"`
	Moved             Moved           `json:"moved"`
	PendingDeliveries int64           `json:"pending_deliveries"`
	HeldMessages      int64           `json:"held_messages"`
	Directory         DirectoryResult `json:"directory"`
	LeftoverOnOldID   Moved           `json:"leftover_on_old_id"`
}

// ServiceConfig carries the Service dependencies; Store and Directory are required.
type ServiceConfig struct {
	Store     Store
	Directory Directory
	Logger    *slog.Logger
}

// Service runs the rename flow around the store transaction.
type Service struct {
	store     Store
	directory Directory
	logger    *slog.Logger
	timeout   time.Duration
}

// NewService builds a Service. A nil logger uses slog.Default().
func NewService(config ServiceConfig) *Service {
	logger := config.Logger
	if logger == nil {
		logger = slog.Default()
	}
	return &Service{store: config.Store, directory: config.Directory, logger: logger, timeout: renameTimeout}
}

// storeSentinels are the classified store refusals that pass through unchanged; any other store error is
// unclassified and fails closed as ErrUnavailable.
var storeSentinels = []error{
	ErrInvalidAppID, ErrInvalidNewAppID, ErrSameAppID, ErrNotFound, ErrTargetInUse, ErrOwnedObjects,
	ErrPendingDeliveries, ErrRegistrarPrefixMismatch, ErrReservedAppID,
}

func classifyStoreError(phase string, storeErr error) error {
	for _, sentinel := range storeSentinels {
		if errors.Is(storeErr, sentinel) {
			return storeErr
		}
	}
	return fmt.Errorf("%w: %s: %v", ErrUnavailable, phase, storeErr)
}

// phaseLog logs one finished phase.
func (service *Service) phaseLog(request Request, phase string, started time.Time, phaseErr error, attrs ...any) {
	base := []any{"from", request.AppID, "to", request.NewAppID, "phase", phase, "duration", time.Since(started)}
	if phaseErr != nil {
		base = append(base, "rc", "error", "error", phaseErr)
		service.logger.Error("app rename phase failed", append(base, attrs...)...)
		return
	}
	base = append(base, "rc", "ok")
	service.logger.Info("app rename phase done", append(base, attrs...)...)
}

// Rename moves request.AppID to request.NewAppID. Order: validate, preflight dry run, directory lookups, dry
// run return, pending guard, create the new directory row, the transaction, delete the old directory row,
// recount. Every step is repeatable: a run that stopped after the commit is finished by repeating the call,
// which reports already_renamed.
//
// already_renamed means only "the old id has no rows and the new id has some"; it cannot tell a finished
// earlier run from a mistyped old id aimed at a live app. A repeat therefore never creates or deletes a
// directory row unless person-service already shows one of the two ids (neither: ErrDirectoryRowMissing), and
// deleting the old row is idempotent.
func (service *Service) Rename(ctx context.Context, request Request) (Result, error) {
	if validateErr := validateIDs(request.AppID, request.NewAppID); validateErr != nil {
		return Result{}, validateErr
	}
	if service.store == nil || service.directory == nil {
		service.logger.Error("app rename unavailable: missing dependency", "from", request.AppID, "to", request.NewAppID)
		return Result{}, fmt.Errorf("%w: missing dependency", ErrUnavailable)
	}

	overall := time.Now()
	service.logger.Info("app rename start", "from", request.AppID, "to", request.NewAppID, "dry_run", request.DryRun)
	result, renameErr := service.run(ctx, request)
	if renameErr != nil {
		service.logger.Error("app rename end",
			"from", request.AppID, "to", request.NewAppID, "rc", "error", "duration", time.Since(overall), "error", renameErr)
		return Result{}, renameErr
	}
	service.logger.Info("app rename end",
		"from", request.AppID, "to", request.NewAppID, "rc", "ok", "duration", time.Since(overall), "outcome", result.Outcome)
	return result, nil
}

func (service *Service) run(ctx context.Context, request Request) (Result, error) {
	phaseCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), service.timeout)
	defer cancel()

	started := time.Now()
	preflight, preflightErr := service.store.Rename(phaseCtx, request.AppID, request.NewAppID, true)
	if preflightErr != nil {
		service.phaseLog(request, "preflight", started, preflightErr)
		return Result{}, classifyStoreError("preflight", preflightErr)
	}
	service.phaseLog(request, "preflight", started, nil,
		"repeat", preflight.Repeat, "pending", preflight.PendingDeliveries, "held", preflight.HeldMessages)

	started = time.Now()
	displayName, description, newFound, lookupErr := service.directory.LookupApp(phaseCtx, request.NewAppID)
	oldFound := false
	if lookupErr == nil && !newFound {
		displayName, description, oldFound, lookupErr = service.directory.LookupApp(phaseCtx, request.AppID)
	}
	if lookupErr != nil {
		service.phaseLog(request, "directory_lookup", started, lookupErr)
		return Result{}, fmt.Errorf("%w: directory lookup: %v", ErrUnavailable, lookupErr)
	}
	service.phaseLog(request, "directory_lookup", started, nil,
		"new_found", newFound, "old_found", oldFound, "repeat", preflight.Repeat)
	if !newFound && !oldFound {
		return Result{}, ErrDirectoryRowMissing
	}

	result := Result{
		AppID: request.AppID, NewAppID: request.NewAppID, DryRun: request.DryRun,
		PendingDeliveries: preflight.PendingDeliveries, HeldMessages: preflight.HeldMessages,
	}
	if request.DryRun {
		result.Moved = preflight.Moved
		result.Outcome = OutcomeDryRun
		if preflight.Repeat {
			result.Outcome = OutcomeAlreadyRenamed
		}
		return result, nil
	}
	if preflight.PendingDeliveries > 0 || preflight.HeldMessages > 0 {
		return Result{}, fmt.Errorf("%w: %d pending, %d held", ErrPendingDeliveries,
			preflight.PendingDeliveries, preflight.HeldMessages)
	}

	if !newFound {
		started = time.Now()
		createErr := service.directory.CreateAppWithDescription(phaseCtx, request.NewAppID, displayName, description)
		if createErr != nil {
			service.phaseLog(request, "directory_create", started, createErr)
			return Result{}, fmt.Errorf("%w: directory create: %v", ErrUnavailable, createErr)
		}
		service.phaseLog(request, "directory_create", started, nil)
		result.Directory.Created = true
	}

	if preflight.Repeat {
		result.Outcome = OutcomeAlreadyRenamed
	} else {
		started = time.Now()
		renamed, txErr := service.store.Rename(phaseCtx, request.AppID, request.NewAppID, false)
		if txErr != nil {
			service.phaseLog(request, "rename_tx", started, txErr)
			if result.Directory.Created {
				service.compensate(phaseCtx, request)
			}
			return Result{}, classifyStoreError("rename", txErr)
		}
		service.phaseLog(request, "rename_tx", started, nil,
			"bindings", renamed.Moved.Bindings, "keys", renamed.Moved.Keys, "messages", renamed.Moved.Messages,
			"pending", renamed.PendingDeliveries, "held", renamed.HeldMessages)
		result.Moved = renamed.Moved
		result.PendingDeliveries = renamed.PendingDeliveries
		result.HeldMessages = renamed.HeldMessages
		result.Outcome = OutcomeRenamed
	}

	started = time.Now()
	if deleteErr := service.directory.DeleteApp(phaseCtx, request.AppID); deleteErr != nil {
		service.phaseLog(request, "directory_delete", started, deleteErr)
		return Result{}, fmt.Errorf("%w: directory delete: %v", ErrDirectoryCleanup, deleteErr)
	}
	service.phaseLog(request, "directory_delete", started, nil)
	result.Directory.Deleted = true

	started = time.Now()
	leftover, recountErr := service.store.CountOldRows(phaseCtx, request.AppID)
	if recountErr != nil {
		service.phaseLog(request, "recount", started, recountErr)
		return result, nil
	}
	service.phaseLog(request, "recount", started, nil)
	result.LeftoverOnOldID = leftover
	if leftover != (Moved{}) {
		service.logger.Error("app rename leftover rows on old id", "from", request.AppID, "to", request.NewAppID,
			"bindings", leftover.Bindings, "keys", leftover.Keys, "registration_requests", leftover.RegistrationRequests,
			"personal_destinations", leftover.PersonalDestinations, "personal_opt_ins", leftover.PersonalOptIns,
			"heartbeat_checks", leftover.HeartbeatChecks, "shared_destinations", leftover.SharedDestinations,
			"messages", leftover.Messages)
	}
	return result, nil
}

// compensate removes the new directory row this call created after a failed transaction, but only when a
// recount proves the old id still has rows (the transaction did not commit). A zero recount or a recount error
// keeps the new row, because the commit may have succeeded and a repeat call must finish the job. It never
// replaces the error the caller returns. It runs on the same phase context, so after a transaction that failed
// on the 30 s deadline the recount fails too and the new row is kept until a repeat call (the safe side).
func (service *Service) compensate(ctx context.Context, request Request) {
	started := time.Now()
	remaining, recountErr := service.store.CountOldRows(ctx, request.AppID)
	if recountErr != nil {
		service.phaseLog(request, "directory_compensate", started,
			fmt.Errorf("skipped, recount failed: %w", recountErr))
		return
	}
	if remaining == (Moved{}) {
		service.phaseLog(request, "directory_compensate", started, errors.New("skipped, old id has no rows"))
		return
	}
	if deleteErr := service.directory.DeleteApp(ctx, request.NewAppID); deleteErr != nil {
		service.phaseLog(request, "directory_compensate", started, deleteErr)
		return
	}
	service.phaseLog(request, "directory_compensate", started, nil)
}
