-- Compare the exact bounded recovery-cursor candidate query against the
-- existing migration 032 index set and the expiry-leading candidate indexes.
-- Disposable PostgreSQL 19 only. All data and index changes are rolled back.
--
-- Mirrors PostgresExpiredMatchLeaseRecoveryStore.selectExpiredCandidates:
--   recovery_scan_id > after AND recovery_scan_id <= ceiling
--   AND ((in_progress AND lease expired) OR (allocated AND allocation expired))
--   ORDER BY recovery_scan_id LIMIT 100

\echo 'Preparing paired 500,000-row recovery datasets'
BEGIN;

CREATE TEMP TABLE recovery_cursor_baseline (
  recovery_scan_id BIGINT NOT NULL,
  match_id UUID NOT NULL,
  server_instance_id UUID,
  status TEXT NOT NULL,
  lease_expires_at TIMESTAMPTZ,
  allocation_expires_at TIMESTAMPTZ
) ON COMMIT DROP;

CREATE TEMP TABLE recovery_cursor_alternative
  (LIKE recovery_cursor_baseline INCLUDING ALL)
ON COMMIT DROP;

INSERT INTO recovery_cursor_baseline
  (recovery_scan_id, match_id, server_instance_id, status, lease_expires_at, allocation_expires_at)
SELECT
  value,
  md5(value::text)::uuid,
  CASE WHEN value % 50 IN (0, 1) THEN md5(('server-' || value::text))::uuid ELSE NULL END,
  CASE
    WHEN value % 50 = 0 THEN 'in_progress'
    WHEN value % 50 = 1 THEN 'allocated'
    ELSE 'failed'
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

INSERT INTO recovery_cursor_alternative
SELECT * FROM recovery_cursor_baseline;

-- Both sides retain migration 032's unique scan identity and partial candidate index.
CREATE UNIQUE INDEX recovery_cursor_baseline_scan_uidx
  ON recovery_cursor_baseline (recovery_scan_id);
CREATE INDEX recovery_cursor_baseline_candidates_idx
  ON recovery_cursor_baseline (recovery_scan_id)
  WHERE status IN ('allocated', 'in_progress');

CREATE UNIQUE INDEX recovery_cursor_alternative_scan_uidx
  ON recovery_cursor_alternative (recovery_scan_id);
CREATE INDEX recovery_cursor_alternative_candidates_idx
  ON recovery_cursor_alternative (recovery_scan_id)
  WHERE status IN ('allocated', 'in_progress');

-- Baseline exactly models migration 066's production expiry indexes; migration 032's scan indexes remain on both sides.
CREATE INDEX recovery_cursor_baseline_active_lease_idx
  ON recovery_cursor_baseline (lease_expires_at, match_id)
  WHERE status = 'in_progress';
CREATE INDEX recovery_cursor_baseline_allocation_expiry_idx
  ON recovery_cursor_baseline (allocation_expires_at, match_id)
  WHERE status = 'allocated';

-- Candidate adds expiry-leading partial indexes, as evaluated in PR #117.
CREATE INDEX recovery_cursor_alternative_active_lease_idx
  ON recovery_cursor_alternative (lease_expires_at, recovery_scan_id)
  WHERE status = 'in_progress';
CREATE INDEX recovery_cursor_alternative_allocation_expiry_idx
  ON recovery_cursor_alternative (allocation_expires_at, recovery_scan_id)
  WHERE status = 'allocated';

ANALYZE recovery_cursor_baseline;
ANALYZE recovery_cursor_alternative;

\echo 'BASELINE: exact recovery cursor query, first page'
EXPLAIN (ANALYZE, BUFFERS, SUMMARY, TIMING OFF)
SELECT match_id, server_instance_id, recovery_scan_id
FROM recovery_cursor_baseline
WHERE recovery_scan_id > 0
  AND recovery_scan_id <= 500000
  AND (
    (status = 'in_progress' AND lease_expires_at <= clock_timestamp()) OR
    (status = 'allocated' AND allocation_expires_at <= clock_timestamp())
  )
ORDER BY recovery_scan_id
LIMIT 100;

\echo 'ALTERNATIVE: exact recovery cursor query, first page'
EXPLAIN (ANALYZE, BUFFERS, SUMMARY, TIMING OFF)
SELECT match_id, server_instance_id, recovery_scan_id
FROM recovery_cursor_alternative
WHERE recovery_scan_id > 0
  AND recovery_scan_id <= 500000
  AND (
    (status = 'in_progress' AND lease_expires_at <= clock_timestamp()) OR
    (status = 'allocated' AND allocation_expires_at <= clock_timestamp())
  )
ORDER BY recovery_scan_id
LIMIT 100;

\echo 'ALTERNATIVE REWRITE: split status branches, first page'
EXPLAIN (ANALYZE, BUFFERS, SUMMARY, TIMING OFF)
SELECT match_id, server_instance_id, recovery_scan_id
FROM (
  (
    SELECT match_id, server_instance_id, recovery_scan_id
    FROM recovery_cursor_alternative
    WHERE recovery_scan_id > 0
      AND recovery_scan_id <= 500000
      AND status = 'in_progress'
      AND lease_expires_at <= clock_timestamp()
    ORDER BY recovery_scan_id
    LIMIT 100
  )
  UNION ALL
  (
    SELECT match_id, server_instance_id, recovery_scan_id
    FROM recovery_cursor_alternative
    WHERE recovery_scan_id > 0
      AND recovery_scan_id <= 500000
      AND status = 'allocated'
      AND allocation_expires_at <= clock_timestamp()
    ORDER BY recovery_scan_id
    LIMIT 100
  )
) AS candidates
ORDER BY recovery_scan_id
LIMIT 100;

