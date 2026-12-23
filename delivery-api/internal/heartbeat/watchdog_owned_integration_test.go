//go:build integration

package heartbeat_test

import (
	"bytes"
	"encoding/json"
	"fmt"
	"log/slog"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/heartbeat"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
)

const (
	ownedHost       = "owned.example.com"
	ownedURL        = "https://" + ownedHost + "/health"
	otherHostURL    = "https://elsewhere.example.com/health"
	ownedMarker     = "secret-marker-9f3"
	ownedFarFuture  = 100 * time.Hour
	ownedTestPeriod = probeTestIntervalSeconds * time.Second
)

// ownedGrace is the derived grace of a probe check, so a deadline can be computed from an anchor.
func ownedGrace() time.Duration {
	_, grace := heartbeat.DerivedSchedule(probeTestIntervalSeconds)
	return time.Duration(grace) * time.Second
}

// tick runs the two passes in the order Service.Tick does, with the same now.
func (stack fixture) tick(testInstance *testing.T, now time.Time) []heartbeat.StoredCheck {
	testInstance.Helper()
	if settleErr := stack.store.SettleWatchdogOwned(stack.ctx, now); settleErr != nil {
		testInstance.Fatalf("SettleWatchdogOwned: %v", settleErr)
	}
	advanced, advanceErr := stack.store.AdvanceDue(stack.ctx, now)
	if advanceErr != nil {
		testInstance.Fatalf("AdvanceDue: %v", advanceErr)
	}
	return advanced
}

// probeAt creates a probe check at `created` with the given url and external flag.
func (stack fixture) probeAt(testInstance *testing.T, name, url string, external bool, token *heartbeat.AccessToken) heartbeat.StoredCheck {
	testInstance.Helper()
	config := probeTestConfig()
	config.URL = url
	config.External = external
	stored, createErr := stack.store.Create(stack.ctx, heartbeat.NewCheck{
		AppID: "billing", Name: name, Probe: config, AccessToken: token,
	}, created)
	if createErr != nil {
		testInstance.Fatalf("create probe check %s: %v", name, createErr)
	}
	return stored
}

func (stack fixture) addHost(testInstance *testing.T, host string) {
	testInstance.Helper()
	if addErr := stack.store.AddAccessHost(stack.ctx, host, created); addErr != nil {
		testInstance.Fatalf("AddAccessHost %s: %v", host, addErr)
	}
}

// historyColumns renders the columns an owned reset must leave untouched (history) and the down-state
// columns it may change (downState).
func (stack fixture) historyColumns(testInstance *testing.T, id int64) (history, downState string) {
	testInstance.Helper()
	var (
		lastPingAt   *time.Time
		lastPingKind *string
		alertSeq     int
		lastResultAt *time.Time
		lastStatus   *int
		lastReason   *string
		lastDetail   *string
		nextProbeAt  time.Time
		failures     int
		downDetail   *string
		pending      *string
		downSince    *time.Time
		downReason   *string
		anchorAt     time.Time
		state        string
	)
	row := stack.pool.QueryRow(stack.ctx, `SELECT c.last_ping_at, c.last_ping_kind, c.alert_seq, p.last_result_at,
p.last_result_status, p.last_result_reason, p.last_result_detail, p.next_probe_at, p.consecutive_failures,
p.down_detail, c.pending_alert, c.down_since, c.down_reason, c.anchor_at, c.state
FROM heartbeat_checks c JOIN heartbeat_check_probes p ON p.check_id = c.id WHERE c.id = $1`, id)
	if scanErr := row.Scan(&lastPingAt, &lastPingKind, &alertSeq, &lastResultAt, &lastStatus, &lastReason, &lastDetail,
		&nextProbeAt, &failures, &downDetail, &pending, &downSince, &downReason, &anchorAt, &state); scanErr != nil {
		testInstance.Fatalf("read columns: %v", scanErr)
	}
	history = fmt.Sprintf("ping=%s/%s seq=%d result=%s/%s/%s/%s next=%s", show(lastPingAt), show(lastPingKind), alertSeq,
		show(lastResultAt), show(lastStatus), show(lastReason), show(lastDetail), nextProbeAt.UTC())
	downState = fmt.Sprintf("failures=%d down_detail=%s pending=%s since=%s reason=%s anchor=%s state=%s",
		failures, show(downDetail), show(pending), show(downSince), show(downReason), anchorAt.UTC(), state)
	return history, downState
}

