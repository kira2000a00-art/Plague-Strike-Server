-- Community VPS Agent control plane, isolated from official matchmaking server credentials.
-- Pairing challenges and Agent credentials are stored as digests only.
CREATE TABLE IF NOT EXISTS community_agent_pairing_challenges (
  challenge_id UUID PRIMARY KEY,
  code_digest BYTEA NOT NULL UNIQUE CHECK (octet_length(code_digest) = 32),
  account_id TEXT NOT NULL,
  server_label TEXT NOT NULL CHECK (length(server_label) BETWEEN 1 AND 80),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  CHECK (expires_at > created_at),
  CHECK (consumed_at IS NULL OR consumed_at >= created_at),
  CHECK (revoked_at IS NULL OR revoked_at >= created_at)
);
CREATE INDEX IF NOT EXISTS community_agent_pairing_expiry_idx
  ON community_agent_pairing_challenges (expires_at)
  WHERE consumed_at IS NULL AND revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS community_servers (
  community_server_id UUID PRIMARY KEY,
  owner_account_id TEXT NOT NULL,
  display_name TEXT NOT NULL CHECK (length(display_name) BETWEEN 1 AND 80),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  revoked_at TIMESTAMPTZ,
  last_seen_at TIMESTAMPTZ,
  agent_version TEXT CHECK (agent_version IS NULL OR length(agent_version) <= 64),
  protocol_version SMALLINT NOT NULL DEFAULT 1 CHECK (protocol_version = 1),
  process_generation UUID,
  heartbeat_sequence BIGINT NOT NULL DEFAULT -1 CHECK (heartbeat_sequence >= -1),
  server_process_state TEXT NOT NULL DEFAULT 'unknown'
    CHECK (server_process_state IN ('stopped','starting','running','stopping','failed','unknown')),
  server_build TEXT CHECK (server_build IS NULL OR length(server_build) <= 64),
  current_map TEXT CHECK (current_map IS NULL OR length(current_map) <= 96),
  current_mode TEXT CHECK (current_mode IS NULL OR length(current_mode) <= 48),
  player_count INTEGER CHECK (player_count IS NULL OR player_count BETWEEN 0 AND 512),
  cpu_percent NUMERIC(5,2) CHECK (cpu_percent IS NULL OR cpu_percent BETWEEN 0 AND 100),
  memory_bytes BIGINT CHECK (memory_bytes IS NULL OR memory_bytes >= 0),
  disk_free_bytes BIGINT CHECK (disk_free_bytes IS NULL OR disk_free_bytes >= 0)
);
CREATE INDEX IF NOT EXISTS community_servers_owner_idx
  ON community_servers (owner_account_id, created_at DESC);

CREATE TABLE IF NOT EXISTS community_agent_credentials (
  credential_id UUID PRIMARY KEY,
  community_server_id UUID NOT NULL REFERENCES community_servers(community_server_id) ON DELETE RESTRICT,
  token_digest BYTEA NOT NULL UNIQUE CHECK (octet_length(token_digest) = 32),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  last_used_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  CONSTRAINT community_agent_credentials_one_active_per_server
    UNIQUE (community_server_id, revoked_at)
);
CREATE INDEX IF NOT EXISTS community_agent_credentials_active_server_idx
  ON community_agent_credentials (community_server_id)
  WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS community_server_commands (
  command_id UUID PRIMARY KEY,
  community_server_id UUID NOT NULL REFERENCES community_servers(community_server_id) ON DELETE RESTRICT,
  actor_account_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 128),
  operation TEXT NOT NULL CHECK (operation IN ('server.start','server.stop','server.restart','server.update','server.status.refresh')),
  parameters JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(parameters) = 'object'),
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','delivered','accepted','running','succeeded','failed','rejected','expired','cancelled')),
  result_code TEXT CHECK (result_code IS NULL OR result_code ~ '^[a-z0-9_]{1,64}$'),
  safe_message TEXT CHECK (safe_message IS NULL OR length(safe_message) <= 1000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  expires_at TIMESTAMPTZ NOT NULL,
  delivered_at TIMESTAMPTZ,
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  UNIQUE (community_server_id, idempotency_key),
  CHECK (expires_at > created_at)
);
CREATE INDEX IF NOT EXISTS community_server_commands_poll_idx
  ON community_server_commands (community_server_id, created_at)
  WHERE status = 'queued';
CREATE UNIQUE INDEX IF NOT EXISTS community_server_one_active_lifecycle_command_idx
  ON community_server_commands (community_server_id)
  WHERE status IN ('delivered','accepted','running')
    AND operation IN ('server.start','server.stop','server.restart','server.update');

CREATE TABLE IF NOT EXISTS community_server_audit_events (
  event_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  community_server_id UUID NOT NULL REFERENCES community_servers(community_server_id) ON DELETE RESTRICT,
  actor_account_id TEXT,
  event_type TEXT NOT NULL CHECK (event_type ~ '^[a-z][a-z0-9_.]{1,63}$'),
  command_id UUID REFERENCES community_server_commands(command_id) ON DELETE RESTRICT,
  outcome_code TEXT CHECK (outcome_code IS NULL OR outcome_code ~ '^[a-z0-9_]{1,64}$'),
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS community_server_audit_time_idx
  ON community_server_audit_events (community_server_id, occurred_at DESC);
