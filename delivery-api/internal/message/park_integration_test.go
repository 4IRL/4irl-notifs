//go:build integration

package message_test

import (
	"context"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/message"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
)

const (
	parkTTL          = 7 * 24 * time.Hour
	parkBlockedGrace = 300 * time.Millisecond
	parkWaitBudget   = 10 * time.Second
)

var parkNow = time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)

type parkFixture struct {
	ctx           context.Context
	store         *message.PGStore
	registryStore *registry.PGStore
	pool          *pgxpool.Pool
}

func newParkFixture(testInstance *testing.T) parkFixture {
	testInstance.Helper()
	ctx, store, registryStore, pool := newMessageStore(testInstance)
	return parkFixture{ctx: ctx, store: store, registryStore: registryStore, pool: pool}
}

// pendingTarget inserts a destination with no URL secret.
func (fixture parkFixture) pendingTarget(testInstance *testing.T, name string, enabled bool) (message.DeliveryTarget, int64) {
	testInstance.Helper()
	destination, err := fixture.registryStore.InsertDestination(fixture.ctx, registry.StoredDestination{
		Name: name, Type: registry.TypeWebhook, Config: map[string]string{}, Enabled: enabled,
		Kind: registry.KindBusiness,
	})
	if err != nil {
		testInstance.Fatalf("insert pending destination %s: %v", name, err)
	}
	return message.DeliveryTarget{
		DestinationID: &destination.ID, DestinationName: destination.Name, DestinationType: destination.Type,
	}, destination.ID
}

func (fixture parkFixture) delivery(testInstance *testing.T, key string, target message.DeliveryTarget) int64 {
	testInstance.Helper()
	stored, _, insertErr := fixture.store.InsertMessage(fixture.ctx, sampleEnvelope(key), []message.DeliveryTarget{target})
	if insertErr != nil {
		testInstance.Fatalf("InsertMessage %s: %v", key, insertErr)
	}
	return stored.Deliveries[0].ID
}

func (fixture parkFixture) request(destinationID int64, now time.Time, maxParked int) message.ParkRequest {
	return message.ParkRequest{DestinationID: destinationID, Now: now, TTL: parkTTL, MaxParkedPerApp: maxParked}
}

type parkRow struct {
	state          string
	deadReason     *string
	attemptCount   int
	budgetAttempts int
	budgetStarted  time.Time
	nextAttempt    time.Time
	parkedUntil    *time.Time
	parkedAt       *time.Time
}

func (fixture parkFixture) row(testInstance *testing.T, deliveryID int64) parkRow {
	testInstance.Helper()
	var row parkRow
	scanErr := fixture.pool.QueryRow(fixture.ctx,
		`SELECT state, dead_reason, attempt_count, budget_attempts, budget_started_at, next_attempt_at, parked_until, parked_at
FROM message_deliveries WHERE id = $1`, deliveryID).
		Scan(&row.state, &row.deadReason, &row.attemptCount, &row.budgetAttempts, &row.budgetStarted,
			&row.nextAttempt, &row.parkedUntil, &row.parkedAt)
	if scanErr != nil {
		testInstance.Fatalf("load delivery %d: %v", deliveryID, scanErr)
	}
	return row
}

func (fixture parkFixture) attempts(testInstance *testing.T, deliveryID int64) []string {
	testInstance.Helper()
	rows, queryErr := fixture.pool.Query(fixture.ctx,
		`SELECT outcome || ':' || attempt_number || ':' || COALESCE(error, '') FROM delivery_attempts
WHERE delivery_id = $1 ORDER BY attempt_number`, deliveryID)
	if queryErr != nil {
		testInstance.Fatalf("load attempts: %v", queryErr)
	}
	defer rows.Close()
	var attempts []string
	for rows.Next() {
		var attempt string
		if scanErr := rows.Scan(&attempt); scanErr != nil {
			testInstance.Fatalf("scan attempt: %v", scanErr)
		}
		attempts = append(attempts, attempt)
	}
	return attempts
}

