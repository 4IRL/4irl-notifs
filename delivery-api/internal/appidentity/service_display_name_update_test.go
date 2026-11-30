package appidentity

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/personsvc"
)

// newOwnedAppFixture is a registrar fixture whose derived app is already owned by the registrar,
// so the exchange issues a key without creating anything.
func newOwnedAppFixture() *exchangeFixture {
	fixture := newRegistrarFixture()
	fixture.store.state.Derived = DerivedAppOwned
	fixture.tx.bound, fixture.tx.binding = true, ownedBinding(9)
	return fixture
}

func TestRegistrarExchangeUpdatesTheDisplayNameOfAnOwnedApp(testInstance *testing.T) {
	assertNoUpdate := func(subTest *testing.T, fixture *exchangeFixture) {
		subTest.Helper()
		if len(fixture.directory.updateAppIDs) != 0 {
			subTest.Errorf("UpdateAppDisplayName calls = %v, want none", fixture.directory.updateAppIDs)
		}
		if strings.Contains(fixture.logs.String(), "display_name_updated") {
			subTest.Errorf("log carries display_name_updated:\n%s", fixture.logs.String())
		}
	}

	testInstance.Run("updated", func(subTest *testing.T) {
		fixture := newOwnedAppFixture()

		result, err := exchangeWithDisplayName(fixture, "  "+logMarker+" ")

		if err != nil || result.Status != ExchangeIssued || result.Key != exchangeTestKey || result.AppID != "hosted_blog" {
			subTest.Fatalf("result = %+v, err = %v, want an issued key for hosted_blog", result, err)
		}
		if len(fixture.directory.updateAppIDs) != 1 || fixture.directory.updateAppIDs[0] != "hosted_blog" ||
			fixture.directory.updateNames[0] != logMarker {
			subTest.Errorf("update calls = %v / %v, want one for hosted_blog with the trimmed name",
				fixture.directory.updateAppIDs, fixture.directory.updateNames)
		}
		if len(fixture.directory.appIDs) != 0 {
			subTest.Errorf("CreateApp calls = %v, want none", fixture.directory.appIDs)
		}
		if !fixture.directory.updateHasDeadline || time.Until(fixture.directory.updateDeadline) > registerTimeout {
			subTest.Errorf("update deadline = %v (set %v), want one within registerTimeout",
				fixture.directory.updateDeadline, fixture.directory.updateHasDeadline)
		}
		logs := fixture.logs.String()
		if !strings.Contains(logs, "outcome=registrar_issued") || !strings.Contains(logs, "display_name_updated=true") {
			subTest.Errorf("want registrar_issued with display_name_updated=true:\n%s", logs)
		}
		if strings.Contains(logs, logMarker) || strings.Contains(logs, "WARN") {
			subTest.Errorf("log leaks the name or warns:\n%s", logs)
		}
	})
	testInstance.Run("person-service down still issues the key", func(subTest *testing.T) {
		fixture := newOwnedAppFixture()
		fixture.directory.updateErr = errScripted

		result, err := exchangeWithDisplayName(fixture, logMarker)

		if err != nil || result.Status != ExchangeIssued || result.Key != exchangeTestKey {
			subTest.Fatalf("result = %+v, err = %v, want an issued key", result, err)
		}
		logs := fixture.logs.String()
		if !strings.Contains(logs, "display_name_updated=false") || strings.Count(logs, "display name update failed") != 1 {
			subTest.Errorf("want display_name_updated=false and one WARN:\n%s", logs)
		}
		if strings.Contains(logs, logMarker) {
			subTest.Errorf("log leaks the display name:\n%s", logs)
		}
	})
	testInstance.Run("a deadline exceeded with the caller live warns once and issues the key", func(subTest *testing.T) {
		fixture := newOwnedAppFixture()
		fixture.directory.updateErr = context.DeadlineExceeded

		result, err := exchangeWithDisplayName(fixture, logMarker)

		if err != nil || result.Status != ExchangeIssued || result.Key != exchangeTestKey {
			subTest.Fatalf("result = %+v, err = %v, want an issued key", result, err)
		}
		logs := fixture.logs.String()
		if !strings.Contains(logs, "display_name_updated=false") || strings.Count(logs, "display name update failed") != 1 {
			subTest.Errorf("want display_name_updated=false and one WARN:\n%s", logs)
		}
	})
	testInstance.Run("a 404 warns once and never creates", func(subTest *testing.T) {
		fixture := newOwnedAppFixture()
		fixture.directory.updateErr = personsvc.ErrAppNotFound

		result, err := exchangeWithDisplayName(fixture, logMarker)

		if err != nil || result.Status != ExchangeIssued {
			subTest.Fatalf("result = %+v, err = %v, want an issued key", result, err)
		}
		logs := fixture.logs.String()
		if !strings.Contains(logs, "display_name_updated=false") || strings.Count(logs, "display name update failed") != 1 {
			subTest.Errorf("want display_name_updated=false and one WARN:\n%s", logs)
		}
		if len(fixture.directory.appIDs) != 0 {
			subTest.Errorf("CreateApp calls = %v, want none", fixture.directory.appIDs)
		}
	})
	testInstance.Run("a nil registrar makes no call and no WARN", func(subTest *testing.T) {
		fixture := newOwnedAppFixture()
		fixture.service = NewService(ServiceConfig{
			Store: fixture.store, Verifier: fixture.verifier, Logger: textLogger(fixture.logs),
			Now: func() time.Time { return testNow },
		})

		result, err := exchangeWithDisplayName(fixture, logMarker)

		if err != nil || result.Status != ExchangeIssued || result.Key != exchangeTestKey {
			subTest.Fatalf("result = %+v, err = %v, want an issued key", result, err)
		}
		logs := fixture.logs.String()
		if !strings.Contains(logs, "display_name_updated=false") || strings.Contains(logs, "WARN") {
			subTest.Errorf("want display_name_updated=false and no WARN:\n%s", logs)
		}
		if len(fixture.directory.updateAppIDs) != 0 {
			subTest.Errorf("update calls = %v, want none", fixture.directory.updateAppIDs)
		}
	})
	testInstance.Run("a caller cancel after commit issues the key with no WARN", func(subTest *testing.T) {
		fixture := newOwnedAppFixture()
		callerCtx, cancelCaller := context.WithCancel(context.Background())
		defer cancelCaller()
		fixture.directory.updateHook = cancelCaller
		fixture.directory.updateErr = context.Canceled

		result, err := fixture.service.Exchange(callerCtx,
			ExchangeInput{Name: "blog", DisplayName: logMarker, Token: exchangeTestToken})

		if err != nil || result.Status != ExchangeIssued || result.Key != exchangeTestKey {
			subTest.Fatalf("result = %+v, err = %v, want an issued key", result, err)
		}
		logs := fixture.logs.String()
		if !strings.Contains(logs, "display_name_updated=false") || strings.Contains(logs, "WARN") {
			subTest.Errorf("want display_name_updated=false and no WARN:\n%s", logs)
		}
	})
	testInstance.Run("a blank name makes no call and omits the field", func(subTest *testing.T) {
		for _, blank := range []string{"", "   "} {
			fixture := newOwnedAppFixture()

			if _, err := exchangeWithDisplayName(fixture, blank); err != nil {
				subTest.Fatalf("Exchange(%q): %v", blank, err)
			}

			if !strings.Contains(fixture.logs.String(), "outcome=registrar_issued") {
				subTest.Errorf("name %q: want registrar_issued:\n%s", blank, fixture.logs.String())
			}
			assertNoUpdate(subTest, fixture)
		}
	})
	testInstance.Run("registrar_created makes no update call", func(subTest *testing.T) {
		fixture := newRegistrarFixture()

		if _, err := exchangeWithDisplayName(fixture, logMarker); err != nil {
			subTest.Fatalf("Exchange: %v", err)
		}

		assertNoUpdate(subTest, fixture)
		if !strings.Contains(fixture.logs.String(), "outcome=registrar_created") {
			subTest.Errorf("want registrar_created:\n%s", fixture.logs.String())
		}
	})
	testInstance.Run("registrar_pending makes no update call", func(subTest *testing.T) {
		fixture := newRegistrarFixture()
		fixture.store.state = RegistrarExchangeState{}
		fixture.tx.registrar = nil

		if _, err := exchangeWithDisplayName(fixture, logMarker); err != nil {
			subTest.Fatalf("Exchange: %v", err)
		}

		assertNoUpdate(subTest, fixture)
		if !strings.Contains(fixture.logs.String(), "outcome=registrar_pending") {
			subTest.Errorf("want registrar_pending:\n%s", fixture.logs.String())
		}
	})
	testInstance.Run("a replayed jti makes no update call", func(subTest *testing.T) {
		fixture := newOwnedAppFixture()
		fixture.store.state.JTIRecorded = true

		_, err := exchangeWithDisplayName(fixture, logMarker)

		if !errors.Is(err, ErrReplayed) {
			subTest.Fatalf("err = %v, want ErrReplayed", err)
		}
		assertNoUpdate(subTest, fixture)
	})
	testInstance.Run("a refused exchange makes no update call", func(subTest *testing.T) {
		fixture := newOwnedAppFixture()
		fixture.store.state.Derived = DerivedAppForeign

		_, err := exchangeWithDisplayName(fixture, logMarker)

		if !errors.Is(err, ErrRegistrarOwnership) {
			subTest.Fatalf("err = %v, want ErrRegistrarOwnership", err)
		}
		assertNoUpdate(subTest, fixture)
	})
	testInstance.Run("a lost create race makes no update call", func(subTest *testing.T) {
		fixture := newRegistrarFixture()
		fixture.tx.createErr = ErrBindingAppeared
		fixture.tx.lockSequence = []lockStep{{}, {binding: ownedBinding(9), bound: true}}

		result, err := exchangeWithDisplayName(fixture, logMarker)

		if err != nil || result.Status != ExchangeIssued || result.Created {
			subTest.Fatalf("result = %+v, err = %v, want an issued, not created, result", result, err)
		}
		if len(fixture.directory.appIDs) != 1 {
			subTest.Errorf("CreateApp calls = %v, want exactly one", fixture.directory.appIDs)
		}
		assertNoUpdate(subTest, fixture)
		if !strings.Contains(fixture.logs.String(), "outcome=registrar_issued") {
			subTest.Errorf("want registrar_issued:\n%s", fixture.logs.String())
		}
	})
}
