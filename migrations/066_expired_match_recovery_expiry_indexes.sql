-- Index both expiry paths used by the bounded expired-match recovery scan.
-- The expiry timestamp is the leading key so PostgreSQL can seek to expired rows;
-- recovery_scan_id remains available for cursor filtering and deterministic ordering.
DROP INDEX IF EXISTS matchmaking_matches_active_lease_idx;

CREATE INDEX matchmaking_matches_expired_in_progress_scan_idx
  ON matchmaking_matches (lease_expires_at, recovery_scan_id)
  WHERE status = 'in_progress';

CREATE INDEX matchmaking_matches_expired_allocated_scan_idx
  ON matchmaking_matches (allocation_expires_at, recovery_scan_id)
  WHERE status = 'allocated';
