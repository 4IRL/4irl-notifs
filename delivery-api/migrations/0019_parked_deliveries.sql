-- Parked deliveries: a delivery to an enabled destination that has no stored
-- secret yet (a "pending" destination) waits in the new 'parked' state instead of
-- being pushed back by a fixed backoff. A parked delivery spends no attempts, is
-- released when the destination's URL is filled, and dies after 7 days with the new
-- dead reason 'destination_never_registered'.
--
--   parked_until  the first-park expiry clock (first park + 7 days); never reset
--   parked_at     the "waiting since" clock of the current parked stint
--
-- Both are NULL for every non-parked row (the safe default); a parked row must
-- carry both. The 7 days here duplicates dispatch.DefaultHeldTTLDays.
--
-- Conversion: pending deliveries (left by the interim Step 2 deferral) on an
-- ENABLED, URL-less destination become 'parked', or 'dead' /
-- 'destination_never_registered' when already 7 days old (with one terminal
-- attempt row, as the worker's parking path writes). A pending delivery on a
-- disabled-and-pending destination is left 'pending' so the worker dead-letters it
-- 'destination_disabled' rather than parking it where nothing would release it.
--
-- Forward-only. Order: columns, recreated CHECKs, conversion (writes values the
-- recreated CHECKs allow), then the parked CHECK and indexes.

ALTER TABLE message_deliveries
  ADD COLUMN parked_until timestamptz NULL,
  ADD COLUMN parked_at timestamptz NULL;

ALTER TABLE message_deliveries DROP CONSTRAINT message_deliveries_state_check;
ALTER TABLE message_deliveries ADD CONSTRAINT message_deliveries_state_check
  CHECK (state IN ('pending', 'delivered', 'dead', 'scheduled', 'cancelled', 'parked'));

ALTER TABLE message_deliveries DROP CONSTRAINT message_deliveries_dead_reason_check;
ALTER TABLE message_deliveries ADD CONSTRAINT message_deliveries_dead_reason_check
  CHECK (dead_reason IN ('terminal_status', 'gone', 'budget_exhausted', 'destination_disabled', 'destination_deleted', 'blocked_address', 'unsupported_type', 'no_publisher', 'opted_out', 'destination_never_registered'));

-- Expired: dead, with one terminal attempt row each.
WITH expired AS (
  UPDATE message_deliveries AS delivery
     SET state = 'dead',
         dead_reason = 'destination_never_registered',
         parked_until = delivery.created_at + interval '7 days',
         attempt_count = delivery.attempt_count + 1,
         updated_at = now()
    FROM destinations
   WHERE destinations.id = delivery.destination_id
     AND destinations.sealed_secrets IS NULL
     AND destinations.enabled
     AND delivery.state = 'pending'
     AND delivery.created_at + interval '7 days' <= now()
  RETURNING delivery.id, delivery.attempt_count
)
INSERT INTO delivery_attempts (delivery_id, attempt_number, outcome, status_code, latency_ms, error, started_at)
SELECT id, attempt_count, 'terminal', NULL, 0, 'destination never registered within 7 days', now()
  FROM expired;

-- Recent: parked.
UPDATE message_deliveries AS delivery
   SET state = 'parked',
       parked_until = delivery.created_at + interval '7 days',
       parked_at = delivery.created_at,
       updated_at = now()
  FROM destinations
 WHERE destinations.id = delivery.destination_id
   AND destinations.sealed_secrets IS NULL
   AND destinations.enabled
   AND delivery.state = 'pending';

ALTER TABLE message_deliveries ADD CONSTRAINT message_deliveries_parked_until_check
  CHECK (state <> 'parked' OR (parked_until IS NOT NULL AND parked_at IS NOT NULL));

-- Release on fill (oldest first per destination) and the expiry sweep.
CREATE INDEX message_deliveries_parked_destination_idx ON message_deliveries (destination_id, id) WHERE state = 'parked';
CREATE INDEX message_deliveries_parked_until_idx ON message_deliveries (parked_until) WHERE state = 'parked';