// allColumns renders every column historyColumns reads, for assertions that nothing changed at all.
func (stack fixture) allColumns(testInstance *testing.T, id int64) string {
	testInstance.Helper()
	history, downState := stack.historyColumns(testInstance, id)
	return history + " | " + downState
}

// show renders a nullable column by value, never by pointer address.
func show[T any](value *T) string {
	if value == nil {
		return "<nil>"
	}
	return fmt.Sprintf("%v", *value)
}

// markDown puts a check into a stored down state with known history values. The DOWN is unsent
// (pending_alert = 'down').
func (stack fixture) markDown(testInstance *testing.T, id int64, reason string, downSince, pingAt time.Time) {
	testInstance.Helper()
	stack.markDownDelivery(testInstance, id, reason, downSince, pingAt, false)
}

// markDownDelivered is markDown with the DOWN already delivered (pending_alert = NULL).
func (stack fixture) markDownDelivered(testInstance *testing.T, id int64, reason string, downSince, pingAt time.Time) {
	testInstance.Helper()
	stack.markDownDelivery(testInstance, id, reason, downSince, pingAt, true)
}

func (stack fixture) markDownDelivery(testInstance *testing.T, id int64, reason string, downSince, pingAt time.Time, delivered bool) {
	testInstance.Helper()
	var pending *string
	if !delivered {
		pending = new(string)
		*pending = "down"
	}
	if _, markErr := stack.pool.Exec(stack.ctx, `UPDATE heartbeat_checks SET state = 'down', down_since = $2, down_reason = $3,
alert_seq = 1, pending_alert = $6, last_ping_at = $4, last_ping_kind = $5 WHERE id = $1`,
		id, downSince, reason, pingAt, heartbeat.PingSuccess, pending); markErr != nil {
		testInstance.Fatalf("mark down: %v", markErr)
	}
	if _, seedErr := stack.pool.Exec(stack.ctx, `UPDATE heartbeat_check_probes SET down_detail = $2, consecutive_failures = 2,
last_result_at = $3, last_result_status = 503, last_result_reason = 'http_status', last_result_detail = $2 WHERE check_id = $1`,
		id, ownedMarker, pingAt); seedErr != nil {
		testInstance.Fatalf("seed probe columns: %v", seedErr)
	}
}

func (stack fixture) anchorOf(testInstance *testing.T, id int64) time.Time {
	testInstance.Helper()
	var anchor time.Time
	if anchorErr := stack.pool.QueryRow(stack.ctx, `SELECT anchor_at FROM heartbeat_checks WHERE id = $1`, id).Scan(&anchor); anchorErr != nil {
		testInstance.Fatalf("read anchor: %v", anchorErr)
	}
	return anchor.UTC()
}

func TestOwnedCheckIsNeverTakenDownByTheTick(testInstance *testing.T) {
	stack := newFixture(testInstance)
	stack.addHost(testInstance, ownedHost)
	owned := stack.probeAt(testInstance, "owned", ownedURL, true, nil)

	// (a) far past its deadline: kept alive, never down.
	refreshAt := created.Add(ownedFarFuture)
	if advanced := stack.tick(testInstance, refreshAt); len(advanced) != 0 {
		testInstance.Fatalf("tick advanced %+v, want nothing", advanced)
	}
	got := stack.get(testInstance, owned.ID)
	if got.State != heartbeat.StateNew || got.AlertSeq != 0 || got.PendingAlert != nil {
		testInstance.Fatalf("owned check after tick = %+v, want new with no alert", got)
	}
	if anchor := stack.anchorOf(testInstance, owned.ID); !anchor.Equal(refreshAt) {
		testInstance.Fatalf("anchor = %v, want %v (keep-alive)", anchor, refreshAt)
	}
	if advanced := stack.tick(testInstance, refreshAt.Add(ownedFarFuture)); len(advanced) != 0 {
		testInstance.Fatalf("second tick advanced %+v, want nothing", advanced)
	}
	if again := stack.get(testInstance, owned.ID); again.State != heartbeat.StateNew || again.AlertSeq != 0 {
		testInstance.Fatalf("owned check after second tick = %+v", again)
	}
}

