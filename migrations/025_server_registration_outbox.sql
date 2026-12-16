-- Durable orchestrator-side registration queue. Secrets are encrypted by the
-- application with a dedicated AES-256-GCM key before they reach this table.
-- This table is intentionally independent of server_instances because the
-- provider resource exists before backend registration succeeds.
CREATE TABLE IF NOT EXISTS server_registration_outbox (
  registration_request_id UUID PRIMARY KEY,
  provider_server_id TEXT NOT NULL UNIQUE CHECK (length(provider_server_id) BETWEEN 1 AND 256),
  region TEXT NOT NULL CHECK (region IN ('europe', 'north_america', 'south_america', 'asia', 'oceania', 'middle_east', 'africa')),
  build_id TEXT NOT NULL CHECK (length(build_id) BETWEEN 1 AND 128),
  game_port INTEGER NOT NULL CHECK (game_port BETWEEN 1 AND 65535),
  max_players INTEGER NOT NULL CHECK (max_players BETWEEN 1 AND 256),
  heartbeat_token_ciphertext TEXT NOT NULL,
  admission_credential_ciphertext TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'completed', 'dead_letter')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  worker_id UUID,
  locked_by UUID,
  locked_until TIMESTAMPTZ,
  server_instance_id UUID REFERENCES server_instances(server_instance_id) ON DELETE RESTRICT,
  last_error_code TEXT CHECK (last_error_code IS NULL OR last_error_code ~ '^[a-z0-9_]{1,64}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  completed_at TIMESTAMPTZ,
  CONSTRAINT server_registration_outbox_lease_consistency CHECK (
    (status = 'processing' AND worker_id IS NOT NULL AND locked_by IS NOT NULL AND locked_until IS NOT NULL)
    OR (status <> 'processing' AND worker_id IS NULL AND locked_by IS NULL AND locked_until IS NULL)
  ),
  CONSTRAINT server_registration_outbox_completion_consistency CHECK (
    (status = 'completed' AND completed_at IS NOT NULL AND server_instance_id IS NOT NULL)
    OR (status <> 'completed' AND completed_at IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS server_registration_outbox_claim_idx
  ON server_registration_outbox (available_at, created_at)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS server_registration_outbox_expired_lease_idx
  ON server_registration_outbox (locked_until, created_at)
  WHERE status = 'processing';
