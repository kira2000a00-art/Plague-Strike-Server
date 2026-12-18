-- Extend Community Agent rate limiting to authenticated owner command requests.
ALTER TABLE community_agent_rate_limit_buckets
  DROP CONSTRAINT IF EXISTS community_agent_rate_limit_buckets_action_check;

ALTER TABLE community_agent_rate_limit_buckets
  ADD CONSTRAINT community_agent_rate_limit_buckets_action_check
  CHECK (action IN ('pairing_create', 'pairing_redeem', 'heartbeat', 'poll', 'ack', 'result', 'owner_command'));
