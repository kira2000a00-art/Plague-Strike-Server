-- Reproducible benchmark for the actual expired-match recovery candidate scan.
-- Run only against a disposable PostgreSQL database:
--   psql "$DATABASE_URL" --no-psqlrc --set ON_ERROR_STOP=1 --file=scripts/benchmark-expired-match-recovery-scan.sql
-- Mirrors migration 032's recovery_scan_id identity and partial candidate index,
-- and the SELECT/MAX query shapes in PostgresExpiredMatchLeaseRecoveryStore.
-- This does not execute per-match recovery transactions or claim the global cursor lock.

\echo 'Preparing 500,000 deterministic synthetic recovery-scan rows'
BEGIN;

CREATE TEMP TABLE benchmark_recovery_matches (
  recovery_scan_id BIGINT GENERATED ALWAYS AS IDENTITY,
  match_id UUID NOT NULL,
  status TEXT NOT NULL,
  server_instance_id UUID,
  lease_expires_at TIMESTAMPTZ,
  allocation_expires_at TIMESTAMPTZ
) ON COMMIT DROP;

INSERT INTO benchmark_recovery_matches
  (match_id, status, server_instance_id, lease_expires_at, allocation_expires_at)
SELECT
  md5(value::text)::uuid,
  CASE
    WHEN value % 50 = 0 THEN 'in_progress'
    WHEN value % 50 = 1 THEN 'allocated'
    ELSE 'failed'
  END,
  CASE
    WHEN value % 50 IN (0, 1) THEN md5(('server-' || value::text))::uuid
    ELSE NULL
  END,
  CASE
    WHEN value % 50 = 0 AND value % 5000 = 0
      THEN clock_timestamp() - interval '1 hour'
    WHEN value % 50 = 0
      THEN clock_timestamp() + interval '1 hour'
    ELSE NULL
  END,
  CASE
    WHEN value % 50 = 1 AND value % 5000 = 1
      THEN clock_timestamp() - interval '1 hour'
    WHEN value % 50 = 1
      THEN clock_timestamp() + interval '1 hour'
    ELSE NULL
  END
FROM generate_series(1, 500000) AS value;

-- Match migration 032's indexes.
CREATE UNIQUE INDEX benchmark_recovery_scan_id_uidx
  ON benchmark_recovery_matches (recovery_scan_id);
CREATE INDEX benchmark_recovery_scan_candidates_idx
  ON benchmark_recovery_matches (recovery_scan_id)
  WHERE status IN ('allocated', 'in_progress');
ANALYZE benchmark_recovery_matches;

\echo 'HIGH-WATER MARK QUERY PLAN (same MAX query used when a sweep wraps)'
EXPLAIN (ANALYZE, BUFFERS, SUMMARY, TIMING OFF)
SELECT COALESCE(MAX(recovery_scan_id), 0)::text AS max_scan_id
FROM benchmark_recovery_matches;

\echo 'RECOVERY CANDIDATE PAGE PLAN (first page, limit 100)'
EXPLAIN (ANALYZE, BUFFERS, SUMMARY, TIMING OFF)
SELECT match_id, server_instance_id, recovery_scan_id
FROM benchmark_recovery_matches
WHERE recovery_scan_id > 0
  AND recovery_scan_id <= 500000
  AND (
    (status = 'in_progress' AND lease_expires_at <= clock_timestamp())
    OR
    (status = 'allocated' AND allocation_expires_at <= clock_timestamp())
  )
ORDER BY recovery_scan_id
LIMIT 100;

\echo 'RECOVERY CANDIDATE PAGE PLAN (middle of sweep, limit 100)'
EXPLAIN (ANALYZE, BUFFERS, SUMMARY, TIMING OFF)
SELECT match_id, server_instance_id, recovery_scan_id
FROM benchmark_recovery_matches
WHERE recovery_scan_id > 250000
  AND recovery_scan_id <= 500000
  AND (
    (status = 'in_progress' AND lease_expires_at <= clock_timestamp())
    OR
    (status = 'allocated' AND allocation_expires_at <= clock_timestamp())
  )
ORDER BY recovery_scan_id
LIMIT 100;

\\echo 'EMPTY RECOVERY QUEUE PLAN (all active rows are unexpired)'
UPDATE benchmark_recovery_matches
SET lease_expires_at = clock_timestamp() + interval '1 hour'
WHERE status = 'in_progress';
UPDATE benchmark_recovery_matches
SET allocation_expires_at = clock_timestamp() + interval '1 hour'
WHERE status = 'allocated';

EXPLAIN (ANALYZE, BUFFERS, SUMMARY, TIMING OFF)
SELECT match_id, server_instance_id, recovery_scan_id
FROM benchmark_recovery_matches
WHERE recovery_scan_id > 0
  AND recovery_scan_id <= 500000
  AND (
    (status = 'in_progress' AND lease_expires_at <= clock_timestamp())
    OR
    (status = 'allocated' AND allocation_expires_at <= clock_timestamp())
  )
ORDER BY recovery_scan_id
LIMIT 100;

ROLLBACK;
