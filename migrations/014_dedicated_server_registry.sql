-- Official dedicated-server registry. Community browser records remain separate.
-- Only trusted backend/orchestration code may provision or change server instances.
CREATE TABLE IF NOT EXISTS server_instances (
  server_instance_id UUID PRIMARY KEY,
  provider_server_id TEXT NOT NULL UNIQUE
    CHECK (length(provider_server_id) BETWEEN 1 AND 256),
  region TEXT NOT NULL
    CHECK (region IN ('europe', 'north_america', 'south_america', 'asia', 'oceania', 'middle_east', 'africa')),
  build_id TEXT NOT NULL CHECK (length(build_id) BETWEEN 1 AND 128),
  game_port INTEGER NOT NULL CHECK (game_port BETWEEN 1 AND 65535),
  max_players INTEGER NOT NULL CHECK (max_players BETWEEN 1 AND 256),
  current_players INTEGER NOT NULL DEFAULT 0
    CHECK (current_players BETWEEN 0 AND max_players),
  status TEXT NOT NULL DEFAULT 'provisioning'
    CHECK (status IN (
      'provisioning', 'starting', 'ready', 'allocated', 'in_match',
      'draining', 'unhealthy', 'offline', 'terminated'
    )),
  heartbeat_sequence BIGINT NOT NULL DEFAULT -1 CHECK (heartbeat_sequence >= -1),
  last_heartbeat_at TIMESTAMPTZ,
  heartbeat_token_hash CHAR(64) NOT NULL UNIQUE
    CHECK (heartbeat_token_hash ~ '^[0-9a-f]{64}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS server_instances_allocator_candidates_idx
  ON server_instances (region, build_id, last_heartbeat_at)
  WHERE status = 'ready';

CREATE INDEX IF NOT EXISTS server_instances_heartbeat_expiry_idx
  ON server_instances (last_heartbeat_at)
  WHERE status IN ('starting', 'ready', 'allocated', 'in_match');
