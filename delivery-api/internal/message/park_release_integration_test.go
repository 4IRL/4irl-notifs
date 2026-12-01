//go:build integration

package message_test

import (
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/message"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
)

const (
	parkSweepLimit = 50
	parkLease      = time.Minute
)

// parkedState is the destination condition a parked row is built against.
type parkedState struct {
	name    string
	filled  bool // the destination has a URL
	enabled bool
	gone    bool // the destination row is deleted (destination_id becomes NULL)
}

// parkedRow builds a parked delivery against a destination in the given state and returns the delivery id and
// the destination id. The destination is written directly, so no fill-time release runs.
func (fixture parkFixture) parkedRow(testInstance *testing.T, key string, state parkedState) (int64, int64) {
	testInstance.Helper()
	target, destinationID := fixture.pendingTarget(testInstance, key, true)
	deliveryID := fixture.delivery(testInstance, key, target)
	if outcome, err := fixture.store.ParkDelivery(fixture.ctx, deliveryID, fixture.request(destinationID, parkNow, 10)); err != nil ||
		outcome != message.ParkOutcomeParked {
		testInstance.Fatalf("park %s = %v, %v", key, outcome, err)
	}
	if state.filled {
		fixture.fill(testInstance, destinationID, state.enabled)
	} else if !state.enabled {
		fixture.disable(testInstance, destinationID)
	}
	if state.gone {
		if _, execErr := fixture.pool.Exec(fixture.ctx, `DELETE FROM destinations WHERE id = $1`, destinationID); execErr != nil {
			testInstance.Fatalf("delete destination: %v", execErr)
		}
	}
	return deliveryID, destinationID
}

func (fixture parkFixture) disable(testInstance *testing.T, destinationID int64) {
	testInstance.Helper()
	if _, execErr := fixture.pool.Exec(fixture.ctx,
		`UPDATE destinations SET enabled = false, disabled_by = 'operator', disabled_reason = 'test' WHERE id = $1`,
		destinationID); execErr != nil {
		testInstance.Fatalf("disable destination: %v", execErr)
	}
}

func (fixture parkFixture) enable(testInstance *testing.T, destinationID int64) {
	testInstance.Helper()
	if _, execErr := fixture.pool.Exec(fixture.ctx,
		`UPDATE destinations SET enabled = true, disabled_by = NULL, disabled_reason = NULL WHERE id = $1`,
		destinationID); execErr != nil {
		testInstance.Fatalf("enable destination: %v", execErr)
	}
}

// fillThroughStore fills a destination through registry.PGStore.UpdateDestination, the path that releases.
func (fixture parkFixture) fillThroughStore(testInstance *testing.T, name string) int64 {
	testInstance.Helper()
	_, released, err := fixture.registryStore.UpdateDestination(fixture.ctx, name,
		func(current registry.StoredDestination) (registry.StoredDestination, error) {
			operator := registry.ActorOperator
			current.SealedSecrets = []byte{0x01, 0xAA}
			current.FilledBy = &operator
			return current, nil
		})
	if err != nil {
		testInstance.Fatalf("fill %s through the store: %v", name, err)
	}
	return released
}

func (fixture parkFixture) assertDead(testInstance *testing.T, deliveryID int64, wantReason, wantText string) {
	testInstance.Helper()
	row := fixture.row(testInstance, deliveryID)
	if row.state != message.StateDead || row.deadReason == nil || *row.deadReason != wantReason {
		testInstance.Errorf("row = %+v, want dead / %s", row, wantReason)
	}
	if row.attemptCount != 1 || row.budgetAttempts != 0 {
		testInstance.Errorf("counters = attempt %d budget %d, want 1 and 0", row.attemptCount, row.budgetAttempts)
	}
	want := "terminal:1:" + wantText
	if got := fixture.attempts(testInstance, deliveryID); len(got) != 1 || got[0] != want {
		testInstance.Errorf("attempt rows = %v, want exactly [%s]", got, want)
	}
}

