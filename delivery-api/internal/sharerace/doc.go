// Package sharerace holds the two-connection race tests for the destination share list (unshare versus link
// creates, app teardown versus link creates, AddSharedApp versus app teardown). It is its own package, with
// integration-tagged test files only, because the tests need registry, heartbeat and appteardown together and
// heartbeat imports registry, so no in-package test of either could import the other.
package sharerace
