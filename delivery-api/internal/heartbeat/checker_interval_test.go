package heartbeat

import (
	"strings"
	"testing"
	"time"
)

func TestCheckerIntervalFromEnv(testInstance *testing.T) {
	testCases := []struct {
		name    string
		value   string
		want    time.Duration
		wantErr bool
	}{
		{name: "empty gives the default", value: "", want: DefaultCheckerInterval},
		{name: "two seconds", value: "2", want: 2 * time.Second},
		{name: "smallest", value: "1", want: time.Second},
		{name: "largest is the default", value: "30", want: 30 * time.Second},
		{name: "zero", value: "0", wantErr: true},
		{name: "negative", value: "-3", wantErr: true},
		{name: "above the default", value: "31", wantErr: true},
		{name: "not a number", value: "abc", wantErr: true},
		{name: "with spaces", value: " 5 ", wantErr: true},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			got, err := CheckerIntervalFromEnv(func(name string) string {
				if name != "DELIVERY_HEARTBEAT_CHECK_INTERVAL_SECONDS" {
					subTest.Fatalf("read env %q, want DELIVERY_HEARTBEAT_CHECK_INTERVAL_SECONDS", name)
				}
				return testCase.value
			})
			if testCase.wantErr {
				if err == nil {
					subTest.Fatalf("CheckerIntervalFromEnv(%q) = %v, want an error", testCase.value, got)
				}
				if !strings.Contains(err.Error(), "DELIVERY_HEARTBEAT_CHECK_INTERVAL_SECONDS") {
					subTest.Fatalf("error %q should name the variable", err)
				}
				if testCase.value != "" && strings.Contains(err.Error(), strings.TrimSpace(testCase.value)) {
					subTest.Fatalf("error %q must not contain the raw value %q", err, testCase.value)
				}
				return
			}
			if err != nil || got != testCase.want {
				subTest.Fatalf("CheckerIntervalFromEnv(%q) = (%v, %v), want %v", testCase.value, got, err, testCase.want)
			}
		})
	}
}
