-- 0024_destination_shared_apps: an app-owned destination was usable only by its
-- owner app, so a heartbeat check or route of another app could never link it
-- (400 "unknown destination"). This adds an operator-managed per-destination
-- "also usable by" list of app ids. Owner-only stays the default (no rows); a
-- share grants use only, never management or visibility. Rows go with the
-- destination (ON DELETE CASCADE). Forward-only.

CREATE TABLE destination_shared_apps (
  destination_id bigint NOT NULL REFERENCES destinations(id) ON DELETE CASCADE,
  app_id text NOT NULL CONSTRAINT destination_shared_apps_app_id_format_check
    CHECK (app_id ~ '^[a-z0-9][a-z0-9_]{0,62}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (destination_id, app_id)
);

CREATE INDEX destination_shared_apps_app_id_idx ON destination_shared_apps (app_id);
