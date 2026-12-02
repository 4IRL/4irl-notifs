//go:build integration

package heartbeat_test

import (
	"strings"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/heartbeat"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
)

const pendingHookName = "hb_pending_hook"

// pendingDestination inserts a webhook destination with no URL yet (pending).
func (stack fixture) pendingDestination(testInstance *testing.T, name string, enabled bool) {
	testInstance.Helper()
	var disabledBy *string
	if !enabled {
		operator := registry.ActorOperator
		disabledBy = &operator
	}
	if _, err := stack.registry.InsertDestination(stack.ctx, registry.StoredDestination{
		Name: name, Type: registry.TypeWebhook, Config: map[string]string{}, Enabled: enabled,
		DisabledBy: disabledBy, Kind: registry.KindBusiness,
	}); err != nil {
		testInstance.Fatalf("insert pending destination %s: %v", name, err)
	}
}

func TestUnassignedPredicateCountsAnEnabledPendingDestinationAsAssigned(testInstance *testing.T) {
	stack := newFixture(testInstance) // supported set: {webhook: true}
	stack.pendingDestination(testInstance, "pending_on", true)
	stack.pendingDestination(testInstance, "pending_off", false)
	stack.check(testInstance, "enabled_pending", "pending_on")
	stack.check(testInstance, "disabled_pending", "pending_off")
	stack.setPending(testInstance, "enabled_pending")
	stack.setPending(testInstance, "disabled_pending")

	listed, total, err := stack.store.ListUnassignedAlerts(stack.ctx, 50)
	if err != nil {
		testInstance.Fatalf("ListUnassignedAlerts: %v", err)
	}
	counted, countErr := stack.store.CountUnassignedAlerts(stack.ctx)
	if countErr != nil || counted != 1 || total != 1 {
		testInstance.Fatalf("count = (%d, %v), total = %d, want 1 (only the disabled-pending check)", counted, countErr, total)
	}
	if len(listed) != 1 || listed[0].Name != "disabled_pending" {
		testInstance.Fatalf("listed = %+v, want only disabled_pending", listed)
	}
}

func TestHeartbeatStoreLoadsDestinationIDs(testInstance *testing.T) {
	stack := newFixture(testInstance)
	stack.pendingDestination(testInstance, "id_hook", true)
	stored := stack.check(testInstance, "with_id", "id_hook")
	if len(stored.Destinations) != 1 || stored.Destinations[0].ID == 0 || stored.Destinations[0].Name != "id_hook" {
		testInstance.Fatalf("destinations = %+v, want one with a non-zero id", stored.Destinations)
	}
}

// parkedDeliveryCount counts parked deliveries, all delivery rows and all message rows.
func (stack *heartbeatStack) parkedDeliveryCount(testInstance *testing.T) (int, int, int) {
	testInstance.Helper()
	var parked, deliveries, messages int
	if scanErr := stack.pool.QueryRow(stack.ctx,
		`SELECT (SELECT count(*) FROM message_deliveries WHERE state = 'parked'),
		        (SELECT count(*) FROM message_deliveries), (SELECT count(*) FROM messages)`).
		Scan(&parked, &deliveries, &messages); scanErr != nil {
		testInstance.Fatalf("count deliveries: %v", scanErr)
	}
	return parked, deliveries, messages
}

func TestPendingDestinationAlertParksThenReleasesWhenTheURLIsFilled(testInstance *testing.T) {
	stack := startHeartbeatStack(testInstance)
	if _, createErr := stack.registry.CreateDestination(stack.ctx, registry.DestinationInput{
		Name: pendingHookName, Type: registry.TypeWebhook,
	}); createErr != nil {
		testInstance.Fatalf("create pending destination: %v", createErr)
	}
	if _, createErr := stack.service.Create(stack.ctx, heartbeat.NewCheck{
		AppID: e2eAppID, Name: e2eCheckName, PeriodSeconds: e2ePeriodSeconds, GraceSeconds: e2eGraceSeconds,
		DestinationNames: []string{pendingHookName},
	}); createErr != nil {
		testInstance.Fatalf("Create: %v", createErr)
	}
	if _, failErr := stack.service.Fail(stack.ctx, e2eAppID, e2eCheckName); failErr != nil {
		testInstance.Fatalf("Fail: %v", failErr)
	}
	stack.tick(testInstance)

	// The alert is accepted (cleared) and the worker parks its one delivery.
	deadline := time.Now().Add(e2eWaitTimeout)
	for {
		if parked, _, _ := stack.parkedDeliveryCount(testInstance); parked == 1 {
			break
		}
		if time.Now().After(deadline) {
			testInstance.Fatal("timed out waiting for the alert delivery to park")
		}
		time.Sleep(e2ePollInterval)
	}
	// Further ticks resubmit nothing: no second message or delivery, nothing sent.
	stack.requireQuiet(testInstance, 0)
	if parked, deliveries, messages := stack.parkedDeliveryCount(testInstance); parked != 1 || deliveries != 1 || messages != 1 {
		testInstance.Fatalf("parked = %d, deliveries = %d, messages = %d, want exactly 1 each", parked, deliveries, messages)
	}

	// Filling the URL releases the parked delivery and the webhook receives it.
	if _, updateErr := stack.registry.UpdateDestination(stack.ctx, pendingHookName, registry.DestinationPatch{
		Secrets: map[string]string{
			"url":            stack.receiver.server.URL + "/" + pendingHookName,
			"signing_secret": e2eSigningSecret,
		},
	}); updateErr != nil {
		testInstance.Fatalf("fill the URL: %v", updateErr)
	}
	stack.receiver.waitForRequests(testInstance, 1)
	if got := stack.receiver.received()[0].path; got != "/"+pendingHookName {
		testInstance.Fatalf("webhook path = %q, want /%s", got, pendingHookName)
	}
	stack.requireQuiet(testInstance, 1)
	var state string
	if scanErr := stack.pool.QueryRow(stack.ctx, `SELECT state FROM message_deliveries`).Scan(&state); scanErr != nil || state != "delivered" {
		testInstance.Fatalf("delivery state = %q (%v), want delivered", state, scanErr)
	}
	var idempotencyKey string
	if scanErr := stack.pool.QueryRow(stack.ctx, `SELECT idempotency_key FROM messages`).Scan(&idempotencyKey); scanErr != nil ||
		!strings.HasPrefix(idempotencyKey, "hb:") {
		testInstance.Fatalf("idempotency key = %q (%v), want an hb: key", idempotencyKey, scanErr)
	}
}
