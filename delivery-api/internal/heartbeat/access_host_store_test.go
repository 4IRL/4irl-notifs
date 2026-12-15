package heartbeat

import (
	"strings"
	"testing"
)

// TestExternalListSQLNeverSelectsSealedValue pins that the two outside-probe queries read the sealed
// token column only as a presence test, never its value.
func TestExternalListSQLNeverSelectsSealedValue(testInstance *testing.T) {
	queries := map[string]string{
		"listExternalProbesSQL": listExternalProbesSQL,
		"listExternalChecksSQL": listExternalChecksSQL,
	}
	for name, query := range queries {
		if count := strings.Count(query, "sealed_access_headers"); count != 1 {
			testInstance.Errorf("%s mentions sealed_access_headers %d times, want 1", name, count)
		}
		if !strings.Contains(query, "sealed_access_headers IS NOT NULL") {
			testInstance.Errorf("%s does not read the column only as IS NOT NULL", name)
		}
	}
}
