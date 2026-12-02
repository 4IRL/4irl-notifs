package watchdogreport

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/pgutil"
)

// StoreTimeout bounds each store call.
const StoreTimeout = 3 * time.Second

const (
	// reported_at is the server clock; the WHERE keeps a late older run from replacing a newer one.
	saveSQL = `INSERT INTO watchdog_report (singleton, run_at, reported_at, targets)
VALUES (true, $1, clock_timestamp(), $2)
ON CONFLICT (singleton) DO UPDATE
  SET run_at = EXCLUDED.run_at, reported_at = EXCLUDED.reported_at, targets = EXCLUDED.targets
  WHERE watchdog_report.run_at <= EXCLUDED.run_at`

	latestSQL = `SELECT run_at, reported_at, targets FROM watchdog_report WHERE singleton`
)

// PGStore is the Postgres-backed latest-report store. It is covered by the integration tests.
type PGStore struct {
	pool    *pgxpool.Pool
	timeout time.Duration
}

// NewPGStore returns a PGStore over pool.
func NewPGStore(pool *pgxpool.Pool) *PGStore {
	return &PGStore{pool: pool, timeout: StoreTimeout}
}

// Save upserts the report. stored is false when a newer run is already stored and the update was
// suppressed. reported_at is always the database clock.
func (store *PGStore) Save(ctx context.Context, submission Submission) (stored bool, err error) {
	targets := submission.Targets
	if targets == nil {
		targets = []TargetResult{}
	}
	encoded, marshalErr := json.Marshal(targets)
	if marshalErr != nil {
		return false, pgutil.WrapDBError("encode watchdog targets", marshalErr)
	}
	saveCtx, cancel := context.WithTimeout(ctx, store.timeout)
	defer cancel()
	tag, execErr := store.pool.Exec(saveCtx, saveSQL, submission.RunAt, encoded)
	if execErr != nil {
		return false, pgutil.WrapDBError("save watchdog report", execErr)
	}
	return tag.RowsAffected() > 0, nil
}

// Latest returns the stored report; the bool is false when no row exists.
func (store *PGStore) Latest(ctx context.Context) (Report, bool, error) {
	latestCtx, cancel := context.WithTimeout(ctx, store.timeout)
	defer cancel()
	var (
		report  Report
		encoded []byte
	)
	scanErr := store.pool.QueryRow(latestCtx, latestSQL).Scan(&report.RunAt, &report.ReportedAt, &encoded)
	if errors.Is(scanErr, pgx.ErrNoRows) {
		return Report{}, false, nil
	}
	if scanErr != nil {
		return Report{}, false, pgutil.WrapDBError("read watchdog report", scanErr)
	}
	report.Targets = []TargetResult{}
	if decodeErr := json.Unmarshal(encoded, &report.Targets); decodeErr != nil {
		return Report{}, false, pgutil.WrapDBError("decode watchdog targets", decodeErr)
	}
	if report.Targets == nil {
		report.Targets = []TargetResult{}
	}
	report.RunAt = report.RunAt.UTC()
	report.ReportedAt = report.ReportedAt.UTC()
	return report, true, nil
}
