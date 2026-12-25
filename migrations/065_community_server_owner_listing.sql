-- Owner-scoped Community Server Manager listing.
-- This migration follows the integration branch's existing 001-064 sequence.
-- Servers remain private by default; listing metadata is owner-visible regardless of public visibility.
ALTER TABLE community_servers
  ADD COLUMN IF NOT EXISTS public_address TEXT,
  ADD COLUMN IF NOT EXISTS game_port INTEGER,
  ADD COLUMN IF NOT EXISTS query_port INTEGER,
  ADD COLUMN IF NOT EXISTS max_players INTEGER,
  ADD COLUMN IF NOT EXISTS region TEXT NOT NULL DEFAULT 'unknown',
  ADD COLUMN IF NOT EXISTS password_protected BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS tags TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN IF NOT EXISTS is_listed BOOLEAN NOT NULL DEFAULT FALSE;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'community_servers_public_address_check') THEN
    ALTER TABLE community_servers ADD CONSTRAINT community_servers_public_address_check
      CHECK (public_address IS NULL OR (
        length(public_address) BETWEEN 1 AND 253 AND
        public_address !~ '[[:space:][:cntrl:]]'
      ));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'community_servers_game_port_check') THEN
    ALTER TABLE community_servers ADD CONSTRAINT community_servers_game_port_check
      CHECK (game_port IS NULL OR game_port BETWEEN 1 AND 65535);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'community_servers_query_port_check') THEN
    ALTER TABLE community_servers ADD CONSTRAINT community_servers_query_port_check
      CHECK (query_port IS NULL OR query_port BETWEEN 1 AND 65535);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'community_servers_max_players_check') THEN
    ALTER TABLE community_servers ADD CONSTRAINT community_servers_max_players_check
      CHECK (max_players IS NULL OR max_players BETWEEN 1 AND 512);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'community_servers_region_check') THEN
    ALTER TABLE community_servers ADD CONSTRAINT community_servers_region_check
      CHECK (region IN ('europe','north_america','south_america','asia','oceania','middle_east','africa','unknown'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'community_servers_tags_check') THEN
    ALTER TABLE community_servers ADD CONSTRAINT community_servers_tags_check
      CHECK (cardinality(tags) <= 32 AND array_position(tags, NULL) IS NULL);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'community_servers_public_listing_required_fields_check') THEN
    ALTER TABLE community_servers ADD CONSTRAINT community_servers_public_listing_required_fields_check
      CHECK (NOT is_listed OR (public_address IS NOT NULL AND game_port IS NOT NULL AND max_players IS NOT NULL));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS community_servers_public_listing_idx
  ON community_servers (last_seen_at DESC)
  WHERE is_listed = TRUE AND revoked_at IS NULL AND server_process_state = 'running';

-- The owner-list route has a dedicated account-scoped rate-limit bucket.
ALTER TABLE community_agent_rate_limit_buckets
  DROP CONSTRAINT IF EXISTS community_agent_rate_limit_buckets_action_check;
ALTER TABLE community_agent_rate_limit_buckets
  ADD CONSTRAINT community_agent_rate_limit_buckets_action_check
  CHECK (action IN ('pairing_create', 'pairing_redeem', 'heartbeat', 'poll', 'ack', 'result', 'owner_list', 'owner_update'));

COMMENT ON COLUMN community_servers.is_listed IS
  'Owner-controlled public directory visibility; defaults to hidden.';
COMMENT ON COLUMN community_servers.public_address IS
  'Owner-configured public endpoint; never sourced from untrusted Agent heartbeat data.';
