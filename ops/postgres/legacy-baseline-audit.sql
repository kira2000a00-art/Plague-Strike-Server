-- Read-only schema inventory for a legacy PostgreSQL migration-baseline review.
-- Run with a dedicated read-only database role. This file does not inspect application row data.
BEGIN READ ONLY;

SELECT current_database() AS database_name,
       current_user AS audit_role,
       current_setting('server_version') AS server_version,
       current_setting('transaction_read_only') AS transaction_read_only;

SELECT extname AS extension_name, extversion AS extension_version
  FROM pg_extension
 ORDER BY extname;

SELECT namespace.nspname AS schema_name,
       relation.relname AS relation_name,
       relation.relkind AS relation_kind,
       pg_catalog.pg_get_userbyid(relation.relowner) AS owner_name
  FROM pg_class AS relation
  JOIN pg_namespace AS namespace ON namespace.oid = relation.relnamespace
 WHERE namespace.nspname NOT IN ('pg_catalog', 'information_schema')
   AND namespace.nspname NOT LIKE 'pg_toast%'
   AND relation.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
 ORDER BY namespace.nspname, relation.relname;

SELECT table_schema,
       table_name,
       ordinal_position,
       column_name,
       data_type,
       udt_schema,
       udt_name,
       is_nullable,
       column_default
  FROM information_schema.columns
 WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
 ORDER BY table_schema, table_name, ordinal_position;

SELECT namespace.nspname AS schema_name,
       relation.relname AS relation_name,
       constraint_row.conname AS constraint_name,
       constraint_row.contype AS constraint_type,
       pg_catalog.pg_get_constraintdef(constraint_row.oid, true) AS definition,
       constraint_row.convalidated AS is_validated
  FROM pg_constraint AS constraint_row
  JOIN pg_class AS relation ON relation.oid = constraint_row.conrelid
  JOIN pg_namespace AS namespace ON namespace.oid = relation.relnamespace
 WHERE namespace.nspname NOT IN ('pg_catalog', 'information_schema')
 ORDER BY namespace.nspname, relation.relname, constraint_row.conname;

SELECT schemaname AS schema_name,
       tablename AS relation_name,
       indexname AS index_name,
       indexdef AS definition
  FROM pg_indexes
 WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
 ORDER BY schemaname, tablename, indexname;

SELECT namespace.nspname AS schema_name,
       relation.relname AS relation_name,
       trigger_row.tgname AS trigger_name,
       pg_catalog.pg_get_triggerdef(trigger_row.oid, true) AS definition,
       trigger_row.tgenabled AS enabled_state
  FROM pg_trigger AS trigger_row
  JOIN pg_class AS relation ON relation.oid = trigger_row.tgrelid
  JOIN pg_namespace AS namespace ON namespace.oid = relation.relnamespace
 WHERE NOT trigger_row.tgisinternal
   AND namespace.nspname NOT IN ('pg_catalog', 'information_schema')
 ORDER BY namespace.nspname, relation.relname, trigger_row.tgname;

SELECT namespace.nspname AS schema_name,
       procedure.proname AS function_name,
       pg_catalog.pg_get_function_identity_arguments(procedure.oid) AS identity_arguments,
       pg_catalog.pg_get_userbyid(procedure.proowner) AS owner_name,
       procedure.prosecdef AS security_definer,
       procedure.proconfig AS function_settings
  FROM pg_proc AS procedure
  JOIN pg_namespace AS namespace ON namespace.oid = procedure.pronamespace
 WHERE namespace.nspname NOT IN ('pg_catalog', 'information_schema')
 ORDER BY namespace.nspname, procedure.proname,
          pg_catalog.pg_get_function_identity_arguments(procedure.oid);

SELECT (pg_catalog.to_regclass('public.schema_migrations') IS NOT NULL)
       AS schema_migrations_table_present
\gset
\if :schema_migrations_table_present
SELECT version, name, checksum, applied_at
  FROM public.schema_migrations
 ORDER BY version;
\else
\echo 'public.schema_migrations is absent; do not infer that this is a fresh database.'
\endif

ROLLBACK;
