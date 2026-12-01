package main

import (
	"bytes"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/secretenv"
)

// TestResolveWatchdogReportToken pins the token resolver: unset, short, _FILE and valid inputs, and that a
// short or unreadable token is logged without its value.
func TestResolveWatchdogReportToken(testInstance *testing.T) {
	const validToken = "0123456789abcdef0123456789abcdef0123456789abcdef"
	const shortToken = "SHORT-SECRET-VALUE"
	testCases := []struct {
		name       string
		value      string
		resolveErr error
		want       string
		wantLog    string
	}{
		{name: "unset", value: "", want: ""},
		{name: "whitespace only", value: " \n", want: ""},
		{name: "short", value: shortToken, want: "", wantLog: "too short"},
		{name: "exactly 32 bytes", value: strings.Repeat("a", 32), want: strings.Repeat("a", 32)},
		{name: "31 bytes", value: strings.Repeat("a", 31), want: "", wantLog: "too short"},
		{name: "valid and trimmed", value: " " + validToken + "\n", want: validToken},
		{name: "unreadable", resolveErr: errors.New("read secret file for DELIVERY_WATCHDOG_REPORT_TOKEN: no such file"), want: "", wantLog: "unreadable"},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			var logs bytes.Buffer
			logger := slog.New(slog.NewJSONHandler(&logs, nil))
			resolver := func(key string) (string, error) {
				if key != watchdogReportTokenEnv {
					subTest.Errorf("resolved secret %q, want %q", key, watchdogReportTokenEnv)
				}
				return testCase.value, testCase.resolveErr
			}
			if got := resolveWatchdogReportToken(resolver, logger); got != testCase.want {
				subTest.Fatalf("token resolved to a different value (len %d, want len %d)", len(got), len(testCase.want))
			}
			output := logs.String()
			if testCase.wantLog == "" && output != "" {
				subTest.Fatalf("unexpected log output: %s", output)
			}
			if testCase.wantLog != "" && !strings.Contains(output, testCase.wantLog) {
				subTest.Fatalf("log %q lacks %q", output, testCase.wantLog)
			}
			if strings.TrimSpace(testCase.value) != "" && strings.Contains(output, strings.TrimSpace(testCase.value)) {
				subTest.Fatalf("log output contains the token value: %s", output)
			}
		})
	}
}

// TestResolveWatchdogReportTokenReadsTheFileForm checks the _FILE indirection through the real resolver.
func TestResolveWatchdogReportTokenReadsTheFileForm(testInstance *testing.T) {
	const token = "fedcba9876543210fedcba9876543210fedcba98"
	tokenPath := filepath.Join(testInstance.TempDir(), "watchdog-token")
	if writeErr := os.WriteFile(tokenPath, []byte(token+"\n"), 0o600); writeErr != nil {
		testInstance.Fatalf("write token file: %v", writeErr)
	}
	testInstance.Setenv(watchdogReportTokenEnv, "")
	testInstance.Setenv(watchdogReportTokenEnv+"_FILE", tokenPath)

	var logs bytes.Buffer
	if got := resolveWatchdogReportToken(secretenv.Resolve, slog.New(slog.NewJSONHandler(&logs, nil))); got != token {
		testInstance.Fatalf("token from file has len %d, want %d", len(got), len(token))
	}

	testInstance.Setenv(watchdogReportTokenEnv+"_FILE", filepath.Join(testInstance.TempDir(), "missing"))
	if got := resolveWatchdogReportToken(secretenv.Resolve, slog.New(slog.NewJSONHandler(&logs, nil))); got != "" {
		testInstance.Fatalf("unreadable token file resolved to a value of len %d, want unset", len(got))
	}
	if !strings.Contains(logs.String(), "unreadable") {
		testInstance.Fatalf("no unreadable log: %s", logs.String())
	}
}
