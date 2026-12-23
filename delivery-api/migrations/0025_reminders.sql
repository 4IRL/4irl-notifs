-- 0025_reminders: every table the reminders engine needs (phases P1-P8), so no
-- later phase adds a migration. Every table carries app_id so app teardown can
-- delete by app_id from each one.
--
-- Conventions: a "key" is text of 1-128 BYTES (octet_length, matching the Go
-- byte rules); labels count runes (char_length); a "hash" is a 16-char base32
-- person hash; a "slot" is the minute of the local day (0-1439).
--
-- Soft references (no foreign key, on purpose, so rows never block or follow a
-- delete elsewhere and a value naming nothing is accepted):
--   - reminder_items.type_id, reminder_fires.type_id and the cursor/preference
--     type_id columns name a catalog type that lives inside a jsonb document;
--   - reminder_fires.item_key / group_key and reminder_digest_cursors.group_key
--     name an item or group that may be deleted while history stays;
--   - reminder_fires.target_ref and reminder_digest_cursors.target_ref name a
--     person hash or a destination id (target_kind says which);
--   - reminder_preference_groups.group_key, reminder_preference_items.item_key
--     and reminder_preference_types.personal_destination_id name things a
--     person's saved preference may outlive.
-- The only hard cross-table references are item -> group (named
-- reminder_items_group_fk) and group destination -> destination (named
-- reminder_group_destinations_destination_fk, RESTRICT, same app only).
--
-- Forward-only: there is no down migration.

ALTER TABLE destinations ADD CONSTRAINT destinations_id_owner_app_key UNIQUE (id, owner_app_id);

