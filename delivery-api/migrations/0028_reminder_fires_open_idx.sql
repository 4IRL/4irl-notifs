-- 0028_reminder_fires_open_idx: the reminders loop reads each app's open ledger rows
-- (failed, or claimed and stale) by slot_at every tick; this small partial index keeps
-- those reads off the whole ledger, which grows without bound. Forward-only.

CREATE INDEX reminder_fires_open_slot_idx ON reminder_fires (app_id, slot_at, id)
  WHERE status IN ('failed', 'claimed');
