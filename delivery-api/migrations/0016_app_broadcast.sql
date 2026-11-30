-- App broadcast through delivery-api: one announcement to every subscriber of an
-- app, sent with the app's own dak_ key. A broadcast is a third message target
-- next to to_destination and to_recipient, so it gets its own marker column and
-- the "at most one target" rule grows from two columns to three.
--
--   messages.to_broadcast   false for every existing message; true = broadcast
--   app_broadcasts          one row per accepted broadcast, counted for the
--                           10-per-rolling-hour per-app cap (no FK, following
--                           0010/0011; a sweeper prunes old rows)
--
-- A broadcast never carries personal routing (to_recipient_via,
-- to_personal_destination_ids) and is never held (held_at stays NULL).
--
-- Forward-only. The 0003 target CHECK is unnamed, so it is looked up by its
-- definition instead of a guessed name; the migration aborts unless exactly one
-- constraint matches (fail closed).

ALTER TABLE messages ADD COLUMN to_broadcast boolean NOT NULL DEFAULT false;

DO $$
DECLARE
  old_check_names text[];
BEGIN
  SELECT array_agg(conname) INTO old_check_names
    FROM pg_constraint
   WHERE conrelid = 'messages'::regclass
     AND contype = 'c'
     AND pg_get_constraintdef(oid) LIKE '%num_nonnulls(to_destination, to_recipient)%';
  IF old_check_names IS NULL OR cardinality(old_check_names) <> 1 THEN
    RAISE EXCEPTION 'expected exactly one messages target CHECK mentioning num_nonnulls(to_destination, to_recipient), found %', old_check_names;
  END IF;
  EXECUTE format('ALTER TABLE messages DROP CONSTRAINT %I', old_check_names[1]);
END
$$;

ALTER TABLE messages
  ADD CONSTRAINT messages_single_target_check
    CHECK (num_nonnulls(to_destination, to_recipient) + to_broadcast::int <= 1),
  ADD CONSTRAINT messages_broadcast_unrouted_check
    CHECK (NOT to_broadcast OR (to_recipient_via IS NULL AND to_personal_destination_ids IS NULL)),
  ADD CONSTRAINT messages_broadcast_never_held_check
    CHECK (NOT to_broadcast OR held_at IS NULL);

CREATE TABLE app_broadcasts (
  app_id       text        NOT NULL CHECK (app_id ~ '^[a-z0-9][a-z0-9_]{0,62}$'),
  broadcast_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX app_broadcasts_app_id_broadcast_at_idx ON app_broadcasts (app_id, broadcast_at);
