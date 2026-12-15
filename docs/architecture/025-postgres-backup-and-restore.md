# PostgreSQL backup and restore procedure

## Scope and guarantees

The repository provides a logical PostgreSQL backup script and CI restore drill. The script uses PostgreSQL custom archive format, validates that the archive can be listed, writes a SHA-256 sidecar, uses restrictive file permissions (umask 077), and refuses to overwrite a same-timestamp destination.

This is **not** a complete disaster-recovery system:
- It does not upload, encrypt, replicate, or retain backups off-host.
- It does not schedule backups.
- It does not back up cluster-wide roles, tablespaces, PostgreSQL configuration, or WAL for point-in-time recovery.
- --no-owner and --no-privileges intentionally omit source ownership and ACLs. Provision destination roles and grants separately.
- PostgreSQL major-version compatibility must be checked before restore. Prefer the same major version for the first recovery drill.
- A successful archive listing is not proof of recoverability. Restore into an isolated, empty database and run application-level checks.

No production database or credentials are configured by this repository. Do not run restore commands against a production database during development.

## Create a backup

Requirements: a PostgreSQL client version compatible with the server, pg_dump, pg_restore, sha256sum, and Bash.

Set DATABASE_URL and a protected backup directory, then run:

~~~bash
umask 077
export DATABASE_URL='postgresql://...'
export BACKUP_DIR='/secure/path/psz-backups'
bash scripts/backup-postgres.sh
~~~

The script creates:
- psz-YYYYMMDDTHHMMSSZ.dump — custom-format logical archive.
- psz-YYYYMMDDTHHMMSSZ.dump.sha256 — SHA-256 checksum.

Copy both files to encrypted, access-controlled storage in a separate failure domain. Do not commit backups or put database URLs, credentials, or backup contents in GitHub artifacts/logs. Apply an approved retention policy to the off-host copies.

Verify the checksum before any restore:

~~~bash
cd /secure/path/psz-backups
sha256sum -c psz-YYYYMMDDTHHMMSSZ.dump.sha256
pg_restore --list psz-YYYYMMDDTHHMMSSZ.dump
~~~

## Restore drill — isolated empty database only

1. Provision a **new, empty** database on a compatible PostgreSQL server. Do not point RESTORE_DATABASE_URL at the source database or a live production database.
2. Verify the backup checksum.
3. Restore into the empty database in one transaction:

~~~bash
export RESTORE_DATABASE_URL='postgresql://.../psz_restore_drill'
pg_restore --exit-on-error --single-transaction --no-owner --no-privileges \
  --dbname="$RESTORE_DATABASE_URL" /secure/path/psz-YYYYMMDDTHHMMSSZ.dump
~~~

4. Verify migration history and expected application tables:

~~~bash
psql "$RESTORE_DATABASE_URL" -v ON_ERROR_STOP=1 -c \
  "SELECT version, name, applied_at FROM public.schema_migrations ORDER BY version;"
psql "$RESTORE_DATABASE_URL" -v ON_ERROR_STOP=1 -c \
  "SELECT to_regclass('public.accounts'), to_regclass('public.account_sessions'), to_regclass('public.admission_reservations');"
~~~

5. Run application integration checks against the restored database before considering the drill successful. Record the archive timestamp, source PostgreSQL major version, restore target version, duration, and verification outcome in the operational incident/recovery record.
6. Destroy the isolated drill database only after evidence has been recorded.

Do not use pg_restore --clean against a shared or production database as a shortcut. Restore into a newly provisioned empty database, validate it, and perform a separately reviewed cutover.

## Operational policy still required before production

Before launch, decide and document:
- Backup frequency and recovery-point objective (RPO).
- Maximum acceptable recovery-time objective (RTO).
- Encryption at rest and in transit, key ownership, rotation, and recovery access.
- Off-host storage provider, access controls, immutability/versioning, and monitoring.
- Retention periods and deletion verification consistent with the privacy policy and applicable law.
- Whether WAL archiving/PITR and cluster-global object backups are required.
- Who receives backup-failure alerts and who performs periodic restore drills.

The CI job performs a disposable PostgreSQL 16 dump-and-restore smoke test. It validates the repository backup script and archive restoration path, but it does not replace an operational production recovery drill.
