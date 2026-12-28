//go:build integration

package reminders

import (
	"context"
	"fmt"
	"sync"
	"testing"
)

// TestPGUpdateAppSettingsConcurrentDifferentFields proves two concurrent
// patches of different fields both persist, from both starting states.
func TestPGUpdateAppSettingsConcurrentDifferentFields(testInstance *testing.T) {
	store, _ := newPGStoreAndPool(testInstance)
	ctx := context.Background()
	for _, existingRow := range []bool{false, true} {
		for round := range 60 {
			appID := fmt.Sprintf("conc_%t_%d", existingRow, round)
			if existingRow {
				if _, err := store.UpdateAppSettings(ctx, appID, AppSettingsPatch{Paused: boolPointer(false)}, contractNow); err != nil {
					testInstance.Fatalf("seed row: %v", err)
				}
			}
			start := make(chan struct{})
			var group sync.WaitGroup
			patches := []AppSettingsPatch{
				{Paused: boolPointer(true)},
				{SetCapOverride: true, CapOverride: intPointer(11)},
			}
			for _, patch := range patches {
				group.Add(1)
				go func() {
					defer group.Done()
					<-start
					if _, err := store.UpdateAppSettings(ctx, appID, patch, contractNow); err != nil {
						testInstance.Errorf("update %s: %v", appID, err)
					}
				}()
			}
			close(start)
			group.Wait()
			got, err := store.GetAppSettings(ctx, appID)
			if err != nil {
				testInstance.Fatalf("get %s: %v", appID, err)
			}
			if !got.Paused || got.SendCapOverride == nil || *got.SendCapOverride != 11 {
				testInstance.Fatalf("%s (existing row %t): settings = %+v, want paused with cap 11", appID, existingRow, got)
			}
		}
	}
}