var parkExpiryNow = parkNow.Add(parkTTL + time.Hour)

func TestFillThroughTheStoreReleasesParkedRowsOldestFirstAndKeepsParkedUntil(testInstance *testing.T) {
	fixture := newParkFixture(testInstance)
	target, destinationID := fixture.pendingTarget(testInstance, "rel_fill", true)
	first := fixture.delivery(testInstance, "rel-fill-1", target)
	second := fixture.delivery(testInstance, "rel-fill-2", target)
	for _, deliveryID := range []int64{first, second} {
		if outcome, err := fixture.store.ParkDelivery(fixture.ctx, deliveryID, fixture.request(destinationID, parkNow, 10)); err != nil ||
			outcome != message.ParkOutcomeParked {
			testInstance.Fatalf("park %d = %v, %v", deliveryID, outcome, err)
		}
	}
	if _, execErr := fixture.pool.Exec(fixture.ctx,
		`UPDATE message_deliveries SET budget_attempts = 4 WHERE id = ANY($1)`, []int64{first, second}); execErr != nil {
		testInstance.Fatalf("set budget_attempts: %v", execErr)
	}

	if released := fixture.fillThroughStore(testInstance, "rel_fill"); released != 2 {
		testInstance.Fatalf("released = %d, want 2", released)
	}
	firstRow, secondRow := fixture.row(testInstance, first), fixture.row(testInstance, second)
	for _, row := range []parkRow{firstRow, secondRow} {
		if row.state != message.StatePending || row.budgetAttempts != 0 || row.parkedUntil == nil ||
			!row.parkedUntil.Equal(parkNow.Add(parkTTL)) {
			testInstance.Errorf("row = %+v, want pending, budget_attempts 0, parked_until kept", row)
		}
	}
	if !firstRow.nextAttempt.Equal(secondRow.nextAttempt) || !firstRow.budgetStarted.Equal(secondRow.budgetStarted) {
		testInstance.Errorf("released rows have different clocks (%v/%v vs %v/%v), want one shared release time",
			firstRow.nextAttempt, firstRow.budgetStarted, secondRow.nextAttempt, secondRow.budgetStarted)
	}

	// Oldest first: both rows share next_attempt_at and ClaimDue breaks the tie by id.
	claimNow := time.Now().Add(time.Hour)
	firstClaim, found, err := fixture.store.ClaimDue(fixture.ctx, claimNow, parkLease)
	if err != nil || !found || firstClaim.Delivery.ID != first {
		testInstance.Fatalf("first claim = %d found %v err %v, want delivery %d", firstClaim.Delivery.ID, found, err, first)
	}
	secondClaim, found, err := fixture.store.ClaimDue(fixture.ctx, claimNow, parkLease)
	if err != nil || !found || secondClaim.Delivery.ID != second {
		testInstance.Fatalf("second claim = %d found %v err %v, want delivery %d", secondClaim.Delivery.ID, found, err, second)
	}

	if released := fixture.fillThroughStore(testInstance, "rel_fill"); released != 0 {
		testInstance.Errorf("second fill released %d, want 0", released)
	}
}

