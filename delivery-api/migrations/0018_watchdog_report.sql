-- Latest external-watchdog report, shown on the admin Overview tab.
--
-- One row only: the singleton column is the primary key and its CHECK only
-- admits true, so a second row can never exist. The Worker pushes a run summary
-- after each run; the save is an upsert that replaces the row only when the
-- incoming run_at is equal or newer, so a late push of an older run never
-- overwrites a newer one (monotonic). reported_at is always stamped from the
-- server clock, never taken from the Worker, and drives the staleness rule.
-- targets is a JSON array of per-target results.
--
-- Forward-only.

CREATE TABLE watchdog_report (
  singleton   boolean     PRIMARY KEY DEFAULT true CONSTRAINT watchdog_report_singleton CHECK (singleton),
  run_at      timestamptz NOT NULL,
  reported_at timestamptz NOT NULL,
  targets     jsonb       NOT NULL CONSTRAINT watchdog_report_targets_array CHECK (jsonb_typeof(targets) = 'array')
);
