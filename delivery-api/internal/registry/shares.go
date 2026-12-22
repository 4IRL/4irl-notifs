package registry

import (
	"context"
	"errors"
)

// WithAppLookup sets the known-app lookup AddSharedApp checks before sharing a destination with an app. Nil
// (the default) means sharing fails closed with ErrAppLookupUnavailable.
func WithAppLookup(lookup AppLookup) Option {
	return func(service *Service) { service.apps = lookup }
}

// appKnownCheck builds the in-transaction known-app check: a lookup error or a missing lookup is
// ErrAppLookupUnavailable (fail closed), a clean false is ErrUnknownApp.
func (service *Service) appKnownCheck(appID string) func(context.Context) error {
	return func(ctx context.Context) error {
		if service.apps == nil {
			return ErrAppLookupUnavailable
		}
		known, lookupErr := service.apps.Exists(ctx, appID)
		if lookupErr != nil {
			service.logger.ErrorContext(ctx, "shared app lookup failed", "app_id", appID, "error", lookupErr)
			return ErrAppLookupUnavailable
		}
		if !known {
			return ErrUnknownApp
		}
		return nil
	}
}

// AddSharedApp lets appID use the named app-owned destination (the operator's "also usable by" list). A
// malformed app id is a *ValidationError before anything is read; the rest of the contract is in the store.
func (service *Service) AddSharedApp(ctx context.Context, name, appID string) (AdminDestinationView, error) {
	if validateErr := validateOwnerAppID(appID); validateErr != nil {
		return AdminDestinationView{}, validateErr
	}
	stored, storeErr := service.store.AddSharedApp(ctx, name, appID, service.appKnownCheck(appID))
	if storeErr != nil {
		return AdminDestinationView{}, storeErr
	}
	service.logger.InfoContext(ctx, "destination shared", "destination", name, "app_id", appID)
	return service.committedAdminView(ctx, stored), nil
}

// RemoveSharedApp removes appID from the named destination's share list. It is refused with
// *SharedAppInUseError while that app's checks or routes still link the destination.
func (service *Service) RemoveSharedApp(ctx context.Context, name, appID string) (AdminDestinationView, error) {
	stored, storeErr := service.store.RemoveSharedApp(ctx, name, appID)
	if storeErr != nil {
		var inUse *SharedAppInUseError
		if errors.As(storeErr, &inUse) {
			service.logger.WarnContext(ctx, "destination unshare refused: app still uses it",
				"destination", name, "app_id", appID, "checks", inUse.Checks, "routes", inUse.Routes)
		}
		return AdminDestinationView{}, storeErr
	}
	service.logger.InfoContext(ctx, "destination unshared", "destination", name, "app_id", appID,
		"note", "in-flight messages are not counted")
	return service.committedAdminView(ctx, stored), nil
}
