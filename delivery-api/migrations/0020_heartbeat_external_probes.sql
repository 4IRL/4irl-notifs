-- External probes: an operator probe check can opt in to being probed from outside the VPS by the
-- watchdog Worker, so an outage of the VPS or its tunnel (which silences every in-process probe at
-- once) is still seen.
--
-- external is off by default, so every existing row stays opted out. It applies to operator probe
-- checks only (app-owned checks reject any probe config in Go).
--
-- Credentials exclusivity: the outside prober is always unauthenticated (sealed Access credentials
-- never leave the VPS), so a check holding sealed_access_headers can never be external. Go validation
-- rejects the combination with a 400; the CHECK below is the database backstop.
--
-- The cap of 12 external checks (the Worker's report ingest fits 16 targets, 4 are hardcoded) is
-- enforced in Go inside the create/patch transaction under an advisory lock, because a CHECK
-- constraint cannot count rows.
--
-- Forward-only: there is no down migration.

ALTER TABLE heartbeat_check_probes ADD COLUMN external boolean NOT NULL DEFAULT false;
ALTER TABLE heartbeat_check_probes ADD CONSTRAINT heartbeat_check_probes_external_no_access_check
  CHECK (NOT external OR sealed_access_headers IS NULL);
