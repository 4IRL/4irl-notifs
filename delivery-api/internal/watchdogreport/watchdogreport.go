// Package watchdogreport holds the latest run summary the external watchdog Worker pushes to
// delivery-api: validation, the staleness rule, and a one-row Postgres store. It must not import
// httpapi.
package watchdogreport

import (
	"fmt"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	// StaleAfter is how long after reported_at a report counts as stale. It matches the grace of the
	// notifs_ops watchdog_report heartbeat (5m period + 10m grace).
	StaleAfter = 15 * time.Minute
	// MaxTargets is the most targets one report may carry.
	MaxTargets = 16
	// MaxDetailLen is the longest detail, counted in runes.
	MaxDetailLen = 500
	// MaxFutureSkew is how far ahead of the server clock run_at may be.
	MaxFutureSkew = 5 * time.Minute

	minRunAtYear  = 2000
	minHTTPStatus = 100
	maxHTTPStatus = 599
	maxDurationMS = 600000
)

var targetIDPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,62}$`)

// TargetResult is one probed target's outcome.
type TargetResult struct {
	ID         string  `json:"id"`
	OK         bool    `json:"ok"`
	Detail     *string `json:"detail"`
	HTTPStatus *int    `json:"http_status"`
	DurationMS *int    `json:"duration_ms"`
}

// Submission is what the Worker posts: a run summary without the server-stamped ReportedAt.
type Submission struct {
	RunAt   time.Time
	Targets []TargetResult
}

// Report is the stored run summary. ReportedAt is the server's clock at save time.
type Report struct {
	RunAt      time.Time
	ReportedAt time.Time
	Targets    []TargetResult
}

// ValidationError carries a client-safe message.
type ValidationError struct {
	Message string
}

// Error implements error.
func (validation *ValidationError) Error() string { return validation.Message }

func invalid(format string, args ...any) error {
	return &ValidationError{Message: fmt.Sprintf(format, args...)}
}

// Validate checks submission against the contract rules. now is the server clock.
func Validate(submission Submission, now time.Time) error {
	if submission.RunAt.IsZero() {
		return invalid("run_at is required")
	}
	if submission.RunAt.Year() < minRunAtYear {
		// Also keeps timestamps Postgres cannot encode (year 0000) from becoming a 500 at Save.
		return invalid("run_at is too far in the past")
	}
	if submission.RunAt.After(now.Add(MaxFutureSkew)) {
		return invalid("run_at is too far in the future")
	}
	if len(submission.Targets) < 1 || len(submission.Targets) > MaxTargets {
		return invalid("targets must have 1 to %d entries", MaxTargets)
	}
	seen := make(map[string]struct{}, len(submission.Targets))
	for _, target := range submission.Targets {
		if !targetIDPattern.MatchString(target.ID) {
			return invalid("target id is invalid")
		}
		if _, duplicate := seen[target.ID]; duplicate {
			return invalid("target id %q is duplicated", target.ID)
		}
		seen[target.ID] = struct{}{}
		if target.Detail != nil && utf8.RuneCountInString(*target.Detail) > MaxDetailLen {
			return invalid("detail must be at most %d characters", MaxDetailLen)
		}
		if target.Detail != nil && strings.ContainsRune(*target.Detail, 0) {
			// Postgres jsonb cannot store U+0000, so Save would fail with a 500.
			return invalid("detail must not contain NUL")
		}
		if target.HTTPStatus != nil && (*target.HTTPStatus < minHTTPStatus || *target.HTTPStatus > maxHTTPStatus) {
			return invalid("http_status must be %d to %d", minHTTPStatus, maxHTTPStatus)
		}
		if target.DurationMS != nil && (*target.DurationMS < 0 || *target.DurationMS > maxDurationMS) {
			return invalid("duration_ms must be 0 to %d", maxDurationMS)
		}
	}
	return nil
}

// IsStale reports whether a report stored at reportedAt is stale at now. No report is stale.
func IsStale(reportedAt *time.Time, now time.Time) bool {
	if reportedAt == nil {
		return true
	}
	return now.Sub(*reportedAt) > StaleAfter
}
