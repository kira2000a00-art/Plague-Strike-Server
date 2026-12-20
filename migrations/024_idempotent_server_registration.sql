-- Durable identity for idempotent Dedicated Server registration retries.
-- Existing server records predate this contract and remain NULL; all new
-- registrations supply a stable orchestrator-generated UUID.
ALTER TABLE server_instances
  ADD COLUMN IF NOT EXISTS registration_request_id UUID;

CREATE UNIQUE INDEX IF NOT EXISTS server_instances_registration_request_id_idx
  ON server_instances (registration_request_id)
  WHERE registration_request_id IS NOT NULL;
