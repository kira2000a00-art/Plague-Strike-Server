-- READ-ONLY: inspect migration history before renumbering or reconciling migrations.
-- Run against every PostgreSQL database that may have been used with this backend.
-- This script does not create, update, or delete anything.

SELECT
  version,
  name,
  checksum,
  applied_at
FROM public.schema_migrations
WHERE version ~ '^[0-9]+$'
  AND version::integer >= 33
ORDER BY version::integer, applied_at;

-- Detect duplicate numeric versions if a legacy/nonstandard history table permits them.
-- The current runner uses version as the primary key, so duplicates should be impossible
-- in databases created by the current migration runner.
SELECT
  version,
  COUNT(*) AS records,
  ARRAY_AGG(name ORDER BY applied_at) AS migration_names
FROM public.schema_migrations
GROUP BY version
HAVING COUNT(*) > 1
ORDER BY version;

-- Show whether the migration ledger exists.
SELECT to_regclass('public.schema_migrations') AS migration_ledger;
