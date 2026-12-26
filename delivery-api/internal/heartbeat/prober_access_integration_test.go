//go:build integration

package heartbeat_test

// Real-PGStore proof of VPS prober suppression: the allowlist is read from Postgres, a flagged claim
// leaves no result and no state change but its schedule still advances, and an unflagged one in the same
// scan is probed as usual.

import (
	"crypto/tls"
	"crypto/x509"
	"log/slog"
	"net/http"
	"net/netip"
	"reflect"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/heartbeat"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/transport"
)

const suppressedHost = "access-suppressed.example.com"

// derivedWindow is one second past a probe check's derived period (60 s) plus grace (240 s), whatever
// createExternal asked for.
const derivedWindow = (heartbeat.MinProbeIntervalSeconds + 240 + 1) * time.Second

// accessProber is a prober on the harness clock whose allowlist is the real store.
func (harness *proberHarness) accessProber(testInstance *testing.T) *heartbeat.Prober {
	testInstance.Helper()
	roots := x509.NewCertPool()
	roots.AddCert(harness.target.server.Certificate())
	client := transport.New(transport.Config{
		AllowAddr: func(netip.Addr) bool { return true },
		TLSConfig: &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12},
	})
	prober, newErr := heartbeat.NewProber(heartbeat.ProberConfig{
		Store:        harness.store,
		HoldOffUntil: harness.service.HoldOffUntil,
		Client:       client,
		Sealer:       harness.sealer,
		AccessHosts:  harness.store,
		Interval:     time.Minute,
		Concurrency:  heartbeat.DefaultProberConcurrency,
		Now:          harness.clock.Now,
		Logger:       slog.New(slog.DiscardHandler),
		Freshness:    heartbeat.NewFreshness(harness.clock.Now, heartbeat.CheckerStaleAfter),
	})
	if newErr != nil {
		testInstance.Fatalf("NewProber: %v", newErr)
	}
	testInstance.Cleanup(prober.Wait)
	return prober
}

// createExternal stores an external probe check on url.
func (harness *proberHarness) createExternal(testInstance *testing.T, name, url string) heartbeat.StoredCheck {
	testInstance.Helper()
	created, createErr := harness.store.Create(harness.ctx, heartbeat.NewCheck{
		AppID: e2eAppID, Name: name, PeriodSeconds: 7, GraceSeconds: 0,
		DestinationNames: []string{e2eFirstHook, e2eSecondHook},
		Probe: &heartbeat.ProbeConfig{
			URL: url, ExpectedStatuses: []int{http.StatusOK}, TimeoutSeconds: 5,
			IntervalSeconds: heartbeat.MinProbeIntervalSeconds, External: true,
		},
	}, harness.clock.Now())
	if createErr != nil {
		testInstance.Fatalf("create external check %s: %v", name, createErr)
	}
	return created
}

func TestProberSkipsAllowlistedExternalCheckOnTheRealStore(testInstance *testing.T) {
	harness := newProberHarness(testInstance)
	suppressed := harness.createExternal(testInstance, "suppressed", "https://"+suppressedHost+"/health")
	probed := harness.createExternal(testInstance, "probed", harness.target.server.URL+"/health")
	if addErr := harness.store.AddAccessHost(harness.ctx, suppressedHost, harness.clock.Now()); addErr != nil {
		testInstance.Fatalf("AddAccessHost: %v", addErr)
	}
	prober := harness.accessProber(testInstance)
	harness.pastHoldOff()
	harness.makeDue(testInstance, suppressed.ID)
	harness.makeDue(testInstance, probed.ID)

	if scanErr := prober.Scan(harness.ctx); scanErr != nil {
		testInstance.Fatalf("Scan: %v", scanErr)
	}
	prober.Wait()

	skipped := harness.get(testInstance, suppressed.ID)
	if skipped.Probe.LastResult != nil || skipped.Probe.ConsecutiveFailures != 0 || skipped.DownSince != nil {
		testInstance.Fatalf("suppressed check changed: last result %+v, failures %d, down since %v",
			skipped.Probe.LastResult, skipped.Probe.ConsecutiveFailures, skipped.DownSince)
	}
	// The clock is live-based, so compare against bounds: the claim moved next_probe_at one interval
	// past the claim time, which is later than now and no later than now + interval.
	now := harness.clock.Now()
	latest := now.Add(heartbeat.MinProbeIntervalSeconds * time.Second)
	if !skipped.Probe.NextProbeAt.After(now) || skipped.Probe.NextProbeAt.After(latest) {
		testInstance.Fatalf("suppressed next_probe_at = %v, want in (%v, %v] (claim advances it)",
			skipped.Probe.NextProbeAt, now, latest)
	}
	ran := harness.get(testInstance, probed.ID)
	if ran.Probe.LastResult == nil || ran.Probe.LastResult.Reason != nil {
		testInstance.Fatalf("unregistered external check last result = %+v, want a recorded success", ran.Probe.LastResult)
	}
	if got := harness.target.requests.Load(); got != 1 {
		testInstance.Fatalf("target saw %d requests, want 1", got)
	}
}

