-- Heartbeat check display label: an optional, operator-set name shown first in the admin UI. The
-- immutable app_id and name stay the identity (the ping URL, the Worker target and every accessible
-- name are keyed on them); the label is display-only.
--
-- label is NULL for every existing row (no label). The CHECK is the database backstop for the Go
-- normalisation: a stored label is trimmed, non-empty and at most 80 code points (char_length counts
-- code points, matching Go's utf8.RuneCountInString). Go rejects control and format characters;
-- the CHECK does not repeat that.
--
-- Forward-only: there is no down migration.

ALTER TABLE heartbeat_checks ADD COLUMN label text NULL
  CONSTRAINT heartbeat_checks_label_check
  CHECK (label IS NULL OR (char_length(label) BETWEEN 1 AND 80 AND label = btrim(label)));