\echo 'BASELINE: exact recovery cursor query, middle of sweep'
EXPLAIN (ANALYZE, BUFFERS, SUMMARY, TIMING OFF)
SELECT match_id, server_instance_id, recovery_scan_id
FROM recovery_cursor_baseline
WHERE recovery_scan_id > 250000
  AND recovery_scan_id <= 500000
  AND (
    (status = 'in_progress' AND lease_expires_at <= clock_timestamp()) OR
    (status = 'allocated' AND allocation_expires_at <= clock_timestamp())
  )
ORDER BY recovery_scan_id
LIMIT 100;

\echo 'ALTERNATIVE: exact recovery cursor query, middle of sweep'
EXPLAIN (ANALYZE, BUFFERS, SUMMARY, TIMING OFF)
SELECT match_id, server_instance_id, recovery_scan_id
FROM recovery_cursor_alternative
WHERE recovery_scan_id > 250000
  AND recovery_scan_id <= 500000
  AND (
    (status = 'in_progress' AND lease_expires_at <= clock_timestamp()) OR
    (status = 'allocated' AND allocation_expires_at <= clock_timestamp())
  )
ORDER BY recovery_scan_id
LIMIT 100;

\echo 'ALTERNATIVE REWRITE: split status branches, middle of sweep'
EXPLAIN (ANALYZE, BUFFERS, SUMMARY, TIMING OFF)
SELECT match_id, server_instance_id, recovery_scan_id
FROM (
  (
    SELECT match_id, server_instance_id, recovery_scan_id
    FROM recovery_cursor_alternative
    WHERE recovery_scan_id > 250000
      AND recovery_scan_id <= 500000
      AND status = 'in_progress'
      AND lease_expires_at <= clock_timestamp()
    ORDER BY recovery_scan_id
    LIMIT 100
  )
  UNION ALL
  (
    SELECT match_id, server_instance_id, recovery_scan_id
    FROM recovery_cursor_alternative
    WHERE recovery_scan_id > 250000
      AND recovery_scan_id <= 500000
      AND status = 'allocated'
      AND allocation_expires_at <= clock_timestamp()
    ORDER BY recovery_scan_id
    LIMIT 100
  )
) AS candidates
ORDER BY recovery_scan_id
LIMIT 100;

-- Model a quiet queue: every active match has a future expiry timestamp.
UPDATE recovery_cursor_baseline
SET lease_expires_at = clock_timestamp() + interval '1 hour'
WHERE status = 'in_progress';
UPDATE recovery_cursor_baseline
SET allocation_expires_at = clock_timestamp() + interval '1 hour'
WHERE status = 'allocated';
UPDATE recovery_cursor_alternative
SET lease_expires_at = clock_timestamp() + interval '1 hour'
WHERE status = 'in_progress';
UPDATE recovery_cursor_alternative
SET allocation_expires_at = clock_timestamp() + interval '1 hour'
WHERE status = 'allocated';

ANALYZE recovery_cursor_baseline;
ANALYZE recovery_cursor_alternative;

\echo 'BASELINE: exact recovery cursor query, empty queue'
EXPLAIN (ANALYZE, BUFFERS, SUMMARY, TIMING OFF)
SELECT match_id, server_instance_id, recovery_scan_id
FROM recovery_cursor_baseline
WHERE recovery_scan_id > 0
  AND recovery_scan_id <= 500000
  AND (
    (status = 'in_progress' AND lease_expires_at <= clock_timestamp()) OR
    (status = 'allocated' AND allocation_expires_at <= clock_timestamp())
  )
ORDER BY recovery_scan_id
LIMIT 100;

\echo 'ALTERNATIVE REWRITE: split status branches, empty queue'
EXPLAIN (ANALYZE, BUFFERS, SUMMARY, TIMING OFF)
SELECT match_id, server_instance_id, recovery_scan_id
FROM (
  (
    SELECT match_id, server_instance_id, recovery_scan_id
    FROM recovery_cursor_alternative
    WHERE recovery_scan_id > 0
      AND recovery_scan_id <= 500000
      AND status = 'in_progress'
      AND lease_expires_at <= clock_timestamp()
    ORDER BY recovery_scan_id
    LIMIT 100
  )
  UNION ALL
  (
    SELECT match_id, server_instance_id, recovery_scan_id
    FROM recovery_cursor_alternative
    WHERE recovery_scan_id > 0
      AND recovery_scan_id <= 500000
      AND status = 'allocated'
      AND allocation_expires_at <= clock_timestamp()
    ORDER BY recovery_scan_id
    LIMIT 100
  )
) AS candidates
ORDER BY recovery_scan_id
LIMIT 100;

\echo 'ALTERNATIVE: exact recovery cursor query, empty queue'
EXPLAIN (ANALYZE, BUFFERS, SUMMARY, TIMING OFF)
SELECT match_id, server_instance_id, recovery_scan_id
FROM recovery_cursor_alternative
WHERE recovery_scan_id > 0
  AND recovery_scan_id <= 500000
  AND (
    (status = 'in_progress' AND lease_expires_at <= clock_timestamp()) OR
    (status = 'allocated' AND allocation_expires_at <= clock_timestamp())
  )
ORDER BY recovery_scan_id
LIMIT 100;

ROLLBACK;
