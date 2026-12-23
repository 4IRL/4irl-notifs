package personsvc

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

const (
	secretDisplayName = "Secret Display Name Zq"
	secretDescription = "Secret description Zq"
)

func TestLookupAppResponseCases(testInstance *testing.T) {
	over := `{"apps":[` + strings.Repeat(" ", maxListResponseBytes) + `]}`
	testCases := []struct {
		name            string
		status          int
		body            string
		wantFound       bool
		wantErr         bool
		wantDisplayName string
		wantDescription *string
	}{
		{
			name: "found with string description", status: 200,
			body:      `{"apps":[{"app_id":"other","display_name":"O"},{"app_id":"target","display_name":"Target App","description":"about it"}]}`,
			wantFound: true, wantDisplayName: "Target App", wantDescription: stringPointer("about it"),
		},
		{
			name: "found with null description", status: 200,
			body:      `{"apps":[{"app_id":"target","display_name":"Target App","description":null}]}`,
			wantFound: true, wantDisplayName: "Target App",
		},
		{
			name: "found with absent description", status: 200,
			body:      `{"apps":[{"app_id":"target","display_name":"Target App"}]}`,
			wantFound: true, wantDisplayName: "Target App",
		},
		{name: "not found", status: 200, body: `{"apps":[{"app_id":"other","display_name":"O"}]}`},
		{name: "empty list", status: 200, body: `{"apps":[]}`},
		{name: "non-2xx", status: 500, body: `{"apps":[{"app_id":"target"}]}`, wantErr: true},
		{name: "undecodable", status: 200, body: `<html>`, wantErr: true},
		{name: "oversized", status: 200, body: over, wantErr: true},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			server := listServer(subTest, func(writer http.ResponseWriter, _ *http.Request) {
				writer.WriteHeader(testCase.status)
				_, _ = writer.Write([]byte(testCase.body))
			})
			client := NewClient(Config{BaseURL: server.URL})

			displayName, description, found, err := client.LookupApp(context.Background(), "target")
			if (err != nil) != testCase.wantErr || found != testCase.wantFound {
				subTest.Fatalf("LookupApp = found %v, err %v; want found=%v err=%v", found, err, testCase.wantFound, testCase.wantErr)
			}
			if displayName != testCase.wantDisplayName {
				subTest.Errorf("display name = %q, want %q", displayName, testCase.wantDisplayName)
			}
			if (description == nil) != (testCase.wantDescription == nil) ||
				(description != nil && *description != *testCase.wantDescription) {
				subTest.Errorf("description = %v, want %v", description, testCase.wantDescription)
			}
		})
	}
}

func TestLookupAppSendsAccessHeadersAndDoesNotLogContent(testInstance *testing.T) {
	seen := make(chan [3]string, 1)
	server := listServer(testInstance, func(writer http.ResponseWriter, request *http.Request) {
		seen <- [3]string{request.Method + " " + request.URL.Path,
			request.Header.Get("CF-Access-Client-Id"), request.Header.Get("CF-Access-Client-Secret")}
		_, _ = writer.Write([]byte(`{"apps":[{"app_id":"target","display_name":"` + secretDisplayName +
			`","description":"` + secretDescription + `"}]}`))
	})
	var logs bytes.Buffer
	client := NewClient(Config{BaseURL: server.URL, AccessClientID: testClientID,
		AccessClientSecret: testClientSecret, Logger: newBufferLogger(&logs)})

	if _, _, found, err := client.LookupApp(context.Background(), "target"); err != nil || !found {
		testInstance.Fatalf("LookupApp = found %v, err %v", found, err)
	}
	got := receiveWithin(testInstance, seen)
	if got[0] != "GET /apps" || got[1] != testClientID || got[2] != testClientSecret {
		testInstance.Fatalf("request = %v", got)
	}
	assertNoContentInLogs(testInstance, logs.String())
	if !strings.Contains(logs.String(), "app_id=target") {
		testInstance.Errorf("log %q lacks app_id", logs.String())
	}
}

