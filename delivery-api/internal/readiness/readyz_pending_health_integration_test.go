//go:build integration

package readiness

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/httpapi"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/migrate"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/pgtest"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
)

// pendingReadyzBody is the decoded /readyz fields these tests assert on.
type pendingReadyzBody struct {
	Status        string `json:"status"`
	PendingHealth struct {
		Available    bool `json:"available"`
		Destinations []struct {
			Name             string `json:"name"`
			WaitingCount     int    `json:"waiting_count"`
			OldestAgeSeconds int64  `json:"oldest_age_seconds"`
		} `json:"destinations"`
	} `json:"pending_health"`
	Held struct {
		Available bool `json:"available"`
		Stale     bool `json:"stale"`
	} `json:"held"`
}

// seedPendingHealthWithParked inserts a pending health destination and one parked delivery.
func seedPendingHealthWithParked(
	ctx context.Context, testInstance *testing.T, pool *pgxpool.Pool, parkedAt time.Time,
) {
	testInstance.Helper()
	destination, insertErr := registry.NewPGStore(pool).InsertDestination(ctx, registry.StoredDestination{
		Name: "ph_ready", Type: registry.TypeWebhook, Kind: registry.KindHealth,
		Config: map[string]string{"topic": "ph_ready"}, SealedSecrets: nil, Enabled: true,
	})
	if insertErr != nil {
		testInstance.Fatalf("insert pending health destination: %v", insertErr)
	}
	var messageID string
	if scanErr := pool.QueryRow(ctx,
		`INSERT INTO messages (app_id, channel, idempotency_key, payload) VALUES ('ph_app', 'alerts', 'ph-1', '{}') RETURNING id`,
	).Scan(&messageID); scanErr != nil {
		testInstance.Fatalf("insert message: %v", scanErr)
	}
	if _, execErr := pool.Exec(ctx,
		`INSERT INTO message_deliveries
  (message_id, destination_id, destination_name, destination_type, state, created_at, parked_at, parked_until)
VALUES ($1, $2, 'ph_ready', 'webhook', 'parked', $3, $3, $4)`,
		messageID, destination.ID, parkedAt, parkedAt.Add(7*24*time.Hour)); execErr != nil {
		testInstance.Fatalf("insert parked delivery: %v", execErr)
	}
}

func servePendingReadyz(
	testInstance *testing.T, checker *Checker, held httpapi.HeldReporter, pending httpapi.PendingHealthReporter,
) (string, pendingReadyzBody) {
	testInstance.Helper()
	server := httpapi.NewServer(httpapi.ServerConfig{Readiness: checker, Held: held, PendingHealth: pending})
	recorder := httptest.NewRecorder()
	server.Handler().ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/readyz", nil))
	var body pendingReadyzBody
	if decodeErr := json.Unmarshal(recorder.Body.Bytes(), &body); decodeErr != nil {
		testInstance.Fatalf("decode body %q: %v", recorder.Body.String(), decodeErr)
	}
	return recorder.Body.String(), body
}

func TestReadyzReportsPendingHealthDestination(testInstance *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), integrationTestBudget)
	defer cancel()
	pool := pgtest.IsolatedPool(ctx, testInstance)
	seedPendingHealthWithParked(ctx, testInstance, pool, time.Now().UTC().Add(-2*time.Hour))
	messageStore, heartbeatStore := newHeldStores(testInstance, pool)

	checker := NewChecker(pool, migrate.NewPGStore(pool), expectedVersion(testInstance))
	held := NewHeldCache(HeldConfig{Messages: messageStore, Alerts: heartbeatStore})
	pending := NewPendingHealthCache(PendingHealthConfig{Counter: registry.NewPGStore(pool)})

	raw, body := servePendingReadyz(testInstance, checker, held, pending)

	if !body.PendingHealth.Available || len(body.PendingHealth.Destinations) != 1 {
		testInstance.Fatalf("pending_health = %+v (body %s)", body.PendingHealth, raw)
	}
	destination := body.PendingHealth.Destinations[0]
	if destination.Name != "ph_ready" || destination.WaitingCount != 1 || destination.OldestAgeSeconds < 7000 {
		testInstance.Fatalf("destination = %+v (body %s)", destination, raw)
	}
}

func TestReadyzPendingHealthUnavailableWhenOnlyItsPoolIsClosed(testInstance *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), integrationTestBudget)
	defer cancel()
	livePool := pgtest.IsolatedPool(ctx, testInstance)
	pendingPool, pendingPoolErr := pgxpool.NewWithConfig(ctx, livePool.Config().Copy())
	if pendingPoolErr != nil {
		testInstance.Fatalf("open second pool: %v", pendingPoolErr)
	}
	testInstance.Cleanup(pendingPool.Close)
	// Positive control: the store answers while its pool is open.
	control := NewPendingHealthCache(PendingHealthConfig{Counter: registry.NewPGStore(pendingPool)})
	if snapshot := control.PendingHealthSnapshot(ctx); !snapshot.Available {
		testInstance.Fatal("control snapshot unavailable with the second pool open")
	}
	pending := NewPendingHealthCache(PendingHealthConfig{Counter: registry.NewPGStore(pendingPool)})
	pendingPool.Close()

	messageStore, heartbeatStore := newHeldStores(testInstance, livePool)
	held := NewHeldCache(HeldConfig{Messages: messageStore, Alerts: heartbeatStore})
	checker := NewChecker(livePool, migrate.NewPGStore(livePool), expectedVersion(testInstance))

	raw, body := servePendingReadyz(testInstance, checker, held, pending)

	if body.Status != "ok" {
		testInstance.Fatalf("status = %q (body %s)", body.Status, raw)
	}
	if !strings.Contains(raw, `"pending_health":{"available":false}`) {
		testInstance.Fatalf("body %s lacks the unavailable pending_health form", raw)
	}
	if !body.Held.Available || body.Held.Stale {
		testInstance.Fatalf("held = %+v, want available and not stale (body %s)", body.Held, raw)
	}
}