func TestUpdateDestinationReleasesNothingForDisableRotateOrAnUnfilledWrite(testInstance *testing.T) {
	fixture := newParkFixture(testInstance)
	tests := []struct {
		name   string
		state  parkedState
		mutate func(registry.StoredDestination) (registry.StoredDestination, error)
	}{
		{
			name:  "disable of a filled destination",
			state: parkedState{filled: true, enabled: true},
			mutate: func(current registry.StoredDestination) (registry.StoredDestination, error) {
				operator, reason := registry.ActorOperator, "off"
				current.Enabled, current.DisabledBy, current.DisabledReason = false, &operator, &reason
				return current, nil
			},
		},
		{
			name:  "secret rotate on a disabled destination",
			state: parkedState{filled: true, enabled: false},
			mutate: func(current registry.StoredDestination) (registry.StoredDestination, error) {
				current.SealedSecrets = []byte{0x01, 0xBB}
				return current, nil
			},
		},
		{
			name:  "config write on a URL-less destination",
			state: parkedState{filled: false, enabled: true},
			mutate: func(current registry.StoredDestination) (registry.StoredDestination, error) {
				current.Config = map[string]string{"note": "x"}
				return current, nil
			},
		},
	}
	for index, test := range tests {
		testInstance.Run(test.name, func(subTest *testing.T) {
			name := "rel_noop_" + string(rune('a'+index))
			deliveryID, _ := fixture.parkedRow(subTest, name, test.state)

			_, released, err := fixture.registryStore.UpdateDestination(fixture.ctx, name, test.mutate)

			if err != nil || released != 0 {
				subTest.Fatalf("UpdateDestination = %d, %v; want 0 released", released, err)
			}
			if row := fixture.row(subTest, deliveryID); row.state != message.StateParked {
				subTest.Errorf("state = %s, want parked", row.state)
			}
		})
	}
}

func TestFillingADisabledPendingDestinationThroughTheStoreReleasesNothingUntilItIsReEnabled(testInstance *testing.T) {
	fixture := newParkFixture(testInstance)
	deliveryID, _ := fixture.parkedRow(testInstance, "rel_fill_disabled", parkedState{})

	_, released, err := fixture.registryStore.UpdateDestination(fixture.ctx, "rel_fill_disabled",
		func(current registry.StoredDestination) (registry.StoredDestination, error) {
			operator := registry.ActorOperator
			current.SealedSecrets = []byte{0x01, 0xAA}
			current.FilledBy = &operator
			return current, nil
		})
	if err != nil || released != 0 {
		testInstance.Fatalf("fill while disabled = %d, %v; want 0 released", released, err)
	}
	if row := fixture.row(testInstance, deliveryID); row.state != message.StateParked {
		testInstance.Fatalf("state = %s, want parked", row.state)
	}

	_, released, err = fixture.registryStore.UpdateDestination(fixture.ctx, "rel_fill_disabled",
		func(current registry.StoredDestination) (registry.StoredDestination, error) {
			current.Enabled, current.DisabledBy, current.DisabledReason = true, nil, nil
			return current, nil
		})
	if err != nil || released != 1 {
		testInstance.Fatalf("re-enable = %d, %v; want 1 released", released, err)
	}
}

func TestReleaseParkedReleasesARowExactlyOnce(testInstance *testing.T) {
	fixture := newParkFixture(testInstance)
	// The fill committed but its release was skipped (the destination was written directly).
	deliveryID, _ := fixture.parkedRow(testInstance, "rel_once", parkedState{filled: true, enabled: true})
	releaseAt := parkNow.Add(time.Hour)

	if released, err := fixture.store.ReleaseParked(fixture.ctx, releaseAt, parkSweepLimit); err != nil || released != 1 {
		testInstance.Fatalf("first ReleaseParked = %d, %v; want 1", released, err)
	}
	first := fixture.row(testInstance, deliveryID)
	if released, err := fixture.store.ReleaseParked(fixture.ctx, releaseAt.Add(time.Hour), parkSweepLimit); err != nil || released != 0 {
		testInstance.Fatalf("second ReleaseParked = %d, %v; want 0", released, err)
	}
	second := fixture.row(testInstance, deliveryID)
	if !second.nextAttempt.Equal(first.nextAttempt) || !second.budgetStarted.Equal(first.budgetStarted) {
		testInstance.Errorf("clocks moved on the second run: %+v then %+v", first, second)
	}
}