func TestLookupAppNotConfigured(testInstance *testing.T) {
	_, _, found, err := NewClient(Config{}).LookupApp(context.Background(), "target")
	if !errors.Is(err, ErrNotConfigured) || found {
		testInstance.Fatalf("LookupApp = found %v, err %v; want false, ErrNotConfigured", found, err)
	}
}

func TestCreateAppWithDescriptionRequestBody(testInstance *testing.T) {
	testCases := []struct {
		name        string
		description *string
		wantRaw     string
	}{
		{name: "string", description: stringPointer(secretDescription), wantRaw: `"` + secretDescription + `"`},
		{name: "nil is JSON null", description: nil, wantRaw: `null`},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			type captured struct {
				method, path, contentType, id, secret string
				body                                  map[string]json.RawMessage
			}
			seen := make(chan captured, 1)
			server := listServer(subTest, func(writer http.ResponseWriter, request *http.Request) {
				raw, _ := io.ReadAll(request.Body)
				var body map[string]json.RawMessage
				_ = json.Unmarshal(raw, &body)
				seen <- captured{request.Method, request.URL.Path, request.Header.Get("Content-Type"),
					request.Header.Get("CF-Access-Client-Id"), request.Header.Get("CF-Access-Client-Secret"), body}
				writer.WriteHeader(http.StatusCreated)
			})
			var logs bytes.Buffer
			client := NewClient(Config{BaseURL: server.URL, AccessClientID: testClientID,
				AccessClientSecret: testClientSecret, Logger: newBufferLogger(&logs)})

			if err := client.CreateAppWithDescription(context.Background(), "apps_dates", secretDisplayName, testCase.description); err != nil {
				subTest.Fatalf("CreateAppWithDescription: %v", err)
			}
			got := receiveWithin(subTest, seen)
			if got.method != http.MethodPost || got.path != "/apps" || got.contentType != "application/json" ||
				got.id != testClientID || got.secret != testClientSecret {
				subTest.Fatalf("request = %+v", got)
			}
			if len(got.body) != 3 {
				subTest.Fatalf("body fields = %v, want exactly app_id, display_name, description", got.body)
			}
			if string(got.body["app_id"]) != `"apps_dates"` ||
				string(got.body["display_name"]) != `"`+secretDisplayName+`"` ||
				string(got.body["description"]) != testCase.wantRaw {
				subTest.Errorf("body = %s", got.body)
			}
			assertNoContentInLogs(subTest, logs.String())
		})
	}
}

func TestCreateAppWithDescriptionStatuses(testInstance *testing.T) {
	testCases := []struct {
		name    string
		status  int
		wantErr bool
	}{
		{name: "created", status: 201},
		{name: "ok", status: 200},
		{name: "conflict is success", status: 409},
		{name: "bad request", status: 400, wantErr: true},
		{name: "server error", status: 500, wantErr: true},
		{name: "forbidden", status: 403, wantErr: true},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			server := listServer(subTest, func(writer http.ResponseWriter, _ *http.Request) {
				writer.WriteHeader(testCase.status)
				_, _ = writer.Write([]byte(`body leak ` + secretDisplayName))
			})
			client := NewClient(Config{BaseURL: server.URL})
			err := client.CreateAppWithDescription(context.Background(), "apps_dates", "Dates", nil)
			if (err != nil) != testCase.wantErr {
				subTest.Fatalf("err = %v, wantErr %v", err, testCase.wantErr)
			}
			if err != nil && strings.Contains(err.Error(), secretDisplayName) {
				subTest.Errorf("error leaks response body: %v", err)
			}
		})
	}
}

