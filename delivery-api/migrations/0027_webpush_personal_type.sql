-- 0027_webpush_personal_type: widen the closed destination-type sets so a
-- person's browser or phone can be registered as a Web Push destination.
-- personal_destinations.type gains 'webpush', and
-- message_deliveries.destination_type gains 'webpush' so a delivery to one can
-- be recorded. Both CHECKs are inline column constraints with their default
-- names. Expand-only: every existing row still satisfies the wider sets.
--
-- Rollback note: once a webpush personal destination or a webpush delivery
-- exists, both CHECKs cannot be narrowed back (the narrower ADD CONSTRAINT would
-- fail on those rows), so this migration is effectively one-way. An older binary
-- that meets webpush rows treats them as unavailable. The statements are kept as
-- one DROP/ADD per table, matching 0003.

ALTER TABLE personal_destinations
  DROP CONSTRAINT personal_destinations_type_check,
  ADD CONSTRAINT personal_destinations_type_check
    CHECK (type IN ('discord', 'webhook', 'webpush'));

ALTER TABLE message_deliveries
  DROP CONSTRAINT message_deliveries_destination_type_check,
  ADD CONSTRAINT message_deliveries_destination_type_check
    CHECK (destination_type IN ('ntfy', 'discord', 'webhook', 'webpush'));
