-- Community Agent generation fencing, command delivery binding, and abuse controls.
-- The current generation on community_servers remains authoritative; this table
-- retains generation history so stale Agent processes can be diagnosed safely.

CREATE TABLE IF NOT EXISTS community_agent_process_generations (
  community_server_id UUID NOT NULL REFERENCES community_servers(community_server_id) ON DELETE RESTRICT,
  process_generation UUID NOT NULL,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  last_sequence BIGINT NOT NULL CHECK (last_sequence >= 0),
  retired_at TIMESTAMPTZ,
  PRIMARY KEY (community_server_id, process_generation),
  CHECK (retired_at IS NULL OR retired_at >= first_seen_at)
);

CREATE INDEX IF NOT EXISTS community_agent_process_generations_history_idx
  ON community_agent_process_generations (community_server_id, first_seen_at DESC);

ALTER TABLE community_server_commands
  ADD COLUMN IF NOT EXISTS delivered_process_generation UUID,
  ADD COLUMN IF NOT EXISTS acknowledged_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_transition_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS community_server_commands_generation_idx
  ON community_server_commands (community_server_id, delivered_process_generation, status)
  WHERE delivered_process_generation IS NOT NULL;

CREATE TABLE IF NOT EXISTS community_agent_rate_limit_buckets (
  scope_type TEXT NOT NULL CHECK (scope_type IN ('account', 'client', 'credential')),
  scope_hash CHAR(64) NOT NULL CHECK (scope_hash ~ '^[0-9a-f]{64}$'),
  action TEXT NOT NULL CHECK (action IN ('pairing_create', 'pairing_redeem', 'heartbeat', 'poll', 'ack', 'result')),
  window_started_at TIMESTAMPTZ NOT NULL,
  request_count INTEGER NOT NULL CHECK (request_count > 0),
  PRIMARY KEY (scope_type, scope_hash, action, window_started_at)
);

CREATE INDEX IF NOT EXISTS community_agent_rate_limit_expiry_idx
  ON community_agent_rate_limit_buckets (window_started_at);

CREATE INDEX IF NOT EXISTS community_agent_pairing_owner_idx
  ON community_agent_pairing_challenges (account_id, created_at DESC)
  WHERE consumed_at IS NULL AND revoked_at IS NULL;