// TestSuppressedOwnedCheckIsNotTakenDownAfterItsDeadline proves a flagged check never goes down: scan
// (suppressed), run time past period + derived grace, run real Service.Ticks, and nothing goes down or is
// sent, while an unregistered control check in the same run does.
func TestSuppressedOwnedCheckIsNotTakenDownAfterItsDeadline(testInstance *testing.T) {
	harness := newProberHarness(testInstance)
	owned := harness.createExternal(testInstance, "owned_site", "https://"+suppressedHost+"/health")
	control := harness.createExternal(testInstance, e2eCheckName, harness.target.server.URL+"/health")
	if addErr := harness.store.AddAccessHost(harness.ctx, suppressedHost, harness.clock.Now()); addErr != nil {
		testInstance.Fatalf("AddAccessHost: %v", addErr)
	}
	prober := harness.accessProber(testInstance)
	harness.pastHoldOff()
	harness.makeDue(testInstance, owned.ID)
	harness.makeDue(testInstance, control.ID)
	dueAt := harness.get(testInstance, owned.ID).Probe.NextProbeAt

	if scanErr := prober.Scan(harness.ctx); scanErr != nil {
		testInstance.Fatalf("Scan: %v", scanErr)
	}
	prober.Wait()

	// The owned check was actually claimed (schedule advanced), so staying new is not the hold-off.
	scanned := harness.get(testInstance, owned.ID)
	if !scanned.Probe.NextProbeAt.After(dueAt) || scanned.Probe.LastResult != nil {
		testInstance.Fatalf("owned check next_probe_at %v (was %v), last result %+v; want a claimed, resultless check",
			scanned.Probe.NextProbeAt, dueAt, scanned.Probe.LastResult)
	}
	if ran := harness.get(testInstance, control.ID); ran.Probe.LastResult == nil || ran.Probe.LastResult.Reason != nil {
		testInstance.Fatalf("control last result = %+v, want a recorded success", ran.Probe.LastResult)
	}

	// Derived schedule: period 60 s, grace 240 s whatever createExternal asked for. No further Scan.
	harness.clock.Advance(derivedWindow)
	for range 3 {
		harness.tick(testInstance)
	}
	harness.receiver.waitForRequests(testInstance, 2)
	requirePathsAndType(testInstance, harness.receiver.received(), 0, "heartbeat.down", heartbeat.ReasonMissed)
	harness.requireQuiet(testInstance, 2)

	if got := harness.get(testInstance, control.ID); got.State != heartbeat.StateDown || got.AlertSeq != 1 {
		testInstance.Fatalf("control = state %s alert_seq %d, want down with alert_seq 1", got.State, got.AlertSeq)
	}
	if got := harness.get(testInstance, owned.ID); got.State != heartbeat.StateNew || got.AlertSeq != 0 || got.PendingAlert != nil {
		testInstance.Fatalf("owned check = %+v, want still new with no alert", got)
	}
}