func TestKeepAlivePassLogsAtDebugNotInfo(testInstance *testing.T) {
	stack := newFixture(testInstance)
	var logs bytes.Buffer
	stack.store = heartbeat.NewPGStore(stack.pool, stack.sealer, map[string]bool{registry.TypeWebhook: true},
		slog.New(slog.NewJSONHandler(&logs, &slog.HandlerOptions{Level: slog.LevelDebug})))
	stack.addHost(testInstance, ownedHost)
	stack.probeAt(testInstance, "owned", ownedURL, true, nil)

	stack.tick(testInstance, created.Add(ownedFarFuture))

	lines := strings.Split(strings.TrimSpace(logs.String()), "\n")
	if len(lines) != 1 {
		testInstance.Fatalf("log lines = %d (%q), want exactly one keep-alive line", len(lines), logs.String())
	}
	var record map[string]any
	if unmarshalErr := json.Unmarshal([]byte(lines[0]), &record); unmarshalErr != nil {
		testInstance.Fatalf("log line is not JSON: %v", unmarshalErr)
	}
	if record["level"] != "DEBUG" || record["msg"] != "heartbeat watchdog-owned check kept alive" {
		testInstance.Fatalf("keep-alive log = %s, want one DEBUG keep-alive line and no INFO", lines[0])
	}
}

func TestNonOwnedChecksStillGoDownAsMissed(testInstance *testing.T) {
	stack := newFixture(testInstance)
	stack.addHost(testInstance, ownedHost)
	stack.destination(testInstance, "ops")
	owned := stack.probeAt(testInstance, "owned", ownedURL, true, nil)
	unregistered := stack.probeAt(testInstance, "unregistered", otherHostURL, true, nil)
	notExternal := stack.probeAt(testInstance, "not_external", ownedURL, false, nil)
	withToken := stack.probeAt(testInstance, "with_token", ownedURL, false, probeTestToken())
	// An external check cannot hold its own sealed token (DB constraint
	// heartbeat_check_probes_external_no_access_check), so a token row is necessarily non-external.
	push := stack.check(testInstance, "push", "ops")

	advanced := stack.tick(testInstance, created.Add(ownedFarFuture))
	wantDown := map[int64]bool{unregistered.ID: true, notExternal.ID: true, withToken.ID: true, push.ID: true}
	if len(advanced) != len(wantDown) {
		testInstance.Fatalf("advanced %d checks, want %d (every non-owned check)", len(advanced), len(wantDown))
	}
	for _, check := range advanced {
		if !wantDown[check.ID] || check.State != heartbeat.StateDown || check.DownReason == nil ||
			*check.DownReason != heartbeat.ReasonMissed || check.AlertSeq != 1 {
			testInstance.Fatalf("advanced check = %+v, want a non-owned check down as missed", check)
		}
	}
	if got := stack.get(testInstance, owned.ID); got.State != heartbeat.StateNew || got.AlertSeq != 0 {
		testInstance.Fatalf("owned check = %+v, want untouched by the due scan", got)
	}
}

// seqToken is the alert_seq field of the history string; the reset legitimately changes it.
var seqToken = regexp.MustCompile(` seq=\d+`)

