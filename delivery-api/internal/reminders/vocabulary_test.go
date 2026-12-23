package reminders

import (
	"encoding/json"
	"os"
	"testing"
)

type vocabularyFixture struct {
	Statuses []string `json:"statuses"`
	Outcomes []string `json:"outcomes"`
	Reasons  []struct {
		Value string `json:"value"`
		Class string `json:"class"`
	} `json:"reasons"`
}

func loadVocabularyFixture(testInstance *testing.T) vocabularyFixture {
	testInstance.Helper()
	raw, err := os.ReadFile("vocabulary.json")
	if err != nil {
		testInstance.Fatalf("read vocabulary.json: %v", err)
	}
	var fixture vocabularyFixture
	if err := json.Unmarshal(raw, &fixture); err != nil {
		testInstance.Fatalf("parse vocabulary.json: %v", err)
	}
	return fixture
}

// assertSetParity fails on duplicates and on any value missing in either direction.
func assertSetParity(testInstance *testing.T, name string, goValues, fixtureValues []string) {
	testInstance.Helper()
	goSet := map[string]bool{}
	for _, value := range goValues {
		if goSet[value] {
			testInstance.Errorf("%s: duplicate %q in Go list", name, value)
		}
		goSet[value] = true
	}
	fixtureSet := map[string]bool{}
	for _, value := range fixtureValues {
		if fixtureSet[value] {
			testInstance.Errorf("%s: duplicate %q in vocabulary.json", name, value)
		}
		fixtureSet[value] = true
	}
	for value := range goSet {
		if !fixtureSet[value] {
			testInstance.Errorf("%s: %q is in Go but missing from vocabulary.json", name, value)
		}
	}
	for value := range fixtureSet {
		if !goSet[value] {
			testInstance.Errorf("%s: %q is in vocabulary.json but missing from Go", name, value)
		}
	}
}

func TestVocabularyParity(testInstance *testing.T) {
	fixture := loadVocabularyFixture(testInstance)

	var statuses, outcomes, reasons []string
	for _, status := range KnownStatuses() {
		statuses = append(statuses, string(status))
	}
	for _, outcome := range KnownOutcomes() {
		outcomes = append(outcomes, string(outcome))
	}
	for _, reason := range KnownReasons() {
		reasons = append(reasons, string(reason))
	}
	var fixtureReasons []string
	for _, reason := range fixture.Reasons {
		fixtureReasons = append(fixtureReasons, reason.Value)
	}

	assertSetParity(testInstance, "statuses", statuses, fixture.Statuses)
	assertSetParity(testInstance, "outcomes", outcomes, fixture.Outcomes)
	assertSetParity(testInstance, "reasons", reasons, fixtureReasons)
}

func TestVocabularyReasonClasses(testInstance *testing.T) {
	fixture := loadVocabularyFixture(testInstance)
	for _, reason := range fixture.Reasons {
		value := Reason(reason.Value)
		switch reason.Class {
		case "reclaimable":
			if !IsReclaimableReason(value) || IsTerminalReason(value) {
				testInstance.Errorf("reason %q is class reclaimable in vocabulary.json but Go disagrees", reason.Value)
			}
		case "terminal":
			if !IsTerminalReason(value) || IsReclaimableReason(value) {
				testInstance.Errorf("reason %q is class terminal in vocabulary.json but Go disagrees", reason.Value)
			}
		default:
			testInstance.Errorf("reason %q has unknown class %q", reason.Value, reason.Class)
		}
	}
}

func TestVocabularyReasonsExcludeOutcomes(testInstance *testing.T) {
	fixture := loadVocabularyFixture(testInstance)
	for _, reason := range fixture.Reasons {
		if reason.Value == "sent" || reason.Value == "sent_fallback" {
			testInstance.Errorf("%q is an outcome, never a reason", reason.Value)
		}
	}
	for _, reason := range KnownReasons() {
		if reason == Reason(OutcomeSent) || reason == Reason(OutcomeSentFallback) {
			testInstance.Errorf("%q is an outcome, never a reason", reason)
		}
	}
}

func TestReclaimableReasonsExactlyFive(testInstance *testing.T) {
	want := map[Reason]bool{
		ReasonSendFailed: true, ReasonOverCap: true, ReasonMissingTimezone: true,
		ReasonMissingTemplate: true, ReasonDestinationUnavailable: true,
	}
	terminal := 0
	for _, reason := range KnownReasons() {
		if IsReclaimableReason(reason) != want[reason] {
			testInstance.Errorf("IsReclaimableReason(%q) = %v, want %v", reason, !want[reason], want[reason])
		}
		if IsTerminalReason(reason) {
			terminal++
		}
	}
	if terminal != 12 {
		testInstance.Errorf("terminal reasons = %d, want 12", terminal)
	}
	if IsReclaimableReason("bogus") || IsTerminalReason("bogus") {
		testInstance.Error("unknown reason must be neither reclaimable nor terminal")
	}
}

func TestKnownListsAreFresh(testInstance *testing.T) {
	first := KnownReasons()
	first[0] = "mutated"
	if KnownReasons()[0] == "mutated" {
		testInstance.Error("KnownReasons returned a shared slice")
	}
}