// TestStuckOwnedCheckHealsThroughServiceTick drives the real Service.Tick: a stuck-down owned check whose
// DOWN is still unsent is reset even inside the startup hold-off, the unsent down is dropped and nothing is
// delivered, and a later real takedown alerts once with the next sequence.
func TestStuckOwnedCheckHealsThroughServiceTick(testInstance *testing.T) {
	harness := newProberHarness(testInstance)
	check := harness.createExternal(testInstance, e2eCheckName, "https://"+suppressedHost+"/health")
	if addErr := harness.store.AddAccessHost(harness.ctx, suppressedHost, harness.clock.Now()); addErr != nil {
		testInstance.Fatalf("AddAccessHost: %v", addErr)
	}
	harness.forceDown(testInstance, check.ID, stringPointerValue("down"))

	forced := harness.get(testInstance, check.ID)
	if forced.DownSince == nil {
		testInstance.Fatalf("forced down check has no down_since")
	}

	// Inside the hold-off: the owned pass already resets it, the unsent down is dropped and nothing is delivered.
	harness.tick(testInstance)
	healed := harness.get(testInstance, check.ID)
	if healed.State != heartbeat.StateNew || healed.PendingAlert != nil || healed.AlertSeq != 1 ||
		healed.DownSince == nil || !healed.DownSince.Equal(*forced.DownSince) {
		testInstance.Fatalf("after the hold-off tick = %+v, want new, no pending alert, alert_seq 1, down_since retained", healed)
	}
	harness.requireQuiet(testInstance, 0)

	// Past the hold-off AND past the check's own deadline, so AdvanceDue runs and would take an
	// un-exempted check down.
	harness.pastHoldOff()
	harness.clock.Advance(derivedWindow)
	harness.tick(testInstance)
	if got := harness.get(testInstance, check.ID); got.State != heartbeat.StateNew || got.PendingAlert != nil {
		testInstance.Fatalf("after the post-hold-off tick = %+v, want still new", got)
	}
	harness.requireQuiet(testInstance, 0)

	// The host is unregistered: it is an ordinary check again and one full window later it goes down once.
	if removed, removeErr := harness.store.RemoveAccessHost(harness.ctx, suppressedHost); removeErr != nil || !removed {
		testInstance.Fatalf("RemoveAccessHost = (%v, %v)", removed, removeErr)
	}
	// The first tick after the removal re-arms the deadline instead of taking the check down at once.
	harness.tick(testInstance)
	if got := harness.get(testInstance, check.ID); got.State != heartbeat.StateNew || got.PendingAlert != nil {
		testInstance.Fatalf("right after the removal = %+v, want still new", got)
	}
	harness.clock.Advance(derivedWindow)
	for range 3 {
		harness.tick(testInstance)
	}
	harness.receiver.waitForRequests(testInstance, 2)
	requirePathsAndType(testInstance, harness.receiver.received(), 0, "heartbeat.down", heartbeat.ReasonMissed)
	harness.requireQuiet(testInstance, 2)
	if got := harness.get(testInstance, check.ID); got.State != heartbeat.StateDown || got.AlertSeq != 2 {
		testInstance.Fatalf("after the real takedown = state %s alert_seq %d, want down with alert_seq 2", got.State, got.AlertSeq)
	}
}

func stringPointerValue(value string) *string {
	return &value
}

// forceDown puts a check into a down state (alert_seq 1) with the given pending_alert (nil = nothing pending).
func (harness *proberHarness) forceDown(testInstance *testing.T, checkID int64, pendingAlert *string) {
	testInstance.Helper()
	if _, execErr := harness.pool.Exec(harness.ctx, `UPDATE heartbeat_checks SET state = 'down', down_since = $2,
down_reason = 'missed', alert_seq = 1, pending_alert = $3 WHERE id = $1`, checkID, harness.clock.Now(), pendingAlert); execErr != nil {
		testInstance.Fatalf("force down: %v", execErr)
	}
}

// forceDeliveredDown puts a check into a down state whose DOWN was already delivered (alert_seq 1, nothing pending).
func (harness *proberHarness) forceDeliveredDown(testInstance *testing.T, checkID int64) {
	testInstance.Helper()
	harness.forceDown(testInstance, checkID, nil)
}

