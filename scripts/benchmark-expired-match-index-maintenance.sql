-- Compare write/storage cost against the complete existing production index set.
-- Migration 030 already indexes in-progress lease_expires_at. The alternative
-- replaces that index with a composite index and adds an allocation-expiry index.
-- Disposable PostgreSQL 19 only; all rows and index changes are rolled back.
\echo 'Preparing paired 500,000-row recovery datasets'
BEGIN;

CREATE TABLE benchmark_recovery_write_baseline (
  recovery_scan_id BIGINT NOT NULL,
  match_id UUID NOT NULL,
  status TEXT NOT NULL,
  lease_expires_at TIMESTAMPTZ,
  allocation_expires_at TIMESTAMPTZ
) WITH (fillfactor = 70);

CREATE TABLE benchmark_recovery_write_alternative (
  recovery_scan_id BIGINT NOT NULL,
  match_id UUID NOT NULL,
  status TEXT NOT NULL,
  lease_expires_at TIMESTAMPTZ,
  allocation_expires_at TIMESTAMPTZ
) WITH (fillfactor = 70);

INSERT INTO benchmark_recovery_write_baseline
  (recovery_scan_id, match_id, status, lease_expires_at, allocation_expires_at)
SELECT
  value,
  md5(value::text)::uuid,
  CASE
    WHEN value % 50 = 0 THEN 'in_progress'
    WHEN value % 50 = 1 THEN 'allocated'
    ELSE 'failed'
  END,
  CASE
    WHEN value % 50 = 0 AND value % 5000 = 0
      THEN statement_timestamp() - interval '1 hour'
    WHEN value % 50 = 0
      THEN statement_timestamp() + interval '1 hour'
    ELSE NULL
  END,
  CASE
    WHEN value % 50 = 1 AND value % 5000 = 1
      THEN statement_timestamp() - interval '1 hour'
    WHEN value % 50 = 1
      THEN statement_timestamp() + interval '1 hour'
    ELSE NULL
  END
FROM generate_series(1, 500000) AS value;

INSERT INTO benchmark_recovery_write_alternative
SELECT * FROM benchmark_recovery_write_baseline;

-- Both variants retain migration 032's current recovery scan index.
CREATE UNIQUE INDEX benchmark_recovery_write_baseline_scan_uidx
  ON benchmark_recovery_write_baseline (recovery_scan_id);
CREATE INDEX benchmark_recovery_write_baseline_current_idx
  ON benchmark_recovery_write_baseline (recovery_scan_id)
  WHERE status IN ('allocated', 'in_progress');

CREATE UNIQUE INDEX benchmark_recovery_write_alternative_scan_uidx
  ON benchmark_recovery_write_alternative (recovery_scan_id);
CREATE INDEX benchmark_recovery_write_alternative_current_idx
  ON benchmark_recovery_write_alternative (recovery_scan_id)
  WHERE status IN ('allocated', 'in_progress');

-- Baseline exactly models migration 030's existing partial lease index.
CREATE INDEX benchmark_recovery_write_baseline_active_lease_idx
  ON benchmark_recovery_write_baseline (lease_expires_at)
  WHERE status = 'in_progress';

-- Alternative replaces the single-column lease index and adds allocation expiry.
CREATE INDEX benchmark_recovery_write_alternative_active_lease_idx
  ON benchmark_recovery_write_alternative (lease_expires_at, recovery_scan_id)
  WHERE status = 'in_progress';
CREATE INDEX benchmark_recovery_write_alternative_allocation_expiry_idx
  ON benchmark_recovery_write_alternative (allocation_expires_at, recovery_scan_id)
  WHERE status = 'allocated';

ANALYZE benchmark_recovery_write_baseline;
ANALYZE benchmark_recovery_write_alternative;

\echo 'INDEX STORAGE: complete production baseline versus alternative'
SELECT
  'baseline' AS strategy,
  pg_size_pretty(pg_indexes_size('benchmark_recovery_write_baseline'::regclass)) AS indexes,
  pg_indexes_size('benchmark_recovery_write_baseline'::regclass) AS index_bytes,
  pg_size_pretty(pg_total_relation_size('benchmark_recovery_write_baseline'::regclass)) AS total_relation,
  pg_total_relation_size('benchmark_recovery_write_baseline'::regclass) AS total_bytes
