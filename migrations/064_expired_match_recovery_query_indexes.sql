-- Keep the bounded expired-match recovery checks indexed as the tables grow.
CREATE INDEX matchmaking_matches_active_server_idx
  ON matchmaking_matches (server_instance_id)
  WHERE status IN ('allocated', 'in_progress');

CREATE INDEX match_allocations_match_recovery_idx
  ON match_allocations (match_id)
  WHERE status = 'allocated';
