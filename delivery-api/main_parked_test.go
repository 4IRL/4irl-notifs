package main

import (
	"context"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/dispatch"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/message"
)

// Compile-time check that the real store satisfies the loops' narrow interface.
var _ parkedStore = (*message.PGStore)(nil)

type recordingParkedStore struct {
	releaseCalls int
	expireCalls  int
}

func (store *recordingParkedStore) ReleaseParked(context.Context, time.Time, int) (int64, error) {
	store.releaseCalls++
	return 0, nil
}

func (store *recordingParkedStore) ExpireParked(context.Context, time.Time, int) (int64, error) {
	store.expireCalls++
	return 0, nil
}

func TestParkedLoopsAreWiredToTheirOwnStoreMethods(testInstance *testing.T) {
	store := &recordingParkedStore{}
	wakeCalls := 0
	releaseConfig := parkedReleaseConfig(store, func() { wakeCalls++ }, newTestLogger())
	expiryConfig := parkedExpiryConfig(store, newTestLogger())

	if releaseConfig.Kind != "parked" || expiryConfig.Kind != "parked-expiry" {
		testInstance.Fatalf("kinds = %q and %q, want parked and parked-expiry", releaseConfig.Kind, expiryConfig.Kind)
	}
	for _, config := range []dispatch.ReleaserConfig{releaseConfig, expiryConfig} {
		if config.Interval != dispatch.DefaultHeldReleaseInterval {
			testInstance.Errorf("%s interval = %v, want %v", config.Kind, config.Interval, dispatch.DefaultHeldReleaseInterval)
		}
	}
	if releaseConfig.Wake == nil {
		testInstance.Error("the parked release loop must wake the worker")
	} else {
		releaseConfig.Wake()
		if wakeCalls != 1 {
			testInstance.Errorf("wake calls = %d, want 1", wakeCalls)
		}
	}
	if expiryConfig.Wake != nil {
		testInstance.Error("the parked expiry loop must not wake the worker")
	}

	if _, err := releaseConfig.Releaser.ReleaseDue(context.Background(), time.Now(), 1); err != nil {
		testInstance.Fatalf("release loop: %v", err)
	}
	if store.releaseCalls != 1 || store.expireCalls != 0 {
		testInstance.Errorf("after the release loop: release %d expire %d, want 1 and 0", store.releaseCalls, store.expireCalls)
	}
	if _, err := expiryConfig.Releaser.ReleaseDue(context.Background(), time.Now(), 1); err != nil {
		testInstance.Fatalf("expiry loop: %v", err)
	}
	if store.releaseCalls != 1 || store.expireCalls != 1 {
		testInstance.Errorf("after the expiry loop: release %d expire %d, want 1 and 1", store.releaseCalls, store.expireCalls)
	}
}
