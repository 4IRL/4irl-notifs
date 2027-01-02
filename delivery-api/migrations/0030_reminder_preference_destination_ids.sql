-- A reminder preference type may name several of the person's personal
-- destinations. The single personal_destination_id becomes a bigint[] list
-- (NULL = none, otherwise 1-50 positive ids stored sorted ascending by the
-- application); existing values are carried over and the old column dropped
-- (its inline > 0 check goes with it).
--
-- Forward-only: there is no down migration.

ALTER TABLE reminder_preference_types
  ADD COLUMN personal_destination_ids bigint[] NULL,
  ADD CONSTRAINT reminder_preference_types_destination_ids_check
    CHECK (personal_destination_ids IS NULL
      OR (cardinality(personal_destination_ids) BETWEEN 1 AND 50 AND 0 < ALL(personal_destination_ids)));

UPDATE reminder_preference_types
   SET personal_destination_ids = ARRAY[personal_destination_id]
 WHERE personal_destination_id IS NOT NULL;

ALTER TABLE reminder_preference_types DROP COLUMN personal_destination_id;
