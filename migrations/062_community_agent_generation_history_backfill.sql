-- Preserve the current Agent process generation when upgrading databases that
-- received heartbeats after migration 055 but before generation history existed.
-- Existing history rows are retained because they contain more precise observations.
INSERT INTO community_agent_process_generations (
  community_server_id,
  process_generation,
  first_seen_at,
  last_seen_at,
  last_sequence
)
SELECT
  server.community_server_id,
  server.process_generation,
  COALESCE(server.last_seen_at, server.created_at),
  COALESCE(server.last_seen_at, server.created_at),
  GREATEST(server.heartbeat_sequence, 0)
FROM community_servers AS server
WHERE server.process_generation IS NOT NULL
ON CONFLICT (community_server_id, process_generation) DO NOTHING;
