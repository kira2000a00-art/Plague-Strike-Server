-- Trusted match completion, immutable outcome persistence and atomic allocation release.
ALTER TABLE matchmaking_matches
  DROP CONSTRAINT IF EXISTS matchmaking_matches_status_check,
  DROP CONSTRAINT IF EXISTS matchmaking_matches_state_consistency;

ALTER TABLE matchmaking_matches
  ADD CONSTRAINT matchmaking_matches_status_check
    CHECK (status IN ('allocation_pending', 'allocated', 'in_progress', 'completed', 'failed')),
  ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ,
  DROP CONSTRAINT IF EXISTS matchmaking_matches_last_lifecycle_event_check,
  ADD CONSTRAINT matchmaking_matches_last_lifecycle_event_check
    CHECK (last_lifecycle_event IS NULL OR last_lifecycle_event IN ('started', 'renew', 'completed')),
  ADD CONSTRAINT matchmaking_matches_state_consistency CHECK (
    (status = 'allocated' AND server_instance_id IS NOT NULL AND allocated_at IS NOT NULL
      AND started_at IS NULL AND completed_at IS NULL AND lease_expires_at IS NULL)
    OR
    (status = 'in_progress' AND server_instance_id IS NOT NULL AND allocated_at IS NOT NULL
      AND started_at IS NOT NULL AND completed_at IS NULL AND lease_expires_at IS NOT NULL)
    OR
    (status = 'completed' AND server_instance_id IS NOT NULL AND allocated_at IS NOT NULL
      AND started_at IS NOT NULL AND completed_at IS NOT NULL AND lease_expires_at IS NULL)
    OR
    (status IN ('allocation_pending', 'failed') AND server_instance_id IS NULL
      AND allocated_at IS NULL AND started_at IS NULL AND completed_at IS NULL AND lease_expires_at IS NULL)
  );

ALTER TABLE match_allocations
  DROP CONSTRAINT IF EXISTS match_allocations_status_check,
  ADD CONSTRAINT match_allocations_status_check
    CHECK (status IN ('allocated', 'expired', 'cancelled', 'released'));

CREATE TABLE IF NOT EXISTS matchmaking_match_results (
  match_id UUID PRIMARY KEY REFERENCES matchmaking_matches(match_id) ON DELETE RESTRICT,
  server_instance_id UUID NOT NULL REFERENCES server_instances(server_instance_id) ON DELETE RESTRICT,
  server_process_generation BIGINT NOT NULL CHECK (server_process_generation >= 1),
  outcome TEXT NOT NULL CHECK (outcome IN ('team_0_win', 'team_1_win', 'draw', 'no_contest')),
  lifecycle_sequence BIGINT NOT NULL CHECK (lifecycle_sequence >= 0),
  completed_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS matchmaking_match_results_server_idx
  ON matchmaking_match_results (server_instance_id, completed_at DESC);
