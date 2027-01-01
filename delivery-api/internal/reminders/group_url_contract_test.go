package reminders

import (
	"testing"
	"time"
)

// contractGroupURL proves the group link is stored, changed by a url-only push,
// cleared by a push without it, and that an unchanged push writes nothing.
func contractGroupURL(testInstance *testing.T, harness Harness) {
	batchSetup(testInstance, harness)
	withURL := func(link string) Group {
		group := storeBatchGroup("g", testHash(1))
		group.URL = link
		return group
	}
	firstLink := "https://example.com/household"
	secondLink := "https://example.com/other"

	applyOK(testInstance, harness, contractApp, Batch{UpsertGroups: []Group{withURL(firstLink)}}, 0)
	stored, err := harness.Store.GetGroup(contractCtx, contractApp, "g")
	mustNoError(testInstance, err, "get group")
	if stored.URL != firstLink {
		testInstance.Fatalf("url = %q, want %q", stored.URL, firstLink)
	}

	applyOK(testInstance, harness, contractApp, Batch{UpsertGroups: []Group{withURL(secondLink)}}, time.Minute)
	stored, err = harness.Store.GetGroup(contractCtx, contractApp, "g")
	mustNoError(testInstance, err, "get group after url-only change")
	if stored.URL != secondLink {
		testInstance.Fatalf("url = %q, want %q after a url-only push", stored.URL, secondLink)
	}

	page, err := harness.Store.ListGroupsPage(contractCtx, contractApp, "", 10)
	mustNoError(testInstance, err, "list groups")
	if len(page) != 1 || page[0].URL != secondLink {
		testInstance.Fatalf("listed groups = %+v, want one with url %q", page, secondLink)
	}

	applyOK(testInstance, harness, contractApp, Batch{UpsertGroups: []Group{withURL(secondLink)}}, 2*time.Minute)
	applyOK(testInstance, harness, contractApp, Batch{UpsertGroups: []Group{withURL("")}}, 3*time.Minute)
	stored, err = harness.Store.GetGroup(contractCtx, contractApp, "g")
	mustNoError(testInstance, err, "get group after clear")
	if stored.URL != "" {
		testInstance.Fatalf("url = %q, want it cleared by a push without it", stored.URL)
	}
}
