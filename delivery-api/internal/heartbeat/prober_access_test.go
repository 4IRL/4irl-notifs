package heartbeat

import (
	"context"
	"errors"
	"io"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
)

// countingRoundTripper answers 200 and counts requests, so no network or DNS is involved.
type countingRoundTripper struct{ requests atomic.Int64 }

func (rt *countingRoundTripper) RoundTrip(*http.Request) (*http.Response, error) {
	rt.requests.Add(1)
	return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader("ok")), Header: http.Header{}}, nil
}

// fakeAccessHostLookup returns fixed hosts or an error and counts reads.
type fakeAccessHostLookup struct {
	hosts []string
	err   error
	reads atomic.Int64
}

func (lookup *fakeAccessHostLookup) ListAccessHosts(context.Context) ([]string, error) {
	lookup.reads.Add(1)
	return lookup.hosts, lookup.err
}

type panickingAccessHostLookup struct{}

func (panickingAccessHostLookup) ListAccessHosts(context.Context) ([]string, error) {
	panic("lookup exploded")
}

// TestProberSuppressedClaimFreesItsSlot proves a skipped claim releases its concurrency slot: with one
// slot, a second scan still claims and probes.
func TestProberSuppressedClaimFreesItsSlot(testInstance *testing.T) {
	transportStub := &countingRoundTripper{}
	store := newFakeProbeStore(
		accessClaim(1, accessProbeURL, true),
		accessClaim(2, "https://other.example.org/", true))
	fixture := newProberFixture(&http.Client{Transport: transportStub}, store)
	fixture.config.Concurrency = 1
	fixture.config.AccessHosts = &fakeAccessHostLookup{hosts: []string{"app.example.com"}}
	prober := fixture.prober(testInstance)

	for range 2 {
		if scanErr := prober.Scan(context.Background()); scanErr != nil {
			testInstance.Fatalf("Scan: %v", scanErr)
		}
		prober.Wait()
	}
	records := store.recorded()
	if len(records) != 1 || records[0].checkID != 2 || transportStub.requests.Load() != 1 {
		testInstance.Fatalf("records = %+v, requests = %d; want only check 2 probed once", records, transportStub.requests.Load())
	}
}

const accessProbeURL = "https://app.example.com/path?token=SECRET"

func accessClaim(checkID int64, url string, external bool) ProbeClaim {
	claim := okClaim(checkID, url)
	claim.Config.External = external
	return claim
}

func TestProberSuppressesAllowlistedExternalClaim(testInstance *testing.T) {
	transportStub := &countingRoundTripper{}
	store := newFakeProbeStore(accessClaim(1, accessProbeURL, true))
	fixture := newProberFixture(&http.Client{Transport: transportStub}, store)
	fixture.config.AccessHosts = &fakeAccessHostLookup{hosts: []string{"app.example.com"}}
	prober := fixture.prober(testInstance)

	if scanErr := prober.Scan(context.Background()); scanErr != nil {
		testInstance.Fatalf("Scan: %v", scanErr)
	}
	prober.Wait()

	if transportStub.requests.Load() != 0 {
		testInstance.Fatalf("requests = %d, want 0", transportStub.requests.Load())
	}
	if records := store.recorded(); len(records) != 0 {
		testInstance.Fatalf("records = %d, want 0", len(records))
	}
	logs := fixture.logs.String()
	if !strings.Contains(logs, "heartbeat probe skipped; outside watchdog is the verdict") ||
		!strings.Contains(logs, "check_id=1") || !strings.Contains(logs, "app_id=app") ||
		!strings.Contains(logs, "check=site") {
		testInstance.Fatalf("skip log missing: %s", logs)
	}
	for _, forbidden := range []string{"SECRET", "/path", "app.example.com"} {
		if strings.Contains(logs, forbidden) {
			testInstance.Fatalf("skip log contains %q: %s", forbidden, logs)
		}
	}
	if prober.inFlight.Load() != 0 {
		testInstance.Fatalf("inFlight = %d, want 0 (slot released)", prober.inFlight.Load())
	}
}

