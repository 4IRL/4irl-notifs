//go:build integration

package heartbeat_test

import (
	"errors"
	"testing"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/heartbeat"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
)

// shareDestination inserts a share row directly into the table, bypassing the
// operator endpoint.
func (stack fixture) shareDestination(testInstance *testing.T, name string, appID string) {
	testInstance.Helper()
	if _, err := stack.pool.Exec(stack.ctx,
		`INSERT INTO destination_shared_apps (destination_id, app_id)
SELECT id, $2 FROM destinations WHERE name = $1`, name, appID); err != nil {
		testInstance.Fatalf("share %s with %s: %v", name, appID, err)
	}
}

// TestSharedDestinationLetsAnotherAppsCheckLinkIt is the reported bug: a check
// for chores4irl alerting chores4irlbackup_ops (owned by chores4irlbackup).
func TestSharedDestinationLetsAnotherAppsCheckLinkIt(testInstance *testing.T) {
	stack := newFixture(testInstance)
	stack.appOwnedDestination(testInstance, "chores4irlbackup_ops", "chores4irlbackup")
	newCheck := heartbeat.NewCheck{
		AppID: "chores4irl", Name: "nightly", PeriodSeconds: 600, GraceSeconds: 300,
		DestinationNames: []string{"chores4irlbackup_ops"},
	}

	if _, err := stack.store.Create(stack.ctx, newCheck, created); !errors.Is(err, registry.ErrUnknownDestination) {
		testInstance.Fatalf("create without a share: error = %v, want ErrUnknownDestination", err)
	}

	stack.shareDestination(testInstance, "chores4irlbackup_ops", "chores4irl")
	stored, err := stack.store.Create(stack.ctx, newCheck, created)
	if err != nil || len(stored.Destinations) != 1 {
		testInstance.Fatalf("create with a share = (%+v, %v)", stored, err)
	}

	// An unrelated PATCH re-resolves the links and keeps working while shared.
	period := 1200
	patched, patchErr := stack.store.Patch(stack.ctx, stored.ID, heartbeat.CheckPatch{PeriodSeconds: &period}, created)
	if patchErr != nil || patched.PeriodSeconds != period {
		testInstance.Fatalf("patch period while shared = (%+v, %v)", patched, patchErr)
	}

	// A third app is not shared with and keeps the foreign-equals-missing answer.
	_, otherErr := stack.store.Create(stack.ctx, heartbeat.NewCheck{
		AppID: "third", Name: "nightly", PeriodSeconds: 600, GraceSeconds: 300,
		DestinationNames: []string{"chores4irlbackup_ops"},
	}, created)
	if !errors.Is(otherErr, registry.ErrUnknownDestination) {
		testInstance.Fatalf("unshared app: error = %v, want ErrUnknownDestination", otherErr)
	}
}
