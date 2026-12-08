package personsvc

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func listServer(testInstance *testing.T, handler http.HandlerFunc) *httptest.Server {
	testInstance.Helper()
	server := httptest.NewServer(handler)
	testInstance.Cleanup(server.Close)
	return server
}

func TestAppExistsRequestShape(testInstance *testing.T) {
	type captured struct{ method, path, id, secret string }
	seen := make(chan captured, 1)
	server := listServer(testInstance, func(writer http.ResponseWriter, request *http.Request) {
		seen <- captured{request.Method, request.URL.Path,
			request.Header.Get("CF-Access-Client-Id"), request.Header.Get("CF-Access-Client-Secret")}
		_, _ = writer.Write([]byte(`{"apps":[{"app_id":"alpha"},{"app_id":"beta"}]}`))
	})
	client := NewClient(Config{BaseURL: server.URL, AccessClientID: testClientID, AccessClientSecret: testClientSecret})

	found, err := client.AppExists(context.Background(), "beta")
	if err != nil || !found {
		testInstance.Fatalf("AppExists(beta) = %v, %v; want true, nil", found, err)
	}
	got := <-seen
	if got.method != http.MethodGet || got.path != "/apps" || got.id != testClientID || got.secret != testClientSecret {
		testInstance.Fatalf("request = %+v", got)
	}
}

func TestAppExistsResponseCases(testInstance *testing.T) {
	big := `{"apps":[` + strings.Repeat(`{"app_id":"filler_app_padding"},`, 4000) + `{"app_id":"target"}]}`
	if len(big) <= maxResponseBytes || len(big) >= maxListResponseBytes {
		testInstance.Fatalf("fixture size %d must sit between the two limits", len(big))
	}
	over := `{"apps":[` + strings.Repeat(" ", maxListResponseBytes) + `]}`
	testCases := []struct {
		name      string
		status    int
		body      string
		wantFound bool
		wantErr   bool
	}{
		{name: "listed", status: 200, body: `{"apps":[{"app_id":"target"}]}`, wantFound: true},
		{name: "missing", status: 200, body: `{"apps":[{"app_id":"other"}]}`},
		{name: "empty list", status: 200, body: `{"apps":[]}`},
		{name: "non-2xx", status: 500, body: `{"apps":[{"app_id":"target"}]}`, wantErr: true},
		{name: "forbidden", status: 403, body: `nope`, wantErr: true},
		{name: "unparseable 2xx", status: 200, body: `<html>`, wantErr: true},
		{name: "between 64KiB and the list limit", status: 200, body: big, wantFound: true},
		{name: "over the list limit", status: 200, body: over, wantErr: true},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			server := listServer(subTest, func(writer http.ResponseWriter, _ *http.Request) {
				writer.WriteHeader(testCase.status)
				_, _ = writer.Write([]byte(testCase.body))
			})
			var logs bytes.Buffer
			client := NewClient(Config{BaseURL: server.URL, Logger: newBufferLogger(&logs)})

			found, err := client.AppExists(context.Background(), "target")
			if (err != nil) != testCase.wantErr || found != testCase.wantFound {
				subTest.Fatalf("AppExists = %v, %v; want found=%v err=%v", found, err, testCase.wantFound, testCase.wantErr)
			}
			if testCase.name == "over the list limit" {
				for _, want := range []string{"body too large", "app_id=target", "level=ERROR"} {
					if !strings.Contains(logs.String(), want) {
						subTest.Errorf("log %q lacks %q", logs.String(), want)
					}
				}
			}
		})
	}
}

func TestAppExistsTransportErrorAndTimeout(testInstance *testing.T) {
	closed := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	closedURL := closed.URL
	closed.Close()
	if found, err := NewClient(Config{BaseURL: closedURL}).AppExists(context.Background(), "target"); err == nil || found {
		testInstance.Fatalf("transport error: found=%v err=%v; want false, error", found, err)
	}

	release := make(chan struct{})
	slow := listServer(testInstance, func(http.ResponseWriter, *http.Request) { <-release })
	testInstance.Cleanup(func() { close(release) })
	client := NewClient(Config{BaseURL: slow.URL, Timeout: 50 * time.Millisecond})
	if found, err := client.AppExists(context.Background(), "target"); err == nil || found {
		testInstance.Fatalf("timeout: found=%v err=%v; want false, error", found, err)
	}
}

func TestAppExistsNotConfigured(testInstance *testing.T) {
	found, err := NewClient(Config{}).AppExists(context.Background(), "target")
	if err != ErrNotConfigured || found { //nolint:errorlint // the sentinel itself is the contract
		testInstance.Fatalf("AppExists = %v, %v; want false, ErrNotConfigured", found, err)
	}
}