func TestOwnedDownCheckResetsKeepingHistory(testInstance *testing.T) {
	for _, reason := range []string{heartbeat.ReasonMissed, heartbeat.ReasonNetwork} {
		testInstance.Run(reason, func(subTest *testing.T) {
			stack := newFixture(subTest)
			var logs bytes.Buffer
			stack.store = heartbeat.NewPGStore(stack.pool, stack.sealer, map[string]bool{registry.TypeWebhook: true},
				slog.New(slog.NewJSONHandler(&logs, &slog.HandlerOptions{Level: slog.LevelInfo})))
			stack.addHost(subTest, ownedHost)
			owned := stack.probeAt(subTest, "owned", ownedURL, true, nil)
			downSince := created.Add(time.Hour)
			stack.markDownDelivered(subTest, owned.ID, reason, downSince, created.Add(30*time.Minute))
			beforeHistory, _ := stack.historyColumns(subTest, owned.ID)

			now := created.Add(ownedFarFuture)
			if advanced := stack.tick(subTest, now); len(advanced) != 0 {
				subTest.Fatalf("tick advanced %+v, want nothing", advanced)
			}

			afterHistory, _ := stack.historyColumns(subTest, owned.ID)
			if seqToken.ReplaceAllString(beforeHistory, "") != seqToken.ReplaceAllString(afterHistory, "") {
				subTest.Fatalf("history columns changed:\nbefore %s\nafter  %s", beforeHistory, afterHistory)
			}
			got := stack.get(subTest, owned.ID)
			if got.State != heartbeat.StateNew || got.DownReason != nil || got.AlertSeq != 2 ||
				got.PendingAlert == nil || *got.PendingAlert != heartbeat.AlertRecovered ||
				got.Probe.DownDetail != nil || got.Probe.ConsecutiveFailures != 0 {
				subTest.Fatalf("owned check after reset = %+v, want new, down fields cleared, alert_seq 2 pending recovered", got)
			}
			if got.DownSince == nil || !got.DownSince.Equal(downSince) {
				subTest.Fatalf("down_since = %v, want retained %v", got.DownSince, downSince)
			}
			if anchor := stack.anchorOf(subTest, owned.ID); !anchor.Equal(now) {
				subTest.Fatalf("anchor = %v, want %v", anchor, now)
			}

			logged := logs.String()
			lines := strings.Split(strings.TrimSpace(logged), "\n")
			if len(lines) != 1 {
				subTest.Fatalf("log lines = %d (%q), want exactly one reset line", len(lines), logged)
			}
			var record map[string]any
			if unmarshalErr := json.Unmarshal([]byte(lines[0]), &record); unmarshalErr != nil {
				subTest.Fatalf("log line is not JSON: %v", unmarshalErr)
			}
			for _, key := range []string{"check_id", "app_id", "check", "down_reason", "down_since"} {
				if _, present := record[key]; !present {
					subTest.Errorf("reset log line lacks %q: %s", key, lines[0])
				}
			}
			if record["down_reason"] != reason {
				subTest.Errorf("down_reason = %v, want %s", record["down_reason"], reason)
			}
			if record["check_id"] != float64(owned.ID) || record["app_id"] != "billing" || record["check"] != "owned" {
				subTest.Errorf("reset log identity fields wrong: %s", lines[0])
			}
			if record["alert_seq"] != float64(2) || record["alert"] != "recovered" {
				subTest.Errorf("log alert_seq/alert = %v/%v, want 2/recovered: %s", record["alert_seq"], record["alert"], lines[0])
			}
			if loggedSince, ok := record["down_since"].(string); !ok || !strings.HasPrefix(loggedSince, "2026-10-18T13:00:00") {
				subTest.Errorf("down_since = %v, want the former down_since %v", record["down_since"], downSince)
			}
			for _, forbidden := range []string{ownedURL, ownedHost, ownedMarker} {
				if strings.Contains(logged, forbidden) {
					subTest.Errorf("log contains %q: %s", forbidden, logged)
				}
			}
		})
	}
}

