package reminders

import (
	"errors"
	"testing"
)

func boolPointer(value bool) *bool { return &value }

func intPointer(value int) *int { return &value }

func contractUpdateAppSettings(testInstance *testing.T, harness Harness) {
	store := harness.Store
	// Cap-only on a missing row leaves paused false.
	got, err := store.UpdateAppSettings(contractCtx, contractApp, AppSettingsPatch{SetCapOverride: true, CapOverride: intPointer(7)}, contractNow)
	mustNoError(testInstance, err, "cap-only patch")
	if got.Paused || got.SendCapOverride == nil || *got.SendCapOverride != 7 {
		testInstance.Fatalf("cap-only = %+v, want {false, 7}", got)
	}
	// Pause-only keeps the override.
	got, err = store.UpdateAppSettings(contractCtx, contractApp, AppSettingsPatch{Paused: boolPointer(true)}, contractNow)
	mustNoError(testInstance, err, "pause-only patch")
	if !got.Paused || got.SendCapOverride == nil || *got.SendCapOverride != 7 {
		testInstance.Fatalf("pause-only = %+v, want {true, 7}", got)
	}
	// Cap-only keeps paused; repeating is idempotent.
	for range 2 {
		got, err = store.UpdateAppSettings(contractCtx, contractApp, AppSettingsPatch{SetCapOverride: true, CapOverride: intPointer(9)}, contractNow)
		mustNoError(testInstance, err, "cap patch again")
		if !got.Paused || got.SendCapOverride == nil || *got.SendCapOverride != 9 {
			testInstance.Fatalf("cap again = %+v, want {true, 9}", got)
		}
	}
	// Per-app isolation.
	other, err := store.GetAppSettings(contractCtx, contractOtherApp)
	mustNoError(testInstance, err, "get other app")
	if other.Paused || other.SendCapOverride != nil {
		testInstance.Fatalf("other app = %+v, want zero", other)
	}
	// Null clears; the read agrees with the write.
	got, err = store.UpdateAppSettings(contractCtx, contractApp, AppSettingsPatch{SetCapOverride: true}, contractNow)
	mustNoError(testInstance, err, "clear patch")
	if !got.Paused || got.SendCapOverride != nil {
		testInstance.Fatalf("clear = %+v, want {true, nil}", got)
	}
	read, err := store.GetAppSettings(contractCtx, contractApp)
	mustNoError(testInstance, err, "get after clear")
	if !read.Paused || read.SendCapOverride != nil {
		testInstance.Fatalf("read after clear = %+v, want {true, nil}", read)
	}
	// Rejections: empty patch and out-of-bounds overrides.
	rejected := []AppSettingsPatch{
		{},
		{SetCapOverride: true, CapOverride: intPointer(MinSendsPerTick - 1)},
		{SetCapOverride: true, CapOverride: intPointer(MaxSendsPerTick + 1)},
	}
	for _, patch := range rejected {
		_, err = store.UpdateAppSettings(contractCtx, contractApp, patch, contractNow)
		var validation *ValidationError
		if !errors.As(err, &validation) {
			testInstance.Fatalf("patch %+v: err = %v, want *ValidationError", patch, err)
		}
	}
	read, err = store.GetAppSettings(contractCtx, contractApp)
	mustNoError(testInstance, err, "get after rejections")
	if !read.Paused || read.SendCapOverride != nil {
		testInstance.Fatalf("rejected patches changed settings: %+v", read)
	}
}

func TestResolveSendCap(testInstance *testing.T) {
	withCatalog := &Catalog{Caps: CatalogCaps{SendsPerTick: 40}}
	zeroCatalog := &Catalog{}
	cases := []struct {
		name       string
		settings   AppSettings
		catalog    *Catalog
		wantLimit  int
		wantSource CapSource
	}{
		{"override wins", AppSettings{SendCapOverride: intPointer(5)}, withCatalog, 5, CapSourceOverride},
		{"override with no catalog", AppSettings{SendCapOverride: intPointer(5)}, nil, 5, CapSourceOverride},
		{"negative override clamps to zero", AppSettings{SendCapOverride: intPointer(-3)}, withCatalog, 0, CapSourceOverride},
		{"catalog value", AppSettings{}, withCatalog, 40, CapSourceCatalog},
		{"catalog with zero cap is default", AppSettings{}, zeroCatalog, DefaultSendsPerTick, CapSourceDefault},
		{"no catalog is default", AppSettings{}, nil, DefaultSendsPerTick, CapSourceDefault},
	}
	for _, tc := range cases {
		testInstance.Run(tc.name, func(testInstance *testing.T) {
			limit, source := ResolveSendCap(tc.settings, tc.catalog)
			if limit != tc.wantLimit || source != tc.wantSource {
				testInstance.Fatalf("got (%d, %s), want (%d, %s)", limit, source, tc.wantLimit, tc.wantSource)
			}
		})
	}
}
