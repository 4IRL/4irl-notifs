//go:build integration

package heartbeat_test

import (
	"bytes"
	"fmt"
	"reflect"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/heartbeat"
)

func labelPtr(value string) *string { return &value }

func destinationNames(check heartbeat.StoredCheck) []string {
	names := []string{}
	for _, destination := range check.Destinations {
		names = append(names, destination.Name)
	}
	return names
}

func requireLabel(testInstance *testing.T, step string, check heartbeat.StoredCheck, want *string) {
	testInstance.Helper()
	if (check.Label == nil) != (want == nil) || (want != nil && *check.Label != *want) {
		testInstance.Fatalf("%s: label = %v, want %v", step, check.Label, want)
	}
}

func TestCreateWithLabelRoundTripsThroughGetAndList(testInstance *testing.T) {
	stack := newFixture(testInstance)
	stored, err := stack.store.Create(stack.ctx, heartbeat.NewCheck{
		AppID: "billing", Name: "nightly", PeriodSeconds: 600, GraceSeconds: 300, Label: labelPtr("Nightly billing run"),
	}, created)
	if err != nil {
		testInstance.Fatalf("create: %v", err)
	}
	requireLabel(testInstance, "create", stored, labelPtr("Nightly billing run"))
	requireLabel(testInstance, "get", stack.get(testInstance, stored.ID), labelPtr("Nightly billing run"))
	unlabelled := stack.check(testInstance, "plain")
	listed, err := stack.store.List(stack.ctx)
	if err != nil {
		testInstance.Fatalf("list: %v", err)
	}
	for _, check := range listed {
		switch check.ID {
		case stored.ID:
			requireLabel(testInstance, "list labelled", check, labelPtr("Nightly billing run"))
		case unlabelled.ID:
			requireLabel(testInstance, "list unlabelled", check, nil)
		}
	}
}

func TestLabelPatchKeepsSetsAndClears(testInstance *testing.T) {
	stack := newFixture(testInstance)
	stored, err := stack.store.Create(stack.ctx, heartbeat.NewCheck{
		AppID: "billing", Name: "nightly", PeriodSeconds: 600, GraceSeconds: 300, Label: labelPtr("First"),
	}, created)
	if err != nil {
		testInstance.Fatalf("create: %v", err)
	}
	period := 900
	kept, err := stack.store.Patch(stack.ctx, stored.ID, heartbeat.CheckPatch{PeriodSeconds: &period}, created.Add(time.Minute))
	if err != nil {
		testInstance.Fatalf("patch without label: %v", err)
	}
	requireLabel(testInstance, "omitted keeps", kept, labelPtr("First"))

	set, err := stack.store.Patch(stack.ctx, stored.ID, heartbeat.CheckPatch{Label: labelPtr("Second")}, created.Add(2*time.Minute))
	if err != nil {
		testInstance.Fatalf("patch set label: %v", err)
	}
	requireLabel(testInstance, "set", set, labelPtr("Second"))

	cleared, err := stack.store.Patch(stack.ctx, stored.ID, heartbeat.CheckPatch{ClearLabel: true}, created.Add(3*time.Minute))
	if err != nil {
		testInstance.Fatalf("patch clear label: %v", err)
	}
	requireLabel(testInstance, "clear", cleared, nil)
	var isNull bool
	if scanErr := stack.pool.QueryRow(stack.ctx, `SELECT label IS NULL FROM heartbeat_checks WHERE id = $1`, stored.ID).Scan(&isNull); scanErr != nil || !isNull {
		testInstance.Fatalf("stored label is NULL = %v (%v), want true", isNull, scanErr)
	}
}