func TestProberStillProbesWhenNotSuppressed(testInstance *testing.T) {
	sealer := newProbeEvalSealer(testInstance)
	ownToken, sealErr := sealProbeAccessToken(sealer, 1, AccessToken{ClientID: "id", ClientSecret: "secret"})
	if sealErr != nil {
		testInstance.Fatalf("sealProbeAccessToken: %v", sealErr)
	}
	ownTokenClaim := accessClaim(1, accessProbeURL, true)
	ownTokenClaim.SealedAccessToken = ownToken

	cases := []struct {
		name   string
		claim  ProbeClaim
		lookup AccessHostLookup
	}{
		{"non-external on host", accessClaim(1, accessProbeURL, false), &fakeAccessHostLookup{hosts: []string{"app.example.com"}}},
		{"own token", ownTokenClaim, &fakeAccessHostLookup{hosts: []string{"app.example.com"}}},
		{"subdomain of host", accessClaim(1, "https://sub.app.example.com/x", true), &fakeAccessHostLookup{hosts: []string{"app.example.com"}}},
		{"nil lookup", accessClaim(1, accessProbeURL, true), nil},
		{"lookup error", accessClaim(1, accessProbeURL, true), &fakeAccessHostLookup{hosts: []string{"app.example.com"}, err: errors.New("db down")}},
		{"lookup canceled", accessClaim(1, accessProbeURL, true), &fakeAccessHostLookup{hosts: []string{"app.example.com"}, err: context.Canceled}},
		{"http scheme", accessClaim(1, "http://app.example.com/x", true), &fakeAccessHostLookup{hosts: []string{"app.example.com"}}},
		{"non-443 port", accessClaim(1, "https://app.example.com:8443/x", true), &fakeAccessHostLookup{hosts: []string{"app.example.com"}}},
		{"empty allowlist", accessClaim(1, accessProbeURL, true), &fakeAccessHostLookup{hosts: []string{}}},
		{"lookup panic", accessClaim(1, accessProbeURL, true), panickingAccessHostLookup{}},
	}
	for _, testCase := range cases {
		testInstance.Run(testCase.name, func(testInstance *testing.T) {
			transportStub := &countingRoundTripper{}
			store := newFakeProbeStore(testCase.claim)
			fixture := newProberFixture(&http.Client{Transport: transportStub}, store)
			fixture.config.Sealer = sealer
			fixture.config.AccessHosts = testCase.lookup
			prober := fixture.prober(testInstance)

			if scanErr := prober.Scan(context.Background()); scanErr != nil {
				testInstance.Fatalf("Scan: %v", scanErr)
			}
			prober.Wait()

			if transportStub.requests.Load() != 1 {
				testInstance.Fatalf("requests = %d, want 1", transportStub.requests.Load())
			}
			if records := store.recorded(); len(records) != 1 {
				testInstance.Fatalf("records = %d, want 1", len(records))
			}
			if testCase.name == "lookup canceled" && strings.Contains(fixture.logs.String(), "allowlist read failed") {
				testInstance.Fatalf("canceled read must not log a failure: %s", fixture.logs.String())
			}
			if strings.Contains(fixture.logs.String(), "probe skipped") {
				testInstance.Fatalf("unexpected skip log: %s", fixture.logs.String())
			}
			if (testCase.name == "lookup error" || testCase.name == "lookup panic") && !strings.Contains(fixture.logs.String(), "heartbeat probe allowlist read failed; probing normally") {
				testInstance.Fatalf("read failure log missing: %s", fixture.logs.String())
			}
		})
	}
}

