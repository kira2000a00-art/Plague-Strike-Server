-- READ-ONLY psql script: inspect migration history before any renumbering.
-- Run against EVERY PostgreSQL database that may have been used with this backend.
-- Requires psql (uses \\gset, \\if, and \\echo meta-commands).
-- No schema or data is modified.

BEGIN READ ONLY;

SELECT (to_regclass('public.schema_migrations') IS NOT NULL) AS migration_ledger_exists \\gset

\\if :migration_ledger_exists
  SELECT
    version,
    name,
    checksum,
    applied_at
  FROM public.schema_migrations
  WHERE version ~ '^[0-9]+$'
    AND version::integer >= 33
  ORDER BY version::integer, applied_at;

  -- Current migration runner defines version as PRIMARY KEY, so duplicate
  -- versions should be impossible in databases created by that runner.
  SELECT
    version,
    COUNT(*) AS records,
    ARRAY_AGG(name ORDER BY applied_at) AS migration_names
  FROM public.schema_migrations
  GROUP BY version
  HAVING COUNT(*) > 1
  ORDER BY version;
\\else
  \\echo 'No public.schema_migrations table exists in this database. No migration history was returned.'
\\endif

ROLLBACK;