func TestReEnablingAFilledDestinationThroughTheStoreReleasesItsParkedRows(testInstance *testing.T) {
	fixture := newParkFixture(testInstance)
	deliveryID, _ := fixture.parkedRow(testInstance, "rel_reenable", parkedState{filled: true, enabled: false})

	_, released, err := fixture.registryStore.UpdateDestination(fixture.ctx, "rel_reenable",
		func(current registry.StoredDestination) (registry.StoredDestination, error) {
			current.Enabled, current.DisabledBy, current.DisabledReason = true, nil, nil
			return current, nil
		})

	if err != nil || released != 1 {
		testInstance.Fatalf("re-enable = %d, %v; want 1 released", released, err)
	}
	if row := fixture.row(testInstance, deliveryID); row.state != message.StatePending {
		testInstance.Errorf("state = %s, want pending", row.state)
	}
}

func TestAFailingFillCommitReleasesNothing(testInstance *testing.T) {
	fixture := newParkFixture(testInstance)
	target, destinationID := fixture.pendingTarget(testInstance, "rel_rollback", true)
	deliveryID := fixture.delivery(testInstance, "rel-rollback", target)
	if outcome, err := fixture.store.ParkDelivery(fixture.ctx, deliveryID, fixture.request(destinationID, parkNow, 10)); err != nil ||
		outcome != message.ParkOutcomeParked {
		testInstance.Fatalf("park = %v, %v", outcome, err)
	}
	// A deferred constraint trigger fails at COMMIT, after the release UPDATE ran inside the fill's transaction.
	for _, statement := range []string{
		`CREATE FUNCTION fail_parked_release() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected commit failure'; END $$`,
		`CREATE CONSTRAINT TRIGGER fail_parked_release AFTER UPDATE ON message_deliveries DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW WHEN (OLD.state = 'parked' AND NEW.state = 'pending') EXECUTE FUNCTION fail_parked_release()`,
	} {
		if _, execErr := fixture.pool.Exec(fixture.ctx, statement); execErr != nil {
			testInstance.Fatalf("install fault: %v", execErr)
		}
	}

	_, released, err := fixture.registryStore.UpdateDestination(fixture.ctx, "rel_rollback",
		func(current registry.StoredDestination) (registry.StoredDestination, error) {
			operator := registry.ActorOperator
			current.SealedSecrets = []byte{0x01, 0xAA}
			current.FilledBy = &operator
			return current, nil
		})

	if err == nil || released != 0 || !strings.Contains(err.Error(), "injected commit failure") {
		testInstance.Fatalf("UpdateDestination = %d, %v; want a commit error and nothing released", released, err)
	}
	if row := fixture.row(testInstance, deliveryID); row.state != message.StateParked {
		testInstance.Errorf("state = %s, want parked after the rollback", row.state)
	}
	var sealed bool
	if scanErr := fixture.pool.QueryRow(fixture.ctx,
		`SELECT sealed_secrets IS NOT NULL FROM destinations WHERE id = $1`, destinationID).Scan(&sealed); scanErr != nil || sealed {
		testInstance.Errorf("destination sealed = %v, err %v; want the URL write rolled back", sealed, scanErr)
	}
}

func TestExpireParkedReasonByDestinationState(testInstance *testing.T) {
	tests := []struct {
		name       string
		state      parkedState
		wantReason string
		wantText   string
	}{
		{"filled and disabled", parkedState{filled: true, enabled: false}, message.DeadReasonDestinationDisabled, "destination is disabled"},
		{"disabled and URL-less", parkedState{filled: false, enabled: false}, message.DeadReasonDestinationNeverRegistered, "destination never registered within 7 days"},
		{"enabled and URL-less", parkedState{filled: false, enabled: true}, message.DeadReasonDestinationNeverRegistered, "destination never registered within 7 days"},
		{"destination gone (null destination_id)", parkedState{gone: true}, message.DeadReasonDestinationNeverRegistered, "destination never registered within 7 days"},
	}
	for index, test := range tests {
		testInstance.Run(test.name, func(subTest *testing.T) {
			fixture := newParkFixture(subTest)
			deliveryID, _ := fixture.parkedRow(subTest, "exp_reason_"+string(rune('a'+index)), test.state)

			expired, err := fixture.store.ExpireParked(fixture.ctx, parkExpiryNow, parkSweepLimit)

			if err != nil || expired != 1 {
				subTest.Fatalf("ExpireParked = %d, %v; want 1", expired, err)
			}
			fixture.assertDead(subTest, deliveryID, test.wantReason, test.wantText)
		})
	}
}

