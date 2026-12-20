-- Cover every branch of the bounded stale-server maintenance query.
-- Replace the older heartbeat index whose predicate omitted draining/unhealthy rows.
DROP INDEX IF EXISTS server_instances_heartbeat_expiry_idx;

CREATE INDEX server_instances_heartbeat_expiry_idx
  ON server_instances (last_heartbeat_at)
  WHERE status IN ('starting', 'ready', 'allocated', 'in_match', 'draining', 'unhealthy');

CREATE INDEX IF NOT EXISTS server_instances_provisioning_expiry_idx
  ON server_instances (created_at)
  WHERE status = 'provisioning';
