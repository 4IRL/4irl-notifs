package httpapi

import "testing"

func TestSingleDestinationIDOnlyForExactlyOne(testInstance *testing.T) {
	if got := singleDestinationID(nil); got != nil {
		testInstance.Fatalf("nil list = %v, want nil", *got)
	}
	if got := singleDestinationID([]int64{4, 8}); got != nil {
		testInstance.Fatalf("two ids = %v, want nil", *got)
	}
	if got := singleDestinationID([]int64{4}); got == nil || *got != 4 {
		testInstance.Fatalf("one id = %v, want 4", got)
	}
}
