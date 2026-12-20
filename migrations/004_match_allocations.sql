-- Authoritative matchmaking allocation state.
-- Writes are restricted to the trusted matchmaking backend.
CREATE TABLE IF NOT EXISTS match_allocations (
  allocation_request_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  match_id TEXT NOT NULL,
  server_instance_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'allocated'
    CHECK (status IN ('allocated', 'expired', 'cancelled')),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

-- An account may have at most one unexpired allocation in the allocated state.
-- Expired rows are transitioned to status='expired' before a new allocation is inserted.
CREATE UNIQUE INDEX IF NOT EXISTS match_allocations_one_active_per_account_uidx
  ON match_allocations (account_id)
  WHERE status = 'allocated';

CREATE INDEX IF NOT EXISTS match_allocations_expiry_idx
  ON match_allocations (expires_at)
  WHERE status = 'allocated';
