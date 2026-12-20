-- Extend the Community Agent command lifecycle with an explicit execution boundary
-- and a retained ambiguous state. Existing rows keep their current status.
-- The application rollout must deploy the matching state-machine code before it
-- writes either new status.

ALTER TABLE community_server_commands
  DROP CONSTRAINT IF EXISTS community_server_commands_status_check;

ALTER TABLE community_server_commands
  ADD CONSTRAINT community_server_commands_status_check
  CHECK (status IN (
    'queued',
    'delivered',
    'accepted',
    'running',
    'executing',
    'execution_indeterminate',
    'succeeded',
    'failed',
    'rejected',
    'expired',
    'cancelled'
  ));

-- An executing or ambiguous lifecycle operation must continue to reserve the
-- per-server lifecycle slot. Never release this lock through ordinary expiry.
DROP INDEX IF EXISTS community_server_one_active_lifecycle_command_idx;

CREATE UNIQUE INDEX community_server_one_active_lifecycle_command_idx
  ON community_server_commands (community_server_id)
  WHERE status IN (
    'queued',
    'delivered',
    'accepted',
    'running',
    'executing',
    'execution_indeterminate'
  )
  AND operation IN ('server.start','server.stop','server.restart','server.update');
