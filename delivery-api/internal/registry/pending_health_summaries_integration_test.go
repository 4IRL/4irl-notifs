//go:build integration

package registry_test

import (
	"context"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
)

// pendingSeed describes a destination row for the pending-health tests.
type pendingSeed struct {
	name    string
	kind    string
	pending bool
	enabled bool
	ownerID *string
}

func mustInsertPendingSeed(
	ctx context.Context, testInstance *testing.T, store *registry.PGStore, seed pendingSeed,
) registry.StoredDestination {
	testInstance.Helper()
	destination := sampleDestination(seed.name)
	destination.Type = registry.TypeWebhook
	destination.Kind = seed.kind
	destination.Enabled = seed.enabled
	if !seed.enabled {
		operator := registry.ActorOperator
		destination.DisabledBy = &operator
	}
	if seed.pending {
		// A pending row has no secrets and no filled_by (the check constraints require both).
		destination.SealedSecrets = nil
	}
	if seed.ownerID != nil {
		destination.OwnerKind = registry.OwnerApp
		destination.OwnerAppID = seed.ownerID
	}
	inserted, err := store.InsertDestination(ctx, destination)
	if err != nil {
		testInstance.Fatalf("insert %s: %v", seed.name, err)
	}
	return inserted
}

func seedParked(
	ctx context.Context, testInstance *testing.T, pool *pgxpool.Pool,
	key string, destinationID int64, createdAt time.Time, parkedAt time.Time,
) {
	testInstance.Helper()
	seedSummaryDelivery(ctx, testInstance, pool, key, destinationID, "parked", createdAt, &parkedAt)
}

func TestPendingHealthSummariesListsOnlyPendingHealthWithParked(testInstance *testing.T) {
	ctx, store, pool := newTestStore(testInstance)
	base := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	ownerApp := "ph"

	listed := mustInsertPendingSeed(ctx, testInstance, store,
		pendingSeed{name: "ph_listed", kind: registry.KindHealth, pending: true, enabled: true, ownerID: &ownerApp})
	disabled := mustInsertPendingSeed(ctx, testInstance, store,
		pendingSeed{name: "ph_disabled", kind: registry.KindHealth, pending: true, enabled: false})
	business := mustInsertPendingSeed(ctx, testInstance, store,
		pendingSeed{name: "ph_business", kind: registry.KindBusiness, pending: true, enabled: true})
	hasURL := mustInsertPendingSeed(ctx, testInstance, store,
		pendingSeed{name: "ph_has_url", kind: registry.KindHealth, pending: false, enabled: true})
	noParked := mustInsertPendingSeed(ctx, testInstance, store,
		pendingSeed{name: "ph_no_parked", kind: registry.KindHealth, pending: true, enabled: true})

	// listed: the older parked_at has the newer created_at, so min(created_at) would pick the wrong clock.
	olderParkedAt := base.Add(-5 * time.Hour)
	seedParked(ctx, testInstance, pool, "listed_old", listed.ID, base.Add(-1*time.Hour), olderParkedAt)
	seedParked(ctx, testInstance, pool, "listed_new", listed.ID, base.Add(-9*time.Hour), base.Add(-2*time.Hour))
	disabledParkedAt := base.Add(-3 * time.Hour)
	seedParked(ctx, testInstance, pool, "disabled_park", disabled.ID, base.Add(-3*time.Hour), disabledParkedAt)
	seedParked(ctx, testInstance, pool, "business_park", business.ID, base, base.Add(-10*time.Hour))
	seedParked(ctx, testInstance, pool, "url_park", hasURL.ID, base, base.Add(-10*time.Hour))
	seedSummaryDelivery(ctx, testInstance, pool, "np_pending", noParked.ID, "pending", base, nil)
	seedSummaryDelivery(ctx, testInstance, pool, "np_dead", noParked.ID, "dead", base, nil)
	seedSummaryDelivery(ctx, testInstance, pool, "np_delivered", noParked.ID, "delivered", base, nil)

	summaries, more, err := store.PendingHealthSummaries(ctx, 20)
	if err != nil {
		testInstance.Fatalf("PendingHealthSummaries: %v", err)
	}
	if more != 0 || len(summaries) != 2 {
		testInstance.Fatalf("got %d summaries, more %d; want 2 and 0: %+v", len(summaries), more, summaries)
	}
	first, second := summaries[0], summaries[1]
	if first.DestinationID != listed.ID || first.WaitingCount != 2 || !first.OldestWaitingAt.Equal(olderParkedAt) ||
		!first.Enabled || first.OwnerAppID == nil || *first.OwnerAppID != ownerApp || first.Name != "ph_listed" {
		testInstance.Errorf("first = %+v, want listed with count 2 and oldest %v", first, olderParkedAt)
	}
	if second.DestinationID != disabled.ID || second.Enabled || second.OwnerAppID != nil ||
		second.WaitingCount != 1 || !second.OldestWaitingAt.Equal(disabledParkedAt) {
		testInstance.Errorf("second = %+v, want disabled operator-owned with count 1", second)
	}
}