// TestDeliveredDownOwnedCheckSendsOneRecoveryInsideHoldOff: a down whose DOWN already reached the destinations
// gets exactly one recovered alert per destination on the first tick, even inside the startup hold-off, and
// no repeat afterwards; a later real takedown alerts with the next sequence.
func TestDeliveredDownOwnedCheckSendsOneRecoveryInsideHoldOff(testInstance *testing.T) {
	harness := newProberHarness(testInstance)
	check := harness.createExternal(testInstance, e2eCheckName, "https://"+suppressedHost+"/health")
	if addErr := harness.store.AddAccessHost(harness.ctx, suppressedHost, harness.clock.Now()); addErr != nil {
		testInstance.Fatalf("AddAccessHost: %v", addErr)
	}
	harness.forceDeliveredDown(testInstance, check.ID)

	// First tick, before pastHoldOff: the recovery still goes out.
	harness.tick(testInstance)
	harness.receiver.waitForRequests(testInstance, 2)
	requirePathsAndType(testInstance, harness.receiver.received(), 0, "heartbeat.recovered", "")
	if got := harness.get(testInstance, check.ID); got.AlertSeq != 2 || got.State != heartbeat.StateNew {
		testInstance.Fatalf("after the reset tick = state %s alert_seq %d, want new with alert_seq 2", got.State, got.AlertSeq)
	}

	harness.pastHoldOff()
	harness.requireQuiet(testInstance, 2)
	if got := harness.get(testInstance, check.ID); got.AlertSeq != 2 || got.State != heartbeat.StateNew {
		testInstance.Fatalf("after further ticks = state %s alert_seq %d, want new with alert_seq 2", got.State, got.AlertSeq)
	}

	// Host unregistered: one full window later it goes down once, as seq 3 (4 requests in total).
	if removed, removeErr := harness.store.RemoveAccessHost(harness.ctx, suppressedHost); removeErr != nil || !removed {
		testInstance.Fatalf("RemoveAccessHost = (%v, %v)", removed, removeErr)
	}
	harness.tick(testInstance)
	harness.clock.Advance(derivedWindow)
	for range 3 {
		harness.tick(testInstance)
	}
	harness.receiver.waitForRequests(testInstance, 4)
	requirePathsAndType(testInstance, harness.receiver.received(), 2, "heartbeat.down", heartbeat.ReasonMissed)
	harness.requireQuiet(testInstance, 4)
	if got := harness.get(testInstance, check.ID); got.State != heartbeat.StateDown || got.AlertSeq != 3 {
		testInstance.Fatalf("after the real takedown = state %s alert_seq %d, want down with alert_seq 3", got.State, got.AlertSeq)
	}
}

// TestDeliveredDownTakeoverRecoveryWaitsForADestination: with no destination the recovery stays pending and
// goes out once one is assigned.
func TestDeliveredDownTakeoverRecoveryWaitsForADestination(testInstance *testing.T) {
	harness := newProberHarness(testInstance)
	check, createErr := harness.store.Create(harness.ctx, heartbeat.NewCheck{
		AppID: e2eAppID, Name: e2eCheckName, PeriodSeconds: 7, GraceSeconds: 0,
		Probe: &heartbeat.ProbeConfig{
			URL: "https://" + suppressedHost + "/health", ExpectedStatuses: []int{http.StatusOK},
			TimeoutSeconds: 5, IntervalSeconds: heartbeat.MinProbeIntervalSeconds, External: true,
		},
	}, harness.clock.Now())
	if createErr != nil {
		testInstance.Fatalf("create check without destinations: %v", createErr)
	}
	if addErr := harness.store.AddAccessHost(harness.ctx, suppressedHost, harness.clock.Now()); addErr != nil {
		testInstance.Fatalf("AddAccessHost: %v", addErr)
	}
	harness.forceDeliveredDown(testInstance, check.ID)

	harness.tick(testInstance)
	harness.requireQuietWithPending(testInstance, 0, heartbeat.AlertRecovered)

	if _, patchErr := harness.service.Patch(harness.ctx, check.ID, heartbeat.CheckPatch{
		DestinationNames: []string{e2eFirstHook},
	}); patchErr != nil {
		testInstance.Fatalf("Patch assigning a destination: %v", patchErr)
	}
	harness.tick(testInstance)
	harness.receiver.waitForRequests(testInstance, 1)
	requireSingleRequestOfType(testInstance, harness.receiver.received(), 0, "heartbeat.recovered")
	harness.requireQuiet(testInstance, 1)
}

