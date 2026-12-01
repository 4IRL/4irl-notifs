-- App-registered destinations, registry foundation: a destination may exist with
-- no stored secret yet (a "pending" row, sealed_secrets IS NULL), is classified
-- business or health, and records who disabled it, who filled it, whether an app
-- manifest declared it, and who last changed it and when.
--
--   kind               'business' | 'health'; existing app-owned rows are 'business',
--                      every other existing row is 'health'
--   disabled_by        'app' | 'operator' | 'system'; NULL exactly when enabled
--   filled_by          'app' | 'operator'; NULL exactly when sealed_secrets IS NULL
--   manifest_declared  true for app-owned rows (the app registration path is the
--                      only writer of app-owned rows)
--   last_changed_by / last_changed_at
--
-- filled_by defaults to 'operator' so every existing test fixture that inserts
-- (name, type, sealed_secrets) stays valid; a pending insert passes filled_by
-- NULL explicitly.
--
-- Backfill: the 410 disable reason maps to 'system'; every other disabled row maps
-- to 'operator' (an app-key disable is indistinguishable, so this fails closed and
-- an operator must re-enable a legacy app-disabled row).
--
-- Forward-only. Each backfill runs before the constraint that depends on it.

ALTER TABLE destinations ALTER COLUMN sealed_secrets DROP NOT NULL;

ALTER TABLE destinations
  ADD COLUMN kind text NOT NULL DEFAULT 'health',
  ADD CONSTRAINT destinations_kind_check CHECK (kind IN ('business', 'health'));

-- App-owned rows are business: an app key may delete them (health rows are
-- operator-delete-only), so existing apps keep pruning without reclassification.
UPDATE destinations SET kind = 'business' WHERE owner_kind = 'app';

ALTER TABLE destinations
  ADD COLUMN disabled_by text NULL,
  ADD CONSTRAINT destinations_disabled_by_check CHECK (disabled_by IN ('app', 'operator', 'system'));

UPDATE destinations
   SET disabled_by = CASE
         WHEN disabled_reason = 'destination reported gone (410 or equivalent)' THEN 'system'
         ELSE 'operator'
       END
 WHERE NOT enabled;

ALTER TABLE destinations
  ADD CONSTRAINT destinations_disabled_pair_check CHECK (enabled = (disabled_by IS NULL));

ALTER TABLE destinations
  ADD COLUMN filled_by text NULL DEFAULT 'operator',
  ADD CONSTRAINT destinations_filled_by_check CHECK (filled_by IN ('app', 'operator'));

UPDATE destinations SET filled_by = 'app' WHERE owner_kind = 'app';

ALTER TABLE destinations
  ADD CONSTRAINT destinations_pending_filled_check CHECK ((sealed_secrets IS NULL) = (filled_by IS NULL)),
  ADD CONSTRAINT destinations_pending_type_check CHECK (sealed_secrets IS NOT NULL OR type IN ('webhook', 'discord'));

ALTER TABLE destinations ADD COLUMN manifest_declared boolean NOT NULL DEFAULT false;
UPDATE destinations SET manifest_declared = true WHERE owner_kind = 'app';

ALTER TABLE destinations
  ADD COLUMN last_changed_by text NOT NULL DEFAULT 'operator',
  ADD CONSTRAINT destinations_last_changed_by_check CHECK (last_changed_by IN ('app', 'operator')),
  ADD COLUMN last_changed_at timestamptz NOT NULL DEFAULT now();

UPDATE destinations SET last_changed_at = created_at;
