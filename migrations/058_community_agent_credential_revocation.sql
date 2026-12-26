-- Add a dedicated rate-limit action for owner-initiated Agent credential revocation.
ALTER TABLE community_agent_rate_limit_buckets
  DROP CONSTRAINT IF EXISTS community_agent_rate_limit_buckets_action_check;

ALTER TABLE community_agent_rate_limit_buckets
  ADD CONSTRAINT community_agent_rate_limit_buckets_action_check
  CHECK (action IN (
    'pairing_create', 'pairing_redeem', 'command_create', 'credential_revoke',
    'heartbeat', 'poll', 'ack', 'result'
  ));
