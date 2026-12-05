package httpapi

import (
	"bytes"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"testing"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/heartbeat"
)

func TestProbePatchExternalFlag(testInstance *testing.T) {
	const patchPath = "/v1/admin/heartbeats/9"
	for _, value := range []string{`null`, `"yes"`, `1`} {
		testInstance.Run("external "+value+" is a 400", func(subTest *testing.T) {
			fake := &fakeHeartbeats{getResult: sampleTokenlessProbeCheck(false), patchResult: sampleTokenlessProbeCheck(false)}

			recorder := serveHeartbeats(fake, nil, http.MethodPatch, patchPath, `{"probe":{"external":`+value+`}}`)

			assertResponse(subTest, recorder, http.StatusBadRequest, errBodyInvalidJSON)
			if len(fake.patchCalls) != 0 {
				subTest.Fatalf("the service was called: %+v", fake.patchCalls)
			}
		})
	}

	// The token exclusivity on a patch needs the stored token state, so the store decides it; the
	// handler only maps the service's ValidationError to a 400.
	serviceErrors := []struct {
		name string
		err  error
		want string
	}{
		{name: "external with a stored token", err: &heartbeat.ValidationError{Message: heartbeat.MessageExternalWithAccessToken}, want: "probe.external cannot be combined with access_token"},
		{name: "over the cap", err: &heartbeat.ValidationError{Message: heartbeat.MessageExternalProbeLimit}, want: "at most 12 probe checks can be probed from outside"},
		{name: "access gated", err: &heartbeat.ValidationError{Message: heartbeat.MessageExternalAccessGated}, want: "probe.external is unavailable: this URL needs Cloudflare Access sign-in, so it cannot be probed from outside"},
		{name: "no probe client", err: &heartbeat.ValidationError{Message: heartbeat.MessageExternalProbeUnavailable}, want: heartbeat.MessageExternalProbeUnavailable},
	}
	for _, testCase := range serviceErrors {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			stored := sampleTokenlessProbeCheck(false)
			fake := &fakeHeartbeats{getResult: stored, patchResult: stored, patchErr: testCase.err}

			recorder := serveHeartbeats(fake, nil, http.MethodPatch, patchPath, `{"probe":{"external":true}}`)

			assertResponse(subTest, recorder, http.StatusBadRequest, `{"error":"`+testCase.want+`"}`+"\n")
		})
	}
}

func TestProbePatchNeverEchoesOrLogsTheCredentials(testInstance *testing.T) {
	const (
		clientID     = "SECRET-PATCH-CLIENT-ID-4d8"
		clientSecret = "SECRET-PATCH-CLIENT-SECRET-2b6"
	)
	replace := `{"probe":{"access_token":{"client_id":"` + clientID + `","client_secret":"` + clientSecret + `"}}}`
	invalidURL := `{"probe":{"url":"http://example.com","access_token":{"client_id":"` + clientID + `","client_secret":"` + clientSecret + `"}}}`
	testCases := []struct {
		name       string
		fake       *fakeHeartbeats
		body       string
		wantStatus int
	}{
		{
			name: "replaced", fake: &fakeHeartbeats{getResult: sampleProbeCheck(), patchResult: sampleProbeCheck()},
			body: replace, wantStatus: http.StatusOK,
		},
		{
			name: "bad url", fake: &fakeHeartbeats{getResult: sampleProbeCheck(), patchResult: sampleProbeCheck()},
			body: invalidURL, wantStatus: http.StatusBadRequest,
		},
		{name: "not found", fake: failingHeartbeats(heartbeat.ErrCheckNotFound), body: replace, wantStatus: http.StatusNotFound},
		{name: "internal error", fake: failingHeartbeats(errors.New("boom")), body: replace, wantStatus: http.StatusInternalServerError},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			var logBuffer bytes.Buffer
			logger := slog.New(slog.NewTextHandler(&logBuffer, nil))

			recorder := serveHeartbeats(testCase.fake, logger, http.MethodPatch, "/v1/admin/heartbeats/9", testCase.body)

			if recorder.Code != testCase.wantStatus {
				subTest.Fatalf("status = %d, want %d (body %s)", recorder.Code, testCase.wantStatus, recorder.Body.String())
			}
			for _, secret := range []string{clientID, clientSecret} {
				if strings.Contains(recorder.Body.String(), secret) {
					subTest.Fatalf("response leaked %q: %s", secret, recorder.Body.String())
				}
				if strings.Contains(logBuffer.String(), secret) {
					subTest.Fatalf("log leaked %q: %s", secret, logBuffer.String())
				}
			}
		})
	}
}
