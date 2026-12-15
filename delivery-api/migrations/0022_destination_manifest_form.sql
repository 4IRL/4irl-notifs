-- Destination manifest form: how an app's manifest declared a destination, so the admin UI can say
-- accurately what a deploy does to it.
--   'env'     the manifest supplies the URL (from the deploy environment); a deploy resets config.
--   'runtime' the URL is filled in the hub; a deploy sends only the manifest_declared marker.
--
-- manifest_form is NULL for every existing row: an operator row, or an app row whose deploy has not
-- reported its form yet. No backfill. The CHECK is the database backstop for the Go validation.
--
-- Forward-only: there is no down migration.

ALTER TABLE destinations ADD COLUMN manifest_form text
  CONSTRAINT destinations_manifest_form_check
  CHECK (manifest_form IS NULL OR manifest_form IN ('env', 'runtime'));
