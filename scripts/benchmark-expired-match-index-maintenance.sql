-- Compare write/storage cost against the exact production index set from migrations 032 and 066.
-- Production baseline keeps the recovery_scan_id indexes, plus (expiry, match_id)
-- partial indexes. The candidate replaces only the expiry-index suffix with recovery_scan_id
-- so the cursor query can use expiry ranges while preserving scan-order tie breaking.
-- Disposable PostgreSQL 19 only; all rows and index changes are rolled back.
\\echo 'Preparing paired 500,000-row recovery datasets'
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

-- Both variants retain the exact recovery-scan indexes from migration 032.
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

-- Baseline exactly models migration 066's production expiry indexes.
CREATE INDEX benchmark_recovery_write_baseline_active_lease_idx
  ON benchmark_recovery_write_baseline (lease_expires_at, match_id)
  WHERE status = 'in_progress';
CREATE INDEX benchmark_recovery_write_baseline_allocation_expiry_idx
  ON benchmark_recovery_write_baseline (allocation_expires_at, match_id)
  WHERE status = 'allocated';

-- Candidate changes only the tie-breaker to recovery_scan_id for cursor ordering.
CREATE INDEX benchmark_recovery_write_alternative_active_lease_idx
  ON benchmark_recovery_write_alternative (lease_expires_at, recovery_scan_id)
  WHERE status = 'in_progress';
CREATE INDEX benchmark_recovery_write_alternative_allocation_expiry_idx
  ON benchmark_recovery_write_alternative (allocation_expires_at, recovery_scan_id)
  WHERE status = 'allocated';

ANALYZE benchmark_recovery_write_baseline;
ANALYZE benchmark_recovery_write_alternative;

\\echo 'INDEX STORAGE: production migration 066 versus cursor-index candidate'
SELECT
  'production_migration_066' AS strategy,
  pg_size_pretty(pg_indexes_size('benchmark_recovery_write_baseline'::regclass)) AS indexes,
  pg_indexes_size('benchmark_recovery_write_baseline'::regclass) AS index_bytes,
  pg_size_pretty(pg_total_relation_size('benchmark_recovery_write_baseline'::regclass)) AS total_relation,
  pg_total_relation_size('benchmark_recovery_write_baseline'::regclass) AS total_bytes
UNION ALL
SELECT
  'cursor_index_candidate',
  pg_size_pretty(pg_indexes_size('benchmark_recovery_write_alternative'::regclass)),
  pg_indexes_size('benchmark_recovery_write_alternative'::regclass),
  pg_size_pretty(pg_total_relation_size('benchmark_recovery_write_alternative'::regclass)),
  pg_total_relation_size('benchmark_recovery_write_alternative'::regclass);

\\echo 'PRODUCTION: individual expiry index sizes'
SELECT
  indexrelid::regclass AS index_name,
  pg_size_pretty(pg_relation_size(indexrelid)) AS size,
  pg_relation_size(indexrelid) AS bytes
FROM pg_index
WHERE indexrelid IN (
  'benchmark_recovery_write_baseline_active_lease_idx'::regclass,
  'benchmark_recovery_write_baseline_allocation_expiry_idx'::regclass
)
ORDER BY indexrelid::regclass::text;

\\echo 'CANDIDATE: individual expiry index sizes'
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

\\echo 'PRODUCTION: renew all in-progress leases'
EXPLAIN (ANALYZE, BUFFERS, WAL, SUMMARY, TIMING OFF)
UPDATE benchmark_recovery_write_baseline
SET lease_expires_at = lease_expires_at + interval '30 seconds'
WHERE status = 'in_progress';

\\echo 'CANDIDATE: renew all in-progress leases'
EXPLAIN (ANALYZE, BUFFERS, WAL, SUMMARY, TIMING OFF)
UPDATE benchmark_recovery_write_alternative
SET lease_expires_at = lease_expires_at + interval '30 seconds'
WHERE status = 'in_progress';

\\echo 'PRODUCTION: extend all allocated admission windows'
EXPLAIN (ANALYZE, BUFFERS, WAL, SUMMARY, TIMING OFF)
UPDATE benchmark_recovery_write_baseline
SET allocation_expires_at = allocation_expires_at + interval '30 seconds'
WHERE status = 'allocated';

\\echo 'CANDIDATE: extend all allocated admission windows'
EXPLAIN (ANALYZE, BUFFERS, WAL, SUMMARY, TIMING OFF)
UPDATE benchmark_recovery_write_alternative
SET allocation_expires_at = allocation_expires_at + interval '30 seconds'
WHERE status = 'allocated';

\\echo 'PRODUCTION: insert 10,000 rows while production indexes are maintained'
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

\\echo 'CANDIDATE: insert 10,000 rows while candidate indexes are maintained'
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

\\echo 'PRODUCTION: expire the overdue in-progress subset'
EXPLAIN (ANALYZE, BUFFERS, WAL, SUMMARY, TIMING OFF)
UPDATE benchmark_recovery_write_baseline
SET status = 'failed'
WHERE status = 'in_progress'
  AND lease_expires_at <= statement_timestamp();

\\echo 'CANDIDATE: expire the overdue in-progress subset'
EXPLAIN (ANALYZE, BUFFERS, WAL, SUMMARY, TIMING OFF)
UPDATE benchmark_recovery_write_alternative
SET status = 'failed'
WHERE status = 'in_progress'
  AND lease_expires_at <= statement_timestamp();

\\echo 'PRODUCTION: expire the overdue allocated subset'
EXPLAIN (ANALYZE, BUFFERS, WAL, SUMMARY, TIMING OFF)
UPDATE benchmark_recovery_write_baseline
SET status = 'failed'
WHERE status = 'allocated'
  AND allocation_expires_at <= statement_timestamp();

\\echo 'CANDIDATE: expire the overdue allocated subset'
EXPLAIN (ANALYZE, BUFFERS, WAL, SUMMARY, TIMING OFF)
UPDATE benchmark_recovery_write_alternative
SET status = 'failed'
WHERE status = 'allocated'
  AND allocation_expires_at <= statement_timestamp();

ROLLBACK;
