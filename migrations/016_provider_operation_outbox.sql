-- Durable provider-side lifecycle work. This outbox bridges PostgreSQL state
-- transitions and external provider APIs without holding a DB transaction open
-- during network calls. Provider adapters must be idempotent by operation_id.
CREATE TABLE IF NOT EXISTS provider_operations (
  operation_id UUID PRIMARY KEY,
  server_instance_id UUID NOT NULL REFERENCES server_instances(server_instance_id) ON DELETE RESTRICT,
  provider_server_id TEXT NOT NULL CHECK (length(provider_server_id) BETWEEN 1 AND 256),
  operation_type TEXT NOT NULL CHECK (operation_type IN ('terminate_server')),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'completed', 'dead_letter')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  worker_id UUID,
  locked_by UUID,
  locked_until TIMESTAMPTZ,
  last_error_code TEXT CHECK (last_error_code IS NULL OR last_error_code ~ '^[a-z0-9_]{1,64}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  completed_at TIMESTAMPTZ,
  CONSTRAINT provider_operations_lease_consistency CHECK (
    (status = 'processing' AND worker_id IS NOT NULL AND locked_by IS NOT NULL AND locked_until IS NOT NULL)
    OR (status <> 'processing' AND worker_id IS NULL AND locked_by IS NULL AND locked_until IS NULL)
  ),
  CONSTRAINT provider_operations_completion_consistency CHECK (
    (status = 'completed' AND completed_at IS NOT NULL)
    OR (status <> 'completed' AND completed_at IS NULL)
  ),
  UNIQUE (server_instance_id, operation_type)
);

CREATE INDEX IF NOT EXISTS provider_operations_claim_idx
  ON provider_operations (available_at, created_at)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS provider_operations_expired_lease_idx
  ON provider_operations (locked_until, created_at)
  WHERE status = 'processing';
