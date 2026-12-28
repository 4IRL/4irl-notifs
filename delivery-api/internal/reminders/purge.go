package reminders

import "time"

const (
	// MinFireRetention is the shortest age at which a ledger row may be purged,
	// whatever the message retention is.
	MinFireRetention = 35 * 24 * time.Hour

	// defaultPurgeBatchSize is the rows deleted per statement by the purges.
	defaultPurgeBatchSize = 500
	// maxPurgeBatches bounds one purge call; the next sweep continues.
	maxPurgeBatches = 200
)

// purgeBatchSize is the rows deleted per batch by PurgeExpiredItems and
// PurgeAgedFires in both stores. It is a variable so contract cases can cross a
// batch boundary with a few rows; production code never changes it.
var purgeBatchSize = defaultPurgeBatchSize

// FireRetention returns how long ledger rows are kept for a message retention
// window: the retention, but never less than MinFireRetention.
func FireRetention(retention time.Duration) time.Duration {
	return max(retention, MinFireRetention)
}
