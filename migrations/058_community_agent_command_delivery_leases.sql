-- Recover commands whose HTTP long-poll response was lost after the delivery transaction committed.
ALTER TABLE community_server_commands
  ADD COLUMN IF NOT EXISTS delivery_lease_expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS delivery_attempts INTEGER NOT NULL DEFAULT 0
    CHECK (delivery_attempts >= 0);

-- Treat pre-lease delivered commands as immediately eligible for redelivery.
UPDATE community_server_commands
SET delivery_lease_expires_at = clock_timestamp()
WHERE status = 'delivered' AND delivery_lease_expires_at IS NULL;

ALTER TABLE community_server_commands
  DROP CONSTRAINT IF EXISTS community_server_commands_delivery_lease_state_check;

ALTER TABLE community_server_commands
  ADD CONSTRAINT community_server_commands_delivery_lease_state_check
  CHECK (
    (status = 'delivered' AND delivery_lease_expires_at IS NOT NULL)
    OR
    (status <> 'delivered' AND delivery_lease_expires_at IS NULL)
  );

CREATE INDEX IF NOT EXISTS community_server_commands_delivery_lease_idx
  ON community_server_commands (community_server_id, delivery_lease_expires_at)
  WHERE status = 'delivered';
