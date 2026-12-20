-- Keep at most one lifecycle command queued or in flight per community server.
-- Older deployments may already contain multiple queued lifecycle commands; retain the
-- in-flight command if present, otherwise retain the oldest queued command, and audit
-- every superseded queued command before installing the stronger uniqueness fence.
WITH ranked AS (
  SELECT command_id, community_server_id, status,
         row_number() OVER (
           PARTITION BY community_server_id
           ORDER BY
             CASE WHEN status IN ('delivered','accepted','running','executing','execution_indeterminate') THEN 0 ELSE 1 END,
             created_at ASC,
             command_id ASC
         ) AS position
  FROM community_server_commands
  WHERE status IN ('queued','delivered','accepted','running','executing','execution_indeterminate')
    AND operation IN ('server.start','server.stop','server.restart','server.update')
),
superseded AS (
  UPDATE community_server_commands AS command
  SET status = 'expired',
      result_code = 'command_superseded',
      safe_message = 'A different lifecycle command was already queued or in flight; this command was superseded during queue safety migration.',
      completed_at = clock_timestamp(),
      last_transition_at = clock_timestamp()
  FROM ranked
  WHERE command.command_id = ranked.command_id
    AND ranked.status = 'queued'
    AND ranked.position > 1
  RETURNING command.community_server_id, command.command_id, command.result_code
)
INSERT INTO community_server_audit_events
  (community_server_id, event_type, command_id, outcome_code)
SELECT community_server_id, 'command.superseded_queue_safety_migration', command_id, result_code
FROM superseded;

DROP INDEX IF EXISTS community_server_one_active_lifecycle_command_idx;

CREATE UNIQUE INDEX community_server_one_active_lifecycle_command_idx
  ON community_server_commands (community_server_id)
  WHERE status IN ('queued','delivered','accepted','running','executing','execution_indeterminate')
    AND operation IN ('server.start','server.stop','server.restart','server.update');