func (fixture parkFixture) fill(testInstance *testing.T, destinationID int64, enabled bool) {
	testInstance.Helper()
	if _, execErr := fixture.pool.Exec(fixture.ctx,
		`UPDATE destinations SET sealed_secrets = '\x01aabb', filled_by = 'operator', enabled = $2, disabled_by = CASE WHEN $2 THEN NULL ELSE 'operator' END, disabled_reason = CASE WHEN $2 THEN NULL ELSE 'test' END WHERE id = $1`, destinationID, enabled); execErr != nil {
		testInstance.Fatalf("fill destination: %v", execErr)
	}
}

type parkResult struct {
	outcome message.ParkOutcome
	err     error
}

func (fixture parkFixture) parkAsync(deliveryID int64, request message.ParkRequest) <-chan parkResult {
	results := make(chan parkResult, 1)
	go func() {
		outcome, err := fixture.store.ParkDelivery(fixture.ctx, deliveryID, request)
		results <- parkResult{outcome: outcome, err: err}
	}()
	return results
}

// waitForLockWaiters polls pg_stat_activity until want sessions wait on a lock.
func (fixture parkFixture) waitForLockWaiters(testInstance *testing.T, want int) {
	testInstance.Helper()
	deadline := time.Now().Add(parkWaitBudget)
	for time.Now().Before(deadline) {
		var waiting int
		if scanErr := fixture.pool.QueryRow(fixture.ctx,
			`SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'
AND (query LIKE '%FOR SHARE%' OR query LIKE '%parked_cap%')`).
			Scan(&waiting); scanErr != nil {
			testInstance.Fatalf("read lock waiters: %v", scanErr)
		}
		if waiting >= want {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	testInstance.Fatalf("fewer than %d sessions waiting on a lock", want)
}

func assertNotReturned(testInstance *testing.T, results <-chan parkResult) {
	testInstance.Helper()
	select {
	case result := <-results:
		testInstance.Fatalf("ParkDelivery returned early with %+v, want it blocked", result)
	case <-time.After(parkBlockedGrace):
	}
}

func awaitResult(testInstance *testing.T, results <-chan parkResult) parkResult {
	testInstance.Helper()
	select {
	case result := <-results:
		if result.err != nil {
			testInstance.Fatalf("ParkDelivery: %v", result.err)
		}
		return result
	case <-time.After(parkWaitBudget):
		testInstance.Fatalf("ParkDelivery did not return")
		return parkResult{}
	}
}

func mustBegin(ctx context.Context, testInstance *testing.T, pool *pgxpool.Pool) pgx.Tx {
	testInstance.Helper()
	tx, beginErr := pool.Begin(ctx)
	if beginErr != nil {
		testInstance.Fatalf("begin: %v", beginErr)
	}
	testInstance.Cleanup(func() { _ = tx.Rollback(context.Background()) })
	return tx
}

func TestParkDeliveryParksWithoutAnAttemptAndKeepsTheFirstExpiry(testInstance *testing.T) {
	fixture := newParkFixture(testInstance)
	target, destinationID := fixture.pendingTarget(testInstance, "park_basic", true)
	deliveryID := fixture.delivery(testInstance, "park-basic", target)
	before := fixture.row(testInstance, deliveryID)

	outcome, err := fixture.store.ParkDelivery(fixture.ctx, deliveryID, fixture.request(destinationID, parkNow, 10))
	if err != nil || outcome != message.ParkOutcomeParked {
		testInstance.Fatalf("ParkDelivery = %v, %v; want parked", outcome, err)
	}
	row := fixture.row(testInstance, deliveryID)
	if row.state != message.StateParked || row.attemptCount != 0 || row.budgetAttempts != before.budgetAttempts ||
		!row.budgetStarted.Equal(before.budgetStarted) {
		testInstance.Errorf("row after park = %+v, want parked with counters and budget untouched (before %+v)", row, before)
	}
	if row.parkedUntil == nil || !row.parkedUntil.Equal(parkNow.Add(parkTTL)) || row.parkedAt == nil || !row.parkedAt.Equal(parkNow) {
		testInstance.Errorf("clocks = until %v at %v, want until %v at %v", row.parkedUntil, row.parkedAt, parkNow.Add(parkTTL), parkNow)
	}
	if got := fixture.attempts(testInstance, deliveryID); len(got) != 0 {
		testInstance.Errorf("attempt rows = %v, want none", got)
	}

	// Force it back to pending and park again later: parked_until stays, parked_at moves.
	if _, execErr := fixture.pool.Exec(fixture.ctx,
		`UPDATE message_deliveries SET state = 'pending' WHERE id = $1`, deliveryID); execErr != nil {
		testInstance.Fatalf("force pending: %v", execErr)
	}
	later := parkNow.Add(48 * time.Hour)
	if outcome, err = fixture.store.ParkDelivery(fixture.ctx, deliveryID, fixture.request(destinationID, later, 10)); err != nil ||
		outcome != message.ParkOutcomeParked {
		testInstance.Fatalf("second ParkDelivery = %v, %v; want parked", outcome, err)
	}
	row = fixture.row(testInstance, deliveryID)
	if row.parkedUntil == nil || !row.parkedUntil.Equal(parkNow.Add(parkTTL)) || row.parkedAt == nil || !row.parkedAt.Equal(later) {
		testInstance.Errorf("re-park clocks = until %v at %v, want until %v at %v", row.parkedUntil, row.parkedAt, parkNow.Add(parkTTL), later)
	}
}

func TestParkDeliveryLeavesAFilledDestinationPendingAndDue(testInstance *testing.T) {
	for _, enabled := range []bool{true, false} {
		fixture := newParkFixture(testInstance)
		target, destinationID := fixture.pendingTarget(testInstance, "park_filled", true)
		deliveryID := fixture.delivery(testInstance, "park-filled", target)
		fixture.fill(testInstance, destinationID, enabled)
		if _, execErr := fixture.pool.Exec(fixture.ctx,
			`UPDATE message_deliveries SET next_attempt_at = $2 WHERE id = $1`, deliveryID, parkNow.Add(time.Hour)); execErr != nil {
			testInstance.Fatalf("lease the delivery: %v", execErr)
		}

		outcome, err := fixture.store.ParkDelivery(fixture.ctx, deliveryID, fixture.request(destinationID, parkNow, 10))
		if err != nil || outcome != message.ParkOutcomeLeftPending {
			testInstance.Fatalf("enabled=%v: ParkDelivery = %v, %v; want left pending", enabled, outcome, err)
		}
		row := fixture.row(testInstance, deliveryID)
		if row.state != message.StatePending || !row.nextAttempt.Equal(parkNow) || row.parkedAt != nil || row.attemptCount != 0 {
			testInstance.Errorf("enabled=%v: row = %+v, want pending, due at %v, not parked", enabled, row, parkNow)
		}
		if got := fixture.attempts(testInstance, deliveryID); len(got) != 0 {
			testInstance.Errorf("enabled=%v: attempt rows = %v, want none", enabled, got)
		}
	}
}

func TestParkDeliveryDeadLettersAGoneDestination(testInstance *testing.T) {
	fixture := newParkFixture(testInstance)
	target, destinationID := fixture.pendingTarget(testInstance, "park_gone", true)
	deliveryID := fixture.delivery(testInstance, "park-gone", target)
	if _, execErr := fixture.pool.Exec(fixture.ctx,
		`UPDATE message_deliveries SET attempt_count = 2 WHERE id = $1`, deliveryID); execErr != nil {
		testInstance.Fatalf("set attempt_count: %v", execErr)
	}
	if _, execErr := fixture.pool.Exec(fixture.ctx, `DELETE FROM destinations WHERE id = $1`, destinationID); execErr != nil {
		testInstance.Fatalf("delete destination: %v", execErr)
	}
	outcome, err := fixture.store.ParkDelivery(fixture.ctx, deliveryID, fixture.request(destinationID, parkNow, 10))
	if err != nil || outcome != message.ParkOutcomeDeadDestinationDeleted {
		testInstance.Fatalf("ParkDelivery = %v, %v; want dead destination deleted", outcome, err)
	}
	row := fixture.row(testInstance, deliveryID)
	if row.state != message.StateDead || row.deadReason == nil || *row.deadReason != message.DeadReasonDestinationDeleted ||
		row.attemptCount != 3 || row.budgetAttempts != 0 {
		testInstance.Errorf("row = %+v, want dead / destination_deleted, attempt_count 3, budget_attempts 0", row)
	}
	if got := fixture.attempts(testInstance, deliveryID); len(got) != 1 || got[0] != "terminal:3:destination no longer exists" {
		testInstance.Errorf("attempt rows = %v, want one terminal attempt 3", got)
	}
}

func TestParkDeliverySkipsARowThatIsNotPendingForTheRequestedDestination(testInstance *testing.T) {
	fixture := newParkFixture(testInstance)
	target, destinationID := fixture.pendingTarget(testInstance, "park_skip", true)
	_, otherID := fixture.pendingTarget(testInstance, "park_skip_other", true)

	parkedID := fixture.delivery(testInstance, "park-skip-parked", target)
	if outcome, err := fixture.store.ParkDelivery(fixture.ctx, parkedID, fixture.request(destinationID, parkNow, 10)); err != nil ||
		outcome != message.ParkOutcomeParked {
		testInstance.Fatalf("seed park = %v, %v", outcome, err)
	}
	deliveredID := fixture.delivery(testInstance, "park-skip-delivered", target)
	forceState(fixture.ctx, testInstance, fixture.pool, deliveredID, message.StateDelivered, nil, parkNow)
	mismatchID := fixture.delivery(testInstance, "park-skip-mismatch", target)

	cases := map[string]struct {
		deliveryID    int64
		destinationID int64
	}{
		"already parked":        {parkedID, destinationID},
		"delivered":             {deliveredID, destinationID},
		"different destination": {mismatchID, otherID},
	}
	for name, testCase := range cases {
		before := fixture.row(testInstance, testCase.deliveryID)
		outcome, err := fixture.store.ParkDelivery(fixture.ctx, testCase.deliveryID, fixture.request(testCase.destinationID, parkNow.Add(time.Hour), 10))
		if err != nil || outcome != message.ParkOutcomeSkipped {
			testInstance.Errorf("%s: ParkDelivery = %v, %v; want skipped", name, outcome, err)
		}
		after := fixture.row(testInstance, testCase.deliveryID)
		if after.state != before.state || after.attemptCount != before.attemptCount ||
			!after.nextAttempt.Equal(before.nextAttempt) || (after.parkedAt == nil) != (before.parkedAt == nil) ||
			(after.parkedAt != nil && !after.parkedAt.Equal(*before.parkedAt)) {
			testInstance.Errorf("%s: row changed: before %+v, after %+v", name, before, after)
		}
		if got := fixture.attempts(testInstance, testCase.deliveryID); len(got) != 0 {
			testInstance.Errorf("%s: attempt rows = %v, want none", name, got)
		}
	}
}

func TestParkDeliveryDeadLettersAtTheAppCap(testInstance *testing.T) {
	fixture := newParkFixture(testInstance)
	target, destinationID := fixture.pendingTarget(testInstance, "park_cap", true)
	first := fixture.delivery(testInstance, "park-cap-1", target)
	second := fixture.delivery(testInstance, "park-cap-2", target)
	// A third delivery that already spent two attempts: its dead-letter attempt is number 3.
	third := fixture.delivery(testInstance, "park-cap-3", target)
	if _, execErr := fixture.pool.Exec(fixture.ctx,
		`UPDATE message_deliveries SET attempt_count = 2 WHERE id = $1`, third); execErr != nil {
		testInstance.Fatalf("set attempt_count: %v", execErr)
	}
	if outcome, err := fixture.store.ParkDelivery(fixture.ctx, first, fixture.request(destinationID, parkNow, 1)); err != nil ||
		outcome != message.ParkOutcomeParked {
		testInstance.Fatalf("first park = %v, %v", outcome, err)
	}
	outcome, err := fixture.store.ParkDelivery(fixture.ctx, second, fixture.request(destinationID, parkNow, 1))
	if err != nil || outcome != message.ParkOutcomeDeadAtCap {
		testInstance.Fatalf("second park = %v, %v; want dead at cap", outcome, err)
	}
	row := fixture.row(testInstance, second)
	if row.state != message.StateDead || row.deadReason == nil || *row.deadReason != message.DeadReasonDestinationNeverRegistered ||
		row.attemptCount != 1 || row.budgetAttempts != 0 {
		testInstance.Errorf("row = %+v, want dead / destination_never_registered, attempt_count 1, budget_attempts 0", row)
	}
	if got := fixture.attempts(testInstance, second); len(got) != 1 || got[0] != "terminal:1:"+message.AttemptTextParkedCapReached {
		testInstance.Errorf("attempt rows = %v, want one terminal 'parked cap reached'", got)
	}
	if outcome, err = fixture.store.ParkDelivery(fixture.ctx, third, fixture.request(destinationID, parkNow, 1)); err != nil ||
		outcome != message.ParkOutcomeDeadAtCap {
		testInstance.Fatalf("third park = %v, %v; want dead at cap", outcome, err)
	}
	row = fixture.row(testInstance, third)
	if row.attemptCount != 3 || row.budgetAttempts != 0 {
		testInstance.Errorf("row = %+v, want attempt_count 3, budget_attempts 0", row)
	}
	if got := fixture.attempts(testInstance, third); len(got) != 1 || got[0] != "terminal:3:"+message.AttemptTextParkedCapReached {
		testInstance.Errorf("attempt rows = %v, want one terminal attempt number 3", got)
	}
}

func TestParkDeliveryCapIsSerializedByThePerAppParkedLock(testInstance *testing.T) {
	fixture := newParkFixture(testInstance)
	target, destinationID := fixture.pendingTarget(testInstance, "park_cap_race", true)
	seeded := fixture.delivery(testInstance, "park-cap-race-0", target)
	if outcome, err := fixture.store.ParkDelivery(fixture.ctx, seeded, fixture.request(destinationID, parkNow, 2)); err != nil ||
		outcome != message.ParkOutcomeParked {
		testInstance.Fatalf("seed park = %v, %v", outcome, err)
	}
	first := fixture.delivery(testInstance, "park-cap-race-1", target)
	second := fixture.delivery(testInstance, "park-cap-race-2", target)

	lockTx := mustBegin(fixture.ctx, testInstance, fixture.pool)
	if _, execErr := lockTx.Exec(fixture.ctx,
		`SELECT pg_advisory_xact_lock(hashtextextended('parked_cap:' || $1::text, 0))`, sampleEnvelope("x").AppID); execErr != nil {
		testInstance.Fatalf("take the parked cap lock: %v", execErr)
	}
	firstResults := fixture.parkAsync(first, fixture.request(destinationID, parkNow, 2))
	secondResults := fixture.parkAsync(second, fixture.request(destinationID, parkNow, 2))
	fixture.waitForLockWaiters(testInstance, 2)
	assertNotReturned(testInstance, firstResults)
	assertNotReturned(testInstance, secondResults)

	if commitErr := lockTx.Commit(fixture.ctx); commitErr != nil {
		testInstance.Fatalf("release the lock: %v", commitErr)
	}
	awaitResult(testInstance, firstResults)
	awaitResult(testInstance, secondResults)
	var parked, dead int
	for _, deliveryID := range []int64{first, second} {
		switch fixture.row(testInstance, deliveryID).state {
		case message.StateParked:
			parked++
		case message.StateDead:
			dead++
		}
	}
	if parked != 1 || dead != 1 {
		testInstance.Errorf("parked = %d, dead = %d, want exactly one of each", parked, dead)
	}
}

func TestParkDeliveryWaitsForAFillInFlightThenLeavesThePendingDelivery(testInstance *testing.T) {
	fixture := newParkFixture(testInstance)
	target, destinationID := fixture.pendingTarget(testInstance, "park_fill_race", true)
	deliveryID := fixture.delivery(testInstance, "park-fill-race", target)

	fillTx := mustBegin(fixture.ctx, testInstance, fixture.pool)
	if _, execErr := fillTx.Exec(fixture.ctx, `SELECT 1 FROM destinations WHERE id = $1 FOR UPDATE`, destinationID); execErr != nil {
		testInstance.Fatalf("lock destination: %v", execErr)
	}
	results := fixture.parkAsync(deliveryID, fixture.request(destinationID, parkNow, 10))
	fixture.waitForLockWaiters(testInstance, 1)
	assertNotReturned(testInstance, results)

	if _, execErr := fillTx.Exec(fixture.ctx, `UPDATE destinations SET sealed_secrets = '\x01aabb', filled_by = 'operator' WHERE id = $1`, destinationID); execErr != nil {
		testInstance.Fatalf("write the URL: %v", execErr)
	}
	if commitErr := fillTx.Commit(fixture.ctx); commitErr != nil {
		testInstance.Fatalf("commit the fill: %v", commitErr)
	}
	if got := awaitResult(testInstance, results).outcome; got != message.ParkOutcomeLeftPending {
		testInstance.Fatalf("outcome = %v, want left pending", got)
	}
	row := fixture.row(testInstance, deliveryID)
	if row.state != message.StatePending || row.parkedAt != nil || row.nextAttempt.After(parkNow) {
		testInstance.Errorf("row = %+v, want pending, not parked, next_attempt_at <= %v", row, parkNow)
	}
}

func TestParkDeliveryWaitsForADeleteInFlightThenDeadLetters(testInstance *testing.T) {
	fixture := newParkFixture(testInstance)
	target, destinationID := fixture.pendingTarget(testInstance, "park_delete_race", true)
	deliveryID := fixture.delivery(testInstance, "park-delete-race", target)

	deleteTx := mustBegin(fixture.ctx, testInstance, fixture.pool)
	if _, execErr := deleteTx.Exec(fixture.ctx, `DELETE FROM destinations WHERE id = $1`, destinationID); execErr != nil {
		testInstance.Fatalf("delete destination: %v", execErr)
	}
	results := fixture.parkAsync(deliveryID, fixture.request(destinationID, parkNow, 10))
	fixture.waitForLockWaiters(testInstance, 1)
	assertNotReturned(testInstance, results)

	if commitErr := deleteTx.Commit(fixture.ctx); commitErr != nil {
		testInstance.Fatalf("commit the delete: %v", commitErr)
	}
	if got := awaitResult(testInstance, results).outcome; got != message.ParkOutcomeDeadDestinationDeleted {
		testInstance.Fatalf("outcome = %v, want dead destination deleted", got)
	}
	row := fixture.row(testInstance, deliveryID)
	if row.state != message.StateDead || row.deadReason == nil || *row.deadReason != message.DeadReasonDestinationDeleted || row.parkedAt != nil {
		testInstance.Errorf("row = %+v, want dead / destination_deleted, never parked", row)
	}
	if got := fixture.attempts(testInstance, deliveryID); len(got) != 1 || got[0] != "terminal:1:destination no longer exists" {
		testInstance.Errorf("attempt rows = %v, want one terminal destination-deleted attempt", got)
	}
}

func TestParkDeliveryDoesNotWaitForAHeldInsert(testInstance *testing.T) {
	fixture := newParkFixture(testInstance)
	target, destinationID := fixture.pendingTarget(testInstance, "park_held", true)
	deliveryID := fixture.delivery(testInstance, "park-held", target)

	// A held insert holds the global held lock, then its app's held lock, until it commits.
	heldTx := mustBegin(fixture.ctx, testInstance, fixture.pool)
	if _, execErr := heldTx.Exec(fixture.ctx, `SELECT pg_advisory_xact_lock(hashtextextended('held_cap_total', 0))`); execErr != nil {
		testInstance.Fatalf("take the global held lock: %v", execErr)
	}
	if _, execErr := heldTx.Exec(fixture.ctx,
		`SELECT pg_advisory_xact_lock(hashtextextended('held_cap:' || $1::text, 0))`, sampleEnvelope("x").AppID); execErr != nil {
		testInstance.Fatalf("take the app held lock: %v", execErr)
	}
	results := fixture.parkAsync(deliveryID, fixture.request(destinationID, parkNow, 10))
	if got := awaitResult(testInstance, results).outcome; got != message.ParkOutcomeParked {
		testInstance.Fatalf("outcome = %v, want parked while the held tx is still open", got)
	}
	// A real held insert for the same app queues behind the open held tx, then completes once it commits.
	heldDone := make(chan error, 1)
	go func() {
		_, _, insertErr := fixture.store.InsertHeldMessage(fixture.ctx, heldEnvelopeFor("u4i", "park-held-real"), heldCaps(5, 10), parkNow)
		heldDone <- insertErr
	}()
	select {
	case insertErr := <-heldDone:
		testInstance.Fatalf("held insert returned (%v) while the held locks were still taken", insertErr)
	case <-time.After(parkBlockedGrace):
	}
	if commitErr := heldTx.Commit(fixture.ctx); commitErr != nil {
		testInstance.Fatalf("commit the held tx: %v", commitErr)
	}
	select {
	case insertErr := <-heldDone:
		if insertErr != nil {
			testInstance.Fatalf("held insert: %v", insertErr)
		}
	case <-time.After(parkWaitBudget):
		testInstance.Fatalf("held insert did not complete after the held tx committed")
	}
}

func TestReleaseParkedReleasesARowParkedAgainstAnActiveDestination(testInstance *testing.T) {
	fixture := newParkFixture(testInstance)
	target, destinationID := fixture.pendingTarget(testInstance, "park_release", true)
	deliveryID := fixture.delivery(testInstance, "park-release", target)
	if outcome, err := fixture.store.ParkDelivery(fixture.ctx, deliveryID, fixture.request(destinationID, parkNow, 10)); err != nil ||
		outcome != message.ParkOutcomeParked {
		testInstance.Fatalf("park = %v, %v", outcome, err)
	}
	if _, execErr := fixture.pool.Exec(fixture.ctx,
		`UPDATE message_deliveries SET budget_attempts = 3 WHERE id = $1`, deliveryID); execErr != nil {
		testInstance.Fatalf("set budget_attempts: %v", execErr)
	}

	if released, err := fixture.store.ReleaseParked(fixture.ctx, parkNow.Add(time.Minute), 10); err != nil || released != 0 {
		testInstance.Fatalf("ReleaseParked on a pending destination = %d, %v; want 0", released, err)
	}
	fixture.fill(testInstance, destinationID, true)
	later := parkNow.Add(time.Hour)
	if released, err := fixture.store.ReleaseParked(fixture.ctx, later, 10); err != nil || released != 1 {
		testInstance.Fatalf("ReleaseParked = %d, %v; want 1", released, err)
	}
	row := fixture.row(testInstance, deliveryID)
	if row.state != message.StatePending || !row.nextAttempt.Equal(later) || !row.budgetStarted.Equal(later) ||
		row.budgetAttempts != 0 || row.parkedUntil == nil || !row.parkedUntil.Equal(parkNow.Add(parkTTL)) {
		testInstance.Errorf("row = %+v, want pending, due and budget clock at %v, budget_attempts 0, parked_until kept", row, later)
	}
	if released, err := fixture.store.ReleaseParked(fixture.ctx, later, 10); err != nil || released != 0 {
		testInstance.Errorf("second ReleaseParked = %d, %v; want 0", released, err)
	}
}
