package engine

import (
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestEnabledFromEnv(testInstance *testing.T) {
	testCases := []struct {
		name    string
		value   string
		want    bool
		wantErr bool
	}{
		{name: "empty is off", value: "", want: false},
		{name: "zero is off", value: "0", want: false},
		{name: "false is off", value: "false", want: false},
		{name: "one is on", value: "1", want: true},
		{name: "true is on", value: "true", want: true},
		{name: "yes is an error", value: "yes", wantErr: true},
		{name: "upper case TRUE is an error", value: "TRUE", wantErr: true},
		{name: "padded is an error", value: " 1", wantErr: true},
		{name: "garbage is an error", value: "secret-looking-value", wantErr: true},
		{name: "two is an error", value: "2", wantErr: true},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			got, err := EnabledFromEnv(func(name string) string {
				if name != "DELIVERY_REMINDERS_ENABLED" {
					subTest.Fatalf("read env %q, want DELIVERY_REMINDERS_ENABLED", name)
				}
				return testCase.value
			})
			if testCase.wantErr {
				if err == nil || err.Error() != "invalid DELIVERY_REMINDERS_ENABLED" {
					subTest.Fatalf("error = %v, want invalid DELIVERY_REMINDERS_ENABLED", err)
				}
				if strings.Contains(err.Error(), testCase.value) {
					subTest.Fatalf("error %q echoes the value", err)
				}
				if got {
					subTest.Fatal("an invalid value must not turn the loop on")
				}
				return
			}
			if err != nil || got != testCase.want {
				subTest.Fatalf("EnabledFromEnv(%q) = (%v, %v), want %v", testCase.value, got, err, testCase.want)
			}
		})
	}
}

func TestTickFromEnv(testInstance *testing.T) {
	valid := []struct {
		value string
		want  time.Duration
	}{
		{value: "", want: Tick},
		{value: "1", want: time.Second},
		{value: "2", want: 2 * time.Second},
		{value: "60", want: 60 * time.Second},
	}
	for _, testCase := range valid {
		got, err := TickFromEnv(func(name string) string {
			if name != "DELIVERY_REMINDERS_TICK_SECONDS" {
				testInstance.Fatalf("read env %q, want DELIVERY_REMINDERS_TICK_SECONDS", name)
			}
			return testCase.value
		})
		if err != nil || got != testCase.want {
			testInstance.Fatalf("TickFromEnv(%q) = (%v, %v), want %v", testCase.value, got, err, testCase.want)
		}
	}
	for _, value := range []string{"0", "-1", "61", "abc", " 5", "1.5", "99999999999999999999"} {
		_, err := TickFromEnv(func(string) string { return value })
		if err == nil || err.Error() != "invalid DELIVERY_REMINDERS_TICK_SECONDS" {
			testInstance.Fatalf("TickFromEnv(%q) error = %v, want invalid DELIVERY_REMINDERS_TICK_SECONDS", value, err)
		}
		if strings.Contains(err.Error(), value) {
			testInstance.Fatalf("error %q echoes the value %q", err, value)
		}
	}
}

func repoFile(testInstance *testing.T, name string) string {
	testInstance.Helper()
	_, thisFile, _, ok := runtime.Caller(0)
	if !ok {
		testInstance.Fatal("cannot locate this test file")
	}
	text, readErr := os.ReadFile(filepath.Join(filepath.Dir(thisFile), "..", "..", "..", "..", name))
	if readErr != nil {
		testInstance.Fatalf("read %s: %v", name, readErr)
	}
	return string(text)
}

// remindersCodeDefaultInteger is the flag's default with the variable unset, spelled as compose and the
// Makefile do (1 on, 0 off).
func remindersCodeDefaultInteger(testInstance *testing.T) int {
	testInstance.Helper()
	enabled, err := EnabledFromEnv(func(string) string { return "" })
	if err != nil {
		testInstance.Fatalf("EnabledFromEnv with the variable unset: %v", err)
	}
	if enabled {
		return 1
	}
	return 0
}

// remindersComposeDefault is the one DELIVERY_REMINDERS_ENABLED default a compose file spells.
func remindersComposeDefault(testInstance *testing.T, composeName string) string {
	testInstance.Helper()
	pattern := regexp.MustCompile(`(?m)^\s*- DELIVERY_REMINDERS_ENABLED=\$\{DELIVERY_REMINDERS_ENABLED:-(\d+)\}\s*$`)
	matches := pattern.FindAllStringSubmatch(repoFile(testInstance, composeName), -1)
	if len(matches) != 1 {
		testInstance.Fatalf("%s has %d DELIVERY_REMINDERS_ENABLED default lines, want exactly 1", composeName, len(matches))
	}
	return matches[0][1]
}

// The dev compose file keeps the loop off, equal to the code default.
func TestRemindersEnabledDefaultMatchesTheDevComposeFile(testInstance *testing.T) {
	want := strconv.Itoa(remindersCodeDefaultInteger(testInstance))
	if got := remindersComposeDefault(testInstance, "docker-compose.yml"); got != want {
		testInstance.Errorf("docker-compose.yml defaults DELIVERY_REMINDERS_ENABLED to %s, want the code default %s", got, want)
	}
}

// Production turns the loop on (reminders-engine P8 rollout), so its default is 1 whatever the code default is.
func TestRemindersEnabledProductionComposeDefaultIsOn(testInstance *testing.T) {
	if got := remindersComposeDefault(testInstance, "docker-compose.prod.yml"); got != "1" {
		testInstance.Errorf("docker-compose.prod.yml defaults DELIVERY_REMINDERS_ENABLED to %s, want 1 (production runs the loop)", got)
	}
}

func TestRemindersEnabledDefaultMatchesTheMakefileDefault(testInstance *testing.T) {
	pattern := regexp.MustCompile(`(?m)^DELIVERY_REMINDERS_DEFAULT := (\d+)$`)
	matches := pattern.FindAllStringSubmatch(repoFile(testInstance, "Makefile"), -1)
	if len(matches) != 1 {
		testInstance.Fatalf("Makefile has %d DELIVERY_REMINDERS_DEFAULT lines, want exactly 1", len(matches))
	}
	if want := strconv.Itoa(remindersCodeDefaultInteger(testInstance)); matches[0][1] != want {
		testInstance.Errorf("Makefile defaults DELIVERY_REMINDERS_ENABLED to %s, want the code default %s", matches[0][1], want)
	}
}

func TestRemindersTickVarIsTestStackOnly(testInstance *testing.T) {
	if strings.Contains(repoFile(testInstance, "docker-compose.prod.yml"), "DELIVERY_REMINDERS_TICK_SECONDS") {
		testInstance.Error("docker-compose.prod.yml sets DELIVERY_REMINDERS_TICK_SECONDS, want the enabled flag only")
	}
	pattern := regexp.MustCompile(`(?m)^\s*- DELIVERY_REMINDERS_TICK_SECONDS=\$\{DELIVERY_REMINDERS_TICK_SECONDS:-\}\s*$`)
	if len(pattern.FindAllString(repoFile(testInstance, "docker-compose.yml"), -1)) != 1 {
		testInstance.Error("docker-compose.yml must pass DELIVERY_REMINDERS_TICK_SECONDS with an empty default exactly once")
	}
}