func TestPendingHealthSummariesLimitOrderAndMore(testInstance *testing.T) {
	ctx, store, pool := newTestStore(testInstance)
	base := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	tiedParkedAt := base.Add(-2 * time.Hour)

	newest := mustInsertPendingSeed(ctx, testInstance, store,
		pendingSeed{name: "ph_a_newest", kind: registry.KindHealth, pending: true, enabled: true})
	tiedFirst := mustInsertPendingSeed(ctx, testInstance, store,
		pendingSeed{name: "ph_b_tied_first", kind: registry.KindHealth, pending: true, enabled: true})
	tiedSecond := mustInsertPendingSeed(ctx, testInstance, store,
		pendingSeed{name: "ph_c_tied_second", kind: registry.KindHealth, pending: true, enabled: true})
	oldest := mustInsertPendingSeed(ctx, testInstance, store,
		pendingSeed{name: "ph_d_oldest", kind: registry.KindHealth, pending: true, enabled: true})
	seedParked(ctx, testInstance, pool, "newest", newest.ID, base, base.Add(-1*time.Hour))
	seedParked(ctx, testInstance, pool, "tied_first", tiedFirst.ID, base, tiedParkedAt)
	seedParked(ctx, testInstance, pool, "tied_second", tiedSecond.ID, base, tiedParkedAt)
	seedParked(ctx, testInstance, pool, "oldest", oldest.ID, base, base.Add(-6*time.Hour))

	summaries, more, err := store.PendingHealthSummaries(ctx, 3)
	if err != nil {
		testInstance.Fatalf("PendingHealthSummaries: %v", err)
	}
	wantIDs := []int64{oldest.ID, tiedFirst.ID, tiedSecond.ID}
	if len(summaries) != len(wantIDs) || more != 1 {
		testInstance.Fatalf("got %d summaries, more %d; want 3 and 1", len(summaries), more)
	}
	for index, wantID := range wantIDs {
		if summaries[index].DestinationID != wantID {
			testInstance.Errorf("summaries[%d] id = %d, want %d", index, summaries[index].DestinationID, wantID)
		}
	}
}

func TestPendingHealthSummariesEmptyAndBadLimit(testInstance *testing.T) {
	ctx, store, _ := newTestStore(testInstance)
	summaries, more, err := store.PendingHealthSummaries(ctx, 20)
	if err != nil || len(summaries) != 0 || more != 0 {
		testInstance.Errorf("empty result = %v, %d, %v; want none, 0, nil", summaries, more, err)
	}
	for _, limit := range []int{0, -1} {
		if _, _, limitErr := store.PendingHealthSummaries(ctx, limit); limitErr == nil {
			testInstance.Errorf("limit %d returned no error", limit)
		}
	}
}