func TestExpireParkedLeavesARowThatIsNotYetDue(testInstance *testing.T) {
	fixture := newParkFixture(testInstance)
	deliveryID, _ := fixture.parkedRow(testInstance, "exp_not_due", parkedState{enabled: true})

	expired, err := fixture.store.ExpireParked(fixture.ctx, parkNow.Add(parkTTL-time.Second), parkSweepLimit)

	if err != nil || expired != 0 {
		testInstance.Fatalf("ExpireParked = %d, %v; want 0", expired, err)
	}
	row := fixture.row(testInstance, deliveryID)
	if row.state != message.StateParked || row.attemptCount != 0 {
		testInstance.Errorf("row = %+v, want parked with attempt_count 0", row)
	}
	if got := fixture.attempts(testInstance, deliveryID); len(got) != 0 {
		testInstance.Errorf("attempt rows = %v, want none", got)
	}
}

func TestReleaseWinsOverExpiryInEitherOrder(testInstance *testing.T) {
	orders := []struct {
		name         string
		expireFirst  bool
		releaseFirst bool
	}{
		{name: "expire then release", expireFirst: true},
		{name: "release then expire", releaseFirst: true},
	}
	states := []struct {
		name       string
		state      parkedState
		wantState  string
		wantReason string
	}{
		{"active destination", parkedState{filled: true, enabled: true}, message.StatePending, ""},
		{"disabled destination", parkedState{filled: true, enabled: false}, message.StateDead, message.DeadReasonDestinationDisabled},
		{"URL-less destination", parkedState{enabled: true}, message.StateDead, message.DeadReasonDestinationNeverRegistered},
		{"disabled and URL-less destination", parkedState{}, message.StateDead, message.DeadReasonDestinationNeverRegistered},
		{"null destination", parkedState{gone: true}, message.StateDead, message.DeadReasonDestinationNeverRegistered},
	}
	for _, order := range orders {
		for index, state := range states {
			testInstance.Run(order.name+"/"+state.name, func(subTest *testing.T) {
				fixture := newParkFixture(subTest)
				deliveryID, _ := fixture.parkedRow(subTest, "rwe_"+string(rune('a'+index)), state.state)
				sweeps := []func(){
					func() {
						if _, err := fixture.store.ExpireParked(fixture.ctx, parkExpiryNow, parkSweepLimit); err != nil {
							subTest.Fatalf("ExpireParked: %v", err)
						}
					},
					func() {
						if _, err := fixture.store.ReleaseParked(fixture.ctx, parkExpiryNow, parkSweepLimit); err != nil {
							subTest.Fatalf("ReleaseParked: %v", err)
						}
					},
				}
				if order.releaseFirst {
					sweeps[0], sweeps[1] = sweeps[1], sweeps[0]
				}
				sweeps[0]()
				sweeps[1]()

				row := fixture.row(subTest, deliveryID)
				if row.state != state.wantState {
					subTest.Fatalf("state = %s, want %s", row.state, state.wantState)
				}
				if state.wantReason != "" && (row.deadReason == nil || *row.deadReason != state.wantReason) {
					subTest.Errorf("dead_reason = %v, want %s", row.deadReason, state.wantReason)
				}
			})
		}
	}
}

