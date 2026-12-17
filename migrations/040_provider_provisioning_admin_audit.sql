-- Attribute and bound manual recovery of provider provisioning dead letters.
ALTER TABLE provider_provisioning_operations
  ADD COLUMN IF NOT EXISTS manual_retry_count INTEGER NOT NULL DEFAULT 0
  CHECK (manual_retry_count >= 0 AND manual_retry_count <= 3);

CREATE TABLE IF NOT EXISTS provider_provisioning_admin_audit (
  audit_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  operation_id UUID NOT NULL,
  actor_principal_id TEXT NOT NULL CHECK (length(actor_principal_id) BETWEEN 1 AND 128),
  action TEXT NOT NULL CHECK (action = 'retry_dead_letter'),
  outcome TEXT NOT NULL CHECK (outcome IN ('requeued', 'not_found', 'not_dead_letter', 'retry_limit_reached')),
  failure_attempts_before INTEGER,
  manual_retry_count_after INTEGER,
  provider_server_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT provider_provisioning_admin_audit_counts_nonnegative
    CHECK ((failure_attempts_before IS NULL OR failure_attempts_before >= 0)
      AND (manual_retry_count_after IS NULL OR manual_retry_count_after BETWEEN 0 AND 3))
);

CREATE INDEX IF NOT EXISTS provider_provisioning_admin_audit_operation_idx
  ON provider_provisioning_admin_audit (operation_id, created_at DESC);

CREATE INDEX IF NOT EXISTS provider_provisioning_admin_audit_actor_idx
  ON provider_provisioning_admin_audit (actor_principal_id, created_at DESC);
