-- Support bounded inspection of both expired in-progress leases and allocated admission windows.
-- The leading expiry column supports the range predicate and ordered top-N scan;
-- match_id provides deterministic ordering for equal expiry timestamps.
DROP INDEX IF EXISTS matchmaking_matches_active_lease_idx;

CREATE INDEX matchmaking_matches_active_lease_inspection_idx
  ON matchmaking_matches (lease_expires_at, match_id)
  WHERE status = 'in_progress';

CREATE INDEX matchmaking_matches_allocated_expiry_inspection_idx
  ON matchmaking_matches (allocation_expires_at, match_id)
  WHERE status = 'allocated';