func TestOwnedUnsentDownIsDroppedWithoutRecovery(testInstance *testing.T) {
	stack := newFixture(testInstance)
	var logs bytes.Buffer
	stack.store = heartbeat.NewPGStore(stack.pool, stack.sealer, map[string]bool{registry.TypeWebhook: true},
		slog.New(slog.NewJSONHandler(&logs, &slog.HandlerOptions{Level: slog.LevelInfo})))
	stack.addHost(testInstance, ownedHost)
	owned := stack.probeAt(testInstance, "owned", ownedURL, true, nil)
	downSince := created.Add(time.Hour)
	stack.markDown(testInstance, owned.ID, heartbeat.ReasonMissed, downSince, created.Add(30*time.Minute))

	stack.tick(testInstance, created.Add(ownedFarFuture))

	got := stack.get(testInstance, owned.ID)
	if got.State != heartbeat.StateNew || got.AlertSeq != 1 || got.PendingAlert != nil || got.DownReason != nil {
		testInstance.Fatalf("unsent-down reset = %+v, want new, alert_seq 1, no pending alert", got)
	}
	if got.DownSince == nil || !got.DownSince.Equal(downSince) {
		testInstance.Fatalf("down_since = %v, want retained %v", got.DownSince, downSince)
	}
	pending, listErr := stack.store.ListPendingAlerts(stack.ctx)
	if listErr != nil || len(pending) != 0 {
		testInstance.Fatalf("ListPendingAlerts = (%+v, %v), want none", pending, listErr)
	}
	var record map[string]any
	if unmarshalErr := json.Unmarshal([]byte(strings.TrimSpace(logs.String())), &record); unmarshalErr != nil {
		testInstance.Fatalf("log is not one JSON line: %v (%q)", unmarshalErr, logs.String())
	}
	if record["alert_seq"] != float64(1) || record["alert"] != "none" {
		testInstance.Errorf("log alert_seq/alert = %v/%v, want 1/none", record["alert_seq"], record["alert"])
	}
}

func TestOwnedRecoveryIsEmittedOnceAndClearsBySeq(testInstance *testing.T) {
	stack := newFixture(testInstance)
	stack.addHost(testInstance, ownedHost)
	owned := stack.probeAt(testInstance, "owned", ownedURL, true, nil)
	stack.markDownDelivered(testInstance, owned.ID, heartbeat.ReasonMissed, created.Add(time.Hour), created.Add(30*time.Minute))

	stack.tick(testInstance, created.Add(ownedFarFuture))
	stack.tick(testInstance, created.Add(ownedFarFuture+time.Minute))
	if got := stack.get(testInstance, owned.ID); got.AlertSeq != 2 {
		testInstance.Fatalf("alert_seq after two ticks = %d, want 2 (no repeat)", got.AlertSeq)
	}

	pending, listErr := stack.store.ListPendingAlerts(stack.ctx)
	if listErr != nil || len(pending) != 1 || pending[0].ID != owned.ID ||
		pending[0].PendingAlert == nil || *pending[0].PendingAlert != heartbeat.AlertRecovered {
		testInstance.Fatalf("ListPendingAlerts = (%+v, %v), want the one recovered alert", pending, listErr)
	}
	if cleared, clearErr := stack.store.ClearPendingAlert(stack.ctx, owned.ID, 1); clearErr != nil || cleared {
		testInstance.Fatalf("ClearPendingAlert with an older seq = (%v, %v), want a no-op", cleared, clearErr)
	}
	if cleared, clearErr := stack.store.ClearPendingAlert(stack.ctx, owned.ID, 2); clearErr != nil || !cleared {
		testInstance.Fatalf("ClearPendingAlert(2) = (%v, %v), want cleared", cleared, clearErr)
	}
}

func TestOwnedResetMixedBatchBumpsOnlyDeliveredDown(testInstance *testing.T) {
	stack := newFixture(testInstance)
	stack.addHost(testInstance, ownedHost)
	delivered := stack.probeAt(testInstance, "delivered", ownedURL, true, nil)
	unsent := stack.probeAt(testInstance, "unsent", ownedURL, true, nil)
	up := stack.probeAt(testInstance, "up", ownedURL, true, nil)
	other := stack.probeAt(testInstance, "other", otherHostURL, true, nil)
	stack.markDownDelivered(testInstance, delivered.ID, heartbeat.ReasonMissed, created.Add(time.Hour), created.Add(30*time.Minute))
	stack.markDown(testInstance, unsent.ID, heartbeat.ReasonMissed, created.Add(time.Hour), created.Add(30*time.Minute))
	if _, markUpErr := stack.pool.Exec(stack.ctx, `UPDATE heartbeat_checks SET state = 'up' WHERE id = $1`, up.ID); markUpErr != nil {
		testInstance.Fatalf("mark up: %v", markUpErr)
	}
	stack.markDownDelivered(testInstance, other.ID, heartbeat.ReasonMissed, created.Add(time.Hour), created.Add(30*time.Minute))
	beforeOther := stack.allColumns(testInstance, other.ID)

	stack.tick(testInstance, created.Add(ownedFarFuture))

	if got := stack.get(testInstance, delivered.ID); got.AlertSeq != 2 || got.PendingAlert == nil || *got.PendingAlert != heartbeat.AlertRecovered {
		testInstance.Fatalf("delivered-down owned = %+v, want alert_seq 2 pending recovered", got)
	}
	if got := stack.get(testInstance, unsent.ID); got.AlertSeq != 1 || got.PendingAlert != nil {
		testInstance.Fatalf("unsent-down owned = %+v, want alert_seq 1, nothing pending", got)
	}
	if got := stack.get(testInstance, up.ID); got.AlertSeq != 0 || got.PendingAlert != nil || got.State != heartbeat.StateUp {
		testInstance.Fatalf("up owned = %+v, want untouched alert state", got)
	}
	if after := stack.allColumns(testInstance, other.ID); after != beforeOther {
		testInstance.Fatalf("non-owned check changed:\nbefore %s\nafter  %s", beforeOther, after)
	}
}

