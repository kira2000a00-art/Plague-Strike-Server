-- Stable, monotonic scan positions prevent inconsistent old matches from monopolizing recovery batches.
ALTER TABLE matchmaking_matches
  ADD COLUMN recovery_scan_id BIGINT GENERATED ALWAYS AS IDENTITY;

CREATE UNIQUE INDEX matchmaking_matches_recovery_scan_id_uidx
  ON matchmaking_matches (recovery_scan_id);

CREATE INDEX matchmaking_matches_recovery_scan_candidates_idx
  ON matchmaking_matches (recovery_scan_id)
  WHERE status IN ('allocated', 'in_progress');

CREATE TABLE expired_match_recovery_cursor (
  singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
  last_scan_id BIGINT NOT NULL DEFAULT 0 CHECK (last_scan_id >= 0),
  scan_ceiling_id BIGINT NOT NULL DEFAULT 0 CHECK (scan_ceiling_id >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

INSERT INTO expired_match_recovery_cursor (singleton, last_scan_id)
VALUES (TRUE, 0);