func TestCreateAppWithDescriptionBlankNameAndUnconfigured(testInstance *testing.T) {
	var called atomic.Bool
	server := listServer(testInstance, func(http.ResponseWriter, *http.Request) { called.Store(true) })
	client := NewClient(Config{BaseURL: server.URL})
	for _, name := range []string{"", "   "} {
		if err := client.CreateAppWithDescription(context.Background(), "apps_dates", name, nil); !errors.Is(err, ErrNameRequired) {
			testInstance.Errorf("name %q: err = %v, want ErrNameRequired", name, err)
		}
	}
	if called.Load() {
		testInstance.Error("a blank display name must not send a request")
	}
	err := NewClient(Config{}).CreateAppWithDescription(context.Background(), "apps_dates", "Dates", nil)
	if !errors.Is(err, ErrNotConfigured) {
		testInstance.Errorf("unconfigured err = %v, want ErrNotConfigured", err)
	}
}

func TestCreateAppKeepsItsBodyWithoutDescription(testInstance *testing.T) {
	seen := make(chan map[string]json.RawMessage, 1)
	server := listServer(testInstance, func(writer http.ResponseWriter, request *http.Request) {
		raw, _ := io.ReadAll(request.Body)
		var body map[string]json.RawMessage
		_ = json.Unmarshal(raw, &body)
		seen <- body
		writer.WriteHeader(http.StatusCreated)
	})
	if err := NewClient(Config{BaseURL: server.URL}).CreateApp(context.Background(), "alpha", "Alpha"); err != nil {
		testInstance.Fatalf("CreateApp: %v", err)
	}
	if body := receiveWithin(testInstance, seen); len(body) != 2 {
		testInstance.Fatalf("CreateApp body = %v, want only app_id and display_name", body)
	}
}

func TestDeleteApp(testInstance *testing.T) {
	testCases := []struct {
		name    string
		status  int
		wantErr bool
	}{
		{name: "deleted", status: 200},
		{name: "no content", status: 204},
		{name: "not found is an error", status: 404, wantErr: true},
		{name: "redirect is an error", status: 302, wantErr: true},
		{name: "server error", status: 500, wantErr: true},
		{name: "bad gateway", status: 502, wantErr: true},
		{name: "forbidden", status: 403, wantErr: true},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			seen := make(chan [3]string, 1)
			server := listServer(subTest, func(writer http.ResponseWriter, request *http.Request) {
				seen <- [3]string{request.Method + " " + request.URL.EscapedPath(),
					request.Header.Get("CF-Access-Client-Id"), request.Header.Get("CF-Access-Client-Secret")}
				writer.WriteHeader(testCase.status)
			})
			client := NewClient(Config{BaseURL: server.URL, AccessClientID: testClientID, AccessClientSecret: testClientSecret})

			err := client.DeleteApp(context.Background(), "apps_birthdays")
			if (err != nil) != testCase.wantErr {
				subTest.Fatalf("err = %v, wantErr %v", err, testCase.wantErr)
			}
			got := receiveWithin(subTest, seen)
			if got[0] != "DELETE /apps/apps_birthdays" || got[1] != testClientID || got[2] != testClientSecret {
				subTest.Fatalf("request = %v", got)
			}
			if err != nil && !strings.Contains(err.Error(), "unexpected status "+strconv.Itoa(testCase.status)) {
				subTest.Errorf("error %q should name status %d", err, testCase.status)
			}
		})
	}
}

func TestDeleteAppEscapesPathAndNotConfigured(testInstance *testing.T) {
	seen := make(chan string, 1)
	server := listServer(testInstance, func(writer http.ResponseWriter, request *http.Request) {
		seen <- request.URL.EscapedPath()
		writer.WriteHeader(http.StatusOK)
	})
	if err := NewClient(Config{BaseURL: server.URL}).DeleteApp(context.Background(), "a/b"); err != nil {
		testInstance.Fatalf("DeleteApp: %v", err)
	}
	if got := receiveWithin(testInstance, seen); got != "/apps/a%2Fb" {
		testInstance.Errorf("path = %q, want /apps/a%%2Fb", got)
	}
	if err := NewClient(Config{}).DeleteApp(context.Background(), "x"); !errors.Is(err, ErrNotConfigured) {
		testInstance.Errorf("unconfigured err = %v, want ErrNotConfigured", err)
	}
}

