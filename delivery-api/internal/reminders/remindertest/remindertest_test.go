package remindertest_test

import (
	"context"
	"slices"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders/remindertest"
)

const catalogJSON = `{"version":1,"slot_minutes":15,"types":[
{"id":"t1","kind":"ping","stages":["due"],"templates":{"title":"{label} is due","body":"Due in {group}"}}]}`

func seedCatalogs(testInstance *testing.T, store reminders.Store, appIDs ...string) {
	testInstance.Helper()
	catalog, err := reminders.ParseCatalog([]byte(catalogJSON))
	if err != nil {
		testInstance.Fatalf("parse catalog: %v", err)
	}
	for _, appID := range appIDs {
		if _, err = store.PutCatalog(context.Background(), appID, catalog, time.Now()); err != nil {
			testInstance.Fatalf("put catalog %s: %v", appID, err)
		}
	}
}

func TestStoreOverridesOnlySettingsAndAppList(testInstance *testing.T) {
	ctx := context.Background()
	inner := reminders.NewMemStore()
	store := remindertest.NewStore(inner)

	// Defaults delegate: no catalogs, and settings are the zero value.
	apps, err := store.ListCatalogApps(ctx)
	if err != nil || len(apps) != 0 {
		testInstance.Fatalf("apps = %v, err = %v, want none", apps, err)
	}
	settings, err := store.GetAppSettings(ctx, "app_one")
	if err != nil || settings.Paused || settings.SendCapOverride != nil {
		testInstance.Fatalf("default settings = %+v, err = %v", settings, err)
	}

	capValue := 3
	store.SetAppSettings("app_one", reminders.AppSettings{Paused: true, SendCapOverride: &capValue})
	settings, err = store.GetAppSettings(ctx, "app_one")
	if err != nil || !settings.Paused || settings.SendCapOverride == nil || *settings.SendCapOverride != 3 {
		testInstance.Fatalf("settings = %+v, err = %v, want paused cap 3", settings, err)
	}
	capValue = 9
	settings, _ = store.GetAppSettings(ctx, "app_one")
	if *settings.SendCapOverride != 3 {
		testInstance.Fatalf("the wrapper kept the caller's pointer: %d", *settings.SendCapOverride)
	}

	// Other methods fall through to the embedded store.
	if _, err = store.GetCatalog(ctx, "app_one"); err == nil {
		testInstance.Fatal("GetCatalog should delegate and report no catalog")
	}
	if _, err = store.LoadAppState(ctx, "app_one", time.Now()); err != nil {
		testInstance.Fatalf("LoadAppState did not delegate: %v", err)
	}
}

func TestStoreAllowList(testInstance *testing.T) {
	ctx := context.Background()
	inner := reminders.NewMemStore()
	store := remindertest.NewStore(inner)
	seedCatalogs(testInstance, inner, "app_a", "app_b", "app_c")

	apps, _ := store.ListCatalogApps(ctx)
	if !slices.Equal(apps, []string{"app_a", "app_b", "app_c"}) {
		testInstance.Fatalf("nil allow-list apps = %v, want all", apps)
	}
	store.SetAppAllowList([]string{"app_b", "app_missing"})
	apps, _ = store.ListCatalogApps(ctx)
	if !slices.Equal(apps, []string{"app_b"}) {
		testInstance.Fatalf("allow-listed apps = %v, want [app_b]", apps)
	}
	store.SetAppAllowList([]string{})
	apps, _ = store.ListCatalogApps(ctx)
	if apps == nil || len(apps) != 0 {
		testInstance.Fatalf("empty allow-list apps = %#v, want empty non-nil", apps)
	}
	store.SetAppAllowList(nil)
	apps, _ = store.ListCatalogApps(ctx)
	if len(apps) != 3 {
		testInstance.Fatalf("reset allow-list apps = %v, want all", apps)
	}
}
