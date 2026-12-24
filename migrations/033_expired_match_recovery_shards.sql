-- Durable ownership and independent scan positions for expired-match recovery workers.
-- Sixteen fixed shards keep ownership and cursor state bounded; changing this
-- count requires a separately designed data migration.
ALTER TABLE matchmaking_matches
  ADD COLUMN recovery_shard_id SMALLINT
  GENERATED ALWAYS AS (
    ((hashtextextended(match_id::text, 0) & 9223372036854775807) % 16)::smallint
  ) STORED;

CREATE INDEX matchmaking_matches_recovery_shard_scan_idx
  ON matchmaking_matches (recovery_shard_id, recovery_scan_id)
  WHERE status IN ('allocated', 'in_progress');

CREATE TABLE expired_match_recovery_shard_ownership (
  shard_id SMALLINT PRIMARY KEY CHECK (shard_id >= 0 AND shard_id < 16),
  owner_id UUID,
  ownership_epoch BIGINT NOT NULL DEFAULT 0 CHECK (ownership_epoch >= 0),
  lease_expires_at TIMESTAMPTZ NOT NULL DEFAULT '-infinity'::timestamptz,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

INSERT INTO expired_match_recovery_shard_ownership (shard_id)
SELECT generate_series(0, 15);

CREATE TABLE expired_match_recovery_shard_cursor (
  shard_id SMALLINT PRIMARY KEY
    REFERENCES expired_match_recovery_shard_ownership (shard_id),
  last_scan_id BIGINT NOT NULL DEFAULT 0 CHECK (last_scan_id >= 0),
  scan_ceiling_id BIGINT NOT NULL DEFAULT 0 CHECK (scan_ceiling_id >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

INSERT INTO expired_match_recovery_shard_cursor (shard_id)
SELECT generate_series(0, 15);