func stringPointer(value string) *string { return &value }

// receiveWithin fails the test instead of hanging when the server never saw a request.
func receiveWithin[Captured any](testInstance *testing.T, seen <-chan Captured) Captured {
	testInstance.Helper()
	select {
	case value := <-seen:
		return value
	case <-time.After(5 * time.Second):
		testInstance.Fatal("server saw no request")
		var zero Captured
		return zero
	}
}

func TestRenameCallsTransportErrorIsAnError(testInstance *testing.T) {
	closed := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	closedURL := closed.URL
	closed.Close()
	client := NewClient(Config{BaseURL: closedURL})
	ctx := context.Background()

	if _, _, found, err := client.LookupApp(ctx, "target"); err == nil || found {
		testInstance.Errorf("LookupApp transport error: found=%v err=%v; want false, error", found, err)
	}
	if err := client.DeleteApp(ctx, "target"); err == nil {
		testInstance.Error("DeleteApp transport error: want an error")
	}
	if err := client.CreateAppWithDescription(ctx, "target", "Target", nil); err == nil {
		testInstance.Error("CreateAppWithDescription transport error: want an error")
	}
}

func TestRenameCallsBlankAppIDSendsNothing(testInstance *testing.T) {
	var called atomic.Bool
	server := listServer(testInstance, func(http.ResponseWriter, *http.Request) { called.Store(true) })
	client := NewClient(Config{BaseURL: server.URL})
	ctx := context.Background()

	if _, _, _, err := client.LookupApp(ctx, " "); !errors.Is(err, ErrAppIDRequired) {
		testInstance.Errorf("LookupApp err = %v, want ErrAppIDRequired", err)
	}
	if err := client.DeleteApp(ctx, ""); !errors.Is(err, ErrAppIDRequired) {
		testInstance.Errorf("DeleteApp err = %v, want ErrAppIDRequired", err)
	}
	if err := client.CreateAppWithDescription(ctx, "", "Name", nil); !errors.Is(err, ErrAppIDRequired) {
		testInstance.Errorf("CreateAppWithDescription err = %v, want ErrAppIDRequired", err)
	}
	if called.Load() {
		testInstance.Error("a blank app id must not send a request")
	}
}

func TestRenameCallsFailureLogsStatusAndNoContent(testInstance *testing.T) {
	server := listServer(testInstance, func(writer http.ResponseWriter, _ *http.Request) {
		writer.WriteHeader(http.StatusInternalServerError)
		_, _ = writer.Write([]byte(secretDisplayName + secretDescription))
	})
	var logs bytes.Buffer
	client := NewClient(Config{BaseURL: server.URL, Logger: newBufferLogger(&logs)})
	ctx := context.Background()

	_, _, _, _ = client.LookupApp(ctx, "target")
	_ = client.DeleteApp(ctx, "target")
	_ = client.CreateAppWithDescription(ctx, "target", secretDisplayName, stringPointer(secretDescription))

	output := logs.String()
	for _, want := range []string{"personsvc lookup app end", "personsvc delete app end",
		"personsvc create app with description end", "status=500", "duration=", "outcome=failed", "level=ERROR"} {
		if !strings.Contains(output, want) {
			testInstance.Errorf("log lacks %q: %s", want, output)
		}
	}
	assertNoContentInLogs(testInstance, output)
}

func assertNoContentInLogs(testInstance *testing.T, logs string) {
	testInstance.Helper()
	for _, secret := range []string{secretDisplayName, secretDescription, testClientSecret} {
		if strings.Contains(logs, secret) {
			testInstance.Errorf("log output leaks %q: %s", secret, logs)
		}
	}
}
