//go:build integration

package integration

// End-to-end test of the admin destinations list's fingerprint and shared_with against the live compose stack:
// two apps create destinations with one URL and a person's personal destination uses it too, so each row lists
// the others (personal ones by label, source "personal"), all fingerprints agree, app routes carry neither key,
// and no response holds the plaintext URL, the email or the person hash.

import (
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"testing"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/personhash"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
)

const sharedURLsAppPrefix = "itshared_"

var fingerprintPattern = regexp.MustCompile(`^[0-9a-f]{8}$`)

type adminDestinationsEnvelope struct {
	Destinations []registry.AdminDestinationView `json:"destinations"`
}

func requireNoPlaintext(testInstance *testing.T, label string, body []byte, plaintexts ...string) {
	testInstance.Helper()
	for _, plaintext := range plaintexts {
		if strings.Contains(string(body), plaintext) {
			testInstance.Fatalf("%s response contains a plaintext value that must never be returned", label)
		}
	}
}

func findListed(listed []registry.AdminDestinationView, name string) (registry.AdminDestinationView, bool) {
	for _, candidate := range listed {
		if candidate.Name == name {
			return candidate, true
		}
	}
	return registry.AdminDestinationView{}, false
}

func TestAdminListShowsSharedURLsAcrossAppsAndPersonalDestinations(testInstance *testing.T) {
	rig := newAppDestinationsRig(testInstance)
	suffix := randomSuffix(testInstance)
	sharedURL := "https://8.8.8.8/hook/shared-" + suffix
	soloURL := "https://8.8.8.8/hook/solo-" + suffix
	nameA := rig.appA + "_shared"
	nameB := rig.appB + "_shared"
	nameSolo := rig.appA + "_solo"
	email := "it-shared-" + suffix + "@example.com"
	hash := personhash.Hash(email)
	personalLabel := "Shared phone " + suffix
	testInstance.Cleanup(func() {
		psql(testInstance, fmt.Sprintf("delete from personal_destinations where person_hash = '%s'", hash))
	})

	rig.create(rig.appA, nameA, sharedURL)
	rig.create(rig.appB, nameB, sharedURL)
	rig.create(rig.appA, nameSolo, soloURL)
	status, body := personalRequest(testInstance, rig.appC, http.MethodPost, "", map[string]any{
		"email": email, "label": personalLabel, "type": "webhook",
		"secrets": map[string]string{
			"url":            sharedURL,
			"signing_secret": ("sign" + strings.Repeat("p", signingSecretLength))[:signingSecretLength],
		},
	})
	requireStatus(testInstance, "personal create", status, http.StatusCreated, body)
	requireNoPlaintext(testInstance, "personal create", body, "shared-"+suffix, email)

	status, body = adminRequest(testInstance, http.MethodGet, "/destinations", nil)
	requireStatus(testInstance, "GET admin destinations", status, http.StatusOK, body)
	requireNoPlaintext(testInstance, "admin list", body, sharedURL, soloURL, "shared-"+suffix, "solo-"+suffix, email, hash)
	var envelope adminDestinationsEnvelope
	decodeBody(testInstance, "admin destinations", body, &envelope)

	rowA, foundA := findListed(envelope.Destinations, nameA)
	rowB, foundB := findListed(envelope.Destinations, nameB)
	rowSolo, foundSolo := findListed(envelope.Destinations, nameSolo)
	if !foundA || !foundB || !foundSolo {
		testInstance.Fatalf("admin list is missing a created row: %s=%v %s=%v %s=%v", nameA, foundA, nameB, foundB, nameSolo, foundSolo)
	}
	for _, row := range []registry.AdminDestinationView{rowA, rowB, rowSolo} {
		if row.Fingerprint == nil || !fingerprintPattern.MatchString(*row.Fingerprint) {
			testInstance.Fatalf("%s fingerprint = %v, want 8 lowercase hex characters", row.Name, row.Fingerprint)
		}
	}
	if *rowA.Fingerprint != *rowB.Fingerprint || *rowA.Fingerprint == *rowSolo.Fingerprint {
		testInstance.Fatalf("fingerprints A=%s B=%s solo=%s, want A == B and solo different",
			*rowA.Fingerprint, *rowB.Fingerprint, *rowSolo.Fingerprint)
	}

	wantA := []registry.SharedDestination{
		{Name: nameB, Source: registry.SharedSourceDestination, Enabled: true},
		{Name: personalLabel, Source: registry.SharedSourcePersonal, Enabled: true},
	}
	wantB := []registry.SharedDestination{
		{Name: nameA, Source: registry.SharedSourceDestination, Enabled: true},
		{Name: personalLabel, Source: registry.SharedSourcePersonal, Enabled: true},
	}
	requireSharedWith(testInstance, nameA, rowA.SharedWith, wantA)
	requireSharedWith(testInstance, nameB, rowB.SharedWith, wantB)
	if rowSolo.SharedWith == nil || len(rowSolo.SharedWith) != 0 {
		testInstance.Fatalf("%s shared_with = %v, want an empty non-null list", nameSolo, rowSolo.SharedWith)
	}

	// App routes never carry the operator-only keys.
	status, body = rig.as(rig.appA, http.MethodGet, "", nil)
	requireStatus(testInstance, "app list", status, http.StatusOK, body)
	requireNoFingerprintKeys(testInstance, "app list", body)
	status, body = rig.as(rig.appA, http.MethodGet, "/"+nameA, nil)
	requireStatus(testInstance, "app get", status, http.StatusOK, body)
	requireNoFingerprintKeys(testInstance, "app get", body)
	requireNoPlaintext(testInstance, "app get", body, sharedURL)
}

func requireNoFingerprintKeys(testInstance *testing.T, label string, body []byte) {
	testInstance.Helper()
	for _, key := range []string{`"fingerprint"`, `"shared_with"`} {
		if strings.Contains(string(body), key) {
			testInstance.Fatalf("%s response contains %s, which only the admin routes carry", label, key)
		}
	}
}

func requireSharedWith(testInstance *testing.T, name string, got, want []registry.SharedDestination) {
	testInstance.Helper()
	if len(got) != len(want) {
		testInstance.Fatalf("%s shared_with = %+v, want %+v", name, got, want)
	}
	for index := range want {
		if got[index] != want[index] {
			testInstance.Fatalf("%s shared_with = %+v, want %+v", name, got, want)
		}
	}
}