func TestLabelOnlyPatchLeavesScheduleStateAndDestinations(testInstance *testing.T) {
	stack := newFixture(testInstance)
	stack.destination(testInstance, "ops")
	stack.destination(testInstance, "pager")
	withDestinations := stack.check(testInstance, "with_dest", "ops", "pager")
	withNone := stack.check(testInstance, "no_dest")
	// A down check with a pending alert: bookkeeping must survive a label patch.
	down, err := stack.store.AdvanceDue(stack.ctx, afterDeadline())
	if err != nil || len(down) != 2 {
		testInstance.Fatalf("advance: %d checks, %v, want 2", len(down), err)
	}

	for _, before := range []heartbeat.StoredCheck{stack.get(testInstance, withDestinations.ID), stack.get(testInstance, withNone.ID)} {
		patchTime := afterDeadline().Add(time.Minute)
		after, patchErr := stack.store.Patch(stack.ctx, before.ID, heartbeat.CheckPatch{Label: labelPtr("Relabelled")}, patchTime)
		if patchErr != nil {
			testInstance.Fatalf("label-only patch of %s: %v", before.Name, patchErr)
		}
		requireLabel(testInstance, before.Name, after, labelPtr("Relabelled"))
		if !after.AnchorAt.Equal(before.AnchorAt) || after.State != before.State || after.Paused != before.Paused ||
			after.AlertSeq != before.AlertSeq || pendingOf(after) != pendingOf(before) ||
			after.PeriodSeconds != before.PeriodSeconds || after.GraceSeconds != before.GraceSeconds {
			testInstance.Fatalf("%s: label-only patch changed schedule or state: before %+v after %+v", before.Name, before, after)
		}
		if !slices.Equal(destinationNames(after), destinationNames(before)) {
			testInstance.Fatalf("%s: destinations = %v, want %v", before.Name, destinationNames(after), destinationNames(before))
		}
		if !after.UpdatedAt.Equal(patchTime) || !after.UpdatedAt.After(before.UpdatedAt) {
			testInstance.Fatalf("%s: updated_at = %v, want advanced to %v", before.Name, after.UpdatedAt, patchTime)
		}
	}
}

func TestLabelOnlyPatchLeavesProbeProgressAndSealedTokenUntouched(testInstance *testing.T) {
	stack := newFixture(testInstance)
	probe := stack.probeCheck(testInstance, "site", probeTestToken())
	stack.record(testInstance, probe, 1, failing(heartbeat.ReasonTimeout, 0), created.Add(time.Minute))
	nextProbeAt := created.Add(37 * time.Second)
	if _, execErr := stack.pool.Exec(stack.ctx,
		`UPDATE heartbeat_check_probes SET next_probe_at = $2, config_version = 5, consecutive_failures = 2 WHERE check_id = $1`,
		probe.ID, nextProbeAt); execErr != nil {
		testInstance.Fatalf("seed progress: %v", execErr)
	}
	sealedBefore := stack.sealedOf(testInstance, probe.ID)
	before := stack.get(testInstance, probe.ID)

	after, err := stack.store.Patch(stack.ctx, probe.ID, heartbeat.CheckPatch{Label: labelPtr("Site")}, created.Add(2*time.Minute))
	if err != nil {
		testInstance.Fatalf("label-only patch: %v", err)
	}
	requireLabel(testInstance, "probe label", after, labelPtr("Site"))
	requireProbeProgressUnchanged(testInstance, before, after)
	if !bytes.Equal(stack.sealedOf(testInstance, probe.ID), sealedBefore) || len(sealedBefore) == 0 {
		testInstance.Fatal("sealed access token changed on a label-only patch")
	}
	if !after.Probe.HasAccessToken {
		testInstance.Fatal("access token lost on a label-only patch")
	}
}

func TestLabelOnlyPatchLeavesExternalProbeProgressUntouched(testInstance *testing.T) {
	stack := newFixture(testInstance)
	external, err := stack.externalCheck(testInstance, "site", true)
	if err != nil {
		testInstance.Fatalf("create: %v", err)
	}
	stack.record(testInstance, external, 1, failing(heartbeat.ReasonTimeout, 0), created.Add(time.Minute))
	if _, execErr := stack.pool.Exec(stack.ctx,
		`UPDATE heartbeat_check_probes SET next_probe_at = $2, config_version = 5, consecutive_failures = 2 WHERE check_id = $1`,
		external.ID, created.Add(37*time.Second)); execErr != nil {
		testInstance.Fatalf("seed progress: %v", execErr)
	}
	before := stack.get(testInstance, external.ID)

	after, err := stack.store.Patch(stack.ctx, external.ID, heartbeat.CheckPatch{Label: labelPtr("Outside")}, created.Add(2*time.Minute))
	if err != nil {
		testInstance.Fatalf("label-only patch: %v", err)
	}
	requireLabel(testInstance, "external label", after, labelPtr("Outside"))
	requireProbeProgressUnchanged(testInstance, before, after)
	if !after.Probe.Config.External {
		testInstance.Fatal("external flag lost on a label-only patch")
	}
}

