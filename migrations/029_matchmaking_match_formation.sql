-- Durable formed matches and retryable handoff to the existing atomic server allocator.
CREATE TABLE IF NOT EXISTS matchmaking_matches (
  match_id UUID PRIMARY KEY,
  playlist TEXT NOT NULL CHECK (playlist = 'mutation-wars'),
  region TEXT NOT NULL CHECK (region IN (
    'europe', 'north_america', 'south_america', 'asia',
    'oceania', 'middle_east', 'africa'
  )),
  build_id TEXT NOT NULL CHECK (build_id ~ '^[A-Za-z0-9._+-]{1,128}$'),
  status TEXT NOT NULL DEFAULT 'allocation_pending'
    CHECK (status IN ('allocation_pending', 'allocated', 'failed')),
  allocation_expires_at TIMESTAMPTZ NOT NULL,
  server_instance_id UUID REFERENCES server_instances(server_instance_id) ON DELETE RESTRICT,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  worker_id UUID,
  lease_token UUID,
  locked_until TIMESTAMPTZ,
  last_error_code TEXT CHECK (last_error_code IS NULL OR last_error_code ~ '^[a-z0-9_]{1,64}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  allocated_at TIMESTAMPTZ,
  CONSTRAINT matchmaking_matches_lease_consistency CHECK (
    (worker_id IS NULL AND lease_token IS NULL AND locked_until IS NULL)
    OR (worker_id IS NOT NULL AND lease_token IS NOT NULL AND locked_until IS NOT NULL)
  ),
  CONSTRAINT matchmaking_matches_state_consistency CHECK (
    (status = 'allocated' AND server_instance_id IS NOT NULL AND allocated_at IS NOT NULL)
    OR (status <> 'allocated' AND server_instance_id IS NULL AND allocated_at IS NULL)
  )
);

CREATE TABLE IF NOT EXISTS matchmaking_match_players (
  match_id UUID NOT NULL REFERENCES matchmaking_matches(match_id) ON DELETE RESTRICT,
  ticket_id UUID NOT NULL UNIQUE REFERENCES matchmaking_tickets(ticket_id) ON DELETE RESTRICT,
  account_id TEXT NOT NULL,
  allocation_request_id TEXT NOT NULL UNIQUE,
  team SMALLINT NOT NULL CHECK (team IN (0, 1)),
  team_slot SMALLINT NOT NULL CHECK (team_slot BETWEEN 0 AND 4),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (match_id, account_id),
  UNIQUE (match_id, team, team_slot)
);

CREATE INDEX IF NOT EXISTS matchmaking_matches_claim_idx
  ON matchmaking_matches (available_at, created_at)
  WHERE status = 'allocation_pending';

CREATE INDEX IF NOT EXISTS matchmaking_match_players_match_idx
  ON matchmaking_match_players (match_id, team, team_slot);
