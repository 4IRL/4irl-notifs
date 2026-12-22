//go:build integration

package registry_test

import (
	"context"
	"errors"
	"slices"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
)

// mustShareDestination inserts a share row directly into the table, bypassing
// the operator endpoint.
func mustShareDestination(
	ctx context.Context, testInstance *testing.T, pool *pgxpool.Pool, destinationID int64, appID string,
) {
	testInstance.Helper()
	if _, err := pool.Exec(ctx,
		`INSERT INTO destination_shared_apps (destination_id, app_id) VALUES ($1, $2)`, destinationID, appID); err != nil {
		testInstance.Fatalf("share destination %d with %s: %v", destinationID, appID, err)
	}
}

func TestSharedDestinationLoadsOnEveryRead(testInstance *testing.T) {
	ctx, store, pool := newTestStore(testInstance)
	hook := mustInsertAppOwnedDestination(ctx, testInstance, store, usableAppHook, usableOwnerApp)
	if len(hook.SharedApps) != 0 || hook.SharedApps == nil {
		testInstance.Fatalf("fresh destination SharedApps = %#v, want empty non-nil", hook.SharedApps)
	}
	mustShareDestination(ctx, testInstance, pool, hook.ID, usableOtherApp)
	mustShareDestination(ctx, testInstance, pool, hook.ID, "app_0")

	got, err := store.GetDestination(ctx, usableAppHook)
	if err != nil || !slices.Equal(got.SharedApps, []string{"app_0", usableOtherApp}) {
		testInstance.Fatalf("GetDestination = (%v, %v), want sorted shares", got.SharedApps, err)
	}
}

func TestRouteMayLinkASharedDestinationOnlyForTheExactApp(testInstance *testing.T) {
	ctx, store, pool := newTestStore(testInstance)
	hook := mustInsertAppOwnedDestination(ctx, testInstance, store, usableAppHook, usableOwnerApp)
	mustShareDestination(ctx, testInstance, pool, hook.ID, usableOtherApp)

	for _, pattern := range []string{"*", "app_*", "app_b*", "app_c"} {
		_, err := store.InsertRoute(ctx, registry.StoredRoute{
			AppPattern: pattern, ChannelPattern: "*", DestinationNames: []string{usableAppHook}, Enabled: true,
		})
		if !errors.Is(err, registry.ErrUnknownDestination) {
			testInstance.Fatalf("pattern %q: error = %v, want ErrUnknownDestination", pattern, err)
		}
	}
	if _, err := store.InsertRoute(ctx, registry.StoredRoute{
		AppPattern: usableOtherApp, ChannelPattern: "*", DestinationNames: []string{usableAppHook}, Enabled: true,
	}); err != nil {
		testInstance.Fatalf("exact shared app route: %v", err)
	}

	// UpdateRoute: the shared app's route keeps working, and widening it is refused.
	route := mustInsertRoute(ctx, testInstance, store, usableOtherApp, "other", []string{usableAppHook})
	if _, err := store.UpdateRoute(ctx, route.ID, func(current registry.StoredRoute) (registry.StoredRoute, error) {
		current.ChannelPattern = "renamed"
		return current, nil
	}); err != nil {
		testInstance.Fatalf("re-resolving a shared route: %v", err)
	}
	_, widenErr := store.UpdateRoute(ctx, route.ID, func(current registry.StoredRoute) (registry.StoredRoute, error) {
		current.AppPattern = "*"
		return current, nil
	})
	if !errors.Is(widenErr, registry.ErrUnknownDestination) {
		testInstance.Fatalf("widening a shared route: error = %v, want ErrUnknownDestination", widenErr)
	}
}

func TestShareOnAnOperatorRowGrantsNothing(testInstance *testing.T) {
	ctx, store, pool := newTestStore(testInstance)
	operatorHook := mustInsertDestination(ctx, testInstance, store, usableSharedHook)
	mustShareDestination(ctx, testInstance, pool, operatorHook.ID, usableOtherApp)

	// Still usable by an exact app (operator rows are open to all), but the wildcard
	// and share rules are untouched: a wildcard route links it exactly as before.
	if _, err := store.InsertRoute(ctx, registry.StoredRoute{
		AppPattern: "*", ChannelPattern: "*", DestinationNames: []string{usableSharedHook}, Enabled: true,
	}); err != nil {
		testInstance.Fatalf("wildcard route to an operator row: %v", err)
	}
	if operatorHook.UsableBy("") != registry.DestinationUsableBy(registry.OwnerOperator, nil, nil, "") {
		testInstance.Fatal("a share changed the operator-owned rule")
	}
}
