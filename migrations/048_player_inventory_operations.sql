-- Durable idempotency ledger for trusted inventory grants and revocations.
-- The operation row, ownership mutation and audit event are committed atomically.
CREATE TABLE IF NOT EXISTS player_inventory_operations (
  operation_id UUID PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE CHECK (
    length(btrim(idempotency_key)) BETWEEN 1 AND 200
  ),
  operation_type TEXT NOT NULL CHECK (operation_type IN ('grant', 'revoke')),
  request_payload JSONB NOT NULL CHECK (
    jsonb_typeof(request_payload) = 'object'
    AND COALESCE(request_payload->>'operationType' = operation_type, FALSE)
  ),
  result_item_instance_id UUID NOT NULL
    REFERENCES player_inventory_items (item_instance_id)
    ON UPDATE RESTRICT ON DELETE RESTRICT
    DEFERRABLE INITIALLY DEFERRED,
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('system', 'admin', 'provider')),
  actor_id TEXT CHECK (actor_id IS NULL OR length(actor_id) BETWEEN 1 AND 128),
  reason_code TEXT NOT NULL CHECK (reason_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS player_inventory_operations_result_idx
  ON player_inventory_operations (result_item_instance_id, created_at DESC);

COMMENT ON TABLE player_inventory_operations IS
  'Trusted inventory command idempotency ledger. A committed row represents a completed atomic operation; request_payload prevents key reuse with different input.';
COMMENT ON COLUMN player_inventory_operations.request_payload IS
  'Canonical immutable command payload compared as JSONB on retries; never contains credentials or client-supplied ownership evidence.';
