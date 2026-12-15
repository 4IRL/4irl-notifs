package heartbeat

import (
	"errors"
	"fmt"
	"strings"
	"testing"
)

func assertValidationMessage(t *testing.T, err error, want string) {
	t.Helper()
	if want == "" {
		if err != nil {
			t.Fatalf("expected no error, got %v", err)
		}
		return
	}
	if err == nil {
		t.Fatalf("expected error %q, got nil", want)
	}
	var validationErr *ValidationError
	if !errors.As(err, &validationErr) {
		t.Fatalf("expected *ValidationError, got %T (%v)", err, err)
	}
	if validationErr.Message != want || err.Error() != want {
		t.Fatalf("message = %q / Error() = %q, want %q", validationErr.Message, err.Error(), want)
	}
}

func TestValidateAppIDAndName(t *testing.T) {
	tests := []struct {
		name  string
		input string
		valid bool
	}{
		{"simple", "nightly_job", true},
		{"single char", "a", true},
		{"digit first", "1abc", true},
		{"63 chars", strings.Repeat("a", 63), true},
		{"empty", "", false},
		{"uppercase", "Nightly", false},
		{"hyphen", "a-b", false},
		{"leading underscore", "_x", false},
		{"64 chars", strings.Repeat("a", 64), false},
		{"trailing newline", "job\n", false},
		{"space", "my job", false},
		{"non ascii", "café", false},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			wantName, wantApp := "", ""
			if !test.valid {
				wantName, wantApp = "invalid name", "invalid app_id"
			}
			assertValidationMessage(t, ValidateName(test.input), wantName)
			assertValidationMessage(t, ValidateAppID(test.input), wantApp)
		})
	}
}

func TestValidatePeriodAndGraceBounds(t *testing.T) {
	periodTests := []struct {
		value int
		valid bool
	}{
		{MinPeriodSeconds - 1, false}, {MinPeriodSeconds, true}, {MaxPeriodSeconds, true},
		{MaxPeriodSeconds + 1, false}, {0, false}, {-1, false},
	}
	for _, test := range periodTests {
		want := ""
		if !test.valid {
			want = "invalid period_seconds"
		}
		assertValidationMessage(t, ValidatePeriodSeconds(test.value), want)
	}
	graceTests := []struct {
		value int
		valid bool
	}{
		{MinGraceSeconds - 1, false}, {MinGraceSeconds, true}, {MaxGraceSeconds, true},
		{MaxGraceSeconds + 1, false}, {0, false}, {-1, false},
	}
	for _, test := range graceTests {
		want := ""
		if !test.valid {
			want = "invalid grace_seconds"
		}
		assertValidationMessage(t, ValidateGraceSeconds(test.value), want)
	}
}

func TestValidateDestinations(t *testing.T) {
	twenty := make([]string, 0, MaxDestinations)
	for index := range MaxDestinations {
		twenty = append(twenty, fmt.Sprintf("dest_%d", index))
	}
	tests := []struct {
		name  string
		input []string
		valid bool
	}{
		{"one", []string{"ops"}, true},
		{"twenty", twenty, true},
		{"twenty one", append(append([]string{}, twenty...), "extra"), false},
		{"nil", nil, true},
		{"empty", []string{}, true},
		{"duplicate", []string{"ops", "ops"}, false},
		{"bad name", []string{"ops", "Bad Name"}, false},
		{"empty name", []string{""}, false},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			want := ""
			if !test.valid {
				want = "invalid destinations"
			}
			assertValidationMessage(t, ValidateDestinations(test.input), want)
		})
	}
}

func TestValidatePingKind(t *testing.T) {
	assertValidationMessage(t, ValidatePingKind(PingSuccess), "")
	assertValidationMessage(t, ValidatePingKind(PingFail), "")
	assertValidationMessage(t, ValidatePingKind(""), "invalid kind")
	assertValidationMessage(t, ValidatePingKind("start"), "invalid kind")
}

func TestValidateNewCheckReportsFirstFailingField(t *testing.T) {
	valid := NewCheck{
		AppID: "billing", Name: "nightly", PeriodSeconds: 3600, GraceSeconds: 600,
		DestinationNames: []string{"ops"},
	}
	assertValidationMessage(t, ValidateNewCheck(valid), "")

	tests := []struct {
		name   string
		mutate func(*NewCheck)
		want   string
	}{
		{"app_id", func(check *NewCheck) { check.AppID = "Bad" }, "invalid app_id"},
		{"name", func(check *NewCheck) { check.Name = "" }, "invalid name"},
		{"period", func(check *NewCheck) { check.PeriodSeconds = 59 }, "invalid period_seconds"},
		{"grace", func(check *NewCheck) { check.GraceSeconds = 59 }, "invalid grace_seconds"},
		{"destinations", func(check *NewCheck) { check.DestinationNames = []string{"ops", "ops"} }, "invalid destinations"},
		{"no destinations is valid", func(check *NewCheck) { check.DestinationNames = nil }, ""},
		{"app_id before name", func(check *NewCheck) { check.AppID, check.Name = "Bad", "Bad" }, "invalid app_id"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			check := valid
			test.mutate(&check)
			assertValidationMessage(t, ValidateNewCheck(check), test.want)
		})
	}
}