func TestDisabledWhilePendingStaysParkedOnTheOriginalClock(testInstance *testing.T) {
	fixture := newParkFixture(testInstance)
	deliveryID, destinationID := fixture.parkedRow(testInstance, "dis_pending", parkedState{enabled: false})
	// The URL arrives while the destination stays disabled.
	if _, execErr := fixture.pool.Exec(fixture.ctx,
		`UPDATE destinations SET sealed_secrets = '\x01aabb', filled_by = 'operator' WHERE id = $1`, destinationID); execErr != nil {
		testInstance.Fatalf("write the URL: %v", execErr)
	}
	beforeDue := parkNow.Add(parkTTL - time.Hour)

	if released, err := fixture.store.ReleaseParked(fixture.ctx, beforeDue, parkSweepLimit); err != nil || released != 0 {
		testInstance.Fatalf("ReleaseParked = %d, %v; want 0 on a disabled destination", released, err)
	}
	if expired, err := fixture.store.ExpireParked(fixture.ctx, beforeDue, parkSweepLimit); err != nil || expired != 0 {
		testInstance.Fatalf("ExpireParked before due = %d, %v; want 0", expired, err)
	}
	row := fixture.row(testInstance, deliveryID)
	if row.state != message.StateParked || row.parkedUntil == nil || !row.parkedUntil.Equal(parkNow.Add(parkTTL)) {
		testInstance.Fatalf("row = %+v, want parked with parked_until unchanged", row)
	}

	if expired, err := fixture.store.ExpireParked(fixture.ctx, parkExpiryNow, parkSweepLimit); err != nil || expired != 1 {
		testInstance.Fatalf("ExpireParked past due = %d, %v; want 1 on the original clock", expired, err)
	}
	fixture.assertDead(testInstance, deliveryID, message.DeadReasonDestinationDisabled, "destination is disabled")

	// Separately: re-enabling a filled destination releases the waiting row.
	secondID, secondDestination := fixture.parkedRow(testInstance, "dis_pending_reenable", parkedState{filled: true, enabled: false})
	fixture.enable(testInstance, secondDestination)
	if released, err := fixture.store.ReleaseParked(fixture.ctx, beforeDue, parkSweepLimit); err != nil || released != 1 {
		testInstance.Fatalf("ReleaseParked after re-enable = %d, %v; want 1", released, err)
	}
	if row := fixture.row(testInstance, secondID); row.state != message.StatePending {
		testInstance.Errorf("state = %s, want pending after re-enable", row.state)
	}
}

func TestExpireParkedWaitsForAFillInFlightThenLeavesTheRowPending(testInstance *testing.T) {
	fixture := newParkFixture(testInstance)
	deliveryID, destinationID := fixture.parkedRow(testInstance, "exp_interleave", parkedState{enabled: true})

	fillTx := mustBegin(fixture.ctx, testInstance, fixture.pool)
	if _, execErr := fillTx.Exec(fixture.ctx, `SELECT 1 FROM destinations WHERE id = $1 FOR UPDATE`, destinationID); execErr != nil {
		testInstance.Fatalf("lock destination: %v", execErr)
	}
	if _, execErr := fillTx.Exec(fixture.ctx,
		`UPDATE destinations SET sealed_secrets = '\x01aabb', filled_by = 'operator' WHERE id = $1`, destinationID); execErr != nil {
		testInstance.Fatalf("write the URL: %v", execErr)
	}

	type expireResult struct {
		expired int64
		err     error
	}
	results := make(chan expireResult, 1)
	go func() {
		expired, err := fixture.store.ExpireParked(fixture.ctx, parkExpiryNow, parkSweepLimit)
		results <- expireResult{expired: expired, err: err}
	}()
	fixture.waitForLockWaiters(testInstance, 1)
	select {
	case result := <-results:
		testInstance.Fatalf("ExpireParked returned early with %+v, want it blocked on the destination share lock", result)
	case <-time.After(parkBlockedGrace):
	}

	if commitErr := fillTx.Commit(fixture.ctx); commitErr != nil {
		testInstance.Fatalf("commit the fill: %v", commitErr)
	}
	select {
	case result := <-results:
		if result.err != nil || result.expired != 0 {
			testInstance.Fatalf("ExpireParked = %d, %v; want 0 (the fill won)", result.expired, result.err)
		}
	case <-time.After(parkWaitBudget):
		testInstance.Fatalf("ExpireParked did not return after the fill committed")
	}
	if row := fixture.row(testInstance, deliveryID); row.state == message.StateDead {
		testInstance.Fatalf("row = %+v, want never dead", row)
	}
	if released, err := fixture.store.ReleaseParked(fixture.ctx, parkExpiryNow, parkSweepLimit); err != nil || released != 1 {
		testInstance.Fatalf("ReleaseParked = %d, %v; want 1", released, err)
	}
	if row := fixture.row(testInstance, deliveryID); row.state != message.StatePending {
		testInstance.Errorf("state = %s, want pending", row.state)
	}
}

