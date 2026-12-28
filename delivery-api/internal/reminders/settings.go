package reminders

import (
	"context"
	"strconv"
	"strings"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/pgutil"
)

// CapSource says where an app's per-tick send cap came from.
type CapSource string

// The three cap sources, in precedence order.
const (
	CapSourceOverride CapSource = "override"
	CapSourceCatalog  CapSource = "catalog"
	CapSourceDefault  CapSource = "default"
)

// ResolveSendCap is the one per-tick send cap rule (D12), shared by the loop
// and the admin read: the settings override when set (a negative one counts as
// 0), else the catalog cap when above 0, else DefaultSendsPerTick. A nil
// catalog means the app has none.
func ResolveSendCap(settings AppSettings, catalog *Catalog) (int, CapSource) {
	if settings.SendCapOverride != nil {
		return max(*settings.SendCapOverride, 0), CapSourceOverride
	}
	if catalog != nil && catalog.Caps.SendsPerTick > 0 {
		return catalog.Caps.SendsPerTick, CapSourceCatalog
	}
	return DefaultSendsPerTick, CapSourceDefault
}

// AppSettingsPatch is a partial settings write. Paused nil leaves pause alone;
// SetCapOverride false leaves the override alone, and true with a nil
// CapOverride clears it.
type AppSettingsPatch struct {
	Paused         *bool
	SetCapOverride bool
	CapOverride    *int
}

// validate refuses an empty patch and an out-of-bounds override.
func (patch AppSettingsPatch) validate() error {
	if patch.Paused == nil && !patch.SetCapOverride {
		return invalid("patch", "at least one of paused, cap_override is required")
	}
	if patch.SetCapOverride && patch.CapOverride != nil &&
		(*patch.CapOverride < MinSendsPerTick || *patch.CapOverride > MaxSendsPerTick) {
		return invalid("cap_override", "must be between %d and %d", MinSendsPerTick, MaxSendsPerTick)
	}
	return nil
}

// UpdateAppSettings implements Store: one merge upsert that sets only the
// supplied columns and returns the merged row.
func (store *PGStore) UpdateAppSettings(ctx context.Context, appID string, patch AppSettingsPatch, now time.Time) (AppSettings, error) {
	if err := patch.validate(); err != nil {
		return AppSettings{}, err
	}
	now = normalizeTime(now)
	columns := []string{"app_id", "updated_at"}
	placeholders := []string{"$1", "$2"}
	sets := []string{"updated_at = EXCLUDED.updated_at"}
	args := []any{appID, now}
	if patch.Paused != nil {
		args = append(args, *patch.Paused)
		columns = append(columns, "paused")
		placeholders = append(placeholders, "$3")
		sets = append(sets, "paused = EXCLUDED.paused")
	}
	if patch.SetCapOverride {
		args = append(args, patch.CapOverride)
		columns = append(columns, "send_cap_override")
		placeholders = append(placeholders, "$"+strconv.Itoa(len(args)))
		sets = append(sets, "send_cap_override = EXCLUDED.send_cap_override")
	}
	query := "INSERT INTO reminder_app_settings (" + strings.Join(columns, ", ") + ") VALUES (" +
		strings.Join(placeholders, ", ") + ") ON CONFLICT (app_id) DO UPDATE SET " + strings.Join(sets, ", ") +
		" RETURNING paused, send_cap_override"
	var merged AppSettings
	if err := store.pool.QueryRow(ctx, query, args...).Scan(&merged.Paused, &merged.SendCapOverride); err != nil {
		return AppSettings{}, pgutil.WrapDBError("update reminder app settings", err)
	}
	return merged, nil
}

// UpdateAppSettings implements Store.
func (store *MemStore) UpdateAppSettings(_ context.Context, appID string, patch AppSettingsPatch, _ time.Time) (AppSettings, error) {
	if err := patch.validate(); err != nil {
		return AppSettings{}, err
	}
	store.mutex.Lock()
	defer store.mutex.Unlock()
	merged := store.settings[appID]
	if patch.Paused != nil {
		merged.Paused = *patch.Paused
	}
	if patch.SetCapOverride {
		merged.SendCapOverride = copyPointer(patch.CapOverride)
	}
	store.settings[appID] = merged
	merged.SendCapOverride = copyPointer(merged.SendCapOverride)
	return merged, nil
}
