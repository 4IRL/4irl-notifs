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
		Freshness:    heartbeat.NewFreshness(harness.clock.Now),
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

func TestProberSuppressionLeavesExistingDownStateUntouched(testInstance *testing.T) {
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
}