// tooManyDestinationNames returns MaxDestinations+1 distinct valid names.
func tooManyDestinationNames() []string {
	names := make([]string, 0, MaxDestinations+1)
	for index := range MaxDestinations + 1 {
		names = append(names, fmt.Sprintf("dest_%d", index))
	}
	return names
}

// TestNormalizeLabel: the edge-rule rows (tab/newline, NUL, FEFF, 200B, 00A0, 0085) are the same list,
// in the same order, with the same expectations as the validation.ts label table in web/src; change
// one table and the other must change with it.
func TestNormalizeLabel(t *testing.T) {
	cases := []struct {
		name  string
		raw   string
		want  string // the stored label when valid and non-clearing
		clear bool   // valid, normalises to nil
		bad   bool   // rejected with "invalid label"
	}{
		{name: "plain", raw: "Billing site", want: "Billing site"},
		{name: "trimmed", raw: "  Billing site  ", want: "Billing site"},
		{name: "empty clears", raw: "", clear: true},
		{name: "whitespace only clears", raw: " \t\n ", clear: true},
		{name: "80 multi-byte ok", raw: strings.Repeat("é", 80), want: strings.Repeat("é", 80)},
		{name: "81 rejected", raw: strings.Repeat("é", 81), bad: true},
		// Go-only rows: the server counts code points, so 80 astral characters pass (the web form
		// counts UTF-16 units and caps at 40 of them, see validation.label.test.ts).
		{name: "80 astral ok", raw: strings.Repeat("\U0001F600", 80), want: strings.Repeat("\U0001F600", 80)},
		{name: "81 astral rejected", raw: strings.Repeat("\U0001F600", 81), bad: true},
		{name: "interior tab", raw: "a\tb", bad: true},
		{name: "interior newline", raw: "a\nb", bad: true},
		{name: "leading tab and trailing newline trimmed", raw: "\ta\n", want: "a"},
		{name: "NUL leading", raw: "\x00a", bad: true},
		{name: "NUL trailing", raw: "a\x00", bad: true},
		{name: "NUL interior", raw: "a\x00b", bad: true},
		// Defence in depth only: JSON decoding turns a bad escape such as a lone surrogate into
		// U+FFFD, so invalid UTF-8 cannot arrive over HTTP. Go-only row (a JS string cannot hold it).
		{name: "invalid utf-8", raw: "a\xffb", bad: true},
		{name: "FEFF leading", raw: "\xef\xbb\xbfa", bad: true},
		{name: "FEFF trailing", raw: "a\xef\xbb\xbf", bad: true},
		{name: "FEFF interior", raw: "a\xef\xbb\xbfb", bad: true},
		{name: "200B interior", raw: "a\xe2\x80\x8bb", bad: true},
		{name: "00A0 at the ends trimmed", raw: "\xc2\xa0a\xc2\xa0", want: "a"},
		{name: "0085 at the ends trimmed", raw: "\u0085a\u0085", want: "a"},
		{name: "0085 interior", raw: "a\u0085b", bad: true},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			got, err := NormalizeLabel(testCase.raw)
			if testCase.bad {
				assertValidationMessage(t, err, "invalid label")
				if got != nil {
					t.Fatalf("label = %q on error, want nil", *got)
				}
				return
			}
			assertValidationMessage(t, err, "")
			if testCase.clear {
				if got != nil {
					t.Fatalf("label = %q, want nil (clear)", *got)
				}
				return
			}
			if got == nil || *got != testCase.want {
				t.Fatalf("label = %v, want %q", got, testCase.want)
			}
		})
	}
}

func TestValidateLabelOnNewCheckAndUpdate(t *testing.T) {
	good, padded, control := "Billing", " Billing", "a\tb"
	base := NewCheck{AppID: "billing", Name: "nightly", PeriodSeconds: 60, GraceSeconds: 60}
	for label, want := range map[*string]string{nil: "", &good: "", &padded: "invalid label", &control: "invalid label"} {
		check := base
		check.Label = label
		assertValidationMessage(t, ValidateNewCheck(check), want)
		assertValidationMessage(t, ValidateCheckUpdate(CheckUpdate{PeriodSeconds: 60, GraceSeconds: 60, Label: label}), want)
	}
}

func TestValidateCheckUpdate(t *testing.T) {
	assertValidationMessage(t, ValidateCheckUpdate(CheckUpdate{
		PeriodSeconds: 60, GraceSeconds: 60, DestinationNames: []string{"ops"},
	}), "")
	assertValidationMessage(t, ValidateCheckUpdate(CheckUpdate{
		PeriodSeconds: 60, GraceSeconds: 60,
	}), "")
	assertValidationMessage(t, ValidateCheckUpdate(CheckUpdate{
		PeriodSeconds: 60, GraceSeconds: 60, DestinationNames: tooManyDestinationNames(),
	}), "invalid destinations")
}
