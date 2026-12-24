//go:build integration

package heartbeat_test

import (
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/heartbeat"
)

func boolPtr(value bool) *bool { return &value }

// externalCheck creates an operator probe check named name with the given external flag and no
// destinations.
func (stack fixture) externalCheck(testInstance *testing.T, name string, external bool) (heartbeat.StoredCheck, error) {
	testInstance.Helper()
	config := probeTestConfig()
	config.External = external
	return stack.store.Create(stack.ctx, heartbeat.NewCheck{AppID: "billing", Name: name, Probe: config}, created)
}

func requireLimitError(testInstance *testing.T, label string, err error) {
	testInstance.Helper()
	var validationErr *heartbeat.ValidationError
	if err == nil {
		testInstance.Fatalf("%s: want the limit error, got nil", label)
	}
	if !errors.As(err, &validationErr) || validationErr.Message != heartbeat.MessageExternalProbeLimit {
		testInstance.Fatalf("%s: error = %v, want validation %q", label, err, heartbeat.MessageExternalProbeLimit)
	}
}

func TestExternalProbeRoundTrip(testInstance *testing.T) {
	stack := newFixture(testInstance)

	plain, err := stack.externalCheck(testInstance, "plain", false)
	if err != nil || plain.Probe.Config.External {
		testInstance.Fatalf("plain probe: err=%v external=%v, want external false", err, plain.Probe != nil && plain.Probe.Config.External)
	}
	external, err := stack.externalCheck(testInstance, "outside", true)
	if err != nil {
		testInstance.Fatalf("create external: %v", err)
	}
	if !stack.get(testInstance, external.ID).Probe.Config.External {
		testInstance.Fatal("external=true did not round trip")
	}

	patched, err := stack.store.Patch(stack.ctx, plain.ID, heartbeat.CheckPatch{
		Probe: &heartbeat.ProbePatch{External: boolPtr(true)},
	}, created.Add(time.Minute))
	if err != nil || !patched.Probe.Config.External {
		testInstance.Fatalf("patch external on: err=%v", err)
	}
	patched, err = stack.store.Patch(stack.ctx, plain.ID, heartbeat.CheckPatch{
		Probe: &heartbeat.ProbePatch{External: boolPtr(false)},
	}, created.Add(2*time.Minute))
	if err != nil || patched.Probe.Config.External {
		testInstance.Fatalf("patch external off: err=%v", err)
	}
}

func TestExternalPatchLeavesProbeProgressUntouched(testInstance *testing.T) {
	stack := newFixture(testInstance)
	probe, err := stack.externalCheck(testInstance, "site", false)
	if err != nil {
		testInstance.Fatalf("create: %v", err)
	}
	stack.record(testInstance, probe, 1, failing(heartbeat.ReasonTimeout, 0), created.Add(time.Minute))
	before := stack.get(testInstance, probe.ID)
	nextProbeAt := created.Add(37 * time.Second)
	if _, execErr := stack.pool.Exec(stack.ctx,
		`UPDATE heartbeat_check_probes SET next_probe_at = $2, config_version = 5, consecutive_failures = 2 WHERE check_id = $1`,
		probe.ID, nextProbeAt); execErr != nil {
		testInstance.Fatalf("seed progress: %v", execErr)
	}
	seeded := stack.get(testInstance, probe.ID)

	patched, err := stack.store.Patch(stack.ctx, probe.ID, heartbeat.CheckPatch{
		Probe: &heartbeat.ProbePatch{External: boolPtr(true)},
	}, created.Add(2*time.Minute))
	if err != nil {
		testInstance.Fatalf("patch external only: %v", err)
	}
	if !patched.Probe.Config.External {
		testInstance.Fatal("external not set")
	}
	if !patched.Probe.NextProbeAt.Equal(seeded.Probe.NextProbeAt) ||
		patched.Probe.ConfigVersion != 5 || patched.Probe.ConsecutiveFailures != 2 ||
		!patched.AnchorAt.Equal(before.AnchorAt) {
		testInstance.Fatalf("external-only patch changed progress: seeded %+v patched %+v", seeded.Probe, patched.Probe)
	}
}