func TestPausedOwnedCheckIsNotTouched(testInstance *testing.T) {
	stack := newFixture(testInstance)
	stack.addHost(testInstance, ownedHost)
	stale := stack.probeAt(testInstance, "stale", ownedURL, true, nil)
	down := stack.probeAt(testInstance, "down", ownedURL, true, nil)
	stack.markDown(testInstance, down.ID, heartbeat.ReasonMissed, created.Add(time.Hour), created.Add(30*time.Minute))
	up := stack.probeAt(testInstance, "up", ownedURL, true, nil)
	if _, markUpErr := stack.pool.Exec(stack.ctx, `UPDATE heartbeat_checks SET state = 'up' WHERE id = $1`, up.ID); markUpErr != nil {
		testInstance.Fatalf("mark up: %v", markUpErr)
	}
	for _, id := range []int64{stale.ID, down.ID, up.ID} {
		if _, pauseErr := stack.pool.Exec(stack.ctx, `UPDATE heartbeat_checks SET paused = true WHERE id = $1`, id); pauseErr != nil {
			testInstance.Fatalf("pause: %v", pauseErr)
		}
	}
	beforeStale, beforeDown := stack.allColumns(testInstance, stale.ID), stack.allColumns(testInstance, down.ID)
	beforeUp := stack.allColumns(testInstance, up.ID)

	stack.tick(testInstance, created.Add(ownedFarFuture))

	if after := stack.allColumns(testInstance, up.ID); after != beforeUp {
		testInstance.Fatalf("paused up check changed:\nbefore %s\nafter  %s", beforeUp, after)
	}
	if after := stack.allColumns(testInstance, stale.ID); after != beforeStale {
		testInstance.Fatalf("paused stale check changed:\nbefore %s\nafter  %s", beforeStale, after)
	}
	if after := stack.allColumns(testInstance, down.ID); after != beforeDown {
		testInstance.Fatalf("paused down check changed:\nbefore %s\nafter  %s", beforeDown, after)
	}
}

func TestCheckThatStopsBeingOwnedIsNotTakenDownImmediately(testInstance *testing.T) {
	stack := newFixture(testInstance)
	stack.addHost(testInstance, ownedHost)
	owned := stack.probeAt(testInstance, "owned", ownedURL, true, nil)
	refreshAt := created.Add(ownedFarFuture)
	stack.tick(testInstance, refreshAt)

	if removed, removeErr := stack.store.RemoveAccessHost(stack.ctx, ownedHost); removeErr != nil || !removed {
		testInstance.Fatalf("RemoveAccessHost = (%v, %v)", removed, removeErr)
	}
	deadline := refreshAt.Add(ownedTestPeriod + ownedGrace())
	if advanced := stack.tick(testInstance, deadline); len(advanced) != 0 {
		testInstance.Fatalf("tick at the deadline advanced %+v, want nothing", advanced)
	}
	if settleErr := stack.store.SettleWatchdogOwned(stack.ctx, deadline); settleErr != nil {
		testInstance.Fatalf("SettleWatchdogOwned with zero hosts: %v", settleErr)
	}
	if anchor := stack.anchorOf(testInstance, owned.ID); !anchor.Equal(refreshAt) {
		testInstance.Fatalf("zero-host pass wrote the anchor: %v, want %v", anchor, refreshAt)
	}
	if got := stack.get(testInstance, owned.ID); got.State != heartbeat.StateNew {
		testInstance.Fatalf("state = %s, want new at the deadline", got.State)
	}

	advanced := stack.tick(testInstance, deadline.Add(time.Microsecond))
	if len(advanced) != 1 || advanced[0].ID != owned.ID || advanced[0].State != heartbeat.StateDown ||
		advanced[0].DownReason == nil || *advanced[0].DownReason != heartbeat.ReasonMissed || advanced[0].AlertSeq != 1 {
		testInstance.Fatalf("tick just past the deadline advanced %+v, want the check down as missed", advanced)
	}
}

