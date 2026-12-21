-- Reproducible, disposable benchmark for the bounded expired-match inspection query.
-- Run only against a disposable PostgreSQL database:
--   psql "$DATABASE_URL" --no-psqlrc --set ON_ERROR_STOP=1 -f scripts/benchmark-expired-match-inspection.sql
-- This measures the legacy query/index shape against the migration-066 query/index shape.
-- It does not benchmark the recovery worker's recovery_scan_id candidate scan.

\echo 'Preparing 500,000 deterministic synthetic match rows in a temporary table'
BEGIN;

CREATE TEMP TABLE benchmark_matchmaking_matches (
  match_id UUID PRIMARY KEY,
  status TEXT NOT NULL,
  lease_expires_at TIMESTAMPTZ,
  allocation_expires_at TIMESTAMPTZ
) ON COMMIT DROP;

INSERT INTO benchmark_matchmaking_matches (match_id, status, lease_expires_at, allocation_expires_at)
SELECT
  md5(value::text)::uuid,
  CASE
    WHEN value % 50 = 0 THEN 'in_progress'
    WHEN value % 50 = 1 THEN 'allocated'
    ELSE 'failed'
  END,
  CASE
    WHEN value % 50 = 0 AND (value / 50) % 10 = 0
      THEN clock_timestamp() - interval '1 hour'
    WHEN value % 50 = 0
      THEN clock_timestamp() + interval '1 hour'
    ELSE NULL
  END,
  CASE
    WHEN value % 50 = 1 AND (value / 50) % 10 = 0
      THEN clock_timestamp() - interval '1 hour'
    WHEN value % 50 = 1
      THEN clock_timestamp() + interval '1 hour'
    ELSE NULL
  END
FROM generate_series(1, 500000) AS value;

-- Reproduce the pre-066 index available to the legacy inspection query.
CREATE INDEX benchmark_matches_active_lease_idx
  ON benchmark_matchmaking_matches (lease_expires_at)
  WHERE status = 'in_progress';
ANALYZE benchmark_matchmaking_matches;

\echo 'LEGACY QUERY PLAN (pre-066 active-lease index)'
EXPLAIN (ANALYZE, BUFFERS, SUMMARY, TIMING OFF)
SELECT COUNT(*)::text AS count
FROM (
  SELECT match_id
  FROM benchmark_matchmaking_matches
  WHERE (status = 'in_progress' AND lease_expires_at <= clock_timestamp())
     OR (status = 'allocated' AND allocation_expires_at <= clock_timestamp())
  ORDER BY COALESCE(lease_expires_at, allocation_expires_at), match_id
  LIMIT 1000
) AS expired;

DROP INDEX benchmark_matches_active_lease_idx;

-- Reproduce migration 066's two partial indexes.
CREATE INDEX benchmark_matches_active_lease_inspection_idx
  ON benchmark_matchmaking_matches (lease_expires_at, match_id)
  WHERE status = 'in_progress';
CREATE INDEX benchmark_matches_allocated_expiry_inspection_idx
  ON benchmark_matchmaking_matches (allocation_expires_at, match_id)
  WHERE status = 'allocated';
ANALYZE benchmark_matchmaking_matches;

\echo 'BOUNDED QUERY PLAN (migration-066 index shape)'
EXPLAIN (ANALYZE, BUFFERS, SUMMARY, TIMING OFF)
SELECT COUNT(*)::text AS count
FROM (
  SELECT match_id
  FROM (
    (SELECT match_id, lease_expires_at AS expires_at
     FROM benchmark_matchmaking_matches
     WHERE status = 'in_progress' AND lease_expires_at <= clock_timestamp()
     ORDER BY lease_expires_at, match_id
     LIMIT 1000)
    UNION ALL
    (SELECT match_id, allocation_expires_at AS expires_at
     FROM benchmark_matchmaking_matches
     WHERE status = 'allocated' AND allocation_expires_at <= clock_timestamp()
     ORDER BY allocation_expires_at, match_id
     LIMIT 1000)
  ) AS candidates
  ORDER BY expires_at, match_id
  LIMIT 1000
) AS expired;

ROLLBACK;
