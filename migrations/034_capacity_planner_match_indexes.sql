-- Keep capacity-planner anti-joins and regional demand counts index-backed
-- as matchmaking history grows.
CREATE INDEX IF NOT EXISTS matchmaking_matches_active_server_idx
  ON matchmaking_matches (server_instance_id)
  WHERE status IN ('allocated', 'in_progress');

CREATE INDEX IF NOT EXISTS matchmaking_matches_capacity_demand_idx
  ON matchmaking_matches (region, build_id, allocation_expires_at)
  WHERE status = 'allocation_pending';
