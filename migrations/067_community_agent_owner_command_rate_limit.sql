-- Dedicated owner-command abuse control for the Community Agent API.
-- Kept after the current main migration head; must be renumbered during the
-- pending cross-branch migration reconciliation before integrating other stacks.
ALTER TABLE community_agent_rate_limit_buckets
  DROP CONSTRAINT IF EXISTS community_agent_rate_limit_buckets_action_check;

ALTER TABLE community_agent_rate_limit_buckets
  ADD CONSTRAINT community_agent_rate_limit_buckets_action_check
  CHECK (action IN (
    'pairing_create', 'pairing_redeem', 'heartbeat', 'poll', 'ack', 'result',
    'owner_command'
  ));
