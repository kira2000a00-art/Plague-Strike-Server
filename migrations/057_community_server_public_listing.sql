-- Public listing metadata for enrolled community servers.
-- Servers remain hidden until an authenticated Agent explicitly enables listing.
ALTER TABLE community_servers
  ADD COLUMN IF NOT EXISTS public_address TEXT,
  ADD COLUMN IF NOT EXISTS game_port INTEGER,
  ADD COLUMN IF NOT EXISTS query_port INTEGER,
  ADD COLUMN IF NOT EXISTS max_players INTEGER,
  ADD COLUMN IF NOT EXISTS region TEXT NOT NULL DEFAULT 'unknown',
  ADD COLUMN IF NOT EXISTS password_protected BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS tags TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN IF NOT EXISTS is_listed BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE community_servers
  ADD CONSTRAINT community_servers_public_address_check
    CHECK (public_address IS NULL OR (
      length(public_address) BETWEEN 1 AND 253 AND
      public_address !~ '[[:space:][:cntrl:]]'
    )),
  ADD CONSTRAINT community_servers_game_port_check
    CHECK (game_port IS NULL OR game_port BETWEEN 1 AND 65535),
  ADD CONSTRAINT community_servers_query_port_check
    CHECK (query_port IS NULL OR query_port BETWEEN 1 AND 65535),
  ADD CONSTRAINT community_servers_max_players_check
    CHECK (max_players IS NULL OR max_players BETWEEN 1 AND 512),
  ADD CONSTRAINT community_servers_region_check
    CHECK (region IN ('europe','north_america','south_america','asia','oceania','middle_east','africa','unknown')),
  ADD CONSTRAINT community_servers_tags_check
    CHECK (cardinality(tags) <= 32 AND array_position(tags, NULL) IS NULL);

CREATE INDEX IF NOT EXISTS community_servers_public_listing_idx
  ON community_servers (last_seen_at DESC)
  WHERE is_listed = TRUE AND revoked_at IS NULL AND server_process_state = 'running';

COMMENT ON COLUMN community_servers.is_listed IS
  'Owner-controlled public directory visibility; defaults to hidden.';
COMMENT ON COLUMN community_servers.public_address IS
  'Public IPv4, IPv6, or DNS hostname advertised by the enrolled community Agent.';

-- Shared last-known-good snapshot so multiple API instances serve one directory view.
CREATE TABLE IF NOT EXISTS community_directory_snapshots (
  snapshot_id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (snapshot_id = 1),
  snapshot JSONB NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
