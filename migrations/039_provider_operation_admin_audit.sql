-- Keep operator-triggered provider termination retries bounded and attributable.
-- Preserve the lifetime claim counter while allowing an operator-approved retry window.
ALTER TABLE provider_operations
  ADD COLUMN IF NOT EXISTS failure_attempts INTEGER NOT NULL DEFAULT 0
  CHECK (failure_attempts >= 0);

UPDATE provider_operations SET failure_attempts = attempts;

ALTER TABLE provider_operations
  ADD COLUMN IF NOT EXISTS manual_retry_count INTEGER NOT NULL DEFAULT 0
  CHECK (manual_retry_count >= 0 AND manual_retry_count <= 3);

CREATE TABLE IF NOT EXISTS provider_operation_admin_audit (
  audit_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  operation_id UUID NOT NULL,
  actor_principal_id TEXT NOT NULL CHECK (length(actor_principal_id) BETWEEN 1 AND 128),
  action TEXT NOT NULL CHECK (action = 'retry_dead_letter'),
  outcome TEXT NOT NULL CHECK (outcome IN ('requeued', 'not_found', 'not_dead_letter', 'retry_limit_reached')),
  attempts_before INTEGER,
  manual_retry_count_after INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT provider_operation_admin_audit_attempts_nonnegative
    CHECK ((attempts_before IS NULL OR attempts_before >= 0)
      AND (manual_retry_count_after IS NULL OR manual_retry_count_after BETWEEN 0 AND 3))
);

CREATE INDEX IF NOT EXISTS provider_operation_admin_audit_operation_idx
  ON provider_operation_admin_audit (operation_id, created_at DESC);

CREATE INDEX IF NOT EXISTS provider_operation_admin_audit_actor_idx
  ON provider_operation_admin_audit (actor_principal_id, created_at DESC);
