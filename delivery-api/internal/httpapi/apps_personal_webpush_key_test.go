package httpapi

import (
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

const (
	webPushKeyPath    = personalBasePath + "/webpush-key"
	webPushKeyEnabled = `{"enabled":true,"public_key":"BFFcPW6545a5BNP-yn9U_c0MwemXvzddylFa0KbDtANfRTa-OlDzGPv5pUdZAqIhUCvvDVfgjFOyzApW8X2fk1Q"}`
	webPushKeyOff     = `{"enabled":false}`
)

// fakeWebPushKey scripts WebPushPublicKey.
type fakeWebPushKey struct {
	key     string
	enabled bool
}

func (fake fakeWebPushKey) PublicKey() (string, bool) { return fake.key, fake.enabled }

func TestWebPushKeyEndpointBodies(testInstance *testing.T) {
	const enabledKey = "BFFcPW6545a5BNP-yn9U_c0MwemXvzddylFa0KbDtANfRTa-OlDzGPv5pUdZAqIhUCvvDVfgjFOyzApW8X2fk1Q"
	testCases := []struct {
		name string
		key  WebPushPublicKey
		want string
	}{
		{name: "nil key is disabled", key: nil, want: webPushKeyOff},
		{name: "adapter reporting disabled", key: fakeWebPushKey{key: enabledKey, enabled: false}, want: webPushKeyOff},
		{name: "enabled with empty key fails closed", key: fakeWebPushKey{enabled: true}, want: webPushKeyOff},
		{name: "enabled fixture key", key: fakeWebPushKey{key: enabledKey, enabled: true}, want: webPushKeyEnabled},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			rig := newPersonalRig()
			rig.server = NewServer(ServerConfig{
				PersonalDestinations: rig.fake, WebPushKey: testCase.key,
				AppIdentity: permissiveAppKeys("", ""),
				Logger:      slog.New(slog.NewTextHandler(rig.logs, nil)),
			})
			recorder := rig.serve(http.MethodGet, webPushKeyPath, "")
			if recorder.Code != http.StatusOK {
				subTest.Fatalf("status = %d, want 200", recorder.Code)
			}
			if got := strings.TrimSuffix(recorder.Body.String(), "\n"); got != testCase.want {
				subTest.Fatalf("body = %q, want %q", got, testCase.want)
			}
			if got := recorder.Header().Get("Content-Type"); !strings.HasPrefix(got, "application/json") {
				subTest.Fatalf("Content-Type = %q", got)
			}
			if recorder.Header().Get("Cache-Control") != "no-store" {
				subTest.Fatalf("Cache-Control = %q, want no-store", recorder.Header().Get("Cache-Control"))
			}
			if rig.fake.totalCalls() != 0 {
				subTest.Fatalf("the personal service was called %d times", rig.fake.totalCalls())
			}
		})
	}
}

func TestWebPushKeyEndpointIsGetOnly(testInstance *testing.T) {
	rig := newPersonalRig()
	for _, method := range []string{http.MethodPost, http.MethodPut} {
		request := httptest.NewRequest(method, webPushKeyPath, strings.NewReader("{}"))
		authorizeAsApp(request)
		recorder := httptest.NewRecorder()
		rig.server.Handler().ServeHTTP(recorder, request)
		if recorder.Code != http.StatusMethodNotAllowed {
			testInstance.Errorf("%s status = %d, want 405", method, recorder.Code)
		}
	}
}

func TestWebPushKeyEndpointUnavailableWithoutPersonalService(testInstance *testing.T) {
	server := NewServer(ServerConfig{
		WebPushKey:  fakeWebPushKey{key: "x", enabled: true},
		AppIdentity: permissiveAppKeys("", ""),
		Logger:      slog.New(slog.NewTextHandler(&strings.Builder{}, nil)),
	})
	request := httptest.NewRequest(http.MethodGet, webPushKeyPath, nil)
	authorizeAsApp(request)
	recorder := httptest.NewRecorder()
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusServiceUnavailable {
		testInstance.Fatalf("status = %d, want 503", recorder.Code)
	}
}
