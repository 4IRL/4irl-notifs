package reminders

import (
	"testing"
	"time"
)

func TestFireRetention(testInstance *testing.T) {
	const day = 24 * time.Hour
	for _, testCase := range []struct {
		name      string
		retention time.Duration
		want      time.Duration
	}{
		{name: "30 days is floored to 35", retention: 30 * day, want: 35 * day},
		{name: "1 day is floored to 35", retention: day, want: 35 * day},
		{name: "exactly 35 days", retention: 35 * day, want: 35 * day},
		{name: "60 days is kept", retention: 60 * day, want: 60 * day},
		{name: "zero is floored", retention: 0, want: 35 * day},
	} {
		testInstance.Run(testCase.name, func(testInstance *testing.T) {
			if got := FireRetention(testCase.retention); got != testCase.want {
				testInstance.Fatalf("FireRetention(%v) = %v, want %v", testCase.retention, got, testCase.want)
			}
		})
	}
}