func TestProberReadsAllowlistOncePerScan(testInstance *testing.T) {
	lookup := &fakeAccessHostLookup{hosts: []string{"app.example.com"}}
	store := newFakeProbeStore(
		accessClaim(1, accessProbeURL, true),
		accessClaim(2, "https://other.example.org/", true),
		accessClaim(3, "https://app.example.com/b", true))
	fixture := newProberFixture(&http.Client{Transport: &countingRoundTripper{}}, store)
	fixture.config.Concurrency = 3
	fixture.config.AccessHosts = lookup
	prober := fixture.prober(testInstance)

	if scanErr := prober.Scan(context.Background()); scanErr != nil {
		testInstance.Fatalf("Scan: %v", scanErr)
	}
	prober.Wait()

	if lookup.reads.Load() != 1 {
		testInstance.Fatalf("reads = %d, want 1", lookup.reads.Load())
	}
	records := store.recorded()
	if len(records) != 1 || records[0].checkID != 2 {
		testInstance.Fatalf("records = %+v, want only check 2", records)
	}
}

func TestProberSkipsAllowlistReadWithoutClaims(testInstance *testing.T) {
	lookup := &fakeAccessHostLookup{hosts: []string{"app.example.com"}}
	fixture := newProberFixture(&http.Client{Transport: &countingRoundTripper{}}, newFakeProbeStore())
	fixture.config.AccessHosts = lookup
	prober := fixture.prober(testInstance)

	if scanErr := prober.Scan(context.Background()); scanErr != nil {
		testInstance.Fatalf("Scan: %v", scanErr)
	}
	prober.Wait()
	if lookup.reads.Load() != 0 {
		testInstance.Fatalf("reads = %d, want 0", lookup.reads.Load())
	}
}

// TestProberSuppressionMatchesSharedOwnershipTable runs the same fixture slice the store-level tick table
// uses, so the prober, the tick and SendsAccessToken cannot drift apart on which checks the watchdog owns.
func TestProberSuppressionMatchesSharedOwnershipTable(testInstance *testing.T) {
	sealer := newProbeEvalSealer(testInstance)
	ownToken, sealErr := sealProbeAccessToken(sealer, 1, AccessToken{ClientID: "id", ClientSecret: "secret"})
	if sealErr != nil {
		testInstance.Fatalf("sealProbeAccessToken: %v", sealErr)
	}
	hostSet := NewAccessHostSet([]string{AccessParityHost})
	for _, fixtureCase := range AccessParityFixtures {
		testInstance.Run(fixtureCase.Name, func(testInstance *testing.T) {
			if got := hostSet.SendsAccessToken(fixtureCase.URL, fixtureCase.External, fixtureCase.HasOwnToken); got != fixtureCase.Owned {
				testInstance.Fatalf("SendsAccessToken = %v, want %v", got, fixtureCase.Owned)
			}
			claim := accessClaim(1, fixtureCase.URL, fixtureCase.External)
			if fixtureCase.HasOwnToken {
				claim.SealedAccessToken = ownToken
			}
			transportStub := &countingRoundTripper{}
			store := newFakeProbeStore(claim)
			proberFixture := newProberFixture(&http.Client{Transport: transportStub}, store)
			proberFixture.config.Sealer = sealer
			proberFixture.config.AccessHosts = &fakeAccessHostLookup{hosts: []string{AccessParityHost}}
			prober := proberFixture.prober(testInstance)

			if scanErr := prober.Scan(context.Background()); scanErr != nil {
				testInstance.Fatalf("Scan: %v", scanErr)
			}
			prober.Wait()

			wantRequests, wantRecords := int64(1), 1
			if fixtureCase.Owned {
				wantRequests, wantRecords = 0, 0
			}
			if transportStub.requests.Load() != wantRequests {
				testInstance.Fatalf("requests = %d, want %d", transportStub.requests.Load(), wantRequests)
			}
			if records := store.recorded(); len(records) != wantRecords {
				testInstance.Fatalf("records = %d, want %d", len(records), wantRecords)
			}
		})
	}
}
