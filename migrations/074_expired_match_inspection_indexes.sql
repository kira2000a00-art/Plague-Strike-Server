-- Support bounded inspection of expired in-progress leases and allocated admission windows.
-- The leading expiry column supports range filtering and ordered top-N scans;
-- match_id provides deterministic ordering for equal expiry timestamps.
DROP INDEX IF EXISTS matchmaking_matches_active_lease_idx;

CREATE INDEX matchmaking_matches_active_lease_inspection_idx
  ON matchmaking_matches (lease_expires_at, match_id)
  WHERE status = 'in_progress';

CREATE INDEX matchmaking_matches_allocated_expiry_inspection_idx
  ON matchmaking_matches (allocation_expires_at, match_id)
  WHERE status = 'allocated';
