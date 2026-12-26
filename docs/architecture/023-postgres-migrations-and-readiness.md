# PostgreSQL migrations and readiness

## Explicit migration commands

The API process never applies schema changes at startup. Apply migrations as a separate deployment step. The repository currently tracks 45 SQL migration files: 001–032, 054–065 and 073. The numbering gaps are partly explained by parallel, unmerged PRs proposing competing migrations with duplicate version numbers; versions 067–072 remain unresolved in the reviewed PR history. See [Legacy PostgreSQL migration-baseline audit](../runbooks/legacy-postgres-migration-baseline-audit.md) before evaluating an existing database.

- `npm run migrate -- plan` — list pending/applied migrations without modifying the database.
- `npm run migrate -- status` — inspect migration state.
- `npm run migrate -- up` — apply pending migrations in filename order.

Set `DATABASE_URL` and explicitly set `DATABASE_SSL=true` or `DATABASE_SSL=false`. For TLS deployments, certificate verification remains enabled; optionally provide `DATABASE_SSL_CA`.

## Safety properties

- Migration filenames must use a numeric prefix and lowercase underscore name, for example `001_admission_store.sql`.
- SHA-256 checksums are stored in `public.schema_migrations`.
- A PostgreSQL advisory lock prevents two migration processes from applying concurrently.
- Each migration and its history row are committed in one transaction.
- A changed already-applied migration or an unknown database migration version stops execution. Never edit an applied migration; add a new numbered migration instead.
- The runner does not delete schema objects or automatically roll back previously committed migrations.
- Back up production data and test migrations against a production-like database before deployment.

## Health endpoints

- `GET /health/live` reports that the API process is running; it does not query PostgreSQL.
- `GET /health/ready` executes `SELECT 1` and returns HTTP 200 only while PostgreSQL is reachable. A missing or failed readiness check returns HTTP 503.

CI builds the production JavaScript and runs the migration runner against its PostgreSQL 19 service. This verifies migrations in an isolated CI database, not against a production database.
