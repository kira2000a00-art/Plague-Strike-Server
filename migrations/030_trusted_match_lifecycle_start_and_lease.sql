-- Trusted Dedicated Server match start and rolling allocation lease.
ALTER TABLE matchmaking_matches
  DROP CONSTRAINT IF EXISTS matchmaking_matches_status_check,
  DROP CONSTRAINT IF EXISTS matchmaking_matches_state_consistency;

ALTER TABLE matchmaking_matches
  ADD CONSTRAINT matchmaking_matches_status_check
    CHECK (status IN ('allocation_pending', 'allocated', 'in_progress', 'failed')),
  ADD COLUMN IF NOT EXISTS lifecycle_sequence BIGINT NOT NULL DEFAULT -1
    CHECK (lifecycle_sequence >= -1),
  ADD COLUMN IF NOT EXISTS last_lifecycle_event TEXT
    CHECK (last_lifecycle_event IS NULL OR last_lifecycle_event IN ('started', 'renew')),
  ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS lease_expires_at TIMESTAMPTZ,
  ADD CONSTRAINT matchmaking_matches_state_consistency CHECK (
    (status = 'allocated' AND server_instance_id IS NOT NULL AND allocated_at IS NOT NULL
      AND started_at IS NULL AND lease_expires_at IS NULL)
    OR
    (status = 'in_progress' AND server_instance_id IS NOT NULL AND allocated_at IS NOT NULL
      AND started_at IS NOT NULL AND lease_expires_at IS NOT NULL)
    OR
    (status IN ('allocation_pending', 'failed') AND server_instance_id IS NULL
      AND allocated_at IS NULL AND started_at IS NULL AND lease_expires_at IS NULL)
  );

CREATE INDEX IF NOT EXISTS matchmaking_matches_active_lease_idx
  ON matchmaking_matches (lease_expires_at)
  WHERE status = 'in_progress';