func TestResumedOwnedChecksAreHealedOrKeptAlive(testInstance *testing.T) {
	stack := newFixture(testInstance)
	stack.addHost(testInstance, ownedHost)
	down := stack.probeAt(testInstance, "down", ownedURL, true, nil)
	up := stack.probeAt(testInstance, "up", ownedURL, true, nil)
	stack.markDown(testInstance, down.ID, heartbeat.ReasonMissed, created.Add(time.Hour), created.Add(30*time.Minute))
	if _, markUpErr := stack.pool.Exec(stack.ctx, `UPDATE heartbeat_checks SET state = 'up' WHERE id = $1`, up.ID); markUpErr != nil {
		testInstance.Fatalf("mark up: %v", markUpErr)
	}
	resumeAt := created.Add(2 * time.Hour)
	for _, id := range []int64{down.ID, up.ID} {
		if _, pauseErr := stack.store.Pause(stack.ctx, id, created.Add(90*time.Minute)); pauseErr != nil {
			testInstance.Fatalf("pause %d: %v", id, pauseErr)
		}
		if _, resumeErr := stack.store.Resume(stack.ctx, id, resumeAt); resumeErr != nil {
			testInstance.Fatalf("resume %d: %v", id, resumeErr)
		}
	}

	tickAt := created.Add(ownedFarFuture)
	stack.tick(testInstance, tickAt)

	gotDown := stack.get(testInstance, down.ID)
	// Pause clears the pending down, so the check reads as a delivered down at reset time.
	if gotDown.State != heartbeat.StateNew || gotDown.AlertSeq != 2 || gotDown.PendingAlert == nil ||
		*gotDown.PendingAlert != heartbeat.AlertRecovered ||
		gotDown.DownSince == nil || gotDown.DownReason != nil || gotDown.Probe.ConsecutiveFailures != 0 {
		testInstance.Fatalf("resumed down check = %+v, want reset to new, down_since kept, alert_seq 2 pending recovered", gotDown)
	}
	gotUp := stack.get(testInstance, up.ID)
	if gotUp.State != heartbeat.StateUp || gotUp.AlertSeq != 0 {
		testInstance.Fatalf("resumed up check = %+v, want kept alive in state up", gotUp)
	}
	for _, id := range []int64{down.ID, up.ID} {
		if anchor := stack.anchorOf(testInstance, id); !anchor.Equal(tickAt) {
			testInstance.Fatalf("check %d anchor = %v, want %v (settled by the tick)", id, anchor, tickAt)
		}
	}
}

func TestAdvanceDueAloneNeverTakesDownAnOwnedCheck(testInstance *testing.T) {
	stack := newFixture(testInstance)
	stack.addHost(testInstance, ownedHost)
	owned := stack.probeAt(testInstance, "owned", ownedURL, true, nil)

	advanced, advanceErr := stack.store.AdvanceDue(stack.ctx, created.Add(ownedFarFuture))
	if advanceErr != nil || len(advanced) != 0 {
		testInstance.Fatalf("AdvanceDue = (%+v, %v), want nothing", advanced, advanceErr)
	}
	if got := stack.get(testInstance, owned.ID); got.State != heartbeat.StateNew || got.AlertSeq != 0 || got.PendingAlert != nil {
		testInstance.Fatalf("owned check after AdvanceDue alone = %+v, want untouched", got)
	}
}

