-- Support bounded inspection of expired allocated matches.
CREATE INDEX matchmaking_matches_allocated_expiry_idx
  ON matchmaking_matches (allocation_expires_at)
  WHERE status = 'allocated';
