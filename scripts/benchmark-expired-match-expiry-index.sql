-- Compare the current recovery-scan index with expiry-leading indexes.
-- The alternative uses statement_timestamp() as a stable per-statement cutoff
-- so PostgreSQL can form expiry index range conditions. Production currently
-- uses clock_timestamp(); adopting this query shape requires separate review.
-- Run only against a disposable PostgreSQL database; all data is temporary
-- and the transaction is rolled back.
\echo 'Preparing 500,000 synthetic recovery rows for index strategy comparison'
BEGIN;

CREATE TEMP TABLE benchmark_recovery_index_matches (
  recovery_scan_id BIGINT GENERATED ALWAYS AS IDENTITY,
  match_id UUID NOT NULL,
  status TEXT NOT NULL,
  server_instance_id UUID,
  lease_expires_at TIMESTAMPTZ,
  allocation_expires_at TIMESTAMPTZ
) ON COMMIT DROP;

INSERT INTO benchmark_recovery_index_matches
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

CREATE UNIQUE INDEX benchmark_recovery_index_scan_id_uidx
  ON benchmark_recovery_index_matches (recovery_scan_id);
CREATE INDEX benchmark_recovery_index_current_idx
  ON benchmark_recovery_index_matches (recovery_scan_id)
  WHERE status IN ('allocated', 'in_progress');
-- Match migration 030: this lease index already exists in the production schema.
CREATE INDEX benchmark_recovery_index_active_lease_idx
  ON benchmark_recovery_index_matches (lease_expires_at)
  WHERE status = 'in_progress';
ANALYZE benchmark_recovery_index_matches;

\echo 'BASELINE: current index, sparse expiry, first page'
EXPLAIN (ANALYZE, BUFFERS, SUMMARY, TIMING OFF)
SELECT match_id, server_instance_id, recovery_scan_id
FROM benchmark_recovery_index_matches
WHERE recovery_scan_id > 0
  AND recovery_scan_id <= 500000
  AND (
    (status = 'in_progress' AND lease_expires_at <= statement_timestamp())
    OR
    (status = 'allocated' AND allocation_expires_at <= statement_timestamp())
  )
ORDER BY recovery_scan_id
LIMIT 100;

\echo 'BASELINE: current index, empty queue'
UPDATE benchmark_recovery_index_matches
SET lease_expires_at = clock_timestamp() + interval '1 hour'
WHERE status = 'in_progress';
UPDATE benchmark_recovery_index_matches
SET allocation_expires_at = clock_timestamp() + interval '1 hour'
WHERE status = 'allocated';

EXPLAIN (ANALYZE, BUFFERS, SUMMARY, TIMING OFF)
SELECT match_id, server_instance_id, recovery_scan_id
FROM benchmark_recovery_index_matches
WHERE recovery_scan_id > 0
  AND recovery_scan_id <= 500000
  AND (
    (status = 'in_progress' AND lease_expires_at <= statement_timestamp())
    OR
    (status = 'allocated' AND allocation_expires_at <= statement_timestamp())
  )
ORDER BY recovery_scan_id
LIMIT 100;

-- Restore the same 1%-expired distribution before measuring the alternative.
UPDATE benchmark_recovery_index_matches
SET lease_expires_at = CASE
  WHEN recovery_scan_id % 5000 = 0
    THEN clock_timestamp() - interval '1 hour'
  ELSE clock_timestamp() + interval '1 hour'
END
WHERE status = 'in_progress';
UPDATE benchmark_recovery_index_matches
SET allocation_expires_at = CASE
  WHEN recovery_scan_id % 5000 = 1
    THEN clock_timestamp() - interval '1 hour'
  ELSE clock_timestamp() + interval '1 hour'
END
WHERE status = 'allocated';

-- Model replacing migration 030's single-column lease index with the
-- expiry-leading composite index, rather than silently retaining both.
DROP INDEX benchmark_recovery_index_active_lease_idx;
CREATE INDEX benchmark_recovery_index_in_progress_expiry_idx
  ON benchmark_recovery_index_matches (lease_expires_at, recovery_scan_id)
  WHERE status = 'in_progress';
CREATE INDEX benchmark_recovery_index_allocated_expiry_idx
  ON benchmark_recovery_index_matches (allocation_expires_at, recovery_scan_id)
  WHERE status = 'allocated';
ANALYZE benchmark_recovery_index_matches;

\echo 'ALTERNATIVE: expiry-leading indexes, sparse expiry, first page'
EXPLAIN (ANALYZE, BUFFERS, SUMMARY, TIMING OFF)
SELECT match_id, server_instance_id, recovery_scan_id
FROM (
  SELECT match_id, server_instance_id, recovery_scan_id
  FROM benchmark_recovery_index_matches
  WHERE status = 'in_progress'
    AND lease_expires_at <= statement_timestamp()
    AND recovery_scan_id > 0
    AND recovery_scan_id <= 500000
  UNION ALL
  SELECT match_id, server_instance_id, recovery_scan_id
  FROM benchmark_recovery_index_matches
  WHERE status = 'allocated'
    AND allocation_expires_at <= statement_timestamp()
    AND recovery_scan_id > 0
    AND recovery_scan_id <= 500000
) AS expired_candidates
ORDER BY recovery_scan_id
LIMIT 100;

\echo 'ALTERNATIVE: expiry-leading indexes, empty queue'
UPDATE benchmark_recovery_index_matches
SET lease_expires_at = clock_timestamp() + interval '1 hour'
WHERE status = 'in_progress';
UPDATE benchmark_recovery_index_matches
SET allocation_expires_at = clock_timestamp() + interval '1 hour'
WHERE status = 'allocated';

EXPLAIN (ANALYZE, BUFFERS, SUMMARY, TIMING OFF)
SELECT match_id, server_instance_id, recovery_scan_id
FROM (
  SELECT match_id, server_instance_id, recovery_scan_id
  FROM benchmark_recovery_index_matches
  WHERE status = 'in_progress'
    AND lease_expires_at <= statement_timestamp()
    AND recovery_scan_id > 0
    AND recovery_scan_id <= 500000
  UNION ALL
  SELECT match_id, server_instance_id, recovery_scan_id
  FROM benchmark_recovery_index_matches
  WHERE status = 'allocated'
    AND allocation_expires_at <= statement_timestamp()
    AND recovery_scan_id > 0
    AND recovery_scan_id <= 500000
) AS expired_candidates
ORDER BY recovery_scan_id
LIMIT 100;

ROLLBACK;
