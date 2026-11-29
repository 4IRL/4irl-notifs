package personsvc

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

const testDisplayName = "SECRETNAME App"

func TestUpdateAppDisplayNameRequestShape(testInstance *testing.T) {
	type capturedRequest struct{ method, path, contentType, id, secret, body string }
	captured := make(chan capturedRequest, 1)
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		raw, _ := io.ReadAll(request.Body)
		captured <- capturedRequest{
			method:      request.Method,
			path:        request.URL.Path,
			contentType: request.Header.Get("Content-Type"),
			id:          request.Header.Get("CF-Access-Client-Id"),
			secret:      request.Header.Get("CF-Access-Client-Secret"),
			body:        string(raw),
		}
		writer.WriteHeader(http.StatusOK)
	}))
	defer server.Close()

	client := NewClient(Config{
		BaseURL: server.URL + "/", AccessClientID: testClientID, AccessClientSecret: testClientSecret,
	})
	if updateErr := client.UpdateAppDisplayName(context.Background(), "my-app", "My App"); updateErr != nil {
		testInstance.Fatalf("UpdateAppDisplayName: %v", updateErr)
	}
	got := <-captured
	if got.method != http.MethodPatch || got.path != "/apps/my-app" {
		testInstance.Fatalf("got %s %s", got.method, got.path)
	}
	if got.contentType != "application/json" {
		testInstance.Fatalf("content type %q", got.contentType)
	}
	if got.id != testClientID || got.secret != testClientSecret {
		testInstance.Fatalf("access headers %q %q", got.id, got.secret)
	}
	if got.body != `{"display_name":"My App"}` {
		testInstance.Fatalf("body %q", got.body)
	}

	testInstance.Run("an app id with a reserved character stays one escaped segment", func(subTest *testing.T) {
		requestURIs := make(chan string, 1)
		escapedServer := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
			requestURIs <- request.RequestURI
			writer.WriteHeader(http.StatusOK)
		}))
		defer escapedServer.Close()
		escapedClient := NewClient(Config{
			BaseURL: escapedServer.URL + "/", AccessClientID: testClientID, AccessClientSecret: testClientSecret,
		})

		if updateErr := escapedClient.UpdateAppDisplayName(context.Background(), "a b", "My App"); updateErr != nil {
			subTest.Fatalf("UpdateAppDisplayName: %v", updateErr)
		}

		if gotURI := <-requestURIs; gotURI != "/apps/a%20b" {
			subTest.Fatalf("request URI %q, want /apps/a%%20b", gotURI)
		}
	})
}

func TestUpdateAppDisplayNameStatuses(testInstance *testing.T) {
	tests := []struct {
		status       int
		wantErr      bool
		wantNotFound bool
	}{
		{http.StatusOK, false, false},
		{http.StatusNoContent, false, false},
		{http.StatusBadRequest, true, false},
		{http.StatusNotFound, true, true},
		{http.StatusInternalServerError, true, false},
		{http.StatusBadGateway, true, false},
	}
	for _, testCase := range tests {
		testInstance.Run(http.StatusText(testCase.status), func(subTest *testing.T) {
			var calls atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
				calls.Add(1)
				writer.WriteHeader(testCase.status)
				_, _ = writer.Write([]byte("BODYLEAK " + testClientSecret))
			}))
			defer server.Close()
			client := NewClient(Config{BaseURL: server.URL, AccessClientID: "i", AccessClientSecret: testClientSecret})
			updateErr := client.UpdateAppDisplayName(context.Background(), "a", testDisplayName)
			if (updateErr != nil) != testCase.wantErr {
				subTest.Fatalf("err=%v wantErr=%v", updateErr, testCase.wantErr)
			}
			if errors.Is(updateErr, ErrAppNotFound) != testCase.wantNotFound {
				subTest.Fatalf("err=%v wantNotFound=%v", updateErr, testCase.wantNotFound)
			}
			if calls.Load() != 1 {
				subTest.Fatalf("calls=%d", calls.Load())
			}
			if updateErr != nil {
				text := updateErr.Error()
				for _, leak := range []string{"BODYLEAK", testClientSecret, "SECRETNAME"} {
					if strings.Contains(text, leak) {
						subTest.Fatalf("error leaks %q: %q", leak, text)
					}
				}
			}
		})
	}
}

