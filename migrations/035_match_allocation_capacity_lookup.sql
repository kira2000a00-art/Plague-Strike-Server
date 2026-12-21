-- Support the capacity planner's correlated anti-join from pending matches
-- to still-active allocations. The partial predicate keeps terminal allocation
-- history out of this lookup index.
CREATE INDEX IF NOT EXISTS match_allocations_active_match_lookup_idx
  ON match_allocations (match_id, expires_at)
  WHERE status = 'allocated';

-- Keep the fleet-wide and regional capacity inventory counts index-backed.
CREATE INDEX IF NOT EXISTS server_instances_capacity_active_global_idx
  ON server_instances (server_instance_id)
  WHERE status <> 'terminated';

CREATE INDEX IF NOT EXISTS server_instances_capacity_active_region_idx
  ON server_instances (region, server_instance_id)
  WHERE status <> 'terminated';

-- Provisioning/starting instances are the warming inventory for a specific
-- region/build. max_players is included for the planner's capacity predicate.
CREATE INDEX IF NOT EXISTS server_instances_capacity_warming_idx
  ON server_instances (region, build_id) INCLUDE (max_players)
  WHERE status IN ('provisioning', 'starting');

-- Capacity planning counts durable provisioning intents globally and by
-- region/build. Keep the provider-resource anti-join columns in the index.
CREATE INDEX IF NOT EXISTS provider_provisioning_capacity_global_idx
  ON provider_provisioning_operations (provider_server_id)
  WHERE status IN ('pending', 'resource_created', 'registration_pending', 'dead_letter');

CREATE INDEX IF NOT EXISTS provider_provisioning_capacity_region_idx
  ON provider_provisioning_operations (region, build_id, provider_server_id)
  WHERE status IN ('pending', 'resource_created', 'registration_pending', 'dead_letter');
