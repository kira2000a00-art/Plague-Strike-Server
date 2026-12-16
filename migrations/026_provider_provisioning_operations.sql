-- Durable intent log for official Dedicated Server provider resource creation.
-- Provider network calls happen only after this row commits.
CREATE TABLE IF NOT EXISTS provider_provisioning_operations (
  operation_id UUID PRIMARY KEY,
  idempotency_key UUID NOT NULL UNIQUE,
  immutable_spec JSONB NOT NULL CHECK (jsonb_typeof(immutable_spec) = 'object'),
  region TEXT NOT NULL CHECK (region IN ('europe', 'north_america', 'south_america', 'asia', 'oceania', 'middle_east', 'africa')),
  build_id TEXT NOT NULL CHECK (length(build_id) BETWEEN 1 AND 128),
  game_port INTEGER NOT NULL CHECK (game_port BETWEEN 1 AND 65535),
  max_players INTEGER NOT NULL CHECK (max_players BETWEEN 1 AND 256),
  provider_server_id TEXT UNIQUE CHECK (provider_server_id IS NULL OR length(provider_server_id) BETWEEN 1 AND 256),
  provider_metadata JSONB CHECK (provider_metadata IS NULL OR jsonb_typeof(provider_metadata) = 'object'),
  registration_request_id UUID UNIQUE REFERENCES server_registration_outbox(registration_request_id) ON DELETE RESTRICT,
  server_instance_id UUID UNIQUE REFERENCES server_instances(server_instance_id) ON DELETE RESTRICT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'resource_created', 'registration_pending', 'completed', 'dead_letter', 'cancelled')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  failure_attempts INTEGER NOT NULL DEFAULT 0 CHECK (failure_attempts >= 0),
  available_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  worker_id UUID,
  locked_by UUID,
  locked_until TIMESTAMPTZ,
  last_error_code TEXT CHECK (last_error_code IS NULL OR last_error_code ~ '^[a-z0-9_]{1,64}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  completed_at TIMESTAMPTZ,
  CONSTRAINT provider_provisioning_lease_consistency CHECK (
    (worker_id IS NULL AND locked_by IS NULL AND locked_until IS NULL)
    OR (worker_id IS NOT NULL AND locked_by IS NOT NULL AND locked_until IS NOT NULL)
  ),
  CONSTRAINT provider_provisioning_spec_consistency CHECK (
    immutable_spec ?& ARRAY['region', 'buildId', 'gamePort', 'maxPlayers', 'machineType', 'imageId']
    AND immutable_spec->>'region' = region
    AND immutable_spec->>'buildId' = build_id
    AND immutable_spec->>'gamePort' = game_port::text
    AND immutable_spec->>'maxPlayers' = max_players::text
    AND COALESCE(length(immutable_spec->>'machineType'), 0) BETWEEN 1 AND 128
    AND COALESCE(length(immutable_spec->>'imageId'), 0) BETWEEN 1 AND 128
  ),
  CONSTRAINT provider_provisioning_metadata_consistency CHECK (
    (provider_server_id IS NULL AND provider_metadata IS NULL)
    OR (provider_server_id IS NOT NULL AND provider_metadata IS NOT NULL
      AND provider_metadata->>'psz_operation_id' = operation_id::text
      AND provider_metadata->>'psz_managed_by' = 'plague-strike')
  ),
  CONSTRAINT provider_provisioning_phase_consistency CHECK (
    (status = 'pending' AND provider_server_id IS NULL AND registration_request_id IS NULL AND server_instance_id IS NULL)
    OR (status = 'resource_created' AND provider_server_id IS NOT NULL AND registration_request_id IS NULL AND server_instance_id IS NULL)
    OR (status = 'registration_pending' AND provider_server_id IS NOT NULL AND registration_request_id IS NOT NULL AND server_instance_id IS NULL)
    OR (status = 'completed' AND provider_server_id IS NOT NULL AND registration_request_id IS NOT NULL AND server_instance_id IS NOT NULL)
    OR (status = 'dead_letter' AND (registration_request_id IS NULL OR provider_server_id IS NOT NULL) AND server_instance_id IS NULL)
    OR (status = 'cancelled' AND provider_server_id IS NULL AND registration_request_id IS NULL AND server_instance_id IS NULL)
  ),
  CONSTRAINT provider_provisioning_completion_consistency CHECK (
    (status = 'completed' AND completed_at IS NOT NULL AND server_instance_id IS NOT NULL
      AND registration_request_id IS NOT NULL AND provider_server_id IS NOT NULL)
    OR (status <> 'completed' AND completed_at IS NULL)
  ),
  CONSTRAINT provider_provisioning_registration_consistency CHECK (
    (status IN ('registration_pending', 'completed') AND registration_request_id IS NOT NULL)
    OR (status IN ('pending', 'resource_created', 'cancelled') AND registration_request_id IS NULL)
    OR status = 'dead_letter'
  )
);

CREATE INDEX IF NOT EXISTS provider_provisioning_claim_idx
  ON provider_provisioning_operations (available_at, created_at)
  WHERE status IN ('pending', 'resource_created', 'registration_pending');

CREATE INDEX IF NOT EXISTS provider_provisioning_expired_lease_idx
  ON provider_provisioning_operations (locked_until, created_at)
  WHERE locked_by IS NOT NULL;
