package watchdogreport

import (
	"errors"
	"strings"
	"testing"
	"time"
)

func text(value string) *string { return &value }
func number(value int) *int     { return &value }

func validTargets() []TargetResult {
	return []TargetResult{{ID: "delivery-api", OK: true, HTTPStatus: number(200), DurationMS: number(142)}}
}

func manyTargets(count int) []TargetResult {
	targets := make([]TargetResult, count)
	for index := range targets {
		targets[index] = TargetResult{ID: "t" + string(rune('a'+index)), OK: true}
	}
	return targets
}

func TestValidate(testInstance *testing.T) {
	now := time.Date(2026, 11, 29, 18, 35, 0, 0, time.UTC)
	testCases := []struct {
		name       string
		submission Submission
		wantErr    bool
	}{
		{name: "valid", submission: Submission{RunAt: now, Targets: validTargets()}},
		{name: "zero run_at", submission: Submission{Targets: validTargets()}, wantErr: true},
		{name: "run_at exactly +5m", submission: Submission{RunAt: now.Add(5 * time.Minute), Targets: validTargets()}},
		{name: "run_at +5m1s", submission: Submission{RunAt: now.Add(5*time.Minute + time.Second), Targets: validTargets()}, wantErr: true},
		{name: "no targets", submission: Submission{RunAt: now}, wantErr: true},
		{name: "16 targets", submission: Submission{RunAt: now, Targets: manyTargets(16)}},
		{name: "17 targets", submission: Submission{RunAt: now, Targets: manyTargets(17)}, wantErr: true},
		{name: "bad id uppercase", submission: Submission{RunAt: now, Targets: []TargetResult{{ID: "Bad", OK: true}}}, wantErr: true},
		{name: "bad id leading hyphen", submission: Submission{RunAt: now, Targets: []TargetResult{{ID: "-a", OK: true}}}, wantErr: true},
		{name: "empty id", submission: Submission{RunAt: now, Targets: []TargetResult{{ID: "", OK: true}}}, wantErr: true},
		{name: "duplicate id", submission: Submission{RunAt: now, Targets: []TargetResult{{ID: "a", OK: true}, {ID: "a", OK: false}}}, wantErr: true},
		{name: "detail 500 chars", submission: Submission{RunAt: now, Targets: []TargetResult{{ID: "a", Detail: text(strings.Repeat("a", 500))}}}},
		{name: "detail 501 chars", submission: Submission{RunAt: now, Targets: []TargetResult{{ID: "a", Detail: text(strings.Repeat("a", 501))}}}, wantErr: true},
		{name: "detail 500 multibyte runes", submission: Submission{RunAt: now, Targets: []TargetResult{{ID: "a", Detail: text(strings.Repeat("é", 500))}}}},
		{name: "detail 501 multibyte runes", submission: Submission{RunAt: now, Targets: []TargetResult{{ID: "a", Detail: text(strings.Repeat("é", 501))}}}, wantErr: true},
		{name: "detail with NUL", submission: Submission{RunAt: now, Targets: []TargetResult{{ID: "a", Detail: text("bad\x00detail")}}}, wantErr: true},
		{name: "id 63 chars", submission: Submission{RunAt: now, Targets: []TargetResult{{ID: strings.Repeat("a", 63)}}}},
		{name: "id 64 chars", submission: Submission{RunAt: now, Targets: []TargetResult{{ID: strings.Repeat("a", 64)}}}, wantErr: true},
		{name: "http_status 99", submission: Submission{RunAt: now, Targets: []TargetResult{{ID: "a", HTTPStatus: number(99)}}}, wantErr: true},
		{name: "http_status 100", submission: Submission{RunAt: now, Targets: []TargetResult{{ID: "a", HTTPStatus: number(100)}}}},
		{name: "http_status 599", submission: Submission{RunAt: now, Targets: []TargetResult{{ID: "a", HTTPStatus: number(599)}}}},
		{name: "http_status 600", submission: Submission{RunAt: now, Targets: []TargetResult{{ID: "a", HTTPStatus: number(600)}}}, wantErr: true},
		{name: "duration -1", submission: Submission{RunAt: now, Targets: []TargetResult{{ID: "a", DurationMS: number(-1)}}}, wantErr: true},
		{name: "duration 0", submission: Submission{RunAt: now, Targets: []TargetResult{{ID: "a", DurationMS: number(0)}}}},
		{name: "duration 600000", submission: Submission{RunAt: now, Targets: []TargetResult{{ID: "a", DurationMS: number(600000)}}}},
		{name: "duration 600001", submission: Submission{RunAt: now, Targets: []TargetResult{{ID: "a", DurationMS: number(600001)}}}, wantErr: true},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			err := Validate(testCase.submission, now)
			if !testCase.wantErr {
				if err != nil {
					subTest.Fatalf("Validate = %v, want nil", err)
				}
				return
			}
			var validation *ValidationError
			if !errors.As(err, &validation) || validation.Message == "" {
				subTest.Fatalf("Validate = %v, want *ValidationError with a message", err)
			}
		})
	}
}

func TestIsStale(testInstance *testing.T) {
	now := time.Date(2026, 11, 29, 18, 35, 0, 0, time.UTC)
	at := func(age time.Duration) *time.Time {
		reported := now.Add(-age)
		return &reported
	}
	testCases := []struct {
		name       string
		reportedAt *time.Time
		want       bool
	}{
		{name: "nil", reportedAt: nil, want: true},
		{name: "fresh", reportedAt: at(time.Minute), want: false},
		{name: "exactly 15m", reportedAt: at(StaleAfter), want: false},
		{name: "15m1s", reportedAt: at(StaleAfter + time.Second), want: true},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.name, func(subTest *testing.T) {
			if got := IsStale(testCase.reportedAt, now); got != testCase.want {
				subTest.Fatalf("IsStale = %v, want %v", got, testCase.want)
			}
		})
	}
}
