package heartbeat

import (
	"context"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/pgutil"
)

var _ AccessHostStore = (*PGStore)(nil)

// listExternalChecksSQL reads only whether the sealed token exists, never its value, and has no LIMIT:
// the allowlist counts include paused checks and checks past MaxExternalProbes.
const listExternalChecksSQL = `SELECT p.check_id, p.url, c.paused, p.sealed_access_headers IS NOT NULL
FROM heartbeat_check_probes p
JOIN heartbeat_checks c ON c.id = p.check_id
WHERE p.external
ORDER BY c.id`

// AddAccessHost implements AccessHostStore. A duplicate host returns ErrAccessHostExists.
func (store *PGStore) AddAccessHost(ctx context.Context, host string, now time.Time) error {
	_, execErr := store.pool.Exec(ctx,
		`INSERT INTO access_hosts (host, created_at) VALUES ($1, $2)`, host, storeTime(now))
	if execErr != nil {
		if pgutil.ErrorCode(execErr) == pgutil.SQLStateUniqueViolation {
			return ErrAccessHostExists
		}
		return pgutil.WrapDBError("insert access host", execErr)
	}
	return nil
}

// ListAccessHosts implements AccessHostLookup: every registered host ordered by host, never nil.
func (store *PGStore) ListAccessHosts(ctx context.Context) ([]string, error) {
	return queryAccessHosts(ctx, store.pool)
}

// listAccessHostsSQL is shared by ListAccessHosts and the tick's transaction-bound read so the two
// can never differ.
const listAccessHostsSQL = `SELECT host FROM access_hosts ORDER BY host`

// queryAccessHosts reads the host list on db (the pool, or a tick's transaction), never nil.
func queryAccessHosts(ctx context.Context, db pgutil.Querier) ([]string, error) {
	rows, queryErr := db.Query(ctx, listAccessHostsSQL)
	if queryErr != nil {
		return nil, pgutil.WrapDBError("list access hosts", queryErr)
	}
	defer rows.Close()

	hosts := []string{}
	for rows.Next() {
		var host string
		if scanErr := rows.Scan(&host); scanErr != nil {
			return nil, pgutil.WrapDBError("list access hosts", scanErr)
		}
		hosts = append(hosts, host)
	}
	if rowsErr := rows.Err(); rowsErr != nil {
		return nil, pgutil.WrapDBError("list access hosts", rowsErr)
	}
	return hosts, nil
}

// RemoveAccessHost implements AccessHostStore: it reports whether a row was deleted.
func (store *PGStore) RemoveAccessHost(ctx context.Context, host string) (bool, error) {
	rows, queryErr := store.pool.Query(ctx, `DELETE FROM access_hosts WHERE host = $1 RETURNING host`, host)
	if queryErr != nil {
		return false, pgutil.WrapDBError("delete access host", queryErr)
	}
	defer rows.Close()

	removed := rows.Next()
	if removed {
		var deleted string
		if scanErr := rows.Scan(&deleted); scanErr != nil {
			return false, pgutil.WrapDBError("delete access host", scanErr)
		}
	}
	if rowsErr := rows.Err(); rowsErr != nil {
		return false, pgutil.WrapDBError("delete access host", rowsErr)
	}
	return removed, nil
}

// ListExternalChecks implements AccessHostStore.
func (store *PGStore) ListExternalChecks(ctx context.Context) ([]ExternalCheckRef, error) {
	rows, queryErr := store.pool.Query(ctx, listExternalChecksSQL)
	if queryErr != nil {
		return nil, pgutil.WrapDBError("list external heartbeat checks", queryErr)
	}
	defer rows.Close()

	refs := []ExternalCheckRef{}
	for rows.Next() {
		var ref ExternalCheckRef
		if scanErr := rows.Scan(&ref.CheckID, &ref.URL, &ref.Paused, &ref.HasAccessToken); scanErr != nil {
			return nil, pgutil.WrapDBError("list external heartbeat checks", scanErr)
		}
		refs = append(refs, ref)
	}
	if rowsErr := rows.Err(); rowsErr != nil {
		return nil, pgutil.WrapDBError("list external heartbeat checks", rowsErr)
	}
	return refs, nil
}
