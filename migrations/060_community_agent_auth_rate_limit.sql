-- Rate-limit syntactically valid Agent credentials by trusted client identity
-- before the credential digest lookup reaches PostgreSQL.
ALTER TABLE community_agent_rate_limit_buckets
  DROP CONSTRAINT IF EXISTS community_agent_rate_limit_buckets_action_check;

ALTER TABLE community_agent_rate_limit_buckets
  ADD CONSTRAINT community_agent_rate_limit_buckets_action_check
  CHECK (action IN (
    'agent_auth',
    'pairing_create',
    'pairing_redeem',
    'heartbeat',
    'poll',
    'ack',
    'result',
    'owner_command',
    'owner_credential',
    'owner_list',
    'owner_command_status'
  ));
