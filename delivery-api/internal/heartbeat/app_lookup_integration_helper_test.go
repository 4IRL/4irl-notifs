//go:build integration

package heartbeat_test

import "context"

// allKnownApps is an AppLookup that knows every app, so service-level integration tests can create
// checks for generated app ids (the real lookup is covered by the delivery-api integration tests).
type allKnownApps struct{}

func (allKnownApps) Exists(context.Context, string) (bool, error) { return true, nil }