func TestUpdateAppDisplayNameTimeout(testInstance *testing.T) {
	release := make(chan struct{})
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		<-release
	}))
	defer server.Close()
	defer close(release)
	client := NewClient(Config{BaseURL: server.URL, Timeout: 50 * time.Millisecond})
	updateErr := client.UpdateAppDisplayName(context.Background(), "a", "A")
	if updateErr == nil {
		testInstance.Fatal("want timeout error")
	}
	if !errors.Is(updateErr, context.DeadlineExceeded) && !os.IsTimeout(updateErr) {
		testInstance.Fatalf("want a timeout error, got %v", updateErr)
	}
	if calls.Load() != 1 {
		testInstance.Fatalf("calls=%d", calls.Load())
	}
}

func TestUpdateAppDisplayNameBlankNameSendsNoRequest(testInstance *testing.T) {
	for _, name := range []string{"", " ", "\t\n  "} {
		testInstance.Run("blank", func(subTest *testing.T) {
			var calls atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, _ *http.Request) {
				calls.Add(1)
			}))
			defer server.Close()
			client := NewClient(Config{BaseURL: server.URL})
			if updateErr := client.UpdateAppDisplayName(context.Background(), "a", name); !errors.Is(updateErr, ErrNameRequired) {
				subTest.Fatalf("err=%v", updateErr)
			}
			if calls.Load() != 0 {
				subTest.Fatalf("calls=%d, want 0", calls.Load())
			}
		})
	}
}

func TestUpdateAppDisplayNameUnconfiguredNeverDials(testInstance *testing.T) {
	if updateErr := NewClient(Config{}).UpdateAppDisplayName(context.Background(), "a", "A"); !errors.Is(updateErr, ErrNotConfigured) {
		testInstance.Fatalf("err=%v", updateErr)
	}
}

func TestUpdateAppDisplayNameLogsStartAndEndWithoutTheName(testInstance *testing.T) {
	tests := []struct {
		name        string
		status      int
		hang        bool
		wantOutcome string
	}{
		{"updated", http.StatusOK, false, "updated"},
		{"not found", http.StatusNotFound, false, "not_found"},
		{"server error", http.StatusInternalServerError, false, "failed"},
		{"timeout", 0, true, "failed"},
	}
	for _, testCase := range tests {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			release := make(chan struct{})
			server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
				if testCase.hang {
					<-release
					return
				}
				writer.WriteHeader(testCase.status)
				_, _ = writer.Write([]byte("BODYLEAK"))
			}))
			defer server.Close()
			defer close(release)

			var buffer bytes.Buffer
			client := NewClient(Config{
				BaseURL: server.URL, AccessClientID: "i", AccessClientSecret: testClientSecret,
				Timeout: 50 * time.Millisecond, Logger: newBufferLogger(&buffer),
			})
			_ = client.UpdateAppDisplayName(context.Background(), "log-app", testDisplayName)

			lines := strings.Split(strings.TrimSpace(buffer.String()), "\n")
			if len(lines) < 2 {
				subTest.Fatalf("want start and end lines, got %q", buffer.String())
			}
			if !strings.Contains(lines[0], "start") {
				subTest.Fatalf("first line not start: %q", lines[0])
			}
			end := lines[len(lines)-1]
			for _, want := range []string{"end", "app_id=log-app", "outcome=" + testCase.wantOutcome, "duration"} {
				if !strings.Contains(end, want) {
					subTest.Fatalf("end line missing %q: %q", want, end)
				}
			}
			if !testCase.hang && !strings.Contains(end, "status=") {
				subTest.Fatalf("end line missing status: %q", end)
			}
			for _, leak := range []string{testClientSecret, "BODYLEAK", "SECRETNAME"} {
				if strings.Contains(buffer.String(), leak) {
					subTest.Fatalf("log leaks %q: %q", leak, buffer.String())
				}
			}
		})
	}
}