func TestExternalAccessTokenExclusivityAtTheStore(testInstance *testing.T) {
	stack := newFixture(testInstance)
	withToken := stack.probeCheck(testInstance, "token", probeTestToken())
	patchTime := created.Add(time.Minute)

	// Turning external on while a token is stored is refused.
	_, err := stack.store.Patch(stack.ctx, withToken.ID, heartbeat.CheckPatch{
		Probe: &heartbeat.ProbePatch{External: boolPtr(true)},
	}, patchTime)
	var validationErr *heartbeat.ValidationError
	if err == nil || !errors.As(err, &validationErr) || validationErr.Message != heartbeat.MessageExternalWithAccessToken {
		testInstance.Fatalf("external on with a token: err = %v, want %q", err, heartbeat.MessageExternalWithAccessToken)
	}

	// Clearing the token in the same patch is allowed.
	cleared, err := stack.store.Patch(stack.ctx, withToken.ID, heartbeat.CheckPatch{
		Probe:       &heartbeat.ProbePatch{External: boolPtr(true)},
		AccessToken: heartbeat.AccessTokenPatch{Action: heartbeat.AccessTokenClear},
	}, patchTime)
	if err != nil || !cleared.Probe.Config.External || cleared.Probe.HasAccessToken {
		testInstance.Fatalf("external on + clear token: err=%v", err)
	}

	// Replacing the token on an external check is refused.
	_, err = stack.store.Patch(stack.ctx, withToken.ID, heartbeat.CheckPatch{
		AccessToken: heartbeat.AccessTokenPatch{Action: heartbeat.AccessTokenReplace, Token: *probeTestToken()},
	}, patchTime)
	if err == nil || !errors.As(err, &validationErr) || validationErr.Message != heartbeat.MessageExternalWithAccessToken {
		testInstance.Fatalf("replace token on an external check: err = %v, want %q", err, heartbeat.MessageExternalWithAccessToken)
	}

	// Replacing it while turning external off is allowed.
	back, err := stack.store.Patch(stack.ctx, withToken.ID, heartbeat.CheckPatch{
		Probe:       &heartbeat.ProbePatch{External: boolPtr(false)},
		AccessToken: heartbeat.AccessTokenPatch{Action: heartbeat.AccessTokenReplace, Token: *probeTestToken()},
	}, patchTime)
	if err != nil || back.Probe.Config.External || !back.Probe.HasAccessToken {
		testInstance.Fatalf("replace token + external off: err=%v", err)
	}

	// An unknown token action fails closed: update validation refuses it before the external check runs.
	tokenless, err := stack.externalCheck(testInstance, "unknown_action", false)
	if err != nil {
		testInstance.Fatalf("create tokenless: %v", err)
	}
	_, err = stack.store.Patch(stack.ctx, tokenless.ID, heartbeat.CheckPatch{
		Probe:       &heartbeat.ProbePatch{External: boolPtr(true)},
		AccessToken: heartbeat.AccessTokenPatch{Action: heartbeat.AccessTokenAction(99)},
	}, patchTime)
	if err == nil || !errors.As(err, &validationErr) || validationErr.Message != "invalid probe.access_token" {
		testInstance.Fatalf("unknown token action: err = %v, want %q", err, "invalid probe.access_token")
	}
}

func TestExternalProbeLimit(testInstance *testing.T) {
	stack := newFixture(testInstance)
	var firstID int64
	for index := 0; index < heartbeat.MaxExternalProbes; index++ {
		stored, err := stack.externalCheck(testInstance, fmt.Sprintf("ext%d", index), true)
		if err != nil {
			testInstance.Fatalf("opt-in %d: %v", index+1, err)
		}
		if index == 0 {
			firstID = stored.ID
		}
	}

	_, err := stack.externalCheck(testInstance, "one_too_many", true)
	requireLimitError(testInstance, "13th create", err)

	plain, err := stack.externalCheck(testInstance, "plain", false)
	if err != nil {
		testInstance.Fatalf("create non-external at the cap: %v", err)
	}
	_, err = stack.store.Patch(stack.ctx, plain.ID, heartbeat.CheckPatch{
		Probe: &heartbeat.ProbePatch{External: boolPtr(true)},
	}, created.Add(time.Minute))
	requireLimitError(testInstance, "13th patch", err)

	// Re-saving an already-external check never trips the limit.
	if _, err = stack.store.Patch(stack.ctx, firstID, heartbeat.CheckPatch{
		Probe: &heartbeat.ProbePatch{External: boolPtr(true), TimeoutSeconds: intPtr(4)},
	}, created.Add(time.Minute)); err != nil {
		testInstance.Fatalf("re-save an external check at the cap: %v", err)
	}
}

// concurrentOptInRounds repeats the race, each round on a fresh database, so a missing advisory
// lock is caught even when one round happens to serialize.
const concurrentOptInRounds = 5