UNION ALL
SELECT
  'alternative',
  pg_size_pretty(pg_indexes_size('benchmark_recovery_write_alternative'::regclass)),
  pg_indexes_size('benchmark_recovery_write_alternative'::regclass),
  pg_size_pretty(pg_total_relation_size('benchmark_recovery_write_alternative'::regclass)),
  pg_total_relation_size('benchmark_recovery_write_alternative'::regclass);

\echo 'ALTERNATIVE: individual expiry indexes'
SELECT
  indexrelid::regclass AS index_name,
  pg_size_pretty(pg_relation_size(indexrelid)) AS size,
  pg_relation_size(indexrelid) AS bytes
FROM pg_index
WHERE indexrelid IN (
  'benchmark_recovery_write_alternative_active_lease_idx'::regclass,
  'benchmark_recovery_write_alternative_allocation_expiry_idx'::regclass
)
ORDER BY indexrelid::regclass::text;

\echo 'BASELINE: renew all in-progress leases'
EXPLAIN (ANALYZE, BUFFERS, WAL, SUMMARY, TIMING OFF)
UPDATE benchmark_recovery_write_baseline
SET lease_expires_at = lease_expires_at + interval '30 seconds'
WHERE status = 'in_progress';

\echo 'ALTERNATIVE: renew all in-progress leases'
EXPLAIN (ANALYZE, BUFFERS, WAL, SUMMARY, TIMING OFF)
UPDATE benchmark_recovery_write_alternative
SET lease_expires_at = lease_expires_at + interval '30 seconds'
WHERE status = 'in_progress';

\\echo 'BASELINE: insert 10,000 rows while production indexes are maintained'
EXPLAIN (ANALYZE, BUFFERS, WAL, SUMMARY, TIMING OFF)
INSERT INTO benchmark_recovery_write_baseline
  (recovery_scan_id, match_id, status, lease_expires_at, allocation_expires_at)
SELECT
  value,
  md5(value::text)::uuid,
  CASE
    WHEN value % 50 = 0 THEN 'in_progress'
    WHEN value % 50 = 1 THEN 'allocated'
    ELSE 'failed'
  END,
  CASE WHEN value % 50 = 0
    THEN statement_timestamp() + interval '15 minutes' ELSE NULL END,
  CASE WHEN value % 50 = 1
    THEN statement_timestamp() + interval '15 minutes' ELSE NULL END
FROM generate_series(500001, 510000) AS value;

\\echo 'ALTERNATIVE: insert 10,000 rows while expiry indexes are maintained'
EXPLAIN (ANALYZE, BUFFERS, WAL, SUMMARY, TIMING OFF)
INSERT INTO benchmark_recovery_write_alternative
  (recovery_scan_id, match_id, status, lease_expires_at, allocation_expires_at)
SELECT
  value,
  md5(value::text)::uuid,
  CASE
    WHEN value % 50 = 0 THEN 'in_progress'
    WHEN value % 50 = 1 THEN 'allocated'
    ELSE 'failed'
  END,
  CASE WHEN value % 50 = 0
    THEN statement_timestamp() + interval '15 minutes' ELSE NULL END,
  CASE WHEN value % 50 = 1
    THEN statement_timestamp() + interval '15 minutes' ELSE NULL END
FROM generate_series(500001, 510000) AS value;

\echo 'BASELINE: expire the overdue in-progress subset'
EXPLAIN (ANALYZE, BUFFERS, WAL, SUMMARY, TIMING OFF)
UPDATE benchmark_recovery_write_baseline
SET status = 'failed'
WHERE status = 'in_progress'
  AND lease_expires_at <= statement_timestamp();

\echo 'ALTERNATIVE: expire the overdue in-progress subset'
EXPLAIN (ANALYZE, BUFFERS, WAL, SUMMARY, TIMING OFF)
UPDATE benchmark_recovery_write_alternative
SET status = 'failed'
WHERE status = 'in_progress'
  AND lease_expires_at <= statement_timestamp();

\echo 'BASELINE: expire the overdue allocated subset'
EXPLAIN (ANALYZE, BUFFERS, WAL, SUMMARY, TIMING OFF)
UPDATE benchmark_recovery_write_baseline
SET status = 'failed'
WHERE status = 'allocated'
  AND allocation_expires_at <= statement_timestamp();

\echo 'ALTERNATIVE: expire the overdue allocated subset'
EXPLAIN (ANALYZE, BUFFERS, WAL, SUMMARY, TIMING OFF)
UPDATE benchmark_recovery_write_alternative
SET status = 'failed'
WHERE status = 'allocated'
  AND allocation_expires_at <= statement_timestamp();

ROLLBACK;