CREATE TABLE reminder_catalogs (
  app_id     text NOT NULL CHECK (app_id ~ '^[a-z0-9][a-z0-9_]{0,62}$'),
  catalog    jsonb NOT NULL CHECK (jsonb_typeof(catalog) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (app_id)
);

CREATE TABLE reminder_app_settings (
  app_id            text NOT NULL CHECK (app_id ~ '^[a-z0-9][a-z0-9_]{0,62}$'),
  paused            boolean NOT NULL DEFAULT false,
  send_cap_override integer NULL CHECK (send_cap_override >= 1),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (app_id)
);

CREATE TABLE reminder_groups (
  app_id      text NOT NULL CHECK (app_id ~ '^[a-z0-9][a-z0-9_]{0,62}$'),
  group_key   text NOT NULL CHECK (octet_length(group_key) BETWEEN 1 AND 128),
  label       text NOT NULL CHECK (char_length(label) BETWEEN 1 AND 200),
  time_zone   text NULL CHECK (octet_length(time_zone) BETWEEN 1 AND 64),
  snapshot_id text NULL CHECK (octet_length(snapshot_id) BETWEEN 1 AND 64),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (app_id, group_key)
);

CREATE TABLE reminder_group_members (
  app_id      text NOT NULL CHECK (app_id ~ '^[a-z0-9][a-z0-9_]{0,62}$'),
  group_key   text NOT NULL CHECK (octet_length(group_key) BETWEEN 1 AND 128),
  person_hash text NOT NULL CHECK (person_hash ~ '^[a-z2-7]{16}$'),
  PRIMARY KEY (app_id, group_key, person_hash),
  FOREIGN KEY (app_id, group_key) REFERENCES reminder_groups (app_id, group_key) ON DELETE CASCADE
);

CREATE INDEX reminder_group_members_person_idx ON reminder_group_members (app_id, person_hash);

CREATE TABLE reminder_group_destinations (
  app_id         text NOT NULL CHECK (app_id ~ '^[a-z0-9][a-z0-9_]{0,62}$'),
  group_key      text NOT NULL CHECK (octet_length(group_key) BETWEEN 1 AND 128),
  destination_id bigint NOT NULL,
  slot_minute    integer NOT NULL CHECK (slot_minute BETWEEN 0 AND 1439),
  enabled_types  text[] NOT NULL DEFAULT '{}',
  PRIMARY KEY (app_id, group_key, destination_id),
  FOREIGN KEY (app_id, group_key) REFERENCES reminder_groups (app_id, group_key) ON DELETE CASCADE,
  CONSTRAINT reminder_group_destinations_destination_fk
    FOREIGN KEY (destination_id, app_id) REFERENCES destinations (id, owner_app_id) ON DELETE RESTRICT
);

CREATE TABLE reminder_items (
  app_id            text NOT NULL CHECK (app_id ~ '^[a-z0-9][a-z0-9_]{0,62}$'),
  item_key          text NOT NULL CHECK (octet_length(item_key) BETWEEN 1 AND 128),
  group_key         text NOT NULL CHECK (octet_length(group_key) BETWEEN 1 AND 128),
  type_id           text NOT NULL CHECK (octet_length(type_id) BETWEEN 1 AND 128),
  label             text NOT NULL CHECK (char_length(label) BETWEEN 1 AND 200),
  url               text NULL CHECK (url ~ '^https://' AND octet_length(url) <= 2048),
  actor_person_hash text NULL CHECK (actor_person_hash ~ '^[a-z2-7]{16}$'),
  stage_epoch       integer NOT NULL DEFAULT 0 CHECK (stage_epoch >= 0),
  expires_at        timestamptz NOT NULL,
  snapshot_id       text NULL CHECK (octet_length(snapshot_id) BETWEEN 1 AND 64),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (app_id, item_key),
  CONSTRAINT reminder_items_group_fk
    FOREIGN KEY (app_id, group_key) REFERENCES reminder_groups (app_id, group_key) ON DELETE CASCADE
);

CREATE INDEX reminder_items_group_idx ON reminder_items (app_id, group_key);
CREATE INDEX reminder_items_expires_idx ON reminder_items (expires_at);

CREATE TABLE reminder_item_stages (
  app_id   text NOT NULL CHECK (app_id ~ '^[a-z0-9][a-z0-9_]{0,62}$'),
  item_key text NOT NULL CHECK (octet_length(item_key) BETWEEN 1 AND 128),
  stage    text NOT NULL CHECK (octet_length(stage) BETWEEN 1 AND 128),
  position smallint NOT NULL CHECK (position >= 0),
  stage_at timestamptz NOT NULL,
  PRIMARY KEY (app_id, item_key, stage),
  UNIQUE (app_id, item_key, position),
  FOREIGN KEY (app_id, item_key) REFERENCES reminder_items (app_id, item_key) ON DELETE CASCADE
);

CREATE INDEX reminder_item_stages_at_idx ON reminder_item_stages (app_id, stage_at);

CREATE TABLE reminder_item_audience (
  app_id      text NOT NULL CHECK (app_id ~ '^[a-z0-9][a-z0-9_]{0,62}$'),
  item_key    text NOT NULL CHECK (octet_length(item_key) BETWEEN 1 AND 128),
  person_hash text NOT NULL CHECK (person_hash ~ '^[a-z2-7]{16}$'),
  PRIMARY KEY (app_id, item_key, person_hash),
  FOREIGN KEY (app_id, item_key) REFERENCES reminder_items (app_id, item_key) ON DELETE CASCADE
);

CREATE TABLE reminder_snapshots (
  app_id       text NOT NULL CHECK (app_id ~ '^[a-z0-9][a-z0-9_]{0,62}$'),
  snapshot_id  text NOT NULL CHECK (octet_length(snapshot_id) BETWEEN 1 AND 64),
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  committed_at timestamptz NULL,
  PRIMARY KEY (app_id, snapshot_id)
);

CREATE INDEX reminder_snapshots_expires_idx ON reminder_snapshots (expires_at);

CREATE TABLE reminder_preferences (
  app_id      text NOT NULL CHECK (app_id ~ '^[a-z0-9][a-z0-9_]{0,62}$'),
  person_hash text NOT NULL CHECK (person_hash ~ '^[a-z2-7]{16}$'),
  enabled     boolean NOT NULL DEFAULT true,
  time_zone   text NULL CHECK (octet_length(time_zone) BETWEEN 1 AND 64),
  slot_minute integer NULL CHECK (slot_minute BETWEEN 0 AND 1439),
  weekday     smallint NULL CHECK (weekday BETWEEN 1 AND 7),
  snapshot_id text NULL CHECK (octet_length(snapshot_id) BETWEEN 1 AND 64),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (app_id, person_hash)
);

CREATE TABLE reminder_preference_groups (
  app_id      text NOT NULL CHECK (app_id ~ '^[a-z0-9][a-z0-9_]{0,62}$'),
  person_hash text NOT NULL CHECK (person_hash ~ '^[a-z2-7]{16}$'),
  group_key   text NOT NULL CHECK (octet_length(group_key) BETWEEN 1 AND 128),
  opted_in    boolean NOT NULL,
  PRIMARY KEY (app_id, person_hash, group_key),
  FOREIGN KEY (app_id, person_hash) REFERENCES reminder_preferences (app_id, person_hash) ON DELETE CASCADE
);

CREATE TABLE reminder_preference_types (
  app_id                  text NOT NULL CHECK (app_id ~ '^[a-z0-9][a-z0-9_]{0,62}$'),
  person_hash             text NOT NULL CHECK (person_hash ~ '^[a-z2-7]{16}$'),
  type_id                 text NOT NULL CHECK (octet_length(type_id) BETWEEN 1 AND 128),
  enabled                 boolean NULL,
  routing                 text NULL CHECK (routing IN ('ntfy', 'personal', 'both')),
  personal_destination_id bigint NULL CHECK (personal_destination_id > 0),
  cadence                 text NULL CHECK (cadence IN ('once', 'daily', 'every_n_days', 'weekly')),
  cadence_days            integer NULL CHECK (cadence_days BETWEEN 1 AND 366),
  PRIMARY KEY (app_id, person_hash, type_id),
  CONSTRAINT reminder_preference_types_cadence_pair_check CHECK (COALESCE(cadence = 'every_n_days', false) = (cadence_days IS NOT NULL)),
  FOREIGN KEY (app_id, person_hash) REFERENCES reminder_preferences (app_id, person_hash) ON DELETE CASCADE
);

CREATE TABLE reminder_preference_items (
  app_id       text NOT NULL CHECK (app_id ~ '^[a-z0-9][a-z0-9_]{0,62}$'),
  person_hash  text NOT NULL CHECK (person_hash ~ '^[a-z2-7]{16}$'),
  item_key     text NOT NULL CHECK (octet_length(item_key) BETWEEN 1 AND 128),
  muted        boolean NOT NULL DEFAULT false,
  enabled      boolean NULL,
  cadence      text NULL CHECK (cadence IN ('once', 'daily', 'every_n_days', 'weekly')),
  cadence_days integer NULL CHECK (cadence_days BETWEEN 1 AND 366),
  PRIMARY KEY (app_id, person_hash, item_key),
  CONSTRAINT reminder_preference_items_cadence_pair_check CHECK (COALESCE(cadence = 'every_n_days', false) = (cadence_days IS NOT NULL)),
  FOREIGN KEY (app_id, person_hash) REFERENCES reminder_preferences (app_id, person_hash) ON DELETE CASCADE
);

CREATE TABLE reminder_fires (
  id           bigserial PRIMARY KEY,
  app_id       text NOT NULL CHECK (app_id ~ '^[a-z0-9][a-z0-9_]{0,62}$'),
  target_kind  text NOT NULL CHECK (target_kind IN ('person', 'group_destination')),
  target_ref   text NOT NULL,
  type_id      text NOT NULL CHECK (octet_length(type_id) BETWEEN 1 AND 128),
  item_key     text NULL CHECK (octet_length(item_key) BETWEEN 1 AND 128),
  group_key    text NULL CHECK (octet_length(group_key) BETWEEN 1 AND 128),
  period_key   text NOT NULL CHECK (period_key ~ '^rem1:[0-9a-f]{64}$'),
  period_tuple text NOT NULL CHECK (octet_length(period_tuple) BETWEEN 1 AND 2048),
  status       text NOT NULL CHECK (status IN ('claimed', 'sent', 'failed', 'skipped')),
  outcome      text NULL CONSTRAINT reminder_fires_outcome_values_check CHECK (outcome IN ('sent', 'sent_fallback', 'skipped', 'failed')),
  reason       text NULL,
  slot_at      timestamptz NOT NULL,
  zone         text NULL,
  attempts     integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  utc_keyed    boolean NOT NULL DEFAULT false,
  claimed_at   timestamptz NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (app_id, period_key),
  CONSTRAINT reminder_fires_target_ref_check CHECK (
    (target_kind = 'person' AND target_ref ~ '^[a-z2-7]{16}$')
    OR (target_kind = 'group_destination' AND target_ref ~ '^[1-9][0-9]{0,18}$')
  ),
  CONSTRAINT reminder_fires_outcome_check CHECK (
    (status = 'claimed' AND outcome IS NULL)
    OR (status = 'sent' AND outcome IS NOT NULL AND outcome IN ('sent', 'sent_fallback'))
    OR (status = 'failed' AND outcome IS NOT NULL AND outcome = 'failed')
    OR (status = 'skipped' AND outcome IS NOT NULL AND outcome = 'skipped')
  ),
  CONSTRAINT reminder_fires_reason_check CHECK (
    (status IN ('claimed', 'sent') AND reason IS NULL)
    OR (status IN ('failed', 'skipped') AND reason IS NOT NULL)
  )
);

CREATE INDEX reminder_fires_key_idx ON reminder_fires
  (app_id, target_kind, target_ref, type_id, COALESCE(item_key, ''), COALESCE(group_key, ''), created_at DESC, id DESC);
CREATE INDEX reminder_fires_claimed_idx ON reminder_fires (claimed_at) WHERE status = 'claimed';
CREATE INDEX reminder_fires_app_claimed_idx ON reminder_fires (app_id, claimed_at);
CREATE INDEX reminder_fires_created_idx ON reminder_fires (created_at);
CREATE INDEX reminder_fires_app_created_idx ON reminder_fires (app_id, created_at DESC, id DESC);

CREATE TABLE reminder_digest_cursors (
  app_id         text NOT NULL CHECK (app_id ~ '^[a-z0-9][a-z0-9_]{0,62}$'),
  target_kind    text NOT NULL CHECK (target_kind IN ('person', 'group_destination')),
  target_ref     text NOT NULL,
  group_key      text NOT NULL CHECK (octet_length(group_key) BETWEEN 1 AND 128),
  type_id        text NOT NULL CHECK (octet_length(type_id) BETWEEN 1 AND 128),
  last_digest_at timestamptz NOT NULL,
  created_at     timestamptz NOT NULL,
  PRIMARY KEY (app_id, target_kind, target_ref, group_key, type_id),
  CONSTRAINT reminder_digest_cursors_target_ref_check CHECK (
    (target_kind = 'person' AND target_ref ~ '^[a-z2-7]{16}$')
    OR (target_kind = 'group_destination' AND target_ref ~ '^[1-9][0-9]{0,18}$')
  )
);
