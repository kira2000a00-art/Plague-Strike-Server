-- Durable idempotency records for allocation-worker failure outcomes.
-- A worker may lose the COMMIT acknowledgement after the lease is released.
CREATE TABLE IF NOT EXISTS matchmaking_match_allocation_failures (
  match_id UUID NOT NULL REFERENCES matchmaking_matches(match_id) ON DELETE RESTRICT,
  lease_token UUID NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('retry_scheduled', 'failed')),
  error_code TEXT NOT NULL CHECK (error_code ~ '^[a-z0-9_]{1,64}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (match_id, lease_token)
);

CREATE INDEX IF NOT EXISTS matchmaking_match_allocation_failures_created_idx
  ON matchmaking_match_allocation_failures (created_at);

-- Supports the completion fence against the exact live server process generation.
CREATE INDEX IF NOT EXISTS match_allocations_active_match_server_generation_idx
  ON match_allocations (match_id, server_instance_id, server_process_generation)
  WHERE status = 'allocated';