// TestExternalProbeLimitHoldsUnderConcurrentOptIns races two Patches (two pooled connections) for
// the last free slot, released together by a start barrier.
func TestExternalProbeLimitHoldsUnderConcurrentOptIns(testInstance *testing.T) {
	for round := 1; round <= concurrentOptInRounds; round++ {
		testInstance.Run(fmt.Sprintf("round %d", round), func(roundInstance *testing.T) {
			stack := newFixture(roundInstance)
			for index := 0; index < heartbeat.MaxExternalProbes-1; index++ {
				if _, err := stack.externalCheck(roundInstance, fmt.Sprintf("ext%d", index), true); err != nil {
					roundInstance.Fatalf("opt-in %d: %v", index+1, err)
				}
			}
			first, err := stack.externalCheck(roundInstance, "racer_a", false)
			if err != nil {
				roundInstance.Fatalf("create racer a: %v", err)
			}
			second, err := stack.externalCheck(roundInstance, "racer_b", false)
			if err != nil {
				roundInstance.Fatalf("create racer b: %v", err)
			}

			errs := make([]error, 2)
			start := make(chan struct{})
			var group sync.WaitGroup
			for index, id := range []int64{first.ID, second.ID} {
				group.Add(1)
				go func() {
					defer group.Done()
					<-start
					_, errs[index] = stack.store.Patch(stack.ctx, id, heartbeat.CheckPatch{
						Probe: &heartbeat.ProbePatch{External: boolPtr(true)},
					}, created.Add(time.Minute))
				}()
			}
			close(start)
			group.Wait()

			succeeded := 0
			for _, patchErr := range errs {
				if patchErr == nil {
					succeeded++
				}
			}
			var count int
			if scanErr := stack.pool.QueryRow(stack.ctx, `SELECT count(*) FROM heartbeat_check_probes WHERE external`).Scan(&count); scanErr != nil {
				roundInstance.Fatalf("count external: %v", scanErr)
			}
			if succeeded != 1 || count != heartbeat.MaxExternalProbes {
				roundInstance.Fatalf("succeeded=%d external rows=%d, want exactly 1 success and %d rows (errs %v)",
					succeeded, count, heartbeat.MaxExternalProbes, errs)
			}
		})
	}
}

func TestListExternalProbesFiltersPausedAndLimits(testInstance *testing.T) {
	stack := newFixture(testInstance)

	plain, err := stack.externalCheck(testInstance, "plain", false)
	if err != nil {
		testInstance.Fatalf("create plain: %v", err)
	}
	paused, err := stack.externalCheck(testInstance, "paused", true)
	if err != nil {
		testInstance.Fatalf("create paused: %v", err)
	}
	if _, err = stack.store.Pause(stack.ctx, paused.ID, created.Add(time.Minute)); err != nil {
		testInstance.Fatalf("pause: %v", err)
	}
	live, err := stack.externalCheck(testInstance, "live", true)
	if err != nil {
		testInstance.Fatalf("create live: %v", err)
	}

	if _, execErr := stack.pool.Exec(stack.ctx,
		`UPDATE heartbeat_checks SET label = $2 WHERE id = $1`, live.ID, "Live site"); execErr != nil {
		testInstance.Fatalf("label live: %v", execErr)
	}

	listed, err := stack.store.ListExternalProbes(stack.ctx)
	if err != nil {
		testInstance.Fatalf("list: %v", err)
	}
	if len(listed) == 1 && (listed[0].Label == nil || *listed[0].Label != "Live site") {
		testInstance.Fatalf("labelled check Label = %v, want %q", listed[0].Label, "Live site")
	}
	if len(listed) != 1 || listed[0].CheckID != live.ID || listed[0].Name != "live" || listed[0].AppID != "billing" {
		testInstance.Fatalf("list = %+v, want only the unpaused external check %d (not plain %d or paused %d)",
			listed, live.ID, plain.ID, paused.ID)
	}

	// Rows past the cap (written around the store) are cut by the LIMIT, ordered by check id.
	for index := 0; index < heartbeat.MaxExternalProbes; index++ {
		extra, createErr := stack.externalCheck(testInstance, fmt.Sprintf("extra%d", index), false)
		if createErr != nil {
			testInstance.Fatalf("create extra %d: %v", index, createErr)
		}
		if _, execErr := stack.pool.Exec(stack.ctx,
			`UPDATE heartbeat_check_probes SET external = true WHERE check_id = $1`, extra.ID); execErr != nil {
			testInstance.Fatalf("force external %d: %v", index, execErr)
		}
	}
	listed, err = stack.store.ListExternalProbes(stack.ctx)
	if err != nil {
		testInstance.Fatalf("list over the cap: %v", err)
	}
	if len(listed) != heartbeat.MaxExternalProbes || listed[0].CheckID != live.ID {
		testInstance.Fatalf("over the cap: %d rows, want %d starting at %d",
			len(listed), heartbeat.MaxExternalProbes, live.ID)
	}
	for index := 1; index < len(listed); index++ {
		if listed[index].Label != nil {
			testInstance.Fatalf("unlabelled check %d Label = %q, want nil", listed[index].CheckID, *listed[index].Label)
		}
		if listed[index].CheckID <= listed[index-1].CheckID {
			testInstance.Fatalf("not ordered by check id: %+v", listed)
		}
	}
}