// TestProberSuppressionLeavesDownStateToTheTick: the suppressed prober never writes for an owned check, so
// an already-down one is left alone by the scan and only the next tick resets it; its DOWN was still unsent,
// so the reset drops it and delivers nothing.
func TestProberSuppressionLeavesDownStateToTheTick(testInstance *testing.T) {
	harness := newProberHarness(testInstance)
	check := harness.createExternal(testInstance, "wasdown", harness.target.server.URL+"/health")
	harness.pastHoldOff()
	harness.succeedPass(testInstance)
	harness.failPasses(testInstance, heartbeat.ProbeFailureThreshold)
	down := harness.requireProbeState(testInstance, check.ID, heartbeat.StateDown, heartbeat.ProbeFailureThreshold)
	if down.DownSince == nil {
		testInstance.Fatalf("seeded check has no down_since")
	}

	// Point the already-down check at a host, register it, and scan with the allowlisted prober.
	if _, execErr := harness.pool.Exec(harness.ctx,
		`UPDATE heartbeat_check_probes SET url = $1 WHERE check_id = $2`,
		"https://"+suppressedHost+"/health", check.ID); execErr != nil {
		testInstance.Fatalf("repoint check: %v", execErr)
	}
	if addErr := harness.store.AddAccessHost(harness.ctx, suppressedHost, harness.clock.Now()); addErr != nil {
		testInstance.Fatalf("AddAccessHost: %v", addErr)
	}
	prober := harness.accessProber(testInstance)
	harness.makeDue(testInstance, check.ID)
	requestsBefore := harness.target.requests.Load()
	if scanErr := prober.Scan(harness.ctx); scanErr != nil {
		testInstance.Fatalf("Scan: %v", scanErr)
	}
	prober.Wait()

	after := harness.requireProbeState(testInstance, check.ID, heartbeat.StateDown, heartbeat.ProbeFailureThreshold)
	if harness.target.requests.Load() != requestsBefore {
		testInstance.Fatalf("target saw a request during the suppressed scan")
	}
	if after.Probe.LastResult == nil || down.Probe.LastResult == nil || !reflect.DeepEqual(*after.Probe.LastResult, *down.Probe.LastResult) {
		testInstance.Fatalf("last result changed: %+v -> %+v", down.Probe.LastResult, after.Probe.LastResult)
	}
	if after.DownSince == nil || !after.DownSince.Equal(*down.DownSince) {
		testInstance.Fatalf("down_since = %v, want %v untouched", after.DownSince, down.DownSince)
	}

	// Passes do not tick, so the down alert is still pending and nothing has been delivered.
	if after.PendingAlert == nil || *after.PendingAlert != heartbeat.AlertDown || len(harness.receiver.received()) != 0 {
		testInstance.Fatalf("before the tick: pending alert %v, %d requests; want a pending down and 0 requests",
			after.PendingAlert, len(harness.receiver.received()))
	}

	harness.tick(testInstance)

	reset := harness.get(testInstance, check.ID)
	if reset.State != heartbeat.StateNew || reset.DownReason != nil || reset.PendingAlert != nil ||
		reset.Probe.DownDetail != nil || reset.Probe.ConsecutiveFailures != 0 {
		testInstance.Fatalf("after the tick = %+v, want a reset to new with the down fields cleared and no pending alert", reset)
	}
	if reset.DownSince == nil || !reset.DownSince.Equal(*down.DownSince) {
		testInstance.Fatalf("down_since = %v, want retained %v", reset.DownSince, down.DownSince)
	}
	if reset.AlertSeq != after.AlertSeq {
		testInstance.Fatalf("alert_seq = %d, want %d unchanged", reset.AlertSeq, after.AlertSeq)
	}
	if reset.Probe.LastResult == nil || !reflect.DeepEqual(*reset.Probe.LastResult, *down.Probe.LastResult) {
		testInstance.Fatalf("last result changed by the reset: %+v -> %+v", down.Probe.LastResult, reset.Probe.LastResult)
	}
	if !reflect.DeepEqual(reset.LastPingAt, after.LastPingAt) || !reflect.DeepEqual(reset.LastPingKind, after.LastPingKind) {
		testInstance.Fatalf("last ping changed by the reset: %v/%v -> %v/%v",
			after.LastPingAt, after.LastPingKind, reset.LastPingAt, reset.LastPingKind)
	}
	harness.requireQuiet(testInstance, 0)
}
