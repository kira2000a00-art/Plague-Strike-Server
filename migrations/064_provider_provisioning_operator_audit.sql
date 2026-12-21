-- Append-only operator audit for provisioning dead-letter actions.
-- Deliberately no FK to provider_provisioning_operations: audit evidence survives
-- operational-row retention or cleanup.
CREATE TABLE IF NOT EXISTS provider_provisioning_operator_audit (
  audit_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  operation_id UUID NOT NULL,
  actor_principal_id TEXT NOT NULL CHECK (length(actor_principal_id) BETWEEN 1 AND 128),
  action TEXT NOT NULL CHECK (action = 'retry_dead_letter'),
  outcome TEXT NOT NULL CHECK (outcome IN ('requeued', 'not_found', 'not_dead_letter', 'server_unavailable')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS provider_provisioning_operator_audit_operation_idx
  ON provider_provisioning_operator_audit (operation_id, created_at DESC);

CREATE INDEX IF NOT EXISTS provider_provisioning_operator_audit_created_idx
  ON provider_provisioning_operator_audit (created_at DESC);