func TestLabelPatchOfANonExternalProbeSucceedsWhileTheExternalCapIsFull(testInstance *testing.T) {
	stack := newFixture(testInstance)
	for index := 0; index < heartbeat.MaxExternalProbes; index++ {
		if _, err := stack.externalCheck(testInstance, fmt.Sprintf("ext%d", index), true); err != nil {
			testInstance.Fatalf("opt-in %d: %v", index+1, err)
		}
	}
	plain, err := stack.externalCheck(testInstance, "plain", false)
	if err != nil {
		testInstance.Fatalf("create plain: %v", err)
	}
	after, err := stack.store.Patch(stack.ctx, plain.ID, heartbeat.CheckPatch{Label: labelPtr("Plain")}, created.Add(time.Minute))
	if err != nil {
		testInstance.Fatalf("label patch with the cap full: %v", err)
	}
	requireLabel(testInstance, "plain label", after, labelPtr("Plain"))
	if after.Probe.Config.External {
		testInstance.Fatal("a label patch opted the check in to external")
	}
}

func TestConcurrentLabelAndPeriodPatchesBothSurvive(testInstance *testing.T) {
	stack := newFixture(testInstance)
	period := 7200
	for round := range 8 {
		stored := stack.check(testInstance, fmt.Sprintf("labelrace_%d", round))
		patches := []heartbeat.CheckPatch{{Label: labelPtr("Raced")}, {PeriodSeconds: &period}}
		var group sync.WaitGroup
		start := make(chan struct{})
		errs := make([]error, len(patches))
		for index := range patches {
			group.Add(1)
			go func() {
				defer group.Done()
				<-start
				_, errs[index] = stack.store.Patch(stack.ctx, stored.ID, patches[index], created.Add(time.Hour))
			}()
		}
		close(start)
		group.Wait()
		for _, patchErr := range errs {
			if patchErr != nil {
				testInstance.Fatalf("round %d: concurrent patch failed: %v", round, patchErr)
			}
		}
		after := stack.get(testInstance, stored.ID)
		if after.PeriodSeconds != period || after.Label == nil || *after.Label != "Raced" {
			testInstance.Fatalf("round %d: period %d label %v, want 7200 and Raced", round, after.PeriodSeconds, after.Label)
		}
	}
}

func (stack fixture) sealedOf(testInstance *testing.T, checkID int64) []byte {
	testInstance.Helper()
	var sealed []byte
	if scanErr := stack.pool.QueryRow(stack.ctx,
		`SELECT sealed_access_headers FROM heartbeat_check_probes WHERE check_id = $1`, checkID).Scan(&sealed); scanErr != nil {
		testInstance.Fatalf("read sealed bytes: %v", scanErr)
	}
	return sealed
}

func requireProbeProgressUnchanged(testInstance *testing.T, before heartbeat.StoredCheck, after heartbeat.StoredCheck) {
	testInstance.Helper()
	if !after.Probe.NextProbeAt.Equal(before.Probe.NextProbeAt) || after.Probe.ConfigVersion != before.Probe.ConfigVersion ||
		after.Probe.ConsecutiveFailures != before.Probe.ConsecutiveFailures || !after.AnchorAt.Equal(before.AnchorAt) {
		testInstance.Fatalf("label-only patch changed probe progress: before %+v after %+v", before.Probe, after.Probe)
	}
	if before.Probe.LastResult == nil || !reflect.DeepEqual(after.Probe.LastResult, before.Probe.LastResult) {
		testInstance.Fatalf("label-only patch changed the last probe result: before %+v after %+v", before.Probe.LastResult, after.Probe.LastResult)
	}
}