func TestSweepsAndAFillRunConcurrentlyWithoutDeadlock(testInstance *testing.T) {
	fixture := newParkFixture(testInstance)
	target, destinationID := fixture.pendingTarget(testInstance, "conc_fill", true)
	var deliveryIDs []int64
	for _, key := range []string{"conc-1", "conc-2", "conc-3", "conc-4"} {
		deliveryID := fixture.delivery(testInstance, key, target)
		if outcome, err := fixture.store.ParkDelivery(fixture.ctx, deliveryID, fixture.request(destinationID, parkNow, 10)); err != nil ||
			outcome != message.ParkOutcomeParked {
			testInstance.Fatalf("park %s = %v, %v", key, outcome, err)
		}
		deliveryIDs = append(deliveryIDs, deliveryID)
	}

	var group sync.WaitGroup
	errorsSeen := make(chan error, 3*8)
	sweep := func(run func() error) {
		defer group.Done()
		for range 8 {
			if err := run(); err != nil {
				errorsSeen <- err
			}
		}
	}
	group.Add(3)
	go sweep(func() error {
		_, err := fixture.store.ExpireParked(fixture.ctx, parkExpiryNow, parkSweepLimit)
		return err
	})
	go sweep(func() error {
		_, err := fixture.store.ReleaseParked(fixture.ctx, parkExpiryNow, parkSweepLimit)
		return err
	})
	go func() {
		defer group.Done()
		_, _, err := fixture.registryStore.UpdateDestination(fixture.ctx, "conc_fill",
			func(current registry.StoredDestination) (registry.StoredDestination, error) {
				operator := registry.ActorOperator
				current.SealedSecrets = []byte{0x01, 0xAA}
				current.FilledBy = &operator
				return current, nil
			})
		if err != nil {
			errorsSeen <- err
		}
	}()
	group.Wait()
	close(errorsSeen)
	for err := range errorsSeen {
		testInstance.Errorf("concurrent run error (a deadlock would surface here): %v", err)
	}
	// Which sweep ran before the fill commits is up to the scheduler, so a row ends either pending (released)
	// or dead never-registered (expired before the URL landed), each with consistent counters. It is never
	// left parked once the fill has committed and the backstop has run, and never half-written.
	if _, err := fixture.store.ReleaseParked(fixture.ctx, parkExpiryNow, parkSweepLimit); err != nil {
		testInstance.Fatalf("final ReleaseParked: %v", err)
	}
	for _, deliveryID := range deliveryIDs {
		row := fixture.row(testInstance, deliveryID)
		attempts := fixture.attempts(testInstance, deliveryID)
		switch row.state {
		case message.StatePending:
			if row.attemptCount != 0 || len(attempts) != 0 {
				testInstance.Errorf("delivery %d pending with attempt_count %d and attempts %v, want none", deliveryID, row.attemptCount, attempts)
			}
		case message.StateDead:
			if row.deadReason == nil || *row.deadReason != message.DeadReasonDestinationNeverRegistered ||
				row.attemptCount != 1 || len(attempts) != 1 {
				testInstance.Errorf("delivery %d dead = %+v attempts %v, want one never-registered terminal attempt", deliveryID, row, attempts)
			}
		default:
			testInstance.Errorf("delivery %d state = %s, want pending or dead", deliveryID, row.state)
		}
	}
}
