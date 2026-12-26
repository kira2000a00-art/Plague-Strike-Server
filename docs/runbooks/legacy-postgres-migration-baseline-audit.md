# Legacy PostgreSQL migration-baseline audit

## Purpose

This is a **read-only evidence-gathering procedure** for a database that may predate the repository's current migration ledger. It does not establish a baseline, modify schema, insert migration history, or authorize deployment.

Run only after a separate change approval, using a dedicated PostgreSQL role with read-only access. Do not use the migration-owner or application-owner credentials for this audit.

## Current repository migration inventory

At source head `95a8b901d8780f66dda60db4bd0d15e2dafc18dd`, the repository contains 45 migration files:

- `001`–`032`: present (32 files);
- `033`–`053`: no migration files present (21-number gap);
- `054`–`065`: present (12 files);
- `066`–`072`: no migration files present (7-number gap);
- `073`: present (1 file).

The gaps are an observed repository fact, **not proof of missing migrations**. Their historical meaning has not been established. The same gaps were present on `main` and on the integration base branch when inspected. Do not create placeholder migrations or assume the numbers were never used.

The current migration runner rejects any version recorded in `schema_migrations` for which no matching SQL file exists in the checked-out release. Therefore, an existing database with applied versions in either gap requires historical evidence and an explicit compatibility decision before this release can proceed.

## Collect evidence without changing the database

Use a read-only database role and run the included SQL inventory:

```sh
psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 \
  --file ops/postgres/legacy-baseline-audit.sql
```

The script starts a read-only transaction and rolls it back. It reports:

- database identity, server version and read-only transaction state;
- installed extensions;
- user relations and their owners;
- column definitions and defaults;
- constraints and validation state;
- indexes;
- non-internal triggers;
- user-defined functions and security-definer settings;
- the migration ledger, if it exists.

It does not select application table rows or attempt to estimate row counts. Protect the captured output as infrastructure metadata. Never paste connection strings, passwords, private keys or credential values into an issue or chat.

## Required comparison

For each database under review:

1. Record the exact database server version, database name, audit role and audit timestamp.
2. Preserve the complete read-only inventory output and the exact Git commit used for comparison.
3. If `public.schema_migrations` exists, compare every recorded `version`, `name` and SHA-256 `checksum` against the exact SQL files in that release.
4. Identify ledger versions that have no corresponding file. Do not discard or rewrite those records.
5. Identify repository migrations that are pending according to the ledger, then verify their expected preconditions against the actual schema.
6. Compare relation columns, defaults, constraints, indexes, triggers and functions with the schema expected after each candidate migration. Object names alone are insufficient evidence.
7. Investigate the `033`–`053` and `066`–`072` history using prior release tags, deployment records, backups, CI artifacts and database change records. The current repository tree alone cannot explain those gaps.
8. Have a second reviewer approve the resulting migration-to-schema mapping and any adoption plan.

## Baseline decision rules

- **Ledger absent + no application relations:** this may be a genuinely empty database. Confirm extensions, schemas, roles and ownership before classifying it as fresh.
- **Ledger absent + application relations present:** the current migration runner must refuse. Do not execute `migrate up`.
- **Ledger present + unknown recorded version:** stop. Recover the exact historical migration file or establish an explicitly reviewed compatibility plan; do not delete the ledger row.
- **Ledger present + checksum/name mismatch:** stop. Never edit an applied migration or overwrite its checksum to make status green.
- **Ledger present + repository migration pending:** do not assume it is safe merely because the ledger says it is pending. Verify preconditions and data effects first.
- **Schema resembles a later migration but the ledger does not record it:** do not mark it applied based on resemblance. Verify exact historical execution evidence and resulting object/data state.

A baseline adoption procedure, if eventually required, must be a separate reviewed change with explicit evidence, exact migration versions and checksums, backup/restore proof, and a tested rollback/recovery plan. This runbook intentionally does not provide an automatic baseline-writing command.

## Current status

- No target production database has been inspected through this runbook.
- No baseline has been created.
- No migration history has been inserted, deleted or modified.
- No production migration or deployment is authorized by this document.
