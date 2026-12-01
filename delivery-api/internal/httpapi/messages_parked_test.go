package httpapi

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/message"
)

func parkedDelivery() message.Delivery {
	parkedUntil := adminTimestamp.Add(7 * 24 * time.Hour)
	return message.Delivery{
		ID: 21, MessageID: sampleMessageID, DestinationName: "p_hook", DestinationType: "webhook",
		State: message.StateParked, NextAttemptAt: adminTimestamp,
		CreatedAt: adminTimestamp.Add(-time.Hour), UpdatedAt: adminTimestamp,
		ParkedUntil: &parkedUntil,
	}
}

func TestNewDeliveryViewZeroAudienceHidesParked(testInstance *testing.T) {
	var zeroAudience deliveryAudience

	view := newDeliveryView(parkedDelivery(), zeroAudience)

	if view.State != message.StatePending {
		testInstance.Errorf("state = %q, want %q for the zero-value audience", view.State, message.StatePending)
	}
	if view.NextAttemptAt != nil {
		testInstance.Errorf("next_attempt_at = %v, want omitted for a parked delivery", view.NextAttemptAt)
	}
}

func TestNewDeliveryViewAdminAudienceKeepsParked(testInstance *testing.T) {
	view := newDeliveryView(parkedDelivery(), deliveryAudienceAdmin)

	if view.State != message.StateParked {
		testInstance.Errorf("state = %q, want %q for the admin audience", view.State, message.StateParked)
	}
	if view.NextAttemptAt != nil {
		testInstance.Errorf("next_attempt_at = %v, want omitted for a parked delivery", view.NextAttemptAt)
	}
}

func TestGetMessageShowsParkedDeliveryAsPending(testInstance *testing.T) {
	stored := sampleStoredMessage()
	stored.Deliveries = []message.Delivery{parkedDelivery()}
	fake := &fakeMessages{getResult: stored}

	recorder := serveMessages(fake, nil, http.MethodGet, "/v1/messages/"+sampleMessageID+"?app_id=urls4irl", "")

	body := recorder.Body.String()
	if recorder.Code != http.StatusOK {
		testInstance.Fatalf("status = %d, body = %s; want 200", recorder.Code, body)
	}
	var envelope messageResponseBody
	if decodeErr := json.Unmarshal(recorder.Body.Bytes(), &envelope); decodeErr != nil {
		testInstance.Fatalf("decode body %s: %v", body, decodeErr)
	}
	decoded := envelope.Message
	if len(decoded.Deliveries) != 1 {
		testInstance.Fatalf("deliveries = %d, want 1; body = %s", len(decoded.Deliveries), body)
	}
	if decoded.Deliveries[0].State != message.StatePending || decoded.Deliveries[0].NextAttemptAt != nil {
		testInstance.Errorf("delivery state = %q next_attempt_at = %v, want pending with a null next_attempt_at",
			decoded.Deliveries[0].State, decoded.Deliveries[0].NextAttemptAt)
	}
	if strings.Contains(body, "parked") {
		testInstance.Errorf("body leaks the parked state to an app: %s", body)
	}
}

func TestAdminDeliveryListAndReplayShowParkedAndParkedUntil(testInstance *testing.T) {
	admin := message.AdminDelivery{Delivery: parkedDelivery(), AppID: "urls4irl", Channel: "alerts"}
	fake := &fakeMessages{listDeliveriesResult: []message.AdminDelivery{admin}, replayResult: admin}

	requests := []struct {
		name   string
		method string
		path   string
	}{
		{name: "list", method: http.MethodGet, path: "/v1/admin/deliveries?state=parked"},
		{name: "replay", method: http.MethodPost, path: "/v1/admin/deliveries/21/replay"},
	}
	for _, request := range requests {
		testInstance.Run(request.name, func(subTest *testing.T) {
			recorder := serveMessages(fake, nil, request.method, request.path, "")
			body := recorder.Body.String()
			if recorder.Code != http.StatusOK || !strings.Contains(body, `"state":"parked"`) ||
				!strings.Contains(body, `"parked_until":"2026-10-23T12:00:00Z"`) {
				subTest.Errorf("status = %d, body = %s; want state parked and parked_until", recorder.Code, body)
			}
		})
	}
}
