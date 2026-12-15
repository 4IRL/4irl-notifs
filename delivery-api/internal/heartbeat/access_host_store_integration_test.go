//go:build integration

package heartbeat_test

import (
	"errors"
	"fmt"
	"slices"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/heartbeat"
)

func TestAccessHostStoreRoundTrip(testInstance *testing.T) {
	stack := newFixture(testInstance)

	listed, err := stack.store.ListAccessHosts(stack.ctx)
	if err != nil || listed == nil || len(listed) != 0 {
		testInstance.Fatalf("empty list = %v, %v; want a non-nil empty slice", listed, err)
	}

	for _, host := range []string{"b.example.com", "a.example.com"} {
		if addErr := stack.store.AddAccessHost(stack.ctx, host, created); addErr != nil {
			testInstance.Fatalf("add %s: %v", host, addErr)
		}
	}
	listed, err = stack.store.ListAccessHosts(stack.ctx)
	if err != nil || !slices.Equal(listed, []string{"a.example.com", "b.example.com"}) {
		testInstance.Fatalf("list = %v, %v; want both hosts sorted", listed, err)
	}

	if dupErr := stack.store.AddAccessHost(stack.ctx, "a.example.com", created); !errors.Is(dupErr, heartbeat.ErrAccessHostExists) {
		testInstance.Fatalf("duplicate add error = %v, want ErrAccessHostExists", dupErr)
	}

	removed, err := stack.store.RemoveAccessHost(stack.ctx, "a.example.com")
	if err != nil || !removed {
		testInstance.Fatalf("remove present = %v, %v; want true", removed, err)
	}
	removed, err = stack.store.RemoveAccessHost(stack.ctx, "a.example.com")
	if err != nil || removed {
		testInstance.Fatalf("remove absent = %v, %v; want false, nil", removed, err)
	}
	listed, err = stack.store.ListAccessHosts(stack.ctx)
	if err != nil || !slices.Equal(listed, []string{"b.example.com"}) {
		testInstance.Fatalf("list after remove = %v, %v", listed, err)
	}
}

func TestListExternalChecksIsUncappedAndIncludesPaused(testInstance *testing.T) {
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

	// Rows past the cap are written around the store, as in the ListExternalProbes cap test.
	extraCount := heartbeat.MaxExternalProbes + 1
	for index := 0; index < extraCount; index++ {
		extra, createErr := stack.externalCheck(testInstance, fmt.Sprintf("extra%d", index), false)
		if createErr != nil {
			testInstance.Fatalf("create extra %d: %v", index, createErr)
		}
		if _, execErr := stack.pool.Exec(stack.ctx,
			`UPDATE heartbeat_check_probes SET external = true WHERE check_id = $1`, extra.ID); execErr != nil {
			testInstance.Fatalf("force external %d: %v", index, execErr)
		}
	}

	refs, err := stack.store.ListExternalChecks(stack.ctx)
	if err != nil {
		testInstance.Fatalf("list external checks: %v", err)
	}
	if want := 2 + extraCount; len(refs) != want {
		testInstance.Fatalf("got %d refs, want %d (uncapped, paused included)", len(refs), want)
	}
	for index, ref := range refs {
		if ref.CheckID == plain.ID {
			testInstance.Fatalf("non-external check %d listed", plain.ID)
		}
		if ref.HasAccessToken {
			testInstance.Fatalf("external ref %+v reports a token", ref)
		}
		if wantPaused := ref.CheckID == paused.ID; ref.Paused != wantPaused {
			testInstance.Fatalf("ref %d paused = %v, want %v", ref.CheckID, ref.Paused, wantPaused)
		}
		if ref.URL == "" {
			testInstance.Fatalf("ref %+v has no URL", ref)
		}
		if index > 0 && ref.CheckID <= refs[index-1].CheckID {
			testInstance.Fatalf("not ordered by check id: %+v", refs)
		}
	}
	if refs[0].CheckID != paused.ID || refs[1].CheckID != live.ID {
		testInstance.Fatalf("first refs = %+v, want paused %d then live %d", refs[:2], paused.ID, live.ID)
	}

	probes, err := stack.store.ListExternalProbes(stack.ctx)
	if err != nil {
		testInstance.Fatalf("list external probes: %v", err)
	}
	for _, probe := range probes {
		if probe.HasAccessToken {
			testInstance.Fatalf("external probe %+v reports a token", probe)
		}
	}
}

// TestExternalListsReportHasAccessToken proves the IS NOT NULL expression against a real database. The
// schema forbids external plus a sealed token, so the test drops that backstop on its own isolated
// database and writes a token under an external row directly.
func TestExternalListsReportHasAccessToken(testInstance *testing.T) {
	stack := newFixture(testInstance)

	bare, err := stack.externalCheck(testInstance, "bare", true)
	if err != nil {
		testInstance.Fatalf("create bare: %v", err)
	}
	holder, err := stack.externalCheck(testInstance, "holder", true)
	if err != nil {
		testInstance.Fatalf("create holder: %v", err)
	}
	if _, execErr := stack.pool.Exec(stack.ctx,
		`ALTER TABLE heartbeat_check_probes DROP CONSTRAINT heartbeat_check_probes_external_no_access_check`); execErr != nil {
		testInstance.Fatalf("drop constraint: %v", execErr)
	}
	if _, execErr := stack.pool.Exec(stack.ctx,
		`UPDATE heartbeat_check_probes SET sealed_access_headers = $1 WHERE check_id = $2`,
		[]byte{0x01}, holder.ID); execErr != nil {
		testInstance.Fatalf("seed token: %v", execErr)
	}

	refs, err := stack.store.ListExternalChecks(stack.ctx)
	if err != nil {
		testInstance.Fatalf("list external checks: %v", err)
	}
	if len(refs) != 2 {
		testInstance.Fatalf("got %d refs, want 2", len(refs))
	}
	for _, ref := range refs {
		if want := ref.CheckID == holder.ID; ref.HasAccessToken != want {
			testInstance.Fatalf("ref %d HasAccessToken = %v, want %v (bare %d)", ref.CheckID, ref.HasAccessToken, want, bare.ID)
		}
	}

	probes, err := stack.store.ListExternalProbes(stack.ctx)
	if err != nil {
		testInstance.Fatalf("list external probes: %v", err)
	}
	if len(probes) != 2 {
		testInstance.Fatalf("got %d probes, want 2", len(probes))
	}
	for _, probe := range probes {
		if want := probe.CheckID == holder.ID; probe.HasAccessToken != want {
			testInstance.Fatalf("probe %d HasAccessToken = %v, want %v (bare %d)", probe.CheckID, probe.HasAccessToken, want, bare.ID)
		}
	}
}