func TestHostReadFailureCommitsNothing(testInstance *testing.T) {
	stack := newFixture(testInstance)
	stack.addHost(testInstance, ownedHost)
	owned := stack.probeAt(testInstance, "owned", ownedURL, true, nil)
	dueProbe := stack.probeAt(testInstance, "due_probe", otherHostURL, false, nil)
	stack.markDown(testInstance, owned.ID, heartbeat.ReasonMissed, created.Add(time.Hour), created.Add(30*time.Minute))
	beforeOwned, beforeDue := stack.allColumns(testInstance, owned.ID), stack.allColumns(testInstance, dueProbe.ID)

	if _, dropErr := stack.pool.Exec(stack.ctx, `DROP TABLE access_hosts`); dropErr != nil {
		testInstance.Fatalf("drop access_hosts: %v", dropErr)
	}
	now := created.Add(ownedFarFuture)
	settleErr := stack.store.SettleWatchdogOwned(stack.ctx, now)
	if settleErr == nil || !strings.Contains(settleErr.Error(), "list access hosts") {
		testInstance.Fatalf("SettleWatchdogOwned error = %v, want one naming list access hosts", settleErr)
	}
	advanced, advanceErr := stack.store.AdvanceDue(stack.ctx, now)
	if advanceErr == nil || !strings.Contains(advanceErr.Error(), "list access hosts") || len(advanced) != 0 {
		testInstance.Fatalf("AdvanceDue = (%+v, %v), want an error naming list access hosts", advanced, advanceErr)
	}
	if after := stack.allColumns(testInstance, owned.ID); after != beforeOwned {
		testInstance.Fatalf("owned check changed:\nbefore %s\nafter  %s", beforeOwned, after)
	}
	if after := stack.allColumns(testInstance, dueProbe.ID); after != beforeDue {
		testInstance.Fatalf("due check changed:\nbefore %s\nafter  %s", beforeDue, after)
	}

	// Idle: with nothing due the due scan does no host read, so the dropped table is not touched.
	idle, idleErr := stack.store.AdvanceDue(stack.ctx, created)
	if idleErr != nil || len(idle) != 0 {
		testInstance.Fatalf("idle AdvanceDue = (%+v, %v), want nil error and nothing", idle, idleErr)
	}
}

// TestTickOwnershipMatchesTheSharedFixtureTable creates one check per storable fixture, runs a tick far past
// the deadline and requires "stayed new" to equal the fixture's Owned flag and SendsAccessToken. The prober
// half of the same slice is TestProberSuppressionMatchesSharedOwnershipTable.
func TestTickOwnershipMatchesTheSharedFixtureTable(testInstance *testing.T) {
	stack := newFixture(testInstance)
	stack.addHost(testInstance, heartbeat.AccessParityHost)
	stack.destination(testInstance, "ops")
	hostSet := heartbeat.NewAccessHostSet([]string{heartbeat.AccessParityHost})

	ids := map[string]int64{}
	for index, fixtureCase := range heartbeat.AccessParityFixtures {
		if fixtureCase.UnitOnly {
			continue
		}
		var token *heartbeat.AccessToken
		if fixtureCase.HasOwnToken {
			token = probeTestToken()
		}
		name := fmt.Sprintf("parity_%d", index)
		ids[fixtureCase.Name] = stack.probeAt(testInstance, name, fixtureCase.URL, fixtureCase.External, token).ID
	}
	stack.tick(testInstance, created.Add(ownedFarFuture))

	for _, fixtureCase := range heartbeat.AccessParityFixtures {
		if fixtureCase.UnitOnly {
			continue
		}
		testInstance.Run(fixtureCase.Name, func(subTest *testing.T) {
			state := stack.get(subTest, ids[fixtureCase.Name]).State
			sends := hostSet.SendsAccessToken(fixtureCase.URL, fixtureCase.External, fixtureCase.HasOwnToken)
			wantState := heartbeat.StateDown
			if fixtureCase.Owned {
				wantState = heartbeat.StateNew
			}
			if state != wantState || sends != fixtureCase.Owned {
				subTest.Errorf("state = %s (want %s), SendsAccessToken = %v (want %v)", state, wantState, sends, fixtureCase.Owned)
			}
		})
	}
}
